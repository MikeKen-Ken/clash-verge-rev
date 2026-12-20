//! Headless scheduled Google region check runner for silent-start / lightweight mode.
//! Runs only when no main window is open so it never duplicates the frontend scheduler.

use std::{
    collections::{HashMap, HashSet},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use chrono::Utc;
use clash_verge_logging::{Type, logging};
use once_cell::sync::OnceCell;
use tauri::Emitter as _;
use tokio::sync::{Mutex, Semaphore};

use crate::{
    config::Config,
    core::{CoreManager, handle},
    enhance::google_allowlist::{
        GoogleCheckConfig, GoogleCheckDiskState, GoogleNodeAllowlist, GoogleNodeQuarantineEntry,
        allowlist_sets_equal, build_google_node_fingerprint, load_google_check_meta,
        save_google_check_disk_state,
    },
    process::AsyncHandler,
    utils::{
        mihomo_ipc::{self, ProxyGoogleCheckDto, ProxyGoogleCheckOptions},
        window_manager::WindowManager,
    },
};

const INITIAL_DELAY: Duration = Duration::from_secs(75);
const POLL_INTERVAL: Duration = Duration::from_secs(5 * 60);
const FAILURE_BACKOFF_MS: i64 = 30 * 60 * 1000;
const PROBE_TIMEOUT_MS: u64 = 8000;
const PACING_MS: u64 = 250;
const RATE_LIMIT_BACKOFF_MS: u64 = 3000;
const DAY_MS: i64 = 24 * 60 * 60 * 1000;
pub const GOOGLE_CHECK_STATE_UPDATED_EVENT: &str = "google-check-state-updated";

const UNSUPPORTED_GOOGLE_FLAGS: &[&str] = &[
    "🇨🇳", "🇭🇰", "🇲🇴", "🇷🇺", "🇧🇾", "🇮🇷", "🇰🇵", "🇸🇾", "🇨🇺", "🇻🇪", "🇦🇫", "🇲🇲",
];

const INFO_NODE_KEYWORDS: &[&str] = &[
    "剩余流量",
    "套餐到期",
    "到期时间",
    "过期时间",
    "距离下次重置",
    "重置流量",
    "更新订阅",
    "最新官网",
    "官方网站",
    "防失联",
    "网址发布",
    "traffic",
    "expire",
];

#[derive(Debug, Clone)]
struct CandidateNode {
    proxy_name: String,
    fingerprint: String,
    flag: String,
}

#[derive(Debug, Clone)]
struct NodeCheckItem {
    proxy_name: String,
    fingerprint: String,
    flag: String,
    status: String,
    rounds_passed: u32,
    rounds_required: u32,
    quarantine_until: Option<i64>,
    result: Option<ProxyGoogleCheckDto>,
}

impl NodeCheckItem {
    fn key(&self) -> String {
        let fp = self.fingerprint.trim();
        if !fp.is_empty() {
            fp.to_string()
        } else {
            self.proxy_name.clone()
        }
    }

    fn to_json(&self) -> serde_json::Value {
        let mut obj = serde_json::Map::new();
        obj.insert("proxyName".into(), serde_json::json!(self.proxy_name));
        obj.insert("fingerprint".into(), serde_json::json!(self.fingerprint));
        obj.insert("flag".into(), serde_json::json!(self.flag));
        obj.insert("subscriptionUid".into(), serde_json::json!("__headless__"));
        obj.insert("subscriptionName".into(), serde_json::json!("后台定时检测"));
        obj.insert("status".into(), serde_json::json!(self.status));
        obj.insert("roundsPassed".into(), serde_json::json!(self.rounds_passed));
        obj.insert(
            "roundsRequired".into(),
            serde_json::json!(self.rounds_required),
        );
        if let Some(until) = self.quarantine_until {
            obj.insert("quarantineUntil".into(), serde_json::json!(until));
        }
        if let Some(ref res) = self.result
            && let Ok(val) = serde_json::to_value(res)
        {
            obj.insert("result".into(), val);
        }
        serde_json::Value::Object(obj)
    }
}

pub fn should_run_scheduled_google_check(
    enabled: bool,
    interval_hours: u64,
    last_run_at_ms: i64,
    last_failure_at_ms: i64,
    now_ms: i64,
) -> bool {
    if !enabled {
        return false;
    }
    if last_failure_at_ms > 0 && now_ms.saturating_sub(last_failure_at_ms) < FAILURE_BACKOFF_MS {
        return false;
    }
    let interval_ms = (interval_hours.clamp(1, 168) as i64).saturating_mul(60 * 60 * 1000);
    if last_run_at_ms > 0 && now_ms.saturating_sub(last_run_at_ms) < interval_ms {
        return false;
    }
    true
}

fn is_regional_indicator(ch: char) -> bool {
    let cp = ch as u32;
    (0x1F1E6..=0x1F1FF).contains(&cp)
}

pub fn extract_exit_region_flag(name: &str) -> Option<String> {
    let chars: Vec<char> = name.chars().collect();
    let mut i = 0;
    let mut last_flag: Option<String> = None;
    while i < chars.len() {
        if is_regional_indicator(chars[i]) && i + 1 < chars.len() && is_regional_indicator(chars[i + 1]) {
            let mut flag = String::with_capacity(8);
            flag.push(chars[i]);
            flag.push(chars[i + 1]);
            last_flag = Some(flag);
            i += 2;
            continue;
        }
        i += 1;
    }
    last_flag
}

pub fn is_info_node_name(name: &str) -> bool {
    let lower = name.to_lowercase();
    INFO_NODE_KEYWORDS.iter().any(|kw| lower.contains(kw))
}

fn is_unsupported_google_flag(flag: &str) -> bool {
    UNSUPPORTED_GOOGLE_FLAGS.contains(&flag)
}

fn is_policy_group_type(raw: &str) -> bool {
    let lower = raw.to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "selector" | "select" | "urltest" | "url-test" | "fallback" | "loadbalance" | "load-balance" | "relay"
    )
}

fn is_builtin_policy(name: &str) -> bool {
    matches!(
        name,
        "" | "DIRECT" | "REJECT" | "REJECT-DROP" | "PASS" | "COMPATIBLE"
    )
}

fn is_rate_limit_dto(dto: &ProxyGoogleCheckDto) -> bool {
    if dto.status != "inconclusive" {
        return false;
    }
    if dto.http_status == Some(429) {
        return true;
    }
    let reason = dto.reason.as_deref().unwrap_or("").to_lowercase();
    reason.contains("rate limit")
        || reason.contains("captcha")
        || reason.contains("sorry")
        || reason.contains("too many requests")
}

fn build_fingerprint_map_from_runtime(config: Option<&serde_yaml_ng::Mapping>) -> HashMap<String, String> {
    let mut map = HashMap::new();
    let Some(cfg) = config else {
        return map;
    };
    let Some(serde_yaml_ng::Value::Sequence(proxies)) = cfg.get("proxies") else {
        return map;
    };
    for proxy in proxies {
        if let Some(m) = proxy.as_mapping()
            && let Some(name) = m.get("name").and_then(serde_yaml_ng::Value::as_str)
        {
            let fp = build_google_node_fingerprint(m);
            if !fp.is_empty() {
                map.insert(name.to_string(), fp);
            }
        }
    }
    map
}

fn extract_candidates_from_live_proxies(
    proxies_payload: &serde_json::Value,
    fp_by_name: &HashMap<String, String>,
) -> Vec<CandidateNode> {
    let Some(proxies_obj) = proxies_payload
        .get("proxies")
        .and_then(serde_json::Value::as_object)
    else {
        return Vec::new();
    };

    let auto_members = proxies_obj
        .get("Auto")
        .or_else(|| proxies_obj.get("🚀 节点选择"))
        .and_then(|v| v.get("all"))
        .and_then(serde_json::Value::as_array);

    let raw_names: Vec<String> = if let Some(arr) = auto_members {
        arr.iter()
            .filter_map(serde_json::Value::as_str)
            .filter(|name| !is_builtin_policy(name))
            .filter(|name| {
                proxies_obj
                    .get(*name)
                    .and_then(|v| v.get("type"))
                    .and_then(serde_json::Value::as_str)
                    .is_none_or(|t| !is_policy_group_type(t))
            })
            .map(String::from)
            .collect()
    } else {
        proxies_obj
            .iter()
            .filter(|(name, info)| {
                !is_builtin_policy(name)
                    && info
                        .get("type")
                        .and_then(serde_json::Value::as_str)
                        .is_none_or(|t| !is_policy_group_type(t))
            })
            .map(|(name, _)| name.clone())
            .collect()
    };

    let mut out = Vec::new();
    for proxy_name in raw_names {
        if is_info_node_name(&proxy_name) {
            continue;
        }
        let Some(flag) = extract_exit_region_flag(&proxy_name) else {
            continue;
        };
        if is_unsupported_google_flag(&flag) {
            continue;
        }
        let fingerprint = fp_by_name.get(&proxy_name).cloned().unwrap_or_default();
        out.push(CandidateNode {
            proxy_name,
            fingerprint,
            flag,
        });
    }
    out
}

fn build_probe_options(config: &GoogleCheckConfig) -> ProxyGoogleCheckOptions {
    ProxyGoogleCheckOptions {
        timeout_ms: PROBE_TIMEOUT_MS,
        url: Some(config.url.clone()),
        fallback_url: Some(config.fallback_url.clone()),
        crosscheck_url: Some(config.crosscheck_url.clone()),
        region_regex: if config.region_regex.is_empty() {
            None
        } else {
            Some(config.region_regex.clone())
        },
        block_keywords: if config.block_keywords.is_empty() {
            None
        } else {
            Some(config.block_keywords.clone())
        },
    }
}

struct CheckProgress {
    items: Vec<NodeCheckItem>,
    unique_ok_keys: HashSet<String>,
}

impl CheckProgress {
    fn new(items: Vec<NodeCheckItem>) -> Self {
        let mut unique_ok_keys = HashSet::new();
        for item in &items {
            if item.status == "ok" {
                unique_ok_keys.insert(item.key());
            }
        }
        Self {
            items,
            unique_ok_keys,
        }
    }

    fn unique_ok_count(&self) -> usize {
        self.unique_ok_keys.len()
    }
}

fn mirror_rep_to_siblings(
    items: &mut [NodeCheckItem],
    siblings_by_rep: &HashMap<usize, Vec<usize>>,
    rep_idx: usize,
) {
    let Some(siblings) = siblings_by_rep.get(&rep_idx) else {
        return;
    };
    let rep = items[rep_idx].clone();
    for &sib in siblings {
        items[sib].status = rep.status.clone();
        items[sib].rounds_passed = rep.rounds_passed;
        items[sib].rounds_required = rep.rounds_required;
        items[sib].quarantine_until = rep.quarantine_until;
        items[sib].result = rep.result.clone();
    }
}

async fn run_single_round(
    progress: &Arc<Mutex<CheckProgress>>,
    siblings_by_rep: &HashMap<usize, Vec<usize>>,
    quarantine: &Arc<Mutex<HashMap<String, GoogleNodeQuarantineEntry>>>,
    survivors: &[usize],
    stop_target: usize,
    config: &GoogleCheckConfig,
    probe_options: &ProxyGoogleCheckOptions,
) {
    if survivors.is_empty() {
        return;
    }
    let sem = Arc::new(Semaphore::new(config.concurrency.clamp(1, 16) as usize));
    let mut handles = Vec::with_capacity(survivors.len());
    for &idx in survivors {
        let sem = sem.clone();
        let progress = progress.clone();
        let quarantine = quarantine.clone();
        let opts = probe_options.clone();
        let probes_required = config.probes_per_node;
        let quarantine_days = config.quarantine_days;
        let siblings = siblings_by_rep.get(&idx).cloned().unwrap_or_default();
        handles.push(tokio::spawn(async move {
            let Ok(_permit) = sem.acquire_owned().await else {
                return;
            };
            let (proxy_name, fp, key) = {
                let guard = progress.lock().await;
                if stop_target > 0 && guard.unique_ok_count() >= stop_target {
                    return;
                }
                let node = &guard.items[idx];
                if node.status != "pending" {
                    return;
                }
                (node.proxy_name.clone(), node.fingerprint.clone(), node.key())
            };

            let dto = mihomo_ipc::get_proxy_google_check(&proxy_name, &opts).await;
            let now_ms = Utc::now().timestamp_millis();
            let mut rate_limited = false;
            let mut q_remove: Option<String> = None;
            let mut q_insert: Option<(String, GoogleNodeQuarantineEntry)> = None;

            {
                let mut guard = progress.lock().await;
                match dto {
                    Ok(res) => {
                        let status = res.status.as_str();
                        if status == "ok" {
                            guard.items[idx].rounds_passed += 1;
                            if guard.items[idx].rounds_passed >= probes_required {
                                guard.items[idx].status = "ok".to_string();
                                guard.items[idx].quarantine_until = None;
                                guard.unique_ok_keys.insert(key.clone());
                                q_remove = Some(key);
                            }
                        } else if status == "cn_blocked" || status == "geo_blocked" {
                            guard.items[idx].status = status.to_string();
                            guard.unique_ok_keys.remove(&key);
                            if quarantine_days > 0 {
                                let until = now_ms + (quarantine_days as i64) * DAY_MS;
                                guard.items[idx].quarantine_until = Some(until);
                                q_insert = Some((
                                    key.clone(),
                                    GoogleNodeQuarantineEntry {
                                        key,
                                        proxy_name,
                                        fingerprint: fp,
                                        status: status.to_string(),
                                        region: res.region.clone(),
                                        reason: res.reason.clone(),
                                        quarantined_at: now_ms,
                                        expires_at: until,
                                    },
                                ));
                            }
                        } else if is_rate_limit_dto(&res) {
                            rate_limited = true;
                            guard.items[idx].status = "inconclusive".to_string();
                        } else if status == "unreachable" {
                            guard.items[idx].status = "unreachable".to_string();
                        } else {
                            guard.items[idx].status = "inconclusive".to_string();
                        }
                        guard.items[idx].result = Some(res);
                    }
                    Err(err) => {
                        guard.items[idx].status = "unreachable".to_string();
                        guard.items[idx].result = Some(ProxyGoogleCheckDto {
                            status: "unreachable".to_string(),
                            supported: false,
                            region: None,
                            probe: None,
                            reason: None,
                            error: Some(err.to_string()),
                            http_status: None,
                            latency_ms: 0,
                        });
                    }
                }
                let rep = guard.items[idx].clone();
                for sib in siblings {
                    guard.items[sib].status = rep.status.clone();
                    guard.items[sib].rounds_passed = rep.rounds_passed;
                    guard.items[sib].rounds_required = rep.rounds_required;
                    guard.items[sib].quarantine_until = rep.quarantine_until;
                    guard.items[sib].result = rep.result.clone();
                }
            }

            if let Some(rm_key) = q_remove {
                quarantine.lock().await.remove(&rm_key);
            } else if let Some((ins_key, entry)) = q_insert {
                quarantine.lock().await.insert(ins_key, entry);
            }

            let wait_ms = if rate_limited {
                RATE_LIMIT_BACKOFF_MS
            } else {
                PACING_MS
            };
            tokio::time::sleep(Duration::from_millis(wait_ms)).await;
        }));
    }
    for h in handles {
        let _ = h.await;
    }
}

async fn execute_headless_google_check(mut state: GoogleCheckDiskState) -> anyhow::Result<bool> {
    let config = state.config.clone().unwrap_or_default().normalized();
    let probe_options = build_probe_options(&config);
    let started_at = Utc::now().timestamp_millis();

    let live_proxies = mihomo_ipc::get_proxies_raw().await?;
    let fp_by_name = {
        let runtime = Config::runtime().await;
        let runtime_arc = runtime.latest_arc();
        build_fingerprint_map_from_runtime(runtime_arc.config.as_ref())
    };
    let candidates = extract_candidates_from_live_proxies(&live_proxies, &fp_by_name);
    if candidates.is_empty() {
        logging!(
            info,
            Type::Network,
            "Headless Google region check skipped: no candidate nodes found"
        );
        return Ok(false);
    }

    let now_ms = Utc::now().timestamp_millis();
    let mut quarantine_map: HashMap<String, GoogleNodeQuarantineEntry> = state
        .quarantine
        .into_iter()
        .filter(|(_, e)| e.expires_at > now_ms && (e.status == "cn_blocked" || e.status == "geo_blocked"))
        .collect();

    let mut items: Vec<NodeCheckItem> = candidates
        .into_iter()
        .map(|c| {
            let mut item = NodeCheckItem {
                proxy_name: c.proxy_name,
                fingerprint: c.fingerprint,
                flag: c.flag,
                status: "pending".to_string(),
                rounds_passed: 0,
                rounds_required: config.probes_per_node,
                quarantine_until: None,
                result: None,
            };
            if let Some(q) = quarantine_map.get(&item.key()) {
                item.status = "quarantined".to_string();
                item.quarantine_until = Some(q.expires_at);
            }
            item
        })
        .collect();

    let mut rep_by_key: HashMap<String, usize> = HashMap::new();
    let mut all_rep_indexes: Vec<usize> = Vec::new();
    let mut siblings_by_rep: HashMap<usize, Vec<usize>> = HashMap::new();
    for (idx, item) in items.iter().enumerate() {
        let key = item.key();
        if let Some(&rep) = rep_by_key.get(&key) {
            siblings_by_rep.entry(rep).or_default().push(idx);
        } else {
            rep_by_key.insert(key, idx);
            all_rep_indexes.push(idx);
        }
    }

    let initial_pending: Vec<usize> = all_rep_indexes
        .iter()
        .copied()
        .filter(|&i| items[i].status == "pending")
        .collect();

    let progress_arc = Arc::new(Mutex::new(CheckProgress::new(items)));
    let quarantine_arc = Arc::new(Mutex::new(quarantine_map.clone()));

    let mut survivors = initial_pending;
    let stop_target = config.target_clean_count as usize;
    for _round in 1..=config.probes_per_node {
        if survivors.is_empty() {
            break;
        }
        {
            let guard = progress_arc.lock().await;
            if stop_target > 0 && guard.unique_ok_count() >= stop_target {
                break;
            }
        }
        run_single_round(
            &progress_arc,
            &siblings_by_rep,
            &quarantine_arc,
            &survivors,
            stop_target,
            &config,
            &probe_options,
        )
        .await;
        let guard = progress_arc.lock().await;
        survivors.retain(|&idx| guard.items[idx].status == "pending");
    }

    {
        let mut guard = progress_arc.lock().await;
        for &rep_idx in &all_rep_indexes {
            if guard.items[rep_idx].status == "pending" || guard.items[rep_idx].status == "running" {
                guard.items[rep_idx].status = "skipped".to_string();
                mirror_rep_to_siblings(&mut guard.items, &siblings_by_rep, rep_idx);
            }
        }
    }

    // Phase 2: Minimum floor rescue from oldest quarantined nodes if needed.
    let effective_min = if config.target_clean_count > 0 {
        config.min_clean_nodes.min(config.target_clean_count) as usize
    } else {
        config.min_clean_nodes as usize
    };
    let mut rescue_attempted = false;
    let need_rescue = {
        let guard = progress_arc.lock().await;
        guard.unique_ok_count() < effective_min
    };
    if need_rescue {
        let mut quarantined_reps: Vec<(i64, usize)> = {
            let guard = progress_arc.lock().await;
            let qguard = quarantine_arc.lock().await;
            all_rep_indexes
                .iter()
                .copied()
                .filter(|&i| guard.items[i].status == "quarantined")
                .map(|i| {
                    let at = qguard.get(&guard.items[i].key()).map(|e| e.quarantined_at).unwrap_or(0);
                    (at, i)
                })
                .collect()
        };
        if !quarantined_reps.is_empty() {
            rescue_attempted = true;
            quarantined_reps.sort_by_key(|(at, _)| *at);
            let rescue_indexes: Vec<usize> = quarantined_reps.into_iter().map(|(_, i)| i).collect();
            let saved_until: HashMap<usize, Option<i64>> = {
                let mut guard = progress_arc.lock().await;
                let mut map = HashMap::new();
                for &idx in &rescue_indexes {
                    map.insert(idx, guard.items[idx].quarantine_until);
                    guard.items[idx].status = "pending".to_string();
                    guard.items[idx].rounds_passed = 0;
                    mirror_rep_to_siblings(&mut guard.items, &siblings_by_rep, idx);
                }
                map
            };
            let mut r_survivors = rescue_indexes.clone();
            for _round in 1..=config.probes_per_node {
                if r_survivors.is_empty() {
                    break;
                }
                {
                    let guard = progress_arc.lock().await;
                    if guard.unique_ok_count() >= effective_min {
                        break;
                    }
                }
                run_single_round(
                    &progress_arc,
                    &siblings_by_rep,
                    &quarantine_arc,
                    &r_survivors,
                    effective_min,
                    &config,
                    &probe_options,
                )
                .await;
                let guard = progress_arc.lock().await;
                r_survivors.retain(|&idx| guard.items[idx].status == "pending");
            }
            let mut guard = progress_arc.lock().await;
            for idx in rescue_indexes {
                if guard.items[idx].status == "pending" || guard.items[idx].status == "skipped" {
                    guard.items[idx].status = "quarantined".to_string();
                    guard.items[idx].quarantine_until = saved_until.get(&idx).copied().flatten();
                    mirror_rep_to_siblings(&mut guard.items, &siblings_by_rep, idx);
                }
            }
        }
    }

    let final_items = progress_arc.lock().await.items.clone();
    quarantine_map = quarantine_arc.lock().await.clone();
    let finished_at = Utc::now().timestamp_millis();
    let ok_items: Vec<&NodeCheckItem> = final_items.iter().filter(|i| i.status == "ok").collect();

    let mut auto_applied = false;
    let mut allowlist_unchanged = false;
    if config.auto_apply_on_schedule && !ok_items.is_empty() {
        let mut fps = Vec::new();
        let mut names = Vec::new();
        let mut seen_fp = HashSet::new();
        let mut seen_name = HashSet::new();
        for n in &ok_items {
            let fp = n.fingerprint.trim();
            if !fp.is_empty() && seen_fp.insert(fp.to_string()) {
                fps.push(fp.to_string());
            }
            let name = n.proxy_name.trim();
            if !name.is_empty() && seen_name.insert(name.to_string()) {
                names.push(name.to_string());
            }
        }
        let next_allowlist = GoogleNodeAllowlist {
            enabled: true,
            updated_at: finished_at,
            fingerprints: fps,
            names,
        };
        if allowlist_sets_equal(state.allowlist.as_ref(), &next_allowlist) {
            allowlist_unchanged = true;
        } else {
            state.allowlist = Some(next_allowlist);
            auto_applied = true;
        }
    }

    let report_json = serde_json::json!({
        "version": 2,
        "startedAt": started_at,
        "finishedAt": finished_at,
        "running": false,
        "aborted": false,
        "triggeredBy": "scheduled",
        "totalRounds": config.probes_per_node,
        "targetCleanCount": config.target_clean_count,
        "rescueAttempted": rescue_attempted,
        "autoApplied": auto_applied,
        "nodes": final_items.iter().map(NodeCheckItem::to_json).collect::<Vec<_>>(),
    });

    state.v = 1;
    state.updated_at = finished_at;
    state.config = Some(config);
    state.last_run_at = Some(finished_at);
    state.quarantine = quarantine_map;
    state.report = Some(report_json);

    let save_state = state.clone();
    let save_res = tokio::task::spawn_blocking(move || save_google_check_disk_state(&save_state))
        .await
        .map_err(|e| format!("save task join error: {e}"))
        .and_then(|r| r);
    if let Err(err) = save_res {
        anyhow::bail!("save google-region-check-state.json failed: {err}");
    }

    if auto_applied {
        match CoreManager::global().update_config().await {
            Ok((true, _)) => {
                logging!(
                    info,
                    Type::Network,
                    "Headless Google region check applied allowlist ({} ok nodes)",
                    ok_items.len()
                );
            }
            Ok((false, msg)) => {
                logging!(
                    warn,
                    Type::Network,
                    "Headless Google region check config reload returned false: {msg}"
                );
            }
            Err(err) => {
                logging!(
                    warn,
                    Type::Network,
                    "Headless Google region check config reload failed: {err:#}"
                );
            }
        }
    } else if allowlist_unchanged {
        logging!(
            info,
            Type::Network,
            "Headless Google region check allowlist unchanged ({} ok nodes); skipping core reload",
            ok_items.len()
        );
    } else {
        logging!(
            info,
            Type::Network,
            "Headless Google region check finished ({} ok nodes, auto_applied=false)",
            ok_items.len()
        );
    }

    let _ = handle::Handle::app_handle().emit(GOOGLE_CHECK_STATE_UPDATED_EVENT, ());
    Ok(auto_applied)
}

pub struct GoogleCheckScheduler {
    started: AtomicBool,
}

impl GoogleCheckScheduler {
    pub fn global() -> &'static Self {
        static INSTANCE: OnceCell<GoogleCheckScheduler> = OnceCell::new();
        INSTANCE.get_or_init(|| Self {
            started: AtomicBool::new(false),
        })
    }

    pub fn start(&self) {
        if self.started.swap(true, Ordering::SeqCst) {
            return;
        }
        AsyncHandler::spawn(|| async {
            Self::run_loop().await;
        });
    }

    async fn run_loop() {
        tokio::time::sleep(INITIAL_DELAY).await;
        let mut last_failure_at_ms: i64 = 0;
        let mut ticker = tokio::time::interval(POLL_INTERVAL);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

        loop {
            ticker.tick().await;

            // When the main window is open, GoogleCheckSchedulerBridge owns scheduled checks.
            if WindowManager::get_main_window().is_some() {
                continue;
            }

            let state = tokio::task::spawn_blocking(load_google_check_meta)
                .await
                .ok()
                .flatten()
                .unwrap_or_default();
            let config = state.config.clone().unwrap_or_default().normalized();
            let last_run_at_ms = state.last_run_at.unwrap_or(0);
            let now_ms = Utc::now().timestamp_millis();

            if !should_run_scheduled_google_check(
                config.auto_check_enabled,
                config.auto_check_interval_hours,
                last_run_at_ms,
                last_failure_at_ms,
                now_ms,
            ) {
                continue;
            }

            match execute_headless_google_check(state).await {
                Ok(_) => {
                    last_failure_at_ms = 0;
                }
                Err(err) => {
                    last_failure_at_ms = Utc::now().timestamp_millis();
                    logging!(
                        warn,
                        Type::Network,
                        "Headless Google region check failed: {err:#}"
                    );
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{
        extract_candidates_from_live_proxies, extract_exit_region_flag, is_info_node_name,
        should_run_scheduled_google_check,
    };
    use std::collections::HashMap;

    #[test]
    fn schedule_guard_respects_enabled_interval_and_backoff() {
        let now = 1_750_000_000_000;
        assert!(!should_run_scheduled_google_check(false, 6, 0, 0, now));
        assert!(should_run_scheduled_google_check(true, 6, 0, 0, now));
        assert!(!should_run_scheduled_google_check(true, 6, now - 5 * 3600_000, 0, now));
        assert!(should_run_scheduled_google_check(true, 6, now - 6 * 3600_000, 0, now));
        assert!(!should_run_scheduled_google_check(true, 6, 0, now - 10 * 60_000, now));
        assert!(should_run_scheduled_google_check(true, 6, 0, now - 31 * 60_000, now));
    }

    #[test]
    fn candidate_extraction_prefers_exit_flag_and_filters_unsupported_and_info() {
        assert_eq!(extract_exit_region_flag("🇭🇰 -> 🇯🇵 Relay 01").as_deref(), Some("🇯🇵"));
        assert!(is_info_node_name("剩余流量：100GB"));

        let live = serde_json::json!({
            "proxies": {
                "Auto": {
                    "type": "Fallback",
                    "all": ["DIRECT", "🇯🇵 Node 01", "🇭🇰 Node 02", "🇭🇰 -> 🇺🇸 Relay", "剩余流量 🇯🇵"]
                },
                "🇯🇵 Node 01": { "type": "Vless" },
                "🇭🇰 Node 02": { "type": "Vless" },
                "🇭🇰 -> 🇺🇸 Relay": { "type": "Vmess" },
                "剩余流量 🇯🇵": { "type": "Ss" }
            }
        });
        let mut fps = HashMap::new();
        fps.insert("🇯🇵 Node 01".to_string(), "vless|jp:443".to_string());
        let list = extract_candidates_from_live_proxies(&live, &fps);
        let names: Vec<&str> = list.iter().map(|n| n.proxy_name.as_str()).collect();
        assert_eq!(names, vec!["🇯🇵 Node 01", "🇭🇰 -> 🇺🇸 Relay"]);
        assert_eq!(list[0].fingerprint, "vless|jp:443");
        assert_eq!(list[1].flag, "🇺🇸");
    }
}
