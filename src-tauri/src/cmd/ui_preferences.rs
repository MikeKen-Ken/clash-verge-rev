use super::CmdResult;
use crate::{
    cmd::StringifyErr as _,
    feat::{self, ConnectionTableUiState, GroupRegionFilterRule},
};
use std::collections::HashMap;

/// 将连接表列顺序与列显示状态写入磁盘，供备份打包
#[tauri::command]
pub async fn save_connection_table_ui(order: Vec<String>, visibility: HashMap<String, bool>) -> CmdResult<()> {
    feat::save_connection_table_ui(order, visibility).await.stringify_err()
}

/// 读取已持久化的连接表 UI 状态（还原备份后由前端写回 localStorage）
#[tauri::command]
pub async fn get_connection_table_ui() -> CmdResult<ConnectionTableUiState> {
    feat::get_connection_table_ui().await.stringify_err()
}

/// 将各策略组独立的订阅排除状态写入磁盘，供备份打包
#[tauri::command]
pub async fn save_group_subscription_inclusion(inclusion: HashMap<String, HashMap<String, bool>>) -> CmdResult<()> {
    feat::save_group_subscription_inclusion(inclusion)
        .await
        .stringify_err()
}

/// 读取已持久化的策略组订阅勾选状态（还原备份后由前端写回 localStorage）
#[tauri::command]
pub async fn get_group_subscription_inclusion() -> CmdResult<Option<HashMap<String, HashMap<String, bool>>>> {
    feat::get_group_subscription_inclusion().await.stringify_err()
}

/// 将各策略组独立的国家/地区过滤规则写入磁盘，供备份打包
#[tauri::command]
pub async fn save_group_region_filter(filter: HashMap<String, GroupRegionFilterRule>) -> CmdResult<()> {
    feat::save_group_region_filter(filter).await.stringify_err()
}

/// 读取已持久化的策略组国家/地区过滤规则（还原备份后由前端写回 localStorage）
#[tauri::command]
pub async fn get_group_region_filter() -> CmdResult<Option<HashMap<String, GroupRegionFilterRule>>> {
    feat::get_group_region_filter().await.stringify_err()
}
