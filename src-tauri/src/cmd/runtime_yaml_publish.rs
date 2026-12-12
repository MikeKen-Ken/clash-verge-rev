//! After a profile file is saved, upload the runtime YAML the core is running.
//! This is the same snapshot as the runtime YAML upload button.

use std::sync::atomic::{AtomicU64, Ordering};

use clash_verge_logging::{Type, logging};
use tokio::sync::Mutex;

use crate::{
    cmd::runtime_yaml_transfer::{
        LOCAL_ALL_MERGE_DESC, REMOTE_OBJECT, REMOTE_OBJECT_ALL, current_runtime_yaml, is_local_runtime_yaml_all_slot,
        is_local_runtime_yaml_slot, put_remote_runtime_yaml_object, validate_runtime_yaml,
    },
    config::{Config, PrfItem},
    core::handle::Handle,
    enhance,
    process::AsyncHandler,
};

static PUBLISH_SEQ: AtomicU64 = AtomicU64::new(0);
static PUBLISH_LOCK: Mutex<()> = Mutex::const_new(());

pub(crate) fn webdav_ready_for_runtime_publish(url: &str, username: &str, password: &str) -> bool {
    !username.trim().is_empty()
        && !password.trim().is_empty()
        && url.trim().to_ascii_lowercase().starts_with("https://")
}

async fn runtime_webdav_configured() -> bool {
    let verge = Config::verge().await.data_arc();
    webdav_ready_for_runtime_publish(
        verge.webdav_url.as_deref().unwrap_or(""),
        verge.webdav_username.as_deref().unwrap_or(""),
        verge.webdav_password.as_deref().unwrap_or(""),
    )
}

pub(crate) fn is_local_merge_backup(item: &PrfItem) -> bool {
    if item.itype.as_deref() != Some("local") {
        return false;
    }
    if item.desc.as_deref() == Some("auto backup before merge") {
        return true;
    }
    item.name
        .as_deref()
        .and_then(|name| name.strip_prefix("Local-backup-"))
        .is_some_and(|suffix| !suffix.is_empty() && suffix.bytes().all(|b| b.is_ascii_digit()))
}

pub(crate) fn is_local_all_merge_profile(item: &PrfItem) -> bool {
    item.itype.as_deref() == Some("local")
        && (item.desc.as_deref() == Some(LOCAL_ALL_MERGE_DESC) || item.name.as_deref() == Some("Local-All"))
}

pub(crate) fn is_primary_merge_target(item: &PrfItem) -> bool {
    item.itype.as_deref() == Some("local")
        && !is_local_merge_backup(item)
        && !is_local_runtime_yaml_slot(item)
        && !is_local_runtime_yaml_all_slot(item)
        && !is_local_all_merge_profile(item)
}

pub(crate) fn is_hidden_companion_or_backup(item: &PrfItem) -> bool {
    is_local_merge_backup(item) || is_local_all_merge_profile(item) || is_local_runtime_yaml_all_slot(item)
}

async fn find_merged_local_pair() -> Option<(String, String, Option<String>)> {
    let profiles = Config::profiles().await.latest_arc();
    let items = profiles.items.as_ref()?;
    let all_uid = items
        .iter()
        .find(|item| is_local_all_merge_profile(item))
        .and_then(|item| item.uid.as_ref())
        .map(|s| s.to_string())?;
    let udp_uid = items
        .iter()
        .find(|item| is_primary_merge_target(item))
        .and_then(|item| item.uid.as_ref())
        .map(|s| s.to_string())?;
    let current_uid = profiles.get_current().map(|s| s.to_string());
    let is_pair_active = matches!(
        current_uid.as_deref(),
        Some(cur) if cur == udp_uid || cur == all_uid
    );
    if !is_pair_active {
        return None;
    }
    Some((udp_uid, all_uid, current_uid))
}

async fn desktop_mode_is_rule() -> bool {
    let clash = Config::clash().await.latest_arc();
    match clash.0.get("mode").and_then(|v| v.as_str()) {
        None => true,
        Some(m) => m.eq_ignore_ascii_case("rule"),
    }
}

async fn render_profile_runtime_yaml(uid: &str, current_uid: Option<&str>, is_rule_mode: bool) -> anyhow::Result<String> {
    if is_rule_mode && current_uid == Some(uid) {
        return current_runtime_yaml().await;
    }
    let mapping = enhance::enhance_for_profile_rule_mode(uid).await;
    serde_yaml_ng::to_string(&mapping).map_err(|e| anyhow::anyhow!("failed to convert config to yaml: {e}"))
}

/// Upload the runtime already loaded by the core (plus the companion all-nodes variant if present).
/// Profile files are left as they are. A newer call replaces an older snapshot that has not started its WebDAV write.
pub async fn publish_running_runtime_yaml() -> anyhow::Result<()> {
    let seq = PUBLISH_SEQ.fetch_add(1, Ordering::SeqCst) + 1;
    let _guard = PUBLISH_LOCK.lock().await;
    if PUBLISH_SEQ.load(Ordering::SeqCst) != seq {
        logging!(info, Type::Config, "[订阅更新] 已有更新的运行配置等待上传，跳过旧快照");
        return Ok(());
    }

    let is_rule_mode = desktop_mode_is_rule().await;
    let pair = find_merged_local_pair().await;
    let (primary_bytes, all_bytes) = if let Some((udp_uid, all_uid, current_uid)) = pair {
        let udp_content = render_profile_runtime_yaml(&udp_uid, current_uid.as_deref(), is_rule_mode).await?;
        validate_runtime_yaml(&udp_content)?;
        let all_content = render_profile_runtime_yaml(&all_uid, current_uid.as_deref(), is_rule_mode).await?;
        validate_runtime_yaml(&all_content)?;
        (udp_content.into_bytes(), Some(all_content.into_bytes()))
    } else {
        let current_uid = Config::profiles().await.latest_arc().get_current().map(|s| s.to_string());
        let content = if !is_rule_mode && let Some(uid) = current_uid.as_deref() {
            render_profile_runtime_yaml(uid, None, false).await?
        } else {
            current_runtime_yaml().await?
        };
        validate_runtime_yaml(&content)?;
        (content.into_bytes(), None)
    };

    put_remote_runtime_yaml_object(REMOTE_OBJECT, primary_bytes).await?;
    if let Some(all_bytes) = all_bytes {
        put_remote_runtime_yaml_object(REMOTE_OBJECT_ALL, all_bytes).await?;
        logging!(info, Type::Config, "[订阅更新] 已将双份运行配置（纯 UDP 与全量）上传到 WebDAV");
    } else {
        logging!(info, Type::Config, "[订阅更新] 已将新的运行配置上传到 WebDAV");
    }
    if let Err(err) = crate::feat::upload_proxy_pricing_webdav().await {
        logging!(warn, Type::Network, "伴随运行配置上传节点价格配置失败: {err}");
    }
    Ok(())
}

pub async fn schedule_runtime_yaml_publish() {
    if Handle::global().is_exiting() || !runtime_webdav_configured().await {
        return;
    }

    AsyncHandler::spawn(move || async move {
        if let Err(err) = publish_running_runtime_yaml().await {
            logging!(warn, Type::Config, "[订阅更新] 未能把新的运行配置上传到 WebDAV: {err}");
        }
    });
}

#[cfg(test)]
mod tests {
    use super::webdav_ready_for_runtime_publish;

    #[test]
    fn https_account_can_publish_runtime_yaml() {
        assert!(webdav_ready_for_runtime_publish(
            "https://dav.example.com/remote.php/dav/files/user",
            "user",
            "secret"
        ));
    }

    #[test]
    fn incomplete_or_insecure_webdav_does_not_publish() {
        assert!(!webdav_ready_for_runtime_publish(
            "http://dav.example.com",
            "user",
            "secret"
        ));
        assert!(!webdav_ready_for_runtime_publish(
            "https://dav.example.com",
            "",
            "secret"
        ));
        assert!(!webdav_ready_for_runtime_publish(
            "https://dav.example.com",
            "user",
            "  "
        ));
        assert!(!webdav_ready_for_runtime_publish("", "user", "secret"));
    }
}
