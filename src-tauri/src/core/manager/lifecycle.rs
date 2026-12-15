use super::{CoreManager, RunningMode};
use crate::cmd::StringifyErr as _;
use crate::config::{Config, IVerge};
use crate::core::handle::Handle;
use crate::core::manager::CLASH_LOGGER;
use crate::core::service::{SERVICE_MANAGER, ServiceStatus};
use anyhow::Result;
use clash_verge_logging::{Type, logging};
use scopeguard::defer;
use smartstring::alias::String;
use tauri_plugin_clash_verge_sysinfo;

impl CoreManager {
    pub async fn start_core(&self) -> Result<()> {
        let _guard = self.update_lock.lock().await;
        self.start_core_locked().await
    }

    async fn start_core_locked(&self) -> Result<()> {
        self.prepare_startup().await?;
        defer! {
            self.after_core_process();
        }

        match *self.get_running_mode() {
            RunningMode::Service => self.start_core_by_service().await,
            RunningMode::NotRunning | RunningMode::Sidecar => self.start_core_by_sidecar().await,
        }?;

        #[cfg(target_os = "macos")]
        crate::utils::resolve::dns::sync_public_dns_for_applied_runtime().await;

        // A freshly started core has no pins of its own beyond the core cache file
        // (and only when `store-selected` is on). Put the profile's saved pins back.
        Self::schedule_apply_profile_selected_to_core();

        if crate::config::effective_tun_enabled(
            Config::verge().await.latest_arc().enable_tun_mode,
            crate::config::tun_privilege_available().await,
        ) {
            let mut reset_res = crate::utils::mihomo_ipc::post_traffic_reset().await;
            if reset_res.is_err() {
                tokio::time::sleep(std::time::Duration::from_millis(150)).await;
                reset_res = crate::utils::mihomo_ipc::post_traffic_reset().await;
            }
            if let Err(err) = reset_res {
                logging!(
                    warn,
                    Type::Core,
                    "Reset traffic statistics after core start failed: {err}"
                );
            }
        }

        Ok(())
    }

    pub async fn stop_core(&self) -> Result<()> {
        let _guard = self.update_lock.lock().await;
        self.stop_core_locked().await
    }

    async fn stop_core_locked(&self) -> Result<()> {
        CLASH_LOGGER.clear_logs().await;
        defer! {
            self.after_core_process();
        }

        let stop_res = match *self.get_running_mode() {
            RunningMode::Service => self.stop_core_by_service().await,
            RunningMode::Sidecar => {
                self.stop_core_by_sidecar();
                Ok(())
            }
            RunningMode::NotRunning => Ok(()),
        };

        #[cfg(target_os = "macos")]
        crate::utils::resolve::dns::restore_public_dns().await;

        stop_res
    }

    pub async fn restart_core(&self) -> Result<()> {
        let _guard = self.update_lock.lock().await;
        self.restart_core_locked().await
    }

    async fn restart_core_locked(&self) -> Result<()> {
        logging!(info, Type::Core, "Restarting core");
        self.prepare_runtime_for_restart().await?;
        self.stop_core_locked().await?;
        self.start_core_locked().await
    }

    pub async fn change_core(&self, clash_core: &String) -> Result<(), String> {
        if !IVerge::VALID_CLASH_CORES.contains(&clash_core.as_str()) {
            return Err(format!("Invalid clash core: {}", clash_core).into());
        }

        Config::verge().await.edit_draft(|d| {
            d.clash_core = Some(clash_core.to_owned());
        });
        Config::verge().await.apply();

        let verge_data = Config::verge().await.latest_arc();
        verge_data.save_file().await.map_err(|e| e.to_string())?;

        self.update_config().await.stringify_err()?;
        Ok(())
    }

    async fn prepare_startup(&self) -> Result<()> {
        self.wait_for_service_if_needed().await;

        let value = SERVICE_MANAGER.lock().await.current();
        let mode = match value {
            ServiceStatus::Ready => RunningMode::Service,
            _ => RunningMode::Sidecar,
        };

        self.set_running_mode(mode);
        Ok(())
    }

    fn after_core_process(&self) {
        let app_handle = Handle::app_handle();
        tauri_plugin_clash_verge_sysinfo::set_app_core_mode(app_handle, self.get_running_mode().to_string());
    }

    async fn wait_for_service_if_needed(&self) {
        use crate::{config::Config, constants::timing};
        use backoff::{Error as BackoffError, ExponentialBackoff};

        if matches!(SERVICE_MANAGER.lock().await.current(), ServiceStatus::Ready) {
            return;
        }

        let needs_service = Config::verge().await.latest_arc().enable_tun_mode.unwrap_or(false);

        if !needs_service {
            if crate::core::service::is_service_ipc_path_exists() {
                let mut manager = SERVICE_MANAGER.lock().await;
                if manager.init().await.is_ok() {
                    let _ = manager.refresh().await;
                }
            }
            return;
        }

        // 未安装系统服务时，无需空等数秒重复探测不存在的服务 IPC 路径（直接走 Sidecar 模式）。
        if !crate::core::service::is_service_registered() {
            logging!(
                debug,
                Type::Service,
                "Service is not registered; skipping service wait and starting in sidecar mode"
            );
            return;
        }

        let backoff = ExponentialBackoff {
            initial_interval: timing::SERVICE_WAIT_INTERVAL,
            max_interval: timing::SERVICE_WAIT_INTERVAL,
            max_elapsed_time: Some(timing::SERVICE_WAIT_MAX),
            multiplier: 1.0,
            randomization_factor: 0.0,
            ..Default::default()
        };

        let operation = || async {
            let mut manager = SERVICE_MANAGER.lock().await;

            if matches!(manager.current(), ServiceStatus::Ready) {
                return Ok(());
            }

            manager.init().await.map_err(BackoffError::transient)?;
            let _ = manager.refresh().await;

            match manager.current() {
                ServiceStatus::Ready => Ok(()),
                ServiceStatus::NeedsReinstall => {
                    Err(BackoffError::permanent(anyhow::anyhow!("Service version mismatch")))
                }
                _ => Err(BackoffError::transient(anyhow::anyhow!("Service not ready"))),
            }
        };

        let _ = backoff::future::retry(backoff, operation).await;
    }
}
