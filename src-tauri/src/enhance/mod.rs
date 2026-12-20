mod chain;
pub mod connectivity_order;
pub mod field;
pub mod google_allowlist;
mod merge;
mod mode_override;
mod script;
pub mod seq;
mod tun;

use self::{
    chain::{AsyncChainItemFrom as _, ChainItem, ChainType},
    field::{use_keys, use_lowercase, use_sort},
    merge::use_merge,
    script::use_script_owned,
    seq::{SeqMap, use_seq},
    tun::use_tun,
};
use crate::{
    config::{ClashMode, Config, IVerge, runtime::IRuntime},
    constants, session_rules,
    utils::{dirs, tmpl},
};
use clash_verge_logging::{Type, logging};
use serde_yaml_ng::{Mapping, Value};
use smartstring::alias::String;
use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use tokio::fs;

type ResultLog = Vec<(String, String)>;
#[derive(Debug)]
struct ConfigValues {
    clash_config: Mapping,
    clash_core: Option<String>,
    enable_tun: bool,
    enable_tun_override: bool,
    enable_builtin: bool,
    socks_enabled: bool,
    http_enabled: bool,
    enable_dns_settings: bool,
    #[cfg(not(target_os = "windows"))]
    redir_enabled: bool,
    #[cfg(target_os = "linux")]
    tproxy_enabled: bool,
}

#[derive(Debug)]
struct ProfileItems {
    config: Mapping,
    merge_item: ChainItem,
    script_item: ChainItem,
    rules_item: ChainItem,
    proxies_item: ChainItem,
    groups_item: ChainItem,
    global_merge: ChainItem,
    global_script: ChainItem,
    profile_name: String,
}

impl Default for ProfileItems {
    fn default() -> Self {
        Self {
            config: Default::default(),
            profile_name: Default::default(),
            merge_item: ChainItem {
                uid: "".into(),
                data: ChainType::Merge(Mapping::new()),
            },
            script_item: ChainItem {
                uid: "".into(),
                data: ChainType::Script(tmpl::ITEM_SCRIPT.into()),
            },
            rules_item: ChainItem {
                uid: "".into(),
                data: ChainType::Rules(SeqMap::default()),
            },
            proxies_item: ChainItem {
                uid: "".into(),
                data: ChainType::Proxies(SeqMap::default()),
            },
            groups_item: ChainItem {
                uid: "".into(),
                data: ChainType::Groups(SeqMap::default()),
            },
            global_merge: ChainItem {
                uid: "Merge".into(),
                data: ChainType::Merge(Mapping::new()),
            },
            global_script: ChainItem {
                uid: "Script".into(),
                data: ChainType::Script(tmpl::ITEM_SCRIPT.into()),
            },
        }
    }
}

async fn get_config_values() -> ConfigValues {
    let clash = Config::clash().await;
    let clash_arc = clash.latest_arc();
    let clash_config = clash_arc.0.clone();
    drop(clash_arc);
    drop(clash);

    let verge = Config::verge().await;

    let verge_arc = verge.latest_arc();
    let IVerge {
        ref enable_tun_mode,
        enable_tun_override: _,
        ref enable_builtin_enhanced,
        ref verge_socks_enabled,
        ref verge_http_enabled,
        ref enable_dns_settings,
        ..
    } = *verge_arc;

    let (clash_core, enable_tun, enable_tun_override, enable_builtin, socks_enabled, http_enabled, enable_dns_settings) = (
        Some(verge_arc.get_valid_clash_core()),
        crate::config::effective_tun_enabled(*enable_tun_mode, crate::config::tun_privilege_available().await),
        false, // TUN 覆写已取消，不再根据设置覆写 TUN 配置
        enable_builtin_enhanced.unwrap_or(true),
        verge_socks_enabled.unwrap_or(false),
        verge_http_enabled.unwrap_or(false),
        enable_dns_settings.unwrap_or(false),
    );

    #[cfg(not(target_os = "windows"))]
    let redir_enabled = verge_arc.verge_redir_enabled.unwrap_or(false);

    #[cfg(target_os = "linux")]
    let tproxy_enabled = verge_arc.verge_tproxy_enabled.unwrap_or(false);

    drop(verge_arc);
    drop(verge);

    ConfigValues {
        clash_config,
        clash_core,
        enable_tun,
        enable_tun_override,
        enable_builtin,
        socks_enabled,
        http_enabled,
        enable_dns_settings,
        #[cfg(not(target_os = "windows"))]
        redir_enabled,
        #[cfg(target_os = "linux")]
        tproxy_enabled,
    }
}

#[allow(clippy::cognitive_complexity)]
async fn collect_profile_items_for_uid(target_uid: Option<&str>) -> ProfileItems {
    let profiles = Config::profiles().await;
    let profiles_arc = profiles.latest_arc();
    drop(profiles);

    let resolved_uid: Option<String> = match target_uid {
        Some(uid) => Some(uid.into()),
        None => profiles_arc.get_current().cloned(),
    };

    let Some(profile_uid) = resolved_uid else {
        drop(profiles_arc);
        return ProfileItems::default();
    };

    let current = profiles_arc.mapping_by_uid(profile_uid.as_str()).await.unwrap_or_default();

    let current_item = match profiles_arc.get_item(&profile_uid) {
        Ok(item) => item,
        Err(_) => {
            drop(profiles_arc);
            return ProfileItems::default();
        }
    };

    let merge_uid: Option<&str> = current_item
        .current_merge()
        .map(String::as_str)
        .filter(|uid| *uid != "Merge");
    let script_uid: Option<&str> = current_item
        .current_script()
        .map(String::as_str)
        .filter(|uid| *uid != "Script");
    let rules_uid: Cow<'_, str> = if let Some(s) = current_item.current_rules() {
        Cow::Borrowed(s)
    } else {
        Cow::Owned("Rules".into())
    };
    let proxies_uid: Cow<'_, str> = if let Some(s) = current_item.current_proxies() {
        Cow::Borrowed(s)
    } else {
        Cow::Owned("Proxies".into())
    };
    let groups_uid: Cow<'_, str> = if let Some(s) = current_item.current_groups() {
        Cow::Borrowed(s)
    } else {
        Cow::Owned("Groups".into())
    };

    let name = profiles_arc
        .get_item(&profile_uid)
        .ok()
        .and_then(|item| item.name.clone())
        .unwrap_or_default();

    let merge_item = if let Some(uid) = merge_uid {
        let item = profiles_arc.get_item(uid).ok().cloned();
        if let Some(item) = item {
            <Option<ChainItem>>::from_async(&item).await
        } else {
            None
        }
    } else {
        None
    }
    .unwrap_or_else(|| ChainItem {
        uid: "".into(),
        data: ChainType::Merge(Mapping::new()),
    });

    let script_item = if let Some(uid) = script_uid {
        let item = profiles_arc.get_item(uid).ok().cloned();
        if let Some(item) = item {
            <Option<ChainItem>>::from_async(&item).await
        } else {
            None
        }
    } else {
        None
    }
    .unwrap_or_else(|| ChainItem {
        uid: "".into(),
        data: ChainType::Script(tmpl::ITEM_SCRIPT.into()),
    });

    let rules_item = {
        let item = profiles_arc.get_item(&rules_uid).ok().cloned();
        if let Some(item) = item {
            <Option<ChainItem>>::from_async(&item).await
        } else {
            None
        }
    }
    .unwrap_or_else(|| ChainItem {
        uid: "".into(),
        data: ChainType::Rules(SeqMap::default()),
    });

    let proxies_item = {
        let item = profiles_arc.get_item(&proxies_uid).ok().cloned();
        if let Some(item) = item {
            <Option<ChainItem>>::from_async(&item).await
        } else {
            None
        }
    }
    .unwrap_or_else(|| ChainItem {
        uid: "".into(),
        data: ChainType::Proxies(SeqMap::default()),
    });

    let groups_item = {
        let item = profiles_arc.get_item(&groups_uid).ok().cloned();
        if let Some(item) = item {
            <Option<ChainItem>>::from_async(&item).await
        } else {
            None
        }
    }
    .unwrap_or_else(|| ChainItem {
        uid: "".into(),
        data: ChainType::Groups(SeqMap::default()),
    });

    let global_merge = {
        let item = profiles_arc.get_item("Merge").ok().cloned();
        if let Some(item) = item {
            <Option<ChainItem>>::from_async(&item).await
        } else {
            None
        }
    }
    .unwrap_or_else(|| ChainItem {
        uid: "Merge".into(),
        data: ChainType::Merge(Mapping::new()),
    });

    let global_script = {
        let item = profiles_arc.get_item("Script").ok().cloned();
        if let Some(item) = item {
            <Option<ChainItem>>::from_async(&item).await
        } else {
            None
        }
    }
    .unwrap_or_else(|| ChainItem {
        uid: "Script".into(),
        data: ChainType::Script(tmpl::ITEM_SCRIPT.into()),
    });

    drop(profiles_arc);

    ProfileItems {
        config: current,
        merge_item,
        script_item,
        rules_item,
        proxies_item,
        groups_item,
        global_merge,
        global_script,
        profile_name: name,
    }
}

fn chain_merge_mapping(item: &ChainItem) -> Option<Mapping> {
    match &item.data {
        ChainType::Merge(merge) => Some(merge.clone()),
        _ => None,
    }
}

/// 在 `merge_persistent_runtime_patch_from_prev` 之后再次叠入 Merge，使全局/订阅 Merge 文件中的字段优先于旧运行时缓存；
/// 同时按初始 `config` 快照保留脚本阶段已迁移过的 `dns.fake-ip-filter` 与 `dns.nameserver-policy`，避免数组整表覆盖回滚兼容迁移；
/// 键名比对大小写不敏感（因 `use_lowercase` 仅小写化顶层键）。
fn reapply_merge_layers(config: Mapping, layers: &[Option<Mapping>]) -> Mapping {
    let preserve_fake_ip_filter = config
        .get("dns")
        .and_then(Value::as_mapping)
        .is_some_and(|dns| {
            dns.keys()
                .any(|k| k.as_str().is_some_and(|s| s.eq_ignore_ascii_case("fake-ip-filter")))
        });
    let preserve_ns_policy = config
        .get("dns")
        .and_then(Value::as_mapping)
        .is_some_and(|dns| {
            dns.keys()
                .any(|k| k.as_str().is_some_and(|s| s.eq_ignore_ascii_case("nameserver-policy")))
        });

    layers
        .iter()
        .filter_map(|layer| layer.as_ref())
        .fold(config, |cfg, merge| {
            if !preserve_fake_ip_filter && !preserve_ns_policy {
                return use_merge(merge, cfg);
            }

            let mut sanitized = use_lowercase(merge);
            let mut remove_empty_dns = false;
            if let Some(Value::Mapping(merge_dns)) = sanitized.get_mut("dns") {
                merge_dns.retain(|k, _| {
                    let Some(name) = k.as_str() else {
                        return true;
                    };
                    if preserve_fake_ip_filter && name.eq_ignore_ascii_case("fake-ip-filter") {
                        return false;
                    }
                    if preserve_ns_policy && name.eq_ignore_ascii_case("nameserver-policy") {
                        return false;
                    }
                    true
                });
                remove_empty_dns = merge_dns.is_empty();
            }
            if remove_empty_dns {
                sanitized.remove(Value::from("dns"));
            }
            use_merge(&sanitized, cfg)
        })
}

fn process_global_items(
    mut config: Mapping,
    global_merge: ChainItem,
    global_script: ChainItem,
    profile_name: &String,
) -> (Mapping, Vec<String>, HashMap<String, ResultLog>) {
    let mut result_map = HashMap::new();
    let mut exists_keys = use_keys(&config).collect::<Vec<_>>();

    if let ChainType::Merge(merge) = global_merge.data {
        exists_keys.extend(use_keys(&merge));
        config = use_merge(&merge, config);
    }

    if let ChainType::Script(script) = global_script.data {
        let mut logs = vec![];
        match use_script_owned(script, config, profile_name) {
            Ok((res_config, res_logs)) => {
                exists_keys.extend(use_keys(&res_config));
                config = res_config;
                logs.extend(res_logs);
            }
            Err((err, orig_config)) => {
                config = orig_config;
                logs.push(("exception".into(), err.to_string().into()));
            }
        }
        result_map.insert(global_script.uid, logs);
    }

    (config, exists_keys, result_map)
}

#[allow(clippy::too_many_arguments)]
fn process_profile_items(
    mut config: Mapping,
    mut exists_keys: Vec<String>,
    mut result_map: HashMap<String, ResultLog>,
    rules_item: ChainItem,
    proxies_item: ChainItem,
    groups_item: ChainItem,
    merge_item: ChainItem,
    script_item: ChainItem,
    profile_name: &String,
) -> (Mapping, Vec<String>, HashMap<String, ResultLog>) {
    if let ChainType::Rules(rules) = rules_item.data {
        config = use_seq(rules, config, "rules");
    }

    if let ChainType::Proxies(proxies) = proxies_item.data {
        config = use_seq(proxies, config, "proxies");
    }

    if let ChainType::Groups(groups) = groups_item.data {
        config = use_seq(groups, config, "proxy-groups");
    }

    if let ChainType::Merge(merge) = merge_item.data {
        exists_keys.extend(use_keys(&merge));
        config = use_merge(&merge, config);
    }

    if !script_item.uid.is_empty()
        && let ChainType::Script(script) = script_item.data
    {
        let mut logs = vec![];
        match use_script_owned(script, config, profile_name) {
            Ok((res_config, res_logs)) => {
                exists_keys.extend(use_keys(&res_config));
                config = res_config;
                logs.extend(res_logs);
            }
            Err((err, orig_config)) => {
                config = orig_config;
                logs.push(("exception".into(), err.to_string().into()));
            }
        }
        result_map.insert(script_item.uid, logs);
    }

    (config, exists_keys, result_map)
}

async fn merge_default_config(
    mut config: Mapping,
    clash_config: Mapping,
    enable_tun_override: bool,
    socks_enabled: bool,
    http_enabled: bool,
    #[cfg(not(target_os = "windows"))] redir_enabled: bool,
    #[cfg(target_os = "linux")] tproxy_enabled: bool,
) -> Mapping {
    for (key, value) in clash_config.into_iter() {
        if key.as_str() == Some("tun") {
            if enable_tun_override {
                let mut tun = config.get_mut("tun").map_or_else(Mapping::new, |val| {
                    val.as_mapping().cloned().unwrap_or_else(Mapping::new)
                });
                let patch_tun = value.as_mapping().cloned().unwrap_or_else(Mapping::new);
                // 仅补齐缺失键，避免 config.yaml 默认值覆盖订阅/Merge 中的 stack、strict-route
                for (key, value) in patch_tun.into_iter() {
                    if !tun.contains_key(&key) {
                        tun.insert(key, value);
                    }
                }
                config.insert("tun".into(), tun.into());
            }
        } else {
            if key.as_str() == Some("socks-port") && !socks_enabled {
                config.remove("socks-port");
                continue;
            }
            if key.as_str() == Some("port") && !http_enabled {
                config.remove("port");
                continue;
            }
            #[cfg(target_os = "windows")]
            {
                if key.as_str() == Some("redir-port") {
                    continue;
                }
            }
            #[cfg(not(target_os = "windows"))]
            {
                if key.as_str() == Some("redir-port") && !redir_enabled {
                    config.remove("redir-port");
                    continue;
                }
            }
            #[cfg(target_os = "linux")]
            {
                if key.as_str() == Some("tproxy-port") && !tproxy_enabled {
                    config.remove("tproxy-port");
                    continue;
                }
            }
            #[cfg(not(target_os = "linux"))]
            {
                if key.as_str() == Some("tproxy-port") {
                    config.remove("tproxy-port");
                    continue;
                }
            }
            // 处理 external-controller 键的开关逻辑
            if key.as_str() == Some("external-controller") {
                let enable_external_controller = Config::verge()
                    .await
                    .latest_arc()
                    .enable_external_controller
                    .unwrap_or(false);

                if enable_external_controller {
                    config.insert(key, value);
                } else {
                    // 如果禁用了外部控制器，设置为空字符串
                    config.insert(key, "".into());
                }
            } else {
                config.insert(key, value);
            }
        }
    }

    config
}

fn apply_builtin_scripts(mut config: Mapping, clash_core: Option<String>, enable_builtin: bool) -> Mapping {
    if enable_builtin {
        for item in ChainItem::builtin()
            .into_iter()
            .filter(|(s, _)| s.is_support(clash_core.as_ref()))
            .map(|(_, c)| c)
        {
            logging!(debug, Type::Core, "run builtin script {}", item.uid);
            if let ChainType::Script(script) = item.data {
                match use_script_owned(script, config, &String::from("")) {
                    Ok((res_config, _)) => {
                        config = res_config;
                    }
                    Err((err, orig_config)) => {
                        config = orig_config;
                        logging!(error, Type::Core, "builtin script error `{err}`");
                    }
                }
            }
        }
    }

    config
}

#[cfg(test)]
mod upstream_regression_tests;

fn cleanup_proxy_groups(mut config: Mapping) -> Mapping {
    const BUILTIN_POLICIES: &[&str] = &["DIRECT", "REJECT", "REJECT-DROP", "PASS", "PASS-RULE"];

    let proxy_names = config
        .get("proxies")
        .and_then(|v| v.as_sequence())
        .map(|seq| {
            seq.iter()
                .filter_map(|item| match item {
                    Value::Mapping(map) => map
                        .get("name")
                        .and_then(Value::as_str)
                        .map(|name| name.to_owned().into()),
                    Value::String(name) => Some(name.to_owned().into()),
                    _ => None,
                })
                .collect::<HashSet<String>>()
        })
        .unwrap_or_default();

    let group_names = config
        .get("proxy-groups")
        .and_then(|v| v.as_sequence())
        .map(|seq| {
            seq.iter()
                .filter_map(|item| {
                    item.as_mapping()
                        .and_then(|map| map.get("name"))
                        .and_then(Value::as_str)
                        .map(std::convert::Into::into)
                })
                .collect::<HashSet<String>>()
        })
        .unwrap_or_default();

    let provider_names = config
        .get("proxy-providers")
        .and_then(Value::as_mapping)
        .map(|map| {
            map.keys()
                .filter_map(Value::as_str)
                .map(std::convert::Into::into)
                .collect::<HashSet<String>>()
        })
        .unwrap_or_default();

    let mut allowed_names = proxy_names;
    allowed_names.extend(group_names);
    allowed_names.extend(provider_names.iter().cloned());
    allowed_names.extend(BUILTIN_POLICIES.iter().map(|p| (*p).into()));

    if let Some(Value::Sequence(groups)) = config.get_mut("proxy-groups") {
        for group in groups {
            if let Some(group_map) = group.as_mapping_mut() {
                let mut has_valid_provider = false;

                if let Some(Value::Sequence(uses)) = group_map.get_mut("use") {
                    uses.retain(|provider| match provider {
                        Value::String(name) => {
                            let exists = provider_names.contains(name.as_str());
                            has_valid_provider = has_valid_provider || exists;
                            exists
                        }
                        _ => false,
                    });
                }

                if let Some(Value::Sequence(proxies)) = group_map.get_mut("proxies") {
                    proxies.retain(|proxy| match proxy {
                        Value::String(name) => allowed_names.contains(name.as_str()) || has_valid_provider,
                        _ => true,
                    });
                }
            }
        }
    }

    config
}

/// 健康检测数值合理上限（60 秒），避免写入异常大数
const HEALTH_CHECK_MAX_MS: u64 = 60_000;

/// 将 verge 中的健康检测值作为 url-test/fallback 组的默认值；仅当组内未配置该项时才写入，不覆盖订阅已有设置。
fn apply_health_check_defaults(mut config: Mapping, verge: &IVerge) -> Mapping {
    let timeout = verge
        .health_check_timeout
        .filter(|&v| v > 0 && v <= HEALTH_CHECK_MAX_MS)
        .or(Some(2_000));
    let selected_timeout = verge
        .health_check_selected_timeout
        .filter(|&v| v > 0 && v <= HEALTH_CHECK_MAX_MS)
        .or(Some(2_000));
    let failure_reset = verge
        .health_check_failure_reset_interval
        .filter(|&v| v > 0 && v <= HEALTH_CHECK_MAX_MS);
    if timeout.is_none() && selected_timeout.is_none() && failure_reset.is_none() {
        return config;
    }

    if let Some(Value::Sequence(groups)) = config.get_mut("proxy-groups") {
        for group in groups.iter_mut() {
            if let Some(group_map) = group.as_mapping_mut() {
                let type_str = group_map
                    .get("type")
                    .and_then(Value::as_str)
                    .map(str::to_lowercase)
                    .unwrap_or_default();
                if type_str != "url-test" && type_str != "fallback" {
                    continue;
                }
                if let Some(v) = timeout {
                    if group_map.get("timeout").is_none() {
                        group_map.insert("timeout".into(), v.into());
                    }
                }
                if let Some(v) = selected_timeout {
                    if group_map.get("selected-timeout").is_none() {
                        group_map.insert("selected-timeout".into(), v.into());
                    }
                }
                if let Some(v) = failure_reset {
                    if group_map.get("failure-reset-interval").is_none() {
                        group_map.insert("failure-reset-interval".into(), v.into());
                    }
                }
            }
        }
    }
    config
}

async fn apply_dns_settings(mut config: Mapping, enable_dns_settings: bool) -> Mapping {
    if enable_dns_settings && let Ok(app_dir) = dirs::app_home_dir() {
        let dns_path = app_dir.join(constants::files::DNS_CONFIG);

        if dns_path.exists()
            && let Ok(dns_yaml) = fs::read_to_string(&dns_path).await
            && let Ok(dns_config) = serde_yaml_ng::from_str::<serde_yaml_ng::Mapping>(&dns_yaml)
        {
            if let Some(hosts_value) = dns_config.get("hosts")
                && hosts_value.is_mapping()
            {
                config.insert("hosts".into(), hosts_value.clone());
                logging!(info, Type::Core, "apply hosts configuration");
            }

            if let Some(dns_value) = dns_config.get("dns") {
                if let Some(dns_mapping) = dns_value.as_mapping() {
                    config.insert("dns".into(), dns_mapping.clone().into());
                    logging!(info, Type::Core, "apply dns_config.yaml (dns section)");
                }
            } else {
                config.insert("dns".into(), dns_config.into());
                logging!(info, Type::Core, "apply dns_config.yaml");
            }
        }
    }

    config
}

/// Enhance mode
/// 返回最终订阅、该订阅包含的键、和script执行的结果
pub async fn enhance() -> (Mapping, HashSet<String>, HashMap<String, ResultLog>) {
    enhance_with_options(None, None).await
}

/// Render the runtime config for a specific profile UID without switching the active runtime.
pub async fn enhance_for_profile(uid: &str) -> Mapping {
    enhance_with_options(Some(uid), None).await.0
}

/// Render the runtime config for a specific profile UID forced to Rule mode (for Android WebDAV sync).
pub async fn enhance_for_profile_rule_mode(uid: &str) -> Mapping {
    enhance_with_options(Some(uid), Some(ClashMode::Rule)).await.0
}

async fn enhance_with_options(
    target_uid: Option<&str>,
    mode_override: Option<ClashMode>,
) -> (Mapping, HashSet<String>, HashMap<String, ResultLog>) {
    // gather config values
    let cfg_vals = get_config_values().await;
    let ConfigValues {
        clash_config,
        clash_core,
        enable_tun,
        enable_builtin,
        enable_dns_settings,
        enable_tun_override: _,
        socks_enabled: _,
        http_enabled: _,
        #[cfg(not(target_os = "windows"))]
            redir_enabled: _,
        #[cfg(target_os = "linux")]
            tproxy_enabled: _,
    } = cfg_vals;

    // collect profile items
    let profile = collect_profile_items_for_uid(target_uid).await;
    let config = profile.config;
    let merge_item = profile.merge_item;
    let script_item = profile.script_item;
    let rules_item = profile.rules_item;
    let proxies_item = profile.proxies_item;
    let groups_item = profile.groups_item;
    let global_merge = profile.global_merge;
    let global_script = profile.global_script;
    let profile_name = profile.profile_name;
    let global_merge_snapshot = chain_merge_mapping(&global_merge);
    let profile_merge_snapshot = chain_merge_mapping(&merge_item);

    // process globals + profile items + builtin scripts inside spawn_blocking so Boa JS never blocks Tokio workers.
    let (mut config, exists_keys, result_map) = tokio::task::spawn_blocking(move || {
        let (config, exists_keys, result_map) =
            process_global_items(config, global_merge, global_script, &profile_name);
        let (config, exists_keys, result_map) = process_profile_items(
            config,
            exists_keys,
            result_map,
            rules_item,
            proxies_item,
            groups_item,
            merge_item,
            script_item,
            &profile_name,
        );
        // 用户要求禁止 clash_config 合并，避免客户端改写 mihomo 配置。
        // 这里保留 clash_config 仅用于后续读取 mode，不再写入运行配置。
        let config = apply_builtin_scripts(config, clash_core, enable_builtin);
        (config, exists_keys, result_map)
    })
    .await
    .map_err(|err| logging!(error, Type::Config, "enhance script task panicked: {err}"))
    .unwrap_or_else(|_| (Mapping::new(), Vec::new(), HashMap::new()));

    {
        let verge = Config::verge().await;
        let verge_arc = verge.latest_arc();
        config = apply_health_check_defaults(config, &*verge_arc);
    }

    // 直连/全局模式：仅覆盖 rules 和 dns，不切换代理组，界面 groups 保持不变
    let mode = mode_override.unwrap_or_else(|| match clash_config.get("mode").and_then(|value| value.as_str()) {
        Some(raw_mode) => ClashMode::try_from(raw_mode).unwrap_or_else(|error| {
            logging!(warn, Type::Config, "{error}; falling back to rule mode");
            ClashMode::Rule
        }),
        None => ClashMode::Rule,
    });
    let prev_runtime_arc = Config::runtime().await.latest_arc();
    let prev_runtime_config = prev_runtime_arc.config.as_ref();

    // 保留用户经 patch_runtime_config 热改的顶层项（含「屏蔽广告」）；否则 generate 会按订阅默认值覆盖，磁盘运行配置与核心 PATCH 不一致
    IRuntime::merge_persistent_runtime_patch_from_prev(prev_runtime_config, &mut config);

    // 全局/订阅 Merge 须在 persistent patch 之后再次合并，否则 allow-lan、tun、dns 等会被旧运行时覆盖，保存 Merge 后 clash-verge.yaml 看似无变化
    config = reapply_merge_layers(config, &[global_merge_snapshot, profile_merge_snapshot]);
    IRuntime::restore_runtime_patch_after_merge(prev_runtime_config, &mut config);
    drop(prev_runtime_arc);
    {
        let verge_arc = Config::verge().await.latest_arc();
        if let Some(mode) = verge_arc.find_process_mode.as_deref().map(str::trim).filter(|s| matches!(*s, "off" | "strict" | "always")) {
            config.insert("find-process-mode".into(), Value::from(mode));
        }
    }
    let lan_mixed_port = Config::verge().await.latest_arc().lan_mixed_port;
    config = apply_lan_mixed_port(config, lan_mixed_port);

    // dns settings
    config = apply_dns_settings(config, enable_dns_settings).await;

    config = finalize_runtime_config(config, enable_tun, mode);
    config = tokio::task::spawn_blocking(move || {
        let config = google_allowlist::apply_google_allowlist(config);
        connectivity_order::apply_connectivity_proxy_order(config)
    })
        .await
        .unwrap_or_else(|err| {
            logging!(error, Type::Config, "apply_connectivity_proxy_order task panicked: {err}");
            Mapping::new()
        });

    let mut exists_keys_set = HashSet::new();
    exists_keys_set.extend(exists_keys);

    (config, exists_keys_set, result_map)
}

fn finalize_runtime_config(mut config: Mapping, enable_tun: bool, mode: ClashMode) -> Mapping {
    // Merge/订阅可能重新带回无效组成员；最终应用前再清理一次，避免核心加载失败或 UI 显示幽灵节点
    config = cleanup_proxy_groups(config);

    // Apply profile ad rules before mode overrides so direct/global/offline keep only their MATCH rule.
    config = apply_proxy_ads_block(config);

    // UI 的规则/全局/直连/离线都落成核心 mode=rule + 规则改写。
    // 禁止 clash_config 合并后，订阅或 Merge 里的 mode: global 会漏进运行配置：
    // 按钮显示 Rule，核心却走内置 GLOBAL，看起来像「切回规则仍是全局」。
    match mode {
        ClashMode::Direct | ClashMode::Global => {
            config = apply_direct_global_overrides(config, mode);
        }
        ClashMode::Offline => {
            config = apply_offline_overrides(config);
        }
        ClashMode::Rule => {
            config.insert("mode".into(), Value::from("rule"));
            config = session_rules::apply_to_config(config);
        }
        ClashMode::Script => {
            config.insert("mode".into(), Value::from("script"));
        }
    }

    // Merge/订阅常含 tun.enable:true；须在最终阶段应用 TUN 开关，否则 UI 关闭 TUN 仍实际启用
    config = use_tun(config, enable_tun);
    crate::config::sanitize_tunnels_proxy(&mut config);
    use_sort(config)
}

fn apply_lan_mixed_port(mut config: Mapping, port: Option<u16>) -> Mapping {
    if let Some(port) = port.filter(|p| *p != 0) {
        config.insert("mixed-port".into(), Value::from(port));
    }
    config
}

fn strip_nameserver_policy_for_mode_override(config: &mut Mapping) {
    config.remove("nameserver-policy");
    if let Some(Value::Mapping(dns)) = config.get_mut("dns") {
        dns.remove("nameserver-policy");
        dns.remove("proxy-server-nameserver-policy");
    }
}

/// 离线模式：强制 rule + MATCH,REJECT，拒绝全部流量。
fn apply_offline_overrides(mut config: Mapping) -> Mapping {
    config.insert("mode".into(), Value::from("rule"));
    config.insert("rules".into(), Value::Sequence(vec![Value::from("MATCH,REJECT")]));
    strip_nameserver_policy_for_mode_override(&mut config);
    logging!(info, Type::Core, "applied offline mode overrides (all traffic REJECT)");
    config
}

fn switch_dns_nameserver_to_direct(config: &mut Mapping) {
    if let Some(Value::Mapping(dns)) = config.get_mut("dns") {
        let replacement = dns
            .get("direct-nameserver")
            .and_then(Value::as_sequence)
            .filter(|seq| !seq.is_empty())
            .cloned()
            .or_else(|| {
                dns.get("default-nameserver")
                    .and_then(Value::as_sequence)
                    .filter(|seq| !seq.is_empty())
                    .cloned()
            });
        if let Some(servers) = replacement {
            dns.insert(Value::from("nameserver"), Value::Sequence(servers));
        }
        dns.remove(Value::from("fallback"));
    }
}

/// 直连/全局模式下覆盖运行配置的 rules，不改变 proxy-groups，界面不切换组。
/// 强制 mode: rule，使核心按规则选策略：全局走 MATCH,Auto（策略组 Auto），直连走 MATCH,Direct（策略 Direct），而非核心内置的 GLOBAL/DIRECT。
/// 直连模式下同时将 dns.nameserver 切换为 direct-nameserver（回退 default-nameserver），避免 respect-rules: true 时直连访问海外 DoH/DoT 断网。
fn apply_direct_global_overrides(mut config: Mapping, mode: ClashMode) -> Mapping {
    // 强制 rule 模式，否则核心会按 mode: global/direct 用内置 GLOBAL/DIRECT，忽略我们的 MATCH 规则
    config.insert("mode".into(), Value::from("rule"));

    // rules: 优先走配置中的 Direct/Auto 组，缺失时安全回退到 DIRECT 或首个策略组
    if let Some(match_rule) = mode_override::resolve_direct_global_rule(&config, mode) {
        config.insert("rules".into(), Value::Sequence(vec![Value::from(match_rule)]));
    }

    // 删除顶层与 dns 下的 nameserver-policy；直连模式切为国内 DNS，全局模式保留原有海外 DNS
    strip_nameserver_policy_for_mode_override(&mut config);
    if mode == ClashMode::Direct {
        switch_dns_nameserver_to_direct(&mut config);
    }

    logging!(info, Type::Core, "applied {} mode overrides (rules)", mode.as_str());
    config
}

const PROXY_ADS_BLOCK_KEY: &str = "proxy-ads-block";
const PROXY_ADS_RULE: &str = "RULE-SET,ads,REJECT";
const PROXY_ADS_NS_POLICY_KEY: &str = "rule-set:ads";

#[inline]
fn rule_is_proxy_ads(rule: &Value) -> bool {
    rule.as_str().map(|s| s.trim() == PROXY_ADS_RULE).unwrap_or(false)
}

#[inline]
fn nameserver_policy_key_is_ads(k: &Value) -> bool {
    k.as_str() == Some(PROXY_ADS_NS_POLICY_KEY)
}

#[inline]
fn value_as_usize(v: &Value) -> Option<usize> {
    v.as_u64()
        .map(|n| n as usize)
        .or_else(|| v.as_i64().and_then(|n| usize::try_from(n).ok()))
}

/// 无快照时：广告规则优先插在 `RULE-SET,c-wl-dir,` 之后，其次插在首个引用 `RULE-SET,google,` / `RULE-SET,google)` 的规则之前，
/// 再次插在 `RULE-SET,privateip,` 之后，否则插在首条 `MATCH,` 之前（与 `custom-clash-script.js` 顺序一致，确保屏蔽 Google 广告）。
fn default_ads_rule_insert_index(rules: &[Value]) -> usize {
    if let Some(i) = rules.iter().position(|r| {
        r.as_str()
            .map(|s| s.trim().starts_with("RULE-SET,c-wl-dir,"))
            .unwrap_or(false)
    }) {
        return (i + 1).min(rules.len());
    }
    if let Some(i) = rules.iter().position(|r| {
        r.as_str()
            .map(|s| {
                let t = s.trim();
                t.starts_with("RULE-SET,google,") || t.contains("(RULE-SET,google)") || t.contains("(RULE-SET,google,")
            })
            .unwrap_or(false)
    }) {
        return i;
    }
    if let Some(i) = rules.iter().position(|r| {
        r.as_str()
            .map(|s| s.trim().starts_with("RULE-SET,privateip,"))
            .unwrap_or(false)
    }) {
        return (i + 1).min(rules.len());
    }
    rules
        .iter()
        .position(|r| r.as_str().map(|s| s.trim().starts_with("MATCH,")).unwrap_or(false))
        .unwrap_or(rules.len())
}

fn strip_ads_nameserver_policy(policy: &mut Mapping) {
    policy.retain(|k, _| !nameserver_policy_key_is_ads(k));
}

/// 从 dns 块移除 rule-set:ads 的 nameserver-policy（不再注入 rcode://success）。
fn strip_ads_nameserver_policy_from_dns(dns: &mut Mapping) {
    for key in ["nameserver-policy", "proxy-server-nameserver-policy"] {
        if let Some(Value::Mapping(policy)) = dns.get_mut(&Value::from(key)) {
            strip_ads_nameserver_policy(policy);
            if policy.is_empty() {
                dns.remove(&Value::from(key));
            }
        }
    }
}

pub(crate) fn apply_proxy_ads_block(mut config: Mapping) -> Mapping {
    let enable_proxy_ads_block = config.get(PROXY_ADS_BLOCK_KEY).and_then(Value::as_bool).unwrap_or(true);

    if let Some(Value::Mapping(dns)) = config.get_mut("dns") {
        strip_ads_nameserver_policy_from_dns(dns);
    }
    config.remove(&Value::from(constants::proxy_ads::NS_POLICY_INDEX_KEY));
    config.remove(&Value::from(constants::proxy_ads::NS_POLICY_VALUE_SNAPSHOT_KEY));

    let has_ads_provider = config
        .get("rule-providers")
        .and_then(Value::as_mapping)
        .is_some_and(|providers| providers.contains_key(Value::from("ads")));

    let has_ads_rule = config
        .get("rules")
        .and_then(|v| v.as_sequence())
        .is_some_and(|rules| rules.iter().any(rule_is_proxy_ads));

    if enable_proxy_ads_block {
        if !has_ads_provider || has_ads_rule {
            config.remove(&Value::from(constants::proxy_ads::RULE_INDEX_KEY));
        } else {
            let insert_idx = config
                .get(constants::proxy_ads::RULE_INDEX_KEY)
                .and_then(value_as_usize)
                .unwrap_or_else(|| {
                    config
                        .get("rules")
                        .and_then(|v| v.as_sequence())
                        .map(|rules| default_ads_rule_insert_index(rules.as_slice()))
                        .unwrap_or(0)
                });
            if let Some(Value::Sequence(rules)) = config.get_mut("rules") {
                let insert_idx = insert_idx.min(rules.len());
                rules.insert(insert_idx, Value::from(PROXY_ADS_RULE));
            }
        }
    } else {
        let ads_rule_pos = config
            .get("rules")
            .and_then(|v| v.as_sequence())
            .and_then(|rules| rules.iter().position(rule_is_proxy_ads));
        match ads_rule_pos {
            Some(pos) => {
                config.insert(
                    Value::from(constants::proxy_ads::RULE_INDEX_KEY),
                    Value::Number(serde_yaml_ng::Number::from(pos as i64)),
                );
                if let Some(Value::Sequence(rules)) = config.get_mut("rules") {
                    rules.remove(pos);
                }
            }
            None => {
                if config.get("rules").and_then(|v| v.as_sequence()).is_some() {
                    config.remove(&Value::from(constants::proxy_ads::RULE_INDEX_KEY));
                }
            }
        }
    }

    config
}

#[allow(clippy::expect_used)]
#[cfg(test)]
mod tests {
    use super::{cleanup_proxy_groups, finalize_runtime_config};
    use crate::config::ClashMode;
    use serde_yaml_ng::Mapping;

    #[test]
    fn finalizers_reassert_runtime_state_after_merge_reapply() {
        use super::{finalize_runtime_config, reapply_merge_layers};
        use crate::config::runtime::IRuntime;

        let base: serde_yaml_ng::Mapping = serde_yaml_ng::from_str(
            r#"
allow-lan: true
proxies:
  - name: "alive-node"
    type: ss
proxy-groups:
  - name: "manual"
    type: select
    proxies:
      - "alive-node"
      - "ghost-node"
  - name: "Direct"
    type: select
    proxies:
      - "DIRECT"
tun:
  enable: false
  stack: mixed
rules:
  - MATCH,DIRECT
"#,
        )
        .expect("base yaml");
        let merge: serde_yaml_ng::Mapping = serde_yaml_ng::from_str(
            r#"
allow-lan: false
mode: global
rules:
  - DOMAIN,example.com,PROXY
tun:
  enable: true
  strict-route: true
"#,
        )
        .expect("merge yaml");
        let prev_runtime: serde_yaml_ng::Mapping = serde_yaml_ng::from_str(
            r#"
allow-lan: true
tun:
  strict-route: false
"#,
        )
        .expect("runtime yaml");

        let mut merged = reapply_merge_layers(base, &[Some(merge)]);
        let tun = merged.get("tun").and_then(|v| v.as_mapping()).expect("tun mapping");
        assert_eq!(
            tun.get("enable").and_then(|v| v.as_bool()),
            Some(true),
            "merge layer overwrites tun.enable before use_tun"
        );
        assert_eq!(merged.get("allow-lan").and_then(|v| v.as_bool()), Some(false));

        IRuntime::restore_runtime_patch_after_merge(Some(&prev_runtime), &mut merged);
        assert_eq!(merged.get("allow-lan").and_then(|v| v.as_bool()), Some(true));

        let config = finalize_runtime_config(merged, false, ClashMode::Direct);
        let tun = config.get("tun").and_then(|v| v.as_mapping()).expect("tun mapping");
        assert_eq!(tun.get("enable").and_then(|v| v.as_bool()), Some(false));
        assert_eq!(tun.get("strict-route").and_then(|v| v.as_bool()), Some(false));
        assert_eq!(config.get("allow-lan").and_then(|v| v.as_bool()), Some(true));

        assert_eq!(config.get("mode").and_then(|v| v.as_str()), Some("rule"));
        let rules = config.get("rules").and_then(|v| v.as_sequence()).expect("rules");
        assert!(!rules.iter().any(|r| r.as_str() == Some("DOMAIN,example.com,PROXY")));
        assert!(rules.iter().any(|r| r.as_str() == Some("MATCH,Direct")));

        let manual_proxies = config
            .get("proxy-groups")
            .and_then(|v| v.as_sequence())
            .and_then(|groups| {
                groups
                    .iter()
                    .find(|group| group.get("name").and_then(serde_yaml_ng::Value::as_str) == Some("manual"))
            })
            .and_then(|group| group.get("proxies"))
            .and_then(|v| v.as_sequence())
            .expect("manual proxies");
        assert!(manual_proxies.iter().any(|p| p.as_str() == Some("alive-node")));
        assert!(!manual_proxies.iter().any(|p| p.as_str() == Some("ghost-node")));
    }

    #[test]
    fn rule_mode_overrides_leaked_global_mode_and_keeps_profile_rules() {
        let config: serde_yaml_ng::Mapping = serde_yaml_ng::from_str(
            r#"
mode: global
rules:
  - DOMAIN,example.com,PROXY
  - MATCH,Auto
"#,
        )
        .expect("yaml");
        let config = super::finalize_runtime_config(config, false, ClashMode::Rule);
        assert_eq!(config.get("mode").and_then(|v| v.as_str()), Some("rule"));
        let rules = config.get("rules").and_then(|v| v.as_sequence()).expect("rules");
        assert!(
            rules.iter().any(|r| r.as_str() == Some("DOMAIN,example.com,PROXY")),
            "switching UI back to rule must restore profile rules, not keep core GLOBAL",
        );
        assert!(
            !rules.iter().all(|r| r.as_str() == Some("MATCH,Auto")),
            "rule mode must not collapse to the global MATCH,Auto override",
        );
    }

    #[test]
    fn global_mode_keeps_rule_providers_for_hot_swap_back_to_rule() {
        let config: serde_yaml_ng::Mapping = serde_yaml_ng::from_str(
            r#"
mode: rule
proxy-groups:
  - name: "Auto"
    type: select
    proxies:
      - "DIRECT"
rule-providers:
  ads:
    type: http
    behavior: domain
    url: https://example.com/ads.mrs
    path: ./ruleset/ads.mrs
rules:
  - RULE-SET,ads,REJECT
  - MATCH,PROXY
"#,
        )
        .expect("yaml");
        let global = super::finalize_runtime_config(config.clone(), false, ClashMode::Global);
        assert_eq!(global.get("mode").and_then(|v| v.as_str()), Some("rule"));
        assert!(
            global.get("rule-providers").and_then(|v| v.as_mapping()).is_some(),
            "global override must not drop rule-providers; rule mode hot-swap reuses them",
        );
        let global_rules = global.get("rules").and_then(|v| v.as_sequence()).expect("global rules");
        assert_eq!(global_rules.len(), 1);
        assert_eq!(global_rules[0].as_str(), Some("MATCH,Auto"));

        let rule = super::finalize_runtime_config(config, false, ClashMode::Rule);
        let rule_rows = rule
            .get("rules")
            .and_then(|v| v.as_sequence())
            .expect("rule mode rules");
        assert!(
            rule_rows.iter().any(|row| row.as_str() == Some("RULE-SET,ads,REJECT")),
            "switching back to rule must restore RULE-SET lines",
        );
    }

    #[test]
    fn script_mode_remains_script_and_keeps_profile_rules() {
        let config: serde_yaml_ng::Mapping = serde_yaml_ng::from_str(
            r#"
mode: rule
rules:
  - DOMAIN,example.com,PROXY
  - MATCH,Auto
"#,
        )
        .expect("yaml");
        let config = super::finalize_runtime_config(config, false, ClashMode::Script);
        assert_eq!(config.get("mode").and_then(|value| value.as_str()), Some("script"));
        let rules = config
            .get("rules")
            .and_then(|value| value.as_sequence())
            .expect("rules");
        assert!(
            rules
                .iter()
                .any(|rule| rule.as_str() == Some("DOMAIN,example.com,PROXY"))
        );
    }

    #[test]
    fn offline_mode_overrides_rules_to_match_reject() {
        let config: Mapping = serde_yaml_ng::from_str(
            r#"
mode: rule
proxy-groups:
  - name: "Direct"
    type: select
    proxies:
      - "DIRECT"
dns:
  nameserver:
    - https://dns.alidns.com/dns-query
  nameserver-policy:
    "rule-set:google": https://1.1.1.1/dns-query#JP
  proxy-server-nameserver-policy:
    "rule-set:cn": https://dns.alidns.com/dns-query
rules:
  - DOMAIN,example.com,PROXY
  - MATCH,PROXY
"#,
        )
        .expect("yaml");
        let offline = finalize_runtime_config(config.clone(), false, ClashMode::Offline);
        assert_eq!(offline.get("mode").and_then(|v| v.as_str()), Some("rule"));
        let rules = offline.get("rules").and_then(|v| v.as_sequence()).expect("rules");
        assert_eq!(rules.len(), 1);
        assert_eq!(rules[0].as_str(), Some("MATCH,REJECT"));
        let offline_dns = offline.get("dns").and_then(|v| v.as_mapping()).expect("dns");
        assert!(offline_dns.get("nameserver-policy").is_none());
        assert!(offline_dns.get("proxy-server-nameserver-policy").is_none());
        assert!(offline_dns.get("nameserver").is_some());

        let direct = finalize_runtime_config(config, false, ClashMode::Direct);
        let direct_dns = direct.get("dns").and_then(|v| v.as_mapping()).expect("dns");
        assert!(direct_dns.get("nameserver-policy").is_none());
        assert!(direct_dns.get("proxy-server-nameserver-policy").is_none());
    }

    #[test]
    fn remove_missing_proxies_from_groups() {
        let config_str = r#"
proxies:
  - name: "alive-node"
    type: ss
proxy-groups:
  - name: "manual"
    type: select
    proxies:
      - "alive-node"
      - "missing-node"
      - "DIRECT"
  - name: "nested"
    type: select
    proxies:
      - "manual"
      - "ghost"
"#;

        let mut config: serde_yaml_ng::Mapping =
            serde_yaml_ng::from_str(config_str).expect("Failed to parse test yaml");
        config = cleanup_proxy_groups(config);

        let groups = config
            .get("proxy-groups")
            .and_then(|v| v.as_sequence())
            .cloned()
            .expect("proxy-groups should be a sequence");

        let manual_group = groups
            .iter()
            .find(|group| group.get("name").and_then(serde_yaml_ng::Value::as_str) == Some("manual"))
            .and_then(|group| group.as_mapping())
            .expect("manual group should exist");

        let manual_proxies = manual_group
            .get("proxies")
            .and_then(|v| v.as_sequence())
            .expect("manual proxies should be a sequence");

        assert_eq!(manual_proxies.len(), 2);
        assert!(manual_proxies.iter().any(|p| p.as_str() == Some("alive-node")));
        assert!(manual_proxies.iter().any(|p| p.as_str() == Some("DIRECT")));

        let nested_group = groups
            .iter()
            .find(|group| group.get("name").and_then(serde_yaml_ng::Value::as_str) == Some("nested"))
            .and_then(|group| group.as_mapping())
            .expect("nested group should exist");

        let nested_proxies = nested_group
            .get("proxies")
            .and_then(|v| v.as_sequence())
            .expect("nested proxies should be a sequence");

        assert_eq!(nested_proxies.len(), 1);
        assert_eq!(nested_proxies[0].as_str(), Some("manual"));
    }

    #[test]
    fn keep_provider_backed_groups_intact() {
        let config_str = r#"
proxy-providers:
  providerA:
    type: http
    url: https://example.com
    path: ./providerA.yaml
proxies: []
proxy-groups:
  - name: "manual"
    type: select
    use:
      - "providerA"
      - "ghostProvider"
    proxies:
      - "dynamic-node"
      - "DIRECT"
"#;

        let mut config: serde_yaml_ng::Mapping =
            serde_yaml_ng::from_str(config_str).expect("Failed to parse test yaml");
        config = cleanup_proxy_groups(config);

        let groups = config
            .get("proxy-groups")
            .and_then(|v| v.as_sequence())
            .cloned()
            .expect("proxy-groups should be a sequence");

        let manual_group = groups
            .iter()
            .find(|group| group.get("name").and_then(serde_yaml_ng::Value::as_str) == Some("manual"))
            .and_then(|group| group.as_mapping())
            .expect("manual group should exist");

        let uses = manual_group
            .get("use")
            .and_then(|v| v.as_sequence())
            .expect("use should be a sequence");
        assert_eq!(uses.len(), 1);
        assert_eq!(uses[0].as_str(), Some("providerA"));

        let proxies = manual_group
            .get("proxies")
            .and_then(|v| v.as_sequence())
            .expect("proxies should be a sequence");
        assert_eq!(proxies.len(), 2);
        assert!(proxies.iter().any(|p| p.as_str() == Some("dynamic-node")));
        assert!(proxies.iter().any(|p| p.as_str() == Some("DIRECT")));
    }

    #[test]
    fn prune_invalid_provider_and_proxies_without_provider() {
        let config_str = r#"
proxy-groups:
  - name: "manual"
    type: select
    use:
      - "ghost-provider"
    proxies:
      - "ghost-node"
      - "DIRECT"
"#;

        let mut config: serde_yaml_ng::Mapping =
            serde_yaml_ng::from_str(config_str).expect("Failed to parse test yaml");
        config = cleanup_proxy_groups(config);

        let groups = config
            .get("proxy-groups")
            .and_then(|v| v.as_sequence())
            .cloned()
            .expect("proxy-groups should be a sequence");

        let manual_group = groups
            .iter()
            .find(|group| group.get("name").and_then(serde_yaml_ng::Value::as_str) == Some("manual"))
            .and_then(|group| group.as_mapping())
            .expect("manual group should exist");

        let uses = manual_group
            .get("use")
            .and_then(|v| v.as_sequence())
            .expect("use should be a sequence");
        assert_eq!(uses.len(), 0);

        let proxies = manual_group
            .get("proxies")
            .and_then(|v| v.as_sequence())
            .expect("proxies should be a sequence");
        assert_eq!(proxies.len(), 1);
        assert_eq!(proxies[0].as_str(), Some("DIRECT"));
    }

    #[test]
    fn proxy_ads_disable_removes_rule_and_strips_nameserver_policy() {
        let yaml = r#"
proxy-ads-block: false
rules:
  - GEOIP,CN,DIRECT
  - RULE-SET,trackerslist,REJECT
  - RULE-SET,ads,REJECT
  - MATCH,PROXY
dns:
  nameserver-policy:
    "rule-set:private": https://1.1.1.1/dns-query
    "rule-set:trackerslist": rcode://success
    "rule-set:ads": rcode://success
    "rule-set:cn": https://dns.alidns.com/dns-query
"#;
        let config: serde_yaml_ng::Mapping = serde_yaml_ng::from_str(yaml).expect("yaml");
        let config = super::apply_proxy_ads_block(config);

        let rules = config.get("rules").and_then(|v| v.as_sequence()).expect("rules");
        assert_eq!(rules.len(), 3);
        assert_eq!(rules[2].as_str(), Some("MATCH,PROXY"));
        assert!(
            !rules
                .iter()
                .any(|r| r.as_str().map(|s| s.trim()) == Some("RULE-SET,ads,REJECT"))
        );

        let policy = config
            .get("dns")
            .and_then(|d| d.as_mapping())
            .and_then(|d| d.get(&serde_yaml_ng::Value::from("nameserver-policy")))
            .and_then(|p| p.as_mapping())
            .expect("policy");
        assert!(!policy.iter().any(|(k, _)| k.as_str() == Some("rule-set:ads")));

        assert_eq!(
            config
                .get(crate::constants::proxy_ads::RULE_INDEX_KEY)
                .and_then(|v| v.as_i64()),
            Some(2)
        );
        assert!(
            config
                .get(crate::constants::proxy_ads::NS_POLICY_VALUE_SNAPSHOT_KEY)
                .is_none()
        );
    }

    #[test]
    fn proxy_ads_enable_restores_rule_without_nameserver_policy() {
        let yaml = r#"
proxy-ads-block: true
rule-providers:
  ads:
    type: http
rules:
  - GEOIP,CN,DIRECT
  - RULE-SET,trackerslist,REJECT
  - MATCH,PROXY
dns:
  nameserver-policy:
    "rule-set:private": https://1.1.1.1/dns-query
    "rule-set:trackerslist": rcode://success
    "rule-set:cn": https://dns.alidns.com/dns-query
"#;
        let mut config: serde_yaml_ng::Mapping = serde_yaml_ng::from_str(yaml).expect("yaml");
        config.insert(
            serde_yaml_ng::Value::from(crate::constants::proxy_ads::RULE_INDEX_KEY),
            serde_yaml_ng::Value::Number(serde_yaml_ng::Number::from(2_i64)),
        );

        let config = super::apply_proxy_ads_block(config);

        let rules = config.get("rules").and_then(|v| v.as_sequence()).expect("rules");
        assert_eq!(rules.len(), 4);
        assert_eq!(rules[2].as_str(), Some("RULE-SET,ads,REJECT"));
        assert_eq!(rules[3].as_str(), Some("MATCH,PROXY"));

        let keys: Vec<_> = config
            .get("dns")
            .and_then(|d| d.as_mapping())
            .and_then(|d| d.get(&serde_yaml_ng::Value::from("nameserver-policy")))
            .and_then(|p| p.as_mapping())
            .expect("policy")
            .iter()
            .filter_map(|(k, _)| k.as_str())
            .collect();
        assert_eq!(keys, vec!["rule-set:private", "rule-set:trackerslist", "rule-set:cn",]);
    }

    #[test]
    fn proxy_ads_enable_skips_insert_when_ads_provider_missing() {
        let yaml = r#"
proxy-ads-block: true
rules:
  - RULE-SET,google,Google
  - MATCH,PROXY
"#;
        let mut config: serde_yaml_ng::Mapping = serde_yaml_ng::from_str(yaml).expect("yaml");
        config.insert(
            serde_yaml_ng::Value::from(crate::constants::proxy_ads::RULE_INDEX_KEY),
            serde_yaml_ng::Value::Number(serde_yaml_ng::Number::from(0_i64)),
        );
        let config = super::apply_proxy_ads_block(config);
        let rules = config.get("rules").and_then(|v| v.as_sequence()).expect("rules");
        assert_eq!(rules.len(), 2);
        assert!(!rules.iter().any(|r| r.as_str() == Some("RULE-SET,ads,REJECT")));
        assert!(config.get(crate::constants::proxy_ads::RULE_INDEX_KEY).is_none());
    }

    #[test]
    fn default_ads_insert_index_prefers_after_c_wl_dir_and_before_google() {
        let after_wl: Vec<serde_yaml_ng::Value> = vec![
            "RULE-SET,privateip,Direct,no-resolve".into(),
            "RULE-SET,c-wl-dir,Direct".into(),
            "RULE-SET,google,Google".into(),
            "RULE-SET,trackerslist,Direct".into(),
            "MATCH,Final".into(),
        ];
        assert_eq!(super::default_ads_rule_insert_index(&after_wl), 2);

        let before_google: Vec<serde_yaml_ng::Value> = vec![
            "AND,((NETWORK,UDP),(DST-PORT,443),(RULE-SET,google)),REJECT".into(),
            "RULE-SET,google,Google".into(),
            "RULE-SET,trackerslist,Direct".into(),
            "MATCH,Final".into(),
        ];
        assert_eq!(super::default_ads_rule_insert_index(&before_google), 0);
    }

    #[test]
    fn direct_mode_switches_nameserver_to_direct_and_global_keeps_original() {
        let yaml = r#"
mode: rule
proxy-groups:
  - name: "Auto"
    type: select
    proxies:
      - "DIRECT"
  - name: "Direct"
    type: select
    proxies:
      - "DIRECT"
dns:
  nameserver:
    - https://1.1.1.1/dns-query
  direct-nameserver:
    - https://223.5.5.5/dns-query
  fallback:
    - https://8.8.8.8/dns-query
  nameserver-policy:
    "rule-set:cn": https://223.5.5.5/dns-query#DIRECT
rules:
  - MATCH,Auto
"#;
        let config: Mapping = serde_yaml_ng::from_str(yaml).expect("yaml");

        let direct = finalize_runtime_config(config.clone(), false, ClashMode::Direct);
        let direct_dns = direct.get("dns").and_then(|v| v.as_mapping()).expect("dns");
        let direct_ns = direct_dns.get("nameserver").and_then(|v| v.as_sequence()).expect("ns");
        assert_eq!(direct_ns.len(), 1);
        assert_eq!(direct_ns[0].as_str(), Some("https://223.5.5.5/dns-query"));
        assert!(direct_dns.get("fallback").is_none());

        let global = finalize_runtime_config(config, false, ClashMode::Global);
        let global_dns = global.get("dns").and_then(|v| v.as_mapping()).expect("dns");
        let global_ns = global_dns.get("nameserver").and_then(|v| v.as_sequence()).expect("ns");
        assert_eq!(global_ns.len(), 1);
        assert_eq!(global_ns[0].as_str(), Some("https://1.1.1.1/dns-query"));
        assert!(global_dns.get("fallback").is_some());
    }

    #[test]
    fn reapply_merge_layers_preserves_migrated_dns_filter_and_policy() {
        use super::reapply_merge_layers;

        let base: Mapping = serde_yaml_ng::from_str(
            r#"
allow-lan: true
dns:
  fake-ip-filter:
    - RULE-SET,private,real-ip
    - DOMAIN-KEYWORD,steamcloud,real-ip
  nameserver-policy:
    "rule-set:cn": https://223.5.5.5/dns-query#DIRECT
"#,
        )
        .expect("base");
        let merge: Mapping = serde_yaml_ng::from_str(
            r#"
allow-lan: false
dns:
  Fake-Ip-Filter:
    - RULE-SET,fakeip-filter,real-ip
    - RULE-SET,c-real-ip-kw,real-ip
  Nameserver-Policy:
    "rule-set:cn,fakeip-filter": https://223.5.5.5/dns-query#DIRECT
  default-nameserver:
    - tls://223.5.5.5:853
"#,
        )
        .expect("merge");

        let merged = reapply_merge_layers(base, &[Some(merge)]);
        assert_eq!(merged.get("allow-lan").and_then(|v| v.as_bool()), Some(false));
        let dns = merged.get("dns").and_then(|v| v.as_mapping()).expect("dns");
        let filter = dns.get("fake-ip-filter").and_then(|v| v.as_sequence()).expect("filter");
        assert_eq!(filter[0].as_str(), Some("RULE-SET,private,real-ip"));
        assert_eq!(filter[1].as_str(), Some("DOMAIN-KEYWORD,steamcloud,real-ip"));
        let policy = dns.get("nameserver-policy").and_then(|v| v.as_mapping()).expect("policy");
        assert!(policy.contains_key(serde_yaml_ng::Value::from("rule-set:cn")));
        assert!(!policy.contains_key(serde_yaml_ng::Value::from("rule-set:cn,fakeip-filter")));
        assert!(dns.contains_key(serde_yaml_ng::Value::from("default-nameserver")));
    }
}
