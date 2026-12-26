import {
  ArrowDropDown,
  DeleteForeverRounded,
  MergeTypeRounded,
  RuleRounded,
  TableChartRounded,
  TableRowsRounded,
} from "@mui/icons-material";
import {
  Box,
  Button,
  ButtonGroup,
  IconButton,
  Menu,
  MenuItem,
  Tooltip,
} from "@mui/material";
import { useLockFn } from "ahooks";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
} from "react";
import { useTranslation } from "react-i18next";
import { Virtuoso } from "react-virtuoso";
import { closeAllConnections } from "tauri-plugin-mihomo-api";

import {
  BaseEmpty,
  BasePage,
  BaseSearchBox,
  BaseStyledSelect,
} from "@/components/base";
import {
  ConnectionDetail,
  ConnectionDetailRef,
} from "@/components/connection/connection-detail";
import { ConnectionItem } from "@/components/connection/connection-item";
import { ConnectionTable } from "@/components/connection/connection-table";
import {
  CONNECTION_ORDER_OPTIONS,
  filterConnectionsForDisplay,
  type ConnectionNetworkFilter,
  type ConnectionOrderKey,
} from "@/components/connection/filter-connections";
import { LanDevicesGrid } from "@/components/connection/lan-devices-grid";
import {
  buildLanDeviceItems,
  extractLocalInterfaceIps,
  isLanSourceIp,
  isRemoteLanClientConnection,
} from "@/features/lan-devices/model";
import {
  addBlockedLanSourceIp,
  normalizeBlockedLanSourceIps,
} from "@/features/lan-devices/state";
import { ConnectionRuleMenu } from "@/features/session-rules/connection-rule-menu";
import { SessionRulesPanel } from "@/features/session-rules/session-rules-panel";
import { useSessionRules } from "@/features/session-rules/use-session-rules";
import { useClash } from "@/hooks/use-clash";
import {
  CLOSED_CONNECTIONS_LIMITS,
  DEFAULT_CLOSED_CONNECTIONS_LIMIT,
  useConnectionSetting,
} from "@/hooks/use-connection-setting";
import { useNetworkInterfaces } from "@/hooks/use-network";
import { usePageSearch } from "@/hooks/use-page-search";
import { useConnectionDataContext } from "@/providers/connection-data-context";
import { patchRuntimeConfig } from "@/services/cmds";
import { showNotice } from "@/services/notice-service";
import {
  closeConnectionsBySourceIp,
  closeConnectionsExcludingDirect,
} from "@/utils/close-connections";
import { getConnectionStartMs } from "@/utils/non-direct-session-traffic";

type OrderKey = ConnectionOrderKey;

let savedNetworkFilter: ConnectionNetworkFilter = "all";

const DEFAULT_LAN_SILENT_THRESHOLD_SECONDS = 60;

const ConnectionsPage = () => {
  const { t } = useTranslation();
  const { searchState, hasSearchQuery, match, onSearch } =
    usePageSearch("connections");
  const [networkFilter, setNetworkFilter] =
    useState<ConnectionNetworkFilter>(savedNetworkFilter);
  const [curOrderOpt, setCurOrderOpt] = useState<OrderKey>("default");
  const [connectionsType, setConnectionsType] = useState<"active" | "closed">(
    "active",
  );
  const [mergeByDomain, setMergeByDomain] = useState(false);
  const [blockedLanIps, setBlockedLanIps] = useState<string[]>([]);
  const [lanMaxDevices, setLanMaxDevices] = useState<number>(0);
  const [lanSilentThresholdSeconds, setLanSilentThresholdSeconds] =
    useState<number>(DEFAULT_LAN_SILENT_THRESHOLD_SECONDS);
  const lastActiveAtByIpRef = useRef<Map<string, number>>(new Map());
  const blockedLanIpsRef = useRef<string[]>([]);
  const lanSettingsRef = useRef({
    lanMaxDevices: 0,
    lanSilentThresholdSeconds: DEFAULT_LAN_SILENT_THRESHOLD_SECONDS,
  });
  const lanSettingsPersistPendingRef = useRef(false);
  const lanSettingsPersistRunningRef = useRef(false);
  const closingBlockedIpsRef = useRef<Set<string>>(new Set());
  const blockedCloseLastRunAtRef = useRef<Map<string, number>>(new Map());
  const { clash, patchClash } = useClash();
  const { networkInterfaces } = useNetworkInterfaces();

  const {
    response: { data: connections },
    clearClosedConnections,
  } = useConnectionDataContext();

  const [setting, setSetting] = useConnectionSetting();
  const connectionsView = setting?.connectionsView ?? "connections";

  const isTableLayout = setting.layout === "table";
  const blockedLanIpSet = useMemo(
    () => new Set(blockedLanIps),
    [blockedLanIps],
  );
  const localInterfaceIps = useMemo(
    () => extractLocalInterfaceIps(networkInterfaces),
    [networkInterfaces],
  );

  const [isColumnManagerOpen, setIsColumnManagerOpen] = useState(false);
  const [sessionRulesOpen, setSessionRulesOpen] = useState(false);
  const [ruleMenuState, setRuleMenuState] = useState<{
    connection: IConnectionsItem;
    position: { top: number; left: number };
  } | null>(null);
  const { data: sessionRules = [] } = useSessionRules();

  const handleConnectionContextMenu = useCallback(
    (event: MouseEvent, connection: IConnectionsItem) => {
      setRuleMenuState({
        connection,
        position: { top: event.clientY, left: event.clientX },
      });
    },
    [],
  );

  const [filterConn] = useMemo(
    () => [
      filterConnectionsForDisplay({
        connections,
        connectionsType,
        blockedLanIpSet,
        match,
        orderKey: curOrderOpt,
        mergeByDomain,
        isTableLayout,
        hasSearchQuery,
        networkFilter,
      }),
    ],
    [
      connections,
      connectionsType,
      match,
      curOrderOpt,
      mergeByDomain,
      blockedLanIpSet,
      isTableLayout,
      hasSearchQuery,
      networkFilter,
    ],
  );

  const isDevicesView =
    connectionsType === "active" && connectionsView === "devices";

  const activeLanConnections = useMemo(() => {
    if (!isDevicesView) return [];
    const active = connections?.activeConnections ?? [];
    return active.filter(
      (conn) =>
        !blockedLanIpSet.has(conn.metadata?.sourceIP || "") &&
        isRemoteLanClientConnection(conn, localInterfaceIps),
    );
  }, [
    isDevicesView,
    connections?.activeConnections,
    blockedLanIpSet,
    localInterfaceIps,
  ]);
  const silentDeviceItems = useMemo(() => {
    if (!isDevicesView) return [];
    const byIp = new Map<string, IConnectionsItem[]>();
    activeLanConnections.forEach((conn) => {
      const sourceIp = conn.metadata?.sourceIP || "";
      if (!sourceIp) return;
      if (!byIp.has(sourceIp)) byIp.set(sourceIp, []);
      byIp.get(sourceIp)!.push(conn);
    });
    const now = Date.now();
    const result: { ip: string; lastUsed: number }[] = [];
    byIp.forEach((list, ip) => {
      const hasTraffic = list.some(
        (conn) => (conn.curUpload ?? 0) > 0 || (conn.curDownload ?? 0) > 0,
      );
      const latestStart = list.reduce(
        (latest, conn) => Math.max(latest, getConnectionStartMs(conn)),
        0,
      );
      if (hasTraffic) {
        lastActiveAtByIpRef.current.set(ip, now);
        return;
      }
      const lastActiveAt = lastActiveAtByIpRef.current.get(ip) ?? latestStart;
      if (
        lastActiveAt > 0 &&
        now - lastActiveAt >= lanSilentThresholdSeconds * 1000
      ) {
        result.push({ ip, lastUsed: lastActiveAt });
      }
    });
    return result.sort((a, b) => b.lastUsed - a.lastUsed);
  }, [activeLanConnections, isDevicesView, lanSilentThresholdSeconds]);
  const silentIpSet = useMemo(
    () => new Set(silentDeviceItems.map((item) => item.ip)),
    [silentDeviceItems],
  );
  const activeLanDeviceCount = useMemo(
    () =>
      new Set(
        activeLanConnections
          .map((conn) => conn.metadata?.sourceIP || "")
          .filter((ip) => ip.length > 0),
      ).size,
    [activeLanConnections],
  );
  const lanDeviceItems = useMemo(() => {
    if (!isDevicesView) return [];
    const nonSilent = activeLanConnections.filter(
      (conn) => !silentIpSet.has(conn.metadata?.sourceIP || ""),
    );
    return buildLanDeviceItems(nonSilent);
  }, [activeLanConnections, isDevicesView, silentIpSet]);
  const blockedLastUsedMap = useMemo(() => {
    const map = new Map<string, number>();
    if (!isDevicesView || blockedLanIpSet.size === 0) return map;
    for (const conn of connections?.activeConnections ?? []) {
      const sourceIp = conn.metadata?.sourceIP || "";
      if (!sourceIp || !blockedLanIpSet.has(sourceIp)) continue;
      const startMs = getConnectionStartMs(conn);
      if (startMs > 0) {
        map.set(sourceIp, Math.max(map.get(sourceIp) ?? 0, startMs));
      }
    }
    for (const conn of connections?.closedConnections ?? []) {
      const sourceIp = conn.metadata?.sourceIP || "";
      if (!sourceIp || !blockedLanIpSet.has(sourceIp)) continue;
      const startMs = getConnectionStartMs(conn);
      if (startMs > 0) {
        map.set(sourceIp, Math.max(map.get(sourceIp) ?? 0, startMs));
      }
    }
    return map;
  }, [
    isDevicesView,
    connections?.activeConnections,
    connections?.closedConnections,
    blockedLanIpSet,
  ]);
  const disconnectedDeviceItems = useMemo(() => {
    if (!isDevicesView) return [];
    const active = connections?.activeConnections ?? [];
    const closed = connections?.closedConnections ?? [];
    const activeIpSet = new Set(
      active
        .filter((conn) => isRemoteLanClientConnection(conn, localInterfaceIps))
        .map((conn) => conn.metadata?.sourceIP || "")
        .filter((ip) => ip.length > 0),
    );
    const closedLastUsed = new Map<string, number>();
    closed.forEach((conn) => {
      const ip = conn.metadata?.sourceIP || "";
      if (!ip) return;
      if (!isRemoteLanClientConnection(conn, localInterfaceIps)) return;
      if (blockedLanIpSet.has(ip)) return;
      if (activeIpSet.has(ip)) return;
      const startMs = getConnectionStartMs(conn);
      if (startMs <= 0) return;
      closedLastUsed.set(ip, Math.max(closedLastUsed.get(ip) ?? 0, startMs));
    });
    const disconnected = Array.from(closedLastUsed.entries()).map(
      ([ip, lastUsed]) => ({
        ip,
        lastUsed,
        status: "disconnected" as const,
      }),
    );
    const silent = silentDeviceItems.map((item) => ({
      ip: item.ip,
      lastUsed: item.lastUsed,
      status: "silent" as const,
    }));
    return [...silent, ...disconnected].sort((a, b) => b.lastUsed - a.lastUsed);
  }, [
    isDevicesView,
    connections?.activeConnections,
    connections?.closedConnections,
    blockedLanIpSet,
    silentDeviceItems,
    localInterfaceIps,
  ]);

  const onCloseAll = useLockFn(closeAllConnections);
  const onCloseExcludingDirect = useLockFn(closeConnectionsExcludingDirect);
  const onDisableDevice = useLockFn(async (sourceIp: string) => {
    await closeConnectionsBySourceIp(sourceIp);
    const next = addBlockedLanSourceIp(blockedLanIps, sourceIp);
    await patchRuntimeConfig({
      "clash-for-android": {
        "lan-blocked-devices": next,
      },
    } as Partial<IConfigData>);
    setBlockedLanIps(next);
    showNotice.success("已禁用该设备");
  });
  const onDisconnectDevice = useLockFn(async (sourceIp: string) => {
    const closedCount = await closeConnectionsBySourceIp(sourceIp);
    if (closedCount > 0) {
      showNotice.success(`已断开设备连接（${closedCount}）`);
      return;
    }
    showNotice.success("该设备当前无可断开的连接");
  });
  const onEnableDevice = useLockFn(async (sourceIp: string) => {
    const next = normalizeBlockedLanSourceIps(
      blockedLanIps.filter((ip) => ip !== sourceIp),
    );
    await patchRuntimeConfig({
      "clash-for-android": {
        "lan-blocked-devices": next,
      },
    } as Partial<IConfigData>);
    setBlockedLanIps(next);
    showNotice.success("已从禁用列表移除");
  });
  const flushLanSettingsPersist = useCallback(async () => {
    if (lanSettingsPersistRunningRef.current) return;
    lanSettingsPersistRunningRef.current = true;
    try {
      while (lanSettingsPersistPendingRef.current) {
        lanSettingsPersistPendingRef.current = false;
        const current = lanSettingsRef.current;
        await patchRuntimeConfig({
          "clash-for-android": {
            "lan-max-devices": current.lanMaxDevices,
            "lan-over-limit-action": "reject",
            "lan-silent-threshold-seconds": current.lanSilentThresholdSeconds,
          },
        } as Partial<IConfigData>);
      }
    } finally {
      lanSettingsPersistRunningRef.current = false;
    }
  }, []);
  const queueLanSettingsPersist = useCallback(() => {
    lanSettingsPersistPendingRef.current = true;
    void flushLanSettingsPersist();
  }, [flushLanSettingsPersist]);
  const onLanMaxDevicesChange = useCallback(
    (value: number) => {
      const normalized = Number.isFinite(value)
        ? Math.max(0, Math.floor(value))
        : 0;
      lanSettingsRef.current = {
        ...lanSettingsRef.current,
        lanMaxDevices: normalized,
      };
      setLanMaxDevices(normalized);
      queueLanSettingsPersist();
      showNotice.success("设备数量限制已生效");
    },
    [queueLanSettingsPersist],
  );
  const onLanSilentThresholdChange = useCallback(
    (value: number) => {
      const normalized = Number.isFinite(value)
        ? Math.max(5, Math.min(3600, Math.floor(value)))
        : DEFAULT_LAN_SILENT_THRESHOLD_SECONDS;
      lanSettingsRef.current = {
        ...lanSettingsRef.current,
        lanSilentThresholdSeconds: normalized,
      };
      setLanSilentThresholdSeconds(normalized);
      queueLanSettingsPersist();
      showNotice.success("静默阈值已生效");
    },
    [queueLanSettingsPersist],
  );

  const [closeMenuAnchor, setCloseMenuAnchor] = useState<null | HTMLElement>(
    null,
  );
  const isCloseMenuOpen = Boolean(closeMenuAnchor);

  const detailRef = useRef<ConnectionDetailRef>(null!);
  const handleShowDetail = useCallback(
    (detail: IConnectionsItem) => {
      detailRef.current?.open(detail, connectionsType === "closed");
    },
    [connectionsType],
  );

  const handleCloseMenuClick = useCallback(
    (event: React.MouseEvent<HTMLElement>) => {
      setCloseMenuAnchor(event.currentTarget);
    },
    [],
  );

  const handleCloseMenuClose = useCallback(() => {
    setCloseMenuAnchor(null);
  }, []);

  const handleCloseAll = useCallback(() => {
    onCloseAll();
    handleCloseMenuClose();
  }, [onCloseAll, handleCloseMenuClose]);

  const handleCloseExcludingDirect = useCallback(() => {
    onCloseExcludingDirect();
    handleCloseMenuClose();
  }, [onCloseExcludingDirect, handleCloseMenuClose]);

  const hasTableData = filterConn.length > 0;
  const hasDeviceData =
    lanDeviceItems.length > 0 ||
    blockedLanIps.length > 0 ||
    disconnectedDeviceItems.length > 0;

  const [prevClash, setPrevClash] = useState(clash);
  if (prevClash !== clash) {
    setPrevClash(clash);
    const fromConfig =
      clash?.["clash-for-android"]?.["lan-blocked-devices"] ?? [];
    const nextLanMaxDevices = Math.max(
      0,
      clash?.["clash-for-android"]?.["lan-max-devices"] ?? 0,
    );
    const nextLanSilentThresholdSeconds = Math.max(
      5,
      clash?.["clash-for-android"]?.["lan-silent-threshold-seconds"] ??
        DEFAULT_LAN_SILENT_THRESHOLD_SECONDS,
    );
    const nextBlocked = normalizeBlockedLanSourceIps(fromConfig);
    const blockedChanged =
      nextBlocked.length !== blockedLanIps.length ||
      nextBlocked.some((ip, index) => ip !== blockedLanIps[index]);
    if (blockedChanged) {
      setBlockedLanIps(nextBlocked);
    }
    if (lanMaxDevices !== nextLanMaxDevices) {
      setLanMaxDevices(nextLanMaxDevices);
    }
    if (lanSilentThresholdSeconds !== nextLanSilentThresholdSeconds) {
      setLanSilentThresholdSeconds(nextLanSilentThresholdSeconds);
    }
  }

  useEffect(() => {
    blockedLanIpsRef.current = blockedLanIps;
    lanSettingsRef.current = {
      lanMaxDevices,
      lanSilentThresholdSeconds,
    };
  }, [blockedLanIps, lanMaxDevices, lanSilentThresholdSeconds]);

  useEffect(() => {
    const active = connections?.activeConnections ?? [];
    if (active.length === 0 || blockedLanIpSet.size === 0) return;
    const targets = Array.from(
      new Set(
        active
          .filter((conn) =>
            isRemoteLanClientConnection(conn, localInterfaceIps),
          )
          .map((conn) => conn.metadata?.sourceIP || "")
          .filter((ip) => ip && blockedLanIpSet.has(ip) && isLanSourceIp(ip)),
      ),
    );
    if (targets.length === 0) return;
    const now = Date.now();
    const runnableTargets = targets.filter((ip) => {
      if (closingBlockedIpsRef.current.has(ip)) return false;
      const lastRunAt = blockedCloseLastRunAtRef.current.get(ip) ?? 0;
      // 同一设备短时间内不重复执行关闭，避免高频 ws 更新触发风暴调用
      return now - lastRunAt >= 2000;
    });
    if (runnableTargets.length === 0) return;
    runnableTargets.forEach((ip) => {
      closingBlockedIpsRef.current.add(ip);
      blockedCloseLastRunAtRef.current.set(ip, now);
    });
    void Promise.allSettled(
      runnableTargets.map(async (ip) => {
        try {
          await closeConnectionsBySourceIp(ip);
        } finally {
          closingBlockedIpsRef.current.delete(ip);
        }
      }),
    );
  }, [connections?.activeConnections, blockedLanIpSet, localInterfaceIps]);

  return (
    <BasePage
      full
      title={
        <span style={{ whiteSpace: "nowrap" }}>
          {t("connections.page.title")}
        </span>
      }
      contentStyle={{
        height: "100%",
        display: "flex",
        flexDirection: "column",
        overflow: "hidden",
        borderRadius: "8px",
        minHeight: 0,
      }}
      header={
        <Box sx={{ display: "flex", alignItems: "center", gap: 1.5 }}>
          <Button
            size="small"
            variant={sessionRules.length > 0 ? "contained" : "outlined"}
            color={sessionRules.length > 0 ? "secondary" : "primary"}
            startIcon={<RuleRounded />}
            onClick={() => setSessionRulesOpen(true)}
          >
            {t("connections.components.actions.temporaryRules", {
              count: sessionRules.length,
            })}
          </Button>
          <Tooltip
            title={t("settings.sections.clash.form.tooltips.processLookup")}
          >
            <Button
              size="small"
              variant={
                clash?.["find-process-mode"] !== "off"
                  ? "contained"
                  : "outlined"
              }
              color="primary"
              onClick={() => {
                const nextMode =
                  clash?.["find-process-mode"] !== "off" ? "off" : "strict";
                void patchClash({ "find-process-mode": nextMode }).catch(
                  (err) => showNotice.error(err),
                );
              }}
            >
              {t(
                clash?.["find-process-mode"] !== "off"
                  ? "connections.components.actions.processLookupOn"
                  : "connections.components.actions.processLookupOff",
              )}
            </Button>
          </Tooltip>
          <Tooltip
            title={
              isTableLayout
                ? t("shared.actions.listView")
                : t("shared.actions.tableView")
            }
          >
            <IconButton
              color="inherit"
              size="small"
              aria-label={
                isTableLayout
                  ? t("shared.actions.listView")
                  : t("shared.actions.tableView")
              }
              onClick={() =>
                setSetting((o) =>
                  o?.layout !== "table"
                    ? { ...o, layout: "table" }
                    : { ...o, layout: "list" },
                )
              }
            >
              {isTableLayout ? <TableRowsRounded /> : <TableChartRounded />}
            </IconButton>
          </Tooltip>
          {connectionsType === "closed" && (
            <Button
              size="small"
              variant="outlined"
              color="primary"
              startIcon={<DeleteForeverRounded />}
              onClick={() => clearClosedConnections()}
            >
              {t("connections.components.actions.clearClosed")}
            </Button>
          )}
          <ButtonGroup size="small" variant="contained">
            <Button onClick={handleCloseExcludingDirect}>
              <span style={{ whiteSpace: "nowrap" }}>
                {t("connections.components.actions.closeNonDirect")}
              </span>
            </Button>
            <Button
              size="small"
              aria-controls={isCloseMenuOpen ? "close-menu" : undefined}
              aria-expanded={isCloseMenuOpen ? "true" : undefined}
              aria-haspopup="true"
              onClick={handleCloseMenuClick}
            >
              <ArrowDropDown />
            </Button>
          </ButtonGroup>
          <Menu
            id="close-menu"
            anchorEl={closeMenuAnchor}
            open={isCloseMenuOpen}
            onClose={handleCloseMenuClose}
            MenuListProps={{
              "aria-labelledby": "close-button",
            }}
          >
            <MenuItem onClick={handleCloseExcludingDirect}>
              {t("connections.components.actions.closeNonDirect")}
            </MenuItem>
            <MenuItem onClick={handleCloseAll}>
              {t("shared.actions.closeAll")}
            </MenuItem>
          </Menu>
        </Box>
      }
    >
      <Box
        sx={(theme) => ({
          pt: 1,
          pb: 0.75,
          mb: 0.5,
          px: "10px",
          minHeight: "36px",
          display: "flex",
          flexWrap: "wrap",
          alignItems: "center",
          gap: 1,
          rowGap: 1,
          minWidth: 0,
          userSelect: "text",
          position: "sticky",
          top: 0,
          zIndex: 2,
          bgcolor: theme.palette.mode === "dark" ? "#12151C" : "#F4F6F9",
          borderBottom: "1px solid var(--divider-color)",
        })}
      >
        <ButtonGroup sx={{ mr: 1, flexBasis: "content", flexShrink: 0 }}>
          <Button
            size="small"
            variant={connectionsType === "active" ? "contained" : "outlined"}
            onClick={() => setConnectionsType("active")}
          >
            {t("connections.components.actions.active")}{" "}
            {connections?.activeConnections.length}
          </Button>
          <Button
            size="small"
            variant={connectionsType === "closed" ? "contained" : "outlined"}
            onClick={() => {
              setConnectionsType("closed");
              setSetting((o) => ({
                ...(o ?? {
                  layout: "table",
                  closedConnectionsLimit: DEFAULT_CLOSED_CONNECTIONS_LIMIT,
                  connectionsView: "connections",
                }),
                connectionsView: "connections",
              }));
            }}
          >
            {t("connections.components.actions.closed")}{" "}
            {connections?.closedConnections.length}
          </Button>
        </ButtonGroup>
        {connectionsType === "active" && (
          <Button
            size="small"
            variant={connectionsView === "devices" ? "contained" : "outlined"}
            onClick={() =>
              setSetting((o) => {
                const base: IConnectionSetting = o ?? {
                  layout: "table",
                  closedConnectionsLimit: DEFAULT_CLOSED_CONNECTIONS_LIMIT,
                  connectionsView: "connections",
                };
                return {
                  ...base,
                  connectionsView:
                    (base.connectionsView ?? "connections") === "connections"
                      ? "devices"
                      : "connections",
                };
              })
            }
          >
            {t("connections.components.actions.deviceView", {
              count: activeLanDeviceCount,
            })}
          </Button>
        )}
        {connectionsType === "active" && connectionsView === "devices" && (
          <>
            <BaseStyledSelect
              value={String(lanMaxDevices)}
              onChange={(e) => onLanMaxDevicesChange(Number(e.target.value))}
              sx={{ minWidth: 110 }}
              title={t("connections.components.devices.maxDevicesTitle")}
            >
              {[0, 1, 2, 3, 4, 5, 8, 10, 15, 20].map((value) => (
                <MenuItem key={value} value={String(value)}>
                  <span style={{ fontSize: 14 }}>
                    {value === 0
                      ? t("connections.components.devices.deviceLimitUnlimited")
                      : t("connections.components.devices.deviceLimitOption", {
                          count: value,
                        })}
                  </span>
                </MenuItem>
              ))}
            </BaseStyledSelect>
            <BaseStyledSelect
              value={String(lanSilentThresholdSeconds)}
              onChange={(e) =>
                onLanSilentThresholdChange(Number(e.target.value))
              }
              sx={{ minWidth: 170 }}
              title={t("connections.components.devices.idleThresholdTitle")}
            >
              {[15, 30, 45, 60, 90, 120, 180, 300, 600].map((value) => (
                <MenuItem key={value} value={String(value)}>
                  <span style={{ fontSize: 14 }}>
                    {t("connections.components.devices.idleThresholdOption", {
                      seconds: value,
                    })}
                  </span>
                </MenuItem>
              ))}
            </BaseStyledSelect>
          </>
        )}
        {!isTableLayout && (
          <BaseStyledSelect
            value={curOrderOpt}
            onChange={(e) => setCurOrderOpt(e.target.value as OrderKey)}
          >
            {CONNECTION_ORDER_OPTIONS.map((option) => (
              <MenuItem key={option.id} value={option.id}>
                <span style={{ fontSize: 14 }}>{t(option.labelKey)}</span>
              </MenuItem>
            ))}
          </BaseStyledSelect>
        )}
        {connectionsType === "closed" && (
          <Box
            sx={{
              display: "flex",
              alignItems: "center",
              gap: 1,
              flexWrap: "wrap",
              flexShrink: 0,
            }}
          >
            <BaseStyledSelect
              value={String(
                setting?.closedConnectionsLimit ??
                  DEFAULT_CLOSED_CONNECTIONS_LIMIT,
              )}
              onChange={(e) =>
                setSetting((o) => {
                  const base: IConnectionSetting = o ?? {
                    layout: "table",
                    closedConnectionsLimit: DEFAULT_CLOSED_CONNECTIONS_LIMIT,
                  };
                  return {
                    ...base,
                    closedConnectionsLimit: Number(
                      e.target.value,
                    ) as IConnectionSetting["closedConnectionsLimit"],
                  };
                })
              }
              sx={{ minWidth: 100, flexShrink: 0 }}
              title={t("connections.components.closedRetention")}
            >
              {CLOSED_CONNECTIONS_LIMITS.map((n) => (
                <MenuItem key={n} value={String(n)}>
                  <span style={{ fontSize: 14 }}>
                    {t("connections.components.retentionEntries", { count: n })}
                  </span>
                </MenuItem>
              ))}
            </BaseStyledSelect>
            <Button
              size="small"
              variant={mergeByDomain ? "contained" : "outlined"}
              onClick={() => setMergeByDomain((v) => !v)}
              startIcon={<MergeTypeRounded />}
              sx={{ flexShrink: 0 }}
            >
              {mergeByDomain
                ? t("connections.components.actions.cancelMergeByDomain")
                : t("connections.components.actions.mergeByDomain")}
            </Button>
          </Box>
        )}
        {!isDevicesView && (
          <Tooltip title={t("connections.components.networkFilter.tooltip")}>
            <span style={{ display: "inline-flex", flexShrink: 0 }}>
              <BaseStyledSelect
                value={networkFilter}
                onChange={(e) => {
                  const next = e.target.value as ConnectionNetworkFilter;
                  savedNetworkFilter = next;
                  setNetworkFilter(next);
                }}
                sx={{
                  minWidth: 100,
                  width: "auto",
                  height: 33.375,
                  flexShrink: 0,
                  '[role="button"]': { py: 0.65 },
                }}
              >
                <MenuItem value="all">
                  <span style={{ fontSize: 14 }}>
                    {t("connections.components.networkFilter.all")}
                  </span>
                </MenuItem>
                <MenuItem value="tcp">
                  <span style={{ fontSize: 14 }}>TCP</span>
                </MenuItem>
                <MenuItem value="udp">
                  <span style={{ fontSize: 14 }}>UDP</span>
                </MenuItem>
              </BaseStyledSelect>
            </span>
          </Tooltip>
        )}
        <Box
          sx={{
            flex: "1 1 140px",
            minWidth: 0,
            display: "flex",
            alignItems: "center",
            "& > *": {
              flex: 1,
              minWidth: 0,
            },
          }}
        >
          <BaseSearchBox
            defaultValue={searchState.text}
            matchCase={searchState.matchCase}
            matchWholeWord={searchState.matchWholeWord}
            useRegularExpression={searchState.useRegularExpression}
            onSearch={onSearch}
          />
        </Box>
      </Box>

      {connectionsType === "active" && connectionsView === "devices" ? (
        !hasDeviceData ? (
          <BaseEmpty />
        ) : (
          <LanDevicesGrid
            lanDeviceItems={lanDeviceItems}
            blockedLanIps={blockedLanIps}
            blockedLastUsedMap={blockedLastUsedMap}
            disconnectedDeviceItems={disconnectedDeviceItems}
            onDisconnectDevice={onDisconnectDevice}
            onDisableDevice={onDisableDevice}
            onEnableDevice={onEnableDevice}
          />
        )
      ) : !hasTableData ? (
        <BaseEmpty />
      ) : isTableLayout ? (
        <ConnectionTable
          connections={filterConn}
          onShowDetail={handleShowDetail}
          onContextMenu={handleConnectionContextMenu}
          columnManagerOpen={isTableLayout && isColumnManagerOpen}
          onOpenColumnManager={() => setIsColumnManagerOpen(true)}
          onCloseColumnManager={() => setIsColumnManagerOpen(false)}
        />
      ) : (
        <Virtuoso
          style={{
            flex: 1,
            borderRadius: "8px",
            WebkitOverflowScrolling: "touch",
            overscrollBehavior: "contain",
          }}
          data={filterConn}
          itemContent={(_, item) => (
            <ConnectionItem
              value={item}
              closed={connectionsType === "closed"}
              onShowDetail={() =>
                detailRef.current?.open(item, connectionsType === "closed")
              }
              onContextMenu={handleConnectionContextMenu}
            />
          )}
        />
      )}
      <ConnectionDetail ref={detailRef} />
      <ConnectionRuleMenu
        connection={ruleMenuState?.connection ?? null}
        position={ruleMenuState?.position ?? null}
        onClose={() => setRuleMenuState(null)}
      />
      <SessionRulesPanel
        open={sessionRulesOpen}
        onClose={() => setSessionRulesOpen(false)}
      />
    </BasePage>
  );
};

export default ConnectionsPage;
