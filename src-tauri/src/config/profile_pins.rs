//! Persisted pins (`PrfItem::selected`) of the current profile.
//!
//! Every pin edit goes through [`profiles_set_current_group_pin_safe`], which
//! reads and writes under the profiles lock. A frontend read-modify-write on a
//! cached copy could otherwise overwrite another group's newer pin.

use super::{
    PrfSelected,
    profiles::{IProfiles, profiles_write_lock},
};
use crate::config::Config;
use anyhow::{Result, bail};
use clash_verge_logging::{Type, logging};
use smartstring::alias::String;
use std::time::Duration;

impl IProfiles {
    /// Set (`Some`) or remove (`None`) the pin of one group on the current
    /// profile (and mirror onto the primary/companion pair so UDP filter toggles keep pins).
    /// Returns whether anything changed.
    pub fn set_current_group_pin(&mut self, group: &str, now: Option<&str>) -> Result<bool> {
        let Some(uid) = self.current.clone() else {
            bail!("no current profile");
        };
        let Some(items) = self.items.as_mut() else {
            bail!("current profile \"{uid}\" not found");
        };

        let target_uids: Vec<String> = {
            let Some(current_item) = items.iter().find(|item| item.uid.as_ref() == Some(&uid)) else {
                bail!("current profile \"{uid}\" not found");
            };
            let mut uids = vec![uid.clone()];
            let partner_uid = if crate::cmd::runtime_yaml_publish::is_local_all_merge_profile(current_item) {
                items
                    .iter()
                    .find(|item| crate::cmd::runtime_yaml_publish::is_primary_merge_target(item))
                    .and_then(|item| item.uid.clone())
            } else if crate::cmd::runtime_yaml_publish::is_primary_merge_target(current_item) {
                items
                    .iter()
                    .find(|item| crate::cmd::runtime_yaml_publish::is_local_all_merge_profile(item))
                    .and_then(|item| item.uid.clone())
            } else if crate::cmd::runtime_yaml_transfer::is_local_runtime_yaml_all_slot(current_item) {
                items
                    .iter()
                    .find(|item| crate::cmd::runtime_yaml_transfer::is_local_runtime_yaml_slot(item))
                    .and_then(|item| item.uid.clone())
            } else if crate::cmd::runtime_yaml_transfer::is_local_runtime_yaml_slot(current_item) {
                items
                    .iter()
                    .find(|item| crate::cmd::runtime_yaml_transfer::is_local_runtime_yaml_all_slot(item))
                    .and_then(|item| item.uid.clone())
            } else {
                None
            };
            if let Some(p) = partner_uid
                && p != uid
            {
                uids.push(p);
            }
            uids
        };

        let mut any_changed = false;
        for item in items.iter_mut() {
            let Some(item_uid) = item.uid.as_ref() else {
                continue;
            };
            if !target_uids.contains(item_uid) {
                continue;
            }
            let selected = item.selected.get_or_insert_with(Vec::new);
            let before = selected.clone();
            selected.retain(|s| s.name.as_deref() != Some(group));
            if let Some(now) = now.filter(|n| !n.is_empty()) {
                selected.push(PrfSelected {
                    name: Some(String::from(group)),
                    now: Some(String::from(now)),
                });
            }
            let changed = selected.len() != before.len()
                || selected
                    .iter()
                    .zip(before.iter())
                    .any(|(a, b)| a.name != b.name || a.now != b.now);
            any_changed |= changed;
        }
        Ok(any_changed)
    }
}

const PIN_SAVE_ATTEMPTS: u32 = 8;

/// Save one group's pin. The profiles draft uses an optimistic lock that fails
/// when another writer (a subscription update, for instance) commits first, so
/// a lost race is retried instead of silently dropping the pin.
pub async fn profiles_set_current_group_pin_safe(group: &str, now: Option<&str>) -> Result<()> {
    let _guard = profiles_write_lock().lock().await;
    let mut attempt = 1;
    loop {
        let result = Config::profiles()
            .await
            .with_data_modify(|mut profiles| async move {
                let changed = profiles.set_current_group_pin(group, now)?;
                if changed {
                    profiles.save_file().await?;
                }
                Ok((profiles, ()))
            })
            .await;
        match result {
            Ok(()) => return Ok(()),
            Err(err) if attempt < PIN_SAVE_ATTEMPTS && err.to_string().contains("Optimistic lock") => {
                logging!(
                    warn,
                    Type::Config,
                    "Saving pin for group {group} lost a write race (attempt {attempt}); retrying"
                );
                tokio::time::sleep(Duration::from_millis(50 * u64::from(attempt))).await;
                attempt += 1;
            }
            Err(err) => return Err(err),
        }
    }
}
