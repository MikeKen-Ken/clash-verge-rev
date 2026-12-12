use super::{CmdResult, StringifyErr as _};
use crate::{
    cmd::profile::{finish_profile_switch, patch_profiles_config_locked, try_begin_profile_switch},
    config::{
        Config, IProfiles, PrfItem, PrfOption,
        profiles::{
            profiles_append_item_safe, profiles_delete_item_safe, profiles_draft_update_item_safe,
            profiles_reorder_safe,
        },
    },
    core::backup::WebDavClient,
    module::auto_backup::{AutoBackupManager, AutoBackupTrigger},
    utils::{dirs, help},
};
use anyhow::{Context as _, bail};
use serde_yaml_ng::Mapping;
use smartstring::alias::String;

struct ProfileSwitchLock {
    active: bool,
}

impl ProfileSwitchLock {
    fn acquire() -> Option<Self> {
        if try_begin_profile_switch() {
            Some(Self { active: true })
        } else {
            None
        }
    }

    fn hand_off(&mut self) {
        self.active = false;
    }
}

impl Drop for ProfileSwitchLock {
    fn drop(&mut self) {
        if self.active {
            finish_profile_switch();
        }
    }
}

const MAX_RUNTIME_YAML_BYTES: usize = 10 * 1024 * 1024;
pub(crate) const REMOTE_OBJECT: &str = "clash-runtime.yaml";
pub(crate) const REMOTE_OBJECT_ALL: &str = "clash-runtime-all.yaml";
const LEGACY_REMOTE_OBJECT: &str = "clash-runtime-yaml/runtime.yaml";
const LEGACY_REMOTE_OBJECT_ALL: &str = "clash-runtime-yaml/runtime-all.yaml";
pub(crate) const SLOT_UID: &str = "LRuntimeYaml";
const SLOT_NAME: &str = "Imported runtime YAML";
pub(crate) const SLOT_DESC: &str = "Managed WebDAV runtime YAML slot";
pub(crate) const SLOT_ALL_UID: &str = "LRuntimeYamlAll";
const SLOT_ALL_NAME: &str = "Imported runtime YAML (All)";
pub(crate) const SLOT_ALL_DESC: &str = "Managed WebDAV runtime YAML slot (all nodes)";
pub(crate) const LOCAL_ALL_MERGE_DESC: &str = "auto managed all-nodes merge variant";

pub(crate) fn validate_runtime_yaml(content: &str) -> anyhow::Result<()> {
    if content.is_empty() {
        bail!("Runtime YAML is empty");
    }
    if content.len() > MAX_RUNTIME_YAML_BYTES {
        bail!("Runtime YAML is larger than 10 MB");
    }

    let mapping =
        serde_yaml_ng::from_str::<Mapping>(content).context("Runtime YAML must contain a top-level mapping")?;
    if mapping.is_empty() {
        bail!("Runtime YAML is empty");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{
        MAX_RUNTIME_YAML_BYTES, SLOT_ALL_DESC, SLOT_ALL_NAME, SLOT_ALL_UID, SLOT_DESC, SLOT_NAME, SLOT_UID,
        find_runtime_yaml_all_slot, find_runtime_yaml_slot, is_local_runtime_yaml_all_slot,
        is_local_runtime_yaml_slot, new_runtime_yaml_all_slot_uid, new_runtime_yaml_slot_uid, validate_runtime_yaml,
    };
    use crate::config::PrfItem;
    use smartstring::alias::String;

    fn local_item(uid: &str, name: &str, desc: Option<&str>) -> PrfItem {
        PrfItem {
            uid: Some(uid.into()),
            itype: Some("local".into()),
            name: Some(name.into()),
            file: Some(format!("{uid}.yaml").into()),
            desc: desc.map(String::from),
            ..PrfItem::default()
        }
    }

    #[test]
    fn accepts_mapping_runtime_yaml() {
        assert!(validate_runtime_yaml("mixed-port: 7890\nmode: rule\n").is_ok());
    }

    #[test]
    fn rejects_empty_or_non_mapping_yaml() {
        assert!(validate_runtime_yaml("").is_err());
        assert!(validate_runtime_yaml("{}\n").is_err());
        assert!(validate_runtime_yaml("- DIRECT\n").is_err());
    }

    #[test]
    fn rejects_oversized_runtime_yaml() {
        let content = format!("mixed-port: 7890\n# {}\n", "x".repeat(MAX_RUNTIME_YAML_BYTES));
        assert!(validate_runtime_yaml(&content).is_err());
    }

    #[test]
    fn prefers_well_known_slot_uid() {
        let items = vec![
            local_item("Lother", SLOT_NAME, Some(SLOT_DESC)),
            local_item(SLOT_UID, "Renamed", Some(SLOT_DESC)),
        ];
        assert_eq!(find_runtime_yaml_slot(&items, None).as_deref(), Some(SLOT_UID));
    }

    #[test]
    fn reuses_managed_local_profile_and_prefers_current() {
        let items = vec![
            local_item("Lold", SLOT_NAME, None),
            local_item("LRuntimeYamlActive", SLOT_NAME, Some(SLOT_DESC)),
        ];
        let current: String = "LRuntimeYamlActive".into();
        assert_eq!(
            find_runtime_yaml_slot(&items, Some(&current)).as_deref(),
            Some("LRuntimeYamlActive")
        );
    }

    #[test]
    fn ignores_remote_profiles_with_the_managed_uid_and_marker() {
        let items = vec![PrfItem {
            uid: Some(SLOT_UID.into()),
            itype: Some("remote".into()),
            name: Some(SLOT_NAME.into()),
            desc: Some(SLOT_DESC.into()),
            ..PrfItem::default()
        }];
        assert!(find_runtime_yaml_slot(&items, None).is_none());
    }

    #[test]
    fn ignores_local_profiles_that_only_match_the_display_name() {
        let items = vec![local_item("Luser", SLOT_NAME, None)];
        assert!(find_runtime_yaml_slot(&items, None).is_none());
    }

    #[test]
    fn allocates_a_collision_free_uid_when_the_well_known_uid_is_unowned() {
        let items = vec![local_item(SLOT_UID, "User profile", None)];
        assert!(find_runtime_yaml_slot(&items, None).is_none());
        let uid = new_runtime_yaml_slot_uid(&items);
        assert_ne!(uid.as_str(), SLOT_UID);
        assert!(uid.starts_with(SLOT_UID));
    }

    #[test]
    fn isolates_primary_and_all_nodes_runtime_slots() {
        let primary = local_item(SLOT_UID, SLOT_NAME, Some(SLOT_DESC));
        let all_nodes = local_item(SLOT_ALL_UID, SLOT_ALL_NAME, Some(SLOT_ALL_DESC));
        let items = vec![primary.clone(), all_nodes.clone()];

        assert!(is_local_runtime_yaml_slot(&primary));
        assert!(!is_local_runtime_yaml_slot(&all_nodes));
        assert!(is_local_runtime_yaml_all_slot(&all_nodes));
        assert!(!is_local_runtime_yaml_all_slot(&primary));

        assert_eq!(find_runtime_yaml_slot(&items, None).as_deref(), Some(SLOT_UID));
        assert_eq!(find_runtime_yaml_all_slot(&items, None).as_deref(), Some(SLOT_ALL_UID));
        assert_ne!(new_runtime_yaml_all_slot_uid(&items).as_str(), SLOT_ALL_UID);
    }
}

async fn require_https_webdav() -> anyhow::Result<()> {
    let url = Config::verge().await.data_arc().webdav_url.clone().unwrap_or_default();
    if !url.trim().to_ascii_lowercase().starts_with("https://") {
        bail!("WebDAV URL must be https");
    }
    Ok(())
}

pub(crate) async fn current_runtime_yaml() -> anyhow::Result<std::string::String> {
    let runtime = Config::runtime().await.latest_arc();
    let config = runtime.config.as_ref().context("Runtime YAML is not available")?;
    serde_yaml_ng::to_string(config).context("failed to convert config to yaml")
}

pub(crate) fn is_local_runtime_yaml_slot(item: &PrfItem) -> bool {
    let Some(uid) = item.uid.as_deref() else {
        return false;
    };
    let expected_file = format!("{uid}.yaml");
    item.itype.as_deref() == Some("local")
        && uid.starts_with(SLOT_UID)
        && item.file.as_deref() == Some(expected_file.as_str())
        && item.desc.as_deref() == Some(SLOT_DESC)
}

pub(crate) fn is_local_runtime_yaml_all_slot(item: &PrfItem) -> bool {
    let Some(uid) = item.uid.as_deref() else {
        return false;
    };
    let expected_file = format!("{uid}.yaml");
    item.itype.as_deref() == Some("local")
        && uid.starts_with(SLOT_ALL_UID)
        && item.file.as_deref() == Some(expected_file.as_str())
        && item.desc.as_deref() == Some(SLOT_ALL_DESC)
}

fn find_runtime_yaml_slot_with(
    items: &[PrfItem],
    current: Option<&String>,
    well_known_uid: &str,
    predicate: fn(&PrfItem) -> bool,
) -> Option<String> {
    if let Some(current) = current
        && let Some(item) = items.iter().find(|item| item.uid.as_ref() == Some(current))
        && predicate(item)
    {
        return item.uid.clone();
    }
    items
        .iter()
        .find(|item| item.uid.as_deref() == Some(well_known_uid) && predicate(item))
        .or_else(|| items.iter().find(|item| predicate(item)))
        .and_then(|item| item.uid.clone())
}

fn find_runtime_yaml_slot(items: &[PrfItem], current: Option<&String>) -> Option<String> {
    find_runtime_yaml_slot_with(items, current, SLOT_UID, is_local_runtime_yaml_slot)
}

fn find_runtime_yaml_all_slot(items: &[PrfItem], current: Option<&String>) -> Option<String> {
    find_runtime_yaml_slot_with(items, current, SLOT_ALL_UID, is_local_runtime_yaml_all_slot)
}

fn new_runtime_yaml_slot_uid_with(items: &[PrfItem], prefix: &str) -> String {
    if items.iter().any(|item| item.uid.as_deref() == Some(prefix)) {
        help::get_uid(prefix).into()
    } else {
        prefix.into()
    }
}

fn new_runtime_yaml_slot_uid(items: &[PrfItem]) -> String {
    new_runtime_yaml_slot_uid_with(items, SLOT_UID)
}

fn new_runtime_yaml_all_slot_uid(items: &[PrfItem]) -> String {
    new_runtime_yaml_slot_uid_with(items, SLOT_ALL_UID)
}

async fn remove_candidate_file(file: &String) {
    if let Ok(directory) = dirs::app_profiles_dir() {
        let _ = tokio::fs::remove_file(directory.join(file.as_str())).await;
    }
}

async fn rollback_imported_profile(uid: &String, file: &String) {
    Config::profiles().await.discard();
    if profiles_delete_item_safe(uid).await.is_err() {
        remove_candidate_file(file).await;
    }
}

async fn read_optional_file_string(path: &std::path::Path) -> std::io::Result<Option<std::string::String>> {
    match tokio::fs::read_to_string(path).await {
        Ok(text) => Ok(Some(text)),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(err),
    }
}

async fn restore_runtime_yaml_slot(
    uid: &String,
    previous: &PrfItem,
    content: Option<std::string::String>,
) -> anyhow::Result<()> {
    let mut previous = previous.clone();
    let had_content = content.is_some();
    previous.file_data = content.map(Into::into);
    profiles_draft_update_item_safe(uid, &mut previous).await?;
    if !had_content {
        let file = previous.file.clone().unwrap_or_else(|| format!("{uid}.yaml").into());
        if let Ok(directory) = dirs::app_profiles_dir() {
            match tokio::fs::remove_file(directory.join(file.as_str())).await {
                Ok(()) => {}
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
                Err(err) => return Err(err.into()),
            }
        }
    }
    Ok(())
}

fn rollback_error(error: impl std::fmt::Display, rollback: impl std::fmt::Display) -> String {
    format!("{error}; rollback also failed: {rollback}").into()
}

async fn activate_runtime_yaml_profile(switch_lock: &mut ProfileSwitchLock, uid: String) -> CmdResult<String> {
    switch_lock.hand_off();
    match patch_profiles_config_locked(
        IProfiles {
            current: Some(uid.clone()),
            items: None,
        },
        true,
    )
    .await
    {
        Ok(true) => {
            AutoBackupManager::trigger_backup(AutoBackupTrigger::ProfileChange);
            Ok(uid)
        }
        Ok(false) => Err("Runtime YAML failed validation; the previous profile is still active".into()),
        Err(error) => Err(error),
    }
}

async fn overwrite_runtime_yaml_slot(
    switch_lock: &mut ProfileSwitchLock,
    existing: &PrfItem,
    content: std::string::String,
) -> CmdResult<String> {
    let uid = existing
        .uid
        .clone()
        .ok_or_else(|| String::from("Runtime YAML profile is missing a uid"))?;
    let file = existing.file.clone().unwrap_or_else(|| format!("{uid}.yaml").into());
    let profile_path = dirs::app_profiles_dir().stringify_err()?.join(file.as_str());
    let previous_content = read_optional_file_string(&profile_path)
        .await
        .with_context(|| format!("failed to back up runtime YAML profile file \"{file}\""))
        .stringify_err()?;

    let mut item = existing.clone();
    item.updated = Some(chrono::Local::now().timestamp() as usize);
    item.file_data = Some(content.into());

    if let Err(error) = profiles_draft_update_item_safe(&uid, &mut item).await {
        return match restore_runtime_yaml_slot(&uid, existing, previous_content).await {
            Ok(()) => Err(error.to_string().into()),
            Err(rollback) => Err(rollback_error(error, rollback)),
        };
    }

    match activate_runtime_yaml_profile(switch_lock, uid.clone()).await {
        Ok(uid) => Ok(uid),
        Err(error) => match restore_runtime_yaml_slot(&uid, existing, previous_content).await {
            Ok(()) => Err(error),
            Err(rollback) => Err(rollback_error(error, rollback)),
        },
    }
}

async fn create_runtime_yaml_slot(
    switch_lock: &mut ProfileSwitchLock,
    name: String,
    content: std::string::String,
    previous_items: Vec<PrfItem>,
) -> CmdResult<String> {
    let uid = new_runtime_yaml_slot_uid(&previous_items);
    let file: String = format!("{uid}.yaml").into();
    let first_local_uid = previous_items
        .iter()
        .find(|item| item.itype.as_deref() == Some("local"))
        .and_then(|item| item.uid.clone());
    let display_name = if name.trim().is_empty() {
        SLOT_NAME.into()
    } else {
        name.trim().into()
    };

    let mut item = PrfItem {
        uid: Some(uid.clone()),
        itype: Some("local".into()),
        name: Some(display_name),
        file: Some(file.clone()),
        desc: Some(SLOT_DESC.into()),
        updated: Some(chrono::Local::now().timestamp() as usize),
        option: Some(PrfOption::default()),
        file_data: Some(content.into()),
        ..PrfItem::default()
    };

    if let Err(error) = profiles_append_item_safe(&mut item).await {
        remove_candidate_file(&file).await;
        return Err(error.to_string().into());
    }

    if let Some(first_uid) = first_local_uid {
        let _ = profiles_reorder_safe(&uid, &first_uid).await;
    }

    match activate_runtime_yaml_profile(switch_lock, uid.clone()).await {
        Ok(uid) => Ok(uid),
        Err(error) => {
            rollback_imported_profile(&uid, &file).await;
            Err(error)
        }
    }
}

async fn import_runtime_yaml_content(name: String, content: std::string::String, activate: bool) -> CmdResult<String> {
    validate_runtime_yaml(content.as_str()).stringify_err()?;

    let mut switch_lock =
        ProfileSwitchLock::acquire().ok_or_else(|| String::from("A profile switch is already in progress"))?;

    let profiles = Config::profiles().await.data_arc();
    let previous_items = profiles.items.clone().unwrap_or_default();
    let existing = find_runtime_yaml_slot(&previous_items, profiles.current.as_ref()).and_then(|uid| {
        previous_items
            .iter()
            .find(|item| item.uid.as_ref() == Some(&uid))
            .cloned()
    });

    if let Some(existing) = existing {
        if activate {
            overwrite_runtime_yaml_slot(&mut switch_lock, &existing, content).await
        } else {
            let uid = existing
                .uid
                .clone()
                .ok_or_else(|| String::from("Runtime YAML profile is missing a uid"))?;
            let mut item = existing.clone();
            item.updated = Some(chrono::Local::now().timestamp() as usize);
            item.file_data = Some(content.into());
            profiles_draft_update_item_safe(&uid, &mut item).await.stringify_err()?;
            Ok(uid)
        }
    } else if activate {
        create_runtime_yaml_slot(&mut switch_lock, name, content, previous_items).await
    } else {
        let uid = new_runtime_yaml_slot_uid(&previous_items);
        let file: String = format!("{uid}.yaml").into();
        let display_name = if name.trim().is_empty() {
            SLOT_NAME.into()
        } else {
            name.trim().into()
        };
        let mut item = PrfItem {
            uid: Some(uid.clone()),
            itype: Some("local".into()),
            name: Some(display_name),
            file: Some(file.clone()),
            desc: Some(SLOT_DESC.into()),
            updated: Some(chrono::Local::now().timestamp() as usize),
            option: Some(PrfOption::default()),
            file_data: Some(content.into()),
            ..PrfItem::default()
        };
        if let Err(error) = profiles_append_item_safe(&mut item).await {
            remove_candidate_file(&file).await;
            return Err(error.to_string().into());
        }
        Ok(uid)
    }
}

async fn upsert_runtime_yaml_all_slot_silent(content: std::string::String, activate: bool) -> CmdResult<String> {
    validate_runtime_yaml(content.as_str()).stringify_err()?;

    let mut switch_lock =
        ProfileSwitchLock::acquire().ok_or_else(|| String::from("A profile switch is already in progress"))?;

    let profiles = Config::profiles().await.data_arc();
    let previous_items = profiles.items.clone().unwrap_or_default();
    let existing = find_runtime_yaml_all_slot(&previous_items, profiles.current.as_ref()).and_then(|uid| {
        previous_items
            .iter()
            .find(|item| item.uid.as_ref() == Some(&uid))
            .cloned()
    });

    if let Some(existing) = existing {
        if activate {
            overwrite_runtime_yaml_slot(&mut switch_lock, &existing, content).await
        } else {
            let uid = existing
                .uid
                .clone()
                .ok_or_else(|| String::from("Runtime YAML (All) profile is missing a uid"))?;
            let mut item = existing.clone();
            item.updated = Some(chrono::Local::now().timestamp() as usize);
            item.file_data = Some(content.into());
            profiles_draft_update_item_safe(&uid, &mut item).await.stringify_err()?;
            Ok(uid)
        }
    } else {
        let uid = new_runtime_yaml_all_slot_uid(&previous_items);
        let file: String = format!("{uid}.yaml").into();
        let mut item = PrfItem {
            uid: Some(uid.clone()),
            itype: Some("local".into()),
            name: Some(SLOT_ALL_NAME.into()),
            file: Some(file.clone()),
            desc: Some(SLOT_ALL_DESC.into()),
            updated: Some(chrono::Local::now().timestamp() as usize),
            option: Some(PrfOption::default()),
            file_data: Some(content.into()),
            ..PrfItem::default()
        };
        if let Err(error) = profiles_append_item_safe(&mut item).await {
            remove_candidate_file(&file).await;
            return Err(error.to_string().into());
        }
        if activate {
            match activate_runtime_yaml_profile(&mut switch_lock, uid.clone()).await {
                Ok(uid) => Ok(uid),
                Err(error) => {
                    rollback_imported_profile(&uid, &file).await;
                    Err(error)
                }
            }
        } else {
            Ok(uid)
        }
    }
}

fn webdav_object_missing(error: &impl std::fmt::Display) -> bool {
    let message = error.to_string().to_ascii_lowercase();
    message.contains("404") || message.contains("not found")
}

async fn get_remote_runtime_yaml_bytes() -> anyhow::Result<Vec<u8>> {
    let client = WebDavClient::global();
    match client.get_bytes(REMOTE_OBJECT, MAX_RUNTIME_YAML_BYTES).await {
        Ok(bytes) => Ok(bytes),
        Err(error) if webdav_object_missing(&error) => client
            .get_bytes(LEGACY_REMOTE_OBJECT, MAX_RUNTIME_YAML_BYTES)
            .await
            .map_err(|legacy| {
                if webdav_object_missing(&legacy) {
                    anyhow::anyhow!("No runtime YAML on WebDAV yet. Upload from a running client first.")
                } else {
                    anyhow::anyhow!("Failed to download runtime YAML from WebDAV: {legacy}")
                }
            }),
        Err(error) => Err(anyhow::anyhow!("Failed to download runtime YAML from WebDAV: {error}")),
    }
}

async fn get_remote_runtime_yaml_all_bytes() -> anyhow::Result<Option<Vec<u8>>> {
    let client = WebDavClient::global();
    match client.get_bytes(REMOTE_OBJECT_ALL, MAX_RUNTIME_YAML_BYTES).await {
        Ok(bytes) => Ok(Some(bytes)),
        Err(error) if webdav_object_missing(&error) => match client
            .get_bytes(LEGACY_REMOTE_OBJECT_ALL, MAX_RUNTIME_YAML_BYTES)
            .await
        {
            Ok(bytes) => Ok(Some(bytes)),
            Err(legacy) if webdav_object_missing(&legacy) => Ok(None),
            Err(legacy) => Err(anyhow::anyhow!("Failed to download all-nodes runtime YAML from WebDAV: {legacy}")),
        },
        Err(error) => Err(anyhow::anyhow!("Failed to download all-nodes runtime YAML from WebDAV: {error}")),
    }
}

pub(crate) async fn put_remote_runtime_yaml_object(object_name: &str, content: Vec<u8>) -> anyhow::Result<()> {
    let client = WebDavClient::global();
    let legacy_object = if object_name == REMOTE_OBJECT_ALL {
        LEGACY_REMOTE_OBJECT_ALL
    } else {
        LEGACY_REMOTE_OBJECT
    };
    match client.put_bytes(object_name, content.clone()).await {
        Ok(()) => Ok(()),
        Err(error) if webdav_object_missing(&error) => {
            let _ = client.ensure_collection("clash-runtime-yaml").await;
            client
                .put_bytes(legacy_object, content)
                .await
                .context("Failed to upload runtime YAML to WebDAV")
        }
        Err(error) => Err(error).context("Failed to upload runtime YAML to WebDAV"),
    }
}

#[allow(dead_code)]
pub(crate) async fn put_remote_runtime_yaml(content: Vec<u8>) -> anyhow::Result<()> {
    put_remote_runtime_yaml_object(REMOTE_OBJECT, content).await
}

/// Upload the currently generated runtime YAML to the shared WebDAV object.
#[tauri::command]
pub async fn export_runtime_yaml_webdav() -> CmdResult<()> {
    require_https_webdav().await.stringify_err()?;
    crate::cmd::runtime_yaml_publish::publish_running_runtime_yaml()
        .await
        .stringify_err()?;
    if let Err(err) = crate::feat::upload_proxy_pricing_webdav().await {
        clash_verge_logging::logging!(
            warn,
            clash_verge_logging::Type::Network,
            "同步节点价格配置到 WebDAV 失败: {err}"
        );
    }
    Ok(())
}

/// Download the shared WebDAV runtime YAML and reuse dedicated local profiles (primary + optional all-nodes companion).
#[tauri::command]
pub async fn import_runtime_yaml_from_webdav() -> CmdResult<String> {
    require_https_webdav().await.stringify_err()?;
    let bytes = get_remote_runtime_yaml_bytes().await.stringify_err()?;
    let content = std::string::String::from_utf8(bytes)
        .context("Runtime YAML is not valid UTF-8")
        .stringify_err()?;

    let was_on_all_variant = {
        let profiles = Config::profiles().await.latest_arc();
        let current = profiles.get_current();
        profiles
            .items
            .as_ref()
            .and_then(|items| {
                current.and_then(|uid| items.iter().find(|item| item.uid.as_ref() == Some(uid)))
            })
            .is_some_and(|item| {
                is_local_runtime_yaml_all_slot(item)
                    || crate::cmd::runtime_yaml_publish::is_local_all_merge_profile(item)
            })
    };

    let all_content = match get_remote_runtime_yaml_all_bytes().await.stringify_err()? {
        Some(all_bytes) => {
            let text = std::string::String::from_utf8(all_bytes)
                .context("All-nodes runtime YAML is not valid UTF-8")
                .stringify_err()?;
            validate_runtime_yaml(text.as_str()).stringify_err()?;
            Some(text)
        }
        None => None,
    };

    let activate_all = was_on_all_variant && all_content.is_some();
    if let Err(err) = crate::feat::download_proxy_pricing_webdav().await {
        clash_verge_logging::logging!(
            warn,
            clash_verge_logging::Type::Network,
            "拉取 WebDAV 节点价格配置失败: {err}"
        );
    }
    let prev_primary_snapshot = if activate_all {
        let profiles = Config::profiles().await.data_arc();
        let items = profiles.items.as_deref().unwrap_or(&[]);
        if let Some(uid) = find_runtime_yaml_slot(items, profiles.current.as_ref())
            && let Some(item) = items.iter().find(|item| item.uid.as_ref() == Some(&uid)).cloned()
        {
            let file = item.file.clone().unwrap_or_else(|| format!("{uid}.yaml").into());
            let path = dirs::app_profiles_dir().stringify_err()?.join(file.as_str());
            let prev_content = read_optional_file_string(&path)
                .await
                .with_context(|| format!("failed to back up runtime YAML profile file \"{file}\""))
                .stringify_err()?;
            Some((uid, item, prev_content))
        } else {
            None
        }
    } else {
        None
    };

    let primary_uid = import_runtime_yaml_content(SLOT_NAME.into(), content, !activate_all).await?;
    if let Some(all_text) = all_content {
        let all_uid = match upsert_runtime_yaml_all_slot_silent(all_text, activate_all).await {
            Ok(uid) => uid,
            Err(err) => {
                if activate_all {
                    match prev_primary_snapshot {
                        Some((prev_uid, prev_item, prev_content)) => {
                            if let Err(rollback) = restore_runtime_yaml_slot(&prev_uid, &prev_item, prev_content).await {
                                return Err(rollback_error(err, rollback));
                            }
                        }
                        None => {
                            if let Err(rollback) = profiles_delete_item_safe(&primary_uid).await {
                                return Err(rollback_error(err, rollback));
                            }
                        }
                    }
                }
                return Err(err);
            }
        };
        if activate_all {
            return Ok(all_uid);
        }
    } else {
        let stale_all_uid = {
            let profiles = Config::profiles().await.latest_arc();
            profiles
                .items
                .as_ref()
                .and_then(|items| find_runtime_yaml_all_slot(items, profiles.current.as_ref()))
        };
        if let Some(uid) = stale_all_uid {
            let _ = crate::config::profiles_delete_item_safe(&uid).await;
        }
    }
    Ok(primary_uid)
}
