use super::{
    PrfOption,
    prfitem::{MAX_UPDATE_INTERVAL_MINUTES, PrfItem},
};
use crate::utils::{
    dirs::{self, PathBufExec as _},
    help,
};
use anyhow::{Context as _, Result, bail};
use clash_verge_logging::{Type, logging};
use serde::{Deserialize, Serialize};
use serde_yaml_ng::Mapping;
use smartstring::alias::String;
use tokio::fs;

/// Define the `profiles.yaml` schema
#[derive(Default, Debug, Clone, Deserialize, Serialize)]
pub struct IProfiles {
    /// same as PrfConfig.current
    pub current: Option<String>,

    /// profile list
    pub items: Option<Vec<PrfItem>>,
}

pub struct IProfilePreview<'a> {
    pub uid: &'a String,
    pub name: &'a String,
    pub is_current: bool,
}

/// 清理结果
#[derive(Debug, Clone)]
pub struct CleanupResult {
    pub total_files: usize,
    pub deleted_files: usize,
    pub failed_deletions: usize,
}

macro_rules! patch {
    ($lv: expr, $rv: expr, $key: tt) => {
        if ($rv.$key).is_some() {
            $lv.$key = $rv.$key.to_owned();
        }
    };
}

impl IProfiles {
    // Helper to find and remove an item by uid from the items vec, returning its file name (if any).
    fn take_item_file_by_uid(items: &mut Vec<PrfItem>, target_uid: Option<String>) -> Option<String> {
        for (i, _) in items.iter().enumerate() {
            if items[i].uid == target_uid {
                return items.remove(i).file;
            }
        }
        None
    }

    pub async fn new() -> Self {
        let path = match dirs::profiles_path() {
            Ok(p) => p,
            Err(err) => {
                logging!(error, Type::Config, "{err}");
                return Self::default();
            }
        };

        match help::read_yaml::<Self>(&path).await {
            Ok(mut profiles) => {
                let items = profiles.items.get_or_insert_with(Vec::new);
                for item in items.iter_mut() {
                    if item.uid.is_none() {
                        item.uid = Some(help::get_uid("d").into());
                    }
                }
                let sanitized = Self::sanitize_absurd_update_intervals(items);
                if sanitized > 0
                    && let Err(err) = profiles.save_file().await
                {
                    logging!(warn, Type::Config, "Failed to persist sanitized profiles.yaml: {err}");
                }
                profiles
            }
            Err(err) => {
                logging!(error, Type::Config, "{err}");
                Self::default()
            }
        }
    }

    pub(crate) fn sanitize_absurd_update_intervals(items: &mut [PrfItem]) -> usize {
        let mut sanitized = 0usize;
        for item in items.iter_mut() {
            let Some(opt) = item.option.as_mut() else {
                continue;
            };
            if let Some(interval) = opt.update_interval
                && interval > MAX_UPDATE_INTERVAL_MINUTES
            {
                logging!(
                    warn,
                    Type::Config,
                    "Sanitizing absurd update_interval for uid={}: {}min -> None",
                    item.uid.as_deref().unwrap_or("<unknown>"),
                    interval
                );
                opt.update_interval = None;
                sanitized += 1;
            }
        }
        sanitized
    }

    pub async fn save_file(&self) -> Result<()> {
        help::save_yaml(&dirs::profiles_path()?, self, Some("# Profiles Config for Clash Verge")).await
    }

    /// 只修改current，valid和chain
    pub fn patch_config(&mut self, patch: &Self) {
        if self.items.is_none() {
            self.items = Some(vec![]);
        }

        if let Some(current) = &patch.current
            && let Some(items) = self.items.as_ref()
        {
            let some_uid = Some(current);
            if items.iter().any(|e| e.uid.as_ref() == some_uid) {
                self.current = some_uid.cloned();
            }
        }
    }

    pub const fn get_current(&self) -> Option<&String> {
        self.current.as_ref()
    }

    /// get items ref
    pub const fn get_items(&self) -> Option<&Vec<PrfItem>> {
        self.items.as_ref()
    }

    /// find the item by the uid
    pub fn get_item(&self, uid: impl AsRef<str>) -> Result<&PrfItem> {
        let uid_str = uid.as_ref();

        if let Some(items) = self.items.as_ref() {
            for each in items.iter() {
                if let Some(uid_val) = &each.uid
                    && uid_val.as_str() == uid_str
                {
                    return Ok(each);
                }
            }
        }

        bail!("failed to get the profile item \"uid:{}\"", uid_str);
    }

    /// append new item
    /// if the file_data is some
    /// then should save the data to file
    pub async fn append_item(&mut self, item: &mut PrfItem) -> Result<()> {
        let uid = &item.uid;
        if uid.is_none() {
            bail!("the uid should not be null");
        }

        // save the file data
        // move the field value after save
        if let Some(file_data) = item.file_data.take() {
            if item.file.is_none() {
                bail!("the file should not be null");
            }

            let file = item
                .file
                .clone()
                .ok_or_else(|| anyhow::anyhow!("file field is required when file_data is provided"))?;
            let path = dirs::app_profiles_dir()?.join(file.as_str());

            fs::write(&path, file_data.as_bytes())
                .await
                .with_context(|| format!("failed to write to file \"{file}\""))?;
        }

        if self.current.is_none() && (item.itype == Some("remote".into()) || item.itype == Some("local".into())) {
            self.current = uid.to_owned();
        }

        if self.items.is_none() {
            self.items = Some(vec![]);
        }

        if let Some(items) = self.items.as_mut() {
            items.push(item.to_owned());
        }

        self.save_file().await
    }

    /// reorder items
    pub async fn reorder(&mut self, active_id: &String, over_id: &String) -> Result<()> {
        let mut items = self.items.take().unwrap_or_default();
        let mut old_index = None;
        let mut new_index = None;

        for (i, _) in items.iter().enumerate() {
            if items[i].uid.as_ref() == Some(active_id) {
                old_index = Some(i);
            }
            if items[i].uid.as_ref() == Some(over_id) {
                new_index = Some(i);
            }
        }

        let (old_idx, new_idx) = match (old_index, new_index) {
            (Some(old), Some(new)) => (old, new),
            _ => return Ok(()),
        };
        let item = items.remove(old_idx);
        items.insert(new_idx, item);
        self.items = Some(items);
        self.save_file().await
    }

    /// update the item value
    pub async fn patch_item(&mut self, uid: &String, item: &PrfItem) -> Result<()> {
        if let Some(file) = item.file.as_ref() {
            help::validate_single_filename(file.as_str())?;
        }
        let mut items = self.items.take().unwrap_or_default();

        for each in items.iter_mut() {
            if each.uid.as_ref() == Some(uid) {
                patch!(each, item, itype);
                patch!(each, item, name);
                patch!(each, item, desc);
                patch!(each, item, file);
                patch!(each, item, url);
                patch!(each, item, selected);
                patch!(each, item, extra);
                patch!(each, item, updated);
                patch!(each, item, option);
                // 仅当请求显式携带 home 时才更新，避免部分 patch（如只改 option）清空已保存的面板链接
                if item.home.is_some() {
                    each.home = item.home.as_ref().filter(|s| !s.is_empty()).cloned();
                }

                self.items = Some(items);
                return self.save_file().await;
            }
        }

        self.items = Some(items);
        bail!("failed to find the profile item \"uid:{uid}\"")
    }

    /// be used to update the remote item
    /// only patch `updated` `extra` `file_data`
    pub async fn update_item(&mut self, uid: &String, item: &mut PrfItem) -> Result<()> {
        if self.items.is_none() {
            self.items = Some(vec![]);
        }

        // find the item
        let _ = self.get_item(uid)?;

        if let Some(items) = self.items.as_mut() {
            let some_uid = Some(uid.clone());

            for each in items.iter_mut() {
                if each.uid == some_uid {
                    each.extra = item.extra;
                    each.updated = item.updated;
                    // 订阅响应未携带面板链接时保留用户手动设置的 home
                    if let Some(home) = item.home.as_ref().filter(|s| !s.is_empty()) {
                        each.home = Some(home.clone());
                    }
                    each.option = PrfOption::merge(each.option.as_ref(), item.option.as_ref());
                    // save the file data
                    // move the field value after save
                    if let Some(file_data) = item.file_data.take() {
                        let file = each.file.take();
                        let file =
                            file.unwrap_or_else(|| item.file.take().unwrap_or_else(|| format!("{}.yaml", &uid).into()));

                        // the file must exists
                        each.file = Some(file.clone());

                        let path = dirs::app_profiles_dir()?.join(file.as_str());

                        fs::write(&path, file_data.as_bytes())
                            .await
                            .with_context(|| format!("failed to write to file \"{file}\""))?;
                    }

                    break;
                }
            }
        }

        self.save_file().await
    }

    /// delete item
    /// if delete the current then return true
    pub async fn delete_item(&mut self, uid: &String) -> Result<bool> {
        let current = self.current.as_ref().unwrap_or(uid);
        let current = current.clone();
        let item = self.get_item(uid)?;
        let merge_uid = item.option.as_ref().and_then(|e| e.merge.clone());
        let script_uid = item.option.as_ref().and_then(|e| e.script.clone());
        let rules_uid = item.option.as_ref().and_then(|e| e.rules.clone());
        let proxies_uid = item.option.as_ref().and_then(|e| e.proxies.clone());
        let groups_uid = item.option.as_ref().and_then(|e| e.groups.clone());
        let mut items = self.items.take().unwrap_or_default();

        // remove the main item (if exists) and delete its file
        if let Some(file) = Self::take_item_file_by_uid(&mut items, Some(uid.clone())) {
            let _ = dirs::app_profiles_dir()?.join(file.as_str()).remove_if_exists().await;
        }

        // remove related extension items (merge, script, rules, proxies, groups)
        if let Some(file) = Self::take_item_file_by_uid(&mut items, merge_uid.clone()) {
            let _ = dirs::app_profiles_dir()?.join(file.as_str()).remove_if_exists().await;
        }
        if let Some(file) = Self::take_item_file_by_uid(&mut items, script_uid.clone()) {
            let _ = dirs::app_profiles_dir()?.join(file.as_str()).remove_if_exists().await;
        }
        if let Some(file) = Self::take_item_file_by_uid(&mut items, rules_uid.clone()) {
            let _ = dirs::app_profiles_dir()?.join(file.as_str()).remove_if_exists().await;
        }
        if let Some(file) = Self::take_item_file_by_uid(&mut items, proxies_uid.clone()) {
            let _ = dirs::app_profiles_dir()?.join(file.as_str()).remove_if_exists().await;
        }
        if let Some(file) = Self::take_item_file_by_uid(&mut items, groups_uid.clone()) {
            let _ = dirs::app_profiles_dir()?.join(file.as_str()).remove_if_exists().await;
        }
        // delete the original uid
        if current == *uid {
            self.current = None;
            let fallback_visible = items.iter().find(|item| {
                (item.itype == Some("remote".into()) || item.itype == Some("local".into()))
                    && !crate::cmd::runtime_yaml_publish::is_hidden_companion_or_backup(item)
            });
            let fallback_any = fallback_visible.or_else(|| {
                items
                    .iter()
                    .find(|item| item.itype == Some("remote".into()) || item.itype == Some("local".into()))
            });
            if let Some(item) = fallback_any {
                self.current = item.uid.clone();
            }
        }

        self.items = Some(items);
        self.save_file().await?;
        Ok(current == *uid)
    }

    /// 获取指定 uid 指向的订阅内容
    pub async fn mapping_by_uid(&self, uid: &str) -> Result<Mapping> {
        let Some(items) = self.items.as_ref() else {
            return Ok(Mapping::new());
        };
        if let Some(item) = items.iter().find(|e| e.uid.as_deref() == Some(uid)) {
            let file_path = match item.file.as_ref() {
                Some(file) => dirs::app_profiles_dir()?.join(file.as_str()),
                None => bail!("failed to get the file field"),
            };
            return help::read_mapping(&file_path).await;
        }
        bail!("failed to find the profile \"uid:{uid}\"");
    }

    /// 获取current指向的订阅内容
    pub async fn current_mapping(&self) -> Result<Mapping> {
        match self.current.as_ref() {
            Some(current) => self.mapping_by_uid(current.as_str()).await,
            None => Ok(Mapping::new()),
        }
    }

    /// 判断profile是否是current指向的
    pub fn is_current_profile_index(&self, index: &String) -> bool {
        self.current.as_ref() == Some(index)
    }

    /// 获取所有的profiles(uid，名称, 是否为 current)
    pub fn profiles_preview(&self) -> Option<Vec<IProfilePreview<'_>>> {
        self.items.as_ref().map(|items| {
            let current_item = self
                .current
                .as_ref()
                .and_then(|cur| items.iter().find(|item| item.uid.as_ref() == Some(cur)));
            let effective_current_uid = current_item.and_then(|cur| {
                if crate::cmd::runtime_yaml_publish::is_local_all_merge_profile(cur) {
                    items
                        .iter()
                        .find(|item| crate::cmd::runtime_yaml_publish::is_primary_merge_target(item))
                        .and_then(|item| item.uid.as_ref())
                } else if crate::cmd::runtime_yaml_transfer::is_local_runtime_yaml_all_slot(cur) {
                    items
                        .iter()
                        .find(|item| crate::cmd::runtime_yaml_transfer::is_local_runtime_yaml_slot(item))
                        .and_then(|item| item.uid.as_ref())
                } else {
                    cur.uid.as_ref()
                }
            });

            items
                .iter()
                .filter(|e| !crate::cmd::runtime_yaml_publish::is_hidden_companion_or_backup(e))
                .filter_map(|e| {
                    if let (Some(uid), Some(name)) = (e.uid.as_ref(), e.name.as_ref()) {
                        let is_current = effective_current_uid == Some(uid) || self.is_current_profile_index(uid);
                        let preview = IProfilePreview { uid, name, is_current };
                        Some(preview)
                    } else {
                        None
                    }
                })
                .collect()
        })
    }

    /// 通过 uid 获取名称
    pub fn get_name_by_uid(&self, uid: &String) -> Option<&String> {
        if let Some(items) = &self.items {
            for item in items {
                if item.uid.as_ref() == Some(uid) {
                    return item.name.as_ref();
                }
            }
        }
        None
    }
}

// 特殊的Send-safe helper函数，完全避免跨await持有guard
use crate::config::Config;

pub(super) fn profiles_write_lock() -> &'static tokio::sync::Mutex<()> {
    static LOCK: std::sync::OnceLock<tokio::sync::Mutex<()>> = std::sync::OnceLock::new();
    LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
}

pub async fn profiles_append_item_with_filedata_safe(item: &PrfItem, file_data: Option<String>) -> Result<()> {
    let item = &mut PrfItem::from(item, file_data).await?;
    profiles_append_item_safe(item).await
}

pub async fn profiles_append_item_safe(item: &mut PrfItem) -> Result<()> {
    let _guard = profiles_write_lock().lock().await;
    Config::profiles()
        .await
        .with_data_modify(|mut profiles| async move {
            profiles.append_item(item).await?;
            Ok((profiles, ()))
        })
        .await
}

pub async fn profiles_patch_item_safe(index: &String, item: &PrfItem) -> Result<()> {
    let _guard = profiles_write_lock().lock().await;
    Config::profiles()
        .await
        .with_data_modify(|mut profiles| async move {
            profiles.patch_item(index, item).await?;
            Ok((profiles, ()))
        })
        .await
}

pub async fn profiles_delete_item_safe(index: &String) -> Result<bool> {
    let _guard = profiles_write_lock().lock().await;
    Config::profiles()
        .await
        .with_data_modify(|mut profiles| async move {
            let deleted = profiles.delete_item(index).await?;
            Ok((profiles, deleted))
        })
        .await
}

pub async fn profiles_reorder_safe(active_id: &String, over_id: &String) -> Result<()> {
    let _guard = profiles_write_lock().lock().await;
    Config::profiles()
        .await
        .with_data_modify(|mut profiles| async move {
            profiles.reorder(active_id, over_id).await?;
            Ok((profiles, ()))
        })
        .await
}

pub async fn profiles_patch_config_safe(patch: &IProfiles) -> Result<()> {
    let _guard = profiles_write_lock().lock().await;
    Config::profiles()
        .await
        .with_data_modify_discard(|mut profiles| async move {
            profiles.patch_config(patch);
            Ok((profiles, ()))
        })
        .await
}

pub async fn profiles_save_file_safe() -> Result<()> {
    let _guard = profiles_write_lock().lock().await;
    Config::profiles()
        .await
        .with_data_modify(|profiles| async move {
            profiles.save_file().await?;
            Ok((profiles, ()))
        })
        .await
}

pub async fn profiles_draft_update_item_safe(index: &String, item: &mut PrfItem) -> Result<()> {
    let _guard = profiles_write_lock().lock().await;
    Config::profiles()
        .await
        .with_data_modify(|mut profiles| async move {
            profiles.update_item(index, item).await?;
            Ok((profiles, ()))
        })
        .await
}

#[cfg(test)]
mod tests {
    use super::{IProfiles, MAX_UPDATE_INTERVAL_MINUTES, PrfItem, PrfOption};

    fn item_with_interval(uid: &str, update_interval: Option<u64>) -> PrfItem {
        PrfItem {
            uid: Some(uid.into()),
            option: Some(PrfOption {
                update_interval,
                ..Default::default()
            }),
            ..Default::default()
        }
    }

    #[test]
    fn sanitize_absurd_update_intervals_clears_only_overflow_values() {
        let mut items = vec![
            item_with_interval("absurd", Some(100_000_000_000_000_000)),
            item_with_interval("zero", Some(0)),
            item_with_interval("normal", Some(1440)),
            item_with_interval("max_ok", Some(MAX_UPDATE_INTERVAL_MINUTES)),
            item_with_interval("none", None),
            PrfItem {
                uid: Some("no_opt".into()),
                option: None,
                ..Default::default()
            },
        ];

        let count = IProfiles::sanitize_absurd_update_intervals(&mut items);
        assert_eq!(count, 1);
        assert_eq!(items[0].option.as_ref().unwrap().update_interval, None);
        assert_eq!(items[1].option.as_ref().unwrap().update_interval, Some(0));
        assert_eq!(items[2].option.as_ref().unwrap().update_interval, Some(1440));
        assert_eq!(
            items[3].option.as_ref().unwrap().update_interval,
            Some(MAX_UPDATE_INTERVAL_MINUTES)
        );
        assert_eq!(items[4].option.as_ref().unwrap().update_interval, None);
        assert!(items[5].option.is_none());
    }
}
