import { useEffect, useRef, useState } from "react";
import { mutate } from "swr";
import { MihomoWebSocket } from "tauri-plugin-mihomo-api";

import {
  flushConnectionPersist,
  readConnectionStorageState,
  setClosedConnectionsInStorage,
  setConnectionSnapshot,
} from "@/utils/closed-connections-storage";
import { getConnectionStartMs } from "@/utils/non-direct-session-traffic";
import {
  compactRejectClosed,
  isRejectOutbound,
  upsertRejectClosedBatch,
} from "@/utils/reject-closed-dedupe";

import { registerProcessPath } from "./use-process-icon";
import { useMihomoWsSubscription } from "./use-mihomo-ws-subscription";
import { useSystemState } from "./use-system-state";
import { useVerge } from "./use-verge";
import { useVisibility } from "./use-visibility";
import {
  DEFAULT_CLOSED_CONNECTIONS_LIMIT,
  type ClosedConnectionsLimit,
  useConnectionSetting,
} from "./use-connection-setting";

const EMPTY_SNAPSHOT_GRACE_MS = 1200;
/** 连接 WS 在窗口内只解析最新一条，避免突发快照每条都物化对象图 */
const CONNECTION_WS_FLUSH_MS = 500;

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
// 跨页面保留最近一次稳定连接数据，避免路由切回时先闪回空状态。
let latestStableConnData: ConnectionMonitorData = initConnData;
let hasHydratedFromStorage = false;
let hydrationInFlight: Promise<{
  snapshot: import("@/utils/closed-connections-storage").ConnectionSnapshot | null;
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

const chainsShallowEqual = (left: string[] | undefined, right: string[] | undefined) => {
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

export const useConnectionData = () => {
  const { verge } = useVerge();
  const { isTunModeAvailable } = useSystemState();
  const tunEnabled = (verge?.enable_tun_mode ?? false) && isTunModeAvailable;
  const visible = useVisibility();
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const flushNowRef = useRef<(() => void) | null>(null);
  const [setting] = useConnectionSetting();
  const closedLimit: ClosedConnectionsLimit =
    setting?.closedConnectionsLimit ?? DEFAULT_CLOSED_CONNECTIONS_LIMIT;

  /**
   * sessionStartMs marks the beginning of the "current traffic session".
   * Kept at module scope so route switches won't reset it.
   * Resets whenever effective TUN state changes.
   * Used by consumers (e.g. the connections page) to exclude per-connection
   * upload/download values that accumulated before this point.
   */
  const [sessionStartMs, setSessionStartMs] = useState(currentSessionStartMs);
  const emptySnapshotStartedAtRef = useRef<number | null>(null);

  useEffect(() => {
    sessionListeners.add(setSessionStartMs);
    return () => {
      sessionListeners.delete(setSessionStartMs);
    };
  }, []);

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

  /**
   * traffic baseline: the raw core cumulative totals at the moment
   * this session started. Subtracted from live totals so that the home-page
   * upload/download stats also start from 0 each session.
   * Resets on effective TUN changes (via sessionStartMs dependency).
   */
  const normalizeTotals = (data: ConnectionMonitorData): ConnectionMonitorData => {
    const baseline = globalTrafficBaseline;
    if (
      !baseline ||
      data.uploadTotal < baseline.uploadTotal ||
      data.downloadTotal < baseline.downloadTotal
    ) {
      globalTrafficBaseline = {
        uploadTotal: data.uploadTotal,
        downloadTotal: data.downloadTotal,
      };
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

        const applySnapshot = (raw: string) => {
          try {
            const parsed = JSON.parse(raw) as IConnections;
            const nextConnections = parsed.connections ?? [];
            next(null, (old = initConnData) => {
              const now = Date.now();
              // 部分环境下重连后会短暂收到空 connections 快照，容易导致连接页闪空。
              // 这里给一个短暂宽限期，连续空快照超过阈值才认定为真实空列表。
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
          applySnapshot(raw);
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

            // 节流窗口内只保留最新原文；不可见时仅缓存原文，恢复可见后再解析并刷新 UI
            pendingRaw = data;
            if (visibleRef.current && !flushTimer) {
              flushTimer = setTimeout(flushPending, CONNECTION_WS_FLUSH_MS);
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
      void flushConnectionPersist();
    } else if (!wasVisible && visible) {
      flushNowRef.current?.();
    }
  }, [visible]);

  // 仅在首次冷启动且内存尚无连接数据时从 IndexedDB 单事务恢复快照，避免双开库与多消费者重复读
  useEffect(() => {
    if (!subscriptionCacheKey || hasHydratedFromStorage) return;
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
  }, [subscriptionCacheKey]);

  // 用户调低条数上限时，立即裁剪内存与落盘
  useEffect(() => {
    if (!subscriptionCacheKey) return;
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
  }, [closedLimit, subscriptionCacheKey]);

  // 有连接数据时调度完整快照落盘（IndexedDB 侧节流，避免每秒写入数十 MB）
  useEffect(() => {
    const data = response.data;
    if (!data || !visibleRef.current || data === latestStableConnData) return;
    latestStableConnData = data;
    if (
      data.activeConnections?.length > 0 ||
      data.closedConnections?.length > 0
    ) {
      setConnectionSnapshot(data);
    }
  }, [response.data]);

  const clearClosedConnections = () => {
    if (!subscriptionCacheKey) return;
    const next = {
      uploadTotal: response.data?.uploadTotal ?? 0,
      downloadTotal: response.data?.downloadTotal ?? 0,
      activeConnections: response.data?.activeConnections ?? [],
      closedConnections: [],
    };
    latestStableConnData = next;
    mutate(subscriptionCacheKey, next);
    void setClosedConnectionsInStorage([], { immediate: true });
    setConnectionSnapshot(next, { immediate: true });
  };

  return {
    response,
    refreshGetClashConnection: refresh,
    clearClosedConnections,
    /** Timestamp (ms) marking the start of the current traffic session. Resets when TUN is toggled. */
    sessionStartMs,
  };
};
