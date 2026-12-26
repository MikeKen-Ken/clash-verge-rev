use super::CoreManager;
use crate::{
    config::{ClashMode, Config, ConfigType, runtime::IRuntime},
    constants::timing,
    core::{handle, validate::CoreConfigValidator},
    utils::{dirs, help},
};
use anyhow::{Result, anyhow};
use clash_verge_logging::{Type, logging};
use serde_yaml_ng::{Mapping, Value};
use smartstring::alias::String;
use std::{collections::HashSet, path::PathBuf, time::Instant};

impl CoreManager {
    pub async fn use_default_config(&self, error_key: &str, error_msg: &str) -> Result<()> {
        use crate::constants::files::RUNTIME_CONFIG;

        let runtime_path = dirs::app_home_dir()?.join(RUNTIME_CONFIG);
        let clash_config = &Config::clash().await.latest_arc().0;

        Config::runtime().await.edit_draft(|d| {
            *d = IRuntime {
                config: Some(clash_config.to_owned()),
                exists_keys: HashSet::new(),
                chain_logs: Default::default(),
            }
        });

        help::save_yaml(&runtime_path, &clash_config, Some("# Clash Verge Runtime")).await?;
        handle::Handle::notice_message(error_key, error_msg);
        Ok(())
    }

    pub async fn update_config(&self) -> Result<(bool, String)> {
        if handle::Handle::global().is_exiting() {
            return Ok((true, String::new()));
        }

        // 串行化配置更新，避免并发 patch 导致 core reload 竞态或挂起。
        let _update_guard = self.update_lock.lock().await;

        if !self.should_update_config() {
            return Ok((true, String::new()));
        }

        self.perform_config_update().await
    }

    /// 跳过去抖但仍保留完整配置校验的立即更新入口（供后台定时任务落盘白名单后使用）。
    pub async fn update_config_immediate(&self) -> Result<(bool, String)> {
        if handle::Handle::global().is_exiting() {
            return Ok((true, String::new()));
        }

        let _update_guard = self.update_lock.lock().await;
        self.set_last_update(Instant::now());
        self.perform_config_update().await
    }

    /// Persist and apply a mode change as one serialized transaction.
    pub async fn change_clash_mode(&self, mode: ClashMode) -> Result<()> {
        if handle::Handle::global().is_exiting() {
            return Err(anyhow!("Application is exiting"));
        }

        let _update_guard = self.update_lock.lock().await;

        let clash = Config::clash().await;
        let mut mapping = Mapping::new();
        mapping.insert(Value::from("mode"), Value::from(mode.as_str()));
        clash.edit_draft(|draft| draft.patch_config(&mapping));

        if let Err(save_error) = clash.latest_arc().save_config().await {
            clash.discard();
            let rollback_result = clash.data_arc().save_config().await;
            return match rollback_result {
                Ok(()) => Err(save_error),
                Err(rollback_error) => Err(anyhow!(
                    "Failed to persist mode change: {save_error}; failed to restore previous mode: {rollback_error}"
                )),
            };
        }

        self.set_last_update(Instant::now());
        // Mode switch only rewrites MATCH / restores profile rules. Hot-swap the
        // rule matcher so TUN, inbounds, and live connections stay up.
        let update_error = match self.apply_mode_rules_only().await {
            Ok(()) => None,
            Err(error) => Some(error),
        };

        if let Some(update_error) = update_error {
            clash.discard();
            return match clash.data_arc().save_config().await {
                Ok(()) => Err(update_error),
                Err(rollback_error) => Err(anyhow!(
                    "{update_error}; failed to restore previous mode: {rollback_error}"
                )),
            };
        }

        clash.apply();
        Ok(())
    }

    async fn apply_mode_rules_only(&self) -> Result<()> {
        Config::generate().await?;
        let run_path = match Config::generate_file(ConfigType::Run).await {
            Ok(path) => path,
            Err(error) => {
                Config::runtime().await.discard();
                return Err(error);
            }
        };
        let path = dirs::path_to_str(&run_path)?;
        logging!(
            info,
            Type::Core,
            "Applying mode rules without full reload: {}",
            run_path.display()
        );
        match crate::utils::mihomo_ipc::put_rules_reload(path).await {
            Ok(()) => {
                Config::runtime().await.apply();
                Ok(())
            }
            Err(error) if crate::utils::mihomo_ipc::is_rules_reload_unsupported(&error) => {
                logging!(
                    info,
                    Type::Core,
                    "PUT /rules unavailable, falling back to full reload: {error}"
                );
                self.apply_config(run_path).await
            }
            Err(error) => {
                Config::runtime().await.discard();
                Err(error)
            }
        }
    }

    /// Generate and validate a restart candidate without replacing the current
    /// runtime file or stopping the core until the candidate is known-good.
    pub(super) async fn prepare_runtime_for_restart(&self) -> Result<()> {
        if let Err(error) = Config::generate().await {
            Config::runtime().await.discard();
            return Err(error);
        }

        let yaml = match Config::serialize_runtime_yaml().await {
            Ok(yaml) => yaml,
            Err(error) => {
                Config::runtime().await.discard();
                return Err(error);
            }
        };

        let check_path = match Config::write_config_bytes(ConfigType::Check, yaml.as_bytes()).await {
            Ok(path) => path,
            Err(error) => {
                Config::runtime().await.discard();
                return Err(error);
            }
        };
        let check_path = match dirs::path_to_str(&check_path) {
            Ok(path) => path,
            Err(error) => {
                Config::runtime().await.discard();
                return Err(error);
            }
        };

        match CoreConfigValidator::validate_config_file(check_path, None).await {
            Ok((true, _)) => {}
            Ok((false, error_msg)) => {
                Config::runtime().await.discard();
                return Err(anyhow!("Restart configuration rejected: {error_msg}"));
            }
            Err(error) => {
                Config::runtime().await.discard();
                return Err(error);
            }
        }

        if let Err(error) = Config::write_config_bytes(ConfigType::Run, yaml.as_bytes()).await {
            Config::runtime().await.discard();
            return Err(error);
        }
        Config::runtime().await.apply();
        Ok(())
    }

    /// 用户显式保存配置时使用，必须立即重新生成并应用运行配置。
    pub async fn force_update_config(&self) -> Result<(bool, String)> {
        if handle::Handle::global().is_exiting() {
            return Ok((true, String::new()));
        }

        let _update_guard = self.update_lock.lock().await;
        self.set_last_update(Instant::now());
        self.perform_config_update_force().await
    }

    fn should_update_config(&self) -> bool {
        let now = Instant::now();
        let last = self.get_last_update();

        if let Some(last_time) = last
            && now.duration_since(*last_time) < timing::CONFIG_UPDATE_DEBOUNCE
        {
            return false;
        }

        self.set_last_update(now);
        true
    }

    async fn perform_config_update(&self) -> Result<(bool, String)> {
        Config::generate().await?;
        self.apply_generate_config().await
    }

    /// 用户保存 Merge/Script 等增强文件：已做过片段校验，跳过耗时的全量内核校验，直接写盘并 reload。
    async fn perform_config_update_force(&self) -> Result<(bool, String)> {
        Config::generate().await?;
        self.apply_generate_config_force().await
    }

    async fn apply_generate_config_force(&self) -> Result<(bool, String)> {
        let run_path = match Config::generate_file(ConfigType::Run).await {
            Ok(path) => path,
            Err(e) => {
                Config::runtime().await.discard();
                return Err(e);
            }
        };
        logging!(
            info,
            Type::Core,
            "Writing runtime config (force apply): {}",
            run_path.display()
        );
        match self.apply_config(run_path).await {
            Ok(()) => Ok((true, String::new())),
            Err(e) => {
                Config::runtime().await.discard();
                Err(e)
            }
        }
    }

    pub async fn apply_generate_config(&self) -> Result<(bool, String)> {
        let yaml = match Config::serialize_runtime_yaml().await {
            Ok(yaml) => yaml,
            Err(e) => {
                Config::runtime().await.discard();
                return Err(e);
            }
        };
        match CoreConfigValidator::global()
            .validate_config_with_bytes(yaml.as_bytes())
            .await
        {
            Ok((true, _)) => {
                let run_path = Config::write_config_bytes(ConfigType::Run, yaml.as_bytes()).await?;
                self.apply_config(run_path).await?;
                Ok((true, String::new()))
            }
            Ok((false, error_msg)) => {
                Config::runtime().await.discard();
                Ok((false, error_msg))
            }
            Err(e) => {
                Config::runtime().await.discard();
                Err(e)
            }
        }
    }

    async fn apply_config(&self, path: PathBuf) -> Result<()> {
        let path = dirs::path_to_str(&path)?;
        match super::reload::reload_config_resilient(path).await {
            Err(err) => {
                // A reload that timed out may still have been applied by the core.
                // Putting the saved pins back is harmless if it was not.
                Self::schedule_apply_profile_selected_to_core();
                Config::runtime().await.discard();
                Err(anyhow!("Failed to apply config: {}", err))
            }
            Ok(()) => {
                Self::apply_profile_selected_to_core().await;
                Config::runtime().await.apply();
                #[cfg(target_os = "macos")]
                crate::utils::resolve::dns::sync_public_dns_for_applied_runtime().await;
                logging!(info, Type::Core, "Configuration applied");
                Ok(())
            }
        }
    }
}
