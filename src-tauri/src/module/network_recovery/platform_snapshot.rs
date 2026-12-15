use anyhow::{Context as _, Result, ensure};
use std::process::Command;

fn command(program: &str, args: &[&str]) -> Result<String> {
    let mut command = Command::new(program);
    command.args(args);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt as _;
        command.creation_flags(0x0800_0000);
    }
    let output = command.output().with_context(|| format!("run {program}"))?;
    ensure!(output.status.success(), "{program} returned {}", output.status);
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

// Restrict route evidence to default interfaces, excluding unrelated adapters.
#[cfg(windows)]
pub fn capture() -> Result<(Vec<String>, Vec<String>)> {
    let json = command(
        "powershell.exe",
        &["-NoProfile", "-NonInteractive", "-Command", WINDOWS_SNAPSHOT],
    )?;
    let mut snapshot: serde_json::Value =
        serde_json::from_str(json.trim()).context("parse default network snapshot")?;
    Ok((
        serde_json::from_value(snapshot["route"].take())?,
        serde_json::from_value(snapshot["dns"].take())?,
    ))
}

#[cfg(windows)]
const WINDOWS_SNAPSHOT: &str = r#"
$ErrorActionPreference = 'Stop'
$routes = @()
foreach ($family in @('IPv4', 'IPv6')) {
    $prefix = if ($family -eq 'IPv4') { '0.0.0.0/0' } else { '::/0' }
    $candidates = @(Get-NetRoute -AddressFamily $family | Where-Object DestinationPrefix -eq $prefix | ForEach-Object {
        $iface = Get-NetIPInterface -InterfaceIndex $_.InterfaceIndex -AddressFamily $family
        if ($iface.ConnectionState -eq 'Connected') {
            [pscustomobject]@{ Index = $_.InterfaceIndex; Family = $family; Hop = $_.NextHop; Cost = ($_.RouteMetric + $iface.InterfaceMetric) }
        }
    } | Sort-Object Cost, Index, Hop)
    if ($candidates.Count -gt 0) { $routes += $candidates[0] }
}
$route = @($routes | ForEach-Object {
    "$($_.Family):$($_.Index):$($_.Hop)"
    Get-NetIPAddress -InterfaceIndex $_.Index -AddressFamily $_.Family | Where-Object AddressState -eq 'Preferred' | ForEach-Object { "address:$($_.InterfaceIndex):$($_.IPAddress)/$($_.PrefixLength)" }
})
$dns = @($routes | ForEach-Object {
    Get-DnsClientServerAddress -InterfaceIndex $_.Index | ForEach-Object { "$($_.InterfaceIndex):$($_.AddressFamily):$($_.ServerAddresses -join ',')" }
})
@{ route = @($route); dns = @($dns) } | ConvertTo-Json -Compress
"#;

#[cfg(any(target_os = "macos", test))]
fn is_virtual_macos_interface(name: &str) -> bool {
    let trimmed = name.trim();
    trimmed.is_empty()
        || [
            "lo", "utun", "awdl", "llw", "bridge", "gif", "stf", "anpi", "ap", "vmnet", "vmenet", "tun", "tap",
        ]
        .iter()
        .any(|prefix| trimmed.starts_with(prefix))
}

#[cfg(any(target_os = "macos", test))]
fn parse_macos_physical_default_route(
    route_get_output: &str,
    netstat_inet_output: Option<&str>,
) -> Option<(String, Option<String>)> {
    let mut iface: Option<String> = None;
    let mut gateway: Option<String> = None;

    for line in route_get_output.lines() {
        if let Some((key, value)) = line.trim().split_once(':') {
            match key.trim() {
                "interface" => iface = Some(value.trim().to_owned()),
                "gateway" => gateway = Some(value.trim().to_owned()),
                _ => {}
            }
        }
    }

    if let Some(ref nic) = iface
        && !is_virtual_macos_interface(nic)
    {
        return Some((nic.clone(), gateway));
    }

    // When Mihomo TUN takes over the default route (`interface: utunX`),
    // inspect `netstat -rn -f inet` for the underlying physical default route.
    if let Some(table) = netstat_inet_output {
        for line in table.lines() {
            let cols: Vec<&str> = line.split_whitespace().collect();
            if cols.len() < 4 {
                continue;
            }
            let dest = cols[0];
            if dest != "default" && dest != "0.0.0.0" && dest != "0.0.0.0/0" {
                continue;
            }
            let gw = cols[1];
            // macOS `netstat -rn -f inet` columns: Destination Gateway Flags Netif [Expire]
            let netif = cols[3];
            if !is_virtual_macos_interface(netif) {
                return Some((netif.to_owned(), Some(gw.to_owned())));
            }
        }
    }

    None
}

#[cfg(any(target_os = "macos", test))]
fn parse_macos_scutil_dns(scutil_output: &str) -> Vec<String> {
    let mut entries = Vec::new();
    let mut block_lines: Vec<&str> = Vec::new();

    let mut flush_block = |lines: &mut Vec<&str>| {
        if lines.is_empty() {
            return;
        }
        let is_utun_or_mdns = lines.iter().any(|line| {
            let trimmed = line.trim();
            (trimmed.starts_with("if_index") && trimmed.contains("(utun"))
                || trimmed == "domain   : local"
                || trimmed == "domain : local"
        });
        if !is_utun_or_mdns {
            for line in lines.iter() {
                let trimmed = line.trim();
                if let Some((key, value)) = trimmed.split_once(':') {
                    let key_trimmed = key.trim();
                    if key_trimmed.starts_with("nameserver[") || key_trimmed.starts_with("search domain[") {
                        let kind = if key_trimmed.starts_with("nameserver[") {
                            "ns"
                        } else {
                            "search"
                        };
                        let val = value.trim();
                        if !val.is_empty() {
                            entries.push(format!("{kind}:{val}"));
                        }
                    }
                }
            }
        }
        lines.clear();
    };

    for line in scutil_output.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with("resolver #") {
            flush_block(&mut block_lines);
        }
        if !trimmed.is_empty() {
            block_lines.push(trimmed);
        }
    }
    flush_block(&mut block_lines);

    entries
}

#[cfg(target_os = "macos")]
pub fn capture() -> Result<(Vec<String>, Vec<String>)> {
    let route_output = command("route", &["-n", "get", "default"]).unwrap_or_default();
    let needs_netstat = route_output
        .lines()
        .find_map(|line| line.trim().strip_prefix("interface:"))
        .is_none_or(|iface| is_virtual_macos_interface(iface));
    let netstat_output = if needs_netstat {
        command("netstat", &["-rn", "-f", "inet"]).ok()
    } else {
        None
    };

    let mut route = Vec::new();
    if let Some((physical_if, gateway)) =
        parse_macos_physical_default_route(&route_output, netstat_output.as_deref())
    {
        route.push(format!("interface:{physical_if}"));
        if let Some(gw) = gateway {
            route.push(format!("gateway:{gw}"));
        }
        add_routable_interface_addresses(&mut route, &physical_if)?;
    } else {
        add_all_physical_routable_addresses(&mut route)?;
    }

    let dns_raw = command("scutil", &["--dns"])?;
    let dns = parse_macos_scutil_dns(&dns_raw);
    Ok((route, dns))
}

#[cfg(target_os = "macos")]
const fn is_routable_ip(ip: std::net::IpAddr) -> bool {
    match ip {
        std::net::IpAddr::V4(v4) => !v4.is_loopback() && !v4.is_link_local() && !v4.is_unspecified(),
        std::net::IpAddr::V6(v6) => {
            !v6.is_loopback() && !v6.is_unspecified() && (v6.segments()[0] & 0xffc0) != 0xfe80
        }
    }
}

#[cfg(target_os = "macos")]
fn add_routable_interface_addresses(parts: &mut Vec<String>, name: &str) -> Result<()> {
    use network_interface::{NetworkInterface, NetworkInterfaceConfig as _};
    for interface in NetworkInterface::show()?
        .into_iter()
        .filter(|interface| interface.name == name)
    {
        for address in interface.addr {
            let ip = address.ip();
            if is_routable_ip(ip) {
                parts.push(format!("addr:{name}:{ip}"));
            }
        }
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn add_all_physical_routable_addresses(parts: &mut Vec<String>) -> Result<()> {
    use network_interface::{NetworkInterface, NetworkInterfaceConfig as _};
    for interface in NetworkInterface::show()?
        .into_iter()
        .filter(|interface| !is_virtual_macos_interface(&interface.name))
    {
        let name = interface.name;
        for address in interface.addr {
            let ip = address.ip();
            if is_routable_ip(ip) {
                parts.push(format!("addr:{name}:{ip}"));
            }
        }
    }
    Ok(())
}

#[cfg(all(unix, not(target_os = "macos")))]
pub fn capture() -> Result<(Vec<String>, Vec<String>)> {
    let mut route = Vec::new();
    for family in ["-4", "-6"] {
        let output = command("ip", &[family, "-j", "route", "show", "default"])?;
        let mut entries: Vec<serde_json::Value> = serde_json::from_str(&output)?;
        entries.sort_by_key(|entry| entry["metric"].as_u64().unwrap_or(0));
        if let Some(entry) = entries.first() {
            let interface = entry["dev"].as_str().context("default route has no interface")?;
            route.push(format!(
                "{family}:{interface}:{}:{}",
                entry["gateway"], entry["prefsrc"]
            ));
            add_interface_addresses(&mut route, interface)?;
        }
    }
    let dns = command("resolvectl", &["dns"]).or_else(|_| std::fs::read_to_string("/etc/resolv.conf"))?;
    Ok((route, dns.lines().map(str::to_owned).collect()))
}

#[cfg(all(unix, not(target_os = "macos")))]
fn add_interface_addresses(parts: &mut Vec<String>, name: &str) -> Result<()> {
    use network_interface::{NetworkInterface, NetworkInterfaceConfig as _};
    for interface in NetworkInterface::show()?
        .into_iter()
        .filter(|interface| interface.name == name)
    {
        parts.extend(interface.addr.into_iter().map(|address| format!("{name}:{address:?}")));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{is_virtual_macos_interface, parse_macos_physical_default_route, parse_macos_scutil_dns};

    #[test]
    fn macos_tun_default_route_falls_back_to_underlying_physical_interface() {
        let route_direct = "\
   route to: default
destination: default
       mask: default
    gateway: 192.168.1.1
  interface: en0
      flags: <UP,GATEWAY,DONE,STATIC,PRCLONING,GLOBAL>
";
        assert_eq!(
            parse_macos_physical_default_route(route_direct, None),
            Some(("en0".to_owned(), Some("192.168.1.1".to_owned())))
        );

        let route_tun = "\
   route to: default
destination: default
  interface: utun4
";
        let netstat = "\
Routing tables

Internet:
Destination        Gateway            Flags           Netif Expire
default            link#22            UCSg            utun4
default            192.168.1.1        UGScIg            en0
10.0.0.0/24        link#14            UCS               en5
";
        assert_eq!(
            parse_macos_physical_default_route(route_tun, Some(netstat)),
            Some(("en0".to_owned(), Some("192.168.1.1".to_owned())))
        );
        assert!(is_virtual_macos_interface("utun4"));
        assert!(is_virtual_macos_interface("awdl0"));
        assert!(!is_virtual_macos_interface("en0"));
    }

    #[test]
    fn macos_scutil_dns_ignores_transient_flags_mdns_and_utun_resolvers() {
        let sample = "\
DNS configuration

resolver #1
  search domain[0] : lan
  nameserver[0] : 223.6.6.6
  if_index : 14 (en0)
  flags    : Request A records
  reach    : 0x00020002 (Reachable,Transient Connection)

resolver #2
  domain   : local
  options  : mdns
  timeout  : 5
  order    : 300000

resolver #3
  nameserver[0] : 198.18.0.2
  if_index : 24 (utun4)
  flags    : Scoped, Request A records
";
        assert_eq!(
            parse_macos_scutil_dns(sample),
            vec!["search:lan".to_owned(), "ns:223.6.6.6".to_owned()]
        );
    }
}
