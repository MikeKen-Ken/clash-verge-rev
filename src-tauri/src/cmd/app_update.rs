//! In-app desktop update manifest fetcher, streaming downloader, SHA-256 verifier,
//! and platform installer launcher for Windows (NSIS `/P /UPDATE /R`) and macOS
//! (`.dmg` background mount, atomic `.app` swap, and relaunch).

use crate::{
    cmd::CmdResult,
    config::Config,
    core::handle,
    utils::{
        dirs,
        network::{NetworkManager, ProxyType},
    },
};
use clash_verge_logging::{Type, logging};
use once_cell::sync::Lazy;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::{
    path::{Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tauri::{Emitter as _, Url};
use tokio::{
    fs,
    io::AsyncWriteExt as _,
    sync::watch,
    time::timeout,
};

pub const UPDATE_PROGRESS_EVENT: &str = "rocketx://update-progress";
const OFFICIAL_MANIFEST_URL: &str =
    "https://github.com/MikeKen-Ken/clash-verge-rev/releases/download/autobuild/update.json";
const OFFICIAL_RELEASE_DOWNLOAD_PREFIX: &str =
    "https://github.com/MikeKen-Ken/clash-verge-rev/releases/download/";
const ALLOWED_MIRROR_PREFIXES: [&str; 2] = [
    "https://gh-proxy.com/",
    "https://download.clashverge.dev/",
];

const CHUNK_IDLE_TIMEOUT: Duration = Duration::from_secs(45);
const PROGRESS_EMIT_INTERVAL: Duration = Duration::from_millis(120);
const MIN_INSTALLER_BYTES: u64 = 64 * 1024;

static NEXT_TASK_ID: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum UpdateStage {
    Idle,
    Connecting,
    Downloading,
    Verifying,
    ReadyToInstall,
    Installing,
    Completed,
    Cancelled,
    Error,
}

impl UpdateStage {
    pub const fn is_active(self) -> bool {
        matches!(
            self,
            Self::Connecting | Self::Downloading | Self::Verifying | Self::Installing
        )
    }

    pub const fn is_cancellable(self) -> bool {
        matches!(self, Self::Connecting | Self::Downloading | Self::Verifying)
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppUpdateSnapshot {
    pub task_id: u64,
    pub version: String,
    pub stage: UpdateStage,
    pub downloaded_bytes: u64,
    pub total_bytes: Option<u64>,
    pub percent: Option<f64>,
    pub error: Option<String>,
    pub silent: bool,
    pub needs_elevation: bool,
}

impl AppUpdateSnapshot {
    const fn idle() -> Self {
        Self {
            task_id: 0,
            version: String::new(),
            stage: UpdateStage::Idle,
            downloaded_bytes: 0,
            total_bytes: None,
            percent: None,
            error: None,
            silent: false,
            needs_elevation: false,
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppUpdateRequest {
    pub version: String,
    pub urls: Vec<String>,
    pub expected_sha256: Option<String>,
    pub expected_size: Option<u64>,
}

#[derive(Debug, Clone)]
struct StagedUpdate {
    version: String,
    installer_path: PathBuf,
    needs_elevation: bool,
}

struct UpdateController {
    snapshot: AppUpdateSnapshot,
    cancel_tx: Option<watch::Sender<bool>>,
    staged: Option<StagedUpdate>,
}

static UPDATE_CONTROLLER: Lazy<Mutex<UpdateController>> = Lazy::new(|| {
    Mutex::new(UpdateController {
        snapshot: AppUpdateSnapshot::idle(),
        cancel_tx: None,
        staged: None,
    })
});

/// Pure-Rust streaming SHA-256 (FIPS 180-4 / RFC 6234) so Cargo.lock stays untouched under `--locked`.
pub(crate) struct Sha256 {
    state: [u32; 8],
    buffer: [u8; 64],
    buffer_len: usize,
    total_bytes: u64,
}

const SHA256_K: [u32; 64] = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

impl Sha256 {
    pub(crate) const fn new() -> Self {
        Self {
            state: [
                0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
                0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
            ],
            buffer: [0u8; 64],
            buffer_len: 0,
            total_bytes: 0,
        }
    }

    pub(crate) fn update(&mut self, mut data: &[u8]) {
        self.total_bytes = self.total_bytes.saturating_add(data.len() as u64);

        if self.buffer_len > 0 {
            let needed = 64 - self.buffer_len;
            if data.len() < needed {
                self.buffer[self.buffer_len..self.buffer_len + data.len()].copy_from_slice(data);
                self.buffer_len += data.len();
                return;
            }
            self.buffer[self.buffer_len..64].copy_from_slice(&data[..needed]);
            let block = self.buffer;
            self.compress_block(&block);
            self.buffer_len = 0;
            data = &data[needed..];
        }

        while data.len() >= 64 {
            let mut block = [0u8; 64];
            block.copy_from_slice(&data[..64]);
            self.compress_block(&block);
            data = &data[64..];
        }

        if !data.is_empty() {
            self.buffer[..data.len()].copy_from_slice(data);
            self.buffer_len = data.len();
        }
    }

    pub(crate) fn finalize_hex(mut self) -> String {
        let bit_len = self.total_bytes.wrapping_mul(8);
        self.buffer[self.buffer_len] = 0x80;
        self.buffer_len += 1;

        if self.buffer_len > 56 {
            self.buffer[self.buffer_len..64].fill(0);
            let block = self.buffer;
            self.compress_block(&block);
            self.buffer_len = 0;
        }

        self.buffer[self.buffer_len..56].fill(0);
        self.buffer[56..64].copy_from_slice(&bit_len.to_be_bytes());
        let final_block = self.buffer;
        self.compress_block(&final_block);

        let mut hex = String::with_capacity(64);
        for word in self.state {
            use std::fmt::Write as _;
            let _ = write!(hex, "{word:08x}");
        }
        hex
    }

    fn compress_block(&mut self, block: &[u8; 64]) {
        let mut w = [0u32; 64];
        for (i, chunk) in block.chunks_exact(4).enumerate() {
            w[i] = u32::from_be_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }

        let mut a = self.state[0];
        let mut b = self.state[1];
        let mut c = self.state[2];
        let mut d = self.state[3];
        let mut e = self.state[4];
        let mut f = self.state[5];
        let mut g = self.state[6];
        let mut h = self.state[7];

        for (&k_val, &w_val) in SHA256_K.iter().zip(w.iter()) {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = h
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(k_val)
                .wrapping_add(w_val);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);

            h = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }

        self.state[0] = self.state[0].wrapping_add(a);
        self.state[1] = self.state[1].wrapping_add(b);
        self.state[2] = self.state[2].wrapping_add(c);
        self.state[3] = self.state[3].wrapping_add(d);
        self.state[4] = self.state[4].wrapping_add(e);
        self.state[5] = self.state[5].wrapping_add(f);
        self.state[6] = self.state[6].wrapping_add(g);
        self.state[7] = self.state[7].wrapping_add(h);
    }
}

pub(crate) fn normalize_expected_sha256(raw: Option<&str>) -> Result<Option<String>, String> {
    let Some(value) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    let lower = value.to_ascii_lowercase();
    let stripped = lower.strip_prefix("sha256:").unwrap_or(&lower);
    if stripped.len() != 64 || !stripped.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(format!("无效的更新包 SHA-256 校验值: {value}"));
    }
    Ok(Some(stripped.to_string()))
}

fn is_scoped_official_release_url(url: &str) -> bool {
    url.len() > OFFICIAL_RELEASE_DOWNLOAD_PREFIX.len()
        && url[..OFFICIAL_RELEASE_DOWNLOAD_PREFIX.len()]
            .eq_ignore_ascii_case(OFFICIAL_RELEASE_DOWNLOAD_PREFIX)
        && !url.contains("..")
}

fn is_scoped_mirror_release_url(url: &str) -> bool {
    for prefix in ALLOWED_MIRROR_PREFIXES {
        if url.len() > prefix.len() && url[..prefix.len()].eq_ignore_ascii_case(prefix) {
            let inner = &url[prefix.len()..];
            return is_scoped_official_release_url(inner);
        }
    }
    false
}

/// Enforces HTTPS and repository-scoped release URLs.
/// Arbitrary third-party domains are always rejected even when a SHA-256 is provided;
/// allowed mirror prefixes are permitted only when paired with a valid expected SHA-256.
pub(crate) fn sanitize_candidate_urls(
    raw_urls: &[String],
    has_expected_sha256: bool,
) -> Result<Vec<String>, String> {
    let mut accepted = Vec::new();
    for candidate in raw_urls {
        let trimmed = candidate.trim();
        if trimmed.is_empty() {
            continue;
        }
        let parsed = Url::parse(trimmed).map_err(|e| format!("更新下载链接无效 ({trimmed}): {e}"))?;
        if parsed.scheme() != "https" {
            return Err(format!("更新下载链接必须使用 HTTPS: {trimmed}"));
        }

        let is_official = is_scoped_official_release_url(trimmed);
        let is_allowed_mirror = is_scoped_mirror_release_url(trimmed);
        if !is_official && !is_allowed_mirror {
            return Err(format!("拒绝非官方仓库发布源的更新链接: {trimmed}"));
        }
        if is_allowed_mirror && !has_expected_sha256 {
            logging!(
                warn,
                Type::Network,
                "Skipping mirror URL without expected SHA-256: {}",
                trimmed
            );
            continue;
        }
        if !accepted.iter().any(|existing| existing == trimmed) {
            accepted.push(trimmed.to_string());
        }
    }

    if accepted.is_empty() {
        return Err("没有可用的安全 HTTPS 更新下载源".to_string());
    }
    Ok(accepted)
}

pub(crate) fn looks_like_html_error_page(prefix: &[u8], content_type: &str) -> bool {
    let ct_lower = content_type.to_ascii_lowercase();
    if ct_lower.starts_with("text/html") || ct_lower.contains("application/xhtml+xml") {
        return true;
    }
    let trimmed = prefix
        .iter()
        .copied()
        .skip_while(u8::is_ascii_whitespace)
        .take(24)
        .collect::<Vec<u8>>();
    let lower = trimmed.to_ascii_lowercase();
    lower.starts_with(b"<!doctype html") || lower.starts_with(b"<html")
}

pub(crate) fn validate_installer_header(prefix: &[u8], is_windows_exe: bool) -> Result<(), String> {
    if is_windows_exe && (prefix.len() < 2 || &prefix[..2] != b"MZ") {
        return Err("下载的安装包不是有效的 Windows 可执行文件（缺少 MZ 头）".to_string());
    }
    Ok(())
}

fn compute_percent(downloaded: u64, total: Option<u64>) -> Option<f64> {
    let total_bytes = total.filter(|&t| t > 0)?;
    let ratio = (downloaded as f64 / total_bytes as f64) * 100.0;
    Some(ratio.clamp(0.0, 100.0))
}

fn emit_snapshot(snapshot: &AppUpdateSnapshot) {
    if handle::Handle::global().is_exiting() {
        return;
    }
    if let Some(app_handle) = handle::Handle::try_app_handle() {
        let _ = app_handle.emit(UPDATE_PROGRESS_EVENT, snapshot);
    }
}

fn update_task_snapshot<F>(task_id: u64, mutate: F) -> Option<AppUpdateSnapshot>
where
    F: FnOnce(&mut AppUpdateSnapshot),
{
    let updated = {
        let mut guard = UPDATE_CONTROLLER.lock();
        if guard.snapshot.task_id != task_id {
            return None;
        }
        mutate(&mut guard.snapshot);
        if !guard.snapshot.stage.is_active() {
            guard.cancel_tx = None;
        }
        guard.snapshot.clone()
    };
    emit_snapshot(&updated);
    Some(updated)
}

fn updater_work_dir() -> PathBuf {
    std::env::temp_dir().join("rocketx-updater")
}

const fn target_installer_extension() -> &'static str {
    if cfg!(target_os = "windows") {
        "exe"
    } else if cfg!(target_os = "macos") {
        "dmg"
    } else {
        "bin"
    }
}

async fn resolve_proxy_candidates() -> Vec<ProxyType> {
    let tun_mode = crate::config::effective_tun_enabled(
        Config::verge().await.latest_arc().enable_tun_mode,
        crate::config::tun_privilege_available().await,
    );
    if tun_mode {
        vec![ProxyType::None]
    } else {
        vec![ProxyType::Localhost, ProxyType::System, ProxyType::None]
    }
}

async fn remove_file_quietly(path: &Path) {
    if path.exists() {
        let _ = fs::remove_file(path).await;
    }
}

/// Cleans leftover temporary artifacts from earlier completed/aborted update tasks.
async fn cleanup_stale_updater_artifacts(work_dir: &Path, active_task_id: u64) {
    let Ok(mut entries) = fs::read_dir(work_dir).await else {
        return;
    };
    let active_marker = format!("-{active_task_id}");
    while let Ok(Some(entry)) = entries.next_entry().await {
        let name = entry.file_name();
        let Some(name_str) = name.to_str() else {
            continue;
        };
        if name_str.contains(&active_marker) {
            continue;
        }
        let is_managed = name_str.starts_with("RocketX-update-")
            || name_str.starts_with("stage-")
            || name_str.starts_with("backup-")
            || name_str.starts_with("mnt-")
            || name_str.starts_with("relaunch-")
            || name_str.starts_with("elevated-swap-");
        if !is_managed {
            continue;
        }
        let path = entry.path();
        if path.is_dir() {
            let _ = fs::remove_dir_all(&path).await;
        } else {
            let _ = fs::remove_file(&path).await;
        }
    }
}

struct VerifiedDownload {
    final_path: PathBuf,
}

struct StreamedPayloadStats {
    downloaded_bytes: u64,
    actual_sha256: String,
    header_prefix: Vec<u8>,
}

async fn read_next_chunk_cancellable(
    response: &mut reqwest::Response,
    cancel_rx: &mut watch::Receiver<bool>,
) -> Result<Option<Vec<u8>>, String> {
    if *cancel_rx.borrow() {
        return Err("CANCELLED".to_string());
    }
    let chunk_opt = tokio::select! {
        _ = cancel_rx.changed() => return Err("CANCELLED".to_string()),
        chunk_res = timeout(CHUNK_IDLE_TIMEOUT, response.chunk()) => {
            chunk_res
                .map_err(|_| "下载数据流读取超时".to_string())?
                .map_err(|e| format!("读取更新包数据失败: {e}"))?
        }
    };
    Ok(chunk_opt.map(|b| b.to_vec()))
}

async fn stream_response_to_part_file(
    task_id: u64,
    response: &mut reqwest::Response,
    content_type: &str,
    total_bytes: Option<u64>,
    expected_size: Option<u64>,
    part_path: &Path,
    cancel_rx: &mut watch::Receiver<bool>,
) -> Result<StreamedPayloadStats, String> {
    let mut file = fs::File::create(part_path)
        .await
        .map_err(|e| format!("创建临时更新文件失败: {e}"))?;

    let mut hasher = Sha256::new();
    let mut downloaded_bytes: u64 = 0;
    let mut header_prefix: Vec<u8> = Vec::with_capacity(64);
    let mut last_emit = Instant::now();

    while let Some(chunk) = read_next_chunk_cancellable(response, cancel_rx).await? {
        if header_prefix.len() < 64 {
            let take_len = (64 - header_prefix.len()).min(chunk.len());
            header_prefix.extend_from_slice(&chunk[..take_len]);
            if looks_like_html_error_page(&header_prefix, content_type) {
                return Err("下载源返回了 HTML 页面而非安装包".to_string());
            }
        }

        file.write_all(&chunk)
            .await
            .map_err(|e| format!("写入更新临时文件失败: {e}"))?;
        hasher.update(&chunk);
        downloaded_bytes = downloaded_bytes.saturating_add(chunk.len() as u64);

        if let Some(limit) = expected_size
            && downloaded_bytes > limit
        {
            return Err(format!("下载字节数超出清单预期大小 ({downloaded_bytes} > {limit})"));
        }

        if last_emit.elapsed() >= PROGRESS_EMIT_INTERVAL {
            last_emit = Instant::now();
            update_task_snapshot(task_id, |snap| {
                snap.stage = UpdateStage::Downloading;
                snap.downloaded_bytes = downloaded_bytes;
                snap.total_bytes = total_bytes;
                snap.percent = compute_percent(downloaded_bytes, total_bytes);
            });
        }
    }

    file.flush()
        .await
        .map_err(|e| format!("刷新更新临时文件失败: {e}"))?;

    Ok(StreamedPayloadStats {
        downloaded_bytes,
        actual_sha256: hasher.finalize_hex(),
        header_prefix,
    })
}

fn verify_downloaded_stats(
    stats: &StreamedPayloadStats,
    expected_sha256: Option<&str>,
    expected_size: Option<u64>,
) -> Result<(), String> {
    if stats.downloaded_bytes < MIN_INSTALLER_BYTES {
        return Err(format!("下载的安装包体积异常过小 ({} B)", stats.downloaded_bytes));
    }
    validate_installer_header(&stats.header_prefix, cfg!(target_os = "windows"))?;
    if let Some(expected_len) = expected_size
        && stats.downloaded_bytes != expected_len
    {
        return Err(format!(
            "安装包大小不匹配：实际 {} B，预期 {expected_len} B",
            stats.downloaded_bytes
        ));
    }
    if let Some(expected_hex) = expected_sha256
        && stats.actual_sha256 != expected_hex
    {
        return Err(format!(
            "安装包 SHA-256 校验未通过（预期 {}…，实际 {}…）",
            &expected_hex[..12],
            &stats.actual_sha256[..12]
        ));
    }
    Ok(())
}

async fn download_from_single_attempt(
    task_id: u64,
    url: &str,
    proxy_type: ProxyType,
    expected_sha256: Option<&str>,
    expected_size: Option<u64>,
    part_path: &Path,
    final_path: &Path,
    cancel_rx: &mut watch::Receiver<bool>,
) -> Result<VerifiedDownload, String> {
    if *cancel_rx.borrow() {
        return Err("CANCELLED".to_string());
    }

    let client = NetworkManager::new()
        .create_request(proxy_type, None, None, false, None)
        .await
        .map_err(|e| format!("创建下载连接失败: {e}"))?;

    let mut response = tokio::select! {
        _ = cancel_rx.changed() => return Err("CANCELLED".to_string()),
        res = timeout(CHUNK_IDLE_TIMEOUT, client.get(url).send()) => {
            res.map_err(|_| "连接更新服务器超时".to_string())?
                .map_err(|e| format!("请求更新包失败: {e}"))?
        }
    };

    if !response.status().is_success() {
        return Err(format!("下载更新包失败: HTTP {}", response.status()));
    }

    let content_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();

    let total_bytes = expected_size.or_else(|| response.content_length().filter(|&len| len > 0));
    update_task_snapshot(task_id, |snap| {
        snap.stage = UpdateStage::Downloading;
        snap.downloaded_bytes = 0;
        snap.total_bytes = total_bytes;
        snap.percent = compute_percent(0, total_bytes);
        snap.error = None;
    });

    remove_file_quietly(part_path).await;
    let stats = match stream_response_to_part_file(
        task_id,
        &mut response,
        &content_type,
        total_bytes,
        expected_size,
        part_path,
        cancel_rx,
    )
    .await
    {
        Ok(s) => s,
        Err(err) => {
            remove_file_quietly(part_path).await;
            return Err(err);
        }
    };

    update_task_snapshot(task_id, |snap| {
        snap.stage = UpdateStage::Verifying;
        snap.downloaded_bytes = stats.downloaded_bytes;
        snap.total_bytes = Some(stats.downloaded_bytes);
        snap.percent = Some(100.0);
    });

    if let Err(err) = verify_downloaded_stats(&stats, expected_sha256, expected_size) {
        remove_file_quietly(part_path).await;
        return Err(err);
    }

    remove_file_quietly(final_path).await;
    if let Err(err) = fs::rename(part_path, final_path).await {
        remove_file_quietly(part_path).await;
        return Err(format!("保存已校验的安装包失败: {err}"));
    }

    logging!(
        info,
        Type::System,
        "Verified update installer saved to {:?} (size={} sha256={})",
        final_path,
        stats.downloaded_bytes,
        stats.actual_sha256
    );

    Ok(VerifiedDownload {
        final_path: final_path.to_path_buf(),
    })
}

async fn download_with_fallbacks(
    task_id: u64,
    urls: &[String],
    expected_sha256: Option<&str>,
    expected_size: Option<u64>,
    cancel_rx: &mut watch::Receiver<bool>,
) -> Result<VerifiedDownload, String> {
    let work_dir = updater_work_dir();
    fs::create_dir_all(&work_dir)
        .await
        .map_err(|e| format!("创建临时更新目录失败: {e}"))?;
    cleanup_stale_updater_artifacts(&work_dir, task_id).await;

    let ext = target_installer_extension();
    let part_path = work_dir.join(format!("RocketX-update-{task_id}.part"));
    let final_path = work_dir.join(format!("RocketX-update-{task_id}-setup.{ext}"));
    let proxy_candidates = resolve_proxy_candidates().await;

    let mut last_error = String::from("未找到可用的下载源");
    for url in urls {
        for &proxy_type in &proxy_candidates {
            if *cancel_rx.borrow() {
                remove_file_quietly(&part_path).await;
                return Err("CANCELLED".to_string());
            }
            logging!(
                info,
                Type::Network,
                "Attempting update download url={} via proxy={:?}",
                url,
                proxy_type
            );
            match download_from_single_attempt(
                task_id,
                url,
                proxy_type,
                expected_sha256,
                expected_size,
                &part_path,
                &final_path,
                cancel_rx,
            )
            .await
            {
                Ok(verified) => return Ok(verified),
                Err(err) if err == "CANCELLED" => {
                    remove_file_quietly(&part_path).await;
                    return Err(err);
                }
                Err(err) => {
                    logging!(
                        warn,
                        Type::Network,
                        "Update download attempt failed (url={}, proxy={:?}): {}",
                        url,
                        proxy_type,
                        err
                    );
                    last_error = err;
                }
            }
        }
    }

    Err(last_error)
}

#[cfg(target_os = "windows")]
fn launch_windows_installer_blocking(installer_path: &Path, silent: bool) -> Result<(), String> {
    use deelevate::{PrivilegeLevel, Token};
    use std::os::windows::process::CommandExt as _;
    use std::process::Command as StdCommand;

    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    if !installer_path.exists() {
        return Err(format!("未找到已下载的安装程序: {}", installer_path.display()));
    }

    let already_elevated = Token::with_current_process()
        .and_then(|t| t.privilege_level())
        .map(|level| !matches!(level, PrivilegeLevel::NotPrivileged))
        .unwrap_or(false);

    if already_elevated {
        let mut cmd = StdCommand::new(installer_path);
        if silent {
            cmd.args(["/S", "/UPDATE", "/R"])
                .creation_flags(CREATE_NO_WINDOW);
        } else {
            cmd.args(["/P", "/UPDATE", "/R"]);
        }
        cmd.spawn().map_err(|e| format!("启动更新安装程序失败: {e}"))?;
        return Ok(());
    }

    if silent {
        return Err("当前非管理员权限，已跳过自动静默安装以避免弹窗".to_string());
    }

    // Launch asynchronously with UAC elevation via Start-Process -Verb RunAs (without -Wait).
    // If the user cancels UAC, Start-Process exits non-zero immediately so RocketX stays alive;
    // once UAC is approved, Start-Process spawns the elevated installer and returns 0 right away.
    let normalized_path = crate::cmd::windows_firewall::normalize_windows_path(installer_path);
    let ps_script = "$ErrorActionPreference = 'Stop'\n\
         Start-Process -FilePath $env:ROCKETX_INSTALLER_PATH \
         -ArgumentList @('/P', '/UPDATE', '/R') -Verb RunAs | Out-Null";
    let encoded = crate::cmd::windows_firewall::encode_powershell_command(ps_script);
    let output = StdCommand::new("powershell.exe")
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-WindowStyle",
            "Hidden",
            "-EncodedCommand",
            &encoded,
        ])
        .env("ROCKETX_INSTALLER_PATH", normalized_path.as_str())
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .map_err(|e| format!("调用系统提权组件失败: {e}"))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        if stderr.is_empty() || stderr.contains("1223") || stderr.to_ascii_lowercase().contains("cancel") {
            return Err("管理员授权已取消，未执行覆盖安装".to_string());
        }
        return Err(format!("启动管理员更新安装程序失败: {stderr}"));
    }

    Ok(())
}

#[cfg(any(target_os = "macos", test))]
pub(crate) fn resolve_macos_target_app_bundle_with_probe(
    exe_path: &Path,
    applications_bundle_exists: bool,
) -> Result<PathBuf, String> {
    let mut cursor = Some(exe_path);
    while let Some(path) = cursor {
        if let Some(name) = path.file_name().and_then(|n| n.to_str())
            && name.ends_with(".app")
        {
            let path_str = path.to_string_lossy();
            if path_str.contains("/AppTranslocation/") {
                if applications_bundle_exists {
                    return Ok(PathBuf::from("/Applications").join(name));
                }
                return Err(format!(
                    "当前应用处于 macOS Gatekeeper 隔离运行态，请先将 {name} 拖入 /Applications 文件夹后再执行自动更新"
                ));
            }
            // Redirect only direct DMG root mounts (/Volumes/<DmgName>/RocketX.app),
            // preserving normal installs on external drives (/Volumes/ExternalSSD/Apps/RocketX.app).
            let is_direct_volume_mount = path
                .parent()
                .and_then(Path::parent)
                .is_some_and(|grandparent| grandparent == Path::new("/Volumes"));
            if is_direct_volume_mount {
                return Ok(PathBuf::from("/Applications").join(name));
            }
            return Ok(path.to_path_buf());
        }
        cursor = path.parent();
    }
    Err(format!(
        "当前运行路径不在 macOS .app 应用包内 ({})，请使用浏览器下载安装",
        exe_path.display()
    ))
}

#[cfg(any(target_os = "macos", test))]
fn shell_single_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\"'\"'"))
}

#[cfg(any(target_os = "macos", test))]
pub(crate) fn escape_applescript_string(value: &str) -> String {
    value.replace('\\', "\\\\").replace('"', "\\\"")
}

#[cfg(any(target_os = "macos", test))]
pub(crate) fn build_macos_atomic_swap_commands(
    staged_app: &Path,
    target_app: &Path,
    backup_app: &Path,
    stage_dir: &Path,
    restore_owner_uid: Option<u32>,
    keep_backup_for_post_exit_cleanup: bool,
) -> String {
    let staged_q = shell_single_quote(&staged_app.to_string_lossy());
    let target_q = shell_single_quote(&target_app.to_string_lossy());
    let backup_q = shell_single_quote(&backup_app.to_string_lossy());
    let stage_dir_q = shell_single_quote(&stage_dir.to_string_lossy());

    let chown_clause = restore_owner_uid.map_or_else(String::new, |uid| {
        format!(
            "  chown -R {uid}:staff {target_q} >/dev/null 2>&1 || true\n\
             if [ -d {backup_q} ]; then chown -R {uid}:staff {backup_q} >/dev/null 2>&1 || true; fi\n"
        )
    });
    let cleanup_clause = if keep_backup_for_post_exit_cleanup {
        format!("  rm -rf {stage_dir_q} >/dev/null 2>&1 || true\n")
    } else {
        format!("  rm -rf {backup_q} {stage_dir_q} >/dev/null 2>&1 || true\n")
    };

    format!(
        "SWAP_FAILED=0\n\
         rm -rf {backup_q} >/dev/null 2>&1 || true\n\
         if [ -d {target_q} ]; then\n\
           mv {target_q} {backup_q}\n\
         fi\n\
         if mv {staged_q} {target_q} 2>/dev/null || ditto {staged_q} {target_q}; then\n\
           xattr -cr {target_q} >/dev/null 2>&1 || true\n\
         {chown_clause}\
         {cleanup_clause}\
         else\n\
           SWAP_FAILED=1\n\
           rm -rf {target_q} >/dev/null 2>&1 || true\n\
           if [ -d {backup_q} ]; then\n\
             mv {backup_q} {target_q} >/dev/null 2>&1 || true\n\
           fi\n\
         fi\n"
    )
}

#[cfg(any(target_os = "macos", test))]
pub(crate) fn build_macos_wait_and_relaunch_script(
    old_pid: u32,
    target_app: &Path,
    swap_block: Option<&str>,
    deferred_backup_cleanup: Option<&Path>,
    script_self: &Path,
    silent_relaunch: bool,
) -> String {
    let target_q = shell_single_quote(&target_app.to_string_lossy());
    let script_q = shell_single_quote(&script_self.to_string_lossy());
    let swap_section = swap_block.unwrap_or("");
    let backup_cleanup_section = deferred_backup_cleanup.map_or_else(String::new, |backup| {
        let backup_q = shell_single_quote(&backup.to_string_lossy());
        format!("rm -rf {backup_q} >/dev/null 2>&1 || true\n")
    });
    let open_cmd = if silent_relaunch {
        format!("open -g {target_q} >/dev/null 2>&1 || open -g -n {target_q} >/dev/null 2>&1 || true")
    } else {
        format!("open {target_q} >/dev/null 2>&1 || open -n {target_q} >/dev/null 2>&1 || true")
    };

    format!(
        "#!/bin/sh\n\
         i=0\n\
         while kill -0 {old_pid} 2>/dev/null && [ \"$i\" -lt 60 ]; do\n\
           sleep 0.25\n\
           i=$((i + 1))\n\
         done\n\
         if kill -0 {old_pid} 2>/dev/null; then\n\
           kill -TERM {old_pid} 2>/dev/null || true\n\
           sleep 1\n\
           kill -KILL {old_pid} 2>/dev/null || true\n\
         fi\n\
         {swap_section}\
         {backup_cleanup_section}\
         {open_cmd}\n\
         rm -f {script_q} >/dev/null 2>&1 || true\n"
    )
}

#[cfg(target_os = "macos")]
fn can_write_macos_target(target_app: &Path, task_id: u64) -> bool {
    let Some(parent_dir) = target_app.parent() else {
        return false;
    };
    let probe_parent = parent_dir.join(format!(".rocketx-update-probe-{task_id}"));
    if std::fs::File::create(&probe_parent).is_err() {
        return false;
    }
    let _ = std::fs::remove_file(&probe_parent);

    if target_app.exists() {
        let contents_dir = target_app.join("Contents");
        let probe_inside = contents_dir.join(format!(".rocketx-update-probe-{task_id}"));
        if std::fs::File::create(&probe_inside).is_err() {
            return false;
        }
        let _ = std::fs::remove_file(&probe_inside);
    }
    true
}

#[cfg(target_os = "macos")]
fn current_macos_uid() -> Option<u32> {
    let out = std::process::Command::new("id").arg("-u").output().ok()?;
    if !out.status.success() {
        return None;
    }
    String::from_utf8_lossy(&out.stdout).trim().parse::<u32>().ok()
}

#[cfg(target_os = "macos")]
fn extract_app_from_mounted_dmg(mount_dir: &Path, stage_dir: &Path) -> Result<PathBuf, String> {
    use std::process::Command as StdCommand;

    let entries = std::fs::read_dir(mount_dir).map_err(|e| format!("读取 DMG 挂载内容失败: {e}"))?;
    let mut mounted_app: Option<PathBuf> = None;
    for entry in entries.flatten() {
        let path = entry.path();
        if path
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|name| name.ends_with(".app"))
        {
            mounted_app = Some(path);
            break;
        }
    }
    let source_app = mounted_app.ok_or_else(|| "DMG 镜像中未找到 .app 应用程序包".to_string())?;
    let staged_app = stage_dir.join("RocketX.app");
    let ditto_out = StdCommand::new("ditto")
        .arg(&source_app)
        .arg(&staged_app)
        .output()
        .map_err(|e| format!("复制新版应用包失败: {e}"))?;
    if !ditto_out.status.success() {
        let stderr = String::from_utf8_lossy(&ditto_out.stderr).trim().to_string();
        return Err(format!("提取新版应用包失败: {stderr}"));
    }
    let _ = StdCommand::new("xattr").args(["-cr"]).arg(&staged_app).output();
    if !staged_app.join("Contents").join("MacOS").exists() {
        return Err("提取的新版 .app 包结构不完整".to_string());
    }
    Ok(staged_app)
}

#[cfg(target_os = "macos")]
fn run_macos_elevated_swap(work_dir: &Path, task_id: u64, swap_commands: &str) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt as _;
    use std::process::Command as StdCommand;

    let swap_script_path = work_dir.join(format!("elevated-swap-{task_id}.sh"));
    std::fs::write(
        &swap_script_path,
        format!("#!/bin/sh\nset -e\n{swap_commands}if [ \"$SWAP_FAILED\" = \"1\" ]; then exit 1; fi\n"),
    )
    .map_err(|e| format!("写入提权更新脚本失败: {e}"))?;
    let _ = std::fs::set_permissions(&swap_script_path, std::fs::Permissions::from_mode(0o700));

    let cmd_str = format!("/bin/sh {}", shell_single_quote(&swap_script_path.to_string_lossy()));
    let apple_script = format!(
        r#"do shell script "{}" with administrator privileges"#,
        escape_applescript_string(&cmd_str)
    );
    let osa_out = StdCommand::new("osascript")
        .args(["-e", &apple_script])
        .output()
        .map_err(|e| format!("调用 macOS 管理员授权失败: {e}"))?;
    let _ = std::fs::remove_file(&swap_script_path);
    if !osa_out.status.success() {
        let stderr = String::from_utf8_lossy(&osa_out.stderr).trim().to_string();
        if stderr.contains("User canceled") || stderr.contains("(-128)") {
            return Err("管理员授权已取消，未替换应用程序".to_string());
        }
        return Err(format!("macOS 管理员提权更新失败: {stderr}"));
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn launch_macos_dmg_installer_blocking(task_id: u64, dmg_path: &Path, silent: bool) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt as _;
    use std::os::unix::process::CommandExt as _;
    use std::process::{Command as StdCommand, Stdio};

    let current_exe = std::env::current_exe().map_err(|e| format!("无法获取当前应用执行路径: {e}"))?;
    let apps_rocketx_exists = Path::new("/Applications/RocketX.app").exists();
    let target_app = resolve_macos_target_app_bundle_with_probe(&current_exe, apps_rocketx_exists)?;

    if silent && !can_write_macos_target(&target_app, task_id) {
        return Err("当前应用目录不可写，已跳过自动静默安装以避免密码弹窗".to_string());
    }

    let work_dir = updater_work_dir();
    let mount_dir = work_dir.join(format!("mnt-{task_id}"));
    let stage_dir = work_dir.join(format!("stage-{task_id}"));
    let backup_app = work_dir.join(format!("backup-{task_id}.app"));

    let _ = std::fs::remove_dir_all(&mount_dir);
    let _ = std::fs::remove_dir_all(&stage_dir);
    std::fs::create_dir_all(&mount_dir).map_err(|e| format!("创建 DMG 挂载目录失败: {e}"))?;
    std::fs::create_dir_all(&stage_dir).map_err(|e| format!("创建应用暂存目录失败: {e}"))?;

    let attach_out = StdCommand::new("hdiutil")
        .args(["attach", "-nobrowse", "-readonly", "-noverify", "-noautoopen", "-mountpoint"])
        .arg(&mount_dir)
        .arg(dmg_path)
        .output()
        .map_err(|e| format!("调用 hdiutil 挂载安装包失败: {e}"))?;

    if !attach_out.status.success() {
        let _ = std::fs::remove_dir_all(&mount_dir);
        let _ = std::fs::remove_dir_all(&stage_dir);
        let stderr = String::from_utf8_lossy(&attach_out.stderr).trim().to_string();
        return Err(format!("挂载 DMG 更新镜像失败: {stderr}"));
    }

    let extract_result = extract_app_from_mounted_dmg(&mount_dir, &stage_dir);
    let _ = StdCommand::new("hdiutil")
        .args(["detach"])
        .arg(&mount_dir)
        .arg("-force")
        .output();
    let _ = std::fs::remove_dir_all(&mount_dir);
    if !silent {
        let _ = std::fs::remove_file(dmg_path);
    }

    let staged_app = match extract_result {
        Ok(app) => app,
        Err(err) => {
            let _ = std::fs::remove_dir_all(&stage_dir);
            return Err(err);
        }
    };

    let old_pid = std::process::id();
    let relaunch_script_path = work_dir.join(format!("relaunch-{task_id}.sh"));

    let relaunch_body = if can_write_macos_target(&target_app, task_id) {
        let swap_commands = build_macos_atomic_swap_commands(
            &staged_app,
            &target_app,
            &backup_app,
            &stage_dir,
            None,
            false,
        );
        build_macos_wait_and_relaunch_script(
            old_pid,
            &target_app,
            Some(&swap_commands),
            None,
            &relaunch_script_path,
            silent,
        )
    } else {
        if silent {
            let _ = std::fs::remove_dir_all(&stage_dir);
            return Err("当前应用目录不可写，已跳过自动静默安装以避免密码弹窗".to_string());
        }
        // Keep the old moved bundle on disk until old_pid finishes quit() (e.g. unset_dns.sh),
        // and restore ownership to the login user so future updates need no elevation.
        let swap_commands = build_macos_atomic_swap_commands(
            &staged_app,
            &target_app,
            &backup_app,
            &stage_dir,
            current_macos_uid(),
            true,
        );
        if let Err(err) = run_macos_elevated_swap(&work_dir, task_id, &swap_commands) {
            let _ = std::fs::remove_dir_all(&stage_dir);
            return Err(err);
        }
        build_macos_wait_and_relaunch_script(
            old_pid,
            &target_app,
            None,
            Some(&backup_app),
            &relaunch_script_path,
            false,
        )
    };

    std::fs::write(&relaunch_script_path, relaunch_body)
        .map_err(|e| format!("写入自动重启脚本失败: {e}"))?;
    let _ = std::fs::set_permissions(&relaunch_script_path, std::fs::Permissions::from_mode(0o700));

    StdCommand::new("/bin/sh")
        .arg(&relaunch_script_path)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .process_group(0)
        .spawn()
        .map_err(|e| format!("启动后台更新重启进程失败: {e}"))?;

    if silent {
        let _ = std::fs::remove_file(dmg_path);
    }

    Ok(())
}

const POST_UPDATE_SHOW_WINDOW_MARKER: &str = ".post-update-show-window";
const POST_UPDATE_SILENT_START_MARKER: &str = ".post-update-silent-start";
const POST_UPDATE_MARKER_MAX_AGE_SECS: u64 = 1800;

const AUTO_UPDATE_STATE_FILE: &str = ".auto-update-state.json";
const MAX_SILENT_ATTEMPTS_PER_VERSION: u32 = 2;
const SILENT_ATTEMPT_BACKOFF_SECS: u64 = 1800;

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub(crate) struct AutoUpdatePersistedState {
    #[serde(default)]
    pub last_version: String,
    #[serde(default)]
    pub attempts: u32,
    #[serde(default)]
    pub last_attempt_at_secs: u64,
    #[serde(default)]
    pub last_error: Option<String>,
    #[serde(default)]
    pub ignored_version: Option<String>,
}

pub(crate) fn should_allow_silent_attempt(
    state: &AutoUpdatePersistedState,
    target_version: &str,
    current_version: &str,
    now_secs: u64,
) -> bool {
    let target = target_version.trim();
    if target.is_empty() || target == current_version.trim() {
        return false;
    }
    if state
        .ignored_version
        .as_deref()
        .is_some_and(|ignored| ignored.trim() == target)
    {
        return false;
    }
    if state.last_version.trim() != target {
        return true;
    }
    if state.attempts >= MAX_SILENT_ATTEMPTS_PER_VERSION {
        return false;
    }
    if state.last_attempt_at_secs > 0
        && now_secs >= state.last_attempt_at_secs
        && now_secs - state.last_attempt_at_secs < SILENT_ATTEMPT_BACKOFF_SECS
    {
        return false;
    }
    true
}

fn auto_update_state_path() -> Option<PathBuf> {
    dirs::app_home_dir().ok().map(|dir| dir.join(AUTO_UPDATE_STATE_FILE))
}

fn load_persisted_state_at(path: &Path) -> AutoUpdatePersistedState {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|raw| serde_json::from_str::<AutoUpdatePersistedState>(&raw).ok())
        .unwrap_or_default()
}

static AUTO_UPDATE_STATE_CACHE: Lazy<Mutex<AutoUpdateStateCache>> =
    Lazy::new(|| Mutex::new(AutoUpdateStateCache::default()));

#[derive(Default)]
struct AutoUpdateStateCache {
    entry: Option<(PathBuf, AutoUpdatePersistedState)>,
}

impl AutoUpdateStateCache {
    fn load(&mut self, path: &Path) -> AutoUpdatePersistedState {
        if let Some((cached_path, cached_state)) = self.entry.as_ref()
            && cached_path.as_path() == path
        {
            return cached_state.clone();
        }
        let loaded = load_persisted_state_at(path);
        self.entry = Some((path.to_path_buf(), loaded.clone()));
        loaded
    }

    fn update<F>(&mut self, path: &Path, mutate: F)
    where
        F: FnOnce(&mut AutoUpdatePersistedState) -> bool,
    {
        let mut state = match self.entry.as_ref() {
            Some((cached_path, cached_state)) if cached_path.as_path() == path => cached_state.clone(),
            _ => load_persisted_state_at(path),
        };
        if !mutate(&mut state) {
            if self.entry.as_ref().is_none_or(|(cached_path, _)| cached_path.as_path() != path) {
                self.entry = Some((path.to_path_buf(), state));
            }
            return;
        }
        if save_persisted_state_at(path, &state) {
            self.entry = Some((path.to_path_buf(), state));
        } else {
            self.entry = None;
        }
    }
}

fn save_persisted_state_at(path: &Path, state: &AutoUpdatePersistedState) -> bool {
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let Ok(json) = serde_json::to_string_pretty(state) else {
        return false;
    };
    let tmp = path.with_extension("json.tmp");
    if std::fs::write(&tmp, json).is_ok() && std::fs::rename(&tmp, path).is_ok() {
        return true;
    }
    let _ = std::fs::remove_file(&tmp);
    false
}

fn update_auto_update_state<F>(mutate: F)
where
    F: FnOnce(&mut AutoUpdatePersistedState) -> bool,
{
    let Some(path) = auto_update_state_path() else {
        return;
    };
    AUTO_UPDATE_STATE_CACHE.lock().update(&path, mutate);
}

fn clear_stale_fields(state: &mut AutoUpdatePersistedState, current_version: &str) -> bool {
    if !state.last_version.is_empty() && state.last_version.trim() == current_version.trim() {
        state.last_version.clear();
        state.attempts = 0;
        state.last_attempt_at_secs = 0;
        state.last_error = None;
        return true;
    }
    false
}

pub(crate) fn load_auto_update_state() -> AutoUpdatePersistedState {
    let Some(path) = auto_update_state_path() else {
        return AutoUpdatePersistedState::default();
    };
    AUTO_UPDATE_STATE_CACHE.lock().load(&path)
}

pub(crate) fn record_silent_attempt_start(version: &str) {
    update_auto_update_state(|state| {
        let trimmed = version.trim();
        if state.last_version.trim() != trimmed {
            state.last_version = trimmed.to_string();
            state.attempts = 1;
        } else {
            state.attempts = state.attempts.saturating_add(1);
        }
        state.last_attempt_at_secs = current_unix_secs();
        state.last_error = None;
        true
    });
}

pub(crate) fn record_silent_attempt_error(version: &str, err: &str) {
    update_auto_update_state(|state| {
        let trimmed = version.trim();
        if state.last_version.trim() != trimmed {
            state.last_version = trimmed.to_string();
            state.attempts = 1;
        }
        state.last_attempt_at_secs = current_unix_secs();
        state.last_error = Some(err.to_string());
        true
    });
}

#[cfg(test)]
fn clear_stale_attempt_state_at(path: &Path, current_version: &str) {
    let mut state = load_persisted_state_at(path);
    if clear_stale_fields(&mut state, current_version) {
        let _ = save_persisted_state_at(path, &state);
    }
}

pub fn clear_stale_attempt_state_if_updated(current_version: &str) {
    update_auto_update_state(|state| clear_stale_fields(state, current_version));
}

pub(crate) fn set_ignored_update_version(version: Option<String>) {
    update_auto_update_state(|state| {
        let next = version
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty());
        if state.ignored_version == next {
            return false;
        }
        state.ignored_version = next;
        true
    });
}

pub(crate) fn can_auto_install_without_prompt() -> bool {
    #[cfg(target_os = "windows")]
    {
        if *dirs::PORTABLE_FLAG.get().unwrap_or(&false) {
            return false;
        }
        use deelevate::{PrivilegeLevel, Token};
        Token::with_current_process()
            .and_then(|t| t.privilege_level())
            .map(|level| !matches!(level, PrivilegeLevel::NotPrivileged))
            .unwrap_or(false)
    }
    #[cfg(target_os = "macos")]
    {
        let Ok(current_exe) = std::env::current_exe() else {
            return false;
        };
        let apps_rocketx_exists = Path::new("/Applications/RocketX.app").exists();
        let Ok(target_app) =
            resolve_macos_target_app_bundle_with_probe(&current_exe, apps_rocketx_exists)
        else {
            return false;
        };
        can_write_macos_target(&target_app, 0)
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        false
    }
}

fn current_unix_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn post_update_marker_path(file_name: &str) -> Option<PathBuf> {
    dirs::app_home_dir().ok().map(|dir| dir.join(file_name))
}

fn write_post_update_marker_at(path: &Path, now_secs: u64) {
    if let Err(err) = std::fs::write(path, now_secs.to_string()) {
        logging!(
            warn,
            Type::System,
            "Failed to write post-update marker {}: {err}",
            path.display()
        );
    }
}

fn take_post_update_marker_flag_at(path: &Path, now_secs: u64) -> bool {
    let raw = match std::fs::read_to_string(path) {
        Ok(content) => content,
        Err(_) => return false,
    };
    let _ = std::fs::remove_file(path);
    let Ok(ts) = raw.trim().parse::<u64>() else {
        return false;
    };
    if now_secs >= ts {
        now_secs - ts <= POST_UPDATE_MARKER_MAX_AGE_SECS
    } else {
        ts - now_secs <= 300
    }
}

fn mark_post_update_mode_at(dir: &Path, silent: bool, now_secs: u64) {
    let show_path = dir.join(POST_UPDATE_SHOW_WINDOW_MARKER);
    let silent_path = dir.join(POST_UPDATE_SILENT_START_MARKER);
    if silent {
        let _ = std::fs::remove_file(&show_path);
        write_post_update_marker_at(&silent_path, now_secs);
    } else {
        let _ = std::fs::remove_file(&silent_path);
        write_post_update_marker_at(&show_path, now_secs);
    }
}

pub fn mark_post_update_show_window() {
    if let Ok(dir) = dirs::app_home_dir() {
        mark_post_update_mode_at(&dir, false, current_unix_secs());
    }
}

pub fn mark_post_update_silent_start() {
    if let Ok(dir) = dirs::app_home_dir() {
        mark_post_update_mode_at(&dir, true, current_unix_secs());
    }
}

pub fn take_post_update_show_window_flag() -> bool {
    post_update_marker_path(POST_UPDATE_SHOW_WINDOW_MARKER)
        .map(|path| take_post_update_marker_flag_at(&path, current_unix_secs()))
        .unwrap_or(false)
}

pub fn take_post_update_silent_start_flag() -> bool {
    post_update_marker_path(POST_UPDATE_SILENT_START_MARKER)
        .map(|path| take_post_update_marker_flag_at(&path, current_unix_secs()))
        .unwrap_or(false)
}

#[cfg_attr(
    not(any(target_os = "windows", target_os = "macos")),
    allow(clippy::unused_async)
)]
async fn execute_platform_install_and_quit(
    task_id: u64,
    installer_path: PathBuf,
    silent: bool,
) -> Result<(), String> {
    update_task_snapshot(task_id, |snap| {
        snap.stage = UpdateStage::Installing;
        snap.percent = Some(100.0);
        snap.error = None;
        snap.silent = silent;
    });

    #[cfg(target_os = "windows")]
    {
        tauri::async_runtime::spawn_blocking(move || launch_windows_installer_blocking(&installer_path, silent))
            .await
            .map_err(|e| format!("安装启动线程异常: {e}"))??;
    }

    #[cfg(target_os = "macos")]
    {
        tauri::async_runtime::spawn_blocking(move || {
            launch_macos_dmg_installer_blocking(task_id, &installer_path, silent)
        })
        .await
        .map_err(|e| format!("安装启动线程异常: {e}"))??;
    }

    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        let _ = installer_path;
        let _ = silent;
        return Err("当前操作系统暂不支持应用内自动覆盖安装，请使用浏览器下载".to_string());
    }

    #[cfg(any(target_os = "windows", target_os = "macos"))]
    {
        if silent {
            mark_post_update_silent_start();
        } else {
            mark_post_update_show_window();
        }
        update_task_snapshot(task_id, |snap| {
            snap.stage = UpdateStage::Completed;
            snap.percent = Some(100.0);
            snap.error = None;
        });
        tokio::time::sleep(Duration::from_millis(120)).await;
        crate::feat::quit().await;
        Ok(())
    }
}

async fn run_update_pipeline(
    task_id: u64,
    urls: Vec<String>,
    expected_sha256: Option<String>,
    expected_size: Option<u64>,
    mut cancel_rx: watch::Receiver<bool>,
) {
    let verified = match download_with_fallbacks(
        task_id,
        &urls,
        expected_sha256.as_deref(),
        expected_size,
        &mut cancel_rx,
    )
    .await
    {
        Ok(res) => res,
        Err(err) if err == "CANCELLED" => {
            update_task_snapshot(task_id, |snap| {
                snap.stage = UpdateStage::Cancelled;
                snap.error = None;
            });
            return;
        }
        Err(err) => {
            logging!(error, Type::System, "In-app update download failed: {}", err);
            update_task_snapshot(task_id, |snap| {
                snap.stage = UpdateStage::Error;
                snap.error = Some(err);
            });
            return;
        }
    };

    if *cancel_rx.borrow() {
        remove_file_quietly(&verified.final_path).await;
        update_task_snapshot(task_id, |snap| {
            snap.stage = UpdateStage::Cancelled;
            snap.error = None;
        });
        return;
    }

    if let Err(err) = execute_platform_install_and_quit(task_id, verified.final_path, false).await {
        logging!(error, Type::System, "In-app update install failed: {}", err);
        update_task_snapshot(task_id, |snap| {
            snap.stage = UpdateStage::Error;
            snap.error = Some(err);
        });
    }
}

pub(crate) fn has_staged_auto_installable_update() -> bool {
    let guard = UPDATE_CONTROLLER.lock();
    let Some(staged) = guard.staged.as_ref() else {
        return false;
    };
    !staged.needs_elevation && staged.installer_path.exists()
}

pub(crate) async fn try_install_staged_silently_if_quiet() -> bool {
    use crate::utils::window_manager::{WindowManager, WindowState};

    let cfg = Config::verge().await.data_arc();
    if !cfg.auto_check_update.unwrap_or(true) || !cfg.auto_install_update.unwrap_or(true) {
        return false;
    }
    if WindowManager::get_main_window_state() == WindowState::VisibleFocused {
        return false;
    }

    let (task_id, version, installer_path) = {
        let mut guard = UPDATE_CONTROLLER.lock();
        if guard.snapshot.stage.is_active() {
            return false;
        }
        let Some(staged) = guard.staged.clone() else {
            return false;
        };
        if staged.needs_elevation || !staged.installer_path.exists() {
            return false;
        }
        let state = load_auto_update_state();
        if !should_allow_silent_attempt(&state, &staged.version, env!("CARGO_PKG_VERSION"), current_unix_secs()) {
            return false;
        }
        let task_id = NEXT_TASK_ID.fetch_add(1, Ordering::Relaxed);
        guard.snapshot.task_id = task_id;
        guard.snapshot.version = staged.version.clone();
        guard.snapshot.silent = true;
        guard.snapshot.needs_elevation = false;
        guard.snapshot.error = None;
        guard.cancel_tx = None;
        (task_id, staged.version, staged.installer_path)
    };

    record_silent_attempt_start(&version);
    logging!(
        info,
        Type::System,
        "Starting silent auto-install for staged version {version}"
    );
    match execute_platform_install_and_quit(task_id, installer_path, true).await {
        Ok(()) => {
            UPDATE_CONTROLLER.lock().staged = None;
            true
        }
        Err(err) => {
            logging!(warn, Type::System, "Silent auto-install skipped/failed for {version}: {err}");
            record_silent_attempt_error(&version, &err);
            let updated = {
                let mut guard = UPDATE_CONTROLLER.lock();
                if let Some(staged) = guard.staged.as_mut()
                    && staged.version == version
                {
                    staged.needs_elevation = true;
                }
                guard.snapshot.stage = UpdateStage::ReadyToInstall;
                guard.snapshot.needs_elevation = true;
                guard.snapshot.error = None;
                guard.snapshot.clone()
            };
            emit_snapshot(&updated);
            false
        }
    }
}

pub(crate) async fn stage_or_install_silent_update(
    version: String,
    urls: Vec<String>,
    expected_sha256: String,
    expected_size: Option<u64>,
) -> Result<AppUpdateSnapshot, String> {
    if cfg!(target_os = "windows") && *dirs::PORTABLE_FLAG.get().unwrap_or(&false) {
        return Err("PORTABLE_UNSUPPORTED".to_string());
    }
    if !cfg!(any(target_os = "windows", target_os = "macos")) {
        return Err("UNSUPPORTED_PLATFORM".to_string());
    }

    let trimmed_version = version.trim().to_string();
    if trimmed_version.is_empty() {
        return Err("缺少目标更新版本号".to_string());
    }

    let validated_sha256 = normalize_expected_sha256(Some(&expected_sha256))?
        .ok_or_else(|| "自动静默更新要求清单提供有效的 SHA-256 校验值".to_string())?;
    let safe_urls = sanitize_candidate_urls(&urls, true)?;
    let size_opt = expected_size.filter(|&s| s > 0);

    // Check existing active task or already-staged installer for the same version.
    let staged_snap = {
        let guard = UPDATE_CONTROLLER.lock();
        if guard.snapshot.stage.is_active() {
            return Ok(guard.snapshot.clone());
        }
        if let Some(staged) = guard.staged.as_ref()
            && staged.version == trimmed_version
            && staged.installer_path.exists()
        {
            Some(guard.snapshot.clone())
        } else {
            None
        }
    };
    if let Some(snap) = staged_snap {
        let _ = try_install_staged_silently_if_quiet().await;
        return Ok(UPDATE_CONTROLLER.lock().snapshot.clone().max_or(snap));
    }

    let state = load_auto_update_state();
    if !should_allow_silent_attempt(&state, &trimmed_version, env!("CARGO_PKG_VERSION"), current_unix_secs()) {
        return Err("该版本已忽略或超过静默自动更新重试上限".to_string());
    }

    let (task_id, initial, mut cancel_rx) = {
        let mut guard = UPDATE_CONTROLLER.lock();
        if guard.snapshot.stage.is_active() {
            return Ok(guard.snapshot.clone());
        }
        let task_id = NEXT_TASK_ID.fetch_add(1, Ordering::Relaxed);
        let (cancel_tx, cancel_rx) = watch::channel(false);
        let initial = AppUpdateSnapshot {
            task_id,
            version: trimmed_version.clone(),
            stage: UpdateStage::Connecting,
            downloaded_bytes: 0,
            total_bytes: size_opt,
            percent: compute_percent(0, size_opt),
            error: None,
            silent: true,
            needs_elevation: false,
        };
        guard.snapshot = initial.clone();
        guard.cancel_tx = Some(cancel_tx);
        (task_id, initial, cancel_rx)
    };
    emit_snapshot(&initial);

    let verified = match download_with_fallbacks(
        task_id,
        &safe_urls,
        Some(&validated_sha256),
        size_opt,
        &mut cancel_rx,
    )
    .await
    {
        Ok(res) => res,
        Err(err) if err == "CANCELLED" => {
            update_task_snapshot(task_id, |snap| {
                snap.stage = UpdateStage::Cancelled;
                snap.error = None;
            });
            return Err(err);
        }
        Err(err) => {
            logging!(warn, Type::System, "Silent update download failed for {trimmed_version}: {err}");
            record_silent_attempt_error(&trimmed_version, &err);
            update_task_snapshot(task_id, |snap| {
                snap.stage = UpdateStage::Error;
                snap.error = Some(err.clone());
            });
            return Err(err);
        }
    };

    if *cancel_rx.borrow() {
        remove_file_quietly(&verified.final_path).await;
        update_task_snapshot(task_id, |snap| {
            snap.stage = UpdateStage::Cancelled;
            snap.error = None;
        });
        return Err("CANCELLED".to_string());
    }

    let needs_elevation = !can_auto_install_without_prompt();
    let ready_snap = {
        let mut guard = UPDATE_CONTROLLER.lock();
        if guard.snapshot.task_id != task_id {
            return Ok(guard.snapshot.clone());
        }
        guard.staged = Some(StagedUpdate {
            version: trimmed_version.clone(),
            installer_path: verified.final_path,
            needs_elevation,
        });
        guard.cancel_tx = None;
        guard.snapshot.stage = UpdateStage::ReadyToInstall;
        guard.snapshot.percent = Some(100.0);
        guard.snapshot.error = None;
        guard.snapshot.silent = true;
        guard.snapshot.needs_elevation = needs_elevation;
        guard.snapshot.clone()
    };
    emit_snapshot(&ready_snap);

    logging!(
        info,
        Type::System,
        "Silent update staged for {trimmed_version} (needs_elevation={needs_elevation})"
    );

    if !needs_elevation {
        let installed = try_install_staged_silently_if_quiet().await;
        if !installed && has_staged_auto_installable_update() {
            crate::module::background_update_check::BackgroundUpdateChecker::global()
                .notify_staged_update();
        }
    }
    Ok(UPDATE_CONTROLLER.lock().snapshot.clone())
}

impl AppUpdateSnapshot {
    fn max_or(self, fallback: Self) -> Self {
        if self.task_id >= fallback.task_id {
            self
        } else {
            fallback
        }
    }
}

/// Fetches the official GitHub Releases `update.json` through Clash's active proxy / TUN / direct fallback
/// so manifest integrity (including `sha256`) is anchored strictly to GitHub's official TLS certificate.
pub async fn fetch_official_update_manifest_text() -> Result<String, String> {
    let cache_bust = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let url = format!("{OFFICIAL_MANIFEST_URL}?t={cache_bust}");
    let proxy_candidates = resolve_proxy_candidates().await;

    let mut last_error = String::from("请求官方更新清单失败");
    for proxy_type in proxy_candidates {
        match NetworkManager::new()
            .get_with_interrupt(&url, proxy_type, Some(15), None, false, None)
            .await
        {
            Ok(resp) if resp.status().is_success() => {
                let text = resp.text_with_charset().map_err(|e| e.to_string())?;
                return Ok(text.to_owned());
            }
            Ok(resp) => {
                last_error = format!("HTTP {}", resp.status());
            }
            Err(err) => {
                last_error = err.to_string();
            }
        }
    }

    Err(format!("无法获取官方更新清单: {last_error}"))
}

#[tauri::command]
pub async fn fetch_app_update_manifest() -> CmdResult<smartstring::alias::String> {
    fetch_official_update_manifest_text()
        .await
        .map(smartstring::alias::String::from)
        .map_err(smartstring::alias::String::from)
}

#[tauri::command]
pub fn get_app_update_status() -> AppUpdateSnapshot {
    UPDATE_CONTROLLER.lock().snapshot.clone()
}

#[tauri::command]
pub fn cancel_app_update() -> CmdResult<AppUpdateSnapshot> {
    let updated = {
        let mut guard = UPDATE_CONTROLLER.lock();
        if guard.snapshot.stage == UpdateStage::Installing {
            return Err("安装程序正在启动，当前阶段无法取消".into());
        }
        if !guard.snapshot.stage.is_cancellable() {
            return Ok(guard.snapshot.clone());
        }
        if let Some(tx) = guard.cancel_tx.take() {
            let _ = tx.send(true);
        }
        guard.snapshot.stage = UpdateStage::Cancelled;
        guard.snapshot.error = None;
        guard.snapshot.clone()
    };
    emit_snapshot(&updated);
    Ok(updated)
}

#[tauri::command]
pub fn set_ignored_app_update_version(version: String) -> CmdResult<()> {
    set_ignored_update_version(Some(version));
    Ok(())
}

#[tauri::command]
pub fn install_staged_app_update() -> CmdResult<AppUpdateSnapshot> {
    if cfg!(target_os = "windows") && *dirs::PORTABLE_FLAG.get().unwrap_or(&false) {
        return Err("PORTABLE_UNSUPPORTED".into());
    }
    if !cfg!(any(target_os = "windows", target_os = "macos")) {
        return Err("UNSUPPORTED_PLATFORM".into());
    }

    let (task_id, snapshot, installer_path) = {
        let mut guard = UPDATE_CONTROLLER.lock();
        if guard.snapshot.stage.is_active() {
            return Ok(guard.snapshot.clone());
        }
        let Some(staged) = guard.staged.clone() else {
            return Err("当前没有已下载就绪的安装包".into());
        };
        if !staged.installer_path.exists() {
            guard.staged = None;
            return Err("已缓存的安装包文件不存在，请重新下载更新".into());
        }
        let task_id = NEXT_TASK_ID.fetch_add(1, Ordering::Relaxed);
        let initial = AppUpdateSnapshot {
            task_id,
            version: staged.version,
            stage: UpdateStage::Installing,
            downloaded_bytes: 0,
            total_bytes: None,
            percent: Some(100.0),
            error: None,
            silent: false,
            needs_elevation: staged.needs_elevation,
        };
        guard.snapshot = initial.clone();
        guard.cancel_tx = None;
        (task_id, initial, staged.installer_path)
    };

    emit_snapshot(&snapshot);
    tauri::async_runtime::spawn(async move {
        if let Err(err) = execute_platform_install_and_quit(task_id, installer_path, false).await {
            logging!(error, Type::System, "Staged update install failed: {}", err);
            update_task_snapshot(task_id, |snap| {
                snap.stage = UpdateStage::Error;
                snap.error = Some(err);
            });
        } else {
            UPDATE_CONTROLLER.lock().staged = None;
        }
    });

    Ok(snapshot)
}

#[tauri::command]
pub fn start_app_update(request: AppUpdateRequest) -> CmdResult<AppUpdateSnapshot> {
    if cfg!(target_os = "windows") && *dirs::PORTABLE_FLAG.get().unwrap_or(&false) {
        return Err("PORTABLE_UNSUPPORTED".into());
    }
    if !cfg!(any(target_os = "windows", target_os = "macos")) {
        return Err("UNSUPPORTED_PLATFORM".into());
    }

    let version = request.version.trim().to_string();
    if version.is_empty() {
        return Err("缺少目标更新版本号".into());
    }

    // Reuse an already-downloaded and SHA-256-verified installer when versions match.
    {
        let mut guard = UPDATE_CONTROLLER.lock();
        if let Some(staged) = guard.staged.clone()
            && staged.version == version
            && staged.installer_path.exists()
            && !guard.snapshot.stage.is_active()
        {
            let task_id = NEXT_TASK_ID.fetch_add(1, Ordering::Relaxed);
            let initial = AppUpdateSnapshot {
                task_id,
                version: staged.version,
                stage: UpdateStage::Installing,
                downloaded_bytes: 0,
                total_bytes: None,
                percent: Some(100.0),
                error: None,
                silent: false,
                needs_elevation: staged.needs_elevation,
            };
            guard.snapshot = initial.clone();
            guard.cancel_tx = None;
            drop(guard);
            emit_snapshot(&initial);
            tauri::async_runtime::spawn(async move {
                if let Err(err) =
                    execute_platform_install_and_quit(task_id, staged.installer_path, false).await
                {
                    logging!(error, Type::System, "Staged update install failed: {}", err);
                    update_task_snapshot(task_id, |snap| {
                        snap.stage = UpdateStage::Error;
                        snap.error = Some(err);
                    });
                } else {
                    UPDATE_CONTROLLER.lock().staged = None;
                }
            });
            return Ok(initial);
        }
    }

    let expected_sha256 = normalize_expected_sha256(request.expected_sha256.as_deref())?;
    let urls = sanitize_candidate_urls(&request.urls, expected_sha256.is_some())?;
    let expected_size = request.expected_size.filter(|&s| s > 0);

    let (task_id, snapshot, cancel_rx) = {
        let mut guard = UPDATE_CONTROLLER.lock();
        if guard.snapshot.stage.is_active() && guard.snapshot.version == version {
            return Ok(guard.snapshot.clone());
        }
        if let Some(prev_tx) = guard.cancel_tx.take() {
            let _ = prev_tx.send(true);
        }

        let task_id = NEXT_TASK_ID.fetch_add(1, Ordering::Relaxed);
        let (cancel_tx, cancel_rx) = watch::channel(false);
        let initial = AppUpdateSnapshot {
            task_id,
            version,
            stage: UpdateStage::Connecting,
            downloaded_bytes: 0,
            total_bytes: expected_size,
            percent: compute_percent(0, expected_size),
            error: None,
            silent: false,
            needs_elevation: false,
        };
        guard.snapshot = initial.clone();
        guard.cancel_tx = Some(cancel_tx);
        (task_id, initial, cancel_rx)
    };

    emit_snapshot(&snapshot);
    tauri::async_runtime::spawn(run_update_pipeline(
        task_id,
        urls,
        expected_sha256,
        expected_size,
        cancel_rx,
    ));

    Ok(snapshot)
}

#[cfg(test)]
mod tests {
    use super::{
        Sha256, build_macos_atomic_swap_commands, build_macos_wait_and_relaunch_script,
        escape_applescript_string, looks_like_html_error_page, normalize_expected_sha256,
        resolve_macos_target_app_bundle_with_probe, sanitize_candidate_urls,
        validate_installer_header,
    };
    use std::path::{Path, PathBuf};

    #[test]
    fn sha256_matches_nist_vectors_and_chunked_streaming() {
        let empty = Sha256::new().finalize_hex();
        assert_eq!(
            empty,
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );

        let mut abc = Sha256::new();
        abc.update(b"abc");
        assert_eq!(
            abc.finalize_hex(),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );

        let msg = b"abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq";
        let mut two_block = Sha256::new();
        two_block.update(&msg[..13]);
        two_block.update(&msg[13..41]);
        two_block.update(&msg[41..]);
        assert_eq!(
            two_block.finalize_hex(),
            "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1"
        );

        let payload = vec![b'a'; 1000];
        let mut one_shot = Sha256::new();
        one_shot.update(&payload);
        let expected = one_shot.finalize_hex();

        let mut streamed = Sha256::new();
        for chunk in payload.chunks(7) {
            streamed.update(chunk);
        }
        assert_eq!(streamed.finalize_hex(), expected);
    }

    #[test]
    fn url_sanitizer_enforces_repo_release_scope_and_mirror_sha256_gate() {
        let official = "https://github.com/MikeKen-Ken/clash-verge-rev/releases/download/autobuild/RocketX-Windows-x64-setup.exe".to_string();
        let mirror = "https://gh-proxy.com/https://github.com/MikeKen-Ken/clash-verge-rev/releases/download/autobuild/RocketX-Windows-x64-setup.exe".to_string();
        let evil = "https://evil.example.com/RocketX-Windows-x64-setup.exe".to_string();
        let evil_via_mirror = "https://gh-proxy.com/https://github.com/attacker/repo/releases/download/v1/payload.exe".to_string();

        let without_hash = sanitize_candidate_urls(&[mirror.clone(), official.clone()], false)
            .unwrap_or_default();
        assert_eq!(without_hash, vec![official.clone()]);
        assert!(sanitize_candidate_urls(&[mirror.clone()], false).is_err());

        let with_hash = sanitize_candidate_urls(
            &[official.clone(), mirror.clone(), official.clone()],
            true,
        )
        .unwrap_or_default();
        assert_eq!(with_hash, vec![official, mirror]);

        // Arbitrary domains or foreign repos are ALWAYS rejected even with a valid SHA-256
        assert!(sanitize_candidate_urls(&[evil], true).is_err());
        assert!(sanitize_candidate_urls(&[evil_via_mirror], true).is_err());
        assert!(
            sanitize_candidate_urls(
                &["http://github.com/MikeKen-Ken/clash-verge-rev/releases/download/autobuild/RocketX.exe".to_string()],
                true
            )
            .is_err()
        );
    }

    #[test]
    fn normalize_sha256_accepts_prefixed_hex_and_rejects_malformed() {
        let valid = "SHA256:BA7816BF8F01CFEA414140DE5DAE2223B00361A396177A9CB410FF61F20015AD";
        assert_eq!(
            normalize_expected_sha256(Some(valid)),
            Ok(Some(
                "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad".to_string()
            ))
        );
        assert_eq!(normalize_expected_sha256(Some("  ")), Ok(None));
        assert!(normalize_expected_sha256(Some("not-a-sha256")).is_err());
    }

    #[test]
    fn html_and_pe_header_guards_reject_invalid_payloads() {
        assert!(looks_like_html_error_page(
            b"  <!DOCTYPE html><html><body>Rate limit</body></html>",
            "application/octet-stream"
        ));
        assert!(looks_like_html_error_page(b"MZ\x90\x00", "text/html; charset=utf-8"));
        assert!(!looks_like_html_error_page(b"MZ\x90\x00\x03\x00", "application/octet-stream"));

        assert!(validate_installer_header(b"MZ\x90\x00", true).is_ok());
        assert!(validate_installer_header(b"PK\x03\x04", true).is_err());
        assert!(validate_installer_header(b"\x78\x01\x73\x0d", false).is_ok());
    }

    #[test]
    fn macos_bundle_resolution_handles_translocation_external_disks_and_scripts() {
        assert_eq!(escape_applescript_string(r#"a\b"c"#), r#"a\\b\"c"#);

        let normal = Path::new("/Applications/RocketX.app/Contents/MacOS/rocketx");
        assert_eq!(
            resolve_macos_target_app_bundle_with_probe(normal, true),
            Ok(PathBuf::from("/Applications/RocketX.app"))
        );

        // Direct DMG volume mount -> redirects to /Applications/RocketX.app
        let dmg_mount = Path::new("/Volumes/RocketX/RocketX.app/Contents/MacOS/rocketx");
        assert_eq!(
            resolve_macos_target_app_bundle_with_probe(dmg_mount, false),
            Ok(PathBuf::from("/Applications/RocketX.app"))
        );

        // External SSD install -> preserved in-place
        let external_ssd = Path::new("/Volumes/WorkSSD/Apps/RocketX.app/Contents/MacOS/rocketx");
        assert_eq!(
            resolve_macos_target_app_bundle_with_probe(external_ssd, true),
            Ok(PathBuf::from("/Volumes/WorkSSD/Apps/RocketX.app"))
        );

        // Gatekeeper AppTranslocation -> redirects if /Applications/RocketX.app exists, errors otherwise
        let translocated = Path::new(
            "/private/var/folders/xx/yy/T/AppTranslocation/1234-UUID/d/RocketX.app/Contents/MacOS/rocketx",
        );
        assert_eq!(
            resolve_macos_target_app_bundle_with_probe(translocated, true),
            Ok(PathBuf::from("/Applications/RocketX.app"))
        );
        assert!(resolve_macos_target_app_bundle_with_probe(translocated, false).is_err());

        let dev_bin = Path::new("/Users/dev/target/debug/rocketx");
        assert!(resolve_macos_target_app_bundle_with_probe(dev_bin, true).is_err());

        let swap = build_macos_atomic_swap_commands(
            Path::new("/tmp/stage/RocketX.app"),
            Path::new("/Applications/RocketX.app"),
            Path::new("/tmp/backup.app"),
            Path::new("/tmp/stage"),
            Some(501),
            true,
        );
        assert!(swap.contains("chown -R 501:staff '/Applications/RocketX.app'"));
        assert!(!swap.contains("rm -rf '/tmp/backup.app' '/tmp/stage'"));

        let relaunch = build_macos_wait_and_relaunch_script(
            4242,
            Path::new("/Applications/RocketX.app"),
            None,
            Some(Path::new("/tmp/backup.app")),
            Path::new("/tmp/relaunch.sh"),
            false,
        );
        assert!(relaunch.contains("kill -TERM 4242"));
        assert!(relaunch.contains("rm -rf '/tmp/backup.app'"));
        assert!(relaunch.contains("open '/Applications/RocketX.app'"));

        let silent_relaunch = build_macos_wait_and_relaunch_script(
            4242,
            Path::new("/Applications/RocketX.app"),
            None,
            None,
            Path::new("/tmp/relaunch.sh"),
            true,
        );
        assert!(silent_relaunch.contains("open -g '/Applications/RocketX.app'"));
        assert!(!silent_relaunch.contains("open '/Applications/RocketX.app'"));
    }

    #[test]
    fn post_update_show_and_silent_markers_are_mutually_exclusive() {
        let dir = std::env::temp_dir().join(format!(
            "rocketx-post-update-marker-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        let _ = std::fs::create_dir_all(&dir);
        let show_marker = dir.join(super::POST_UPDATE_SHOW_WINDOW_MARKER);
        let silent_marker = dir.join(super::POST_UPDATE_SILENT_START_MARKER);

        super::mark_post_update_mode_at(&dir, false, 10_000);
        assert!(show_marker.exists());
        assert!(!silent_marker.exists());

        super::mark_post_update_mode_at(&dir, true, 10_010);
        assert!(!show_marker.exists());
        assert!(silent_marker.exists());
        assert!(super::take_post_update_marker_flag_at(&silent_marker, 10_040));
        assert!(!super::take_post_update_marker_flag_at(&silent_marker, 10_041));

        super::write_post_update_marker_at(&show_marker, 10_000);
        assert!(!super::take_post_update_marker_flag_at(&show_marker, 12_000));
        assert!(!show_marker.exists());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn silent_attempt_state_enforces_ignore_max_attempts_backoff_and_clear() {
        let mut state = super::AutoUpdatePersistedState::default();
        assert!(super::should_allow_silent_attempt(&state, "2.4.7", "2.4.6", 10_000));
        assert!(!super::should_allow_silent_attempt(&state, "2.4.6", "2.4.6", 10_000));

        // Ignored version is suppressed
        state.ignored_version = Some("2.4.7".to_string());
        assert!(!super::should_allow_silent_attempt(&state, "2.4.7", "2.4.6", 10_000));
        assert!(super::should_allow_silent_attempt(&state, "2.4.8", "2.4.6", 10_000));
        state.ignored_version = None;

        // First failure triggers 30m backoff
        state.last_version = "2.4.7".to_string();
        state.attempts = 1;
        state.last_attempt_at_secs = 10_000;
        assert!(!super::should_allow_silent_attempt(&state, "2.4.7", "2.4.6", 10_000 + 1799));
        assert!(super::should_allow_silent_attempt(&state, "2.4.7", "2.4.6", 10_000 + 1800));

        // Max 2 attempts blocks further silent tries for the same version
        state.attempts = 2;
        assert!(!super::should_allow_silent_attempt(&state, "2.4.7", "2.4.6", 10_000 + 99_999));
        // New version resets
        assert!(super::should_allow_silent_attempt(&state, "2.4.8", "2.4.6", 10_000 + 10));

        // Clear stale state once updated to that version
        let dir = std::env::temp_dir().join(format!(
            "rocketx-auto-update-state-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        let path = dir.join(super::AUTO_UPDATE_STATE_FILE);
        super::save_persisted_state_at(&path, &state);
        super::clear_stale_attempt_state_at(&path, "2.4.7");
        let cleared = super::load_persisted_state_at(&path);
        assert_eq!(cleared.last_version, "");
        assert_eq!(cleared.attempts, 0);
        // Verify in-memory cache updates on save and stays consistent without re-reading disk.
        assert!(super::save_persisted_state_at(&path, &state));
        let mut cache = super::AutoUpdateStateCache::default();
        let cached_before = cache.load(&path);
        assert_eq!(cached_before.last_version, "2.4.7");
        cache.update(&path, |s| super::clear_stale_fields(s, "2.4.7"));
        let _ = std::fs::remove_file(&path);
        assert_eq!(cache.load(&path).last_version, "");
        assert_eq!(cache.load(&path).attempts, 0);

        let _ = std::fs::remove_dir_all(&dir);
    }
}
