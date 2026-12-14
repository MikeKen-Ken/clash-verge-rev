//! 局域网 / 公网 IPv6 短时 HTTP 提供运行时 YAML，供手机等设备扫码后以 URL 订阅导入。

use std::{
    cmp::Ordering as CmpOrdering,
    net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr},
    sync::atomic::{AtomicBool, AtomicU64, Ordering},
    time::Duration,
};

use parking_lot::Mutex;
use serde::Serialize;
use tauri::Emitter as _;
use tokio::sync::oneshot;
use warp::Filter as _;

use crate::{
    cmd::{CmdResult, StringifyErr as _},
    config::Config,
    process::AsyncHandler,
};
use clash_verge_logging::{Type, logging};
use network_interface::{NetworkInterface, NetworkInterfaceConfig as _};

const RUNTIME_SHARE_TTL_SECS: u64 = 600;

static SHARE_SEQ: AtomicU64 = AtomicU64::new(1);

struct ActiveLanShare {
    id: u64,
    stop_tx: oneshot::Sender<()>,
}

static ACTIVE_LAN_SHARE: Mutex<Option<ActiveLanShare>> = Mutex::new(None);

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeLanShareInfo {
    pub urls: Vec<String>,
    pub lan_urls: Vec<String>,
    pub ipv6_urls: Vec<String>,
    pub primary_url: String,
    pub primary_ipv6_url: Option<String>,
    pub ttl_secs: u64,
}

fn stop_previous_inner() {
    let mut guard = ACTIVE_LAN_SHARE.lock();
    if let Some(prev) = guard.take() {
        let _ = prev.stop_tx.send(());
    }
}

fn stop_share_if_active(share_id: u64) {
    let mut guard = ACTIVE_LAN_SHARE.lock();
    if let Some(active) = guard.as_ref() {
        if active.id == share_id {
            if let Some(active) = guard.take() {
                let _ = active.stop_tx.send(());
            }
        }
    }
}

/// 停止运行时配置分享 HTTP 服务。
#[tauri::command]
pub async fn stop_runtime_config_lan_share() -> CmdResult<()> {
    stop_previous_inner();
    Ok(())
}

pub(crate) fn is_virtual_interface(name: &str) -> bool {
    let lowered = name.to_ascii_lowercase();
    [
        "vpn",
        "tun",
        "tap",
        "tailscale",
        "wireguard",
        "wg",
        "v2ray",
        "utun",
        "ppp",
        "loopback",
        "virtual",
        "vmware",
        "hyper-v",
        "vethernet",
        "wsl",
        "vbox",
        "docker",
        "zerotier",
        "mihomo",
        "clash",
    ]
    .iter()
    .any(|k| lowered.contains(k))
}

fn interface_priority(name: &str) -> u8 {
    let lowered = name.to_ascii_lowercase();
    if is_virtual_interface(&lowered) {
        return 100;
    }
    if lowered.contains("wi-fi")
        || lowered.contains("wifi")
        || lowered.contains("wlan")
        || lowered.contains("wireless")
    {
        return 0;
    }
    if lowered.contains("ethernet") || lowered.contains("eth") || lowered.contains("en") || lowered.contains("以太网") {
        return 1;
    }
    10
}

const fn is_usable_lan_ipv4(ip: Ipv4Addr) -> bool {
    !ip.is_loopback() && !ip.is_unspecified() && !ip.is_multicast() && !ip.is_link_local()
}

/// Returns true only for global unicast IPv6 (`2000::/3`), excluding Teredo (`2001:0::/32`),
/// documentation (`2001:db8::/32`), 6to4 (`2002::/16`), link-local (`fe80::/10`), ULA (`fc00::/7`),
/// loopback (`::1`), multicast (`ff00::/8`), and unspecified (`::`).
pub(crate) const fn is_global_unicast_ipv6(ip: Ipv6Addr) -> bool {
    if ip.is_loopback() || ip.is_unspecified() || ip.is_multicast() {
        return false;
    }
    let segs = ip.segments();
    // Must fall in 2000::/3 (top 3 bits == 001 => 0x2000..=0x3FFF)
    if (segs[0] & 0xE000) != 0x2000 {
        return false;
    }
    // Exclude Teredo (2001:0000::/32)
    if segs[0] == 0x2001 && segs[1] == 0x0000 {
        return false;
    }
    // Exclude documentation range (2001:0db8::/32)
    if segs[0] == 0x2001 && segs[1] == 0x0DB8 {
        return false;
    }
    // Exclude 6to4 (2002::/16)
    if segs[0] == 0x2002 {
        return false;
    }
    true
}

pub(crate) fn format_share_url(ip: IpAddr, port: u16, token: &str) -> String {
    match ip {
        IpAddr::V4(v4) => format!("http://{v4}:{port}/share/{token}/runtime.yaml"),
        IpAddr::V6(v6) => format!("http://[{v6}]:{port}/share/{token}/runtime.yaml"),
    }
}

const fn ipv4_range_priority(ip: Ipv4Addr) -> u8 {
    let octets = ip.octets();
    if octets[0] == 192 && octets[1] == 168 {
        0
    } else if octets[0] == 10 {
        1
    } else if octets[0] == 172 && octets[1] >= 16 && octets[1] <= 31 {
        2
    } else {
        3
    }
}

fn collect_share_urls(port: u16, token: &str) -> CmdResult<(Vec<String>, Vec<String>)> {
    let active_names = tauri_plugin_clash_verge_sysinfo::list_network_interfaces();
    let mut interfaces = NetworkInterface::show().stringify_err()?;
    interfaces.retain(|iface| active_names.contains(&iface.name));
    interfaces.sort_by(|a, b| {
        let score_a = interface_priority(&a.name);
        let score_b = interface_priority(&b.name);
        match score_a.cmp(&score_b) {
            CmpOrdering::Equal => a.name.cmp(&b.name),
            other => other,
        }
    });

    let mut lan_candidates: Vec<(u8, u8, Ipv4Addr)> = Vec::new();
    let mut ipv6_candidates: Vec<(u8, Ipv6Addr)> = Vec::new();

    for iface in interfaces {
        if is_virtual_interface(&iface.name) {
            continue;
        }
        let prio = interface_priority(&iface.name);
        for addr in iface.addr {
            match addr {
                network_interface::Addr::V4(v4if) => {
                    let ip = v4if.ip;
                    if is_usable_lan_ipv4(ip) {
                        lan_candidates.push((prio, ipv4_range_priority(ip), ip));
                    }
                }
                network_interface::Addr::V6(v6if) => {
                    let ip = v6if.ip;
                    if is_global_unicast_ipv6(ip) {
                        ipv6_candidates.push((prio, ip));
                    }
                }
            }
        }
    }

    lan_candidates.sort_by_key(|(prio, range, ip)| (*prio, *range, ip.to_bits()));
    let mut seen_v4 = std::collections::HashSet::new();
    let lan_urls: Vec<String> = lan_candidates
        .into_iter()
        .filter(|(_, _, ip)| seen_v4.insert(*ip))
        .map(|(_, _, ip)| format_share_url(IpAddr::V4(ip), port, token))
        .collect();

    ipv6_candidates.sort_by_key(|(prio, ip)| (*prio, ip.to_bits()));
    let mut seen_v6 = std::collections::HashSet::new();
    let ipv6_urls: Vec<String> = ipv6_candidates
        .into_iter()
        .filter(|(_, ip)| seen_v6.insert(*ip))
        .map(|(_, ip)| format_share_url(IpAddr::V6(ip), port, token))
        .collect();

    Ok((lan_urls, ipv6_urls))
}

fn bind_dual_stack_listener() -> CmdResult<(tokio::net::TcpListener, u16)> {
    let v6_attempt = (|| -> std::io::Result<std::net::TcpListener> {
        let socket = socket2::Socket::new(
            socket2::Domain::IPV6,
            socket2::Type::STREAM,
            Some(socket2::Protocol::TCP),
        )?;
        socket.set_only_v6(false)?;
        let addr = SocketAddr::from((Ipv6Addr::UNSPECIFIED, 0));
        socket.bind(&addr.into())?;
        socket.listen(128)?;
        let listener: std::net::TcpListener = socket.into();
        listener.set_nonblocking(true)?;
        Ok(listener)
    })();

    let std_listener = match v6_attempt {
        Ok(listener) => listener,
        Err(e) => {
            logging!(
                warn,
                Type::Network,
                "Dual-stack [::]:0 bind failed ({e}), falling back to 0.0.0.0:0"
            );
            let fallback = std::net::TcpListener::bind("0.0.0.0:0").stringify_err()?;
            fallback.set_nonblocking(true).stringify_err()?;
            fallback
        }
    };

    let port = std_listener.local_addr().stringify_err()?.port();
    let listener = tokio::net::TcpListener::from_std(std_listener).stringify_err()?;
    Ok((listener, port))
}

/// 在本机所有网卡上双栈监听随机端口，短时提供当前运行时 YAML；二维码支持局域网 IPv4 与公网 IPv6 切换。
#[tauri::command]
pub async fn start_runtime_config_lan_share() -> CmdResult<RuntimeLanShareInfo> {
    stop_previous_inner();

    let runtime = Config::runtime().await;
    let snapshot = runtime.latest_arc();
    let config = snapshot
        .config
        .as_ref()
        .ok_or_else(|| "failed to read runtime config for LAN share".to_string())?;
    let yaml_text = serde_yaml_ng::to_string(config).stringify_err()?;

    let token = nanoid::nanoid!(24);

    let (listener, port) = bind_dual_stack_listener()?;

    let yaml_arc = std::sync::Arc::new(yaml_text);
    let share_id = SHARE_SEQ.fetch_add(1, Ordering::SeqCst);
    let (stop_tx, stop_rx) = oneshot::channel::<()>();
    let used_once = std::sync::Arc::new(AtomicBool::new(false));

    let get_route = {
        let yaml_arc = std::sync::Arc::clone(&yaml_arc);
        let token_expect = token.clone();
        let used_once = std::sync::Arc::clone(&used_once);
        warp::get()
            .and(warp::path!("share" / String / "runtime.yaml"))
            .and_then(move |path_token: String| {
                let yaml_arc = std::sync::Arc::clone(&yaml_arc);
                let token_expect = token_expect.clone();
                let used_once = std::sync::Arc::clone(&used_once);
                async move {
                    if path_token != token_expect {
                        return Err(warp::reject::not_found());
                    }
                    if used_once
                        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
                        .is_err()
                    {
                        return Err(warp::reject::not_found());
                    }
                    let reply = warp::reply::with_header(
                        warp::reply::with_header(
                            yaml_arc.as_ref().clone(),
                            "Content-Type",
                            "application/yaml; charset=utf-8",
                        ),
                        "Cache-Control",
                        "no-store",
                    );
                    let _ = crate::core::handle::Handle::app_handle().emit("verge://runtime-lan-share-consumed", ());
                    stop_share_if_active(share_id);
                    Ok::<_, warp::Rejection>(reply)
                }
            })
    };

    let head_route = {
        let content_len = yaml_arc.len().to_string();
        let token_expect = token.clone();
        let used_once = std::sync::Arc::clone(&used_once);
        warp::head()
            .and(warp::path!("share" / String / "runtime.yaml"))
            .and_then(move |path_token: String| {
                let content_len = content_len.clone();
                let token_expect = token_expect.clone();
                let used_once = std::sync::Arc::clone(&used_once);
                async move {
                    if path_token != token_expect || used_once.load(Ordering::Acquire) {
                        return Err(warp::reject::not_found());
                    }
                    let reply = warp::reply::with_header(
                        warp::reply::with_header(
                            warp::reply::with_header(
                                String::new(),
                                "Content-Type",
                                "application/yaml; charset=utf-8",
                            ),
                            "Content-Length",
                            content_len,
                        ),
                        "Cache-Control",
                        "no-store",
                    );
                    Ok::<_, warp::Rejection>(reply)
                }
            })
    };

    let route = get_route.or(head_route);

    {
        let mut guard = ACTIVE_LAN_SHARE.lock();
        *guard = Some(ActiveLanShare { id: share_id, stop_tx });
    }

    let ttl = RUNTIME_SHARE_TTL_SECS;

    AsyncHandler::spawn(move || async move {
        let shutdown = async move {
            tokio::select! {
                _ = stop_rx => {
                    logging!(info, Type::Network, "Runtime configuration LAN sharing stopped manually");
                }
                _ = tokio::time::sleep(Duration::from_secs(ttl)) => {
                    logging!(info, Type::Network, "Runtime configuration LAN sharing stopped after timeout");
                }
            }
        };

        warp::serve(route).incoming(listener).graceful(shutdown).run().await;

        let mut guard = ACTIVE_LAN_SHARE.lock();
        if let Some(active) = guard.as_ref() {
            if active.id == share_id {
                guard.take();
            }
        }
        logging!(info, Type::Network, "Runtime configuration HTTP share service exited");
    });

    let (mut lan_urls, ipv6_urls) = collect_share_urls(port, &token)?;
    let primary_ipv6_url = ipv6_urls.first().cloned();

    let primary_url = if let Some(u) = lan_urls.first() {
        u.clone()
    } else if let Some(u) = primary_ipv6_url.as_ref() {
        u.clone()
    } else {
        let localhost = format!("http://127.0.0.1:{port}/share/{token}/runtime.yaml");
        lan_urls.push(localhost.clone());
        localhost
    };

    let mut urls = Vec::with_capacity(lan_urls.len() + ipv6_urls.len());
    urls.extend(lan_urls.iter().cloned());
    urls.extend(ipv6_urls.iter().cloned());

    logging!(
        info,
        Type::Network,
        "已启动运行时配置双栈分享 port={} lan_count={} ipv6_count={} ttl_secs={}",
        port,
        lan_urls.len(),
        ipv6_urls.len(),
        ttl
    );

    Ok(RuntimeLanShareInfo {
        urls,
        lan_urls,
        ipv6_urls,
        primary_url,
        primary_ipv6_url,
        ttl_secs: ttl,
    })
}

#[cfg(test)]
mod tests {
    use super::{format_share_url, is_global_unicast_ipv6, is_virtual_interface};
    use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

    #[test]
    fn global_unicast_ipv6_accepts_public_ranges() {
        assert!(is_global_unicast_ipv6("240e:390:1234:5678::1".parse::<Ipv6Addr>().unwrap()));
        assert!(is_global_unicast_ipv6("2408:8207:abcd::42".parse::<Ipv6Addr>().unwrap()));
        assert!(is_global_unicast_ipv6("2001:4860:4860::8888".parse::<Ipv6Addr>().unwrap()));
        assert!(is_global_unicast_ipv6("3fff::1".parse::<Ipv6Addr>().unwrap()));
    }

    #[test]
    fn global_unicast_ipv6_rejects_local_special_and_tunneled_ranges() {
        assert!(!is_global_unicast_ipv6("::1".parse::<Ipv6Addr>().unwrap()));
        assert!(!is_global_unicast_ipv6("::".parse::<Ipv6Addr>().unwrap()));
        assert!(!is_global_unicast_ipv6("fe80::1".parse::<Ipv6Addr>().unwrap()));
        assert!(!is_global_unicast_ipv6("fc00::1".parse::<Ipv6Addr>().unwrap()));
        assert!(!is_global_unicast_ipv6("fd12:3456:789a::1".parse::<Ipv6Addr>().unwrap()));
        assert!(!is_global_unicast_ipv6("ff02::1".parse::<Ipv6Addr>().unwrap()));
        // Teredo 2001:0::/32
        assert!(!is_global_unicast_ipv6("2001:0:53aa:64c::1".parse::<Ipv6Addr>().unwrap()));
        // Documentation 2001:db8::/32
        assert!(!is_global_unicast_ipv6("2001:db8::1".parse::<Ipv6Addr>().unwrap()));
        // 6to4 2002::/16
        assert!(!is_global_unicast_ipv6("2002:c000:204::1".parse::<Ipv6Addr>().unwrap()));
    }

    #[test]
    fn format_share_url_brackets_ipv6_per_rfc3986() {
        assert_eq!(
            format_share_url(IpAddr::V4(Ipv4Addr::new(192, 168, 1, 10)), 8080, "tok"),
            "http://192.168.1.10:8080/share/tok/runtime.yaml"
        );
        assert_eq!(
            format_share_url(IpAddr::V6("240e:1234::1".parse().unwrap()), 8080, "tok"),
            "http://[240e:1234::1]:8080/share/tok/runtime.yaml"
        );
    }

    #[test]
    fn virtual_interfaces_are_excluded() {
        assert!(is_virtual_interface("Mihomo"));
        assert!(is_virtual_interface("vEthernet (WSL)"));
        assert!(is_virtual_interface("Tailscale"));
        assert!(is_virtual_interface("utun3"));
        assert!(!is_virtual_interface("Wi-Fi"));
        assert!(!is_virtual_interface("Ethernet"));
    }
}
