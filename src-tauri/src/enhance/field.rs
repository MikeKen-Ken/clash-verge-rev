use serde_yaml_ng::{Mapping, Value};
use smartstring::alias::String;

pub const HANDLE_FIELDS: [&str; 12] = [
    "mode",
    "redir-port",
    "tproxy-port",
    "mixed-port",
    "socks-port",
    "port",
    "allow-lan",
    "log-level",
    "ipv6",
    "external-controller",
    "secret",
    "unified-delay",
];

pub const DEFAULT_FIELDS: [&str; 5] = ["proxies", "proxy-providers", "proxy-groups", "rule-providers", "rules"];

pub fn use_lowercase(config: &Mapping) -> Mapping {
    let mut ret = Mapping::new();

    for (key, value) in config.into_iter() {
        if let Some(key_str) = key.as_str() {
            let mut key_str = String::from(key_str);
            key_str.make_ascii_lowercase();
            ret.insert(Value::from(key_str.as_str()), value.clone());
        }
    }
    ret
}

pub fn use_sort(mut config: Mapping) -> Mapping {
    let mut ret = Mapping::new();
    for key in HANDLE_FIELDS {
        let key = Value::from(key);
        if let Some(value) = config.remove(&key) {
            ret.insert(key, value);
        }
    }

    let mut tail = Vec::with_capacity(DEFAULT_FIELDS.len());
    for key in DEFAULT_FIELDS {
        let key = Value::from(key);
        if let Some(value) = config.remove(&key) {
            tail.push((key, value));
        }
    }

    for (key, value) in config {
        ret.insert(key, value);
    }

    for (key, value) in tail {
        ret.insert(key, value);
    }

    ret
}

#[inline]
pub fn use_keys<'a>(config: &'a Mapping) -> impl Iterator<Item = String> + 'a {
    config.iter().filter_map(|(key, _)| key.as_str()).map(|s: &str| {
        let mut s: String = s.into();
        s.make_ascii_lowercase();
        s
    })
}
