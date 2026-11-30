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

# 仅在尚未保存原始 DNS 时备份，避免 TUN 重复刷新时用代理 DNS 覆盖原始备份
if [ ! -f .original_dns.txt ]; then
    original_dns=$(networksetup -getdnsservers "$hardware_port")

    is_valid_dns=false
    for ip in $original_dns; do
        ip=$(echo "$ip" | tr -d '[:space:]')
        if [ -n "$ip" ] && (is_valid_ipv4 "$ip" || is_valid_ipv6 "$ip"); then
            is_valid_dns=true
            break
        fi
    done

    if [ "$is_valid_dns" = false ]; then
        echo "empty" >.original_dns.txt
    else
        echo "$original_dns" >.original_dns.txt
    fi
fi
networksetup -setdnsservers "$hardware_port" "$1"
