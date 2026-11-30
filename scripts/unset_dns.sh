#!/bin/bash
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

hardware_port=$(resolve_hardware_port)
if [ -z "$hardware_port" ]; then
    rm -f .original_dns.txt
    exit 0
fi

if [ -f .original_dns.txt ]; then
    original_dns=$(cat .original_dns.txt)
    networksetup -setdnsservers "$hardware_port" $original_dns
    rm -f .original_dns.txt
fi
