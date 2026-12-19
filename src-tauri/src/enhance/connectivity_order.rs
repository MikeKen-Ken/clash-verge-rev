//! 在 Config::generate 阶段按惩罚有效延迟（含失败 timeout）重排 proxies / proxy-groups.proxies。

use crate::utils::dirs;
use chrono::{Duration, Local, NaiveDate};
use serde::Deserialize;
use serde_yaml_ng::{Mapping, Value};
use std::collections::HashMap;
use std::path::PathBuf;

const STATS_FILE: &str = "proxy-connectivity-stats.json";
const PRICING_FILE: &str = "proxy-pricing.json";
const PRICING_MIN_MULT: f64 = 0.05;
const PRICING_MAX_NODE_MULT: f64 = 20.0;
const PRICING_MAX_COST: f64 = 50.0;
const PRICING_MIN_ADJ_FACTOR: f64 = 0.80;
const PRICING_MAX_ADJ_FACTOR: f64 = 1.50;
const RETENTION_DAYS: i64 = 30;
const DECAY_HALF_LIFE_DAYS: f64 = 1.5;
const PRIOR_VIRTUAL_SAMPLES: f64 = 12.0;
const FALLBACK_DELAY_MS: f64 = 400.0;
const PRIOR_MIN_DELAY_MS: f64 = 150.0;
const PRIOR_MAX_DELAY_MS: f64 = 600.0;
const SCORE_REFERENCE_DELAY_MS: f64 = 400.0;
const JITTER_VIRTUAL_SAMPLES: f64 = 5.0;
const JITTER_PENALTY_WEIGHT: f64 = 0.5;
const JITTER_MAX_STDDEV_MS: f64 = 1000.0;
const RECENT_FAILURE_HALF_LIFE_SECS: f64 = 7200.0;
const RECENT_FAILURE_MAX_AGE_SECS: i64 = 86400;
const RECENT_FAILURE_PENALTY_PER_STREAK_MS: f64 = 600.0;
const RECENT_FAILURE_MAX_PENALTY_MS: f64 = 3000.0;
const MAX_CONSECUTIVE_FAILURES: i64 = 20;
const MAX_EFFECTIVE_DAILY_TRIALS: f64 = 50.0;
const RECENT_FAIL_RATE_MIN_TRIALS: f64 = 3.0;
const RECENT_FAIL_RATE_VIRTUAL_SAMPLES: f64 = 6.0;
const RECENT_FAIL_RATE_WEIGHT_MS: f64 = 3000.0;
const RECENT_FAIL_RATE_MAX_PENALTY_MS: f64 = 2500.0;
const THROUGHPUT_MAX_KBPS: i64 = 500_000;
const THROUGHPUT_MAX_SAMPLES: i64 = 200;
const THROUGHPUT_STALE_RESET_SECS: i64 = 2 * 86400;
const THROUGHPUT_RETENTION_SECS: i64 = 30 * 86400;
const MAX_SAFE_COUNT: i64 = 9_007_199_254_740_991;
const MAX_FUTURE_TIMESTAMP_SKEW_SECS: i64 = 300;

fn clamp_safe_count(value: i64) -> i64 {
    value.clamp(0, MAX_SAFE_COUNT)
}

fn clamp_timestamp(ts: i64, now_sec: i64) -> i64 {
    if ts <= 0 {
        return 0;
    }
    if now_sec > 0 && ts > now_sec + MAX_FUTURE_TIMESTAMP_SKEW_SECS {
        return now_sec;
    }
    ts
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ScoreProfile {
    Default,
    Google,
    Download,
}

fn score_profile_for_group(group_name: &str) -> ScoreProfile {
    let lower = group_name.to_ascii_lowercase();
    if lower.contains("download") {
        ScoreProfile::Download
    } else if lower.contains("google") {
        ScoreProfile::Google
    } else {
        ScoreProfile::Default
    }
}

#[derive(Debug, Default, Deserialize)]
struct DayCounts {
    #[serde(default)]
    s: i64,
    #[serde(default)]
    f: i64,
    #[serde(default)]
    ds: i64,
    #[serde(default)]
    js: i64,
    #[serde(default)]
    jd: i64,
    #[serde(default)]
    jd2: i64,
}

#[derive(Debug, Default, Deserialize)]
struct ProxyConnectivityEntry {
    #[serde(default)]
    days: HashMap<String, DayCounts>,
    #[serde(default)]
    ls: i64,
    #[serde(default)]
    lf: i64,
    #[serde(default)]
    cf: i64,
    #[serde(default)]
    tp: i64,
    #[serde(default)]
    tpn: i64,
    #[serde(default)]
    tpt: i64,
}

#[derive(Debug, Deserialize)]
struct StatsFileV2 {
    #[serde(default)]
    v: i64,
    #[serde(default)]
    data: HashMap<String, ProxyConnectivityEntry>,
}

#[derive(Debug, Deserialize)]
struct LegacyEntry {
    #[serde(default)]
    success: i64,
    #[serde(default)]
    failure: i64,
}

#[derive(Debug, Clone, Copy, Default)]
struct WeightedStats {
    success: f64,
    failure: f64,
    delay_sum: f64,
    recent_success: f64,
    recent_failure: f64,
    jitter_count: f64,
    jitter_delay_sum: f64,
    jitter_delay_sq_sum: f64,
    last_success_at: i64,
    last_failure_at: i64,
    consecutive_failures: i64,
    throughput_kbps: i64,
    throughput_samples: i64,
    throughput_updated_at: i64,
}

fn cutoff_day(now: NaiveDate) -> NaiveDate {
    now - Duration::days(RETENTION_DAYS - 1)
}

fn day_age_in_days(day: NaiveDate, today: NaiveDate) -> i64 {
    (today - day).num_days()
}

fn connectivity_decay_weight(age_days: i64) -> f64 {
    if age_days < -1 || age_days >= RETENTION_DAYS {
        return 0.0;
    }
    if age_days <= 0 {
        return 1.0;
    }
    if DECAY_HALF_LIFE_DAYS <= 0.0 {
        return 0.0;
    }
    0.5_f64.powf(age_days as f64 / DECAY_HALF_LIFE_DAYS)
}

fn sum_weighted_days(days: &HashMap<String, DayCounts>, today: NaiveDate) -> WeightedStats {
    let mut stats = WeightedStats::default();
    let cutoff = cutoff_day(today);
    let max_day = today + Duration::days(1);
    for (day, counts) in days {
        let Ok(parsed) = NaiveDate::parse_from_str(day, "%Y-%m-%d") else {
            continue;
        };
        if parsed < cutoff || parsed > max_day {
            continue;
        }
        let age = day_age_in_days(parsed, today);
        let weight = connectivity_decay_weight(age);
        if weight <= 0.0 {
            continue;
        }
        let s = clamp_safe_count(counts.s) as f64;
        let f = clamp_safe_count(counts.f) as f64;
        let ds = clamp_safe_count(counts.ds) as f64;
        let trials = s + f;
        let scale = if trials > MAX_EFFECTIVE_DAILY_TRIALS {
            MAX_EFFECTIVE_DAILY_TRIALS / trials
        } else {
            1.0
        };
        let eff_weight = scale * weight;
        stats.success += s * eff_weight;
        stats.failure += f * eff_weight;
        stats.delay_sum += ds * eff_weight;
        if age <= 1 {
            let recent_weight = if age <= 0 { 1.0 } else { 0.5 };
            stats.recent_success += s * scale * recent_weight;
            stats.recent_failure += f * scale * recent_weight;
        }
        let js = clamp_safe_count(counts.js);
        let jd2 = clamp_safe_count(counts.jd2);
        if js > 0 && jd2 > 0 {
            stats.jitter_count += js as f64 * eff_weight;
            stats.jitter_delay_sum += clamp_safe_count(counts.jd) as f64 * eff_weight;
            stats.jitter_delay_sq_sum += jd2 as f64 * eff_weight;
        }
    }
    stats
}

fn weighted_trial_count(stats: WeightedStats) -> f64 {
    stats.success + stats.failure
}

fn load_weighted_connectivity_stats() -> HashMap<String, WeightedStats> {
    let Ok(home) = dirs::app_home_dir() else {
        return HashMap::new();
    };
    load_weighted_connectivity_stats_from_dir(&home)
}

fn load_weighted_connectivity_stats_from_dir(home: &PathBuf) -> HashMap<String, WeightedStats> {
    let raw = match with_connectivity_stats_lock(home, || {
        let path = home.join(STATS_FILE);
        match std::fs::read_to_string(path) {
            Ok(raw) => Ok(raw),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(String::new()),
            Err(err) => Err(err.to_string()),
        }
    }) {
        Ok(raw) if !raw.is_empty() => raw,
        _ => return HashMap::new(),
    };

    let today = Local::now().date_naive();

    let Ok(file) = serde_json::from_str::<StatsFileV2>(&raw) else {
        if let Ok(legacy) = serde_json::from_str::<HashMap<String, LegacyEntry>>(&raw) {
            let mut out = HashMap::new();
            for (name, entry) in legacy {
                if entry.success > 0 || entry.failure > 0 {
                    out.insert(
                        name,
                        WeightedStats {
                            success: entry.success as f64,
                            failure: entry.failure as f64,
                            ..WeightedStats::default()
                        },
                    );
                }
            }
            return out;
        }
        return HashMap::new();
    };

    if file.v != 2 {
        return HashMap::new();
    }

    let now_sec = Local::now().timestamp();
    let mut out = HashMap::new();
    for (name, entry) in file.data {
        let mut weighted = sum_weighted_days(&entry.days, today);
        let tpt = clamp_timestamp(entry.tpt, now_sec);
        let has_valid_tp =
            entry.tp > 0 && entry.tpn > 0 && tpt > 0 && (now_sec - tpt) < THROUGHPUT_RETENTION_SECS;
        if weighted.success > 0.0 || weighted.failure > 0.0 || has_valid_tp {
            let ls = clamp_timestamp(entry.ls, now_sec);
            let lf = clamp_timestamp(entry.lf, now_sec);
            weighted.last_success_at = ls;
            weighted.last_failure_at = lf;
            weighted.consecutive_failures = if ls > lf {
                0
            } else {
                entry.cf.clamp(0, MAX_CONSECUTIVE_FAILURES)
            };
            if has_valid_tp {
                weighted.throughput_kbps = entry.tp.min(THROUGHPUT_MAX_KBPS);
                weighted.throughput_samples = entry.tpn.min(THROUGHPUT_MAX_SAMPLES);
                weighted.throughput_updated_at = tpt;
            }
            out.insert(name, weighted);
        }
    }
    out
}

fn compute_prior_effective_delay_ms(stats: &HashMap<String, WeightedStats>) -> f64 {
    let mut avgs: Vec<f64> = Vec::with_capacity(stats.len());
    for entry in stats.values() {
        if entry.success <= 0.0 {
            continue;
        }
        let trials = weighted_trial_count(*entry);
        if trials <= 0.0 {
            continue;
        }
        let avg = entry.delay_sum / trials;
        if avg.is_finite() && avg >= 0.0 {
            avgs.push(avg);
        }
    }
    if avgs.is_empty() {
        return FALLBACK_DELAY_MS;
    }
    avgs.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let mid = avgs.len() / 2;
    let median = if avgs.len() % 2 == 1 {
        avgs[mid]
    } else {
        (avgs[mid - 1] + avgs[mid]) / 2.0
    };
    median.clamp(PRIOR_MIN_DELAY_MS, PRIOR_MAX_DELAY_MS)
}

fn compute_jitter_penalty_ms(stats: WeightedStats) -> f64 {
    if stats.jitter_count < 2.0 || stats.jitter_delay_sq_sum <= 0.0 {
        return 0.0;
    }
    let mean = stats.jitter_delay_sum / stats.jitter_count;
    let variance = (stats.jitter_delay_sq_sum / stats.jitter_count - mean * mean).max(0.0);
    let stddev = variance.sqrt();
    if !stddev.is_finite() {
        return 0.0;
    }
    let clamped = stddev.min(JITTER_MAX_STDDEV_MS);
    let confidence = stats.jitter_count / (stats.jitter_count + JITTER_VIRTUAL_SAMPLES);
    JITTER_PENALTY_WEIGHT * clamped * confidence
}

fn compute_recent_failure_penalty_ms(stats: WeightedStats, now_sec: i64) -> f64 {
    if stats.consecutive_failures <= 0 || stats.last_failure_at <= 0 || stats.last_success_at > stats.last_failure_at {
        return 0.0;
    }
    let age_sec = (now_sec - stats.last_failure_at).max(0);
    if age_sec >= RECENT_FAILURE_MAX_AGE_SECS {
        return 0.0;
    }
    let penalty = (stats.consecutive_failures as f64)
        * RECENT_FAILURE_PENALTY_PER_STREAK_MS
        * 0.5_f64.powf(age_sec as f64 / RECENT_FAILURE_HALF_LIFE_SECS);
    penalty.min(RECENT_FAILURE_MAX_PENALTY_MS)
}

fn compute_recent_fail_rate_penalty_ms(stats: WeightedStats) -> f64 {
    let recent_total = stats.recent_success + stats.recent_failure;
    if recent_total < RECENT_FAIL_RATE_MIN_TRIALS || stats.recent_failure <= 0.0 {
        return 0.0;
    }
    let fail_rate = stats.recent_failure / recent_total;
    let conf = recent_total / (recent_total + RECENT_FAIL_RATE_VIRTUAL_SAMPLES);
    (fail_rate * RECENT_FAIL_RATE_WEIGHT_MS * conf).min(RECENT_FAIL_RATE_MAX_PENALTY_MS)
}

fn compute_throughput_delta_ms(stats: WeightedStats, profile: ScoreProfile, now_sec: i64) -> f64 {
    if stats.throughput_kbps <= 0 || stats.throughput_samples <= 0 || stats.throughput_updated_at <= 0 {
        return 0.0;
    }
    let age_sec = (now_sec - stats.throughput_updated_at).max(0);
    if age_sec >= THROUGHPUT_RETENTION_SECS {
        return 0.0;
    }
    let freshness = 0.5_f64.powf(age_sec as f64 / THROUGHPUT_STALE_RESET_SECS as f64);
    let sample_conf = stats.throughput_samples as f64 / (stats.throughput_samples as f64 + 2.0);
    let w = freshness * sample_conf;
    let tp = stats.throughput_kbps as f64;

    match profile {
        ScoreProfile::Download => {
            if tp < 1024.0 {
                900.0 * ((1024.0 - tp) / 1024.0) * w
            } else if tp >= 4096.0 {
                let gain = ((tp / 4096.0).log2() / 3.5).min(1.0);
                -260.0 * gain * w
            } else {
                0.0
            }
        }
        ScoreProfile::Google => {
            if tp < 512.0 {
                1600.0 * ((512.0 - tp) / 512.0) * w
            } else if tp >= 768.0 {
                let bonus = ((tp / 768.0).log2() / 4.0).min(1.0);
                -280.0 * bonus * w
            } else {
                0.0
            }
        }
        ScoreProfile::Default => {
            if tp < 512.0 {
                1000.0 * ((512.0 - tp) / 512.0) * w
            } else if tp >= 1024.0 {
                let bonus = ((tp / 1024.0).log2() / 4.0).min(1.0);
                -120.0 * bonus * w
            } else {
                0.0
            }
        }
    }
}

fn smoothed_effective_avg_delay_for_profile(
    stats: WeightedStats,
    prior_delay_ms: f64,
    now_sec: i64,
    profile: ScoreProfile,
) -> f64 {
    let trials = weighted_trial_count(stats);
    let prior = if prior_delay_ms.is_finite() && prior_delay_ms > 0.0 {
        prior_delay_ms
    } else {
        FALLBACK_DELAY_MS
    };
    let base = (stats.delay_sum + PRIOR_VIRTUAL_SAMPLES * prior) / (trials + PRIOR_VIRTUAL_SAMPLES);
    let total = base
        + compute_jitter_penalty_ms(stats)
        + compute_recent_failure_penalty_ms(stats, now_sec)
        + compute_recent_fail_rate_penalty_ms(stats)
        + compute_throughput_delta_ms(stats, profile, now_sec);
    total.max(10.0)
}

fn smoothed_effective_avg_delay(stats: WeightedStats, prior_delay_ms: f64, now_sec: i64) -> f64 {
    smoothed_effective_avg_delay_for_profile(stats, prior_delay_ms, now_sec, ScoreProfile::Default)
}

fn connectivity_score_from_avg_delay(avg_delay_ms: f64) -> f64 {
    if !avg_delay_ms.is_finite() || avg_delay_ms < 0.0 {
        return 1.0 / (1.0 + FALLBACK_DELAY_MS / SCORE_REFERENCE_DELAY_MS);
    }
    1.0 / (1.0 + avg_delay_ms / SCORE_REFERENCE_DELAY_MS)
}

fn penalized_delay_score(stats: WeightedStats, prior_delay_ms: f64, now_sec: i64) -> f64 {
    let avg = smoothed_effective_avg_delay(stats, prior_delay_ms, now_sec);
    connectivity_score_from_avg_delay(avg)
}

fn penalized_delay_score_for_group(
    stats: WeightedStats,
    prior_delay_ms: f64,
    now_sec: i64,
    group_name: &str,
) -> f64 {
    let avg = smoothed_effective_avg_delay_for_profile(
        stats,
        prior_delay_ms,
        now_sec,
        score_profile_for_group(group_name),
    );
    connectivity_score_from_avg_delay(avg)
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PricingConfig {
    #[serde(default = "default_pricing_enabled")]
    enabled: bool,
    #[serde(default = "default_pricing_sensitivity")]
    sensitivity: String,
    #[serde(default)]
    subscription_tiers: HashMap<String, String>,
    #[serde(default)]
    subscription_name_tiers: HashMap<String, String>,
    #[serde(default)]
    node_sources: HashMap<String, String>,
    #[serde(default)]
    node_multipliers: HashMap<String, f64>,
}

fn default_pricing_enabled() -> bool {
    true
}

fn default_pricing_sensitivity() -> String {
    "balanced".to_string()
}

impl Default for PricingConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            sensitivity: "balanced".to_string(),
            subscription_tiers: HashMap::new(),
            subscription_name_tiers: HashMap::new(),
            node_sources: HashMap::new(),
            node_multipliers: HashMap::new(),
        }
    }
}

fn normalize_pricing_tier(raw: &str) -> Option<&'static str> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "cheap" => Some("cheap"),
        "normal" => Some("normal"),
        "expensive" => Some("expensive"),
        _ => None,
    }
}

fn tier_factor(tier: &str) -> f64 {
    match tier {
        "cheap" => 0.5,
        "expensive" => 2.5,
        _ => 1.0,
    }
}

fn sensitivity_base_beta(raw: &str) -> f64 {
    match raw.trim().to_ascii_lowercase().as_str() {
        "light" => 0.08,
        "balanced" => 0.14,
        "aggressive" => 0.24,
        _ => 0.0,
    }
}

fn profile_beta_scale(profile: ScoreProfile) -> f64 {
    match profile {
        ScoreProfile::Google => 0.6,
        ScoreProfile::Download => 1.5,
        ScoreProfile::Default => 1.0,
    }
}

fn clamp_node_multiplier(v: f64) -> Option<f64> {
    if !v.is_finite() || v <= 0.0 {
        return None;
    }
    let clamped = v.clamp(PRICING_MIN_MULT, PRICING_MAX_NODE_MULT);
    let rounded = (clamped * 100.0).round() / 100.0;
    Some(rounded.max(PRICING_MIN_MULT))
}

fn resolve_node_cost_factor(pricing: &PricingConfig, proxy_name: &str) -> f64 {
    let trimmed_name = proxy_name.trim();
    if trimmed_name.is_empty() {
        return 1.0;
    }
    let mut tier: &str = "normal";
    let mut resolved = false;
    let source_uid = pricing
        .node_sources
        .get(proxy_name)
        .or_else(|| pricing.node_sources.get(trimmed_name))
        .map(|s| s.trim())
        .filter(|s| !s.is_empty());
    if let Some(uid) = source_uid {
        if let Some(raw_tier) = pricing
            .subscription_tiers
            .get(uid)
            .or_else(|| {
                pricing
                    .subscription_tiers
                    .iter()
                    .find(|(k, _)| k.trim() == uid)
                    .map(|(_, v)| v)
            })
            && let Some(norm) = normalize_pricing_tier(raw_tier)
        {
            tier = norm;
        }
        resolved = true;
    }
    if !resolved && !pricing.subscription_name_tiers.is_empty() {
        let mut best_mark: Option<&str> = None;
        let mut best_len: usize = 0;
        let mut best_tier: &str = "normal";
        for (raw_mark, raw_tier) in &pricing.subscription_name_tiers {
            let mark = raw_mark.trim();
            if mark.is_empty() || !proxy_name.contains(mark) {
                continue;
            }
            let Some(norm) = normalize_pricing_tier(raw_tier) else {
                continue;
            };
            let len = mark.chars().count();
            if len > best_len || (len == best_len && best_mark.is_some_and(|prev| mark < prev)) {
                best_len = len;
                best_mark = Some(mark);
                best_tier = norm;
            }
        }
        if best_len > 0 {
            tier = best_tier;
        }
    }

    let mult = pricing
        .node_multipliers
        .get(proxy_name)
        .or_else(|| pricing.node_multipliers.get(trimmed_name))
        .copied()
        .and_then(clamp_node_multiplier)
        .unwrap_or(1.0);

    (tier_factor(tier) * mult).clamp(PRICING_MIN_MULT, PRICING_MAX_COST)
}

fn apply_cost_adjustment(
    quality_delay_ms: f64,
    cost_factor: f64,
    has_samples: bool,
    profile: ScoreProfile,
    pricing: &PricingConfig,
) -> f64 {
    if !pricing.enabled
        || pricing.sensitivity.trim().eq_ignore_ascii_case("off")
        || !cost_factor.is_finite()
        || cost_factor <= 0.0
        || (cost_factor - 1.0).abs() < 1e-9
    {
        return quality_delay_ms;
    }
    let beta = sensitivity_base_beta(&pricing.sensitivity) * profile_beta_scale(profile);
    if beta <= 0.0 {
        return quality_delay_ms;
    }
    let mut adj = cost_factor.powf(beta);
    if !has_samples && adj < 1.0 {
        adj = 1.0;
    }
    adj = adj.clamp(PRICING_MIN_ADJ_FACTOR, PRICING_MAX_ADJ_FACTOR);
    (quality_delay_ms * adj).max(10.0)
}

fn load_pricing_config_from_dir(home: &PathBuf) -> PricingConfig {
    let path = home.join(PRICING_FILE);
    match std::fs::read_to_string(path) {
        Ok(raw) if !raw.is_empty() => serde_json::from_str::<PricingConfig>(&raw).unwrap_or_default(),
        _ => PricingConfig::default(),
    }
}

fn load_pricing_config() -> PricingConfig {
    let Ok(home) = dirs::app_home_dir() else {
        return PricingConfig::default();
    };
    load_pricing_config_from_dir(&home)
}

fn penalized_delay_score_for_group_with_pricing(
    proxy_name: &str,
    stats: WeightedStats,
    prior_delay_ms: f64,
    now_sec: i64,
    group_name: &str,
    pricing: &PricingConfig,
) -> f64 {
    let profile = score_profile_for_group(group_name);
    let quality = smoothed_effective_avg_delay_for_profile(stats, prior_delay_ms, now_sec, profile);
    let has_samples = stats.success > 0.0 || stats.failure > 0.0;
    let cost_factor = resolve_node_cost_factor(pricing, proxy_name);
    let adjusted = apply_cost_adjustment(quality, cost_factor, has_samples, profile, pricing);
    connectivity_score_from_avg_delay(adjusted)
}

fn sort_names_by_connectivity_for_group_with_pricing(
    names: &[String],
    stats: &HashMap<String, WeightedStats>,
    prior_delay_ms: f64,
    now_sec: i64,
    group_name: &str,
    pricing: &PricingConfig,
) -> Vec<String> {
    if names.len() <= 1 {
        return names.to_vec();
    }

    let mut decorated: Vec<(usize, f64, String)> = names
        .iter()
        .enumerate()
        .map(|(index, name)| {
            let entry = stats.get(name).copied().unwrap_or_default();
            let score = penalized_delay_score_for_group_with_pricing(
                name,
                entry,
                prior_delay_ms,
                now_sec,
                group_name,
                pricing,
            );
            (index, score, name.clone())
        })
        .collect();

    decorated.sort_by(|a, b| {
        b.1.partial_cmp(&a.1)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then(a.0.cmp(&b.0))
    });

    decorated.into_iter().map(|item| item.2).collect()
}

fn sort_names_by_connectivity(
    names: &[String],
    stats: &HashMap<String, WeightedStats>,
    prior_delay_ms: f64,
    now_sec: i64,
) -> Vec<String> {
    sort_names_by_connectivity_for_group(names, stats, prior_delay_ms, now_sec, "")
}

fn sort_names_by_connectivity_for_group(
    names: &[String],
    stats: &HashMap<String, WeightedStats>,
    prior_delay_ms: f64,
    now_sec: i64,
    group_name: &str,
) -> Vec<String> {
    sort_names_by_connectivity_for_group_with_pricing(
        names,
        stats,
        prior_delay_ms,
        now_sec,
        group_name,
        &PricingConfig::default(),
    )
}

fn sort_proxy_mappings_with_pricing(
    proxies: &mut [Value],
    stats: &HashMap<String, WeightedStats>,
    prior_delay_ms: f64,
    now_sec: i64,
    pricing: &PricingConfig,
) {
    if proxies.len() <= 1 {
        return;
    }
    let names: Vec<String> = proxies
        .iter()
        .filter_map(|item| item.as_mapping()?.get("name")?.as_str().map(String::from))
        .collect();
    if names.len() != proxies.len() {
        return;
    }
    let sorted = sort_names_by_connectivity_for_group_with_pricing(&names, stats, prior_delay_ms, now_sec, "", pricing);
    let index_by_name: HashMap<String, usize> = sorted.iter().enumerate().map(|(i, name)| (name.clone(), i)).collect();
    proxies.sort_by_key(|item| {
        item.as_mapping()
            .and_then(|m| m.get("name"))
            .and_then(|v| v.as_str())
            .and_then(|name| index_by_name.get(name).copied())
            .unwrap_or(usize::MAX)
    });
}

fn sort_proxy_mappings(
    proxies: &mut [Value],
    stats: &HashMap<String, WeightedStats>,
    prior_delay_ms: f64,
    now_sec: i64,
) {
    sort_proxy_mappings_with_pricing(proxies, stats, prior_delay_ms, now_sec, &PricingConfig::default());
}

fn is_builtin_policy_name(name: &str) -> bool {
    matches!(
        name,
        "DIRECT" | "REJECT" | "REJECT-DROP" | "PASS" | "COMPATIBLE"
    )
}

fn sort_group_proxies_list_with_pricing_and_groups(
    list: &mut [Value],
    stats: &HashMap<String, WeightedStats>,
    prior_delay_ms: f64,
    now_sec: i64,
    group_name: &str,
    pricing: &PricingConfig,
    group_names: &std::collections::HashSet<String>,
) {
    let names: Vec<String> = list.iter().filter_map(|v| v.as_str().map(String::from)).collect();
    if names.len() != list.len() || names.len() <= 1 {
        return;
    }
    let mut leaf_names: Vec<String> = Vec::with_capacity(names.len());
    let mut pinned_names: Vec<String> = Vec::new();
    for name in &names {
        if is_builtin_policy_name(name) || group_names.contains(name) {
            pinned_names.push(name.clone());
        } else {
            leaf_names.push(name.clone());
        }
    }
    let mut sorted = if leaf_names.len() > 1 {
        sort_names_by_connectivity_for_group_with_pricing(
            &leaf_names,
            stats,
            prior_delay_ms,
            now_sec,
            group_name,
            pricing,
        )
    } else {
        leaf_names
    };
    sorted.extend(pinned_names);
    let index_by_name: HashMap<String, usize> = sorted.iter().enumerate().map(|(i, name)| (name.clone(), i)).collect();
    list.sort_by_key(|v| {
        v.as_str()
            .and_then(|name| index_by_name.get(name).copied())
            .unwrap_or(usize::MAX)
    });
}

fn sort_group_proxies_list_with_pricing(
    list: &mut [Value],
    stats: &HashMap<String, WeightedStats>,
    prior_delay_ms: f64,
    now_sec: i64,
    group_name: &str,
    pricing: &PricingConfig,
) {
    sort_group_proxies_list_with_pricing_and_groups(
        list,
        stats,
        prior_delay_ms,
        now_sec,
        group_name,
        pricing,
        &std::collections::HashSet::new(),
    );
}

fn sort_group_proxies_list(
    list: &mut [Value],
    stats: &HashMap<String, WeightedStats>,
    prior_delay_ms: f64,
    now_sec: i64,
    group_name: &str,
) {
    sort_group_proxies_list_with_pricing(list, stats, prior_delay_ms, now_sec, group_name, &PricingConfig::default());
}

fn group_type_is_auto_select(group_map: &Mapping) -> bool {
    group_map
        .get("type")
        .and_then(Value::as_str)
        .map(|raw| {
            let lower = raw.to_ascii_lowercase();
            lower == "url-test" || lower == "fallback"
        })
        .unwrap_or(false)
}

fn apply_connectivity_proxy_order_inner(config: Mapping) -> Mapping {
    let stats = load_weighted_connectivity_stats();
    let pricing = load_pricing_config();
    let prior_delay_ms = compute_prior_effective_delay_ms(&stats);
    let now_sec = Local::now().timestamp();
    apply_connectivity_proxy_order_with_stats_and_pricing(config, &stats, &pricing, prior_delay_ms, now_sec)
}

fn apply_connectivity_proxy_order_with_stats(
    config: Mapping,
    stats: &HashMap<String, WeightedStats>,
    prior_delay_ms: f64,
    now_sec: i64,
) -> Mapping {
    apply_connectivity_proxy_order_with_stats_and_pricing(
        config,
        stats,
        &PricingConfig::default(),
        prior_delay_ms,
        now_sec,
    )
}

fn apply_connectivity_proxy_order_with_stats_and_pricing(
    mut config: Mapping,
    stats: &HashMap<String, WeightedStats>,
    pricing: &PricingConfig,
    prior_delay_ms: f64,
    now_sec: i64,
) -> Mapping {
    if let Some(Value::Sequence(proxies)) = config.get_mut("proxies") {
        sort_proxy_mappings_with_pricing(proxies, stats, prior_delay_ms, now_sec, pricing);
    }

    if let Some(Value::Sequence(groups)) = config.get_mut("proxy-groups") {
        let group_names: std::collections::HashSet<String> = groups
            .iter()
            .filter_map(|g| g.as_mapping())
            .filter_map(|m| m.get("name").and_then(Value::as_str))
            .filter(|n| !n.is_empty())
            .map(String::from)
            .collect();
        for group in groups {
            let Some(group_map) = group.as_mapping_mut() else {
                continue;
            };
            // 手动选择组（select / selector 等）保持配置顺序：它们的默认节点是列表
            // 第一项，重排会把实际生效节点从 DIRECT 悄悄换成别的成员。
            if !group_type_is_auto_select(group_map) {
                continue;
            }
            let group_name = group_map
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            if let Some(Value::Sequence(list)) = group_map.get_mut("proxies") {
                sort_group_proxies_list_with_pricing_and_groups(
                    list,
                    stats,
                    prior_delay_ms,
                    now_sec,
                    &group_name,
                    pricing,
                    &group_names,
                );
            }
        }
    }

    config
}

/// 启动/生成运行配置时按积分重排 url-test/fallback 组成员（select 保持配置顺序）。
pub fn apply_connectivity_proxy_order(config: Mapping) -> Mapping {
    apply_connectivity_proxy_order_inner(config)
}

/// Reorder url-test / fallback groups after the user explicitly completes a delay test.
/// This affects only the generated runtime YAML snapshot, never the source
/// profile and never a live core reload.
/// Selector 组保持配置顺序，否则 Direct 之类的组会因重排把默认节点变成 Auto。
pub fn apply_manual_connectivity_proxy_order(config: Mapping) -> Mapping {
    apply_connectivity_proxy_order_inner(config)
}

fn is_auto_select_live_group_type(raw: &str) -> bool {
    let lower = raw.to_ascii_lowercase();
    lower == "urltest" || lower == "url-test" || lower == "fallback"
}

fn is_policy_group_adapter_type(raw: &str) -> bool {
    let lower = raw.to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "selector" | "select" | "urltest" | "url-test" | "fallback" | "loadbalance" | "load-balance" | "relay"
    )
}

fn is_builtin_non_leaf_proxy(name: &str) -> bool {
    matches!(
        name,
        "" | "DIRECT" | "REJECT" | "REJECT-DROP" | "PASS" | "COMPATIBLE"
    )
}

fn compute_live_auto_group_orders_with_stats_and_pricing(
    proxies_payload: &serde_json::Value,
    stats: &HashMap<String, WeightedStats>,
    pricing: &PricingConfig,
    prior_delay_ms: f64,
    now_sec: i64,
) -> Vec<(String, Vec<String>)> {
    let Some(proxies_obj) = proxies_payload.get("proxies").and_then(serde_json::Value::as_object) else {
        return Vec::new();
    };

    let group_names: std::collections::HashSet<String> = proxies_obj
        .iter()
        .filter(|(name, info)| {
            !name.is_empty()
                && info
                    .get("type")
                    .and_then(serde_json::Value::as_str)
                    .is_some_and(is_policy_group_adapter_type)
        })
        .map(|(name, _)| name.clone())
        .collect();

    let mut updates = Vec::new();
    for (group_name, info) in proxies_obj {
        let Some(group_type) = info.get("type").and_then(serde_json::Value::as_str) else {
            continue;
        };
        if !is_auto_select_live_group_type(group_type) {
            continue;
        }
        let Some(all_arr) = info.get("all").and_then(serde_json::Value::as_array) else {
            continue;
        };
        let members: Vec<String> = all_arr
            .iter()
            .filter_map(serde_json::Value::as_str)
            .filter(|name| !is_builtin_non_leaf_proxy(name))
            .map(String::from)
            .collect();
        if members.len() < 2 {
            continue;
        }
        let mut list: Vec<Value> = members.iter().cloned().map(Value::String).collect();
        sort_group_proxies_list_with_pricing_and_groups(
            &mut list,
            stats,
            prior_delay_ms,
            now_sec,
            group_name,
            pricing,
            &group_names,
        );
        let sorted: Vec<String> = list
            .into_iter()
            .filter_map(|v| v.as_str().map(String::from))
            .collect();
        if sorted.len() == members.len() && sorted != members {
            updates.push((group_name.clone(), sorted));
        }
    }

    updates.sort_by(|a, b| a.0.cmp(&b.0));
    updates
}

pub fn compute_live_auto_group_orders(proxies_payload: &serde_json::Value) -> Vec<(String, Vec<String>)> {
    let stats = load_weighted_connectivity_stats();
    let pricing = load_pricing_config();
    let prior_delay_ms = compute_prior_effective_delay_ms(&stats);
    let now_sec = Local::now().timestamp();
    compute_live_auto_group_orders_with_stats_and_pricing(
        proxies_payload,
        &stats,
        &pricing,
        prior_delay_ms,
        now_sec,
    )
}

fn file_mtime_nanos(path: Option<PathBuf>) -> Option<u128> {
    let path = path?;
    let meta = std::fs::metadata(path).ok()?;
    let modified = meta.modified().ok()?;
    modified
        .duration_since(std::time::UNIX_EPOCH)
        .ok()
        .map(|d| d.as_nanos())
}

/// Stat-only fingerprint of stats & pricing files for headless change detection.
pub fn connectivity_order_source_mtime_fingerprint() -> (Option<u128>, Option<u128>) {
    let stats_path = dirs::app_home_dir().ok().map(|d| d.join(STATS_FILE));
    let pricing_path = dirs::app_home_dir().ok().map(|d| d.join(PRICING_FILE));
    (file_mtime_nanos(stats_path), file_mtime_nanos(pricing_path))
}

/// Recompute connectivity scores from disk and push updated member orders to live
/// Mihomo url-test / fallback groups without requiring an open WebView window.
pub async fn sync_live_connectivity_order_to_core() -> anyhow::Result<usize> {
    let payload = crate::utils::mihomo_ipc::get_proxies_raw().await?;
    let updates = tokio::task::spawn_blocking(move || compute_live_auto_group_orders(&payload))
        .await
        .map_err(|e| anyhow::anyhow!("live connectivity reorder task panicked: {e}"))?;
    let mut updated = 0usize;
    for (group, ordered) in updates {
        match crate::utils::mihomo_ipc::put_group_proxy_order(&group, &ordered).await {
            Ok(()) => updated += 1,
            Err(err) => {
                log::warn!(
                    "[connectivity-order] headless reorder for group {group:?} failed: {err:#}"
                );
            }
        }
    }
    Ok(updated)
}

fn merge_legacy_stats_file_if_empty(current_raw: &str, raw_json: &str) -> Result<Option<String>, String> {
    let current: serde_json::Value = serde_json::from_str(current_raw).unwrap_or(serde_json::Value::Null);
    let has_sync = current.get("_sync").is_some_and(|v| !v.is_null());
    let has_disk_data = current
        .get("data")
        .and_then(|v| v.as_object())
        .is_some_and(|m| !m.is_empty());
    if has_sync || has_disk_data {
        return Ok(None);
    }
    let replacement: serde_json::Value = serde_json::from_str(raw_json).map_err(|e| e.to_string())?;
    Ok(Some(serde_json::to_string(&replacement).map_err(|e| e.to_string())?))
}

/// 仅当磁盘尚无统计与同步元数据时迁移旧 localStorage（不覆盖已有盘上计数或重置水位）。
pub fn write_connectivity_stats_file(raw_json: &str) -> Result<(), String> {
    transact_connectivity_stats_file(|current| {
        if let Some(migrated) = merge_legacy_stats_file_if_empty(current, raw_json)? {
            Ok((migrated, ()))
        } else {
            Ok((current.to_string(), ()))
        }
    })
}

/// Run a read-modify-write transaction while holding the same cross-process
/// lock used by the Mihomo connectivity recorder.
pub fn transact_connectivity_stats_file<T>(
    transaction: impl FnOnce(&str) -> Result<(String, T), String>,
) -> Result<T, String> {
    use std::io::Write as _;

    let home = dirs::app_home_dir().map_err(|e| e.to_string())?;
    with_connectivity_stats_lock(&home, || {
        let path = home.join(STATS_FILE);
        let current = match std::fs::read_to_string(&path) {
            Ok(raw) => raw,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => r#"{"v":2,"data":{}}"#.to_string(),
            Err(err) => return Err(err.to_string()),
        };
        let (replacement, result) = transaction(&current)?;
        let tmp = home.join(format!("{STATS_FILE}.tmp"));
        let mut file = std::fs::OpenOptions::new()
            .create(true)
            .truncate(true)
            .write(true)
            .open(&tmp)
            .map_err(|e| e.to_string())?;
        file.write_all(replacement.as_bytes()).map_err(|e| e.to_string())?;
        file.sync_all().map_err(|e| e.to_string())?;
        drop(file);
        std::fs::rename(&tmp, &path).map_err(|e| e.to_string())?;
        Ok(result)
    })
}

/// 读取数据目录中的联通统计 JSON（核心 URLTest 也会写入同一文件）。
pub fn read_connectivity_stats_file() -> Result<String, String> {
    let home = dirs::app_home_dir().map_err(|e| e.to_string())?;
    with_connectivity_stats_lock(&home, || {
        let path = home.join(STATS_FILE);
        match std::fs::read_to_string(&path) {
            Ok(raw) => Ok(raw),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(r#"{"v":2,"data":{}}"#.to_string()),
            Err(err) => Err(err.to_string()),
        }
    })
}

fn with_connectivity_stats_lock<T>(home: &PathBuf, f: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
    use fs2::FileExt;
    use std::fs::OpenOptions;
    use std::time::{Duration, Instant};

    let lock_path = home.join(format!("{STATS_FILE}.lock"));
    let deadline = Instant::now() + Duration::from_secs(3);
    loop {
        let file = OpenOptions::new()
            .create(true)
            .read(true)
            .write(true)
            .open(&lock_path)
            .map_err(|e| e.to_string())?;
        match file.try_lock_exclusive() {
            Ok(()) => {
                let result = f();
                let _ = file.unlock();
                return result;
            }
            Err(_) if Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(15));
            }
            Err(_) => {
                return Err("Timed out waiting for connectivity statistics lock".to_string());
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decay_weight_halves_every_half_life() {
        assert!((connectivity_decay_weight(0) - 1.0).abs() < f64::EPSILON);
        assert!((connectivity_decay_weight(3) - 0.25).abs() < f64::EPSILON);
        assert_eq!(connectivity_decay_weight(30), 0.0);
    }

    #[test]
    fn failure_penalty_raises_avg_delay() {
        let prior = 400.0;
        let now_sec = 1_800_000_000;
        let mostly_fast = penalized_delay_score(
            WeightedStats {
                success: 10.0,
                failure: 0.0,
                delay_sum: 10.0 * 200.0,
                ..WeightedStats::default()
            },
            prior,
            now_sec,
        );
        let with_failure = penalized_delay_score(
            WeightedStats {
                success: 10.0,
                failure: 1.0,
                delay_sum: 10.0 * 200.0 + 5000.0,
                ..WeightedStats::default()
            },
            prior,
            now_sec,
        );
        assert!(mostly_fast > with_failure);
    }

    #[test]
    fn sort_names_by_penalized_delay_desc() {
        let names = vec!["node-low".into(), "node-high".into(), "node-untested".into()];
        let mut stats = HashMap::new();
        stats.insert(
            "node-low".into(),
            WeightedStats {
                success: 2.0,
                failure: 8.0,
                delay_sum: 2.0 * 200.0 + 8.0 * 5000.0,
                ..WeightedStats::default()
            },
        );
        stats.insert(
            "node-high".into(),
            WeightedStats {
                success: 45.0,
                failure: 2.0,
                delay_sum: 45.0 * 200.0 + 2.0 * 5000.0,
                ..WeightedStats::default()
            },
        );
        let prior = compute_prior_effective_delay_ms(&stats);
        let sorted = sort_names_by_connectivity(&names, &stats, prior, 1_800_000_000);
        assert_eq!(sorted[0], "node-high");
        assert_eq!(sorted[1], "node-untested");
        assert_eq!(sorted[2], "node-low");
    }

    #[test]
    fn smoothed_avg_uses_prior_for_small_sample() {
        let avg = smoothed_effective_avg_delay(
            WeightedStats {
                success: 1.0,
                failure: 0.0,
                delay_sum: 100.0,
                ..WeightedStats::default()
            },
            400.0,
            1_800_000_000,
        );
        assert!(avg > 100.0);
        assert!(avg < 400.0);
    }

    #[test]
    fn older_day_counts_less_than_today() {
        let today = NaiveDate::from_ymd_opt(2026, 7, 5).unwrap();
        let mut days = HashMap::new();
        days.insert("2026-07-05".into(), DayCounts { s: 10, f: 0, ds: 3000, ..DayCounts::default() });
        days.insert("2026-07-02".into(), DayCounts { s: 10, f: 0, ds: 3000, ..DayCounts::default() });
        let weighted = sum_weighted_days(&days, today);
        assert!(weighted.success > 10.0);
        assert!(weighted.success < 20.0);
    }

    #[test]
    fn manual_order_keeps_selector_member_order() {
        let yaml = r#"
proxies:
  - name: "fast"
    type: ss
  - name: "slow"
    type: ss
proxy-groups:
  - name: "Direct"
    type: select
    proxies: ["DIRECT", "Auto", "slow", "fast"]
  - name: "Auto"
    type: fallback
    proxies: ["slow", "fast"]
"#;
        let config: Mapping = serde_yaml_ng::from_str(yaml).expect("yaml");
        let mut stats = HashMap::new();
        // Auto 有可用评分，DIRECT 没有；按评分重排会把 Auto 顶到 Direct 组第一。
        stats.insert(
            "Auto".into(),
            WeightedStats {
                success: 20.0,
                failure: 0.0,
                delay_sum: 20.0 * 90.0,
                ..WeightedStats::default()
            },
        );
        stats.insert(
            "fast".into(),
            WeightedStats {
                success: 20.0,
                failure: 0.0,
                delay_sum: 20.0 * 90.0,
                ..WeightedStats::default()
            },
        );
        stats.insert(
            "slow".into(),
            WeightedStats {
                success: 20.0,
                failure: 0.0,
                delay_sum: 20.0 * 900.0,
                ..WeightedStats::default()
            },
        );
        let prior = compute_prior_effective_delay_ms(&stats);

        let sorted = apply_connectivity_proxy_order_with_stats(config, &stats, prior, 1_800_000_000);
        let groups = sorted
            .get("proxy-groups")
            .and_then(Value::as_sequence)
            .expect("proxy-groups");

        let direct = groups
            .iter()
            .find(|g| g.get("name").and_then(Value::as_str) == Some("Direct"))
            .and_then(Value::as_mapping)
            .expect("Direct");
        let direct_list: Vec<&str> = direct
            .get("proxies")
            .and_then(Value::as_sequence)
            .expect("Direct proxies")
            .iter()
            .filter_map(Value::as_str)
            .collect();
        assert_eq!(
            direct_list,
            vec!["DIRECT", "Auto", "slow", "fast"],
            "selector order must follow the config, not the score"
        );

        let auto = groups
            .iter()
            .find(|g| g.get("name").and_then(Value::as_str) == Some("Auto"))
            .and_then(Value::as_mapping)
            .expect("Auto");
        let auto_list: Vec<&str> = auto
            .get("proxies")
            .and_then(Value::as_sequence)
            .expect("Auto proxies")
            .iter()
            .filter_map(Value::as_str)
            .collect();
        assert_eq!(
            auto_list,
            vec!["fast", "slow"],
            "url-test / fallback members should still be score ordered"
        );
    }

    #[test]
    fn legacy_migration_does_not_overwrite_existing_disk_data_or_sync() {
        let existing_data = r#"{"v":2,"data":{"node":{"days":{"2026-11-30":{"s":10,"f":0,"ds":1000}}}}}"#;
        let stale_ui = r#"{"v":2,"data":{"node":{"days":{"2026-11-29":{"s":1,"f":0,"ds":100}}}}}"#;
        assert_eq!(merge_legacy_stats_file_if_empty(existing_data, stale_ui).unwrap(), None);

        let cleared_with_sync = r#"{"v":2,"data":{},"_sync":{"lastOthers":{},"clearAll":{"counter":1,"deviceId":"desktop"}}}"#;
        assert_eq!(merge_legacy_stats_file_if_empty(cleared_with_sync, stale_ui).unwrap(), None);

        let empty_disk = r#"{"v":2,"data":{}}"#;
        assert!(merge_legacy_stats_file_if_empty(empty_disk, stale_ui).unwrap().is_some());
    }

    #[test]
    fn jitter_penalty_prefers_steady_node() {
        let prior = 400.0;
        let now_sec = 1_800_000_000;
        let steady = penalized_delay_score(
            WeightedStats {
                success: 10.0,
                delay_sum: 2200.0,
                jitter_count: 10.0,
                jitter_delay_sum: 2200.0,
                jitter_delay_sq_sum: 10.0 * 220.0 * 220.0,
                ..WeightedStats::default()
            },
            prior,
            now_sec,
        );
        let jittery = penalized_delay_score(
            WeightedStats {
                success: 10.0,
                delay_sum: 2200.0,
                jitter_count: 10.0,
                jitter_delay_sum: 2200.0,
                jitter_delay_sq_sum: 5.0 * 80.0 * 80.0 + 5.0 * 360.0 * 360.0,
                ..WeightedStats::default()
            },
            prior,
            now_sec,
        );
        assert!(steady > jittery);
    }

    #[test]
    fn recent_consecutive_failure_demotes_and_recovers() {
        let prior = 300.0;
        let now_sec = 1_800_000_000;
        let failed = WeightedStats {
            success: 50.0,
            failure: 2.0,
            delay_sum: 50.0 * 150.0 + 2.0 * 5000.0,
            last_success_at: now_sec - 600,
            last_failure_at: now_sec,
            consecutive_failures: 2,
            ..WeightedStats::default()
        };
        let mut recovered = failed;
        recovered.last_success_at = now_sec + 10;

        let avg_now = smoothed_effective_avg_delay(failed, prior, now_sec);
        let avg_later = smoothed_effective_avg_delay(failed, prior, now_sec + 4 * 3600);
        let avg_recovered = smoothed_effective_avg_delay(recovered, prior, now_sec + 20);
        assert!(avg_later < avg_now);
        assert!(avg_recovered < avg_now);
    }

    #[test]
    fn median_prior_ignores_dead_nodes_and_clamps() {
        let mut stats = HashMap::new();
        stats.insert(
            "dead".into(),
            WeightedStats {
                failure: 50.0,
                delay_sum: 50.0 * 5000.0,
                ..WeightedStats::default()
            },
        );
        stats.insert(
            "fast".into(),
            WeightedStats {
                success: 10.0,
                delay_sum: 800.0,
                ..WeightedStats::default()
            },
        );
        stats.insert(
            "mid".into(),
            WeightedStats {
                success: 10.0,
                delay_sum: 2200.0,
                ..WeightedStats::default()
            },
        );
        assert!((compute_prior_effective_delay_ms(&stats) - 150.0).abs() < f64::EPSILON);
    }

    #[test]
    fn differentiated_throughput_scoring_by_group_profile() {
        let now_sec = 1_800_000_000;
        let mut stats = HashMap::new();
        stats.insert(
            "low-rtt-mid-pipe".into(),
            WeightedStats {
                success: 20.0,
                delay_sum: 20.0 * 60.0,
                throughput_kbps: 10_000,
                throughput_samples: 5,
                throughput_updated_at: now_sec,
                ..WeightedStats::default()
            },
        );
        stats.insert(
            "high-rtt-big-pipe".into(),
            WeightedStats {
                success: 20.0,
                delay_sum: 20.0 * 170.0,
                throughput_kbps: 35_000,
                throughput_samples: 5,
                throughput_updated_at: now_sec,
                ..WeightedStats::default()
            },
        );
        stats.insert(
            "low-rtt-throttled".into(),
            WeightedStats {
                success: 20.0,
                delay_sum: 20.0 * 60.0,
                throughput_kbps: 300,
                throughput_samples: 5,
                throughput_updated_at: now_sec,
                ..WeightedStats::default()
            },
        );
        let prior = 200.0;
        let names = vec![
            "low-rtt-throttled".into(),
            "high-rtt-big-pipe".into(),
            "low-rtt-mid-pipe".into(),
        ];

        let auto_sorted = sort_names_by_connectivity_for_group(&names, &stats, prior, now_sec, "Auto");
        assert_eq!(auto_sorted[0], "low-rtt-mid-pipe");
        assert_eq!(auto_sorted[2], "low-rtt-throttled");

        let dl_sorted = sort_names_by_connectivity_for_group(&names, &stats, prior, now_sec, "Download-Auto");
        assert_eq!(dl_sorted[0], "high-rtt-big-pipe");
        assert_eq!(dl_sorted[2], "low-rtt-throttled");
    }

    #[test]
    fn daily_cap_and_recent_fail_rate_prevent_stale_lossy_node_lockin() {
        let today = Local::now().date_naive();
        let today_key = today.format("%Y-%m-%d").to_string();
        let yesterday_key = (today - Duration::days(1)).format("%Y-%m-%d").to_string();
        let now_sec = Local::now().timestamp();

        let mut lossy_days = HashMap::new();
        lossy_days.insert(
            yesterday_key.clone(),
            DayCounts { s: 2500, f: 50, ds: 2500 * 700 + 50 * 5000, ..DayCounts::default() },
        );
        lossy_days.insert(
            today_key.clone(),
            DayCounts { s: 200, f: 40, ds: 200 * 900 + 40 * 5000, ..DayCounts::default() },
        );

        let mut clean_days = HashMap::new();
        clean_days.insert(
            yesterday_key,
            DayCounts { s: 20, f: 0, ds: 20 * 400, ..DayCounts::default() },
        );
        clean_days.insert(
            today_key,
            DayCounts { s: 14, f: 0, ds: 14 * 400, ..DayCounts::default() },
        );

        let mut stats = HashMap::new();
        let mut lossy = sum_weighted_days(&lossy_days, today);
        lossy.last_success_at = now_sec;
        lossy.last_failure_at = now_sec - 10;
        lossy.consecutive_failures = 0;
        lossy.throughput_kbps = 600;
        lossy.throughput_samples = 20;
        lossy.throughput_updated_at = now_sec;

        let mut clean = sum_weighted_days(&clean_days, today);
        clean.last_success_at = now_sec;

        stats.insert("lossy-heavy".into(), lossy);
        stats.insert("clean-today".into(), clean);

        let prior = compute_prior_effective_delay_ms(&stats);
        let sorted = sort_names_by_connectivity_for_group(
            &["lossy-heavy".into(), "clean-today".into()],
            &stats,
            prior,
            now_sec,
            "Google",
        );
        assert_eq!(sorted[0], "clean-today");
        assert_eq!(compute_throughput_delta_ms(lossy, ScoreProfile::Google, now_sec), 0.0);
    }

    #[test]
    fn google_profile_demotes_throttled_node_with_old_history() {
        let today = Local::now().date_naive();
        let today_key = today.format("%Y-%m-%d").to_string();
        let five_days_ago_key = (today - Duration::days(5)).format("%Y-%m-%d").to_string();
        let now_sec = Local::now().timestamp();

        let mut throttled_days = HashMap::new();
        throttled_days.insert(
            five_days_ago_key.clone(),
            DayCounts { s: 50, f: 0, ds: 50 * 240, ..DayCounts::default() },
        );
        throttled_days.insert(
            today_key.clone(),
            DayCounts { s: 45, f: 5, ds: 45 * 640 + 5 * 5000, ..DayCounts::default() },
        );

        let mut clean_days = HashMap::new();
        clean_days.insert(
            five_days_ago_key.clone(),
            DayCounts { s: 50, f: 0, ds: 50 * 900, ..DayCounts::default() },
        );
        clean_days.insert(
            today_key.clone(),
            DayCounts { s: 50, f: 0, ds: 50 * 500, ..DayCounts::default() },
        );

        let mut fast_days = HashMap::new();
        fast_days.insert(
            five_days_ago_key,
            DayCounts { s: 50, f: 0, ds: 50 * 750, ..DayCounts::default() },
        );
        fast_days.insert(
            today_key,
            DayCounts { s: 46, f: 4, ds: 46 * 680 + 4 * 5000, ..DayCounts::default() },
        );

        let mut throttled = sum_weighted_days(&throttled_days, today);
        throttled.last_success_at = now_sec;
        throttled.throughput_kbps = 245;
        throttled.throughput_samples = 200;
        throttled.throughput_updated_at = now_sec;

        let mut clean = sum_weighted_days(&clean_days, today);
        clean.last_success_at = now_sec;

        let mut fast = sum_weighted_days(&fast_days, today);
        fast.last_success_at = now_sec;
        fast.throughput_kbps = 1000;
        fast.throughput_samples = 50;
        fast.throughput_updated_at = now_sec;

        let mut stats = HashMap::new();
        stats.insert("throttled-old-star".into(), throttled);
        stats.insert("clean-recent".into(), clean);
        stats.insert("fast-1000kbps".into(), fast);

        let prior = compute_prior_effective_delay_ms(&stats);
        let sorted = sort_names_by_connectivity_for_group(
            &["throttled-old-star".into(), "clean-recent".into(), "fast-1000kbps".into()],
            &stats,
            prior,
            now_sec,
            "Google",
        );
        assert_eq!(sorted[2], "throttled-old-star");
        assert_eq!(
            compute_throughput_delta_ms(
                WeightedStats {
                    success: 20.0,
                    delay_sum: 20.0 * 400.0,
                    throughput_kbps: 600,
                    throughput_samples: 10,
                    throughput_updated_at: now_sec,
                    ..WeightedStats::default()
                },
                ScoreProfile::Google,
                now_sec,
            ),
            0.0
        );
    }

    #[test]
    fn auto_and_google_outrank_throttled_node_over_fast_node_with_single_stale_failure() {
        let now_sec = Local::now().timestamp();
        let today_key = Local::now().date_naive().format("%Y-%m-%d").to_string();

        let mut slow_days = HashMap::new();
        slow_days.insert(today_key.clone(), DayCounts { s: 40, f: 0, ds: 40 * 450, ..DayCounts::default() });
        let mut slow = sum_weighted_days(&slow_days, Local::now().date_naive());
        slow.last_success_at = now_sec;
        slow.throughput_kbps = 160;
        slow.throughput_samples = 20;
        slow.throughput_updated_at = now_sec;

        let mut fast_days = HashMap::new();
        fast_days.insert(today_key, DayCounts { s: 40, f: 0, ds: 40 * 480, ..DayCounts::default() });
        let mut fast = sum_weighted_days(&fast_days, Local::now().date_naive());
        fast.last_success_at = now_sec - 120;
        fast.last_failure_at = now_sec - 60;
        fast.consecutive_failures = 1;
        fast.throughput_kbps = 1500;
        fast.throughput_samples = 10;
        fast.throughput_updated_at = now_sec;

        let mut stats = HashMap::new();
        stats.insert("slow-160".into(), slow);
        stats.insert("fast-1500".into(), fast);
        let prior = compute_prior_effective_delay_ms(&stats);

        for group in ["Auto", "Google"] {
            let sorted = sort_names_by_connectivity_for_group(
                &["slow-160".into(), "fast-1500".into()],
                &stats,
                prior,
                now_sec,
                group,
            );
            assert_eq!(sorted[0], "fast-1500", "expected fast-1500 to beat slow-160 in {group}");
        }
    }

    #[test]
    fn pricing_cross_language_parity_and_sorting() {
        let mut sub_tiers = HashMap::new();
        sub_tiers.insert("sub_cheap".into(), "cheap".into());
        sub_tiers.insert("sub_exp".into(), "expensive".into());
        let mut name_tiers = HashMap::new();
        name_tiers.insert("VIP".into(), "normal".into());
        name_tiers.insert("VIP Pro".into(), "expensive".into());
        let mut node_sources = HashMap::new();
        node_sources.insert("cheap-node".into(), "sub_cheap".into());
        node_sources.insert("exp-node".into(), "sub_exp".into());
        let mut node_mults = HashMap::new();
        node_mults.insert("exp-node".into(), 3.0);

        let pricing = PricingConfig {
            enabled: true,
            sensitivity: "balanced".into(),
            subscription_tiers: sub_tiers,
            subscription_name_tiers: name_tiers,
            node_sources,
            node_multipliers: node_mults,
        };

        assert!((resolve_node_cost_factor(&pricing, "cheap-node") - 0.5).abs() < 1e-9);
        assert!((resolve_node_cost_factor(&pricing, "exp-node") - 7.5).abs() < 1e-9);
        assert!((resolve_node_cost_factor(&pricing, "🇺🇸 VIP Pro 01") - 2.5).abs() < 1e-9);

        let v1 = apply_cost_adjustment(100.0, 0.5, true, ScoreProfile::Default, &pricing);
        assert!((v1 - 100.0 * 0.5_f64.powf(0.14)).abs() < 1e-6);

        let v2 = apply_cost_adjustment(100.0, 7.5, true, ScoreProfile::Google, &pricing);
        assert!((v2 - 100.0 * 7.5_f64.powf(0.084)).abs() < 1e-6);

        let agg = PricingConfig { sensitivity: "aggressive".into(), ..pricing.clone() };
        let v3 = apply_cost_adjustment(100.0, 7.5, true, ScoreProfile::Download, &agg);
        assert!((v3 - 150.0).abs() < 1e-6);
        let v3b = apply_cost_adjustment(100.0, 0.05, true, ScoreProfile::Download, &agg);
        assert!((v3b - 80.0).abs() < 1e-6);

        // Cold-start guard
        let v4 = apply_cost_adjustment(400.0, 0.5, false, ScoreProfile::Default, &pricing);
        assert!((v4 - 400.0).abs() < 1e-6);

        // Close quality: cheap wins; large gap: expensive wins
        let now_sec = Local::now().timestamp();
        let mut close_stats = HashMap::new();
        close_stats.insert(
            "cheap-node".into(),
            WeightedStats { success: 20.0, delay_sum: 20.0 * 120.0, ..WeightedStats::default() },
        );
        close_stats.insert(
            "exp-node".into(),
            WeightedStats { success: 20.0, delay_sum: 20.0 * 105.0, ..WeightedStats::default() },
        );
        let sorted_close = sort_names_by_connectivity_for_group_with_pricing(
            &["exp-node".into(), "cheap-node".into()],
            &close_stats,
            400.0,
            now_sec,
            "Auto",
            &pricing,
        );
        assert_eq!(sorted_close[0], "cheap-node");
    }

    #[test]
    fn download_auto_pins_nested_auto_group_at_tail_and_prevents_normal_cross_match() {
        let mut sub_tiers = HashMap::new();
        sub_tiers.insert("sub_cat_exp".into(), "expensive".into());
        let mut name_tiers = HashMap::new();
        name_tiers.insert("猫".into(), "expensive".into());
        name_tiers.insert("黑猫".into(), "normal".into());
        let mut node_sources = HashMap::new();
        node_sources.insert("🇯🇵 黑猫 01".into(), "sub_blackcat_normal".into());
        node_sources.insert("🇯🇵 猫 01".into(), "sub_cat_exp".into());
        let pricing = PricingConfig {
            enabled: true,
            sensitivity: "balanced".into(),
            subscription_tiers: sub_tiers,
            subscription_name_tiers: name_tiers,
            node_sources,
            node_multipliers: HashMap::new(),
        };
        assert!((resolve_node_cost_factor(&pricing, "🇯🇵 黑猫 01") - 1.0).abs() < 1e-9);
        assert!((resolve_node_cost_factor(&pricing, "🇯🇵 猫 01") - 2.5).abs() < 1e-9);

        let yaml = r#"
proxies:
  - name: "dl-throttled"
    type: ss
  - name: "dl-fast"
    type: ss
proxy-groups:
  - name: "Auto"
    type: fallback
    proxies: ["dl-throttled", "dl-fast"]
  - name: "Download-Auto"
    type: fallback
    proxies: ["dl-throttled", "dl-fast", "Auto"]
"#;
        let config: Mapping = serde_yaml_ng::from_str(yaml).expect("yaml");
        let now_sec = Local::now().timestamp();
        let mut stats = HashMap::new();
        stats.insert(
            "dl-throttled".into(),
            WeightedStats {
                success: 4.0,
                failure: 4.0,
                delay_sum: 22_000.0,
                last_failure_at: now_sec - 20,
                consecutive_failures: 2,
                throughput_kbps: 150,
                throughput_samples: 8,
                throughput_updated_at: now_sec,
                ..WeightedStats::default()
            },
        );
        stats.insert(
            "dl-fast".into(),
            WeightedStats {
                success: 10.0,
                delay_sum: 900.0,
                last_success_at: now_sec,
                throughput_kbps: 45_000,
                throughput_samples: 8,
                throughput_updated_at: now_sec,
                ..WeightedStats::default()
            },
        );
        let prior = compute_prior_effective_delay_ms(&stats);
        let sorted = apply_connectivity_proxy_order_with_stats_and_pricing(
            config,
            &stats,
            &pricing,
            prior,
            now_sec,
        );
        let groups = sorted
            .get("proxy-groups")
            .and_then(Value::as_sequence)
            .expect("proxy-groups");
        let dl_auto = groups
            .iter()
            .find(|g| g.get("name").and_then(Value::as_str) == Some("Download-Auto"))
            .and_then(Value::as_mapping)
            .expect("Download-Auto");
        let dl_list: Vec<&str> = dl_auto
            .get("proxies")
            .and_then(Value::as_sequence)
            .expect("Download-Auto proxies")
            .iter()
            .filter_map(Value::as_str)
            .collect();
        assert_eq!(dl_list, vec!["dl-fast", "dl-throttled", "Auto"]);
    }

    #[test]
    fn compute_live_auto_group_orders_reorders_auto_groups_and_skips_selectors() {
        let now_sec = 1_750_000_000;
        let payload = serde_json::json!({
            "proxies": {
                "Auto": {
                    "type": "Fallback",
                    "all": ["slow-node", "DIRECT", "fast-node", "REJECT"]
                },
                "Google": {
                    "type": "URLTest",
                    "all": ["Auto", "slow-node", "fast-node"]
                },
                "Direct": {
                    "type": "Selector",
                    "all": ["DIRECT", "slow-node", "fast-node"]
                },
                "AlreadySorted": {
                    "type": "Fallback",
                    "all": ["fast-node", "slow-node"]
                }
            }
        });
        let mut stats = HashMap::new();
        stats.insert(
            "fast-node".to_string(),
            WeightedStats {
                success: 20.0,
                delay_sum: 2000.0,
                last_success_at: now_sec,
                ..WeightedStats::default()
            },
        );
        stats.insert(
            "slow-node".to_string(),
            WeightedStats {
                success: 20.0,
                delay_sum: 24_000.0,
                last_success_at: now_sec,
                ..WeightedStats::default()
            },
        );
        let prior = compute_prior_effective_delay_ms(&stats);
        let updates = compute_live_auto_group_orders_with_stats_and_pricing(
            &payload,
            &stats,
            &PricingConfig::default(),
            prior,
            now_sec,
        );
        assert_eq!(
            updates,
            vec![
                ("Auto".to_string(), vec!["fast-node".to_string(), "slow-node".to_string()]),
                (
                    "Google".to_string(),
                    vec!["fast-node".to_string(), "slow-node".to_string(), "Auto".to_string()]
                ),
            ]
        );
    }
}
