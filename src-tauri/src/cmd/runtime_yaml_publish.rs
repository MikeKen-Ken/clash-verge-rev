//! After a profile file is saved, upload the runtime YAML the core is running.
//! This is the same snapshot as the runtime YAML upload button.

use std::{
    collections::HashMap,
    sync::atomic::{AtomicU64, Ordering},
};

use clash_verge_logging::{Type, logging};
use once_cell::sync::Lazy;
use parking_lot::Mutex as SyncMutex;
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
static UPLOAD_HASH_CACHE: Lazy<SyncMutex<UploadHashCache>> =
    Lazy::new(|| SyncMutex::new(UploadHashCache::default()));

#[derive(Default)]
struct UploadHashCache {
    generation: u64,
    endpoint_fingerprint: String,
    hashes: HashMap<String, String>,
}

impl UploadHashCache {
    fn check_needed(&mut self, fingerprint: &str, object_name: &str, payload_hash: &str) -> Option<u64> {
        if self.endpoint_fingerprint != fingerprint {
            self.generation = self.generation.wrapping_add(1);
            self.hashes.clear();
            self.endpoint_fingerprint.clear();
            self.endpoint_fingerprint.push_str(fingerprint);
        }
        if self.hashes.get(object_name).map(String::as_str) == Some(payload_hash) {
            None
        } else {
            Some(self.generation)
        }
    }

    fn record_success(&mut self, expected_gen: u64, fingerprint: &str, object_name: &str, payload_hash: String) {
        if self.generation != expected_gen || self.endpoint_fingerprint != fingerprint {
            return;
        }
        self.hashes.insert(object_name.to_string(), payload_hash);
    }

    fn clear(&mut self) {
        self.generation = self.generation.wrapping_add(1);
        self.endpoint_fingerprint.clear();
        self.hashes.clear();
    }
}

pub(crate) fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = crate::cmd::app_update::Sha256::new();
    hasher.update(bytes);
    hasher.finalize_hex()
}

pub(crate) fn webdav_endpoint_fingerprint(url: &str, username: &str, password: &str) -> String {
    let normalized_url = url.trim().trim_end_matches('/');
    let normalized_user = username.trim();
    let mut hasher = crate::cmd::app_update::Sha256::new();
    for field in [normalized_url, normalized_user, password] {
        hasher.update(&(field.len() as u64).to_be_bytes());
        hasher.update(field.as_bytes());
    }
    hasher.finalize_hex()
}

async fn current_webdav_endpoint_fingerprint() -> String {
    let verge = Config::verge().await.data_arc();
    webdav_endpoint_fingerprint(
        verge.webdav_url.as_deref().unwrap_or(""),
        verge.webdav_username.as_deref().unwrap_or(""),
        verge.webdav_password.as_deref().unwrap_or(""),
    )
}

pub(crate) fn check_webdav_upload_needed(fingerprint: &str, object_name: &str, payload_hash: &str) -> Option<u64> {
    UPLOAD_HASH_CACHE
        .lock()
        .check_needed(fingerprint, object_name, payload_hash)
}

pub(crate) fn record_webdav_upload_success(
    expected_gen: u64,
    fingerprint: &str,
    object_name: &str,
    payload_hash: String,
) {
    UPLOAD_HASH_CACHE
        .lock()
        .record_success(expected_gen, fingerprint, object_name, payload_hash);
}

pub(crate) fn clear_webdav_upload_cache() {
    UPLOAD_HASH_CACHE.lock().clear();
}

async fn upload_runtime_yaml_if_changed(
    fingerprint: &str,
    object_name: &str,
    bytes: Vec<u8>,
) -> anyhow::Result<bool> {
    let payload_hash = sha256_hex(&bytes);
    let Some(cache_gen) = check_webdav_upload_needed(fingerprint, object_name, &payload_hash) else {
        return Ok(false);
    };
    put_remote_runtime_yaml_object(object_name, bytes).await?;
    record_webdav_upload_success(cache_gen, fingerprint, object_name, payload_hash);
    Ok(true)
}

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

    let fingerprint = current_webdav_endpoint_fingerprint().await;
    let primary_uploaded = upload_runtime_yaml_if_changed(&fingerprint, REMOTE_OBJECT, primary_bytes).await?;
    let (has_all, all_uploaded) = if let Some(all_bytes) = all_bytes {
        let uploaded = upload_runtime_yaml_if_changed(&fingerprint, REMOTE_OBJECT_ALL, all_bytes).await?;
        (true, uploaded)
    } else {
        (false, false)
    };
    match (has_all, primary_uploaded, all_uploaded) {
        (true, false, false) | (false, false, _) => {
            logging!(debug, Type::Config, "[订阅更新] 运行配置内容未变化，跳过重复 WebDAV 上传");
        }
        (true, true, true) => {
            logging!(info, Type::Config, "[订阅更新] 已将双份运行配置（纯 UDP 与全量）上传到 WebDAV");
        }
        (true, true, false) => {
            logging!(
                info,
                Type::Config,
                "[订阅更新] 已将纯 UDP 运行配置上传到 WebDAV（全量配置未变化，已跳过）"
            );
        }
        (true, false, true) => {
            logging!(
                info,
                Type::Config,
                "[订阅更新] 已将全量运行配置上传到 WebDAV（纯 UDP 配置未变化，已跳过）"
            );
        }
        (false, true, _) => {
            logging!(info, Type::Config, "[订阅更新] 已将新的运行配置上传到 WebDAV");
        }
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
    use super::{
        UploadHashCache, sha256_hex, webdav_endpoint_fingerprint, webdav_ready_for_runtime_publish,
    };

    #[test]
    fn upload_hash_cache_skips_identical_and_invalidates_on_endpoint_change() {
        let mut cache = UploadHashCache::default();
        let fp1 = webdav_endpoint_fingerprint("https://dav.a.example/", "alice", "pw1");
        let fp2 = webdav_endpoint_fingerprint("https://dav.b.example", "alice", "pw1");
        let h1 = sha256_hex(b"mixed-port: 7890\n");
        let h2 = sha256_hex(b"mixed-port: 7891\n");

        // Before recording success (e.g., failed PUT), subsequent checks still upload.
        let g1 = cache.check_needed(&fp1, "clash-runtime.yaml", &h1).expect("first upload needed");
        assert!(cache.check_needed(&fp1, "clash-runtime.yaml", &h1).is_some());

        // Recording success deduplicates identical object uploads without affecting other objects.
        cache.record_success(g1, &fp1, "clash-runtime.yaml", h1.clone());
        assert!(cache.check_needed(&fp1, "clash-runtime.yaml", &h1).is_none());
        assert!(cache.check_needed(&fp1, "clash-runtime-all.yaml", &h1).is_some());
        assert!(cache.check_needed(&fp1, "clash-runtime.yaml", &h2).is_some());

        // Stale generation from before endpoint switch must not poison the new endpoint cache.
        let stale_gen = cache
            .check_needed(&fp1, "clash-runtime-all.yaml", &h2)
            .expect("all upload needed");
        let g2 = cache
            .check_needed(&fp2, "clash-runtime.yaml", &h1)
            .expect("endpoint change invalidates cache");
        cache.record_success(stale_gen, &fp1, "clash-runtime-all.yaml", h2.clone());
        assert!(cache.check_needed(&fp2, "clash-runtime.yaml", &h1).is_some());
        cache.record_success(g2, &fp2, "clash-runtime.yaml", h1.clone());
        assert!(cache.check_needed(&fp2, "clash-runtime.yaml", &h1).is_none());

        // Explicit clear invalidates cached hashes and bumps generation.
        cache.clear();
        assert!(cache.check_needed(&fp2, "clash-runtime.yaml", &h1).is_some());
        cache.record_success(g2, &fp2, "clash-runtime.yaml", h1.clone());
        assert!(cache.check_needed(&fp2, "clash-runtime.yaml", &h1).is_some());
    }

    #[test]
    fn endpoint_fingerprint_normalizes_slash_and_prevents_field_collision() {
        let a = webdav_endpoint_fingerprint("https://dav.example.com/", " user ", "pass");
        let b = webdav_endpoint_fingerprint("https://dav.example.com", "user", "pass");
        assert_eq!(a, b);

        let c = webdav_endpoint_fingerprint("https://dav.example.com", "ab", "c");
        let d = webdav_endpoint_fingerprint("https://dav.example.com", "a", "bc");
        assert_ne!(c, d);
    }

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
