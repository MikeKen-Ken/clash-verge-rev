use std::time::Duration;

pub mod network {
    pub const DEFAULT_EXTERNAL_CONTROLLER: &str = "127.0.0.1:9097";

    pub mod ports {
        #[cfg(not(target_os = "windows"))]
        pub const DEFAULT_REDIR: u16 = 7895;
        #[cfg(target_os = "linux")]
        pub const DEFAULT_TPROXY: u16 = 7896;
        pub const DEFAULT_MIXED: u16 = 7897;
        pub const DEFAULT_SOCKS: u16 = 7898;
        pub const DEFAULT_HTTP: u16 = 7899;

        #[cfg(not(feature = "verge-dev"))]
        pub const SINGLETON_SERVER: u16 = 33331;
        #[cfg(feature = "verge-dev")]
        pub const SINGLETON_SERVER: u16 = 11233;
    }
}

pub mod timing {
    use super::Duration;

    pub const CONFIG_UPDATE_DEBOUNCE: Duration = Duration::from_millis(300);
    pub const EVENT_EMIT_DELAY: Duration = Duration::from_millis(20);
    pub const STARTUP_ERROR_DELAY: Duration = Duration::from_secs(2);
    pub const CORE_RELOAD_TIMEOUT: Duration = Duration::from_secs(10);
    /// ApplyConfig often tears down the named pipe / unix socket before the first
    /// PUT /configs response is written; wait this long then retry once.
    pub const CORE_RELOAD_RETRY_DELAY: Duration = Duration::from_millis(300);
    pub const CORE_RELOAD_ATTEMPTS: u32 = 2;
    pub const CORE_SELECT_NODE_TIMEOUT: Duration = Duration::from_secs(3);

    pub const SERVICE_WAIT_MAX: Duration = Duration::from_millis(3000);
    pub const SERVICE_WAIT_INTERVAL: Duration = Duration::from_millis(200);
}

pub mod files {
    pub const RUNTIME_CONFIG: &str = "clash-verge.yaml";
    pub const CHECK_CONFIG: &str = "clash-verge-check.yaml";
    pub const DNS_CONFIG: &str = "dns_config.yaml";
    pub const WINDOW_STATE: &str = "window_state.json";
    /// 前端 UI 偏好（如连接表列顺序），随备份 zip 打包
    pub const UI_PREFERENCES: &str = "ui-preferences.json";
    /// 节点价格层级与倍率配置（三端与 WebDAV 同步）
    pub const PROXY_PRICING: &str = "proxy-pricing.json";
}

pub mod tun {
    pub const DEFAULT_STACK: &str = "gvisor";

    pub const DNS_HIJACK: &[&str] = &["any:53"];
}

/// 代理页「屏蔽广告」关闭时记录 `rules` 中广告规则位置，热开关恢复时用；Mihomo 会忽略未知顶层键。
pub mod proxy_ads {
    pub const RULE_INDEX_KEY: &str = "proxy-ads-rule-index";
    /// 已废弃：不再维护 nameserver-policy 快照，保留常量供旧配置清理引用。
    pub const NS_POLICY_INDEX_KEY: &str = "proxy-ads-ns-policy-index";
    pub const NS_POLICY_VALUE_SNAPSHOT_KEY: &str = "proxy-ads-ns-policy-value";
}
