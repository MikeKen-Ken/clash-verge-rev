#!/bin/bash

[ ! -f .original_dns.txt ] && exit 0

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

function is_valid_ipv6() {
    local ip=$1
    if [[ ! $ip =~ ^([0-9a-fA-F]{0,4}:){1,7}[0-9a-fA-F]{0,4}$ ]] &&
        [[ ! $ip =~ ^(([0-9a-fA-F]{0,4}:){0,7}:|(:[0-9a-fA-F]{0,4}:){0,6}:[0-9a-fA-F]{0,4})$ ]]; then
        return 1
    fi
    return 0
}

function is_valid_ip() {
    is_valid_ipv4 "$1" || is_valid_ipv6 "$1"
}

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

saved_port=""
dns_args=()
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

hardware_port="$saved_port"
if [ -z "$hardware_port" ]; then
    hardware_port=$(resolve_hardware_port)
fi

if [ -n "$hardware_port" ] && [ "${#dns_args[@]}" -gt 0 ]; then
    networksetup -setdnsservers "$hardware_port" "${dns_args[@]}"
fi

rm -f .original_dns.txt
