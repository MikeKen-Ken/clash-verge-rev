use std::{
    cmp::Ordering,
    collections::HashMap,
    sync::atomic::{AtomicBool, Ordering as AtomicOrdering},
    time::Duration,
};

use chrono::{DateTime, FixedOffset, NaiveDate, Utc};
use clash_verge_logging::{Type, logging};
use once_cell::sync::OnceCell;
use serde::Deserialize;
use tokio::sync::Notify;

use crate::{
    cmd::app_update::{
        UpdateStage, fetch_official_update_manifest_text, has_staged_auto_installable_update,
        load_auto_update_state, normalize_expected_sha256, sanitize_candidate_urls,
        should_allow_silent_attempt, stage_or_install_silent_update,
        try_install_staged_silently_if_quiet,
    },
    config::Config,
    process::AsyncHandler,
    utils::{
        notification::{NotificationEvent, notify_event},
        window_manager::WindowManager,
    },
};

const INITIAL_DELAY: Duration = Duration::from_secs(20);
const CHECK_INTERVAL: Duration = Duration::from_secs(6 * 3600);
const QUIET_INSTALL_POLL_INTERVAL: Duration = Duration::from_secs(15);
const SHANGHAI_OFFSET_SECS: i32 = 8 * 3600;
const GH_PROXY_PREFIX: &str = "https://gh-proxy.com/";
const LEGACY_PROXY_PREFIX: &str = "https://download.clashverge.dev/";

#[derive(Debug, Clone, Deserialize)]
struct ManifestPlatformEntry {
    #[serde(default)]
    url: Option<String>,
    #[serde(default)]
    sha256: Option<String>,
    #[serde(default)]
    size: Option<u64>,
}

#[derive(Debug, Deserialize)]
struct UpdateManifestLite {
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    version: Option<String>,
    #[serde(default)]
    pub_date: Option<String>,
    #[serde(default)]
    platforms: Option<HashMap<String, ManifestPlatformEntry>>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ResolvedSilentAsset {
    pub urls: Vec<String>,
    pub sha256: String,
    pub size: Option<u64>,
}

fn unwrap_proxy_url(raw: &str) -> &str {
    let trimmed = raw.trim();
    for prefix in [GH_PROXY_PREFIX, LEGACY_PROXY_PREFIX] {
        if let Some(rest) = trimmed.strip_prefix(prefix) {
            return rest;
        }
    }
    trimmed
}

pub(crate) fn platform_keys_for_target(os: &str, arch: &str) -> &'static [&'static str] {
    match os {
        "windows" => match arch {
            "aarch64" => &["windows-aarch64", "windows-x86_64", "win64"],
            "x86" => &["windows-x86", "windows-i686"],
            _ => &["windows-x86_64", "win64", "windows-x86", "windows-i686"],
        },
        "macos" => match arch {
            "aarch64" => &["darwin-aarch64", "darwin-arm64", "darwin"],
            _ => &["darwin-x86_64", "darwin-intel"],
        },
        _ => &[],
    }
}

fn resolve_manifest_asset_for_keys(
    platforms: Option<&HashMap<String, ManifestPlatformEntry>>,
    keys: &[&str],
) -> Option<ResolvedSilentAsset> {
    let map = platforms?;
    let entry = keys.iter().find_map(|key| {
        let candidate = map.get(*key)?;
        candidate.url.as_deref().map(str::trim).filter(|u| !u.is_empty())?;
        Some(candidate)
    })?;

    let raw_url = entry.url.as_deref()?.trim();
    let sha256 = normalize_expected_sha256(entry.sha256.as_deref()).ok()??;
    let primary = unwrap_proxy_url(raw_url).to_string();
    let mirror = format!("{GH_PROXY_PREFIX}{primary}");
    let urls = sanitize_candidate_urls(&[primary, mirror], true).ok()?;
    let size = entry.size.filter(|&s| s > 0);
    Some(ResolvedSilentAsset { urls, sha256, size })
}

fn resolve_manifest_asset_for_current_platform(
    platforms: Option<&HashMap<String, ManifestPlatformEntry>>,
) -> Option<ResolvedSilentAsset> {
    let keys = platform_keys_for_target(std::env::consts::OS, std::env::consts::ARCH);
    resolve_manifest_asset_for_keys(platforms, keys)
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum IdentToken {
    Num(u64),
    Text(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct VersionParts {
    main: Vec<u64>,
    pre: Vec<IdentToken>,
    build: Vec<IdentToken>,
}

fn parse_ident_tokens(raw: &str) -> Vec<IdentToken> {
    if raw.is_empty() {
        return Vec::new();
    }
    raw.split('.')
        .map(|token| {
            if !token.is_empty() && token.bytes().all(|b| b.is_ascii_digit()) {
                token
                    .parse::<u64>()
                    .map(IdentToken::Num)
                    .unwrap_or_else(|_| IdentToken::Text(token.to_string()))
            } else {
                IdentToken::Text(token.to_string())
            }
        })
        .collect()
}

fn split_version(raw: &str) -> Option<VersionParts> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let normalized = trimmed
        .strip_prefix('v')
        .or_else(|| trimmed.strip_prefix('V'))
        .unwrap_or(trimmed);

    let (core, build_part) = match normalized.find('+') {
        Some(idx) => (&normalized[..idx], &normalized[idx + 1..]),
        None => (normalized, ""),
    };
    let (main_part, pre_part) = match core.find('-') {
        Some(idx) => (&core[..idx], &core[idx + 1..]),
        None => (core, ""),
    };
    let main_segments: Vec<&str> = main_part.split('.').collect();
    if !(2..=3).contains(&main_segments.len()) {
        return None;
    }
    let mut main = Vec::with_capacity(main_segments.len());
    for seg in main_segments {
        if seg.is_empty() || !seg.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        main.push(seg.parse::<u64>().ok()?);
    }

    Some(VersionParts {
        main,
        pre: parse_ident_tokens(pre_part),
        build: parse_ident_tokens(build_part),
    })
}

fn compare_ident_sequences(a: &[IdentToken], b: &[IdentToken]) -> Ordering {
    let len = a.len().max(b.len());
    for i in 0..len {
        match (a.get(i), b.get(i)) {
            (None, None) => return Ordering::Equal,
            (None, Some(_)) => return Ordering::Less,
            (Some(_), None) => return Ordering::Greater,
            (Some(IdentToken::Num(x)), Some(IdentToken::Num(y))) => {
                let ord = x.cmp(y);
                if ord != Ordering::Equal {
                    return ord;
                }
            }
            (Some(IdentToken::Num(_)), Some(IdentToken::Text(_))) => return Ordering::Less,
            (Some(IdentToken::Text(_)), Some(IdentToken::Num(_))) => return Ordering::Greater,
            (Some(IdentToken::Text(x)), Some(IdentToken::Text(y))) => {
                let ord = x.cmp(y);
                if ord != Ordering::Equal {
                    return ord;
                }
            }
        }
    }
    Ordering::Equal
}

fn compare_main(a: &[u64], b: &[u64]) -> Ordering {
    let len = a.len().max(b.len());
    for i in 0..len {
        let ord = a.get(i).copied().unwrap_or(0).cmp(&b.get(i).copied().unwrap_or(0));
        if ord != Ordering::Equal {
            return ord;
        }
    }
    Ordering::Equal
}

fn compare_precedence(a: &VersionParts, b: &VersionParts) -> Ordering {
    let main_ord = compare_main(&a.main, &b.main);
    if main_ord != Ordering::Equal {
        return main_ord;
    }
    match (a.pre.is_empty(), b.pre.is_empty()) {
        (true, true) => Ordering::Equal,
        (true, false) => Ordering::Greater,
        (false, true) => Ordering::Less,
        (false, false) => compare_ident_sequences(&a.pre, &b.pre),
    }
}

fn compare_version_parts(a: &VersionParts, b: &VersionParts) -> Ordering {
    let prec = compare_precedence(a, b);
    if prec != Ordering::Equal {
        return prec;
    }
    match (a.build.is_empty(), b.build.is_empty()) {
        (true, true) => Ordering::Equal,
        (true, false) => Ordering::Less,
        (false, true) => Ordering::Greater,
        (false, false) => compare_ident_sequences(&a.build, &b.build),
    }
}

fn shanghai_ymd_to_ms(year: i32, month: u32, day: u32) -> Option<i64> {
    let date = NaiveDate::from_ymd_opt(year, month, day)?;
    let offset = FixedOffset::east_opt(SHANGHAI_OFFSET_SECS)?;
    let dt = date
        .and_hms_opt(0, 0, 0)?
        .and_local_timezone(offset)
        .single()?;
    Some(dt.timestamp_millis())
}

fn infer_autobuild_time(version: &str, now_ms: i64) -> Option<i64> {
    let parts = split_version(version)?;
    if parts.build.len() < 2 {
        return None;
    }
    let is_ab = matches!(&parts.build[0], IdentToken::Text(s) if s.eq_ignore_ascii_case("ab"));
    if !is_ab {
        return None;
    }
    let stamp = match &parts.build[1] {
        IdentToken::Num(n) => format!("{n}"),
        IdentToken::Text(s) => s.clone(),
    };
    let padded = if stamp.len() <= 4 && stamp.bytes().all(|b| b.is_ascii_digit()) {
        format!("{stamp:0>4}")
    } else {
        stamp
    };
    if padded.len() == 8 && padded.bytes().all(|b| b.is_ascii_digit()) {
        let year = padded[0..4].parse::<i32>().ok()?;
        let month = padded[4..6].parse::<u32>().ok()?;
        let day = padded[6..8].parse::<u32>().ok()?;
        return shanghai_ymd_to_ms(year, month, day);
    }
    if padded.len() == 4 && padded.bytes().all(|b| b.is_ascii_digit()) {
        let month = padded[0..2].parse::<u32>().ok()?;
        let day = padded[2..4].parse::<u32>().ok()?;
        let offset = FixedOffset::east_opt(SHANGHAI_OFFSET_SECS)?;
        let now_sh = DateTime::from_timestamp_millis(now_ms)?.with_timezone(&offset);
        let mut year = chrono::Datelike::year(&now_sh);
        if let Some(candidate) = shanghai_ymd_to_ms(year, month, day)
            && candidate > now_ms
        {
            year -= 1;
        }
        return shanghai_ymd_to_ms(year, month, day);
    }
    None
}

fn is_same_ab_commit(a: &VersionParts, b: &VersionParts) -> bool {
    if a.build.len() < 3 || b.build.len() < 3 {
        return false;
    }
    matches!(&a.build[0], IdentToken::Text(s) if s.eq_ignore_ascii_case("ab"))
        && matches!(&b.build[0], IdentToken::Text(s) if s.eq_ignore_ascii_case("ab"))
        && a.build[1] == b.build[1]
        && a.build[2] == b.build[2]
}

pub(crate) fn should_offer_fork_update(
    remote_version: &str,
    local_version: &str,
    pub_date: Option<&str>,
    now_ms: i64,
) -> Option<bool> {
    let remote = split_version(remote_version)?;
    let local = split_version(local_version)?;
    let comparison = compare_version_parts(&remote, &local);
    if comparison == Ordering::Equal {
        return Some(false);
    }
    let precedence = compare_precedence(&remote, &local);
    if precedence != Ordering::Equal {
        return Some(precedence == Ordering::Greater);
    }
    if is_same_ab_commit(&remote, &local) {
        return Some(comparison == Ordering::Greater);
    }

    let local_time = infer_autobuild_time(local_version, now_ms);
    let remote_published = pub_date
        .and_then(|s| DateTime::parse_from_rfc3339(s.trim()).ok())
        .map(|dt| dt.timestamp_millis());
    let remote_time = remote_published.or_else(|| infer_autobuild_time(remote_version, now_ms));

    if let (Some(lt), Some(rt)) = (local_time, remote_time) {
        if rt != lt {
            return Some(rt > lt);
        }
        return Some(remote_version.trim() != local_version.trim());
    }
    if compare_main(&remote.main, &local.main) == Ordering::Equal
        && remote.build.is_empty()
        && !local.build.is_empty()
    {
        return Some(true);
    }
    Some(comparison == Ordering::Greater)
}

pub struct BackgroundUpdateChecker {
    started: AtomicBool,
    staged_notify: Notify,
}

impl BackgroundUpdateChecker {
    pub fn global() -> &'static Self {
        static INSTANCE: OnceCell<BackgroundUpdateChecker> = OnceCell::new();
        INSTANCE.get_or_init(|| Self {
            started: AtomicBool::new(false),
            staged_notify: Notify::new(),
        })
    }

    pub fn notify_staged_update(&self) {
        self.staged_notify.notify_one();
    }

    pub fn start(&self) {
        if self.started.swap(true, AtomicOrdering::SeqCst) {
            return;
        }
        AsyncHandler::spawn(|| async {
            Self::run_loop().await;
        });
    }

    async fn run_loop() {
        tokio::time::sleep(INITIAL_DELAY).await;
        let mut last_notified: Option<String> = None;
        let mut last_checked_at: Option<tokio::time::Instant> = None;

        loop {
            // Quietly install an already-staged auto-installable update whenever the main window is unfocused/closed.
            if has_staged_auto_installable_update() {
                let _ = try_install_staged_silently_if_quiet().await;
            }

            if last_checked_at.is_none_or(|t| t.elapsed() >= CHECK_INTERVAL) {
                last_checked_at = Some(tokio::time::Instant::now());
                Self::run_manifest_check(&mut last_notified).await;
            }

            // Only poll every 15s while a staged auto-installable update exists; otherwise sleep until the next check or notification.
            let sleep_duration = if has_staged_auto_installable_update() {
                QUIET_INSTALL_POLL_INTERVAL
            } else {
                last_checked_at.map_or(CHECK_INTERVAL, |t| CHECK_INTERVAL.saturating_sub(t.elapsed()))
            };
            if !sleep_duration.is_zero() {
                tokio::select! {
                    () = tokio::time::sleep(sleep_duration) => {}
                    () = Self::global().staged_notify.notified() => {}
                }
            }
        }
    }

    async fn run_manifest_check(last_notified: &mut Option<String>) {
        let cfg = Config::verge().await.data_arc();
        let auto_check_enabled = cfg.auto_check_update.unwrap_or(true);
        let auto_install_enabled = cfg.auto_install_update.unwrap_or(true);
        if !auto_check_enabled {
            return;
        }

        // When auto silent install is disabled and the main window is open,
        // auto-update-bridge.tsx handles interactive confirmation.
        if !auto_install_enabled && WindowManager::get_main_window().is_some() {
            return;
        }

        let raw = match fetch_official_update_manifest_text().await {
            Ok(text) => text,
            Err(err) => {
                logging!(debug, Type::System, "Headless update check skipped: {err}");
                return;
            }
        };
        let manifest: UpdateManifestLite = match serde_json::from_str(&raw) {
            Ok(m) => m,
            Err(err) => {
                logging!(
                    warn,
                    Type::System,
                    "Headless update check failed to parse manifest: {err}"
                );
                return;
            }
        };
        let remote_version = manifest
            .version
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or_else(|| {
                manifest
                    .name
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
            });
        let Some(remote_version) = remote_version else {
            return;
        };
        let local_version = env!("CARGO_PKG_VERSION");
        let now_ms = Utc::now().timestamp_millis();
        if should_offer_fork_update(
            remote_version,
            local_version,
            manifest.pub_date.as_deref(),
            now_ms,
        ) != Some(true)
        {
            return;
        }

        let state = load_auto_update_state();
        if state
            .ignored_version
            .as_deref()
            .is_some_and(|ignored| ignored.trim() == remote_version)
        {
            return;
        }

        if auto_install_enabled {
            let now_secs = Utc::now().timestamp().max(0) as u64;
            if !should_allow_silent_attempt(&state, remote_version, local_version, now_secs) {
                logging!(
                    debug,
                    Type::System,
                    "Skipping silent update for {remote_version}: ignored, max attempts reached, or in backoff"
                );
                return;
            }

            let Some(asset) = resolve_manifest_asset_for_current_platform(manifest.platforms.as_ref()) else {
                logging!(
                    debug,
                    Type::System,
                    "Silent update skipped for {remote_version}: missing platform installer URL or valid SHA-256"
                );
                return;
            };

            match stage_or_install_silent_update(
                remote_version.to_string(),
                asset.urls,
                asset.sha256,
                asset.size,
            )
            .await
            {
                Ok(snap) => {
                    if snap.stage == UpdateStage::ReadyToInstall
                        && snap.needs_elevation
                        && last_notified.as_deref() != Some(remote_version)
                    {
                        *last_notified = Some(remote_version.to_string());
                        notify_event(NotificationEvent::UpdateReady {
                            version: remote_version,
                        })
                        .await;
                    }
                }
                Err(err) => {
                    logging!(
                        debug,
                        Type::System,
                        "Silent update stage/install skipped for {remote_version}: {err}"
                    );
                }
            }
            return;
        }

        if last_notified.as_deref() == Some(remote_version) {
            return;
        }
        *last_notified = Some(remote_version.to_string());
        logging!(
            info,
            Type::System,
            "Headless update check found new version {remote_version} (local={local_version})"
        );
        notify_event(NotificationEvent::UpdateAvailable {
            version: remote_version,
        })
        .await;
    }
}

#[cfg(test)]
mod tests {
    use super::should_offer_fork_update;

    #[test]
    fn fork_update_comparison_handles_run_numbers_and_cross_year() {
        let now = DateTime_parse("2026-12-19T09:00:00+08:00");
        assert_eq!(
            should_offer_fork_update("2.4.6+ab.1219.8eff522.427", "2.4.6+ab.1219.8eff522.427", None, now),
            Some(false)
        );
        assert_eq!(
            should_offer_fork_update("2.4.6+ab.1219.8eff522.427", "2.4.6+ab.1219.8eff522", None, now),
            Some(true)
        );
        assert_eq!(
            should_offer_fork_update("2.4.6+ab.1219.8eff522.427", "2.4.6+ab.1219.8eff522.426.2", None, now),
            Some(true)
        );
        assert_eq!(
            should_offer_fork_update(
                "2.4.6+ab.1219.8eff522.426",
                "2.4.6+ab.1219.8eff522.427",
                Some("2026-12-19T08:59:00+08:00"),
                now
            ),
            Some(false)
        );
        assert_eq!(
            should_offer_fork_update("2.4.6+ab.0825.dc03999", "2.4.6+ab.1225.aaaaaaa", None, DateTime_parse("2026-08-25T12:00:00+08:00")),
            Some(true)
        );
        assert_eq!(
            should_offer_fork_update("2.4.5+ab.1219.bbbbbbb", "2.4.6+ab.0101.aaaaaaa", None, now),
            Some(false)
        );
    }

    #[test]
    fn manifest_asset_resolution_requires_valid_sha256_and_matches_platform() {
        let valid_sha = "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1";
        let official_win =
            "https://github.com/MikeKen-Ken/clash-verge-rev/releases/download/autobuild/RocketX-Windows-x64-setup.exe";
        let official_mac =
            "https://github.com/MikeKen-Ken/clash-verge-rev/releases/download/autobuild/RocketX-macOS-arm64.dmg";

        let mut platforms = super::HashMap::new();
        platforms.insert(
            "windows-x86_64".to_string(),
            super::ManifestPlatformEntry {
                url: Some(format!("https://gh-proxy.com/{official_win}")),
                sha256: Some(valid_sha.to_string()),
                size: Some(42_000_000),
            },
        );
        platforms.insert(
            "darwin-aarch64".to_string(),
            super::ManifestPlatformEntry {
                url: Some(official_mac.to_string()),
                sha256: None,
                size: Some(40_000_000),
            },
        );

        let win_asset = super::resolve_manifest_asset_for_keys(
            Some(&platforms),
            super::platform_keys_for_target("windows", "x86_64"),
        )
        .expect("win asset with sha256 should resolve");
        assert_eq!(win_asset.urls[0], official_win);
        assert_eq!(win_asset.sha256, valid_sha);
        assert_eq!(win_asset.size, Some(42_000_000));

        // Missing SHA-256 must be rejected for silent auto-update
        let mac_asset = super::resolve_manifest_asset_for_keys(
            Some(&platforms),
            super::platform_keys_for_target("macos", "aarch64"),
        );
        assert!(mac_asset.is_none());
    }

    #[allow(non_snake_case)]
    fn DateTime_parse(raw: &str) -> i64 {
        chrono::DateTime::parse_from_rfc3339(raw)
            .expect("valid rfc3339")
            .timestamp_millis()
    }
}
