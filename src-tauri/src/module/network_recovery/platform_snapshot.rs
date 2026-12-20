#[cfg(not(windows))]
use anyhow::{Context as _, Result, ensure};
#[cfg(windows)]
use anyhow::Result;
#[cfg(not(windows))]
use std::process::Command;

#[cfg(not(windows))]
fn command(program: &str, args: &[&str]) -> Result<String> {
    let mut command = Command::new(program);
    command.args(args);
    let output = command.output().with_context(|| format!("run {program}"))?;
    ensure!(output.status.success(), "{program} returned {}", output.status);
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

// Restrict route evidence to default interfaces, excluding unrelated adapters.
// Uses native iphlpapi APIs with zero child process spawning.
#[cfg(windows)]
pub fn capture() -> Result<(Vec<String>, Vec<String>)> {
    windows_native::capture()
}

#[cfg(windows)]
mod windows_native {
    use anyhow::{Result, bail};
    use std::collections::HashMap;
    use std::ffi::c_void;
    use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

    const AF_UNSPEC: u16 = 0;
    const AF_INET: u16 = 2;
    const AF_INET6: u16 = 23;
    const ERROR_SUCCESS: u32 = 0;
    const ERROR_BUFFER_OVERFLOW: u32 = 111;
    const ERROR_NO_DATA: u32 = 232;
    const GAA_FLAG_SKIP_ANYCAST: u32 = 0x0002;
    const GAA_FLAG_SKIP_MULTICAST: u32 = 0x0004;
    const GAA_FLAG_SKIP_FRIENDLY_NAME: u32 = 0x0020;
    const IP_DAD_STATE_PREFERRED: i32 = 4;

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct SockaddrIn {
        sin_family: u16,
        sin_port: u16,
        sin_addr: [u8; 4],
        sin_zero: [u8; 8],
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct SockaddrIn6 {
        sin6_family: u16,
        sin6_port: u16,
        sin6_flowinfo: u32,
        sin6_addr: [u8; 16],
        sin6_scope_id: u32,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    union SockaddrInet {
        ipv4: SockaddrIn,
        ipv6: SockaddrIn6,
        si_family: u16,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct IpAddressPrefix {
        prefix: SockaddrInet,
        prefix_length: u8,
    }

    #[repr(C)]
    #[allow(dead_code)]
    struct MibIpInterfaceRow {
        family: u16,
        interface_luid: u64,
        interface_index: u32,
        max_reassembly_size: u32,
        interface_identifier: u64,
        min_router_advertisement_interval: u32,
        max_router_advertisement_interval: u32,
        advertising_enabled: u8,
        forwarding_enabled: u8,
        weak_host_send: u8,
        weak_host_receive: u8,
        use_automatic_metric: u8,
        use_neighbor_unreachability_detection: u8,
        managed_address_configuration_supported: u8,
        other_stateful_configuration_supported: u8,
        advertise_default_route: u8,
        router_discovery_behavior: i32,
        dad_transmits: u32,
        base_reachable_time: u32,
        retransmit_time: u32,
        path_mtu_discovery_timeout: u32,
        link_local_address_behavior: i32,
        link_local_address_timeout: u32,
        zone_indices: [u32; 16],
        site_prefix_length: u32,
        metric: u32,
        nl_mtu: u32,
        connected: u8,
        supports_wake_up_patterns: u8,
        supports_neighbor_discovery: u8,
        supports_router_discovery: u8,
        reachable_time: u32,
        transmit_offload: u8,
        receive_offload: u8,
        disable_default_routes: u8,
    }

    #[repr(C)]
    struct MibIpInterfaceTable {
        num_entries: u32,
        table: [MibIpInterfaceRow; 1],
    }

    #[repr(C)]
    #[allow(dead_code)]
    struct MibIpForwardRow2 {
        interface_luid: u64,
        interface_index: u32,
        destination_prefix: IpAddressPrefix,
        next_hop: SockaddrInet,
        site_prefix_length: u8,
        valid_lifetime: u32,
        preferred_lifetime: u32,
        metric: u32,
        protocol: i32,
        loopback: u8,
        autoconfigure_address: u8,
        publish: u8,
        immortal: u8,
        age: u32,
        origin: i32,
    }

    #[repr(C)]
    struct MibIpForwardTable2 {
        num_entries: u32,
        table: [MibIpForwardRow2; 1],
    }

    #[repr(C)]
    struct SocketAddress {
        lp_sockaddr: *const u8,
        i_sockaddr_length: i32,
    }

    #[repr(C, align(8))]
    #[allow(dead_code)]
    struct IpAdapterUnicastAddressLh {
        length: u32,
        flags: u32,
        next: *const IpAdapterUnicastAddressLh,
        address: SocketAddress,
        prefix_origin: i32,
        suffix_origin: i32,
        dad_state: i32,
        valid_lifetime: u32,
        preferred_lifetime: u32,
        lease_lifetime: u32,
        on_link_prefix_length: u8,
    }

    #[repr(C, align(8))]
    #[allow(dead_code)]
    struct IpAdapterDnsServerAddressXp {
        length: u32,
        reserved: u32,
        next: *const IpAdapterDnsServerAddressXp,
        address: SocketAddress,
    }

    #[repr(C, align(8))]
    #[allow(dead_code)]
    struct IpAdapterAddressesLh {
        length: u32,
        if_index: u32,
        next: *const IpAdapterAddressesLh,
        adapter_name: *mut u8,
        first_unicast_address: *const IpAdapterUnicastAddressLh,
        first_anycast_address: *const c_void,
        first_multicast_address: *const c_void,
        first_dns_server_address: *const IpAdapterDnsServerAddressXp,
        dns_suffix: *mut u16,
        description: *mut u16,
        friendly_name: *mut u16,
        physical_address: [u8; 8],
        physical_address_length: u32,
        flags: u32,
        mtu: u32,
        if_type: u32,
        oper_status: i32,
        ipv6_if_index: u32,
    }

    const _: () = assert!(std::mem::size_of::<SockaddrIn>() == 16);
    const _: () = assert!(std::mem::size_of::<SockaddrIn6>() == 28);
    const _: () = assert!(std::mem::size_of::<IpAddressPrefix>() == 32);
    const _: () = assert!(std::mem::size_of::<MibIpInterfaceRow>() == 168);
    const _: () = assert!(std::mem::align_of::<MibIpInterfaceRow>() == 8);
    const _: () = assert!(std::mem::size_of::<MibIpForwardRow2>() == 104);
    const _: () = assert!(std::mem::align_of::<MibIpForwardRow2>() == 8);

    #[link(name = "iphlpapi")]
    unsafe extern "system" {
        fn GetIpInterfaceTable(family: u16, table: *mut *mut MibIpInterfaceTable) -> u32;
        fn GetIpForwardTable2(family: u16, table: *mut *mut MibIpForwardTable2) -> u32;
        fn FreeMibTable(memory: *mut c_void);
        fn GetAdaptersAddresses(
            family: u32,
            flags: u32,
            reserved: *mut c_void,
            adapter_addresses: *mut IpAdapterAddressesLh,
            size_pointer: *mut u32,
        ) -> u32;
    }

    struct MibTableGuard(*mut c_void);

    impl Drop for MibTableGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    FreeMibTable(self.0);
                }
            }
        }
    }

    fn sockaddr_inet_to_ip(addr: &SockaddrInet) -> Option<(u16, IpAddr)> {
        let family = unsafe { addr.si_family };
        match family {
            AF_INET => {
                let bytes = unsafe { addr.ipv4.sin_addr };
                Some((AF_INET, IpAddr::V4(Ipv4Addr::from(bytes))))
            }
            AF_INET6 => {
                let bytes = unsafe { addr.ipv6.sin6_addr };
                Some((AF_INET6, IpAddr::V6(Ipv6Addr::from(bytes))))
            }
            _ => None,
        }
    }

    fn socket_address_to_ip(sock: &SocketAddress) -> Option<(u16, IpAddr)> {
        if sock.lp_sockaddr.is_null() || sock.i_sockaddr_length < 2 {
            return None;
        }
        let family = unsafe { std::ptr::read_unaligned(sock.lp_sockaddr.cast::<u16>()) };
        match family {
            AF_INET if sock.i_sockaddr_length as usize >= std::mem::size_of::<SockaddrIn>() => {
                let sin = unsafe { std::ptr::read_unaligned(sock.lp_sockaddr.cast::<SockaddrIn>()) };
                Some((AF_INET, IpAddr::V4(Ipv4Addr::from(sin.sin_addr))))
            }
            AF_INET6 if sock.i_sockaddr_length as usize >= std::mem::size_of::<SockaddrIn6>() => {
                let sin6 = unsafe { std::ptr::read_unaligned(sock.lp_sockaddr.cast::<SockaddrIn6>()) };
                Some((AF_INET6, IpAddr::V6(Ipv6Addr::from(sin6.sin6_addr))))
            }
            _ => None,
        }
    }

    #[derive(Clone)]
    struct DefaultRoute {
        family: u16,
        if_index: u32,
        hop: String,
        cost: u32,
    }

    fn load_interface_metrics() -> Result<HashMap<(u16, u32), (bool, u32)>> {
        let mut table_ptr: *mut MibIpInterfaceTable = std::ptr::null_mut();
        let ret = unsafe { GetIpInterfaceTable(AF_UNSPEC, &mut table_ptr) };
        if ret != ERROR_SUCCESS {
            bail!("GetIpInterfaceTable failed with code {ret}");
        }
        let _guard = MibTableGuard(table_ptr.cast::<c_void>());
        let mut map = HashMap::new();
        if table_ptr.is_null() {
            return Ok(map);
        }
        let num_entries = unsafe { (*table_ptr).num_entries as usize };
        if num_entries == 0 {
            return Ok(map);
        }
        let rows = unsafe { std::slice::from_raw_parts((*table_ptr).table.as_ptr(), num_entries) };
        map.reserve(rows.len());
        for row in rows {
            map.insert((row.family, row.interface_index), (row.connected != 0, row.metric));
        }
        Ok(map)
    }

    fn load_best_default_routes(interfaces: &HashMap<(u16, u32), (bool, u32)>) -> Result<Vec<DefaultRoute>> {
        let mut table_ptr: *mut MibIpForwardTable2 = std::ptr::null_mut();
        let ret = unsafe { GetIpForwardTable2(AF_UNSPEC, &mut table_ptr) };
        if ret != ERROR_SUCCESS {
            bail!("GetIpForwardTable2 failed with code {ret}");
        }
        let _guard = MibTableGuard(table_ptr.cast::<c_void>());
        if table_ptr.is_null() {
            return Ok(Vec::new());
        }
        let num_entries = unsafe { (*table_ptr).num_entries as usize };
        if num_entries == 0 {
            return Ok(Vec::new());
        }
        let rows = unsafe { std::slice::from_raw_parts((*table_ptr).table.as_ptr(), num_entries) };

        let mut best_v4: Option<DefaultRoute> = None;
        let mut best_v6: Option<DefaultRoute> = None;
        for row in rows {
            if row.destination_prefix.prefix_length != 0 {
                continue;
            }
            let Some((family, prefix_ip)) = sockaddr_inet_to_ip(&row.destination_prefix.prefix) else {
                continue;
            };
            if !prefix_ip.is_unspecified() {
                continue;
            }
            let Some(&(connected, iface_metric)) = interfaces.get(&(family, row.interface_index)) else {
                continue;
            };
            if !connected {
                continue;
            }
            let hop = sockaddr_inet_to_ip(&row.next_hop)
                .map(|(_, ip)| ip.to_string())
                .unwrap_or_else(|| match family {
                    AF_INET => "0.0.0.0".to_string(),
                    _ => "::".to_string(),
                });
            let candidate = DefaultRoute {
                family,
                if_index: row.interface_index,
                hop,
                cost: row.metric.saturating_add(iface_metric),
            };
            let slot = match family {
                AF_INET => &mut best_v4,
                AF_INET6 => &mut best_v6,
                _ => continue,
            };
            let replace = slot.as_ref().is_none_or(|cur| {
                (candidate.cost, candidate.if_index, candidate.hop.as_str())
                    < (cur.cost, cur.if_index, cur.hop.as_str())
            });
            if replace {
                *slot = Some(candidate);
            }
        }
        let mut out = Vec::with_capacity(2);
        if let Some(v4) = best_v4 {
            out.push(v4);
        }
        if let Some(v6) = best_v6 {
            out.push(v6);
        }
        Ok(out)
    }

    pub fn capture() -> Result<(Vec<String>, Vec<String>)> {
        let interfaces = load_interface_metrics()?;
        let routes = load_best_default_routes(&interfaces)?;
        if routes.is_empty() {
            return Ok((Vec::new(), Vec::new()));
        }

        let mut route_parts = Vec::with_capacity(routes.len() + 4);
        let mut dns_parts = Vec::with_capacity(routes.len() * 2);
        for r in &routes {
            let fam_name = if r.family == AF_INET { "IPv4" } else { "IPv6" };
            route_parts.push(format!("{fam_name}:{}:{}", r.if_index, r.hop));
        }

        let flags = GAA_FLAG_SKIP_ANYCAST | GAA_FLAG_SKIP_MULTICAST | GAA_FLAG_SKIP_FRIENDLY_NAME;
        let mut size_bytes: u32 = 16 * 1024;
        let mut buffer: Vec<u64>;
        let mut ret;
        let mut attempts = 0u32;
        loop {
            attempts += 1;
            let words = (size_bytes as usize).div_ceil(std::mem::size_of::<u64>()).max(1);
            buffer = vec![0u64; words];
            size_bytes = (words * std::mem::size_of::<u64>()) as u32;
            ret = unsafe {
                GetAdaptersAddresses(
                    u32::from(AF_UNSPEC),
                    flags,
                    std::ptr::null_mut(),
                    buffer.as_mut_ptr().cast::<IpAdapterAddressesLh>(),
                    &mut size_bytes,
                )
            };
            if ret != ERROR_BUFFER_OVERFLOW || attempts >= 4 {
                break;
            }
        }
        if ret == ERROR_NO_DATA {
            return Ok((route_parts, dns_parts));
        }
        if ret != ERROR_SUCCESS {
            bail!("GetAdaptersAddresses failed with code {ret}");
        }

        let mut adapter_ptr = buffer.as_ptr().cast::<IpAdapterAddressesLh>();
        while !adapter_ptr.is_null() {
            let adapter = unsafe { &*adapter_ptr };
            let want_v4 = routes
                .iter()
                .any(|r| r.family == AF_INET && r.if_index == adapter.if_index);
            let want_v6 = routes
                .iter()
                .any(|r| r.family == AF_INET6 && r.if_index == adapter.ipv6_if_index);

            if want_v4 || want_v6 {
                let mut unicast_ptr = adapter.first_unicast_address;
                while !unicast_ptr.is_null() {
                    let ua = unsafe { &*unicast_ptr };
                    if ua.dad_state == IP_DAD_STATE_PREFERRED
                        && let Some((fam, ip)) = socket_address_to_ip(&ua.address)
                    {
                        if fam == AF_INET && want_v4 {
                            route_parts.push(format!(
                                "address:{}:{ip}/{}",
                                adapter.if_index, ua.on_link_prefix_length
                            ));
                        } else if fam == AF_INET6 && want_v6 {
                            route_parts.push(format!(
                                "address:{}:{ip}/{}",
                                adapter.ipv6_if_index, ua.on_link_prefix_length
                            ));
                        }
                    }
                    unicast_ptr = ua.next;
                }

                let mut dns_v4 = Vec::new();
                let mut dns_v6 = Vec::new();
                let mut dns_ptr = adapter.first_dns_server_address;
                while !dns_ptr.is_null() {
                    let da = unsafe { &*dns_ptr };
                    if let Some((fam, ip)) = socket_address_to_ip(&da.address) {
                        match fam {
                            AF_INET => dns_v4.push(ip.to_string()),
                            AF_INET6 => dns_v6.push(ip.to_string()),
                            _ => {}
                        }
                    }
                    dns_ptr = da.next;
                }
                if want_v4 {
                    dns_parts.push(format!("{}:{AF_INET}:{}", adapter.if_index, dns_v4.join(",")));
                }
                if want_v6 {
                    dns_parts.push(format!(
                        "{}:{AF_INET6}:{}",
                        adapter.ipv6_if_index,
                        dns_v6.join(",")
                    ));
                }
            }
            adapter_ptr = adapter.next;
        }

        Ok((route_parts, dns_parts))
    }
}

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
