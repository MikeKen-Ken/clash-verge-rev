//! Shared disk state (`google-region-check-state.json`), node fingerprinting,
//! and `Google` group allowlist enforcement during runtime config enhancement.

use crate::utils::dirs;
use once_cell::sync::Lazy;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_yaml_ng::{Mapping, Value};
use std::collections::{BTreeSet, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub const GOOGLE_CHECK_STATE_FILE: &str = "google-region-check-state.json";
pub const GOOGLE_CHECK_REPORT_FILE: &str = "google-region-check-report.json";
const DEFAULT_URL: &str = "https://gemini.google.com/?hl=en";
const DEFAULT_FALLBACK_URL: &str = "https://play.google.com/store/games";
const DEFAULT_CROSCHECHK_URL: &str = "https://www.youtube.com/premium";

static STATE_FILE_LOCK: Lazy<Mutex<()>> = Lazy::new(|| Mutex::new(()));

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GoogleCheckConfig {
    #[serde(default = "default_url")]
    pub url: String,
    #[serde(default = "default_fallback_url")]
    pub fallback_url: String,
    #[serde(default = "default_crosscheck_url")]
    pub crosscheck_url: String,
    #[serde(default)]
    pub region_regex: String,
    #[serde(default)]
    pub block_keywords: String,
    #[serde(default = "default_true")]
    pub auto_check_enabled: bool,
    #[serde(default = "default_interval_hours")]
    pub auto_check_interval_hours: u64,
    #[serde(default = "default_true")]
    pub auto_apply_on_schedule: bool,
    #[serde(default = "default_probes_per_node")]
    pub probes_per_node: u32,
    #[serde(default = "default_quarantine_days")]
    pub quarantine_days: u32,
    #[serde(default = "default_concurrency")]
    pub concurrency: u32,
    #[serde(default)]
    pub target_clean_count: u32,
    #[serde(default = "default_min_clean_nodes")]
    pub min_clean_nodes: u32,
}

fn default_url() -> String {
    DEFAULT_URL.to_string()
}
fn default_fallback_url() -> String {
    DEFAULT_FALLBACK_URL.to_string()
}
fn default_crosscheck_url() -> String {
    DEFAULT_CROSCHECHK_URL.to_string()
}
fn default_true() -> bool {
    true
}
fn default_interval_hours() -> u64 {
    6
}
fn default_probes_per_node() -> u32 {
    3
}
fn default_quarantine_days() -> u32 {
    7
}
fn default_concurrency() -> u32 {
    12
}
fn default_min_clean_nodes() -> u32 {
    10
}

impl Default for GoogleCheckConfig {
    fn default() -> Self {
        Self {
            url: default_url(),
            fallback_url: default_fallback_url(),
            crosscheck_url: default_crosscheck_url(),
            region_regex: String::new(),
            block_keywords: String::new(),
            auto_check_enabled: true,
            auto_check_interval_hours: default_interval_hours(),
            auto_apply_on_schedule: true,
            probes_per_node: default_probes_per_node(),
            quarantine_days: default_quarantine_days(),
            concurrency: default_concurrency(),
            target_clean_count: 0,
            min_clean_nodes: default_min_clean_nodes(),
        }
    }
}

impl GoogleCheckConfig {
    pub fn normalized(&self) -> Self {
        let url = if self.url.trim().is_empty() {
            default_url()
        } else {
            self.url.trim().to_string()
        };
        Self {
            url,
            fallback_url: self.fallback_url.trim().to_string(),
            crosscheck_url: self.crosscheck_url.trim().to_string(),
            region_regex: self.region_regex.trim().to_string(),
            block_keywords: self.block_keywords.trim().to_string(),
            auto_check_enabled: self.auto_check_enabled,
            auto_check_interval_hours: self.auto_check_interval_hours.clamp(1, 168),
            auto_apply_on_schedule: self.auto_apply_on_schedule,
            probes_per_node: self.probes_per_node.clamp(1, 10),
            quarantine_days: self.quarantine_days.clamp(0, 30),
            concurrency: self.concurrency.clamp(1, 16),
            target_clean_count: self.target_clean_count.clamp(0, 100),
            min_clean_nodes: self.min_clean_nodes.clamp(1, 50),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GoogleNodeQuarantineEntry {
    pub key: String,
    pub proxy_name: String,
    #[serde(default)]
    pub fingerprint: String,
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub region: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    pub quarantined_at: i64,
    pub expires_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GoogleNodeAllowlist {
    pub enabled: bool,
    pub updated_at: i64,
    #[serde(default)]
    pub fingerprints: Vec<String>,
    #[serde(default)]
    pub names: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GoogleCheckDiskState {
    #[serde(default = "default_state_version")]
    pub v: u32,
    #[serde(default)]
    pub updated_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub config: Option<GoogleCheckConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_run_at: Option<i64>,
    #[serde(default)]
    pub quarantine: HashMap<String, GoogleNodeQuarantineEntry>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub report: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allowlist: Option<GoogleNodeAllowlist>,
}

fn default_state_version() -> u32 {
    1
}

impl Default for GoogleCheckDiskState {
    fn default() -> Self {
        Self {
            v: 1,
            updated_at: 0,
            config: None,
            last_run_at: None,
            quarantine: HashMap::new(),
            report: None,
            allowlist: None,
        }
    }
}

pub fn google_check_state_path() -> Option<PathBuf> {
    dirs::app_home_dir()
        .ok()
        .map(|d| d.join(GOOGLE_CHECK_STATE_FILE))
}

fn google_check_report_path_for(state_path: &Path) -> PathBuf {
    state_path
        .parent()
        .unwrap_or_else(|| Path::new("."))
        .join(GOOGLE_CHECK_REPORT_FILE)
}

fn normalized_string_set(items: &[String]) -> BTreeSet<&str> {
    items
        .iter()
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .collect()
}

pub fn allowlist_sets_equal(
    prev: Option<&GoogleNodeAllowlist>,
    next: &GoogleNodeAllowlist,
) -> bool {
    let Some(prev) = prev else {
        return false;
    };
    prev.enabled == next.enabled
        && normalized_string_set(&prev.fingerprints) == normalized_string_set(&next.fingerprints)
        && normalized_string_set(&prev.names) == normalized_string_set(&next.names)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct GoogleCheckMetaRef<'a> {
    v: u32,
    updated_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    config: Option<&'a GoogleCheckConfig>,
    #[serde(skip_serializing_if = "Option::is_none")]
    last_run_at: Option<i64>,
    quarantine: &'a HashMap<String, GoogleNodeQuarantineEntry>,
    #[serde(skip_serializing_if = "Option::is_none")]
    allowlist: Option<&'a GoogleNodeAllowlist>,
}

fn write_atomic_json(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| "invalid google-check state path".to_string())?;
    std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let stem = path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("google-region-check");
    let tmp_path = parent.join(format!(".{stem}-{nonce}.tmp"));
    std::fs::write(&tmp_path, bytes).map_err(|e| e.to_string())?;
    let mut last_err = None;
    for _ in 0..3 {
        match std::fs::rename(&tmp_path, path) {
            Ok(()) => return Ok(()),
            Err(err) => {
                last_err = Some(err.to_string());
                std::thread::sleep(Duration::from_millis(10));
            }
        }
    }
    let _ = std::fs::remove_file(&tmp_path);
    Err(last_err.unwrap_or_else(|| "rename failed".to_string()))
}

/// Lightweight read that skips the full node report file.
pub fn load_google_check_meta() -> Option<GoogleCheckDiskState> {
    let path = google_check_state_path()?;
    load_google_check_meta_at(&path)
}

fn load_google_check_meta_at(path: &Path) -> Option<GoogleCheckDiskState> {
    let _guard = STATE_FILE_LOCK.lock();
    let raw = std::fs::read_to_string(path).ok()?;
    let mut state = serde_json::from_str::<GoogleCheckDiskState>(&raw).ok()?;
    state.report = None;
    Some(state)
}

pub fn load_google_check_disk_state() -> Option<GoogleCheckDiskState> {
    let path = google_check_state_path()?;
    load_google_check_disk_state_at(&path)
}

fn load_google_check_disk_state_at(path: &Path) -> Option<GoogleCheckDiskState> {
    let _guard = STATE_FILE_LOCK.lock();
    let raw = std::fs::read_to_string(path).ok()?;
    let mut state = serde_json::from_str::<GoogleCheckDiskState>(&raw).ok()?;
    if state.report.is_none() {
        let report_path = google_check_report_path_for(path);
        if let Ok(report_raw) = std::fs::read_to_string(&report_path)
            && let Ok(report_val) = serde_json::from_str::<serde_json::Value>(&report_raw)
        {
            state.report = Some(report_val);
        }
    }
    Some(state)
}

pub fn save_google_check_disk_state(state: &GoogleCheckDiskState) -> Result<(), String> {
    let path =
        google_check_state_path().ok_or_else(|| "cannot resolve app home dir".to_string())?;
    save_google_check_disk_state_at(&path, state)
}

/// 在同一文件锁内读取磁盘最新状态、应用增量修改并原子写回，避免长耗时后台任务覆盖并发修改。
pub fn update_google_check_disk_state<F>(mutate: F) -> Result<GoogleCheckDiskState, String>
where
    F: FnOnce(&mut GoogleCheckDiskState),
{
    let path =
        google_check_state_path().ok_or_else(|| "cannot resolve app home dir".to_string())?;
    update_google_check_disk_state_at(&path, mutate)
}

fn update_google_check_disk_state_at<F>(
    path: &Path,
    mutate: F,
) -> Result<GoogleCheckDiskState, String>
where
    F: FnOnce(&mut GoogleCheckDiskState),
{
    let _guard = STATE_FILE_LOCK.lock();
    let mut state = match std::fs::read_to_string(path) {
        Ok(raw) if !raw.trim().is_empty() => {
            serde_json::from_str::<GoogleCheckDiskState>(&raw).unwrap_or_default()
        }
        _ => GoogleCheckDiskState::default(),
    };
    mutate(&mut state);
    write_google_check_disk_state_unlocked(path, &state)?;
    Ok(state)
}

fn save_google_check_disk_state_at(
    path: &Path,
    state: &GoogleCheckDiskState,
) -> Result<(), String> {
    let _guard = STATE_FILE_LOCK.lock();
    write_google_check_disk_state_unlocked(path, state)
}

fn write_google_check_disk_state_unlocked(
    path: &Path,
    state: &GoogleCheckDiskState,
) -> Result<(), String> {
    if let Some(ref report) = state.report {
        let report_path = google_check_report_path_for(path);
        let report_bytes = serde_json::to_vec(report).map_err(|e| e.to_string())?;
        write_atomic_json(&report_path, &report_bytes)?;
    }
    let meta = GoogleCheckMetaRef {
        v: state.v,
        updated_at: state.updated_at,
        config: state.config.as_ref(),
        last_run_at: state.last_run_at,
        quarantine: &state.quarantine,
        allowlist: state.allowlist.as_ref(),
    };
    let bytes = serde_json::to_vec(&meta).map_err(|e| e.to_string())?;
    write_atomic_json(path, &bytes)
}

pub fn read_google_check_disk_state_json() -> Result<Option<serde_json::Value>, String> {
    let path =
        google_check_state_path().ok_or_else(|| "cannot resolve app home dir".to_string())?;
    read_google_check_disk_state_json_at(&path)
}

fn read_google_check_disk_state_json_at(path: &Path) -> Result<Option<serde_json::Value>, String> {
    let _guard = STATE_FILE_LOCK.lock();
    if !path.exists() {
        return Ok(None);
    }
    let raw = std::fs::read_to_string(path).map_err(|e| e.to_string())?;
    if raw.trim().is_empty() {
        return Ok(None);
    }
    let mut parsed: serde_json::Value = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
    let Some(obj) = parsed.as_object_mut() else {
        return Ok(None);
    };
    if obj.get("report").is_none_or(serde_json::Value::is_null) {
        let report_path = google_check_report_path_for(path);
        if report_path.exists()
            && let Ok(report_raw) = std::fs::read_to_string(&report_path)
            && let Ok(report_val) = serde_json::from_str::<serde_json::Value>(&report_raw)
        {
            obj.insert("report".to_string(), report_val);
        }
    }
    Ok(Some(parsed))
}

pub fn write_google_check_disk_state_json(raw: serde_json::Value) -> Result<(), String> {
    let path =
        google_check_state_path().ok_or_else(|| "cannot resolve app home dir".to_string())?;
    write_google_check_disk_state_json_at(&path, raw)
}

fn write_google_check_disk_state_json_at(
    path: &Path,
    mut raw: serde_json::Value,
) -> Result<(), String> {
    let Some(obj) = raw.as_object_mut() else {
        return Err("google check state must be a JSON object".to_string());
    };
    let _guard = STATE_FILE_LOCK.lock();
    if let Some(report_val) = obj.remove("report")
        && report_val.is_object()
    {
        let report_path = google_check_report_path_for(path);
        let report_bytes = serde_json::to_vec(&report_val).map_err(|e| e.to_string())?;
        write_atomic_json(&report_path, &report_bytes)?;
    }
    let bytes = serde_json::to_vec(&raw).map_err(|e| e.to_string())?;
    write_atomic_json(path, &bytes)
}

fn yaml_value_to_trimmed_lower(val: Option<&Value>) -> String {
    match val {
        Some(Value::String(s)) => s.trim().to_ascii_lowercase(),
        Some(Value::Number(n)) => n.to_string().trim().to_ascii_lowercase(),
        Some(Value::Bool(b)) => b.to_string(),
        _ => String::new(),
    }
}

fn yaml_nested_str<'a>(map: &'a Mapping, keys: &[&str]) -> Option<&'a Value> {
    let mut cur: Option<&'a Value> = None;
    for (idx, key) in keys.iter().enumerate() {
        let m = if idx == 0 {
            map
        } else {
            cur?.as_mapping()?
        };
        cur = m.get(*key);
    }
    cur
}

fn first_non_empty(candidates: &[Option<&Value>]) -> String {
    for c in candidates {
        let s = yaml_value_to_trimmed_lower(*c);
        if !s.is_empty() {
            return s;
        }
    }
    String::new()
}

/// Exact Rust mirror of `src/services/google-node-allowlist.ts:buildGoogleNodeFingerprint`.
pub fn build_google_node_fingerprint(proxy: &Mapping) -> String {
    let ptype = yaml_value_to_trimmed_lower(proxy.get("type"));
    let server = yaml_value_to_trimmed_lower(proxy.get("server"));
    let port = yaml_value_to_trimmed_lower(proxy.get("port"));
    if ptype.is_empty() || server.is_empty() || port.is_empty() {
        return String::new();
    }

    let sni = first_non_empty(&[
        proxy.get("servername"),
        proxy.get("sni"),
        yaml_nested_str(proxy, &["ws-opts", "headers", "Host"]),
    ]);
    let path = first_non_empty(&[
        yaml_nested_str(proxy, &["ws-opts", "path"]),
        yaml_nested_str(proxy, &["grpc-opts", "grpc-service-name"]),
        yaml_nested_str(proxy, &["h2-opts", "path"]),
        yaml_nested_str(proxy, &["http-opts", "path"]),
    ]);
    let auth = first_non_empty(&[
        proxy.get("uuid"),
        proxy.get("password"),
        proxy.get("username"),
    ]);
    let cipher = yaml_value_to_trimmed_lower(proxy.get("cipher"));
    let reality = first_non_empty(&[
        yaml_nested_str(proxy, &["reality-opts", "public-key"]),
        yaml_nested_str(proxy, &["reality-opts", "short-id"]),
    ]);
    let plugin = yaml_value_to_trimmed_lower(proxy.get("plugin"));
    let plugin_host = yaml_value_to_trimmed_lower(yaml_nested_str(proxy, &["plugin-opts", "host"]));

    let extras: Vec<String> = [sni, path, auth, cipher, reality, plugin, plugin_host]
        .into_iter()
        .filter(|s| !s.is_empty())
        .collect();
    if extras.is_empty() {
        format!("{ptype}|{server}:{port}")
    } else {
        format!("{ptype}|{server}:{port}|{}", extras.join("|"))
    }
}

fn is_builtin_policy_name(name: &str) -> bool {
    matches!(
        name,
        "DIRECT" | "REJECT" | "REJECT-DROP" | "PASS" | "COMPATIBLE"
    )
}

pub fn apply_google_allowlist(config: Mapping) -> Mapping {
    let allowlist = load_google_check_meta().and_then(|s| s.allowlist);
    apply_google_allowlist_with_list(config, allowlist.as_ref())
}

fn apply_google_allowlist_with_list(
    mut config: Mapping,
    allowlist: Option<&GoogleNodeAllowlist>,
) -> Mapping {
    let Some(allowlist) = allowlist else {
        return config;
    };
    if !allowlist.enabled
        || (allowlist.fingerprints.is_empty() && allowlist.names.is_empty())
    {
        return config;
    }

    let allowed_fps: HashSet<&str> = allowlist
        .fingerprints
        .iter()
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .collect();
    let allowed_names: HashSet<&str> = allowlist
        .names
        .iter()
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .collect();

    let mut fp_by_name: HashMap<String, String> = HashMap::new();
    if let Some(Value::Sequence(proxies)) = config.get("proxies") {
        for proxy in proxies {
            if let Some(map) = proxy.as_mapping()
                && let Some(name) = map.get("name").and_then(Value::as_str)
            {
                let fp = build_google_node_fingerprint(map);
                if !fp.is_empty() {
                    fp_by_name.insert(name.to_string(), fp);
                }
            }
        }
    }

    let mut group_names: HashSet<String> = HashSet::new();
    if let Some(Value::Sequence(groups)) = config.get("proxy-groups") {
        for g in groups {
            if let Some(name) = g
                .as_mapping()
                .and_then(|m| m.get("name"))
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                group_names.insert(name.to_string());
            }
        }
    }

    if let Some(Value::Sequence(groups)) = config.get_mut("proxy-groups") {
        for g in groups {
            let Some(group_map) = g.as_mapping_mut() else {
                continue;
            };
            if group_map.get("name").and_then(Value::as_str) != Some("Google") {
                continue;
            }
            let Some(Value::Sequence(members)) = group_map.get("proxies") else {
                continue;
            };
            let mut filtered_leaves: Vec<Value> = Vec::new();
            let mut preserved_non_leaves: Vec<Value> = Vec::new();
            for item in members {
                let Some(name) = item.as_str() else {
                    preserved_non_leaves.push(item.clone());
                    continue;
                };
                if is_builtin_policy_name(name) || group_names.contains(name) {
                    preserved_non_leaves.push(item.clone());
                    continue;
                }
                let allowed = match fp_by_name.get(name) {
                    Some(fp) if !fp.is_empty() && !allowed_fps.is_empty() => {
                        allowed_fps.contains(fp.as_str())
                    }
                    _ => allowed_names.contains(name.trim()),
                };
                if allowed {
                    filtered_leaves.push(item.clone());
                }
            }
            // Safety floor: if allowlist matches 0 leaf nodes, keep existing Google group list.
            if filtered_leaves.is_empty() {
                return config;
            }
            filtered_leaves.extend(preserved_non_leaves);
            group_map.insert(Value::String("proxies".into()), Value::Sequence(filtered_leaves));
            break;
        }
    }

    config
}

#[cfg(test)]
mod tests {
    use super::{
        GoogleCheckDiskState, GoogleNodeAllowlist, allowlist_sets_equal,
        apply_google_allowlist_with_list, build_google_node_fingerprint,
        google_check_report_path_for, load_google_check_disk_state_at, load_google_check_meta_at,
        read_google_check_disk_state_json_at, save_google_check_disk_state_at,
        write_google_check_disk_state_json_at,
    };
    use serde_yaml_ng::{Mapping, Value};

    #[test]
    fn fingerprint_matches_frontend_format() {
        let yaml = r#"
type: VLESS
server: Example.COM
port: 443
servername: sni.example.com
uuid: ABC-123
reality-opts:
  public-key: PubKey1
"#;
        let map: Mapping = serde_yaml_ng::from_str(yaml).expect("valid yaml");
        assert_eq!(
            build_google_node_fingerprint(&map),
            "vless|example.com:443|sni.example.com|abc-123|pubkey1"
        );
    }

    #[test]
    fn apply_google_allowlist_filters_and_preserves_floor_when_empty() {
        let cfg_yaml = r#"
proxies:
  - name: jp-good
    type: ss
    server: jp.example.com
    port: 8388
    password: pw1
  - name: jp-bad
    type: ss
    server: jp2.example.com
    port: 8388
    password: pw2
proxy-groups:
  - name: Auto
    type: fallback
    proxies: [jp-good, jp-bad]
  - name: Google
    type: fallback
    proxies: [jp-good, jp-bad, Auto]
"#;
        let cfg: Mapping = serde_yaml_ng::from_str(cfg_yaml).expect("valid yaml");
        let allow = GoogleNodeAllowlist {
            enabled: true,
            updated_at: 100,
            fingerprints: vec!["ss|jp.example.com:8388|pw1".to_string()],
            names: vec!["jp-good".to_string()],
        };
        let out = apply_google_allowlist_with_list(cfg.clone(), Some(&allow));
        let google_list: Vec<&str> = out["proxy-groups"][1]["proxies"]
            .as_sequence()
            .expect("seq")
            .iter()
            .filter_map(Value::as_str)
            .collect();
        assert_eq!(google_list, vec!["jp-good", "Auto"]);

        // Empty match must keep original list untouched.
        let miss = GoogleNodeAllowlist {
            enabled: true,
            updated_at: 200,
            fingerprints: vec!["ss|missing.example.com:443|none".to_string()],
            names: vec!["missing".to_string()],
        };
        let untouched = apply_google_allowlist_with_list(cfg, Some(&miss));
        let untouched_list: Vec<&str> = untouched["proxy-groups"][1]["proxies"]
            .as_sequence()
            .expect("seq")
            .iter()
            .filter_map(Value::as_str)
            .collect();
        assert_eq!(untouched_list, vec!["jp-good", "jp-bad", "Auto"]);
    }

    #[test]
    fn disk_state_roundtrips_atomically() {
        let dir = std::env::temp_dir().join(format!(
            "rocketx-gcheck-state-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        let path = dir.join("google-region-check-state.json");
        let state = GoogleCheckDiskState {
            v: 1,
            updated_at: 42,
            last_run_at: Some(99),
            ..GoogleCheckDiskState::default()
        };
        save_google_check_disk_state_at(&path, &state).expect("save ok");
        let loaded = load_google_check_disk_state_at(&path).expect("load ok");
        assert_eq!(loaded.updated_at, 42);
        assert_eq!(loaded.last_run_at, Some(99));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn allowlist_sets_equal_ignores_order_duplicates_and_updated_at() {
        let prev = GoogleNodeAllowlist {
            enabled: true,
            updated_at: 1,
            fingerprints: vec!["b".into(), "a".into(), "a".into()],
            names: vec!["n2".into(), "n1".into()],
        };
        let same = GoogleNodeAllowlist {
            enabled: true,
            updated_at: 999,
            fingerprints: vec![" a ".into(), "b".into()],
            names: vec!["n1".into(), "n2".into(), "n1".into()],
        };
        let diff = GoogleNodeAllowlist {
            enabled: true,
            updated_at: 999,
            fingerprints: vec!["a".into(), "c".into()],
            names: vec!["n1".into(), "n2".into()],
        };
        assert!(!allowlist_sets_equal(None, &same));
        assert!(allowlist_sets_equal(Some(&prev), &same));
        assert!(!allowlist_sets_equal(Some(&prev), &diff));
    }

    #[test]
    fn split_report_file_roundtrips_and_reads_legacy_embedded_report() {
        let dir = std::env::temp_dir().join(format!(
            "rocketx-gcheck-split-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        let path = dir.join("google-region-check-state.json");
        let report = serde_json::json!({ "version": 2, "nodes": [{ "proxyName": "jp-1" }] });
        let state = GoogleCheckDiskState {
            v: 1,
            updated_at: 10,
            last_run_at: Some(20),
            report: Some(report.clone()),
            ..GoogleCheckDiskState::default()
        };
        save_google_check_disk_state_at(&path, &state).expect("save ok");
        let meta_raw = std::fs::read_to_string(&path).expect("read meta");
        assert!(!meta_raw.contains("jp-1"));
        assert!(google_check_report_path_for(&path).exists());
        assert!(load_google_check_meta_at(&path).expect("meta ok").report.is_none());
        assert_eq!(
            load_google_check_disk_state_at(&path).expect("full ok").report,
            Some(report.clone())
        );

        let merged_json = read_google_check_disk_state_json_at(&path)
            .expect("json read ok")
            .expect("some");
        assert_eq!(merged_json["report"], report);

        // Null report write must preserve existing report file.
        write_google_check_disk_state_json_at(
            &path,
            serde_json::json!({ "v": 1, "updatedAt": 30, "report": null }),
        )
        .expect("meta write ok");
        assert_eq!(
            load_google_check_disk_state_at(&path).expect("still has report").report,
            Some(report.clone())
        );

        // Legacy monolithic state with embedded report remains readable.
        let legacy_dir = dir.join("legacy");
        std::fs::create_dir_all(&legacy_dir).expect("mkdir");
        let legacy_path = legacy_dir.join("google-region-check-state.json");
        std::fs::write(
            &legacy_path,
            serde_json::json!({ "v": 1, "updatedAt": 5, "report": report }).to_string(),
        )
        .expect("write legacy");
        assert_eq!(
            load_google_check_disk_state_at(&legacy_path).expect("legacy ok").report,
            Some(report)
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}
