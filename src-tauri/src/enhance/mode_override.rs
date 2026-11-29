use crate::config::ClashMode;
use serde_yaml_ng::{Mapping, Value};

fn has_named_target(config: &Mapping, target: &str) -> bool {
    for key in ["proxy-groups", "proxies"] {
        let Some(seq) = config.get(key).and_then(Value::as_sequence) else {
            continue;
        };
        if seq
            .iter()
            .filter_map(|item| item.as_mapping()?.get("name").and_then(Value::as_str))
            .any(|name| name.trim() == target)
        {
            return true;
        }
    }
    false
}

fn first_group_name(config: &Mapping) -> Option<&str> {
    config
        .get("proxy-groups")?
        .as_sequence()?
        .iter()
        .filter_map(|item| item.as_mapping()?.get("name").and_then(Value::as_str))
        .map(str::trim)
        .find(|name| !name.is_empty())
}

pub(super) fn resolve_direct_global_rule(config: &Mapping, mode: ClashMode) -> Option<String> {
    match mode {
        ClashMode::Direct => {
            if has_named_target(config, "Direct") {
                Some("MATCH,Direct".to_string())
            } else {
                Some("MATCH,DIRECT".to_string())
            }
        }
        ClashMode::Global => {
            if has_named_target(config, "Auto") {
                Some("MATCH,Auto".to_string())
            } else if let Some(group) = first_group_name(config) {
                Some(format!("MATCH,{group}"))
            } else {
                Some("MATCH,DIRECT".to_string())
            }
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::resolve_direct_global_rule;
    use crate::config::ClashMode;
    use serde_yaml_ng::Mapping;

    #[test]
    #[allow(clippy::expect_used)]
    fn resolves_custom_direct_and_auto_groups_when_present() {
        let yaml = r#"
proxy-groups:
  - name: "Auto"
    type: url-test
  - name: "Direct"
    type: select
"#;
        let config: Mapping = serde_yaml_ng::from_str(yaml).expect("yaml");
        assert_eq!(
            resolve_direct_global_rule(&config, ClashMode::Direct).as_deref(),
            Some("MATCH,Direct")
        );
        assert_eq!(
            resolve_direct_global_rule(&config, ClashMode::Global).as_deref(),
            Some("MATCH,Auto")
        );
    }

    #[test]
    #[allow(clippy::expect_used)]
    fn falls_back_when_direct_or_auto_is_missing() {
        let yaml = r#"
proxy-groups:
  - name: "PROXY"
    type: select
"#;
        let config: Mapping = serde_yaml_ng::from_str(yaml).expect("yaml");
        assert_eq!(
            resolve_direct_global_rule(&config, ClashMode::Direct).as_deref(),
            Some("MATCH,DIRECT")
        );
        assert_eq!(
            resolve_direct_global_rule(&config, ClashMode::Global).as_deref(),
            Some("MATCH,PROXY")
        );
    }
}
