use crate::{constants::files::UI_PREFERENCES, utils::dirs};
use anyhow::Result;
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
};
use tokio::{fs, sync::Mutex};

const GROUP_SUBSCRIPTION_ALL_SENTINEL: &str = "__all__";
static UI_PREFS_LOCK: Mutex<()> = Mutex::const_new(());
static UI_PREFS_TMP_SEQ: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GroupRegionFilterRule {
    pub mode: String,
    #[serde(default)]
    pub flags: Vec<String>,
}

#[derive(Debug, Default, Serialize, Deserialize)]
pub struct UiPreferences {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub connection_table_order: Option<Vec<String>>,
    /// 仅记录隐藏列（field -> false），与前端 VisibilityState 一致
    #[serde(skip_serializing_if = "Option::is_none")]
    pub connection_table_visibility: Option<HashMap<String, bool>>,
    /// 按策略组记录订阅勾选状态（groupName -> { profileUid -> false } 或 { "__all__" -> true }）
    #[serde(skip_serializing_if = "Option::is_none")]
    pub group_subscription_inclusion: Option<HashMap<String, HashMap<String, bool>>>,
    /// 按策略组记录国家/地区过滤规则（groupName -> { mode: "all" | "allow" | "exclude", flags: [...] }）
    #[serde(skip_serializing_if = "Option::is_none")]
    pub group_region_filter: Option<HashMap<String, GroupRegionFilterRule>>,
}

#[derive(Debug, Default, Serialize, Deserialize)]
pub struct ConnectionTableUiState {
    pub order: Option<Vec<String>>,
    pub visibility: Option<HashMap<String, bool>>,
}

fn ui_preferences_path() -> Result<PathBuf> {
    Ok(dirs::app_home_dir()?.join(UI_PREFERENCES))
}

fn prefs_has_data(prefs: &UiPreferences) -> bool {
    prefs.connection_table_order.as_ref().is_some_and(|o| !o.is_empty())
        || prefs
            .connection_table_visibility
            .as_ref()
            .is_some_and(|v| !v.is_empty())
        || prefs
            .group_subscription_inclusion
            .as_ref()
            .is_some_and(|m| !m.is_empty())
        || prefs.group_region_filter.as_ref().is_some_and(|m| !m.is_empty())
}

async fn read_ui_preferences(path: &Path) -> Result<UiPreferences> {
    if !path.exists() {
        return Ok(UiPreferences::default());
    }
    let text = fs::read_to_string(path).await?;
    Ok(serde_json::from_str(&text).unwrap_or_default())
}

async fn write_ui_preferences(path: &Path, prefs: &UiPreferences) -> Result<()> {
    if !prefs_has_data(prefs) {
        if path.exists() {
            fs::remove_file(path).await.ok();
        }
        return Ok(());
    }
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).await?;
    }
    let text = serde_json::to_string_pretty(prefs)?;
    let seq = UI_PREFS_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("ui-preferences.json");
    let tmp_path = path.with_file_name(format!(".{file_name}.{}.{}.tmp", std::process::id(), seq));
    fs::write(&tmp_path, text.as_bytes()).await?;
    if let Err(err) = fs::rename(&tmp_path, path).await {
        let _ = fs::remove_file(&tmp_path).await;
        return Err(err.into());
    }
    Ok(())
}

async fn save_connection_table_ui_at(
    path: &Path,
    order: Vec<String>,
    visibility: HashMap<String, bool>,
) -> Result<()> {
    let _guard = UI_PREFS_LOCK.lock().await;
    let mut prefs = read_ui_preferences(path).await?;
    prefs.connection_table_order = if order.is_empty() { None } else { Some(order) };
    prefs.connection_table_visibility = if visibility.is_empty() { None } else { Some(visibility) };
    write_ui_preferences(path, &prefs).await
}

pub async fn save_connection_table_ui(order: Vec<String>, visibility: HashMap<String, bool>) -> Result<()> {
    let path = ui_preferences_path()?;
    save_connection_table_ui_at(&path, order, visibility).await
}

pub async fn get_connection_table_ui() -> Result<ConnectionTableUiState> {
    let _guard = UI_PREFS_LOCK.lock().await;
    let path = ui_preferences_path()?;
    let prefs = read_ui_preferences(&path).await?;
    Ok(ConnectionTableUiState {
        order: prefs.connection_table_order.filter(|order| !order.is_empty()),
        visibility: prefs.connection_table_visibility,
    })
}

fn clean_group_subscription_inclusion(
    inclusion: HashMap<String, HashMap<String, bool>>,
) -> HashMap<String, HashMap<String, bool>> {
    inclusion
        .into_iter()
        .filter_map(|(group, subs)| {
            let trimmed_group = group.trim().to_string();
            if trimmed_group.is_empty() {
                return None;
            }
            let entries: HashMap<String, bool> = subs
                .into_iter()
                .filter_map(|(uid, included)| {
                    let trimmed_uid = uid.trim();
                    if trimmed_uid.is_empty() {
                        return None;
                    }
                    if !included || (trimmed_uid == GROUP_SUBSCRIPTION_ALL_SENTINEL && included) {
                        Some((trimmed_uid.to_string(), included))
                    } else {
                        None
                    }
                })
                .collect();
            if entries.is_empty() {
                None
            } else {
                Some((trimmed_group, entries))
            }
        })
        .collect()
}

fn clean_group_region_filter(
    filter: HashMap<String, GroupRegionFilterRule>,
) -> HashMap<String, GroupRegionFilterRule> {
    filter
        .into_iter()
        .filter_map(|(group, rule)| {
            let trimmed_group = group.trim().to_string();
            if trimmed_group.is_empty() {
                return None;
            }
            let mode = rule.mode.trim().to_ascii_lowercase();
            let mut seen = HashSet::new();
            let flags: Vec<String> = rule
                .flags
                .into_iter()
                .filter_map(|f| {
                    let trimmed = f.trim().to_string();
                    if trimmed.is_empty() || !seen.insert(trimmed.clone()) {
                        None
                    } else {
                        Some(trimmed)
                    }
                })
                .collect();
            match mode.as_str() {
                "all" => Some((
                    trimmed_group,
                    GroupRegionFilterRule {
                        mode: "all".to_string(),
                        flags: Vec::new(),
                    },
                )),
                "allow" => {
                    if flags.is_empty() {
                        None
                    } else {
                        Some((
                            trimmed_group,
                            GroupRegionFilterRule {
                                mode: "allow".to_string(),
                                flags,
                            },
                        ))
                    }
                }
                "exclude" => {
                    if flags.is_empty() {
                        Some((
                            trimmed_group,
                            GroupRegionFilterRule {
                                mode: "all".to_string(),
                                flags: Vec::new(),
                            },
                        ))
                    } else {
                        Some((
                            trimmed_group,
                            GroupRegionFilterRule {
                                mode: "exclude".to_string(),
                                flags,
                            },
                        ))
                    }
                }
                _ => None,
            }
        })
        .collect()
}

async fn save_group_subscription_inclusion_at(
    path: &Path,
    inclusion: HashMap<String, HashMap<String, bool>>,
) -> Result<()> {
    let cleaned = clean_group_subscription_inclusion(inclusion);
    let _guard = UI_PREFS_LOCK.lock().await;
    let mut prefs = read_ui_preferences(path).await?;
    prefs.group_subscription_inclusion = if cleaned.is_empty() { None } else { Some(cleaned) };
    write_ui_preferences(path, &prefs).await
}

pub async fn save_group_subscription_inclusion(inclusion: HashMap<String, HashMap<String, bool>>) -> Result<()> {
    let path = ui_preferences_path()?;
    save_group_subscription_inclusion_at(&path, inclusion).await
}

pub async fn get_group_subscription_inclusion() -> Result<Option<HashMap<String, HashMap<String, bool>>>> {
    let _guard = UI_PREFS_LOCK.lock().await;
    let path = ui_preferences_path()?;
    let prefs = read_ui_preferences(&path).await?;
    Ok(prefs.group_subscription_inclusion)
}

async fn save_group_region_filter_at(
    path: &Path,
    filter: HashMap<String, GroupRegionFilterRule>,
) -> Result<()> {
    let cleaned = clean_group_region_filter(filter);
    let _guard = UI_PREFS_LOCK.lock().await;
    let mut prefs = read_ui_preferences(path).await?;
    prefs.group_region_filter = if cleaned.is_empty() { None } else { Some(cleaned) };
    write_ui_preferences(path, &prefs).await
}

pub async fn save_group_region_filter(filter: HashMap<String, GroupRegionFilterRule>) -> Result<()> {
    let path = ui_preferences_path()?;
    save_group_region_filter_at(&path, filter).await
}

pub async fn get_group_region_filter() -> Result<Option<HashMap<String, GroupRegionFilterRule>>> {
    let _guard = UI_PREFS_LOCK.lock().await;
    let path = ui_preferences_path()?;
    let prefs = read_ui_preferences(&path).await?;
    Ok(prefs.group_region_filter)
}

pub async fn ui_preferences_backup_path() -> Result<Option<PathBuf>> {
    let path = ui_preferences_path()?;
    if path.exists() { Ok(Some(path)) } else { Ok(None) }
}

pub async fn ensure_ui_preferences_in_backup(
    zip: &mut zip::ZipWriter<std::fs::File>,
    options: zip::write::SimpleFileOptions,
) -> Result<()> {
    use std::io::Write as _;

    let Some(path) = ui_preferences_backup_path().await? else {
        return Ok(());
    };
    zip.start_file(UI_PREFERENCES, options)?;
    zip.write_all(&fs::read(&path).await?)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn group_region_filter_round_trip_and_backward_compat() {
        // Old JSON without group_region_filter deserializes cleanly
        let legacy_json = r#"{"group_subscription_inclusion":{"Google":{"sub_a":false}}}"#;
        let parsed: UiPreferences = serde_json::from_str(legacy_json).expect("legacy json should parse");
        assert!(parsed.group_region_filter.is_none());
        assert!(prefs_has_data(&parsed));

        let mut raw_filter = HashMap::new();
        raw_filter.insert(
            " Google ".to_string(),
            GroupRegionFilterRule {
                mode: "ALLOW".to_string(),
                flags: vec!["🇯🇵".to_string(), " 🇯🇵 ".to_string(), "🇹🇼".to_string(), "".to_string()],
            },
        );
        raw_filter.insert(
            "Download-Auto".to_string(),
            GroupRegionFilterRule {
                mode: "all".to_string(),
                flags: vec!["🇨🇳".to_string()],
            },
        );
        raw_filter.insert(
            "InvalidEmptyAllow".to_string(),
            GroupRegionFilterRule {
                mode: "allow".to_string(),
                flags: vec![],
            },
        );
        raw_filter.insert(
            "InvalidMode".to_string(),
            GroupRegionFilterRule {
                mode: "bogus".to_string(),
                flags: vec!["🇺🇸".to_string()],
            },
        );

        let cleaned = clean_group_region_filter(raw_filter);
        assert_eq!(
            cleaned.get("Google"),
            Some(&GroupRegionFilterRule {
                mode: "allow".to_string(),
                flags: vec!["🇯🇵".to_string(), "🇹🇼".to_string()],
            })
        );
        assert_eq!(
            cleaned.get("Download-Auto"),
            Some(&GroupRegionFilterRule {
                mode: "all".to_string(),
                flags: Vec::new(),
            })
        );
        assert!(!cleaned.contains_key("InvalidEmptyAllow"));
        assert!(!cleaned.contains_key("InvalidMode"));

        let prefs = UiPreferences {
            group_region_filter: Some(cleaned.clone()),
            ..Default::default()
        };
        assert!(prefs_has_data(&prefs));
        let serialized = serde_json::to_string(&prefs).expect("serialize");
        let deserialized: UiPreferences = serde_json::from_str(&serialized).expect("deserialize");
        assert_eq!(deserialized.group_region_filter, Some(cleaned));
    }

    #[test]
    fn group_subscription_inclusion_preserves_all_sentinel_and_exclusions() {
        let mut raw = HashMap::new();
        let mut dl_rules = HashMap::new();
        dl_rules.insert("__all__".to_string(), true);
        dl_rules.insert("sub_other".to_string(), true);
        raw.insert("Download-Auto".to_string(), dl_rules);

        let mut google_rules = HashMap::new();
        google_rules.insert("sub_b".to_string(), false);
        google_rules.insert("sub_a".to_string(), true);
        raw.insert("Google".to_string(), google_rules);

        let cleaned = clean_group_subscription_inclusion(raw);
        let dl = cleaned.get("Download-Auto").expect("Download-Auto preserved");
        assert_eq!(dl.get("__all__"), Some(&true));
        assert!(!dl.contains_key("sub_other"));

        let g = cleaned.get("Google").expect("Google preserved");
        assert_eq!(g.get("sub_b"), Some(&false));
        assert!(!g.contains_key("sub_a"));
    }

    #[tokio::test]
    async fn concurrent_saves_preserve_all_fields_without_corruption() {
        let dir = std::env::temp_dir().join(format!("ui_prefs_concurrent_{}", std::process::id()));
        fs::create_dir_all(&dir).await.expect("mkdir");
        let path = dir.join("ui-preferences.json");

        let mut vis = HashMap::new();
        vis.insert("host".to_string(), false);
        let mut sub = HashMap::new();
        let mut sub_inner = HashMap::new();
        sub_inner.insert("sub_1".to_string(), false);
        sub.insert("Google".to_string(), sub_inner);
        let mut reg = HashMap::new();
        reg.insert(
            "Google".to_string(),
            GroupRegionFilterRule {
                mode: "exclude".to_string(),
                flags: vec!["🇨🇳".to_string()],
            },
        );

        let (r1, r2, r3) = tokio::join!(
            save_connection_table_ui_at(&path, vec!["host".to_string()], vis),
            save_group_subscription_inclusion_at(&path, sub),
            save_group_region_filter_at(&path, reg),
        );
        r1.expect("table save");
        r2.expect("sub save");
        r3.expect("region save");

        let text = fs::read_to_string(&path).await.expect("read json");
        let parsed: UiPreferences = serde_json::from_str(&text).expect("valid json");
        assert!(parsed.connection_table_order.is_some());
        assert!(parsed.group_subscription_inclusion.is_some());
        assert!(parsed.group_region_filter.is_some());
        let _ = fs::remove_dir_all(&dir).await;
    }
}
