import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { mutate } from "swr";
import { MihomoWebSocket } from "tauri-plugin-mihomo-api";

import {
  flushConnectionPersist,
  readConnectionStorageState,
  setClosedConnectionsInStorage,
  setConnectionSnapshot,
} from "@/utils/closed-connections-storage";
import {
  ConnectionSummaryTracker,
  summaryEquals,
  type ConnectionSummarySnapshot,
} from "@/utils/connection-summary";
import {
  computeNonDirectSessionTraffic,
  getConnectionStartMs,
} from "@/utils/non-direct-session-traffic";
import {
  compactRejectClosed,
  isRejectOutbound,
  upsertRejectClosedBatch,
} from "@/utils/reject-closed-dedupe";

import {
  DEFAULT_CLOSED_CONNECTIONS_LIMIT,
  type ClosedConnectionsLimit,
  useConnectionSetting,
} from "./use-connection-setting";
import { useMihomoWsSubscription } from "./use-mihomo-ws-subscription";
import { registerProcessPath } from "./use-process-icon";
import { useSystemState } from "./use-system-state";
import { useVerge } from "./use-verge";
import { useVisibility } from "./use-visibility";

const EMPTY_SNAPSHOT_GRACE_MS = 1200;
/** 连接页 WS 刷新间隔：500ms 合并突发快照 */
const CONNECTION_WS_FLUSH_MS = 500;
/** 非连接页轻量摘要模式刷新间隔：2000ms（降低 4 倍解析与重绘频率） */
const CONNECTION_SUMMARY_FLUSH_MS = 2000;

/** 当前生效的已关闭条数上限（由设置同步，供 WS merge 路径使用） */
let activeClosedConnectionsLimit: number = DEFAULT_CLOSED_CONNECTIONS_LIMIT;

export const setActiveClosedConnectionsLimit = (limit: number) => {
  activeClosedConnectionsLimit = limit;
};

export const getActiveClosedConnectionsLimit = () =>
  activeClosedConnectionsLimit;

let currentSessionStartMs = Date.now();
let globalTrafficBaseline: {
  uploadTotal: number;
  downloadTotal: number;
} | null = null;
const sessionListeners = new Set<(sessionStartMs: number) => void>();

const setGlobalTrafficBaseline = (
  next: { uploadTotal: number; downloadTotal: number } | null,
) => {
  globalTrafficBaseline = next;
};

export const resetConnectionTrafficSession = () => {
  const nextSessionStartMs = Date.now();
  currentSessionStartMs = nextSessionStartMs;
  globalTrafficBaseline = null;
  sessionListeners.forEach((listener) => listener(nextSessionStartMs));
};

export const initConnData: ConnectionMonitorData = {
  uploadTotal: 0,
  downloadTotal: 0,
  activeConnections: [],
  closedConnections: [],
};

const initSummaryData: ConnectionSummarySnapshot = {
  activeConnCount: 0,
  nonDirectDownload: 0,
  nonDirectUpload: 0,
};

// 跨页面保留最近一次稳定连接数据，避免路由切回时先闪回空状态。
let latestStableConnData: ConnectionMonitorData = initConnData;
const setLatestStableConnData = (next: ConnectionMonitorData) => {
  latestStableConnData = next;
};
let hasHydratedFromStorage = false;
let hydrationInFlight: Promise<{
  snapshot:
    | import("@/utils/closed-connections-storage").ConnectionSnapshot
    | null;
  closed: IConnectionsItem[];
}> | null = null;
let lastObservedTunEnabled: boolean | null = null;
let lastAppliedClosedLimit: number | null = null;
let lastObservedVisible: boolean | null = null;

export interface ConnectionMonitorData {
  uploadTotal: number;
  downloadTotal: number;
  activeConnections: IConnectionsItem[];
  closedConnections: IConnectionsItem[];
}

export type { NonDirectSessionTraffic } from "@/utils/non-direct-session-traffic";
export { computeNonDirectSessionTraffic } from "@/utils/non-direct-session-traffic";
export type { ConnectionSummarySnapshot } from "@/utils/connection-summary";

const metadataShallowEqual = (
  left: IConnectionsItem["metadata"] | undefined,
  right: IConnectionsItem["metadata"] | undefined,
) => {
  if (left === right) return true;
  if (!left || !right) return false;
  return (
    left.network === right.network &&
    left.type === right.type &&
    left.host === right.host &&
    left.sourceIP === right.sourceIP &&
    left.sourcePort === right.sourcePort &&
    left.destinationPort === right.destinationPort &&
    left.destinationIP === right.destinationIP &&
    left.remoteDestination === right.remoteDestination &&
    left.process === right.process &&
    left.processPath === right.processPath
  );
};

const chainsShallowEqual = (
  left: string[] | undefined,
  right: string[] | undefined,
) => {
  if (left === right) return true;
  if (!left || !right || left.length !== right.length) return false;
  return left.every((name, index) => name === right[index]);
};

/** 流量与元数据未变时复用上一帧对象；流量变时仍复用 metadata/chains 引用 */
const reuseOrUpdateActive = (
  prev: IConnectionsItem,
  next: IConnectionsItem,
  staleSpeedDelta = false,
): IConnectionsItem => {
  const curUpload = staleSpeedDelta ? 0 : next.upload - prev.upload;
  const curDownload = staleSpeedDelta ? 0 : next.download - prev.download;
  const sameMeta =
    prev.start === next.start &&
    prev.rule === next.rule &&
    prev.rulePayload === next.rulePayload &&
    prev.ruleDetail === next.ruleDetail &&
    metadataShallowEqual(prev.metadata, next.metadata) &&
    chainsShallowEqual(prev.chains, next.chains);
  if (
    sameMeta &&
    prev.upload === next.upload &&
    prev.download === next.download &&
    (prev.curUpload ?? 0) === curUpload &&
    (prev.curDownload ?? 0) === curDownload
  ) {
    return prev;
  }
  return {
    ...next,
    metadata: sameMeta ? prev.metadata : next.metadata,
    chains: sameMeta ? prev.chains : next.chains,
    curUpload,
    curDownload,
  } as IConnectionsItem;
};

/** 按 id 去重，保留较新的 closedAt；已带 closedAt 的项不克隆 */
const dedupeClosedConnectionsById = (
  items: IConnectionsItem[],
): IConnectionsItem[] => {
  const map = new Map<string, IConnectionsItem>();
  for (const item of items) {
    const closedAt = item.closedAt ?? getConnectionStartMs(item);
    const existing = map.get(item.id);
    const existingClosedAt = existing
      ? (existing.closedAt ?? getConnectionStartMs(existing))
      : -1;
    if (!existing || closedAt >= existingClosedAt) {
      map.set(
        item.id,
        item.closedAt === closedAt ? item : { ...item, closedAt },
      );
    }
  }
  return Array.from(map.values());
};

const normalizeRecentClosedFromPayload = (
  payload: IConnections,
  activeIds: Set<string>,
  knownClosedIds: Set<string>,
): IConnectionsItem[] => {
  const seen = new Set<string>();
  return (payload.recentClosed ?? [])
    .filter((conn) => {
      if (!conn.id || activeIds.has(conn.id) || knownClosedIds.has(conn.id)) {
        return false;
      }
      if (seen.has(conn.id)) return false;
      seen.add(conn.id);
      return true;
    })
    .map(
      (conn) =>
        ({
          ...conn,
          closedAt: conn.closedAt ?? Date.now(),
        }) as IConnectionsItem,
    );
};

/** 超出条数上限时只保留 closedAt 最新的 max 条 */
export const trimClosedConnectionsByMaxCount = (
  closedConnections: IConnectionsItem[],
  max: number = DEFAULT_CLOSED_CONNECTIONS_LIMIT,
): IConnectionsItem[] => {
  if (closedConnections.length <= max) return closedConnections;
  return [...closedConnections]
    .sort((a, b) => {
      const aAt = a.closedAt ?? getConnectionStartMs(a);
      const bAt = b.closedAt ?? getConnectionStartMs(b);
      return bAt - aAt;
    })
    .slice(0, max);
};

export interface MergeConnectionSnapshotOptions {
  staleSpeedDelta?: boolean;
}

export const mergeConnectionSnapshot = (
  payload: IConnections,
  previous: ConnectionMonitorData = initConnData,
  options?: MergeConnectionSnapshotOptions,
): ConnectionMonitorData => {
  const nextConnections = payload.connections ?? [];
  const previousActive = previous.activeConnections ?? [];
  const nextById = new Map(nextConnections.map((conn) => [conn.id, conn]));
  const now = Date.now();
  const staleSpeedDelta = options?.staleSpeedDelta ?? false;

  // Register process name to path mappings for log icon display
  nextConnections.forEach((conn) => {
    const { process, processPath } = conn.metadata;
    if (process && processPath) {
      registerProcessPath(process, processPath);
    }
  });
  const recentClosedCount = payload.recentClosed?.length ?? 0;
  const needNewIds = previousActive.length > 0 || recentClosedCount > 0;
  const newIds = needNewIds
    ? new Set(nextConnections.map((conn) => conn.id))
    : null;

  // Keep surviving connections in their previous relative order to reduce row reshuffle,
  // but constrain the array to the incoming snapshot length.
  const carried = previousActive
    .map((prev) => {
      const next = nextById.get(prev.id);
      if (!next) return null;

      nextById.delete(prev.id);
      return reuseOrUpdateActive(prev, next, staleSpeedDelta);
    })
    .filter(Boolean) as IConnectionsItem[];

  const newcomers = nextConnections
    .filter((conn) => nextById.has(conn.id))
    .map((conn) => ({
      ...conn,
      curUpload: 0,
      curDownload: 0,
    }));

  const activeUnchanged =
    newcomers.length === 0 &&
    carried.length === previousActive.length &&
    carried.every((item, index) => item === previousActive[index]);
  const activeConnections = activeUnchanged
    ? previousActive
    : [...carried, ...newcomers];

  const newlyClosed =
    newIds && previousActive.length > 0
      ? previousActive
          .filter((conn) => !newIds.has(conn.id))
          .map((conn) => ({ ...conn, closedAt: now }) as IConnectionsItem)
      : [];

  const previousClosed = previous.closedConnections ?? [];
  const fromRecentClosed =
    recentClosedCount === 0 || !newIds
      ? []
      : normalizeRecentClosedFromPayload(
          payload,
          newIds,
          new Set(previousClosed.map((conn) => conn.id)),
        );

  const incomingClosed =
    newlyClosed.length === 0
      ? fromRecentClosed
      : fromRecentClosed.length === 0
        ? newlyClosed
        : newlyClosed.concat(fromRecentClosed);
  let closedConnections = previousClosed;
  let closedChanged = false;
  if (incomingClosed.length > 0) {
    const closedAcc = incomingClosed.some(isRejectOutbound)
      ? upsertRejectClosedBatch(previousClosed, incomingClosed)
      : previousClosed.concat(incomingClosed);
    closedConnections = trimClosedConnectionsByMaxCount(
      dedupeClosedConnectionsById(closedAcc),
      activeClosedConnectionsLimit,
    );
    closedChanged =
      closedConnections.length !== previousClosed.length ||
      closedConnections.some(
        (conn, index) =>
          previousClosed[index]?.id !== conn.id ||
          previousClosed[index]?.closedAt !== conn.closedAt,
      );
  } else if (previousClosed.length > activeClosedConnectionsLimit) {
    closedConnections = trimClosedConnectionsByMaxCount(
      previousClosed,
      activeClosedConnectionsLimit,
    );
    closedChanged = closedConnections.length !== previousClosed.length;
  }
  // 仅当最终列表内容变化时才调度写盘（写盘侧另有节流与内容签名去重）
  if (closedChanged) {
    void setClosedConnectionsInStorage(closedConnections);
  }

  return {
    uploadTotal: payload.uploadTotal ?? 0,
    downloadTotal: payload.downloadTotal ?? 0,
    activeConnections,
    closedConnections,
  };
};

export interface UseConnectionDataOptions {
  /** True only when the /connections page is active; false runs lightweight summary-only mode. */
  fullMode?: boolean;
}

export const useConnectionDataController = (fullMode: boolean) => {
  const { verge } = useVerge();
  const { isTunModeAvailable } = useSystemState();
  const tunEnabled = (verge?.enable_tun_mode ?? false) && isTunModeAvailable;
  const visible = useVisibility();
  const visibleRef = useRef(visible);
  const fullModeRef = useRef(fullMode);
  const flushNowRef = useRef<(() => void) | null>(null);
  const summaryTrackerRef = useRef<ConnectionSummaryTracker | null>(null);
  const [setting] = useConnectionSetting();
  const closedLimit: ClosedConnectionsLimit =
    setting?.closedConnectionsLimit ?? DEFAULT_CLOSED_CONNECTIONS_LIMIT;

  const [sessionStartMs, setSessionStartMs] = useState(currentSessionStartMs);
  const [summary, setSummary] =
    useState<ConnectionSummarySnapshot>(initSummaryData);
  const emptySnapshotStartedAtRef = useRef<number | null>(null);
  const prevFullModeRef = useRef(fullMode);

  useEffect(() => {
    visibleRef.current = visible;
  }, [visible]);

  useEffect(() => {
    fullModeRef.current = fullMode;
  }, [fullMode]);

  useEffect(() => {
    const onSessionChange = (nextSessionStartMs: number) => {
      setSessionStartMs(nextSessionStartMs);
      if (summaryTrackerRef.current) {
        const next = summaryTrackerRef.current.reset(nextSessionStartMs);
        setSummary((prev) => (summaryEquals(prev, next) ? prev : next));
      }
    };
    sessionListeners.add(onSessionChange);
    return () => {
      sessionListeners.delete(onSessionChange);
    };
  }, []);

  useEffect(() => {
    if (!summaryTrackerRef.current) {
      summaryTrackerRef.current = new ConnectionSummaryTracker(sessionStartMs);
    }
  }, [sessionStartMs]);

  useEffect(() => {
    if (lastAppliedClosedLimit === closedLimit) return;
    lastAppliedClosedLimit = closedLimit;
    setActiveClosedConnectionsLimit(closedLimit);
  }, [closedLimit]);

  useEffect(() => {
    if (lastObservedTunEnabled === null) {
      lastObservedTunEnabled = tunEnabled;
      return;
    }
    if (lastObservedTunEnabled !== tunEnabled) {
      lastObservedTunEnabled = tunEnabled;
      resetConnectionTrafficSession();
    }
  }, [tunEnabled]);

  const normalizeTotals = (
    data: ConnectionMonitorData,
  ): ConnectionMonitorData => {
    const baseline = globalTrafficBaseline;
    if (
      !baseline ||
      data.uploadTotal < baseline.uploadTotal ||
      data.downloadTotal < baseline.downloadTotal
    ) {
      setGlobalTrafficBaseline({
        uploadTotal: data.uploadTotal,
        downloadTotal: data.downloadTotal,
      });
      return { ...data, uploadTotal: 0, downloadTotal: 0 };
    }
    return {
      ...data,
      uploadTotal: Math.max(0, data.uploadTotal - baseline.uploadTotal),
      downloadTotal: Math.max(0, data.downloadTotal - baseline.downloadTotal),
    };
  };

  const { response, refresh, subscriptionCacheKey } =
    useMihomoWsSubscription<ConnectionMonitorData>({
      storageKey: "mihomo_connection_date",
      buildSubscriptKey: (date) =>
        visible ? `getClashConnection-${date}` : null,
      fallbackData: latestStableConnData,
      connect: () => MihomoWebSocket.connect_connections(),
      keepPreviousData: false,
      setupHandlers: ({ next, scheduleReconnect, isMounted }) => {
        let pendingRaw: string | null = null;
        let flushTimer: ReturnType<typeof setTimeout> | null = null;
        let lastSnapshotAtMs: number | null = null;

        const clearFlushTimer = () => {
          if (flushTimer) {
            clearTimeout(flushTimer);
            flushTimer = null;
          }
        };

        const applySummarySnapshot = (raw: string) => {
          try {
            const parsed = JSON.parse(raw) as IConnections;
            if (!summaryTrackerRef.current) {
              summaryTrackerRef.current = new ConnectionSummaryTracker(
                currentSessionStartMs,
              );
            } else if (
              summaryTrackerRef.current.getSessionStartMs() !==
              currentSessionStartMs
            ) {
              summaryTrackerRef.current.reset(currentSessionStartMs);
            }
            const nextSummary = summaryTrackerRef.current.ingest(parsed);
            setSummary((prev) =>
              summaryEquals(prev, nextSummary) ? prev : nextSummary,
            );
          } catch {
            // Keep previous summary on malformed frame; reconnect handles broken sockets.
          }
        };

        const applyFullSnapshot = (raw: string) => {
          try {
            const parsed = JSON.parse(raw) as IConnections;
            const nextConnections = parsed.connections ?? [];
            next(null, (old = initConnData) => {
              const now = Date.now();
              if (
                nextConnections.length === 0 &&
                (old.activeConnections?.length ?? 0) > 0
              ) {
                if (emptySnapshotStartedAtRef.current == null) {
                  emptySnapshotStartedAtRef.current = now;
                  return old;
                }
                if (
                  now - emptySnapshotStartedAtRef.current <
                  EMPTY_SNAPSHOT_GRACE_MS
                ) {
                  return old;
                }
              } else {
                emptySnapshotStartedAtRef.current = null;
              }

              const staleSpeedDelta =
                lastSnapshotAtMs === null || now - lastSnapshotAtMs > 2_000;
              lastSnapshotAtMs = now;

              const merged = normalizeTotals(
                mergeConnectionSnapshot(parsed, old, { staleSpeedDelta }),
              );
              if (
                merged.activeConnections === old.activeConnections &&
                merged.closedConnections === old.closedConnections &&
                merged.uploadTotal === old.uploadTotal &&
                merged.downloadTotal === old.downloadTotal
              ) {
                return old;
              }
              return merged;
            });
          } catch (error) {
            next(error);
          }
        };

        const flushPending = () => {
          flushTimer = null;
          if (!visibleRef.current) return;
          const raw = pendingRaw;
          pendingRaw = null;
          if (!raw || !isMounted()) return;
          if (fullModeRef.current) {
            applyFullSnapshot(raw);
          } else {
            applySummarySnapshot(raw);
          }
        };

        const flushNow = () => {
          clearFlushTimer();
          flushPending();
        };

        flushNowRef.current = flushNow;

        return {
          handleMessage: (data) => {
            if (data.startsWith("Websocket error")) {
              next(data);
              void scheduleReconnect();
              return;
            }

            pendingRaw = data;
            if (visibleRef.current && !flushTimer) {
              const delay = fullModeRef.current
                ? CONNECTION_WS_FLUSH_MS
                : CONNECTION_SUMMARY_FLUSH_MS;
              flushTimer = setTimeout(flushPending, delay);
            }
          },
          cleanup: () => {
            clearFlushTimer();
            pendingRaw = null;
            if (flushNowRef.current === flushNow) {
              flushNowRef.current = null;
            }
          },
        };
      },
    });

  useEffect(() => {
    const wasVisible = lastObservedVisible;
    lastObservedVisible = visible;
    if (wasVisible === null || wasVisible === visible) return;
    if (wasVisible && !visible) {
      if (fullModeRef.current) {
        void flushConnectionPersist();
      }
    } else if (!wasVisible && visible) {
      flushNowRef.current?.();
    }
  }, [visible]);

  // Seed lightweight tracker when leaving /connections; flush immediately when entering.
  useEffect(() => {
    const prevFull = prevFullModeRef.current;
    prevFullModeRef.current = fullMode;
    if (prevFull === fullMode) return;
    if (prevFull && !fullMode) {
      void flushConnectionPersist();
      if (!summaryTrackerRef.current) {
        summaryTrackerRef.current = new ConnectionSummaryTracker(
          sessionStartMs,
        );
      }
      const seeded = summaryTrackerRef.current.seedFromFullData(
        latestStableConnData,
        sessionStartMs,
      );
      let cancelled = false;
      void Promise.resolve().then(() => {
        if (!cancelled) {
          setSummary((prev) => (summaryEquals(prev, seeded) ? prev : seeded));
        }
      });
      return () => {
        cancelled = true;
      };
    } else if (!prevFull && fullMode) {
      flushNowRef.current?.();
    }
  }, [fullMode, sessionStartMs]);

  // 仅在首次进入全量连接页且内存尚无连接数据时从 IndexedDB 单事务恢复快照。
  useEffect(() => {
    if (!fullMode || !subscriptionCacheKey || hasHydratedFromStorage) return;
    if (
      latestStableConnData.activeConnections.length > 0 ||
      latestStableConnData.closedConnections.length > 0
    ) {
      hasHydratedFromStorage = true;
      return;
    }
    let cancelled = false;
    if (!hydrationInFlight) {
      hydrationInFlight = readConnectionStorageState()
        .catch(() => ({ snapshot: null, closed: [] as IConnectionsItem[] }))
        .finally(() => {
          hydrationInFlight = null;
        });
    }
    hydrationInFlight
      .then(({ snapshot, closed: rawClosed }) => {
        if (cancelled || hasHydratedFromStorage) return;
        hasHydratedFromStorage = true;
        if (
          snapshot &&
          (snapshot.activeConnections?.length > 0 ||
            snapshot.closedConnections?.length > 0)
        ) {
          const closed = trimClosedConnectionsByMaxCount(
            compactRejectClosed(snapshot.closedConnections ?? []),
            activeClosedConnectionsLimit,
          );
          const next = { ...snapshot, closedConnections: closed };
          mutate(
            subscriptionCacheKey,
            (prev: ConnectionMonitorData | undefined) => {
              const current = prev ?? latestStableConnData;
              if (
                current.activeConnections.length > 0 ||
                current.closedConnections.length > 0
              ) {
                return current;
              }
              latestStableConnData = next;
              return next;
            },
            { revalidate: false },
          );
          return;
        }
        if (!Array.isArray(rawClosed) || rawClosed.length === 0) return;
        const closed = trimClosedConnectionsByMaxCount(
          compactRejectClosed(rawClosed),
          activeClosedConnectionsLimit,
        );
        if (closed.length === 0) return;
        mutate(
          subscriptionCacheKey,
          (prev: ConnectionMonitorData | undefined) => {
            const current = prev ?? latestStableConnData;
            if (
              current.activeConnections.length > 0 ||
              current.closedConnections.length > 0
            ) {
              return current;
            }
            const next = { ...current, closedConnections: closed };
            latestStableConnData = next;
            return next;
          },
          { revalidate: false },
        );
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [fullMode, subscriptionCacheKey]);

  // 用户调低条数上限时，立即裁剪内存与落盘（仅全量连接页启用）。
  useEffect(() => {
    if (!fullMode || !subscriptionCacheKey) return;
    mutate(
      subscriptionCacheKey,
      (prev: ConnectionMonitorData | undefined) => {
        const current = prev ?? latestStableConnData;
        const closed = trimClosedConnectionsByMaxCount(
          current.closedConnections ?? [],
          closedLimit,
        );
        if (closed.length === (current.closedConnections?.length ?? 0)) {
          return current;
        }
        const next = { ...current, closedConnections: closed };
        latestStableConnData = next;
        void setClosedConnectionsInStorage(closed);
        setConnectionSnapshot(next);
        return next;
      },
      { revalidate: false },
    );
  }, [closedLimit, fullMode, subscriptionCacheKey]);

  // 仅在全量连接页有更新数据时调度完整快照落盘（IndexedDB 侧节流）。
  useEffect(() => {
    if (!fullMode) return;
    const data = response.data;
    if (!data || !visibleRef.current || data === latestStableConnData) return;
    latestStableConnData = data;
    if (
      data.activeConnections?.length > 0 ||
      data.closedConnections?.length > 0
    ) {
      setConnectionSnapshot(data);
    }
  }, [fullMode, response.data]);

  const clearClosedConnections = useCallback(() => {
    if (!subscriptionCacheKey) return;
    const next = {
      uploadTotal: response.data?.uploadTotal ?? 0,
      downloadTotal: response.data?.downloadTotal ?? 0,
      activeConnections: response.data?.activeConnections ?? [],
      closedConnections: [],
    };
    setLatestStableConnData(next);
    mutate(subscriptionCacheKey, next);
    void setClosedConnectionsInStorage([], { immediate: true });
    setConnectionSnapshot(next, { immediate: true });
  }, [response.data, subscriptionCacheKey]);

  const derivedFullSummary = useMemo<ConnectionSummarySnapshot>(() => {
    if (!fullMode) return summary;
    const traffic = computeNonDirectSessionTraffic(
      response.data,
      sessionStartMs,
    );
    return {
      activeConnCount: response.data?.activeConnections?.length ?? 0,
      nonDirectDownload: traffic.download,
      nonDirectUpload: traffic.upload,
    };
  }, [fullMode, response.data, sessionStartMs, summary]);

  const summaryValue = useMemo(
    () => ({
      activeConnCount: derivedFullSummary.activeConnCount,
      nonDirectDownload: derivedFullSummary.nonDirectDownload,
      nonDirectUpload: derivedFullSummary.nonDirectUpload,
      sessionStartMs,
    }),
    [
      derivedFullSummary.activeConnCount,
      derivedFullSummary.nonDirectDownload,
      derivedFullSummary.nonDirectUpload,
      sessionStartMs,
    ],
  );

  const fullValue = useMemo(
    () => ({
      response,
      refreshGetClashConnection: refresh,
      clearClosedConnections,
      sessionStartMs,
    }),
    [clearClosedConnections, refresh, response, sessionStartMs],
  );

  return { summaryValue, fullValue };
};

export const useConnectionData = (options?: UseConnectionDataOptions) => {
  const { fullValue } = useConnectionDataController(options?.fullMode ?? true);
  return fullValue;
};
