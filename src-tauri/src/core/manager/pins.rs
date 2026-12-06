//! Re-applies the current profile's saved pins (`PrfItem::selected`) to a
//! running core. A pin is released only by the user's explicit unpin, so every
//! event that gives the core a fresh set of groups (config reload, core start,
//! restart) must put the saved pins back.

use super::CoreManager;
use crate::{config::Config, constants::timing, utils::mihomo_ipc};
use clash_verge_logging::{Type, logging};
use serde_yaml_ng::Mapping;
use std::{collections::HashSet, time::Duration};
use tokio::time::{sleep, timeout};

/// The core API may not be listening yet right after a start, and a reload can
/// briefly recreate the IPC endpoint, so a failed request is retried.
const PIN_APPLY_ATTEMPTS: u32 = 6;
const PIN_APPLY_RETRY_STEP: Duration = Duration::from_millis(500);

impl CoreManager {
    /// Re-pin every saved pin of the current profile.
    ///
    /// Requests are forced: the core records the pin even if the node is not
    /// in the group yet (a provider may still be loading), so the pin is never
    /// dropped just because the node is temporarily missing.
    pub(super) async fn apply_profile_selected_to_core() {
        let draft = Config::profiles().await;
        let arc = draft.latest_arc();
        let selected = arc
            .get_current()
            .and_then(|uid| arc.get_item(uid).ok())
            .and_then(|item| item.selected.clone());
        drop(arc);
        drop(draft);
        let Some(selected) = selected else {
            return;
        };

        let runtime_groups = {
            let runtime = Config::runtime().await;
            let arc = runtime.latest_arc();
            arc.config.as_ref().and_then(runtime_proxy_group_names)
        };

        for s in &selected {
            let (name, now) = match (&s.name, &s.now) {
                (Some(n), Some(w)) if !n.is_empty() && !w.is_empty() => (n.as_str(), w.as_str()),
                _ => continue,
            };
            if let Some(groups) = runtime_groups.as_ref()
                && !groups.contains(name)
            {
                logging!(
                    info,
                    Type::Core,
                    "Skip re-pin {} -> {}: group not in current runtime config (saved pin kept)",
                    name,
                    now
                );
                continue;
            }
            Self::apply_one_pin(name, now).await;
        }
    }

    async fn apply_one_pin(group: &str, node: &str) {
        for attempt in 1..=PIN_APPLY_ATTEMPTS {
            let started = std::time::Instant::now();
            let result = timeout(
                timing::CORE_SELECT_NODE_TIMEOUT,
                mihomo_ipc::put_group_selected_proxy(group, node, true),
            )
            .await;
            match result {
                Ok(Ok(())) => {
                    logging!(
                        info,
                        Type::Core,
                        "[核心切换] 重新固定 {} -> {} 成功（第 {} 次，耗时 {:?}）",
                        group,
                        node,
                        attempt,
                        started.elapsed()
                    );
                    return;
                }
                Ok(Err(err)) => {
                    logging!(
                        warn,
                        Type::Core,
                        "Re-pin {} -> {} failed (attempt {}/{}): {}",
                        group,
                        node,
                        attempt,
                        PIN_APPLY_ATTEMPTS,
                        err
                    );
                }
                Err(_) => {
                    logging!(
                        warn,
                        Type::Core,
                        "Re-pin {} -> {} timed out (attempt {}/{})",
                        group,
                        node,
                        attempt,
                        PIN_APPLY_ATTEMPTS
                    );
                }
            }
            if attempt < PIN_APPLY_ATTEMPTS {
                sleep(PIN_APPLY_RETRY_STEP * attempt).await;
            }
        }
        logging!(
            error,
            Type::Core,
            "Could not re-pin {} -> {}; the saved pin is kept and will be retried on the next reload",
            group,
            node
        );
    }

    /// Re-pin in the background. Used where the caller must not wait, such as
    /// right after the core process starts.
    pub(super) fn schedule_apply_profile_selected_to_core() {
        tokio::spawn(async {
            Self::apply_profile_selected_to_core().await;
        });
    }
}

fn runtime_proxy_group_names(config: &Mapping) -> Option<HashSet<String>> {
    let groups = config.get("proxy-groups")?.as_sequence()?;
    let names = groups
        .iter()
        .filter_map(|entry| {
            entry
                .as_mapping()
                .and_then(|m| m.get("name"))
                .and_then(|v| v.as_str())
                .map(str::to_owned)
        })
        .collect();
    Some(names)
}

#[cfg(test)]
mod tests {
    use super::runtime_proxy_group_names;
    use serde_yaml_ng::Mapping;

    #[test]
    fn extracts_runtime_proxy_group_names() {
        let yaml = r#"
proxy-groups:
  - name: Auto
    type: url-test
  - name: Download
    type: select
"#;
        let Ok(mapping) = serde_yaml_ng::from_str::<Mapping>(yaml) else {
            panic!("test YAML should parse");
        };
        let Some(names) = runtime_proxy_group_names(&mapping) else {
            panic!("proxy-groups should be extracted");
        };
        assert!(names.contains("Auto"));
        assert!(names.contains("Download"));
        assert!(!names.contains("JP"));
    }

    #[test]
    fn returns_none_when_proxy_groups_missing() {
        let mapping = Mapping::new();
        assert!(runtime_proxy_group_names(&mapping).is_none());
    }
}
