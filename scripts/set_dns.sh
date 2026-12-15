#!/bin/bash

# 验证IPv4地址格式
function is_valid_ipv4() {
    local ip=$1
    local IFS='.'
    local -a octets

    [[ ! $ip =~ ^([0-9]+\.){3}[0-9]+$ ]] && return 1
    read -r -a octets <<<"$ip"
    [ "${#octets[@]}" -ne 4 ] && return 1

    for octet in "${octets[@]}"; do
        if ! [[ "$octet" =~ ^[0-9]+$ ]] || ((octet < 0 || octet > 255)); then
            return 1
        fi
    done
    return 0
}

# 验证IPv6地址格式
function is_valid_ipv6() {
    local ip=$1
    if [[ ! $ip =~ ^([0-9a-fA-F]{0,4}:){1,7}[0-9a-fA-F]{0,4}$ ]] &&
        [[ ! $ip =~ ^(([0-9a-fA-F]{0,4}:){0,7}:|(:[0-9a-fA-F]{0,4}:){0,6}:[0-9a-fA-F]{0,4})$ ]]; then
        return 1
    fi
    return 0
}

# 验证IP地址是否为有效的IPv4或IPv6
function is_valid_ip() {
    is_valid_ipv4 "$1" || is_valid_ipv6 "$1"
}

function restore_saved_dns_file() {
    [ ! -f .original_dns.txt ] && return 0
    local saved_port=""
    local line
    local -a dns_args=()

    while IFS= read -r line || [ -n "$line" ]; do
        line=${line%$'\r'}
        if [[ "$line" == "# hardware_port="* ]]; then
            saved_port=${line#\# hardware_port=}
            continue
        fi
        line=$(echo "$line" | tr -d '[:space:]')
        [ -z "$line" ] && continue
        if [ "$line" = "empty" ] || is_valid_ip "$line"; then
            dns_args+=("$line")
        fi
    done <.original_dns.txt

    if [ -n "$saved_port" ] && [ "${#dns_args[@]}" -gt 0 ]; then
        networksetup -setdnsservers "$saved_port" "${dns_args[@]}" >/dev/null 2>&1 || true
    fi
    rm -f .original_dns.txt
}

# 检查参数
[ $# -lt 1 ] && echo "Usage: $0 <IP address>" && exit 1
! is_valid_ip "$1" && echo "$1 is not a valid IP address." && exit 1

# 根据接口名查找 networksetup 服务名
function find_hardware_port_by_dev() {
    local target_dev=$1
    [ -z "$target_dev" ] && return 0
    networksetup -listnetworkserviceorder | awk -v dev="$target_dev" '
        /^\([0-9]+\) /{port=$0; sub(/^\([0-9]+\) /, "", port)}
        /\(Hardware Port:/{
            if (match($0, /Device: [^)]+/)) {
                iface=substr($0, RSTART + 8, RLENGTH - 8)
                if (iface == dev) {print port; exit}
            }
        }
    '
}

# 获取默认非 utun 物理网络服务；TUN 已接管默认路由时回退到第一个 active 的物理接口
function resolve_hardware_port() {
    local nic port dev
    nic=$(route -n get default 2>/dev/null | awk '/interface:/{print $2; exit}')
    if [ -n "$nic" ] && [[ "$nic" != utun* ]]; then
        port=$(find_hardware_port_by_dev "$nic")
        if [ -n "$port" ]; then
            echo "$port"
            return 0
        fi
    fi

    while IFS= read -r dev; do
        [ -z "$dev" ] && continue
        [[ "$dev" == utun* ]] && continue
        if ifconfig "$dev" 2>/dev/null | grep -q "status: active"; then
            port=$(find_hardware_port_by_dev "$dev")
            if [ -n "$port" ]; then
                echo "$port"
                return 0
            fi
        fi
    done < <(networksetup -listnetworkserviceorder | awk '
        /\(Hardware Port:/{
            if (match($0, /Device: [^)]+/)) {
                print substr($0, RSTART + 8, RLENGTH - 8)
            }
        }
    ')
}

hardware_port=$(resolve_hardware_port)
if [ -z "$hardware_port" ]; then
    echo "No active physical network service found; skipping DNS update."
    exit 0
fi

# 若已存在旧备份：同端口且 DNS 已是目标值则幂等退出；若物理端口已切换则先还原旧网卡再备份新网卡
if [ -f .original_dns.txt ]; then
    first_line=$(head -n 1 .original_dns.txt | tr -d '\r')
    saved_port=""
    if [[ "$first_line" == "# hardware_port="* ]]; then
        saved_port=${first_line#\# hardware_port=}
    else
        saved_port="$hardware_port"
    fi

    if [ "$saved_port" = "$hardware_port" ]; then
        current_dns=$(networksetup -getdnsservers "$hardware_port" 2>/dev/null | tr -d '[:space:]')
        if [ "$current_dns" = "$1" ]; then
            exit 0
        fi
    else
        restore_saved_dns_file
    fi
fi

# 仅在尚未保存原始 DNS 时备份，避免 TUN 重复刷新时用代理 DNS 覆盖原始备份
if [ ! -f .original_dns.txt ]; then
    original_dns=$(networksetup -getdnsservers "$hardware_port")
    valid_ips=()
    while IFS= read -r ip || [ -n "$ip" ]; do
        ip=$(echo "$ip" | tr -d '[:space:]')
        if [ -n "$ip" ] && [ "$ip" != "$1" ] && is_valid_ip "$ip"; then
            valid_ips+=("$ip")
        fi
    done <<<"$original_dns"

    {
        printf '# hardware_port=%s\n' "$hardware_port"
        if [ "${#valid_ips[@]}" -eq 0 ]; then
            printf 'empty\n'
        else
            printf '%s\n' "${valid_ips[@]}"
        fi
    } >.original_dns.txt
fi

networksetup -setdnsservers "$hardware_port" "$1"
