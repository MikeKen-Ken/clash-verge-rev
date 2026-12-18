//! Language-independent Windows Firewall status query and reversible per-executable allow/remove rules.
//! Covers dynamic ephemeral ports used by runtime config QR sharing (both IPv4 LAN and public IPv6).

#[cfg(any(target_os = "windows", test))]
use std::collections::HashMap;
use std::path::Path;

use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64_STANDARD};
use serde::Serialize;

use crate::cmd::CmdResult;

#[cfg(any(target_os = "windows", test))]
pub const WINDOWS_FIREWALL_RULE_NAME: &str = "RocketX";

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WindowsFirewallState {
    /// One of `"allowed"`, `"not_configured"`, `"unsupported"`, `"unknown"`.
    pub status: String,
    pub executable_path: Option<String>,
    pub detail: Option<String>,
}

#[cfg(not(target_os = "windows"))]
impl WindowsFirewallState {
    fn unsupported() -> Self {
        Self {
            status: "unsupported".to_string(),
            executable_path: None,
            detail: None,
        }
    }
}

#[cfg(any(target_os = "windows", test))]
fn escape_ps_single_quoted(value: &str) -> String {
    let mut escaped = String::with_capacity(value.len());
    for ch in value.chars() {
        if matches!(ch, '\'' | '\u{2018}' | '\u{2019}' | '\u{201A}' | '\u{201B}') {
            escaped.push(ch);
        }
        escaped.push(ch);
    }
    escaped
}

/// Normalizes a Windows executable/installer path by stripping `\\?\` and converting `\\?\UNC\` to `\\`.
pub(crate) fn normalize_windows_path(path: &Path) -> String {
    let simplified = dunce::simplified(path);
    let raw = simplified.to_string_lossy();
    if let Some(unc) = raw.strip_prefix(r"\\?\UNC\") {
        return format!(r"\\{unc}");
    }
    if let Some(rest) = raw.strip_prefix(r"\\?\") {
        return rest.to_owned();
    }
    raw.into_owned()
}

/// Encodes a PowerShell script as UTF-16LE Base64 for `-EncodedCommand` (Unicode & quoting safe).
pub(crate) fn encode_powershell_command(script: &str) -> String {
    let mut bytes = Vec::with_capacity(script.len() * 2);
    for unit in script.encode_utf16() {
        bytes.extend_from_slice(&unit.to_le_bytes());
    }
    BASE64_STANDARD.encode(bytes)
}

#[cfg(any(target_os = "windows", test))]
pub(crate) fn build_query_powershell_script(executable_path: &str) -> String {
    let mut names = vec![WINDOWS_FIREWALL_RULE_NAME.to_string()];
    if let Some(base) = Path::new(executable_path.trim())
        .file_name()
        .and_then(|s| s.to_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if !names.iter().any(|n| n.eq_ignore_ascii_case(base)) {
            names.push(base.to_string());
        }
    }

    let name_literals = names
        .iter()
        .map(|n| format!("'{}'", escape_ps_single_quoted(n)))
        .collect::<Vec<_>>()
        .join(", ");

    format!(
        "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8\n\
$rules = @(Get-NetFirewallRule -DisplayName @({name_literals}) -ErrorAction SilentlyContinue | ForEach-Object {{\n\
  $f = $_ | Get-NetFirewallApplicationFilter\n\
  [PSCustomObject]@{{\n\
    Enabled = $_.Enabled.ToString()\n\
    Direction = $_.Direction.ToString()\n\
    Action = $_.Action.ToString()\n\
    Program = $f.Program\n\
  }}\n\
}})\n\
if ($rules.Count -eq 0) {{ '[]' }} else {{ $rules | ConvertTo-Json -Compress }}"
    )
}

#[cfg(any(target_os = "windows", test))]
pub(crate) fn build_allow_powershell_script(executable_path: &str) -> String {
    let escaped_path = escape_ps_single_quoted(executable_path.trim());
    let rule = escape_ps_single_quoted(WINDOWS_FIREWALL_RULE_NAME);
    format!(
        "Get-NetFirewallRule -DisplayName '{rule}' -ErrorAction SilentlyContinue | Where-Object {{ ($_ | Get-NetFirewallApplicationFilter).Program -eq '{escaped_path}' }} | Remove-NetFirewallRule -ErrorAction SilentlyContinue\n\
New-NetFirewallRule -DisplayName '{rule}' -Direction Inbound -Action Allow -Program '{escaped_path}' -Profile Any -Enabled True | Out-Null"
    )
}

#[cfg(any(target_os = "windows", test))]
pub(crate) fn build_remove_powershell_script(executable_path: Option<&str>) -> String {
    let rule = escape_ps_single_quoted(WINDOWS_FIREWALL_RULE_NAME);
    if let Some(clean_path) = executable_path.map(str::trim).filter(|s| !s.is_empty()) {
        let escaped_path = escape_ps_single_quoted(clean_path);
        return format!(
            "Get-NetFirewallRule -DisplayName '{rule}' -ErrorAction SilentlyContinue | Where-Object {{ ($_ | Get-NetFirewallApplicationFilter).Program -eq '{escaped_path}' }} | Remove-NetFirewallRule -ErrorAction SilentlyContinue"
        );
    }
    format!("Remove-NetFirewallRule -DisplayName '{rule}' -ErrorAction SilentlyContinue")
}

#[cfg(any(target_os = "windows", test))]
pub(crate) fn expand_env_vars(input: &str, env: &HashMap<String, String>) -> String {
    if !input.contains('%') || env.is_empty() {
        return input.to_string();
    }
    let upper_env: HashMap<String, &str> = env
        .iter()
        .map(|(k, v)| (k.to_ascii_uppercase(), v.as_str()))
        .collect();

    let mut out = String::with_capacity(input.len());
    let bytes = input.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if let Some(rel_end) = input[i + 1..].find('%') {
                let end = i + 1 + rel_end;
                let key = &input[i + 1..end];
                if !key.is_empty() {
                    if let Some(val) = upper_env.get(&key.to_ascii_uppercase()) {
                        out.push_str(val);
                        i = end + 1;
                        continue;
                    }
                }
            }
        }
        let Some(ch) = input[i..].chars().next() else {
            break;
        };
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

#[cfg(any(target_os = "windows", test))]
fn normalize_executable_path(raw_path: &str, env: &HashMap<String, String>) -> String {
    let expanded = expand_env_vars(raw_path.trim(), env);
    let mut normalized = expanded.replace('/', "\\");
    while normalized.contains("\\\\") {
        // Preserve leading UNC `\\` if present.
        if let Some(rest) = normalized.strip_prefix("\\\\") {
            let collapsed = rest.replace("\\\\", "\\");
            normalized = format!("\\\\{collapsed}");
            break;
        }
        normalized = normalized.replace("\\\\", "\\");
    }
    normalized.trim_end_matches('\\').to_ascii_lowercase()
}

#[cfg(any(target_os = "windows", test))]
fn json_is_true(value: Option<&serde_json::Value>) -> bool {
    match value {
        Some(serde_json::Value::Bool(b)) => *b,
        Some(serde_json::Value::Number(n)) => n.as_i64() == Some(1),
        Some(serde_json::Value::String(s)) => {
            let s = s.trim().to_ascii_lowercase();
            s == "true" || s == "1"
        }
        _ => false,
    }
}

#[cfg(any(target_os = "windows", test))]
fn json_is_inbound(value: Option<&serde_json::Value>) -> bool {
    match value {
        Some(serde_json::Value::Number(n)) => n.as_i64() == Some(1),
        Some(serde_json::Value::String(s)) => {
            let s = s.trim().to_ascii_lowercase();
            s == "inbound" || s == "1"
        }
        _ => false,
    }
}

#[cfg(any(target_os = "windows", test))]
fn json_is_allow(value: Option<&serde_json::Value>) -> bool {
    match value {
        Some(serde_json::Value::Number(n)) => n.as_i64() == Some(2),
        Some(serde_json::Value::String(s)) => {
            let s = s.trim().to_ascii_lowercase();
            s == "allow" || s == "2"
        }
        _ => false,
    }
}

#[cfg(any(target_os = "windows", test))]
fn json_is_block(value: Option<&serde_json::Value>) -> bool {
    match value {
        Some(serde_json::Value::Number(n)) => n.as_i64() == Some(4),
        Some(serde_json::Value::String(s)) => {
            let s = s.trim().to_ascii_lowercase();
            s == "block" || s == "4"
        }
        _ => false,
    }
}

/// Parses PowerShell `Get-NetFirewallRule` JSON output regardless of OS UI locale.
#[cfg(any(target_os = "windows", test))]
pub(crate) fn parse_firewall_query_json(
    raw_json: &str,
    executable_path: &str,
    env: &HashMap<String, String>,
) -> &'static str {
    let trimmed = raw_json.trim();
    if trimmed.is_empty() {
        return "not_configured";
    }

    let decoded: serde_json::Value = match serde_json::from_str(trimmed) {
        Ok(v) => v,
        Err(_) => return "unknown",
    };

    let entries: Vec<&serde_json::Value> = match &decoded {
        serde_json::Value::Array(arr) => arr.iter().collect(),
        serde_json::Value::Object(_) => vec![&decoded],
        _ => return "not_configured",
    };

    let expected_path = normalize_executable_path(executable_path, env);
    let mut has_matching_allow = false;

    for entry in entries {
        let Some(obj) = entry.as_object() else {
            continue;
        };
        if !json_is_true(obj.get("Enabled")) || !json_is_inbound(obj.get("Direction")) {
            continue;
        }
        let Some(raw_program) = obj.get("Program").and_then(|v| v.as_str()) else {
            continue;
        };
        if raw_program.trim().is_empty() {
            continue;
        }
        if normalize_executable_path(raw_program, env) != expected_path {
            continue;
        }
        if json_is_block(obj.get("Action")) {
            // Explicit Windows Firewall Block overrides Allow rules.
            return "not_configured";
        }
        if json_is_allow(obj.get("Action")) {
            has_matching_allow = true;
        }
    }

    if has_matching_allow {
        "allowed"
    } else {
        "not_configured"
    }
}

#[cfg(target_os = "windows")]
mod platform {
    use super::*;
    use deelevate::{PrivilegeLevel, Token};
    use runas::Command as RunasCommand;
    use std::os::windows::process::CommandExt as _;
    use std::process::Command as StdCommand;

    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    fn current_exe_path() -> Result<String, String> {
        let exe = std::env::current_exe().map_err(|e| format!("failed to locate current executable: {e}"))?;
        Ok(normalize_windows_path(&exe))
    }

    fn run_powershell_hidden(script: &str) -> Result<std::process::Output, String> {
        let encoded = encode_powershell_command(script);
        StdCommand::new("powershell.exe")
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-WindowStyle",
                "Hidden",
                "-EncodedCommand",
                &encoded,
            ])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .map_err(|e| format!("failed to run powershell.exe: {e}"))
    }

    fn run_powershell_elevated(script: &str) -> Result<bool, String> {
        let encoded = encode_powershell_command(script);
        let args = [
            "-NoProfile",
            "-NonInteractive",
            "-WindowStyle",
            "Hidden",
            "-EncodedCommand",
            encoded.as_str(),
        ];

        let already_elevated = Token::with_current_process()
            .and_then(|t| t.privilege_level())
            .map(|level| !matches!(level, PrivilegeLevel::NotPrivileged))
            .unwrap_or(false);

        if already_elevated {
            let status = StdCommand::new("powershell.exe")
                .args(args)
                .creation_flags(CREATE_NO_WINDOW)
                .status()
                .map_err(|e| format!("failed to run elevated powershell.exe: {e}"))?;
            return Ok(status.success());
        }

        let status = RunasCommand::new("powershell.exe")
            .args(&args)
            .show(false)
            .status()
            .map_err(|e| format!("failed to elevate powershell.exe: {e}"))?;
        Ok(status.success())
    }

    pub fn query_status_blocking() -> WindowsFirewallState {
        let exe_path = match current_exe_path() {
            Ok(p) => p,
            Err(e) => {
                return WindowsFirewallState {
                    status: "unknown".to_string(),
                    executable_path: None,
                    detail: Some(e),
                };
            }
        };

        let script = build_query_powershell_script(&exe_path);
        match run_powershell_hidden(&script) {
            Ok(output) => {
                if !output.status.success() {
                    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
                    return WindowsFirewallState {
                        status: "unknown".to_string(),
                        executable_path: Some(exe_path),
                        detail: if stderr.is_empty() { None } else { Some(stderr) },
                    };
                }
                let stdout = String::from_utf8_lossy(&output.stdout);
                let env: HashMap<String, String> = std::env::vars().collect();
                let status = parse_firewall_query_json(&stdout, &exe_path, &env);
                WindowsFirewallState {
                    status: status.to_string(),
                    executable_path: Some(exe_path),
                    detail: None,
                }
            }
            Err(e) => WindowsFirewallState {
                status: "unknown".to_string(),
                executable_path: Some(exe_path),
                detail: Some(e),
            },
        }
    }

    pub fn allow_app_blocking() -> WindowsFirewallState {
        let exe_path = match current_exe_path() {
            Ok(p) => p,
            Err(e) => {
                return WindowsFirewallState {
                    status: "unknown".to_string(),
                    executable_path: None,
                    detail: Some(e),
                };
            }
        };

        let script = build_allow_powershell_script(&exe_path);
        let run_res = run_powershell_elevated(&script);
        let mut refreshed = query_status_blocking();
        if refreshed.status != "allowed" {
            if let Err(e) = run_res {
                refreshed.detail = refreshed.detail.or(Some(e));
            } else if matches!(run_res, Ok(false)) {
                refreshed.detail = refreshed
                    .detail
                    .or_else(|| Some("UAC elevation canceled or failed".to_string()));
            }
        }
        refreshed
    }

    pub fn remove_rules_blocking() -> WindowsFirewallState {
        let exe_path = match current_exe_path() {
            Ok(p) => p,
            Err(e) => {
                return WindowsFirewallState {
                    status: "unknown".to_string(),
                    executable_path: None,
                    detail: Some(e),
                };
            }
        };

        let script = build_remove_powershell_script(Some(&exe_path));
        let run_res = run_powershell_elevated(&script);
        let mut refreshed = query_status_blocking();
        if refreshed.status == "allowed" {
            if let Err(e) = run_res {
                refreshed.detail = refreshed.detail.or(Some(e));
            } else if matches!(run_res, Ok(false)) {
                refreshed.detail = refreshed
                    .detail
                    .or_else(|| Some("UAC elevation canceled or failed".to_string()));
            }
        }
        refreshed
    }
}

#[cfg(not(target_os = "windows"))]
mod platform {
    use super::*;

    pub fn query_status_blocking() -> WindowsFirewallState {
        WindowsFirewallState::unsupported()
    }

    pub fn allow_app_blocking() -> WindowsFirewallState {
        WindowsFirewallState::unsupported()
    }

    pub fn remove_rules_blocking() -> WindowsFirewallState {
        WindowsFirewallState::unsupported()
    }
}

#[tauri::command]
pub async fn get_windows_firewall_status() -> CmdResult<WindowsFirewallState> {
    tokio::task::spawn_blocking(platform::query_status_blocking)
        .await
        .map_err(|e| e.to_string().into())
}

#[tauri::command]
pub async fn allow_windows_firewall() -> CmdResult<WindowsFirewallState> {
    tokio::task::spawn_blocking(platform::allow_app_blocking)
        .await
        .map_err(|e| e.to_string().into())
}

#[tauri::command]
pub async fn remove_windows_firewall_rules() -> CmdResult<WindowsFirewallState> {
    tokio::task::spawn_blocking(platform::remove_rules_blocking)
        .await
        .map_err(|e| e.to_string().into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_single_and_array_rules_with_env_expansion() {
        let mut env = HashMap::new();
        env.insert("ProgramFiles".to_string(), r"C:\Program Files".to_string());

        let exe = r"C:\Program Files\RocketX\rocketx.exe";
        let single_json = r#"{"Enabled":"True","Direction":"Inbound","Action":"Allow","Program":"%ProgramFiles%\\RocketX\\rocketx.exe"}"#;
        assert_eq!(parse_firewall_query_json(single_json, exe, &env), "allowed");

        let block_override_json = r#"[
            {"Enabled":"True","Direction":"Inbound","Action":"Allow","Program":"C:\\Program Files\\RocketX\\rocketx.exe"},
            {"Enabled":"True","Direction":"Inbound","Action":"Block","Program":"C:\\Program Files\\RocketX\\rocketx.exe"}
        ]"#;
        assert_eq!(parse_firewall_query_json(block_override_json, exe, &env), "not_configured");

        let wrong_program_json = r#"[{"Enabled":"True","Direction":"Inbound","Action":"Allow","Program":"C:\\Other\\rocketx.exe"}]"#;
        assert_eq!(parse_firewall_query_json(wrong_program_json, exe, &env), "not_configured");

        assert_eq!(parse_firewall_query_json("[]", exe, &env), "not_configured");
        assert_eq!(parse_firewall_query_json("not-json", exe, &env), "unknown");
    }

    #[test]
    fn allow_and_remove_scripts_escape_single_quotes() {
        let allow = build_allow_powershell_script(r"C:\Users\O'Brien\rocketx.exe");
        assert!(allow.contains(r"'C:\Users\O''Brien\rocketx.exe'"));
        assert!(allow.contains("New-NetFirewallRule"));

        let remove = build_remove_powershell_script(Some(r"C:\Users\O'Brien\rocketx.exe"));
        assert!(remove.contains(r"'C:\Users\O''Brien\rocketx.exe'"));
        assert!(remove.contains("Remove-NetFirewallRule"));
    }

    #[test]
    fn scripts_escape_unicode_curly_single_quotes() {
        let path = "C:\\Users\\Ken\u{2018}a\u{2019}b\u{201A}c\u{201B}d's\\rocket\u{2019}x.exe";
        let expected_path =
            "'C:\\Users\\Ken\u{2018}\u{2018}a\u{2019}\u{2019}b\u{201A}\u{201A}c\u{201B}\u{201B}d''s\\rocket\u{2019}\u{2019}x.exe'";

        let allow = build_allow_powershell_script(path);
        assert!(allow.contains(expected_path));

        let remove = build_remove_powershell_script(Some(path));
        assert!(remove.contains(expected_path));

        let query = build_query_powershell_script(path);
        assert!(query.contains("'rocket\u{2019}\u{2019}x.exe'"));
    }
}
