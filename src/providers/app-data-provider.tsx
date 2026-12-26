import { listen } from "@tauri-apps/api/event";
import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import useSWR from "swr";
import {
  getBaseConfig,
  getRuleProviders,
  getRules,
} from "tauri-plugin-mihomo-api";

import { AutoDelayDetection } from "@/components/proxy/auto-delay-detection";
import {
  markManualDelayCheckStarted,
  markManualProxySelectionStarted,
} from "@/hooks/use-fallback-switch-notify";
import { useVerge } from "@/hooks/use-verge";
import { useVisibility } from "@/hooks/use-visibility";
import {
  calcuProxies,
  calcuProxyProviders,
  CONNECTIVITY_MERGE_STATUS_EVENT,
  getRunningMode,
  getSystemProxy,
  type ConnectivityMergeStatus,
} from "@/services/cmds";
import { SWR_DEFAULTS, SWR_MIHOMO } from "@/services/config";
import delayManager, {
  getGroupDelayTimeout,
  setDefaultHealthCheck,
  type DelayUpdate,
} from "@/services/delay";
import {
  beginDelayCheckManualOverrideTracking,
  hasDelayCheckManualOverride,
} from "@/services/delay-check-manual-override";
import {
  bindProfileUpdateLoadingCache,
  startProfileGlobalUpdate,
} from "@/services/profile-global-update";
import {
  buildConnectivityScoreContext,
  hydrateConnectivityStatsFromDisk,
} from "@/services/proxy-connectivity-stats";
import {
  applyLiveConnectivityOrderForGroups,
  applyStartupLiveConnectivityOrder,
  createDelayTestEarlyPicker,
  isAutoSelectGroupType,
  memberNamesFromGroupAll,
  orderedMemberNamesByConnectivity,
  stopDelayTestEarlyPickers,
  type DelayTestEarlyPicker,
} from "@/services/proxy-live-connectivity-order";
import { useLoadingCache, useSetLoadingCache } from "@/services/states";

import {
  AppProxyDataContext,
  AppStaticDataContext,
  type AppProxyDataContextType,
  type AppStaticDataContextType,
} from "./app-data-context";

// 全局数据提供者组件
export const AppDataProvider = ({
  children,
}: {
  children: React.ReactNode;
}) => {
  const { verge } = useVerge();
  const setLoadingCache = useSetLoadingCache();
  const loadingCache = useLoadingCache();
  const loadingCacheRef = useRef(loadingCache);
  loadingCacheRef.current = loadingCache;

  useEffect(() => {
    bindProfileUpdateLoadingCache({
      setLoadingCache,
      getLoadingCache: () => loadingCacheRef.current ?? {},
    });
  }, [setLoadingCache]);

  useEffect(() => {
    return startProfileGlobalUpdate();
  }, []);

  useEffect(() => {
    void hydrateConnectivityStatsFromDisk();
  }, []);

  useEffect(() => {
    setDefaultHealthCheck({
      timeout: verge?.health_check_timeout,
      selectedTimeout: verge?.health_check_selected_timeout,
    });
  }, [verge?.health_check_timeout, verge?.health_check_selected_timeout]);

  const { data: proxiesData, mutate: refreshProxy } = useSWR(
    "getProxies",
    calcuProxies,
    SWR_MIHOMO,
  );
  const proxiesDataRef = useRef(proxiesData);
  proxiesDataRef.current = proxiesData;

  /** 用于按出站解析 test-url（对齐原生），与 UI 列表父组无关 */
  useEffect(() => {
    delayManager.syncProxyTopo(
      proxiesData?.records,
      proxiesData?.groups as IProxyGroupItem[] | undefined,
    );
  }, [proxiesData?.records, proxiesData?.groups]);

  const { data: clashConfig, mutate: refreshClashConfig } = useSWR(
    "getClashConfig",
    getBaseConfig,
    SWR_MIHOMO,
  );

  const { data: proxyProviders, mutate: refreshProxyProviders } = useSWR(
    "getProxyProviders",
    calcuProxyProviders,
    SWR_MIHOMO,
  );

  const [rulesEnabled, setRulesEnabled] = useState(false);
  const [ruleProvidersEnabled, setRuleProvidersEnabled] = useState(false);
  const rulesEnabledRef = useRef(false);
  const ruleProvidersEnabledRef = useRef(false);
  rulesEnabledRef.current = rulesEnabled;
  ruleProvidersEnabledRef.current = ruleProvidersEnabled;

  const enableRulesFetch = useCallback(() => {
    setRulesEnabled(true);
  }, []);
  const enableRuleProvidersFetch = useCallback(() => {
    setRuleProvidersEnabled(true);
  }, []);

  const { data: ruleProviders, mutate: mutateRuleProviders } = useSWR(
    ruleProvidersEnabled ? "getRuleProviders" : null,
    getRuleProviders,
    SWR_MIHOMO,
  );

  const { data: rulesData, mutate: mutateRules } = useSWR(
    rulesEnabled ? "getRules" : null,
    getRules,
    SWR_MIHOMO,
  );

  const refreshRuleProviders = useCallback(async () => {
    if (!ruleProvidersEnabledRef.current) {
      setRuleProvidersEnabled(true);
      return getRuleProviders();
    }
    return mutateRuleProviders();
  }, [mutateRuleProviders]);

  const refreshRules = useCallback(async () => {
    if (!rulesEnabledRef.current) {
      setRulesEnabled(true);
      return getRules();
    }
    return mutateRules();
  }, [mutateRules]);

  const hasTriggeredStartupFallbackRef = useRef(false);
  /** 首次加载后轮询时记录的「所有组」初始 now，用于判断核心是否已应用 profile selected 等 */
  const initialNowAllGroupsRef = useRef<Map<string, string> | null>(null);
  const initialPollingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );
  const initialPollingCountRef = useRef(0);
  /** 启动轮询时记录的 url-test/fallback 各组初始 now，用于判断核心是否已更新 */
  const initialNowByGroupRef = useRef<Map<string, string> | null>(null);
  const pollingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pollingCountRef = useRef(0);
  const visible = useVisibility();
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const lastLiveOrderSyncAtRef = useRef(0);
  const syncLiveOrderFnRef = useRef<((force?: boolean) => void) | null>(null);

  // 任意节点延迟更新时触发一次刷新，使 UI 自动显示最新延迟（测速/健康检测完成后）
  useEffect(() => {
    const handler = () => {
      void hydrateConnectivityStatsFromDisk().finally(() => {
        refreshProxy().catch(() => {});
      });
    };
    delayManager.setGlobalListener(handler);
    return () => delayManager.removeGlobalListener();
  }, [refreshProxy]);

  // Automatic merge emits history on its own. Node order and effective delay
  // stay stale until the in-memory scores are reloaded and the proxy list
  // is rebuilt, which the merge button does by calling refreshProxy.
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    const lastAppliedSignatures = new Map<string, string>();
    const syncLiveOrderFromDisk = (force = false) => {
      lastLiveOrderSyncAtRef.current = Date.now();
      void hydrateConnectivityStatsFromDisk().finally(() => {
        if (disposed) return;
        const groups = (proxiesDataRef.current?.groups ??
          []) as IProxyGroupItem[];
        const scoreContext = buildConnectivityScoreContext();
        const targets = groups
          .filter(
            (g) =>
              isAutoSelectGroupType(g.type) &&
              g.name !== "Direct" &&
              g.name !== "Final" &&
              !hasDelayCheckManualOverride(g.name),
          )
          .map((g) => {
            const members = memberNamesFromGroupAll(g.all);
            const sorted = orderedMemberNamesByConnectivity(
              members,
              scoreContext,
              g.name,
            );
            const sig = sorted.join("\n");
            return { name: g.name, type: g.type, members, sig };
          })
          .filter((t) => {
            if (!force && lastAppliedSignatures.get(t.name) === t.sig) {
              return false;
            }
            lastAppliedSignatures.set(t.name, t.sig);
            return t.members.length > 1;
          });
        if (targets.length === 0) return;
        void applyLiveConnectivityOrderForGroups(targets, scoreContext, {
          has: hasDelayCheckManualOverride,
        })
          .catch(() => {})
          .finally(() => {
            if (!disposed) {
              refreshProxy().catch(() => {});
            }
          });
      });
    };

    void listen<ConnectivityMergeStatus>(
      CONNECTIVITY_MERGE_STATUS_EVENT,
      ({ payload }) => {
        if (payload.phase !== "success" && payload.phase !== "partial") return;
        syncLiveOrderFromDisk(true);
      },
    ).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });

    syncLiveOrderFnRef.current = syncLiveOrderFromDisk;
    const LIVE_ORDER_SYNC_INTERVAL_MS = 120_000;
    const intervalId = setInterval(() => {
      if (!visibleRef.current) return;
      syncLiveOrderFromDisk(false);
    }, LIVE_ORDER_SYNC_INTERVAL_MS);

    return () => {
      disposed = true;
      if (syncLiveOrderFnRef.current === syncLiveOrderFromDisk) {
        syncLiveOrderFnRef.current = null;
      }
      clearInterval(intervalId);
      unlisten?.();
    };
  }, [refreshProxy]);

  useEffect(() => {
    if (!visible) return;
    if (
      lastLiveOrderSyncAtRef.current > 0 &&
      Date.now() - lastLiveOrderSyncAtRef.current >= 120_000
    ) {
      syncLiveOrderFnRef.current?.(false);
    }
  }, [visible]);

  const POLL_INTERVAL_MS = 1500;
  const POLL_MAX_COUNT = 16;
  const INITIAL_POLL_INTERVAL_MS = 1000;
  const INITIAL_POLL_MAX_COUNT = 12;

  // 首次加载代理数据后轮询刷新，直到至少有一个组的 now 变化或达到最大次数，使 Selector 等组的 now 与核心一致
  useEffect(() => {
    if (
      !proxiesData?.groups?.length ||
      initialNowAllGroupsRef.current != null
    ) {
      return;
    }
    const groups = proxiesData.groups as IProxyGroupItem[];
    initialNowAllGroupsRef.current = new Map(
      groups.map((g) => [g.name, g.now ?? ""]),
    );
    initialPollingCountRef.current = 0;

    const scheduleNext = () => {
      initialPollingTimerRef.current = setTimeout(() => {
        initialPollingTimerRef.current = null;
        initialPollingCountRef.current += 1;
        refreshProxy().catch(() => {});
        if (initialPollingCountRef.current < INITIAL_POLL_MAX_COUNT) {
          scheduleNext();
        }
      }, INITIAL_POLL_INTERVAL_MS);
    };
    scheduleNext();

    return () => {
      if (initialPollingTimerRef.current != null) {
        clearTimeout(initialPollingTimerRef.current);
        initialPollingTimerRef.current = null;
      }
    };
  }, [proxiesData?.groups, refreshProxy]);

  // 启动时触发 url-test/fallback 组的测速，然后轮询代理数据直到各组的 now 已更新或达到最大次数
  useEffect(() => {
    if (
      !proxiesData?.groups?.length ||
      hasTriggeredStartupFallbackRef.current
    ) {
      return;
    }
    const groups = proxiesData.groups as IProxyGroupItem[];
    const urlTestOrFallback = groups.filter(
      (g) =>
        isAutoSelectGroupType(g.type) &&
        g.name !== "Direct" &&
        g.name !== "Final",
    );
    hasTriggeredStartupFallbackRef.current = true;
    if (urlTestOrFallback.length === 0) return;
    initialNowByGroupRef.current = new Map(
      urlTestOrFallback.map((g) => [g.name, g.now ?? ""]),
    );
    pollingCountRef.current = 0;

    // 标记测速，在此后 10 秒内不发送 fallback 切换通知
    markManualDelayCheckStarted();

    const scheduleNextPoll = () => {
      pollingTimerRef.current = setTimeout(() => {
        pollingTimerRef.current = null;
        pollingCountRef.current += 1;
        refreshProxy().catch(() => {});
        if (pollingCountRef.current < POLL_MAX_COUNT) {
          scheduleNextPoll();
        }
      }, POLL_INTERVAL_MS);
    };

    const run = async () => {
      const endManualOverrideTracking = beginDelayCheckManualOverrideTracking();
      const manualOverrides = { has: hasDelayCheckManualOverride };
      const allGroupNameSet = new Set(
        (
          (typeof proxiesData !== "undefined"
            ? (proxiesData?.groups as IProxyGroupItem[] | undefined)
            : undefined) ?? urlTestOrFallback
        )
          .map((g) => g.name)
          .filter(Boolean),
      );
      try {
        const orderTargets = urlTestOrFallback.map((g) => ({
          name: g.name,
          type: g.type,
          members: memberNamesFromGroupAll(g.all),
          timeout: getGroupDelayTimeout(g, false),
        }));
        await applyStartupLiveConnectivityOrder(
          orderTargets,
          manualOverrides,
          allGroupNameSet,
        );
        await refreshProxy().catch(() => {});

        delayManager.beginBulkDelaySession();
        const pickers: DelayTestEarlyPicker[] = [];
        const bulkReuseMap = new Map<string, DelayUpdate>();
        try {
          // Share one worker budget across groups, as in manual Test All.
          // Parallel groups multiply IPC requests and overwrite shared nodes with
          // queue timeouts even when their network probes would succeed.
          for (const g of urlTestOrFallback) {
            try {
              const timeout = getGroupDelayTimeout(g, false);
              const allMembers = memberNamesFromGroupAll(g.all);
              const testableNames = memberNamesFromGroupAll(g.all, {
                excludeGroups: true,
                extraGroupNames: allGroupNameSet,
              });
              if (testableNames.length === 0) continue;
              const scoreContext = buildConnectivityScoreContext();
              const orderedAllMembers = orderedMemberNamesByConnectivity(
                allMembers,
                scoreContext,
                g.name,
                allGroupNameSet,
              );
              const orderedTestableNames = orderedMemberNamesByConnectivity(
                testableNames,
                scoreContext,
                g.name,
                allGroupNameSet,
              );
              const picker = createDelayTestEarlyPicker({
                groupName: g.name,
                orderedNames: orderedAllMembers,
                timeoutMs: timeout,
                isCancelled: () => hasDelayCheckManualOverride(g.name),
                extraGroupNames: allGroupNameSet,
              });
              pickers.push(picker);
              delayManager.markGroupDelayTesting(g.name, orderedTestableNames);
              await delayManager.checkListDelay(
                orderedTestableNames,
                g.name,
                timeout,
                {
                  bulkReuseMap,
                  onNodeSettled: (proxyName, delay) =>
                    picker.onResult(proxyName, delay),
                },
              );
              await picker.flush();
            } catch (error) {
              console.error(
                "Startup delay check failed for group:",
                g.name,
                error,
              );
            }
          }
        } finally {
          delayManager.endBulkDelaySession();
          await stopDelayTestEarlyPickers(pickers);
        }
        await applyStartupLiveConnectivityOrder(
          orderTargets,
          manualOverrides,
          allGroupNameSet,
        );
        await refreshProxy();
        pollingCountRef.current += 1;
        scheduleNextPoll();
      } finally {
        endManualOverrideTracking();
      }
    };
    void run();
  }, [proxiesData, refreshProxy]);

  useEffect(() => {
    return () => {
      if (pollingTimerRef.current != null) {
        clearTimeout(pollingTimerRef.current);
        pollingTimerRef.current = null;
      }
    };
  }, []);

  // 每次代理数据更新后检查：若至少有一个组的 now 相对「首次加载」初始值变化，或已达最大轮询次数，则停止首次轮询
  useEffect(() => {
    const initialAll = initialNowAllGroupsRef.current;
    if (initialAll == null || !proxiesData?.groups?.length) return;

    const groups = proxiesData.groups as IProxyGroupItem[];
    const anyChanged = groups.some(
      (g) => (g.now ?? "") !== initialAll.get(g.name),
    );
    const overLimit = initialPollingCountRef.current >= INITIAL_POLL_MAX_COUNT;

    if (anyChanged || overLimit) {
      initialNowAllGroupsRef.current = null;
      if (initialPollingTimerRef.current != null) {
        clearTimeout(initialPollingTimerRef.current);
        initialPollingTimerRef.current = null;
      }
    }
  }, [proxiesData]);

  // 每次代理数据更新后检查：若所有 url-test/fallback 的 now 已相对初始值变化，或已达最大轮询次数，则停止轮询
  useEffect(() => {
    const initial = initialNowByGroupRef.current;
    if (initial == null || !proxiesData?.groups?.length) return;

    const groups = proxiesData.groups as IProxyGroupItem[];
    const urlTestOrFallback = groups.filter((g) =>
      isAutoSelectGroupType(g.type),
    );
    const allUpdated = urlTestOrFallback.every(
      (g) => (g.now ?? "") !== initial.get(g.name),
    );
    const overLimit = pollingCountRef.current >= POLL_MAX_COUNT;

    if (allUpdated || overLimit) {
      initialNowByGroupRef.current = null;
      if (pollingTimerRef.current != null) {
        clearTimeout(pollingTimerRef.current);
        pollingTimerRef.current = null;
      }
    }
  }, [proxiesData]);

  useEffect(() => {
    let lastProfileId: string | null = null;
    let lastProfileUpdateTime = 0;
    let lastClashRefreshTime = 0;
    let lastProxyRefreshTime = 0;
    const refreshThrottle = 800;

    let isUnmounted = false;
    const scheduledTimeouts = new Set<number>();
    const cleanupFns: Array<() => void> = [];

    const registerCleanup = (fn: () => void) => {
      if (isUnmounted) {
        try {
          fn();
        } catch (error) {
          console.error("[DataProvider] Immediate cleanup failed:", error);
        }
      } else {
        cleanupFns.push(fn);
      }
    };

    const addWindowListener = (eventName: string, handler: EventListener) => {
      // eslint-disable-next-line @eslint-react/web-api/no-leaked-event-listener
      window.addEventListener(eventName, handler);
      return () => window.removeEventListener(eventName, handler);
    };

    const scheduleTimeout = (
      callback: () => void | Promise<void>,
      delay: number,
    ) => {
      if (isUnmounted) return -1;

      const timeoutId = window.setTimeout(() => {
        scheduledTimeouts.delete(timeoutId);
        if (!isUnmounted) {
          void callback();
        }
      }, delay);

      scheduledTimeouts.add(timeoutId);
      return timeoutId;
    };

    const clearAllTimeouts = () => {
      scheduledTimeouts.forEach((timeoutId) => clearTimeout(timeoutId));
      scheduledTimeouts.clear();
    };

    const handleProfileChanged = (event: { payload: string }) => {
      const newProfileId = event.payload;
      const now = Date.now();

      if (
        lastProfileId === newProfileId &&
        now - lastProfileUpdateTime < refreshThrottle
      ) {
        return;
      }

      lastProfileId = newProfileId;
      lastProfileUpdateTime = now;
      hasTriggeredStartupFallbackRef.current = false;

      scheduleTimeout(() => {
        refreshProxy().catch((error) =>
          console.warn("[DataProvider] Proxy refresh failed:", error),
        );
        refreshProxyProviders().catch((error) =>
          console.warn("[DataProvider] Proxy providers refresh failed:", error),
        );
        if (rulesEnabledRef.current) {
          refreshRules().catch((error) =>
            console.warn("[DataProvider] Rules refresh failed:", error),
          );
        }
        if (ruleProvidersEnabledRef.current) {
          refreshRuleProviders().catch((error) =>
            console.warn(
              "[DataProvider] Rule providers refresh failed:",
              error,
            ),
          );
        }
      }, 200);
    };

    const handleRefreshClash = () => {
      const now = Date.now();
      if (now - lastClashRefreshTime <= refreshThrottle) return;

      lastClashRefreshTime = now;
      // 背景/白名单配置重载不重置 hasTriggeredStartupFallbackRef，避免反复触发全组启动测速
      scheduleTimeout(async () => {
        await Promise.all([
          refreshProxy().catch((error) =>
            console.error("[DataProvider] Proxy refresh failed:", error),
          ),
          refreshClashConfig().catch((error) =>
            console.error("[DataProvider] Clash config refresh failed:", error),
          ),
        ]);
      }, 200);
    };

    const handleRefreshProxy = () => {
      const now = Date.now();
      if (now - lastProxyRefreshTime <= refreshThrottle) return;

      lastProxyRefreshTime = now;
      // 该事件由托盘切换节点成功时发出，标记为手动选择以抑制 fallback 切换通知
      markManualProxySelectionStarted();
      scheduleTimeout(() => {
        refreshProxy().catch((error) =>
          console.warn("[DataProvider] Proxy refresh failed:", error),
        );
      }, 200);
    };

    // Refresh clash config and the live rule list (mode switch hot-swaps
    // rules). Do not refresh proxies or reset fallback health checks.
    const handleRefreshClashConfigOnly = () => {
      scheduleTimeout(() => {
        refreshClashConfig().catch((error) =>
          console.warn("[DataProvider] Clash config refresh failed:", error),
        );
        if (rulesEnabledRef.current) {
          refreshRules().catch((error) =>
            console.warn("[DataProvider] Rules refresh failed:", error),
          );
        }
      }, 200);
    };

    const initializeListeners = async () => {
      try {
        const unlistenProfile = await listen<string>(
          "profile-changed",
          handleProfileChanged,
        );
        registerCleanup(unlistenProfile);
      } catch (error) {
        console.error(
          "[AppDataProvider] Failed to listen for profile events:",
          error,
        );
      }

      try {
        const unlistenClash = await listen(
          "verge://refresh-clash-config",
          handleRefreshClash,
        );
        const unlistenClashConfigOnly = await listen(
          "verge://refresh-clash-config-only",
          handleRefreshClashConfigOnly,
        );
        const unlistenProxy = await listen(
          "verge://refresh-proxy-config",
          handleRefreshProxy,
        );

        registerCleanup(() => {
          unlistenClash();
          unlistenClashConfigOnly();
          unlistenProxy();
        });
      } catch (error) {
        console.warn(
          "[AppDataProvider] Failed to set up Tauri event listener:",
          error,
        );

        const fallbackHandlers: Array<[string, EventListener]> = [
          ["verge://refresh-clash-config", handleRefreshClash],
          ["verge://refresh-clash-config-only", handleRefreshClashConfigOnly],
          ["verge://refresh-proxy-config", handleRefreshProxy],
        ];

        fallbackHandlers.forEach(([eventName, handler]) => {
          registerCleanup(addWindowListener(eventName, handler));
        });
      }
    };

    void initializeListeners();

    return () => {
      isUnmounted = true;
      clearAllTimeouts();

      const errors: Error[] = [];
      cleanupFns.splice(0).forEach((fn) => {
        try {
          fn();
        } catch (error) {
          errors.push(
            error instanceof Error ? error : new Error(String(error)),
          );
        }
      });

      if (errors.length > 0) {
        console.error(
          `[DataProvider] ${errors.length} errors during cleanup:`,
          errors,
        );
      }
    };
  }, [
    refreshProxy,
    refreshClashConfig,
    refreshRules,
    refreshProxyProviders,
    refreshRuleProviders,
  ]);

  const { data: sysproxy, mutate: refreshSysproxy } = useSWR(
    "getSystemProxy",
    getSystemProxy,
    SWR_DEFAULTS,
  );

  const { data: runningMode } = useSWR(
    "getRunningMode",
    getRunningMode,
    SWR_DEFAULTS,
  );

  // 提供统一的刷新方法（rules / ruleProviders 仅在已按需启用后随 refreshAll 刷新）
  const refreshAll = useCallback(async () => {
    const tasks: Promise<unknown>[] = [
      refreshProxy(),
      refreshClashConfig(),
      refreshSysproxy(),
      refreshProxyProviders(),
    ];
    if (rulesEnabledRef.current) tasks.push(refreshRules());
    if (ruleProvidersEnabledRef.current) tasks.push(refreshRuleProviders());
    await Promise.all(tasks);
  }, [
    refreshProxy,
    refreshClashConfig,
    refreshRules,
    refreshSysproxy,
    refreshProxyProviders,
    refreshRuleProviders,
  ]);

  const proxyValue = useMemo<AppProxyDataContextType>(
    () => ({
      proxies: proxiesData,
      refreshProxy,
    }),
    [proxiesData, refreshProxy],
  );

  // 低频静态/配置上下文：与高频 proxiesData 解耦，避免代理更新触发跨页面重渲染
  const staticValue = useMemo<AppStaticDataContextType>(() => {
    // 计算系统代理地址
    const calculateSystemProxyAddress = () => {
      if (!verge || !clashConfig) return "-";

      const isPacMode = verge.proxy_auto_config ?? false;

      if (isPacMode) {
        // PAC模式：显示我们期望设置的代理地址
        const proxyHost = verge.proxy_host || "127.0.0.1";
        const proxyPort =
          verge.verge_mixed_port || clashConfig.mixedPort || 7897;
        return `${proxyHost}:${proxyPort}`;
      } else {
        // HTTP代理模式：优先使用系统地址，但如果格式不正确则使用期望地址
        const systemServer = sysproxy?.server;
        if (
          systemServer &&
          systemServer !== "-" &&
          !systemServer.startsWith(":")
        ) {
          return systemServer;
        } else {
          // 系统地址无效，返回期望的代理地址
          const proxyHost = verge.proxy_host || "127.0.0.1";
          const proxyPort =
            verge.verge_mixed_port || clashConfig.mixedPort || 7897;
          return `${proxyHost}:${proxyPort}`;
        }
      }
    };

    return {
      // 数据
      clashConfig: clashConfig as AppStaticDataContextType["clashConfig"],
      rules: rulesData?.rules || [],
      sysproxy,
      runningMode,
      uptime: 0,

      // 提供者数据
      proxyProviders: (proxyProviders ||
        {}) as AppStaticDataContextType["proxyProviders"],
      ruleProviders: (ruleProviders?.providers ||
        {}) as AppStaticDataContextType["ruleProviders"],

      systemProxyAddress: calculateSystemProxyAddress(),

      // 刷新方法
      refreshProxy,
      refreshClashConfig,
      refreshRules,
      refreshSysproxy,
      refreshProxyProviders,
      refreshRuleProviders,
      refreshAll,
      enableRulesFetch,
      enableRuleProvidersFetch,
    };
  }, [
    clashConfig,
    rulesData,
    sysproxy,
    runningMode,
    proxyProviders,
    ruleProviders,
    verge,
    refreshProxy,
    refreshClashConfig,
    refreshRules,
    refreshSysproxy,
    refreshProxyProviders,
    refreshRuleProviders,
    refreshAll,
    enableRulesFetch,
    enableRuleProvidersFetch,
  ]);

  return (
    <AppStaticDataContext value={staticValue}>
      <AppProxyDataContext value={proxyValue}>
        <AutoDelayDetection />
        {children}
      </AppProxyDataContext>
    </AppStaticDataContext>
  );
};
