#[cfg(target_os = "macos")]
use clash_verge_logging::{Type, logging};
#[cfg(target_os = "macos")]
use once_cell::sync::Lazy;
#[cfg(any(target_os = "macos", test))]
use serde_yaml_ng::{Mapping, Value};
#[cfg(target_os = "macos")]
use tokio::sync::Mutex;

#[cfg(target_os = "macos")]
const MACOS_TUN_PUBLIC_DNS: &str = "223.6.6.6";

#[cfg(target_os = "macos")]
static DNS_SCRIPT_LOCK: Lazy<Mutex<()>> = Lazy::new(|| Mutex::new(()));

/// Pure predicate: returns true when an applied runtime config requires overriding
/// macOS system DNS to prevent TUN fake-ip resolution loops.
#[cfg(any(target_os = "macos", test))]
pub(crate) fn runtime_requires_macos_public_dns(config: &Mapping) -> bool {
    let tun_enabled = config
        .get(Value::from("tun"))
        .and_then(Value::as_mapping)
        .and_then(|tun| tun.get(Value::from("enable")))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if !tun_enabled {
        return false;
    }

    let enhanced_mode = config
        .get(Value::from("dns"))
        .and_then(Value::as_mapping)
        .and_then(|dns| dns.get(Value::from("enhanced-mode")))
        .and_then(Value::as_str)
        .unwrap_or("fake-ip");

    enhanced_mode == "fake-ip"
}

#[cfg(target_os = "macos")]
pub async fn sync_public_dns_for_applied_runtime() {
    let _guard = DNS_SCRIPT_LOCK.lock().await;
    if crate::core::handle::Handle::global().is_exiting() {
        restore_public_dns_locked().await;
        return;
    }

    let should_override = crate::config::Config::runtime()
        .await
        .latest_arc()
        .config
        .as_ref()
        .is_some_and(runtime_requires_macos_public_dns);

    if should_override {
        set_public_dns_locked(MACOS_TUN_PUBLIC_DNS.to_string()).await;
    } else {
        restore_public_dns_locked().await;
    }
}

#[cfg(target_os = "macos")]
pub async fn set_public_dns(dns_server: String) {
    let _guard = DNS_SCRIPT_LOCK.lock().await;
    if crate::core::handle::Handle::global().is_exiting() {
        return;
    }
    set_public_dns_locked(dns_server).await;
}

#[cfg(target_os = "macos")]
async fn set_public_dns_locked(dns_server: String) {
    use crate::{core::handle, utils::dirs};
    use tauri_plugin_shell::ShellExt as _;

    let Some(app_handle) = handle::Handle::try_app_handle() else {
        return;
    };

    logging!(info, Type::Config, "try to set system dns");
    let resource_dir = match dirs::app_resources_dir() {
        Ok(dir) => dir,
        Err(e) => {
            logging!(error, Type::Config, "Failed to get resource directory: {}", e);
            return;
        }
    };
    let script = resource_dir.join("set_dns.sh");
    if !script.exists() {
        logging!(error, Type::Config, "set_dns.sh not found");
        return;
    }
    let script = script.to_string_lossy().into_owned();
    let state_dir = dirs::app_home_dir().unwrap_or(resource_dir);
    match app_handle
        .shell()
        .command("bash")
        .args([script, dns_server])
        .current_dir(state_dir)
        .status()
        .await
    {
        Ok(status) => {
            if status.success() {
                logging!(info, Type::Config, "set system dns successfully");
            } else {
                let code = status.code().unwrap_or(-1);
                logging!(error, Type::Config, "set system dns failed: {code}");
            }
        }
        Err(err) => {
            logging!(error, Type::Config, "set system dns failed: {err}");
        }
    }
}

#[cfg(target_os = "macos")]
pub async fn restore_public_dns() {
    let _guard = DNS_SCRIPT_LOCK.lock().await;
    restore_public_dns_locked().await;
}

#[cfg(target_os = "macos")]
async fn restore_public_dns_locked() {
    use crate::{core::handle, utils::dirs};
    use tauri_plugin_shell::ShellExt as _;

    let Some(app_handle) = handle::Handle::try_app_handle() else {
        return;
    };

    let resource_dir = match dirs::app_resources_dir() {
        Ok(dir) => dir,
        Err(e) => {
            logging!(error, Type::Config, "Failed to get resource directory: {}", e);
            return;
        }
    };
    let state_dir = dirs::app_home_dir().unwrap_or_else(|_| resource_dir.clone());
    if !state_dir.join(".original_dns.txt").exists() {
        return;
    }

    logging!(info, Type::Config, "try to unset system dns");
    let script = resource_dir.join("unset_dns.sh");
    if !script.exists() {
        logging!(error, Type::Config, "unset_dns.sh not found");
        return;
    }
    let script = script.to_string_lossy().into_owned();
    match app_handle
        .shell()
        .command("bash")
        .args([script])
        .current_dir(state_dir)
        .status()
        .await
    {
        Ok(status) => {
            if status.success() {
                logging!(info, Type::Config, "unset system dns successfully");
            } else {
                let code = status.code().unwrap_or(-1);
                logging!(error, Type::Config, "unset system dns failed: {code}");
            }
        }
        Err(err) => {
            logging!(error, Type::Config, "unset system dns failed: {err}");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::runtime_requires_macos_public_dns;
    use serde_yaml_ng::{Mapping, Value};

    #[test]
    fn requires_public_dns_only_when_tun_enabled_and_fake_ip() {
        let mut cfg = Mapping::new();
        assert!(!runtime_requires_macos_public_dns(&cfg));

        let mut tun = Mapping::new();
        tun.insert(Value::from("enable"), Value::Bool(true));
        cfg.insert(Value::from("tun"), Value::Mapping(tun));
        assert!(runtime_requires_macos_public_dns(&cfg));

        let mut dns = Mapping::new();
        dns.insert(Value::from("enhanced-mode"), Value::String("redir-host".into()));
        cfg.insert(Value::from("dns"), Value::Mapping(dns.clone()));
        assert!(!runtime_requires_macos_public_dns(&cfg));

        dns.insert(Value::from("enhanced-mode"), Value::String("fake-ip".into()));
        cfg.insert(Value::from("dns"), Value::Mapping(dns));
        assert!(runtime_requires_macos_public_dns(&cfg));
    }
}
