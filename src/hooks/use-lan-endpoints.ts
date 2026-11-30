import { useLockFn } from "ahooks";
import { useMemo } from "react";

import { useClash } from "@/hooks/use-clash";
import { useNetworkInterfaces } from "@/hooks/use-network";
import { useVerge } from "@/hooks/use-verge";
import { patchRuntimeConfig, refreshLanPort } from "@/services/cmds";
import { showNotice } from "@/services/notice-service";
import { closeLanConnections } from "@/utils/close-connections";

const WIFI_INTERFACE_NAME_RE = /wi-?fi|wlan|wireless/i;
const ETHERNET_INTERFACE_NAME_RE = /ethernet|eth|en\d/i;
const VIRTUAL_INTERFACE_NAME_RE =
  /vpn|tun|tap|tailscale|wireguard|wg|v2ray|utun|ppp|loopback|virtual|vmware|hyper-v|vbox|docker|zerotier/i;

/** Resolves the preferred physical LAN IPv4 address, active listen ports, and LAN controls. */
export const useLanEndpoints = () => {
  const { verge, mutateVerge } = useVerge();
  const { clash, mutateClash } = useClash();
  const { networkInterfaces } = useNetworkInterfaces();

  const allowLan = clash?.["allow-lan"] ?? false;
  const mixedPort = clash?.["mixed-port"];
  const httpPort = clash?.port;
  const socksPort = clash?.["socks-port"];

  const preferredLanIpv4 = useMemo(() => {
    const scoreInterface = (name: string) => {
      const lowered = name.toLowerCase();
      if (VIRTUAL_INTERFACE_NAME_RE.test(lowered)) return 100;
      if (WIFI_INTERFACE_NAME_RE.test(lowered)) return 0;
      if (ETHERNET_INTERFACE_NAME_RE.test(lowered)) return 1;
      return 10;
    };

    const orderedInterfaces = [...networkInterfaces].sort((a, b) => {
      const scoreDiff = scoreInterface(a.name) - scoreInterface(b.name);
      if (scoreDiff !== 0) return scoreDiff;
      return a.name.localeCompare(b.name);
    });

    for (const iface of orderedInterfaces) {
      if (VIRTUAL_INTERFACE_NAME_RE.test(iface.name.toLowerCase())) continue;
      for (const addr of iface.addr) {
        const ip = addr.V4?.ip;
        if (!ip) continue;
        if (ip === "127.0.0.1" || ip.startsWith("169.254.")) continue;
        return ip;
      }
    }
    return undefined;
  }, [networkInterfaces]);

  const lanListenPorts = useMemo(() => {
    const ports: number[] = [];
    if (mixedPort) ports.push(mixedPort);
    if (verge?.verge_http_enabled && httpPort) ports.push(httpPort);
    if (verge?.verge_socks_enabled && socksPort) ports.push(socksPort);
    return Array.from(new Set(ports));
  }, [
    mixedPort,
    httpPort,
    socksPort,
    verge?.verge_http_enabled,
    verge?.verge_socks_enabled,
  ]);

  const lanEndpoints = useMemo(() => {
    if (!allowLan || !preferredLanIpv4 || lanListenPorts.length === 0) {
      return [];
    }
    return lanListenPorts.map((port) => `${preferredLanIpv4}:${port}`);
  }, [allowLan, preferredLanIpv4, lanListenPorts]);

  const primaryCopyValue = lanEndpoints[0] ?? preferredLanIpv4;

  const handleToggleAllowLan = useLockFn(async (enabled: boolean) => {
    const patchPayload: Partial<IConfigData> = { "allow-lan": enabled };
    if (enabled && preferredLanIpv4) {
      patchPayload["bind-address"] = preferredLanIpv4;
    }
    mutateClash(
      (prev) =>
        prev != null
          ? {
              ...prev,
              "allow-lan": enabled,
              ...(enabled && preferredLanIpv4
                ? { "bind-address": preferredLanIpv4 }
                : {}),
            }
          : prev,
      false,
    );
    await patchRuntimeConfig(patchPayload);
    if (!enabled) {
      const closedCount = await closeLanConnections();
      if (closedCount > 0) {
        showNotice.success(`Closed ${closedCount} LAN connection(s)`);
      }
    }
  });

  const handleRefreshLanPort = useLockFn(async () => {
    try {
      const port = await refreshLanPort();
      await Promise.all([mutateClash(), mutateVerge()]);
      showNotice.success(
        `LAN port changed to ${port}. Devices need the new address to connect.`,
      );
    } catch (err) {
      showNotice.error(err);
    }
  });

  return {
    allowLan,
    preferredLanIpv4,
    lanListenPorts,
    lanEndpoints,
    primaryCopyValue,
    handleToggleAllowLan,
    handleRefreshLanPort,
  };
};
