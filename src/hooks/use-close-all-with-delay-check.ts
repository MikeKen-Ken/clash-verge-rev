import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useCallback, useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { healthcheckProxyProvider } from "tauri-plugin-mihomo-api";

import { markCloseConnectionsStarted } from "@/hooks/use-fallback-switch-notify";
import { useAppData } from "@/providers/app-data-context";
import delayManager, {
  getGroupDelayTimeout,
  type DelayUpdate,
} from "@/services/delay";
import {
  beginDelayCheckManualOverrideTracking,
  hasDelayCheckManualOverride,
} from "@/services/delay-check-manual-override";
import {
  hideNotice,
  showNotice,
  updateNotice,
} from "@/services/notice-service";
import {
  buildConnectivityScoreContext,
  hydrateConnectivityStatsFromDisk,
} from "@/services/proxy-connectivity-stats";
import {
  applyStartupLiveConnectivityOrder,
  createDelayTestEarlyPicker,
  isAutoSelectGroupType,
  memberNamesFromGroupAll,
  orderedMemberNamesByConnectivity,
  reorderGroupsAfterDelayTest,
  stopDelayTestEarlyPickers,
  type DelayTestEarlyPicker,
} from "@/services/proxy-live-connectivity-order";
import { closeConnectionsExcludingDirect } from "@/utils/close-connections";
import { debugLog } from "@/utils/debug";

const SKIP_DELAY_CHECK_GROUPS = new Set(["Direct", "Final"]);

/**
 * Hook to handle close all connections with delay checks
 * Listens to the hotkey event and triggers delay checks for all groups before closing connections
 */
export const useCloseAllWithDelayCheck = () => {
  const { proxies: proxiesData } = useAppData();
  const proxiesDataRef = useRef(proxiesData);
  proxiesDataRef.current = proxiesData;
  const { t } = useTranslation();
  const delayCheckingNoticeIdRef = useRef<number | null>(null);
  const inFlightRef = useRef(false);

  const handleCloseAllWithDelayCheck = useCallback(async () => {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    // 标记关闭连接开始，在此后 10 秒内禁用 fallback 切换通知
    markCloseConnectionsStarted();
    const endManualOverrideTracking = beginDelayCheckManualOverrideTracking();

    delayCheckingNoticeIdRef.current = showNotice.info(
      `${t("proxies.page.tooltips.delayCheck")}进行中...`,
      0,
    );
    const pingDelayCheckNotice = (detail: string) => {
      const nid = delayCheckingNoticeIdRef.current;
      if (nid == null) return;
      updateNotice(
        nid,
        `${t("proxies.page.tooltips.delayCheck")}进行中\n${detail}`,
        0,
      );
    };

    try {
      const currentProxiesData = proxiesDataRef.current;
      if (!currentProxiesData?.groups) {
        pingDelayCheckNotice(
          "无代理组数据，直接关闭非 DIRECT 连接…",
        );
        debugLog(
          "[CloseAll] No proxy groups available, closing connections directly (excluding DIRECT)",
        );
        await closeConnectionsExcludingDirect();
        showNotice.success(
          `${t("proxies.page.tooltips.delayCheck")} ${t("tests.statuses.test.completed")}，连接清理将在后台继续`,
        );
        return;
      }

      debugLog(
        `[CloseAll] Starting delay checks for ${currentProxiesData.groups.length} groups`,
      );

      const groups = currentProxiesData.groups;
      const bulkReuseMap = new Map<string, DelayUpdate>();

      // 收集所有 provider
      const allProviders = new Set<string>();
      groups.forEach((group: IProxyGroupItem) => {
        if (SKIP_DELAY_CHECK_GROUPS.has(group.name)) return;
        if (group.all) {
          group.all.forEach((proxy: IProxyItem | string) => {
            const proxyName = typeof proxy === "string" ? proxy : proxy.name;
            if (!proxyName) return;
            const proxyRecord = currentProxiesData.records?.[proxyName];
            if (proxyRecord?.provider) allProviders.add(proxyRecord.provider);
          });
        }
      });

      // Check provider delays
      if (allProviders.size > 0) {
        debugLog(
          `[CloseAll] Checking delays for ${allProviders.size} providers`,
        );
        pingDelayCheckNotice(
          `正在对 ${allProviders.size} 个订阅提供者执行健康检查（与组内叶子测速并行准备）…`,
        );
        await Promise.allSettled(
          [...allProviders].map((provider) =>
            healthcheckProxyProvider(provider),
          ),
        );
        pingDelayCheckNotice(
          "订阅提供者健康检查已完成，开始按组测速…",
        );
      }

      let plannedGroupCount = 0;
      for (const g of groups as IProxyGroupItem[]) {
        if (SKIP_DELAY_CHECK_GROUPS.has(g.name)) continue;
        if (!g.all || g.all.length === 0) continue;
        const groupProxyNames = g.all
          .map((proxy: IProxyItem | string) =>
            typeof proxy === "string" ? proxy : proxy.name,
          )
          .filter((proxyName: string | undefined): proxyName is string => {
            if (!proxyName) return false;
            const proxy = currentProxiesData.records?.[proxyName];
            return (
              !proxy?.provider &&
              proxyName !== "DIRECT" &&
              proxyName !== "REJECT"
            );
          });
        if (groupProxyNames.length > 0) plannedGroupCount += 1;
      }
      pingDelayCheckNotice(
        plannedGroupCount > 0
          ? `准备：共 ${plannedGroupCount} 个代理组将顺序测速`
          : "当前无可测速的叶子节点分组",
      );

      await hydrateConnectivityStatsFromDisk();
      const scoreContext = buildConnectivityScoreContext();
      const liveOrderGroups = (groups as IProxyGroupItem[])
        .filter(
          (g) =>
            !SKIP_DELAY_CHECK_GROUPS.has(g.name) &&
            isAutoSelectGroupType(g.type),
        )
        .map((g) => ({
          name: g.name,
          type: g.type,
          members: memberNamesFromGroupAll(g.all),
        }));
      await applyStartupLiveConnectivityOrder(liveOrderGroups, {
        has: hasDelayCheckManualOverride,
      });

      let groupPhase = 0;
      delayManager.beginBulkDelaySession();
      const earlyPickers: DelayTestEarlyPicker[] = [];
      try {
        const allGroupNameSet = new Set(
          (groups as IProxyGroupItem[]).map((g) => g.name).filter(Boolean),
        );
        // 顺序测速；同一会话内同一出站名复用首轮结果（含嵌套组被多个父 selector 引用）
        for (const group of groups as IProxyGroupItem[]) {
          if (SKIP_DELAY_CHECK_GROUPS.has(group.name)) {
            debugLog(`[CloseAll] Skip delay check group: ${group.name}`);
            continue;
          }
          if (!group.all || group.all.length === 0) continue;

          const allOrderableNames = memberNamesFromGroupAll(group.all);
          const groupProxyNames = memberNamesFromGroupAll(group.all, {
            excludeGroups: true,
            extraGroupNames: allGroupNameSet,
          }).filter((proxyName) => {
            const proxy = currentProxiesData.records?.[proxyName];
            return !proxy?.provider;
          });

          if (groupProxyNames.length === 0) continue;

          groupPhase += 1;
          const phaseLabel =
            plannedGroupCount > 0
              ? `第 ${groupPhase}/${plannedGroupCount} 组`
              : `组「${group.name}」`;

          const timeout = getGroupDelayTimeout(group, false);
          const testableProxyNames = groupProxyNames;
          const missingBulkReuse = delayManager.listNamesMissingBulkReuse(
            testableProxyNames,
            bulkReuseMap,
            timeout,
          );
          debugLog(
            `[CloseAll] Checking delays for group ${group.name}, ${groupProxyNames.length} proxies, 未命中同会话缓存: ${missingBulkReuse.length}/${testableProxyNames.length}`,
          );

          pingDelayCheckNotice(
            `${phaseLabel}：正在测速「${group.name}」（节点级，${groupProxyNames.length} 个叶子，超时 ${timeout}ms）`,
          );

          const orderedNames = orderedMemberNamesByConnectivity(
            testableProxyNames,
            scoreContext,
            group.name,
            allGroupNameSet,
          );
          const orderedAllMembers = orderedMemberNamesByConnectivity(
            allOrderableNames,
            scoreContext,
            group.name,
            allGroupNameSet,
          );
          const earlyPicker =
            isAutoSelectGroupType(group.type) &&
            !hasDelayCheckManualOverride(group.name)
              ? createDelayTestEarlyPicker({
                  groupName: group.name,
                  orderedNames: orderedAllMembers,
                  timeoutMs: timeout,
                  isCancelled: () => hasDelayCheckManualOverride(group.name),
                  extraGroupNames: allGroupNameSet,
                })
              : null;
          if (earlyPicker) earlyPickers.push(earlyPicker);
          const feedEarlyPick = (proxyName: string) => {
            const delay = delayManager.getDelayUpdate(
              proxyName,
              group.name,
            )?.delay;
            if (typeof delay === "number") {
              earlyPicker?.onResult(proxyName, delay);
            }
          };

          try {
            if (
              testableProxyNames.length > 0 &&
              missingBulkReuse.length === 0
            ) {
              delayManager.applyBulkReuseHitsForGroup(
                group.name,
                testableProxyNames,
                bulkReuseMap,
                timeout,
              );
              orderedNames.forEach(feedEarlyPick);
              debugLog(
                `[CloseAll] 分组 ${group.name} 可测叶子全部命中同会话缓存，跳过节点级测速`,
              );
            } else if (testableProxyNames.length > 0) {
              if (missingBulkReuse.length < testableProxyNames.length) {
                pingDelayCheckNotice(
                  `${phaseLabel}：部分叶子复用他组同会话结果，对其余节点测速（${missingBulkReuse.length}/${testableProxyNames.length}）…`,
                );
                delayManager.applyBulkReuseHitsForGroup(
                  group.name,
                  testableProxyNames,
                  bulkReuseMap,
                  timeout,
                );
                orderedNames.forEach(feedEarlyPick);
              }
              delayManager.markGroupDelayTesting(group.name, groupProxyNames);
              await delayManager.checkListDelay(
                orderedNames,
                group.name,
                timeout,
                {
                  bulkReuseMap,
                  onNodeSettled: (proxyName, delay) =>
                    earlyPicker?.onResult(proxyName, delay),
                },
              );
              debugLog(
                `[CloseAll] 节点级测速完成 ${group.name}，共 ${groupProxyNames.length} 个叶子`,
              );
            }
            await earlyPicker?.flush();
            debugLog(
              `[CloseAll] Completed delay check for group ${group.name}`,
            );
          } catch (error) {
            console.error(
              `[CloseAll] Delay check error for group ${group.name}:`,
              error,
            );
          }
        }
      } finally {
        delayManager.endBulkDelaySession();
        await stopDelayTestEarlyPickers(earlyPickers);
      }
      debugLog(
        "[CloseAll] All delay checks completed, closing connections (excluding DIRECT)",
      );

      const switchable = groups.filter(
        (g: IProxyGroupItem) =>
          !SKIP_DELAY_CHECK_GROUPS.has(g.name) &&
          g.all &&
          g.all.length > 0 &&
          isAutoSelectGroupType(g.type),
      );
      if (switchable.length > 0) {
        pingDelayCheckNotice(
          `组内测速已完成，正在对 ${switchable.length} 个 url-test/fallback 组应用连通性排序…`,
        );
      }

      const orderTargets = switchable.map((group: IProxyGroupItem) => ({
        name: group.name,
        type: group.type,
        members: memberNamesFromGroupAll(group.all),
      }));

      // Reordering never releases a pin; only the user's explicit unpin does.
      await reorderGroupsAfterDelayTest({
        groups: orderTargets,
        manualOverrides: { has: hasDelayCheckManualOverride },
      });

      pingDelayCheckNotice("正在关闭非 DIRECT 的活跃连接…");
      // Close all connections except those using DIRECT
      await closeConnectionsExcludingDirect();

      pingDelayCheckNotice(
        "连接清理完成，正在发送完成事件…",
      );
      // 发送完成通知
      try {
        await invoke("notify_close_all_completed");
        debugLog("[CloseAll] Notification sent successfully");
      } catch (error) {
        console.error("[CloseAll] Failed to send notification:", error);
      }
      showNotice.success(
        `${t("proxies.page.tooltips.delayCheck")} ${t("tests.statuses.test.completed")}，连接清理将在后台继续`,
      );
    } catch (error) {
      console.error("[CloseAll] Error during close all connections:", error);
      showNotice.error(
        `${t("proxies.page.tooltips.delayCheck")}出错\n${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      inFlightRef.current = false;
      endManualOverrideTracking();
      const noticeId = delayCheckingNoticeIdRef.current;
      if (noticeId != null) {
        delayCheckingNoticeIdRef.current = null;
        hideNotice(noticeId);
      }
    }
    // 注意：不需要重置关闭连接状态，因为使用基于时间的冷却期（10秒）
  }, [t]);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;

    const setupListener = async () => {
      try {
        const fn = await listen("verge://close-all-connections", () => {
          debugLog("[CloseAll] Received close all connections event");
          void handleCloseAllWithDelayCheck();
        });
        if (disposed) {
          fn();
          return;
        }
        unlisten = fn;
        debugLog(
          "[CloseAll] Listener registered for close all connections event",
        );
      } catch (error) {
        console.error("[CloseAll] Failed to register listener:", error);
      }
    };

    void setupListener();

    return () => {
      disposed = true;
      if (unlisten) {
        unlisten();
      }
    };
  }, [handleCloseAllWithDelayCheck]);
};
