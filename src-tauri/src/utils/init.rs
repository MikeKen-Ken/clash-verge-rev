// #[cfg(not(feature = "tracing"))]
use crate::{
    config::{Config, IClashTemp, IProfiles, IVerge},
    constants,
    core::handle,
    logging,
    process::AsyncHandler,
    utils::{
        dirs::{self, PathBufExec as _},
        help,
    },
};
use anyhow::Result;
use chrono::{Local, TimeZone as _};
use clash_verge_logging::Type;
use std::path::PathBuf;
use tauri_plugin_shell::ShellExt as _;
use tokio::fs;

// TODO flexi_logger 提供了最大保留天数，或许我们应该用内置删除log文件
/// 解析主程序、sidecar 与 service 日志文件名中的日期（支持 `YYYY-MM-DD_HH-MM-SS(.restart-XXXX)?.log`、
/// `sidecar_YYYY-MM-DD_...`、`service_YYYY-MM-DD_...` 以及旧格式 `YYYY-MM-DD-HH.log`）；`latest.log` 系列返回 `None`。
fn parse_log_date(file_name: &str) -> Option<chrono::NaiveDate> {
    if !file_name.ends_with(".log") || file_name.ends_with("latest.log") {
        return None;
    }
    let stem = &file_name[..file_name.len() - 4];
    let date_part = stem
        .strip_prefix("sidecar_")
        .or_else(|| stem.strip_prefix("service_"))
        .unwrap_or(stem);
    let prefix = date_part.get(..10)?;
    chrono::NaiveDate::parse_from_str(prefix, "%Y-%m-%d").ok()
}

fn is_active_latest_log(file_name: &str) -> bool {
    matches!(file_name, "latest.log" | "sidecar_latest.log" | "service_latest.log")
}

async fn clean_log_dir(dir: &std::path::Path, keep_days: i64, now: chrono::DateTime<Local>) -> Result<usize> {
    if !dir.exists() {
        return Ok(0);
    }
    let mut deleted = 0usize;
    let mut read_dir = fs::read_dir(dir).await?;
    while let Some(entry) = read_dir.next_entry().await? {
        let file_name_os = entry.file_name();
        let file_name = file_name_os.to_string_lossy();
        if !file_name.ends_with(".log") || is_active_latest_log(&file_name) {
            continue;
        }

        let file_time = if let Some(date) = parse_log_date(&file_name)
            && let Some(naive_dt) = date.and_hms_opt(0, 0, 0)
            && let Some(local_dt) = Local.from_local_datetime(&naive_dt).single()
        {
            local_dt
        } else if let Ok(meta) = entry.metadata().await
            && let Ok(modified) = meta.modified()
        {
            chrono::DateTime::<Local>::from(modified)
        } else {
            continue;
        };

        if now.signed_duration_since(file_time).num_days() > keep_days {
            if entry.path().remove_if_exists().await.is_ok() {
                deleted += 1;
                logging!(info, Type::Setup, "delete log file: {}", file_name);
            }
        }
    }
    Ok(deleted)
}

/// 删除log文件
pub async fn delete_log() -> Result<()> {
    let log_dir = dirs::app_logs_dir()?;
    if !log_dir.exists() {
        return Ok(());
    }

    let auto_log_clean = {
        let verge = Config::verge().await;
        let verge = verge.data_arc();
        verge.auto_log_clean.unwrap_or(0)
    };

    // 1: 1天, 2: 7天, 3: 30天, 4: 90天
    let day = match auto_log_clean {
        1 => 1,
        2 => 7,
        3 => 30,
        4 => 90,
        _ => return Ok(()),
    };

    logging!(info, Type::Setup, "try to delete log files, day: {}", day);

    let now = Local::now();
    let _ = clean_log_dir(&log_dir, day, now).await?;
    let _ = clean_log_dir(&log_dir.join("sidecar"), day, now).await?;
    let _ = clean_log_dir(&log_dir.join("service"), day, now).await?;

    Ok(())
}

/// 初始化DNS配置文件
async fn init_dns_config() -> Result<()> {
    use serde_yaml_ng::Value;

    // 创建DNS子配置
    let dns_config = serde_yaml_ng::Mapping::from_iter([
        ("enable".into(), Value::Bool(true)),
        ("listen".into(), Value::String(":53".into())),
        ("enhanced-mode".into(), Value::String("fake-ip".into())),
        ("fake-ip-range".into(), Value::String("198.18.0.1/16".into())),
        ("fake-ip-filter-mode".into(), Value::String("blacklist".into())),
        ("prefer-h3".into(), Value::Bool(false)),
        ("respect-rules".into(), Value::Bool(false)),
        ("use-hosts".into(), Value::Bool(false)),
        ("use-system-hosts".into(), Value::Bool(false)),
        (
            "fake-ip-filter".into(),
            Value::Sequence(vec![
                Value::String("*.lan".into()),
                Value::String("*.local".into()),
                Value::String("*.arpa".into()),
                Value::String("time.*.com".into()),
                Value::String("ntp.*.com".into()),
                Value::String("time.*.com".into()),
                Value::String("+.market.xiaomi.com".into()),
                Value::String("localhost.ptlogin2.qq.com".into()),
                Value::String("*.msftncsi.com".into()),
                Value::String("www.msftconnecttest.com".into()),
            ]),
        ),
        (
            "default-nameserver".into(),
            Value::Sequence(vec![
                Value::String("system".into()),
                Value::String("223.6.6.6".into()),
                Value::String("8.8.8.8".into()),
                Value::String("2400:3200::1".into()),
                Value::String("2001:4860:4860::8888".into()),
            ]),
        ),
        (
            "nameserver".into(),
            Value::Sequence(vec![
                Value::String("8.8.8.8".into()),
                Value::String("https://doh.pub/dns-query".into()),
                Value::String("https://dns.alidns.com/dns-query".into()),
            ]),
        ),
        ("fallback".into(), Value::Sequence(vec![])),
        (
            "nameserver-policy".into(),
            Value::Mapping(serde_yaml_ng::Mapping::new()),
        ),
        (
            "proxy-server-nameserver".into(),
            Value::Sequence(vec![
                Value::String("https://doh.pub/dns-query".into()),
                Value::String("https://dns.alidns.com/dns-query".into()),
                Value::String("tls://223.5.5.5".into()),
            ]),
        ),
        ("direct-nameserver".into(), Value::Sequence(vec![])),
        ("direct-nameserver-follow-policy".into(), Value::Bool(false)),
        (
            "fallback-filter".into(),
            Value::Mapping(serde_yaml_ng::Mapping::from_iter([
                ("geoip".into(), Value::Bool(true)),
                ("geoip-code".into(), Value::String("CN".into())),
                (
                    "ipcidr".into(),
                    Value::Sequence(vec![
                        Value::String("240.0.0.0/4".into()),
                        Value::String("0.0.0.0/32".into()),
                    ]),
                ),
                (
                    "domain".into(),
                    Value::Sequence(vec![
                        Value::String("+.google.com".into()),
                        Value::String("+.facebook.com".into()),
                        Value::String("+.youtube.com".into()),
                    ]),
                ),
            ])),
        ),
    ]);

    // 获取默认DNS和host配置
    let default_dns_config = serde_yaml_ng::Mapping::from_iter([
        ("dns".into(), Value::Mapping(dns_config)),
        ("hosts".into(), Value::Mapping(serde_yaml_ng::Mapping::new())),
    ]);

    // 检查DNS配置文件是否存在
    let app_dir = dirs::app_home_dir()?;
    let dns_path = app_dir.join(constants::files::DNS_CONFIG);

    if !dns_path.exists() {
        logging!(info, Type::Setup, "Creating default DNS config file");
        help::save_yaml(&dns_path, &default_dns_config, Some("# Clash Verge DNS Config")).await?;
    }

    Ok(())
}

/// 确保目录结构存在
async fn ensure_directories() -> Result<()> {
    let directories = [
        ("app_home", dirs::app_home_dir()?),
        ("app_profiles", dirs::app_profiles_dir()?),
        ("app_logs", dirs::app_logs_dir()?),
    ];

    for (name, dir) in directories {
        if !dir.exists() {
            fs::create_dir_all(&dir)
                .await
                .map_err(|e| anyhow::anyhow!("Failed to create {} directory {:?}: {}", name, dir, e))?;
            logging!(info, Type::Setup, "Created {} directory: {:?}", name, dir);
        }
    }

    Ok(())
}

/// 初始化配置文件
async fn initialize_config_files() -> Result<()> {
    if let Ok(path) = dirs::clash_path()
        && !path.exists()
    {
        let template = IClashTemp::template().0;
        help::save_yaml(&path, &template, Some("# Clash Verge"))
            .await
            .map_err(|e| anyhow::anyhow!("Failed to create clash config: {}", e))?;
        logging!(info, Type::Setup, "Created clash config at {:?}", path);
    }

    if let Ok(path) = dirs::verge_path()
        && !path.exists()
    {
        let template = IVerge::template();
        help::save_yaml(&path, &template, Some("# Clash Verge"))
            .await
            .map_err(|e| anyhow::anyhow!("Failed to create verge config: {}", e))?;
        logging!(info, Type::Setup, "Created verge config at {:?}", path);
    }

    if let Ok(path) = dirs::profiles_path()
        && !path.exists()
    {
        let template = IProfiles::default();
        help::save_yaml(&path, &template, Some("# Clash Verge"))
            .await
            .map_err(|e| anyhow::anyhow!("Failed to create profiles config: {}", e))?;
        logging!(info, Type::Setup, "Created profiles config at {:?}", path);
    }

    // 验证并修正verge配置
    IVerge::validate_and_fix_config()
        .await
        .map_err(|e| anyhow::anyhow!("Failed to validate verge config: {}", e))?;

    Ok(())
}

/// Initialize all the config files
/// before tauri setup
pub async fn init_config() -> Result<()> {
    // We do not need init_portable_flag here anymore due to lib.rs will to the things
    // let _ = dirs::init_portable_flag();

    // We do not need init_log here anymore due to resolve will to the things
    // if let Err(e) = init_log().await {
    //     eprintln!("Failed to initialize logging: {}", e);
    // }

    ensure_directories().await?;

    initialize_config_files().await?;

    AsyncHandler::spawn(|| async {
        if let Err(e) = delete_log().await {
            logging!(warn, Type::Setup, "Failed to clean old logs: {}", e);
        }
        logging!(info, Type::Setup, "后台日志清理任务完成");
    });

    if let Err(e) = init_dns_config().await {
        logging!(warn, Type::Setup, "DNS config initialization failed: {}", e);
    }

    Ok(())
}

/// initialize app resources
/// after tauri setup
pub async fn init_resources() -> Result<()> {
    let app_dir = dirs::app_home_dir()?;
    let res_dir = dirs::app_resources_dir()?;

    if !app_dir.exists() {
        std::mem::drop(fs::create_dir_all(&app_dir).await);
    }
    if !res_dir.exists() {
        std::mem::drop(fs::create_dir_all(&res_dir).await);
    }

    let file_list = ["Country.mmdb", "geoip.dat", "geosite.dat"];

    // copy the resource file
    // if the source file is newer than the destination file, copy it over
    for file in file_list.iter() {
        let src_path = res_dir.join(file);
        let dest_path = app_dir.join(file);

        if src_path.exists() && !dest_path.exists() {
            handle_copy(&src_path, &dest_path, file).await;
            continue;
        }

        let src_modified = fs::metadata(&src_path).await.and_then(|m| m.modified());
        let dest_modified = fs::metadata(&dest_path).await.and_then(|m| m.modified());

        match (src_modified, dest_modified) {
            (Ok(src_modified), Ok(dest_modified)) => {
                if src_modified > dest_modified {
                    handle_copy(&src_path, &dest_path, file).await;
                }
            }
            _ => {
                logging!(debug, Type::Setup, "failed to get modified '{}'", file);
                handle_copy(&src_path, &dest_path, file).await;
            }
        };
    }

    Ok(())
}

#[cfg(any(target_os = "windows", test))]
fn build_windows_scheme_registry_values(exe_path: &std::path::Path) -> (String, String) {
    let app_exe = crate::cmd::windows_firewall::normalize_windows_path(exe_path);
    let default_icon = format!("\"{app_exe}\",0");
    let command = format!("\"{app_exe}\" \"%1\"");
    (default_icon, command)
}

/// initialize url scheme
#[cfg(target_os = "windows")]
pub fn init_scheme() -> Result<()> {
    use tauri::utils::platform::current_exe;
    use winreg::{RegKey, enums::HKEY_CURRENT_USER};

    let app_exe = current_exe()?;
    let app_exe = dunce::canonicalize(&app_exe).unwrap_or(app_exe);
    let (default_icon_value, command_value) = build_windows_scheme_registry_values(&app_exe);

    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let (clash, _) = hkcu.create_subkey("Software\\Classes\\Clash")?;
    clash.set_value("", &"RocketX")?;
    clash.set_value("URL Protocol", &"RocketX URL Scheme Protocol")?;
    let (default_icon, _) = hkcu.create_subkey("Software\\Classes\\Clash\\DefaultIcon")?;
    default_icon.set_value("", &default_icon_value)?;
    let (command, _) = hkcu.create_subkey("Software\\Classes\\Clash\\Shell\\Open\\Command")?;
    command.set_value("", &command_value)?;

    Ok(())
}
#[cfg(target_os = "linux")]
pub fn init_scheme() -> Result<()> {
    const DESKTOP_FILE: &str = "clash-verge.desktop";

    for scheme in DEEP_LINK_SCHEMES {
        let handler = format!("x-scheme-handler/{scheme}");
        let output = std::process::Command::new("xdg-mime")
            .arg("default")
            .arg(DESKTOP_FILE)
            .arg(&handler)
            .output()?;
        if !output.status.success() {
            return Err(anyhow::anyhow!(
                "failed to set {handler}, {}",
                String::from_utf8_lossy(&output.stderr)
            ));
        }
    }

    crate::utils::linux::mime::ensure_mimeapps_entries(DESKTOP_FILE, DEEP_LINK_SCHEMES)?;
    Ok(())
}
#[cfg(target_os = "macos")]
pub const fn init_scheme() -> Result<()> {
    Ok(())
}

#[cfg(target_os = "linux")]
const DEEP_LINK_SCHEMES: &[&str] = &["clash", "clash-verge"];

const WINDOWS_STARTUP_SCRIPT_ENV: &str = "ROCKETX_STARTUP_SCRIPT";

#[derive(Debug, PartialEq, Eq)]
struct StartupScriptInvocation {
    program: &'static str,
    args: Vec<String>,
    env: Option<(&'static str, String)>,
}

fn build_startup_script_invocation(script_path: &str) -> Result<StartupScriptInvocation> {
    let path = std::path::Path::new(script_path);
    let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("");

    if ext.eq_ignore_ascii_case("sh") {
        return Ok(StartupScriptInvocation {
            program: "bash",
            args: vec![script_path.to_string()],
            env: None,
        });
    }

    if ext.eq_ignore_ascii_case("ps1") {
        let normalized = crate::cmd::windows_firewall::normalize_windows_path(path);
        return Ok(StartupScriptInvocation {
            program: "powershell.exe",
            args: vec![
                "-NoProfile".into(),
                "-NonInteractive".into(),
                "-ExecutionPolicy".into(),
                "Bypass".into(),
                "-File".into(),
                normalized,
            ],
            env: None,
        });
    }

    if ext.eq_ignore_ascii_case("bat") || ext.eq_ignore_ascii_case("cmd") {
        const BAT_WRAPPER: &str = "$ErrorActionPreference = 'Stop'\n\
            & $env:ROCKETX_STARTUP_SCRIPT\n\
            if ($null -ne $LASTEXITCODE) { exit $LASTEXITCODE }";
        let normalized = crate::cmd::windows_firewall::normalize_windows_path(path);
        let encoded = crate::cmd::windows_firewall::encode_powershell_command(BAT_WRAPPER);
        return Ok(StartupScriptInvocation {
            program: "powershell.exe",
            args: vec![
                "-NoProfile".into(),
                "-NonInteractive".into(),
                "-WindowStyle".into(),
                "Hidden".into(),
                "-EncodedCommand".into(),
                encoded,
            ],
            env: Some((WINDOWS_STARTUP_SCRIPT_ENV, normalized)),
        });
    }

    Err(anyhow::anyhow!("unsupported script extension: {}", script_path))
}

pub async fn startup_script() -> Result<()> {
    let app_handle = handle::Handle::app_handle();
    let script_path = {
        let verge = Config::verge().await;
        let verge = verge.data_arc();
        verge.startup_script.clone().unwrap_or_else(|| "".into())
    };

    if script_path.is_empty() {
        return Ok(());
    }

    let invocation = build_startup_script_invocation(script_path.as_str())?;

    let script_dir = PathBuf::from(script_path.as_str());
    if !script_dir.exists() {
        return Err(anyhow::anyhow!("script not found: {}", script_path));
    }

    let parent_dir = script_dir.parent();
    let working_dir = parent_dir.unwrap_or_else(|| script_dir.as_ref());

    let mut cmd = app_handle
        .shell()
        .command(invocation.program)
        .current_dir(working_dir)
        .args(invocation.args);
    if let Some((key, value)) = invocation.env {
        cmd = cmd.env(key, value);
    }
    let output = cmd.output().await?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let stdout = String::from_utf8_lossy(&output.stdout);
        let detail = if !stderr.trim().is_empty() {
            stderr.trim()
        } else {
            stdout.trim()
        };
        return Err(anyhow::anyhow!(
            "startup script failed (code={:?}): {}",
            output.status.code(),
            detail
        ));
    }

    Ok(())
}

async fn handle_copy(src: &PathBuf, dest: &PathBuf, file: &str) {
    match fs::copy(src, dest).await {
        Ok(_) => {
            logging!(debug, Type::Setup, "resources copied '{}'", file);
        }
        Err(err) => {
            logging!(
                error,
                Type::Setup,
                "failed to copy resources '{}' to '{:?}', {}",
                file,
                dest,
                err
            );
        }
    };
}

#[cfg(test)]
mod tests {
    use super::{
        WINDOWS_STARTUP_SCRIPT_ENV, build_startup_script_invocation, build_windows_scheme_registry_values,
        clean_log_dir, parse_log_date,
    };
    use chrono::{Local, NaiveDate, TimeZone as _};
    use std::path::Path;

    #[test]
    fn parses_flexi_logger_main_sidecar_and_legacy_names() {
        assert_eq!(
            parse_log_date("2026-11-15_08-24-16.log"),
            NaiveDate::from_ymd_opt(2026, 11, 15)
        );
        assert_eq!(
            parse_log_date("2026-11-15_08-24-16.restart-0000.log"),
            NaiveDate::from_ymd_opt(2026, 11, 15)
        );
        assert_eq!(
            parse_log_date("sidecar_2026-12-06_08-48-24.restart-0000.log"),
            NaiveDate::from_ymd_opt(2026, 12, 6)
        );
        assert_eq!(
            parse_log_date("service_2026-12-01_10-00-00.log"),
            NaiveDate::from_ymd_opt(2026, 12, 1)
        );
        assert_eq!(
            parse_log_date("2026-11-08-16.log"),
            NaiveDate::from_ymd_opt(2026, 11, 8)
        );
        assert_eq!(parse_log_date("latest.log"), None);
        assert_eq!(parse_log_date("sidecar_latest.log"), None);
        assert_eq!(parse_log_date("service_latest.log"), None);
    }

    #[tokio::test]
    async fn clean_log_dir_removes_expired_logs_preserves_latest_and_handles_missing_dir() {
        let dir = std::env::temp_dir().join(format!(
            "clash-verge-log-clean-test-{}",
            nanoid::nanoid!(8)
        ));
        let sidecar = dir.join("sidecar");
        tokio::fs::create_dir_all(&sidecar).await.unwrap();

        for name in [
            "2026-11-15_08-24-16.log",
            "2026-11-15_08-24-16.restart-0000.log",
            "2026-12-06_11-38-14.log",
            "latest.log",
        ] {
            tokio::fs::write(dir.join(name), b"x").await.unwrap();
        }
        for name in [
            "sidecar_2026-11-15_08-24-16.log",
            "sidecar_2026-12-06_11-38-23.log",
            "sidecar_latest.log",
        ] {
            tokio::fs::write(sidecar.join(name), b"x").await.unwrap();
        }

        let now = Local
            .from_local_datetime(&NaiveDate::from_ymd_opt(2026, 12, 6).unwrap().and_hms_opt(12, 0, 0).unwrap())
            .single()
            .unwrap();

        assert_eq!(clean_log_dir(&dir, 1, now).await.unwrap(), 2);
        assert_eq!(clean_log_dir(&sidecar, 1, now).await.unwrap(), 1);
        assert_eq!(clean_log_dir(&dir.join("service"), 1, now).await.unwrap(), 0);

        assert!(!dir.join("2026-11-15_08-24-16.log").exists());
        assert!(!dir.join("2026-11-15_08-24-16.restart-0000.log").exists());
        assert!(dir.join("2026-12-06_11-38-14.log").exists());
        assert!(dir.join("latest.log").exists());

        assert!(!sidecar.join("sidecar_2026-11-15_08-24-16.log").exists());
        assert!(sidecar.join("sidecar_2026-12-06_11-38-23.log").exists());
        assert!(sidecar.join("sidecar_latest.log").exists());

        let _ = tokio::fs::remove_dir_all(&dir).await;
    }

    #[test]
    fn windows_scheme_registry_values_quote_and_normalize_exe_paths() {
        assert_eq!(
            build_windows_scheme_registry_values(Path::new(r"C:\Program Files\RocketX\rocketx.exe")),
            (
                r#""C:\Program Files\RocketX\rocketx.exe",0"#.to_string(),
                r#""C:\Program Files\RocketX\rocketx.exe" "%1""#.to_string(),
            )
        );
        assert_eq!(
            build_windows_scheme_registry_values(Path::new(r"\\?\C:\Program Files\RocketX\rocketx.exe")),
            (
                r#""C:\Program Files\RocketX\rocketx.exe",0"#.to_string(),
                r#""C:\Program Files\RocketX\rocketx.exe" "%1""#.to_string(),
            )
        );
        assert_eq!(
            build_windows_scheme_registry_values(Path::new(r"\\?\UNC\server\share\Rocket X\rocketx.exe")),
            (
                r#""\\server\share\Rocket X\rocketx.exe",0"#.to_string(),
                r#""\\server\share\Rocket X\rocketx.exe" "%1""#.to_string(),
            )
        );
    }

    #[test]
    fn startup_script_invocation_handles_spaces_special_chars_and_extensions() {
        let sh = build_startup_script_invocation("/tmp/my script/init.sh").unwrap();
        assert_eq!(sh.program, "bash");
        assert_eq!(sh.args, vec!["/tmp/my script/init.sh".to_string()]);
        assert_eq!(sh.env, None);

        let ps1 = build_startup_script_invocation(r"\\?\C:\Users\Ken’s Tools\start script.PS1").unwrap();
        assert_eq!(ps1.program, "powershell.exe");
        assert_eq!(
            ps1.args,
            vec![
                "-NoProfile".to_string(),
                "-NonInteractive".to_string(),
                "-ExecutionPolicy".to_string(),
                "Bypass".to_string(),
                "-File".to_string(),
                r"C:\Users\Ken’s Tools\start script.PS1".to_string(),
            ]
        );
        assert_eq!(ps1.env, None);

        let bat = build_startup_script_invocation(r"\\?\C:\Users\Ken’s & (1)\run me.bat").unwrap();
        assert_eq!(bat.program, "powershell.exe");
        assert_eq!(bat.args[..5], ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-EncodedCommand"]);
        assert!(!bat.args[5].is_empty());
        assert_eq!(
            bat.env,
            Some((
                WINDOWS_STARTUP_SCRIPT_ENV,
                r"C:\Users\Ken’s & (1)\run me.bat".to_string()
            ))
        );

        let cmd = build_startup_script_invocation(r"C:\Scripts\boot.CMD").unwrap();
        assert_eq!(cmd.program, "powershell.exe");
        assert_eq!(
            cmd.env,
            Some((WINDOWS_STARTUP_SCRIPT_ENV, r"C:\Scripts\boot.CMD".to_string()))
        );

        assert!(build_startup_script_invocation(r"C:\Scripts\notes.txt").is_err());
    }
}
