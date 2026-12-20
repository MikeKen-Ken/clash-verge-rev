use crate::{
    config::Config,
    constants::files::PROXY_PRICING,
    core::backup::WebDavClient,
    utils::dirs,
};
use anyhow::{Context as _, Result, bail};
use clash_verge_logging::{Type, logging};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
};
use tokio::{fs, sync::Mutex};

pub const REMOTE_PROXY_PRICING_OBJECT: &str = "clash-proxy-pricing.json";
pub const MAX_PROXY_PRICING_BYTES: usize = 1024 * 1024;
const MIN_MULTIPLIER: f64 = 0.05;
const MAX_NODE_MULTIPLIER: f64 = 20.0;

static PRICING_LOCK: Mutex<()> = Mutex::const_new(());
static PRICING_TMP_SEQ: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ProxyPricingConfig {
    #[serde(default = "default_version")]
    pub v: u32,
    #[serde(default = "default_enabled")]
    pub enabled: bool,
    #[serde(default = "default_sensitivity")]
    pub sensitivity: String,
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub subscription_tiers: HashMap<String, String>,
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub subscription_name_tiers: HashMap<String, String>,
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub node_sources: HashMap<String, String>,
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub node_multipliers: HashMap<String, f64>,
    #[serde(default, skip_serializing_if = "is_zero_i64")]
    pub updated_at: i64,
}

fn default_version() -> u32 {
    1
}

fn default_enabled() -> bool {
    true
}

fn default_sensitivity() -> String {
    "balanced".to_string()
}

fn is_zero_i64(value: &i64) -> bool {
    *value == 0
}

impl Default for ProxyPricingConfig {
    fn default() -> Self {
        Self {
            v: 1,
            enabled: true,
            sensitivity: "balanced".to_string(),
            subscription_tiers: HashMap::new(),
            subscription_name_tiers: HashMap::new(),
            node_sources: HashMap::new(),
            node_multipliers: HashMap::new(),
            updated_at: 0,
        }
    }
}

fn normalize_tier(raw: &str) -> Option<&'static str> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "cheap" => Some("cheap"),
        "normal" => Some("normal"),
        "expensive" => Some("expensive"),
        _ => None,
    }
}

fn normalize_sensitivity(raw: &str) -> &'static str {
    match raw.trim().to_ascii_lowercase().as_str() {
        "off" => "off",
        "light" => "light",
        "balanced" => "balanced",
        "aggressive" => "aggressive",
        _ => "balanced",
    }
}

fn clamp_multiplier(v: f64) -> Option<f64> {
    if !v.is_finite() || v <= 0.0 {
        return None;
    }
    let clamped = v.clamp(MIN_MULTIPLIER, MAX_NODE_MULTIPLIER);
    let rounded = (clamped * 100.0).round() / 100.0;
    Some(rounded.max(MIN_MULTIPLIER))
}

pub fn sanitize_proxy_pricing_config(raw: ProxyPricingConfig) -> ProxyPricingConfig {
    let subscription_tiers = raw
        .subscription_tiers
        .into_iter()
        .filter_map(|(k, v)| {
            let key = k.trim().to_string();
            if key.is_empty() {
                return None;
            }
            match normalize_tier(&v) {
                Some(tier) if tier != "normal" => Some((key, tier.to_string())),
                _ => None,
            }
        })
        .collect();

    let subscription_name_tiers = raw
        .subscription_name_tiers
        .into_iter()
        .filter_map(|(k, v)| {
            let key = k.trim().to_string();
            if key.is_empty() {
                return None;
            }
            // Preserve explicit "normal" entries in subscription_name_tiers so longer
            // normal subscription names (e.g. "黑猫") disambiguate shorter non-normal
            // substring marks (e.g. "猫": "expensive") across Rust, Go, and TS.
            normalize_tier(&v).map(|tier| (key, tier.to_string()))
        })
        .collect();

    let node_sources = raw
        .node_sources
        .into_iter()
        .filter_map(|(k, v)| {
            let key = k.trim().to_string();
            let val = v.trim().to_string();
            if key.is_empty() || val.is_empty() {
                None
            } else {
                Some((key, val))
            }
        })
        .collect();

    let node_multipliers = raw
        .node_multipliers
        .into_iter()
        .filter_map(|(k, v)| {
            let key = k.trim().to_string();
            if key.is_empty() {
                return None;
            }
            clamp_multiplier(v).filter(|m| (m - 1.0).abs() >= 0.005).map(|m| (key, m))
        })
        .collect();

    ProxyPricingConfig {
        v: if raw.v == 0 { 1 } else { raw.v },
        enabled: raw.enabled,
        sensitivity: normalize_sensitivity(&raw.sensitivity).to_string(),
        subscription_tiers,
        subscription_name_tiers,
        node_sources,
        node_multipliers,
        updated_at: raw.updated_at.max(0),
    }
}

pub fn proxy_pricing_path() -> Result<PathBuf> {
    Ok(dirs::app_home_dir()?.join(PROXY_PRICING))
}

pub async fn proxy_pricing_backup_path() -> Result<Option<PathBuf>> {
    let path = proxy_pricing_path()?;
    if path.exists() { Ok(Some(path)) } else { Ok(None) }
}

async fn write_atomic(path: &Path, text: &str) -> Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).await?;
    }
    let seq = PRICING_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp_path = path.with_file_name(format!(".{PROXY_PRICING}.{}.{}.tmp", std::process::id(), seq));
    fs::write(&tmp_path, text.as_bytes()).await?;
    if let Err(err) = fs::rename(&tmp_path, path).await {
        let _ = fs::remove_file(&tmp_path).await;
        return Err(err.into());
    }
    Ok(())
}

pub fn validate_and_normalize_pricing_json(raw_json: &str) -> Result<String> {
    if raw_json.len() > MAX_PROXY_PRICING_BYTES {
        bail!("Proxy pricing payload exceeds 1 MB");
    }
    let parsed: ProxyPricingConfig =
        serde_json::from_str(raw_json).context("Proxy pricing JSON is invalid")?;
    let cleaned = sanitize_proxy_pricing_config(parsed);
    serde_json::to_string(&cleaned).map_err(Into::into)
}

pub async fn get_proxy_pricing_file() -> Result<String> {
    let _guard = PRICING_LOCK.lock().await;
    let path = proxy_pricing_path()?;
    if !path.exists() {
        return Ok(serde_json::to_string(&ProxyPricingConfig::default())?);
    }
    let raw = fs::read_to_string(&path).await?;
    match serde_json::from_str::<ProxyPricingConfig>(&raw) {
        Ok(parsed) => Ok(serde_json::to_string(&sanitize_proxy_pricing_config(parsed))?),
        Err(_) => Ok(serde_json::to_string(&ProxyPricingConfig::default())?),
    }
}

pub async fn save_proxy_pricing_file(raw_json: &str) -> Result<()> {
    let normalized = validate_and_normalize_pricing_json(raw_json)?;
    let _guard = PRICING_LOCK.lock().await;
    let path = proxy_pricing_path()?;
    write_atomic(&path, &normalized).await
}

async fn ensure_https_webdav_configured() -> Result<String> {
    let verge = Config::verge().await.data_arc();
    let url = verge.webdav_url.as_deref().unwrap_or("").trim();
    let username = verge.webdav_username.as_deref().unwrap_or("").trim();
    let password = verge.webdav_password.as_deref().unwrap_or("");
    if url.is_empty() || username.is_empty() || password.is_empty() {
        bail!("WebDAV is not configured");
    }
    if !url.to_ascii_lowercase().starts_with("https://") {
        bail!("WebDAV URL must use HTTPS");
    }
    Ok(crate::cmd::runtime_yaml_publish::webdav_endpoint_fingerprint(
        url, username, password,
    ))
}

fn webdav_object_missing(error: &impl std::fmt::Display) -> bool {
    let message = error.to_string().to_ascii_lowercase();
    message.contains("404") || message.contains("not found")
}

pub async fn upload_proxy_pricing_webdav() -> Result<()> {
    let fingerprint = ensure_https_webdav_configured().await?;
    let normalized = get_proxy_pricing_file().await?;
    if normalized.len() > MAX_PROXY_PRICING_BYTES {
        bail!("Proxy pricing payload exceeds 1 MB");
    }
    let payload_hash = crate::cmd::runtime_yaml_publish::sha256_hex(normalized.as_bytes());
    let Some(cache_gen) = crate::cmd::runtime_yaml_publish::check_webdav_upload_needed(
        &fingerprint,
        REMOTE_PROXY_PRICING_OBJECT,
        &payload_hash,
    ) else {
        logging!(debug, Type::Network, "节点价格配置内容未变化，跳过重复 WebDAV 上传");
        return Ok(());
    };
    WebDavClient::global()
        .put_bytes(REMOTE_PROXY_PRICING_OBJECT, normalized.into_bytes())
        .await
        .context("Failed to upload proxy pricing to WebDAV")?;
    crate::cmd::runtime_yaml_publish::record_webdav_upload_success(
        cache_gen,
        &fingerprint,
        REMOTE_PROXY_PRICING_OBJECT,
        payload_hash,
    );
    Ok(())
}

pub async fn download_proxy_pricing_webdav() -> Result<Option<String>> {
    let _ = ensure_https_webdav_configured().await?;
    let bytes = match WebDavClient::global()
        .get_bytes(REMOTE_PROXY_PRICING_OBJECT, MAX_PROXY_PRICING_BYTES)
        .await
    {
        Ok(bytes) => bytes,
        Err(err) if webdav_object_missing(&err) => return Ok(None),
        Err(err) => return Err(err).context("Failed to download proxy pricing from WebDAV"),
    };
    let text = String::from_utf8(bytes).context("Proxy pricing WebDAV object is not valid UTF-8")?;
    let normalized = validate_and_normalize_pricing_json(&text)?;
    {
        let _guard = PRICING_LOCK.lock().await;
        let path = proxy_pricing_path()?;
        write_atomic(&path, &normalized).await?;
    }
    logging!(info, Type::Network, "已从 WebDAV 同步节点价格配置");
    Ok(Some(normalized))
}
