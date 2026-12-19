use std::{
    cmp::Ordering,
    sync::atomic::{AtomicBool, Ordering as AtomicOrdering},
    time::Duration,
};

use chrono::{DateTime, FixedOffset, NaiveDate, Utc};
use clash_verge_logging::{Type, logging};
use once_cell::sync::OnceCell;
use serde::Deserialize;

use crate::{
    cmd::app_update::fetch_official_update_manifest_text,
    config::Config,
    process::AsyncHandler,
    utils::{
        notification::{NotificationEvent, notify_event},
        window_manager::WindowManager,
    },
};

const INITIAL_DELAY: Duration = Duration::from_secs(60);
const CHECK_INTERVAL: Duration = Duration::from_secs(6 * 3600);
const SHANGHAI_OFFSET_SECS: i32 = 8 * 3600;

#[derive(Debug, Deserialize)]
struct UpdateManifestLite {
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    version: Option<String>,
    #[serde(default)]
    pub_date: Option<String>,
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
}

impl BackgroundUpdateChecker {
    pub fn global() -> &'static Self {
        static INSTANCE: OnceCell<BackgroundUpdateChecker> = OnceCell::new();
        INSTANCE.get_or_init(|| Self {
            started: AtomicBool::new(false),
        })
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
        let mut ticker = tokio::time::interval(CHECK_INTERVAL);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

        loop {
            ticker.tick().await;

            let enabled = Config::verge()
                .await
                .data_arc()
                .auto_check_update
                .unwrap_or(true);
            if !enabled {
                continue;
            }
            // When the main window is open, auto-update-bridge.tsx handles checks interactively.
            if WindowManager::get_main_window().is_some() {
                continue;
            }

            let raw = match fetch_official_update_manifest_text().await {
                Ok(text) => text,
                Err(err) => {
                    logging!(debug, Type::System, "Headless update check skipped: {err}");
                    continue;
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
                    continue;
                }
            };
            let remote_version = manifest
                .name
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .or_else(|| {
                    manifest
                        .version
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                });
            let Some(remote_version) = remote_version else {
                continue;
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
                continue;
            }
            if last_notified.as_deref() == Some(remote_version) {
                continue;
            }
            last_notified = Some(remote_version.to_string());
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

    #[allow(non_snake_case)]
    fn DateTime_parse(raw: &str) -> i64 {
        chrono::DateTime::parse_from_rfc3339(raw)
            .expect("valid rfc3339")
            .timestamp_millis()
    }
}
