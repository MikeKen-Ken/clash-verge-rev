import NetworkCheckRounded from "@mui/icons-material/NetworkCheckRounded";
import QueryStatsRounded from "@mui/icons-material/QueryStatsRounded";
import RefreshRounded from "@mui/icons-material/RefreshRounded";
import VisibilityOffRounded from "@mui/icons-material/VisibilityOffRounded";
import VisibilityRounded from "@mui/icons-material/VisibilityRounded";
import {
  Box,
  Button,
  ButtonGroup,
  Divider,
  FormControl,
  IconButton,
  MenuItem,
  Select,
  Tooltip,
} from "@mui/material";
import { useLockFn } from "ahooks";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useLocation } from "react-router";
import {
  closeAllConnections,
  flushDNS,
  flushFakeIp,
} from "tauri-plugin-mihomo-api";

import { BasePage, ToolbarControlTooltip } from "@/components/base";
import { markProxyModeChanged } from "@/hooks/use-fallback-switch-notify";
import { useClash } from "@/hooks/use-clash";
import { useLanEndpoints } from "@/hooks/use-lan-endpoints";
import { useUpdate } from "@/hooks/use-update";
import { useVerge } from "@/hooks/use-verge";
import { useVisibility } from "@/hooks/use-visibility";
import {
  useAppProxies,
  useAppStaticData,
} from "@/providers/app-data-context";
import { dispatchOpenUpdateDialog } from "@/services/auto-update-policy";
import {
  patchClashMode,
  patchRuntimeConfig,
} from "@/services/cmds";
import {
  getDelayCheckConcurrency,
  setDelayCheckConcurrency,
} from "@/services/delay";
import { showNotice } from "@/services/notice-service";
import { useUpdateState } from "@/services/states";
import {
  getRegionFlagLabel,
  listAvailableRegionsFromProxyGroups,
} from "@/services/proxy-region-sort";
import {
  getProxyBadgeMode,
  setProxyBadgeMode,
  subscribeProxyBadgeMode,
  type ProxyBadgeDisplayMode,
} from "@/services/proxy-pricing";
import { ConnectivityStatsDialog } from "@/components/proxy/connectivity-stats-dialog";
import { HideUnavailableNodesControl } from "@/components/proxy/hide-unavailable-nodes-control";
import { ProviderButton } from "@/components/proxy/provider-button";
import { ProviderButton as RuleProviderButton } from "@/components/rule/provider-button";
import { ProxyGroups } from "@/components/proxy/proxy-groups";
import { ProxySearchInput } from "@/components/proxy/proxy-search-input";
import { ProxySiteTestButtons } from "@/components/proxy/proxy-site-test-buttons";
import type { ProxySiteTestSelection } from "@/components/proxy/proxy-site-test-buttons";
import { ProxyToolsPopover } from "@/components/proxy/proxy-tools-popover";
import { useHideUnavailableNodes } from "@/components/proxy/use-hide-unavailable-nodes";

const MODES = ["rule", "global", "direct", "script", "offline"] as const;
type Mode = (typeof MODES)[number];
const MODE_BUTTONS = ["rule", "global", "direct", "offline"] as const satisfies readonly Mode[];
const MODE_SET = new Set<string>(MODES);
const isMode = (value: unknown): value is Mode =>
  typeof value === "string" && MODE_SET.has(value);

const DEFAULT_AUTO_REFRESH_INTERVAL_SECONDS = 5;

const DEFAULT_HEALTH_TIMEOUT_MS = 2000;

/** 健康检测相关下拉预设（ms） */
const HEALTH_CHECK_PRESETS = [500, 1000, 2000, 3000, 5000] as const;

const STORAGE_KEY_UI_MODE = "proxies_ui_mode";

const ProxyPage = () => {
  const { t } = useTranslation();

  /** Fork-specific offline mode label. */
  const getModeLabel = (mode: Mode) =>
    mode === "offline"
      ? t("proxies.page.modes.offline", { defaultValue: "离线" })
      : t(`proxies.page.modes.${mode}`);

  const location = useLocation();

  const { proxies: proxiesData, refreshProxy } = useAppProxies();
  const {
    clashConfig,
    refreshClashConfig,
    enableRuleProvidersFetch,
    ruleProviders,
    proxyProviders,
  } = useAppStaticData();
  const hasAnyProviders =
    Object.keys(ruleProviders || {}).length > 0 ||
    Object.keys(proxyProviders || {}).length > 0;
  const isProxiesRoute = location.pathname === "/proxies";
  const isDelayCheckingRef = useRef(false);
  const { verge, patchVerge, mutateVerge } = useVerge();
  const { clash, mutateClash } = useClash();
  const {
    allowLan,
    preferredLanIpv4,
    lanListenPorts,
    handleToggleAllowLan,
    handleRefreshLanPort,
  } = useLanEndpoints();

  const modeList = useMemo(() => MODE_BUTTONS, []);
  const visible = useVisibility();
  const wasVisibleRef = useRef(visible);

  // 前端自己记录当前模式，用于按钮选中状态，不依赖核心返回的 mode（核心在直连/全局时固定为 rule）
  const [uiMode, setUiMode] = useState<Mode>(() => {
    try {
      const stored = localStorage.getItem(STORAGE_KEY_UI_MODE);
      if (stored && isMode(stored)) return stored as Mode;
    } catch {
      // ignore
    }
    return "rule";
  });

  const autoRefreshTimerRef = useRef<ReturnType<typeof setInterval> | null>(
    null,
  );
  const checkAllDelayRunnerRef = useRef<(() => void) | null>(null);
  const [healthCheckConcurrency, setHealthCheckConcurrencyState] =
    useState<number>(() => getDelayCheckConcurrency());
  const [siteTestSelection, setSiteTestSelection] =
    useState<ProxySiteTestSelection | null>(null);
  const [regionFilter, setRegionFilter] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const { hideUnavailableNodes, setHideUnavailableNodes } =
    useHideUnavailableNodes();
  const [connectivityStatsOpen, setConnectivityStatsOpen] = useState(false);
  const [showProxyDetail, setShowProxyDetail] = useState(() => {
    try {
      return localStorage.getItem("proxy-show-detail") !== "0";
    } catch {
      return true;
    }
  });
  const [badgeMode, setBadgeModeState] = useState<ProxyBadgeDisplayMode>(() =>
    getProxyBadgeMode(),
  );
  useEffect(() => subscribeProxyBadgeMode(() => setBadgeModeState(getProxyBadgeMode())), []);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [regionSelectOpen, setRegionSelectOpen] = useState(false);

  const regionGroupsSignature = useMemo(() => {
    const groups: Array<{
      type?: string;
      name?: string;
      all?: Array<string | { name?: string }>;
    }> = proxiesData?.groups ?? [];
    return groups
      .filter((g) => g.type !== "Selector" && Array.isArray(g.all))
      .map(
        (g) =>
          `${g.name ?? ""}:${(g.all ?? []).map((p) => (typeof p === "string" ? p : (p.name ?? ""))).join(",")}`,
      )
      .join("|");
  }, [proxiesData?.groups]);

  const availableRegions = useMemo(() => {
    if (!regionGroupsSignature) return [];
    return listAvailableRegionsFromProxyGroups(proxiesData?.groups ?? []);
  }, [proxiesData?.groups, regionGroupsSignature]);

  useEffect(() => {
    if (!regionFilter) return;
    if (!availableRegions.some((item) => item.flag === regionFilter)) {
      setRegionFilter("");
    }
  }, [availableRegions, regionFilter]);

  const onChangeMode = useLockFn(async (mode: Mode) => {
    const previous = uiMode;
    setUiMode(mode);
    try {
      localStorage.setItem(STORAGE_KEY_UI_MODE, mode);
    } catch {
      // ignore
    }
    // 切换规则/全局/直连后 1 分钟内不发送 fallback 切换通知（与 TUN/系统代理一致）
    markProxyModeChanged();
    try {
      await patchClashMode(mode);
      refreshClashConfig();
    } catch {
      setUiMode(previous);
      try {
        localStorage.setItem(STORAGE_KEY_UI_MODE, previous);
      } catch {
        // ignore
      }
    }
  });

  // 后端 mode 非法时只修正后端，不改变前端按钮状态（uiMode 仅由用户点击维护）
  useEffect(() => {
    const raw = clashConfig?.mode?.toLowerCase();
    if (raw && !isMode(raw)) {
      void patchClashMode("rule")
        .then(() => refreshClashConfig())
        .catch(() => {});
    }
  }, [clashConfig?.mode, refreshClashConfig]);

  // 默认开启自动刷新，仅在窗口可见且处于 /proxies 路由时每 5 秒刷新一次；批量测速期间暂停轮询
  useEffect(() => {
    const isActive = visible && isProxiesRoute;
    if (!isActive) {
      wasVisibleRef.current = false;
      return;
    }

    enableRuleProvidersFetch();

    let inFlight = false;
    const runRefresh = () => {
      if (inFlight || isDelayCheckingRef.current) return;
      inFlight = true;
      void refreshProxy()
        .catch(() => {})
        .finally(() => {
          inFlight = false;
        });
    };

    if (!wasVisibleRef.current) {
      runRefresh();
    }
    wasVisibleRef.current = true;
    autoRefreshTimerRef.current = setInterval(
      runRefresh,
      DEFAULT_AUTO_REFRESH_INTERVAL_SECONDS * 1000,
    );
    return () => {
      if (autoRefreshTimerRef.current) {
        clearInterval(autoRefreshTimerRef.current);
        autoRefreshTimerRef.current = null;
      }
    };
  }, [enableRuleProvidersFetch, isProxiesRoute, refreshProxy, visible]);

  const strictRoute = clash?.tun?.["strict-route"] ?? true;
  const proxyAdsBlockEnabled = clash?.["proxy-ads-block"] ?? true;

  const handleRefreshProxy = useLockFn(async () => {
    await refreshProxy();
  });

  const handleFlushFakeIp = useLockFn(async () => {
    // flushFakeIp：整表清空 Fake-IP，并清 DNS 应答缓存；flushDNS：再清 DNS 并重置 DoH/DoT 连接
    await closeAllConnections();
    await flushFakeIp();
    await flushDNS();
    showNotice.success(t("proxies.page.tooltips.flushFakeIp"));
  });

  const { checkUpdate: triggerCheckUpdate } = useUpdate(false);
  const hasUpdate = useUpdateState();

  const handleCheckUpdate = useLockFn(async () => {
    setCheckingUpdate(true);
    try {
      const info = await triggerCheckUpdate();
      localStorage.setItem("last_check_update", Date.now().toString());
      // 仅 null 表示已是最新；undefined/异常结果不得误报最新
      if (info === null) {
        showNotice.success(
          "settings.components.verge.advanced.notifications.latestVersion",
        );
        return;
      }
      if (!info?.available) {
        throw new Error("检查更新返回异常结果");
      }
      dispatchOpenUpdateDialog(info);
    } catch (err) {
      showNotice.error(err);
    } finally {
      setCheckingUpdate(false);
    }
  });

  const handleStrictRouteChange = async (v: boolean) => {
    const currentTun = clash?.tun;
    if (!currentTun) return;
    mutateClash(
      (prev) =>
        prev != null
          ? {
              ...prev,
              tun: {
                ...(prev.tun ?? {}),
                "strict-route": v,
              },
            }
          : prev,
      false,
    );
    await patchRuntimeConfig({
      tun: {
        ...currentTun,
        "strict-route": v,
      },
    });
  };

  /** 只接受指定预设值或 undefined，避免写入异常大数或字符串 */
  const clampHealthValueByPresets = (
    raw: string,
    presets: readonly number[],
  ): number | undefined => {
    if (raw === "") return undefined;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 0) return undefined;
    return presets.includes(n) ? n : undefined;
  };

  return (
    <BasePage
      full
      contentStyle={{
        height: "100%",
        minHeight: 0,
        overflow: "hidden",
        display: "flex",
        flexDirection: "column",
      }}
      title={t("proxies.page.title.default")}
      header={
        <Box
          display="flex"
          alignItems="center"
          justifyContent="space-between"
          gap={1.5}
          flexWrap="wrap"
          width="100%"
        >
          <Box display="flex" alignItems="center" gap={1.5} flexWrap="wrap">
            <ButtonGroup size="small">
              {modeList.map((mode) => (
                <Button
                  key={mode}
                  variant={mode === uiMode ? "contained" : "outlined"}
                  aria-pressed={mode === uiMode}
                  data-selected={mode === uiMode ? "1" : "0"}
                  onClick={() => onChangeMode(mode)}
                  sx={{ textTransform: "capitalize" }}
                >
                  {getModeLabel(mode)}
                </Button>
              ))}
            </ButtonGroup>
            <ProxySearchInput value={searchQuery} onChange={setSearchQuery} />
            <HideUnavailableNodesControl
              checked={hideUnavailableNodes}
              onChange={setHideUnavailableNodes}
            />
            <ToolbarControlTooltip
              title={t("proxies.page.tooltips.filterByCountry")}
              panelOpen={regionSelectOpen}
            >
              <FormControl size="small" sx={{ minWidth: 112 }}>
                <Select
                  value={regionFilter}
                  displayEmpty
                  onOpen={() => setRegionSelectOpen(true)}
                  onClose={() => setRegionSelectOpen(false)}
                  onChange={(e) => {
                    setRegionFilter(String(e.target.value));
                  }}
                  sx={{ height: 32 }}
                  renderValue={(value) => {
                    if (!value) return t("proxies.page.labels.countryFilter");
                    const label = getRegionFlagLabel(value);
                    return label && label !== value
                      ? `${value} ${label}`
                      : value;
                  }}
                >
                  <MenuItem value="">
                    <em>{t("proxies.page.labels.allCountries")}</em>
                  </MenuItem>
                  {availableRegions.map(({ flag, label }) => (
                    <MenuItem key={flag} value={flag}>
                      {flag} {label}
                    </MenuItem>
                  ))}
                </Select>
              </FormControl>
            </ToolbarControlTooltip>
          </Box>
          <Box
            display="flex"
            alignItems="center"
            gap={0.75}
            flexWrap="wrap"
            sx={{ ml: "auto" }}
          >
            <ProxySiteTestButtons mode={uiMode} selection={siteTestSelection} />
            <Tooltip title={t("proxies.page.tooltips.delayCheck")}>
              <IconButton
                size="small"
                onClick={() => {
                  checkAllDelayRunnerRef.current?.();
                }}
                aria-label={t("proxies.page.tooltips.delayCheck")}
              >
                <NetworkCheckRounded fontSize="small" />
              </IconButton>
            </Tooltip>
            <Tooltip title={t("proxies.page.tooltips.connectivityStats")}>
              <IconButton
                size="small"
                aria-label={t("proxies.page.tooltips.connectivityStats")}
                onClick={() => {
                  setConnectivityStatsOpen(true);
                }}
              >
                <QueryStatsRounded fontSize="small" />
              </IconButton>
            </Tooltip>
            <Divider
              orientation="vertical"
              flexItem
              sx={{ mx: 0.25, my: 0.5 }}
            />
            <Tooltip
              title={
                badgeMode === "score"
                  ? t("proxies.page.tooltips.badgeModeScore", {
                      defaultValue: "当前显示节点综合分，点击切换为有效延迟",
                    })
                  : t("proxies.page.tooltips.badgeModeDelay", {
                      defaultValue: "当前显示节点有效延迟，点击切换为综合分",
                    })
              }
            >
              <Button
                size="small"
                variant="outlined"
                aria-label={
                  badgeMode === "score"
                    ? t("proxies.page.tooltips.badgeModeScore", {
                        defaultValue: "当前显示节点综合分，点击切换为有效延迟",
                      })
                    : t("proxies.page.tooltips.badgeModeDelay", {
                        defaultValue: "当前显示节点有效延迟，点击切换为综合分",
                      })
                }
                onClick={() => {
                  setProxyBadgeMode(badgeMode === "score" ? "delay" : "score");
                }}
                sx={{
                  minWidth: 34,
                  height: 28,
                  px: 0.75,
                  fontSize: 12,
                  fontWeight: 600,
                  lineHeight: 1,
                  textTransform: "none",
                  borderRadius: "8px",
                }}
              >
                {badgeMode === "score"
                  ? t("proxies.page.labels.badgeShortScore", {
                      defaultValue: "分",
                    })
                  : t("proxies.page.labels.badgeShortDelay", {
                      defaultValue: "ms",
                    })}
              </Button>
            </Tooltip>
            <Tooltip
              title={
                showProxyDetail
                  ? t("proxies.page.tooltips.showBasic")
                  : t("proxies.page.tooltips.showDetail")
              }
            >
              <IconButton
                size="small"
                aria-label={
                  showProxyDetail
                    ? t("proxies.page.tooltips.showBasic")
                    : t("proxies.page.tooltips.showDetail")
                }
                onClick={() => {
                  const next = !showProxyDetail;
                  setShowProxyDetail(next);
                  try {
                    localStorage.setItem("proxy-show-detail", next ? "1" : "0");
                  } catch {
                    // The toggle still applies for this session.
                  }
                }}
              >
                {showProxyDetail ? (
                  <VisibilityRounded fontSize="small" />
                ) : (
                  <VisibilityOffRounded fontSize="small" />
                )}
              </IconButton>
            </Tooltip>
            <Tooltip title={t("proxies.page.tooltips.refreshUi")}>
              <IconButton
                size="small"
                onClick={handleRefreshProxy}
                aria-label={t("proxies.page.tooltips.refreshUi")}
              >
                <RefreshRounded fontSize="small" />
              </IconButton>
            </Tooltip>
            {hasAnyProviders && (
              <Divider
                orientation="vertical"
                flexItem
                sx={{ mx: 0.25, my: 0.5 }}
              />
            )}
            <RuleProviderButton />
            <ProviderButton />
            <Divider
              orientation="vertical"
              flexItem
              sx={{ mx: 0.25, my: 0.5 }}
            />
            <ProxyToolsPopover
              allowLan={allowLan}
              onAllowLanChange={handleToggleAllowLan}
              localIp={preferredLanIpv4}
              lanPorts={lanListenPorts}
              onRefreshLanPort={handleRefreshLanPort}
              strictRoute={strictRoute}
              onStrictRouteChange={handleStrictRouteChange}
              proxyAdsBlock={proxyAdsBlockEnabled}
              onProxyAdsBlockToggle={(checked) => {
                mutateClash(
                  (prev) =>
                    prev != null
                      ? { ...prev, "proxy-ads-block": checked }
                      : prev,
                  false,
                );
              }}
              onProxyAdsBlockGuard={async (checked) => {
                await patchRuntimeConfig({ "proxy-ads-block": checked });
              }}
              healthCheckTimeout={verge?.health_check_timeout}
              healthCheckPresets={HEALTH_CHECK_PRESETS}
              onHealthCheckTimeoutChange={(raw) => {
                const v = clampHealthValueByPresets(raw, HEALTH_CHECK_PRESETS);
                mutateVerge({ ...verge, health_check_timeout: v }, false);
                void patchVerge({ health_check_timeout: v });
              }}
              healthCheckConcurrency={healthCheckConcurrency}
              onDelayConcurrencyChange={(value) => {
                setDelayCheckConcurrency(value);
                setHealthCheckConcurrencyState(getDelayCheckConcurrency());
              }}
              onFlushFakeIp={() => void handleFlushFakeIp()}
              checkingUpdate={checkingUpdate}
              hasUpdate={hasUpdate}
              onCheckUpdate={() => void handleCheckUpdate()}
            />
          </Box>
        </Box>
      }
    >
      <ProxyGroups
        mode={uiMode}
        isChainMode={false}
        chainConfigData={null}
        regionFilter={regionFilter || undefined}
        searchQuery={searchQuery}
        hideUnavailableNodes={hideUnavailableNodes}
        showProxyDetail={showProxyDetail}
        onRegisterCheckAll={(runner) => {
          checkAllDelayRunnerRef.current = runner;
        }}
        onDelayCheckingChange={(checking) => {
          isDelayCheckingRef.current = checking;
        }}
        onActiveSelectionChange={setSiteTestSelection}
      />
      <ConnectivityStatsDialog
        open={connectivityStatsOpen}
        onClose={() => setConnectivityStatsOpen(false)}
      />
    </BasePage>
  );
};

export default ProxyPage;
