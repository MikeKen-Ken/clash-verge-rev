import NetworkCheckRounded from "@mui/icons-material/NetworkCheckRounded";
import QueryStatsRounded from "@mui/icons-material/QueryStatsRounded";
import RefreshRounded from "@mui/icons-material/RefreshRounded";
import VisibilityOffRounded from "@mui/icons-material/VisibilityOffRounded";
import VisibilityRounded from "@mui/icons-material/VisibilityRounded";
import {
  Box,
  Button,
  ButtonGroup,
  FormControl,
  FormControlLabel,
  IconButton,
  MenuItem,
  Select,
  Switch,
  Tooltip,
  Typography,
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
import { GuardState } from "@/components/setting/mods/guard-state";
import { markProxyModeChanged } from "@/hooks/use-fallback-switch-notify";
import { resetConnectionTrafficSession } from "@/hooks/use-connection-data";
import { useClash } from "@/hooks/use-clash";
import { useLanEndpoints } from "@/hooks/use-lan-endpoints";
import { useServiceInstaller } from "@/hooks/use-service-installer";
import { useServiceReinstaller } from "@/hooks/use-service-reinstaller";
import { useServiceUninstaller } from "@/hooks/use-service-uninstaller";
import { useSystemState } from "@/hooks/use-system-state";
import { useUpdate } from "@/hooks/use-update";
import { useVerge } from "@/hooks/use-verge";
import { useVisibility } from "@/hooks/use-visibility";
import { useAppData } from "@/providers/app-data-context";
import {
  openSystemNetworkProxySettings,
  openWindowsFirewallAllowedAppsSettings,
  patchClashMode,
  patchRuntimeConfig,
} from "@/services/cmds";
import {
  getDelayCheckConcurrency,
  setDelayCheckConcurrency,
} from "@/services/delay";
import { showNotice } from "@/services/notice-service";
import {
  listAvailableRegionsFromProxyGroups,
  REGION_FLAG_LABELS,
} from "@/services/proxy-region-sort";
import { ConnectivityStatsDialog } from "@/components/proxy/connectivity-stats-dialog";
import { HideUnavailableNodesControl } from "@/components/proxy/hide-unavailable-nodes-control";
import { ProviderButton } from "@/components/proxy/provider-button";
import { ProviderButton as RuleProviderButton } from "@/components/rule/provider-button";
import { ProxyGroups } from "@/components/proxy/proxy-groups";
import { ProxyPageIpInfo } from "@/components/proxy/proxy-page-ip-info";
import { ProxySessionTraffic } from "@/components/proxy/proxy-session-traffic";
import { ProxySiteTestButtons } from "@/components/proxy/proxy-site-test-buttons";
import type { ProxySiteTestSelection } from "@/components/proxy/proxy-site-test-buttons";
import { ProxyToolsPopover } from "@/components/proxy/proxy-tools-popover";
import { useHideUnavailableNodes } from "@/components/proxy/use-hide-unavailable-nodes";
import { closeLanConnections } from "@/utils/close-connections";
import getSystem from "@/utils/get-system";

const MODES = ["rule", "global", "direct", "script", "offline"] as const;
type Mode = (typeof MODES)[number];
const MODE_BUTTONS = ["rule", "global", "direct", "offline"] as const satisfies readonly Mode[];
const MODE_SET = new Set<string>(MODES);
const isMode = (value: unknown): value is Mode =>
  typeof value === "string" && MODE_SET.has(value);

const DEFAULT_AUTO_REFRESH_INTERVAL_SECONDS = 5;

const DEFAULT_HEALTH_TIMEOUT_MS = 250;

/** 健康检测相关下拉预设（ms） */
const HEALTH_CHECK_PRESETS = [250, 300, 500, 1000, 3000, 5000] as const;

const STORAGE_KEY_UI_MODE = "proxies_ui_mode";

const IS_WINDOWS = getSystem() === "windows";

const ProxyPage = () => {
  const { t } = useTranslation();

  /** Fork-specific offline mode label. */
  const getModeLabel = (mode: Mode) =>
    mode === "offline" ? "Offline" : t(`proxies.page.modes.${mode}`);

  const location = useLocation();

  const { clashConfig, refreshClashConfig, refreshProxy, proxies: proxiesData } =
    useAppData();
  const { verge, patchVerge, mutateVerge } = useVerge();
  const { clash, mutateClash } = useClash();
  const {
    allowLan,
    preferredLanIpv4,
    lanListenPorts,
    handleRefreshLanPort,
  } = useLanEndpoints();
  const { isServiceOk, isTunModeAvailable, mutateSystemState } =
    useSystemState();
  const { installServiceAndRestartCore } = useServiceInstaller();
  const { reinstallServiceAndRestartCore } = useServiceReinstaller();
  const { uninstallServiceAndRestartCore } = useServiceUninstaller();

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
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [regionSelectOpen, setRegionSelectOpen] = useState(false);

  const availableRegions = useMemo(
    () => listAvailableRegionsFromProxyGroups(proxiesData?.groups ?? []),
    [proxiesData?.groups],
  );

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

  // 默认开启自动刷新，并固定 5 秒刷新一次（不再支持动态配置）
  useEffect(() => {
    if (!visible) {
      wasVisibleRef.current = false;
      return;
    }

    let inFlight = false;
    const runRefresh = () => {
      if (inFlight) return;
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
  }, [refreshProxy, visible]);

  const { enable_tun_mode, collapse_navbar: navCollapsed } = verge ?? {};
  const strictRoute = clash?.tun?.["strict-route"] ?? true;
  const proxyAdsBlockEnabled = clash?.["proxy-ads-block"] ?? true;

  const handleRefreshProxy = useLockFn(async () => {
    await refreshProxy();
  });

  // 每次切回/打开该页面时，立即刷新一次，避免进入界面未及时更新数据
  useEffect(() => {
    if (location.pathname !== "/proxies") return;
    void handleRefreshProxy();
  }, [location.pathname, handleRefreshProxy]);

  const handleFlushFakeIp = useLockFn(async () => {
    // flushFakeIp：整表清空 Fake-IP，并清 DNS 应答缓存；flushDNS：再清 DNS 并重置 DoH/DoT 连接
    await closeAllConnections();
    await flushFakeIp();
    await flushDNS();
    showNotice.success(t("proxies.page.tooltips.flushFakeIp"));
  });

  const { checkUpdate: triggerCheckUpdate } = useUpdate(false);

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
        throw new Error("The update check returned an invalid result");
      }
      showNotice.info("shared.feedback.notifications.updateAvailable", 2000);
      await info.downloadAndInstall();
    } catch (err) {
      showNotice.error(err);
    } finally {
      setCheckingUpdate(false);
    }
  });

  const handleTunToggle = useLockFn(async (value: boolean) => {
    if (!isTunModeAvailable) {
      showNotice.error(
        t("settings.sections.proxyControl.tooltips.tunUnavailable"),
      );
      return;
    }
    if (value) markProxyModeChanged();
    resetConnectionTrafficSession();
    mutateVerge({ ...verge, enable_tun_mode: value }, false);
    await patchVerge({ enable_tun_mode: value });
  });

  const onInstallService = useLockFn(async () => {
    try {
      await installServiceAndRestartCore();
      await mutateSystemState();
    } catch (err) {
      showNotice.error(err);
    }
  });

  const onReinstallService = useLockFn(async () => {
    try {
      await reinstallServiceAndRestartCore();
      await mutateSystemState();
    } catch (err) {
      showNotice.error(err);
    }
  });

  const onUninstallService = useLockFn(async () => {
    try {
      if (verge?.enable_tun_mode) {
        await handleTunToggle(false);
      }
      await uninstallServiceAndRestartCore();
      await mutateSystemState();
    } catch (err) {
      showNotice.error(err);
    }
  });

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
            {navCollapsed && (
              <FormControlLabel
                sx={{ mr: 0 }}
                control={
                  <GuardState
                    value={enable_tun_mode ?? false}
                    valueProps="checked"
                    onFormat={(_, v) => v}
                    onGuard={handleTunToggle}
                  >
                    <Switch size="small" disabled={!isTunModeAvailable} />
                  </GuardState>
                }
                label={
                  <Typography variant="body2" sx={{ whiteSpace: "nowrap" }}>
                    {t("settings.sections.system.toggles.tunMode")}
                    {!isTunModeAvailable && (
                      <>
                        {" "}
                        <Box
                          component="span"
                          sx={{ color: "error.main", fontSize: "inherit" }}
                        >
                          {t(
                            "settings.sections.proxyControl.fields.tunModeRequiresAdmin",
                          )}
                        </Box>
                      </>
                    )}
                  </Typography>
                }
              />
            )}
            <FormControlLabel
              sx={{ mr: 0 }}
              control={
                <GuardState
                  value={allowLan}
                  valueProps="checked"
                  onFormat={(_, v) => v}
                  onGuard={async (v) => {
                    const patchPayload: Partial<IConfigData> = { "allow-lan": v };
                    if (v && preferredLanIpv4) {
                      patchPayload["bind-address"] = preferredLanIpv4;
                    }
                    mutateClash(
                      (prev) =>
                        prev != null
                          ? {
                            ...prev,
                            "allow-lan": v,
                            ...(v && preferredLanIpv4
                              ? { "bind-address": preferredLanIpv4 }
                              : {}),
                          }
                          : prev,
                      false,
                    );
                    await patchRuntimeConfig(patchPayload);
                    if (!v) {
                      const closedCount = await closeLanConnections();
                      if (closedCount > 0) {
                        showNotice.success(`Closed ${closedCount} LAN connection(s)`);
                      }
                    }
                  }}
                >
                  <Switch size="small" />
                </GuardState>
              }
              label={
                <Typography variant="body2" sx={{ whiteSpace: "nowrap" }}>
                  {t("settings.sections.clash.form.fields.allowLan")}
                </Typography>
              }
            />
            <FormControlLabel
              sx={{ mr: 0 }}
              control={
                <GuardState
                  value={strictRoute}
                  valueProps="checked"
                  onFormat={(_, v) => v}
                  onGuard={async (v) => {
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
                  }}
                >
                  <Switch size="small" />
                </GuardState>
              }
              label={
                <Typography variant="body2" sx={{ whiteSpace: "nowrap" }}>
                  {t("settings.modals.tun.fields.strictRoute")}
                </Typography>
              }
            />
            <FormControlLabel
              sx={{ mr: 0 }}
              control={
                <GuardState
                  value={proxyAdsBlockEnabled}
                  valueProps="checked"
                  onFormat={(_, checked) => checked}
                  onChange={(checked) => {
                    mutateClash(
                      (prev) =>
                        prev != null
                          ? { ...prev, "proxy-ads-block": checked }
                          : prev,
                      false,
                    );
                  }}
                  onGuard={async (checked) => {
                    await patchRuntimeConfig({ "proxy-ads-block": checked });
                  }}
                >
                  <Switch size="small" />
                </GuardState>
              }
              label={
                <Typography variant="body2" sx={{ whiteSpace: "nowrap" }}>
                  {t("proxies.page.labels.blockAds")}
                </Typography>
              }
            />
            <HideUnavailableNodesControl
              checked={hideUnavailableNodes}
              onChange={setHideUnavailableNodes}
            />
            <ToolbarControlTooltip
              title="Filter nodes by country"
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
                    if (!value) return "Country";
                    const label = REGION_FLAG_LABELS[value];
                    return label ? `${value} ${label}` : value;
                  }}
                >
                  <MenuItem value="">
                    <em>All countries</em>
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
            <Tooltip title="Node connectivity statistics">
              <IconButton
                size="small"
                aria-label="Node connectivity statistics"
                onClick={() => {
                  setConnectivityStatsOpen(true);
                }}
              >
                <QueryStatsRounded fontSize="small" />
              </IconButton>
            </Tooltip>
            <Tooltip title="Refresh UI">
              <IconButton
                size="small"
                onClick={handleRefreshProxy}
                aria-label="Refresh UI"
              >
                <RefreshRounded fontSize="small" />
              </IconButton>
            </Tooltip>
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
            <RuleProviderButton />
            <ProviderButton />
            {navCollapsed && (
              <>
                <ProxySessionTraffic />
                <ProxyPageIpInfo
                  localIp={preferredLanIpv4}
                  allowLan={allowLan}
                  ports={lanListenPorts}
                  onRefreshPort={handleRefreshLanPort}
                />
              </>
            )}
            <ProxyToolsPopover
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
              isServiceOk={isServiceOk}
              onInstallService={() => void onInstallService()}
              onReinstallService={() => void onReinstallService()}
              onUninstallService={() => void onUninstallService()}
              onFlushFakeIp={() => void handleFlushFakeIp()}
              isWindows={IS_WINDOWS}
              onOpenFirewall={() => void openWindowsFirewallAllowedAppsSettings()}
              onOpenSystemProxy={() => void openSystemNetworkProxySettings()}
              checkingUpdate={checkingUpdate}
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
        hideUnavailableNodes={hideUnavailableNodes}
        showProxyDetail={showProxyDetail}
        onRegisterCheckAll={(runner) => {
          checkAllDelayRunnerRef.current = runner;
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
