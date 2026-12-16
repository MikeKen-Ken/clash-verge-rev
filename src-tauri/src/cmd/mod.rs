use anyhow::Result;
use smartstring::alias::String;

pub type CmdResult<T = ()> = Result<T, String>;

// Command modules
pub mod app;
pub mod app_update;
pub mod backup;
pub mod clash;
pub mod connectivity;
pub mod lan_port;
pub mod lightweight;
pub mod network;
pub mod network_diagnostics;
pub mod process_icon;
pub mod profile;
pub mod profile_activation;
pub mod proxy;
pub mod runtime;
pub mod runtime_share;
pub mod runtime_yaml_publish;
pub mod runtime_yaml_transfer;
pub mod save_profile;
pub mod service;
pub mod session_rules;
pub mod system;
pub mod ui_preferences;
pub mod uwp;
pub mod validate;
pub mod verge;
pub mod webdav;
pub mod windows_firewall;

// Re-export all command functions for backwards compatibility
pub use app::*;
pub use app_update::*;
pub use backup::*;
pub use clash::*;
pub use connectivity::*;
pub use lan_port::*;
pub use lightweight::*;
pub use network::*;
pub use network_diagnostics::*;
pub use profile::*;
pub use profile_activation::*;
pub use proxy::*;
pub use runtime::*;
pub use runtime_share::*;
pub use runtime_yaml_transfer::*;
pub use save_profile::*;
pub use service::*;
pub use session_rules::*;
pub use system::*;
pub use ui_preferences::*;
pub use uwp::*;
pub use validate::*;
pub use verge::*;
pub use webdav::*;
pub use windows_firewall::*;

pub trait StringifyErr<T> {
    fn stringify_err(self) -> CmdResult<T>;
    fn stringify_err_log<F>(self, log_fn: F) -> CmdResult<T>
    where
        F: Fn(&str);
}

impl<T, E: std::fmt::Display> StringifyErr<T> for Result<T, E> {
    fn stringify_err(self) -> CmdResult<T> {
        self.map_err(|e| e.to_string().into())
    }

    fn stringify_err_log<F>(self, log_fn: F) -> CmdResult<T>
    where
        F: Fn(&str),
    {
        self.map_err(|e| {
            let msg = String::from(e.to_string());
            log_fn(&msg);
            msg
        })
    }
}
