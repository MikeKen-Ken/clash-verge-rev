//! Direct HTTP calls to the Mihomo control API over the IPC socket (named pipe / Unix socket),
//! mirroring `tauri-plugin-mihomo` when `Protocol::LocalSocket` is used.

use std::time::Duration;

use anyhow::{Context, Result};
use reqwest::header::{AUTHORIZATION, CONTENT_TYPE, HOST, HeaderMap, HeaderValue};
use reqwest::{Method, StatusCode};

use crate::config::{Config, IClashTemp};
use crate::constants::timing;

const RESET_TIMEOUT: Duration = Duration::from_secs(5);
const RULE_PREVIEW_TIMEOUT: Duration = Duration::from_secs(120);

/// 规则提供者展开预览（GET `/providers/rules/{name}`），与 Mihomo REST 对齐。
#[derive(Debug, serde::Deserialize, serde::Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct RuleProviderPreviewDto {
    pub name: String,
    pub behavior: String,
    pub policy: String,
    pub rules: Vec<RuleProviderPreviewRuleDto>,
}

#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NetworkRecoveryReport {
    pub sequence: u64,
    pub action: String,
    pub coalesced: bool,
    pub closed_connections: bool,
    pub reset_adapters: usize,
    pub restart_recommended: bool,
    pub error: Option<String>,
}

#[derive(Debug)]
pub enum NetworkRecoveryStatus {
    Supported(NetworkRecoveryReport),
    Unsupported,
}

#[derive(Debug, serde::Deserialize, serde::Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct RuleProviderPreviewRuleDto {
    pub rule_type: String,
    pub payload: String,
    pub policy: String,
}

#[derive(Debug, serde::Deserialize, serde::Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ProxyGoogleCheckDto {
    pub status: String,
    pub supported: bool,
    pub region: Option<String>,
    #[serde(default)]
    pub probe: Option<String>,
    pub reason: Option<String>,
    pub error: Option<String>,
    pub http_status: Option<u16>,
    pub latency_ms: u64,
}

#[derive(Debug, Default, Clone)]
pub struct ProxyGoogleCheckOptions {
    pub timeout_ms: u64,
    pub url: Option<String>,
    pub fallback_url: Option<String>,
    pub crosscheck_url: Option<String>,
    pub region_regex: Option<String>,
    pub block_keywords: Option<String>,
}

static CLIENT_CACHE: std::sync::OnceLock<std::sync::Mutex<Option<(std::string::String, reqwest::Client)>>> =
    std::sync::OnceLock::new();

fn clear_ipc_client_cache() {
    if let Some(cache) = CLIENT_CACHE.get()
        && let Ok(mut guard) = cache.lock()
    {
        *guard = None;
    }
}

async fn build_ipc_headers() -> Result<(std::string::String, HeaderMap)> {
    let socket_path = IClashTemp::guard_external_controller_ipc();
    let secret = Config::clash().await.data_arc().get_client_info().secret;

    let mut headers = HeaderMap::new();
    headers.insert(HOST, HeaderValue::from_static("localhost"));
    headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    if let Some(ref s) = secret {
        let auth =
            HeaderValue::from_str(&format!("Bearer {s}")).context("invalid clash secret for Authorization header")?;
        headers.insert(AUTHORIZATION, auth);
    }
    Ok((socket_path.to_string(), headers))
}

fn build_raw_ipc_client(socket_path: &str, non_pooled: bool) -> Result<reqwest::Client> {
    let mut builder = reqwest::ClientBuilder::new();
    if non_pooled {
        builder = builder.pool_max_idle_per_host(0);
    }
    #[cfg(windows)]
    {
        builder = builder.windows_named_pipe(socket_path);
    }
    #[cfg(unix)]
    {
        builder = builder.unix_socket(socket_path);
    }
    builder.build().context("build reqwest client for Mihomo IPC")
}

pub(crate) async fn build_ipc_client() -> Result<(reqwest::Client, HeaderMap)> {
    let (socket_path, headers) = build_ipc_headers().await?;

    let cache = CLIENT_CACHE.get_or_init(|| std::sync::Mutex::new(None));
    if let Ok(guard) = cache.lock()
        && let Some((cached_path, cached_client)) = guard.as_ref()
        && cached_path.as_str() == socket_path.as_str()
    {
        return Ok((cached_client.clone(), headers));
    }

    let client = build_raw_ipc_client(socket_path.as_str(), false)?;
    if let Ok(mut guard) = cache.lock() {
        *guard = Some((socket_path, client.clone()));
    }
    Ok((client, headers))
}

/// RFC 3986：`unreserved` 在路径分段中应保持字面量，便于与 Mihomo chi 路由及常见规则集命名一致；
/// `NON_ALPHANUMERIC` 会把 `-`/`_`/`.`/`~` 等无需编码的 ASCII 编成 `%XX`，易误判为 URL 错误且无必要。
fn encode_rule_provider_path_segment(name: &str) -> String {
    let reserve = name
        .as_bytes()
        .iter()
        .copied()
        .filter(|&b| !(b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~')))
        .count();
    let mut out = String::with_capacity(name.len() + reserve * 2);
    for &byte in name.as_bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(byte as char);
        } else {
            push_pct_upper_hex(&mut out, byte);
        }
    }
    out
}

fn push_pct_upper_hex(out: &mut String, byte: u8) {
    const HEX: &[u8; 16] = b"0123456789ABCDEF";
    out.push('%');
    out.push(HEX[(byte >> 4) as usize] as char);
    out.push(HEX[(byte & 0xf) as usize] as char);
}

fn encode_path_segment(segment: &str) -> String {
    let reserve = segment
        .as_bytes()
        .iter()
        .copied()
        .filter(|&b| !(b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~')))
        .count();
    let mut out = String::with_capacity(segment.len() + reserve * 2);
    for &byte in segment.as_bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(byte as char);
        } else {
            push_pct_upper_hex(&mut out, byte);
        }
    }
    out
}

/// POST `/traffic/reset` — clears global upload/download counters (same as Android `Clash.reset()` on Tun start).
pub async fn post_traffic_reset() -> Result<()> {
    let (client, headers) = build_ipc_client().await?;

    let url = "http://localhost/traffic/reset";
    let response = client
        .request(Method::POST, url)
        .headers(headers)
        .timeout(RESET_TIMEOUT)
        .send()
        .await
        .context("send POST /traffic/reset")?;

    if !response.status().is_success() {
        anyhow::bail!("POST /traffic/reset returned {}", response.status());
    }
    Ok(())
}

/// 轮询等待 Mihomo 控制面 IPC（命名管道 / Unix socket）真正可响应请求，消除启动后竞态失败。
pub async fn wait_for_ipc_ready(max_wait: Duration) -> bool {
    let deadline = tokio::time::Instant::now() + max_wait;
    while tokio::time::Instant::now() < deadline {
        if let Ok((socket_path, headers)) = build_ipc_headers().await
            && std::path::Path::new(&socket_path).exists()
            && let Ok(client) = build_raw_ipc_client(&socket_path, true)
            && let Ok(resp) = client
                .get("http://localhost/version")
                .headers(headers)
                .timeout(Duration::from_millis(250))
                .send()
                .await
            && resp.status().is_success()
        {
            clear_ipc_client_cache();
            return true;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    false
}

async fn post_typed_network_recovery_request(kind: &str, reason: &str) -> Result<reqwest::Response> {
    let (client, headers) = build_ipc_client().await?;

    let url = "http://localhost/network/recover";
    client
        .request(Method::POST, url)
        .headers(headers)
        .timeout(RESET_TIMEOUT)
        .json(&serde_json::json!({ "kind": kind, "reason": reason }))
        .send()
        .await
        .context("send POST /network/recover")
}

/// POST `/network/recover` without destructive compatibility behavior.
pub async fn post_typed_network_recovery(kind: &str, reason: &str) -> Result<NetworkRecoveryStatus> {
    let response = post_typed_network_recovery_request(kind, reason).await?;

    if response.status() == StatusCode::NOT_FOUND {
        return Ok(NetworkRecoveryStatus::Unsupported);
    }
    if !response.status().is_success() {
        anyhow::bail!("POST /network/recover returned {}", response.status());
    }
    response
        .json()
        .await
        .map(NetworkRecoveryStatus::Supported)
        .context("decode POST /network/recover response")
}

/// POST `/network/recover` with the ADR-defined legacy compatibility fallback.
pub async fn post_network_recovery(kind: &str, reason: &str) -> Result<NetworkRecoveryReport> {
    let response = post_typed_network_recovery_request(kind, reason).await?;

    if response.status() == StatusCode::NOT_FOUND {
        return legacy_network_recovery(kind).await;
    }
    if !response.status().is_success() {
        anyhow::bail!("POST /network/recover returned {}", response.status());
    }
    response.json().await.context("decode POST /network/recover response")
}

async fn legacy_network_recovery(kind: &str) -> Result<NetworkRecoveryReport> {
    let (client, headers) = build_ipc_client().await?;
    let close_response = client
        .delete("http://localhost/connections")
        .headers(headers.clone())
        .timeout(RESET_TIMEOUT)
        .send()
        .await
        .context("send legacy DELETE /connections")?;
    if !close_response.status().is_success() {
        anyhow::bail!("legacy DELETE /connections returned {}", close_response.status());
    }

    let flush_response = client
        .post("http://localhost/cache/fakeip/flush")
        .headers(headers)
        .timeout(RESET_TIMEOUT)
        .send()
        .await
        .context("send legacy POST /cache/fakeip/flush")?;
    if !flush_response.status().is_success() {
        anyhow::bail!("legacy POST /cache/fakeip/flush returned {}", flush_response.status());
    }

    Ok(NetworkRecoveryReport {
        sequence: 0,
        action: format!("legacy-{kind}").into(),
        coalesced: false,
        closed_connections: true,
        reset_adapters: 0,
        restart_recommended: false,
        error: None,
    })
}

/// GET `/network/status` — returns the most recent typed recovery result.
///
/// A 404 is a capability result, not a transport failure: older pinned cores do
/// not expose the typed network-recovery routes. Callers must not infer support
/// and fall back to connection-closing recovery after receiving `Unsupported`.
pub async fn get_network_recovery_status() -> Result<NetworkRecoveryStatus> {
    let (client, headers) = build_ipc_client().await?;
    let response = client
        .get("http://localhost/network/status")
        .headers(headers)
        .timeout(RESET_TIMEOUT)
        .send()
        .await
        .context("send GET /network/status")?;
    if response.status() == StatusCode::NOT_FOUND {
        return Ok(NetworkRecoveryStatus::Unsupported);
    }
    if !response.status().is_success() {
        anyhow::bail!("GET /network/status returned {}", response.status());
    }
    response
        .json()
        .await
        .map(NetworkRecoveryStatus::Supported)
        .context("decode GET /network/status response")
}

/// GET `/providers/rules/{name}` — 展开规则集内全部规则行（需与当前运行核心版本一致）。
pub async fn get_rule_provider_preview(provider_name: &str) -> Result<RuleProviderPreviewDto> {
    let (client, headers) = build_ipc_client().await?;
    let enc = encode_rule_provider_path_segment(provider_name);
    let url = format!("http://localhost/providers/rules/{enc}");
    let response = client
        .get(&url)
        .headers(headers)
        .timeout(RULE_PREVIEW_TIMEOUT)
        .send()
        .await
        .with_context(|| format!("send GET {url}"))?;

    if !response.status().is_success() {
        anyhow::bail!(
            "GET /providers/rules/… returned {} for provider {:?}",
            response.status(),
            provider_name
        );
    }
    let body = response.text().await.context("read rule provider preview body")?;
    serde_json::from_str(&body)
        .with_context(|| format!("parse rule provider preview JSON for provider {provider_name:?}"))
}

/// PUT `/proxies/{group}` — select a node; `force` skips the extra URLTest in Set().
pub async fn put_group_selected_proxy(group_name: &str, proxy_name: &str, force: bool) -> Result<()> {
    let (client, headers) = build_ipc_client().await?;
    let encoded = encode_path_segment(group_name);
    let url = format!("http://localhost/proxies/{encoded}");
    let response = client
        .request(Method::PUT, url)
        .headers(headers)
        .timeout(RESET_TIMEOUT)
        .json(&serde_json::json!({ "name": proxy_name, "force": force }))
        .send()
        .await
        .with_context(|| format!("send PUT /proxies/{{name}} for {group_name:?}"))?;

    if !response.status().is_success() {
        anyhow::bail!(
            "PUT /proxies/{{name}} returned {} for group {:?}",
            response.status(),
            group_name
        );
    }
    Ok(())
}

/// GET `/proxies` — fetch the live proxy/group map for headless reordering.
pub async fn get_proxies_raw() -> Result<serde_json::Value> {
    let (client, headers) = build_ipc_client().await?;
    let response = client
        .request(Method::GET, "http://localhost/proxies")
        .headers(headers)
        .timeout(RESET_TIMEOUT)
        .send()
        .await
        .context("send GET /proxies")?;

    if !response.status().is_success() {
        anyhow::bail!("GET /proxies returned {}", response.status());
    }
    response.json().await.context("decode GET /proxies response")
}

/// PUT `/group/{name}/order` — reorder a live url-test/fallback group's cached proxies.
pub async fn put_group_proxy_order(group_name: &str, proxies: &[String]) -> Result<()> {
    let (client, headers) = build_ipc_client().await?;
    let encoded = encode_path_segment(group_name);
    let url = format!("http://localhost/group/{encoded}/order");
    let response = client
        .request(Method::PUT, url)
        .headers(headers)
        .timeout(RESET_TIMEOUT)
        .json(&serde_json::json!({ "proxies": proxies }))
        .send()
        .await
        .with_context(|| format!("send PUT /group/{{name}}/order for {group_name:?}"))?;

    if !response.status().is_success() {
        anyhow::bail!(
            "PUT /group/{{name}}/order returned {} for group {:?}",
            response.status(),
            group_name
        );
    }
    Ok(())
}

/// DELETE `/proxies/{group}` — clear manual selection for URL-Test/Fallback groups.
pub async fn delete_proxy_fixed(group_name: &str) -> Result<()> {
    let (client, headers) = build_ipc_client().await?;
    let encoded = encode_path_segment(group_name);
    let url = format!("http://localhost/proxies/{encoded}");
    let response = client
        .request(Method::DELETE, &url)
        .headers(headers)
        .timeout(RESET_TIMEOUT)
        .send()
        .await
        .with_context(|| format!("send DELETE {url}"))?;

    if !response.status().is_success() {
        anyhow::bail!(
            "DELETE /proxies/{{name}} returned {} for group {:?}",
            response.status(),
            group_name
        );
    }
    Ok(())
}

/// PUT `/configs?force=true` on a dedicated IPC client (not the plugin connection pool).
///
/// Mode switch and other reloads share the plugin pool with delay tests / WS.
/// ApplyConfig also recreates the named pipe; a pooled in-flight request then
/// never sees the HTTP response. A one-shot client avoids that stall.
pub async fn put_configs_reload(path: &str) -> Result<()> {
    let (socket_path, headers) = build_ipc_headers().await?;
    let client = build_raw_ipc_client(socket_path.as_str(), true)?;
    clear_ipc_client_cache();
    let response = client
        .request(Method::PUT, "http://localhost/configs?force=true")
        .headers(headers)
        .timeout(timing::CORE_RELOAD_TIMEOUT + Duration::from_secs(2))
        .json(&serde_json::json!({ "path": path }))
        .send()
        .await
        .context("send PUT /configs?force=true");
    clear_ipc_client_cache();
    let response = response?;

    if !response.status().is_success() {
        anyhow::bail!("PUT /configs returned {}", response.status());
    }
    Ok(())
}

const RULES_RELOAD_UNSUPPORTED: &str = "core does not support PUT /rules; update mihomo";

/// PUT `/rules` — replace the live rule matcher without ApplyConfig.
///
/// Mode switch only changes `rules`. A full `PUT /configs?force=true` suspends
/// the tunnel, recreates TUN, and zeros connections. This endpoint keeps
/// existing connections and already-loaded rule-providers.
///
/// Parse of a large runtime YAML (GEOIP/GEOSITE) uses the same budget as a
/// full reload. A 404 means an older sidecar; callers may fall back to
/// `PUT /configs`.
pub async fn put_rules_reload(path: &str) -> Result<()> {
    let (client, headers) = build_ipc_client().await?;
    let response = client
        .request(Method::PUT, "http://localhost/rules")
        .headers(headers)
        .timeout(timing::CORE_RELOAD_TIMEOUT + Duration::from_secs(2))
        .json(&serde_json::json!({ "path": path }))
        .send()
        .await
        .context("send PUT /rules")?;

    if response.status() == StatusCode::NOT_FOUND {
        anyhow::bail!("{RULES_RELOAD_UNSUPPORTED}");
    }
    if !response.status().is_success() {
        let status = response.status();
        let body = response.text().await.unwrap_or_default();
        anyhow::bail!("PUT /rules failed: {status} {body}");
    }
    Ok(())
}

pub fn is_rules_reload_unsupported(err: &anyhow::Error) -> bool {
    err.to_string().contains("does not support PUT /rules")
}

fn build_google_check_query_params(options: &ProxyGoogleCheckOptions) -> Vec<(&'static str, String)> {
    let clamped_timeout = options.timeout_ms.clamp(1500, 20000);
    let mut query_params = vec![("timeout", clamped_timeout.to_string())];
    if let Some(ref url) = options.url {
        query_params.push(("url", url.clone()));
    }
    if let Some(ref fallback_url) = options.fallback_url {
        query_params.push(("fallback_url", fallback_url.clone()));
    }
    if let Some(ref crosscheck_url) = options.crosscheck_url {
        query_params.push(("crosscheck_url", crosscheck_url.clone()));
    }
    if let Some(ref region_regex) = options.region_regex {
        query_params.push(("region_regex", region_regex.clone()));
    }
    if let Some(ref block_keywords) = options.block_keywords {
        query_params.push(("block_keywords", block_keywords.clone()));
    }
    query_params
}

/// GET `/proxies/{name}/google-check?timeout=...` — 对单节点执行一次按需 Google 送中检测。
pub async fn get_proxy_google_check(name: &str, options: &ProxyGoogleCheckOptions) -> Result<ProxyGoogleCheckDto> {
    let clamped_timeout = options.timeout_ms.clamp(1500, 20000);
    let (client, headers) = build_ipc_client().await?;
    let url = format!("http://localhost/proxies/{}/google-check", encode_path_segment(name));
    let query_params = build_google_check_query_params(options);
    let response = client
        .get(url)
        .headers(headers)
        .timeout(Duration::from_millis(clamped_timeout + 3000))
        .query(&query_params)
        .send()
        .await
        .context("send GET /proxies/{name}/google-check")?;

    let status = response.status();
    if status == StatusCode::NOT_FOUND || status == StatusCode::METHOD_NOT_ALLOWED {
        let body = response.text().await.unwrap_or_default();
        if !body.contains("resource not found") {
            anyhow::bail!("UNSUPPORTED_MIHOMO_GOOGLE_CHECK: 当前 Mihomo 内核不支持 /google-check 接口，请更新内核后重试");
        }
        anyhow::bail!("proxy not found: {name}");
    }
    if !status.is_success() {
        let body = response.text().await.unwrap_or_default();
        anyhow::bail!("GET /proxies/{name}/google-check failed: {status} {body}");
    }

    response
        .json::<ProxyGoogleCheckDto>()
        .await
        .context("decode GET /proxies/{name}/google-check response")
}

#[cfg(test)]
mod tests {
    use super::{
        ProxyGoogleCheckDto, ProxyGoogleCheckOptions, build_google_check_query_params, is_rules_reload_unsupported,
    };

    #[test]
    fn detects_unsupported_put_rules() {
        let err = anyhow::anyhow!("core does not support PUT /rules; update mihomo");
        assert!(is_rules_reload_unsupported(&err));
        let other = anyhow::anyhow!("PUT /rules failed: 400 bad yaml");
        assert!(!is_rules_reload_unsupported(&other));
    }

    #[test]
    fn builds_google_check_query_preserving_explicit_empty_overrides() {
        let opts = ProxyGoogleCheckOptions {
            timeout_ms: 500,
            url: Some("https://example.com".to_string()),
            fallback_url: Some(String::new()),
            crosscheck_url: Some(String::new()),
            region_regex: Some(r#""region":"([A-Z]{2})""#.to_string()),
            block_keywords: Some("google.cn".to_string()),
        };
        let params = build_google_check_query_params(&opts);
        assert_eq!(params[0], ("timeout", "1500".to_string()));
        assert!(params.contains(&("url", "https://example.com".to_string())));
        assert!(params.contains(&("fallback_url", String::new())));
        assert!(params.contains(&("crosscheck_url", String::new())));
        assert!(params.contains(&("region_regex", r#""region":"([A-Z]{2})""#.to_string())));
        assert!(params.contains(&("block_keywords", "google.cn".to_string())));
    }

    #[test]
    fn deserializes_google_check_dto_without_probe_field() {
        let raw = r#"{"status":"ok","supported":true,"region":"JP","latencyMs":120}"#;
        let dto: ProxyGoogleCheckDto = serde_json::from_str(raw).expect("deserialize dto");
        assert_eq!(dto.status, "ok");
        assert!(dto.supported);
        assert_eq!(dto.region.as_deref(), Some("JP"));
        assert_eq!(dto.probe, None);
    }
}
