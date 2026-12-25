import dayjs from "dayjs";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { mutate } from "swr";
import { MihomoWebSocket, type LogLevel } from "tauri-plugin-mihomo-api";

import { getClashLogs } from "@/services/cmds";
import { debugLog } from "@/utils/debug";

import { useClashLog } from "./use-clash-log";
import { useMihomoWsSubscription } from "./use-mihomo-ws-subscription";

/** 避免每轮 render 传入新 [] 触发 SWR 异常；内容勿原地修改 */
const EMPTY_LOG_FALLBACK: ILogItem[] = [];

/**
 * 跨路由保留最近一次非空日志，重新进入「日志」页时写回缓存，避免订阅重建后长时间空白。
 * 用户点击「清除」时同步清空。
 */
let latestStableLogs: ILogItem[] = [];
let skipSnapshotBackfill = false;

/**
 * 已应用到 WS 订阅的 logLevel（模块级，跨挂载保留）。
 * 若用组件内 useRef，每次进入日志页都会误判为「级别变化」并 refresh，导致订阅 key 每次变新、列表恒为空。
 */
let lastWsLogLevelApplied: LogLevel | undefined;

const AFTER_PORT_PROCESS_RE = /:\d+\(([^)]+)\)/g;
const EXE_SUFFIX_RE = /\.exe$/i;
const APP_SUFFIX_RE = /\.app$/i;
const PROCESS_TOKEN_RE = /^[a-zA-Z0-9_.-]+$/;
const DIGITS_ONLY_RE = /^\d+$/;

/**
 * Extract process name from log payload.
 * Process name only appears as IP:port(processName), e.g. 198.18.0.1:52631(BaiduNetdisk.exe)
 * Must not match RuleSet(name) or other (...) that are not after :port.
 */
function extractProcessName(payload: string): string | undefined {
  if (!payload || !payload.includes(":")) return undefined;

  // Only match (processName) when preceded by :port so we don't match RuleSet(proxy) etc.
  AFTER_PORT_PROCESS_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = AFTER_PORT_PROCESS_RE.exec(payload)) !== null) {
    const inner = m[1];
    if (EXE_SUFFIX_RE.test(inner)) return inner;
    if (APP_SUFFIX_RE.test(inner)) return inner;
    if (
      inner.length > 2 &&
      PROCESS_TOKEN_RE.test(inner) &&
      !DIGITS_ONLY_RE.test(inner)
    ) {
      return inner;
    }
  }
  return undefined;
}

export const MAX_LOG_NUM = 3000;
const FLUSH_DELAY_MS = 150;
type LogType = ILogItem["type"];

const DEFAULT_LOG_TYPES: LogType[] = ["debug", "info", "warning", "error"];
const LOG_LEVEL_FILTERS: Record<LogLevel, LogType[]> = {
  debug: DEFAULT_LOG_TYPES,
  info: ["info", "warning", "error"],
  warning: ["warning", "error"],
  error: ["error"],
  silent: [],
};

const clampLogs = (logs: ILogItem[]): ILogItem[] =>
  logs.length > MAX_LOG_NUM ? logs.slice(-MAX_LOG_NUM) : logs;

const filterLogsByLevel = (
  logs: ILogItem[],
  allowedTypes: LogType[],
): ILogItem[] => {
  if (allowedTypes.length === 0) return [];
  if (allowedTypes.length === DEFAULT_LOG_TYPES.length) return logs;
  return logs.filter((log) =>
    allowedTypes.includes(String(log.type ?? "").toLowerCase() as LogType),
  );
};

const appendLogs = (
  current: ILogItem[] | undefined,
  incoming: ILogItem[],
): ILogItem[] => {
  if (incoming.length >= MAX_LOG_NUM) {
    return incoming.slice(-MAX_LOG_NUM);
  }

  const existing = current ?? [];
  const keepExisting = Math.min(existing.length, MAX_LOG_NUM - incoming.length);
  const result = new Array<ILogItem>(keepExisting + incoming.length);
  const existingOffset = existing.length - keepExisting;

  for (let index = 0; index < keepExisting; index += 1) {
    result[index] = existing[existingOffset + index];
  }
  for (let index = 0; index < incoming.length; index += 1) {
    result[keepExisting + index] = incoming[index];
  }

  return result;
};

function logItemKey(item: ILogItem): string {
  return `${item.time ?? ""}\0${item.type}\0${item.payload}`;
}

/**
 * 合并文件快照与当前列表：避免 WebSocket 重连后 getClashLogs 返回空数组时把已有缓存清空。
 * 快照中已存在于 current 的条目跳过；其余按快照顺序前置。
 */
function mergeSnapshotIntoCurrent(
  current: ILogItem[] | undefined,
  snapshot: ILogItem[],
): ILogItem[] {
  const cur = Array.isArray(current) ? [...current] : [];
  if (snapshot.length === 0) {
    return cur;
  }
  if (cur.length === 0) {
    return snapshot;
  }
  const curKeys = new Set(cur.map(logItemKey));
  const prefix: ILogItem[] = [];
  for (const item of snapshot) {
    const k = logItemKey(item);
    if (!curKeys.has(k)) {
      curKeys.add(k);
      prefix.push(item);
    }
  }
  return clampLogs([...prefix, ...cur]);
}

const clearLastStableLogs = () => {
  latestStableLogs = [];
};
const setSkipSnapshotBackfill = (val: boolean) => {
  skipSnapshotBackfill = val;
};

export const useLogData = (isActive = true, isWindowVisible = true) => {
  const [clashLog] = useClashLog();
  const enableLog = clashLog.enable;
  const logLevel = clashLog.logLevel;
  const allowedTypes = LOG_LEVEL_FILTERS[logLevel] ?? DEFAULT_LOG_TYPES;
  const isActiveRef = useRef(isActive);
  isActiveRef.current = isActive;
  const flushRef = useRef<(() => void) | null>(null);
  const clearBufferRef = useRef<(() => void) | null>(null);
  const [clearedWhilePaused, setClearedWhilePaused] = useState(false);
  const lastCacheKeyRef = useRef<string | null>(null);

  const { response, refresh, subscriptionCacheKey } = useMihomoWsSubscription<
    ILogItem[]
  >({
    storageKey: "mihomo_logs_date",
    buildSubscriptKey: (date) =>
      enableLog && isWindowVisible && isActive ? `getClashLog-${date}` : null,
    fallbackData: EMPTY_LOG_FALLBACK,
    keepPreviousData: !clearedWhilePaused,
    connect: () => MihomoWebSocket.connect_logs(logLevel),
    setupHandlers: ({ next, scheduleReconnect, isMounted }) => {
      let flushTimer: ReturnType<typeof setTimeout> | null = null;
      const buffer: ILogItem[] = [];
      let lastTimestampSec = -1;
      let lastTimestampStr = "";

      const getCurrentTimestamp = () => {
        const sec = Math.floor(Date.now() / 1000);
        if (sec !== lastTimestampSec) {
          lastTimestampSec = sec;
          lastTimestampStr = dayjs(sec * 1000).format("MM-DD HH:mm:ss");
        }
        return lastTimestampStr;
      };

      const clearFlushTimer = () => {
        if (flushTimer) {
          clearTimeout(flushTimer);
          flushTimer = null;
        }
      };

      const flush = () => {
        if (!buffer.length || !isMounted()) {
          flushTimer = null;
          return;
        }
        const pendingLogs = buffer.splice(0, buffer.length);
        // 惰性提取进程名：仅在日志页真正消费渲染前执行正则，避免缓冲丢弃时浪费 CPU
        for (const item of pendingLogs) {
          if (!item.processName && item.payload) {
            item.processName = extractProcessName(item.payload);
          }
        }
        next(null, (current) => appendLogs(current, pendingLogs));
        flushTimer = null;
      };

      const flushNow = () => {
        clearFlushTimer();
        flush();
      };

      const clearBuffer = () => {
        clearFlushTimer();
        buffer.length = 0;
      };

      flushRef.current = flushNow;
      clearBufferRef.current = clearBuffer;

      return {
        handleMessage: (data) => {
          if (data.startsWith("Websocket error")) {
            next(data);
            void scheduleReconnect();
            return;
          }

          try {
            const parsed = JSON.parse(data) as ILogItem;
            parsed.type = String(parsed.type ?? "").toLowerCase();
            if (
              allowedTypes.length > 0 &&
              !allowedTypes.includes(parsed.type as LogType)
            ) {
              return;
            }
            parsed.time = getCurrentTimestamp();
            buffer.push(parsed);
            if (buffer.length > MAX_LOG_NUM) {
              buffer.splice(0, buffer.length - MAX_LOG_NUM);
            }
            if (isActiveRef.current && !flushTimer) {
              flushTimer = setTimeout(flush, FLUSH_DELAY_MS);
            }
          } catch (error) {
            next(error);
          }
        },
        async onConnected() {
          if (skipSnapshotBackfill) {
            return;
          }
          const logs = await getClashLogs();
          if (isMounted()) {
            const normalized = logs.map((row) => ({
              ...row,
              type: String(row.type ?? "").toLowerCase(),
            }));
            const snapshot = clampLogs(
              filterLogsByLevel(normalized, allowedTypes),
            );
            next(null, (prev) => mergeSnapshotIntoCurrent(prev, snapshot));
          }
        },
        cleanup: () => {
          clearFlushTimer();
          buffer.length = 0;
          if (flushRef.current === flushNow) {
            flushRef.current = null;
          }
          if (clearBufferRef.current === clearBuffer) {
            clearBufferRef.current = null;
          }
        },
      };
    },
  });

  useEffect(() => {
    if (isActive) {
      flushRef.current?.();
    }
  }, [isActive]);

  useEffect(() => {
    if (!logLevel) {
      return;
    }

    if (lastWsLogLevelApplied === logLevel) {
      return;
    }

    lastWsLogLevelApplied = logLevel;
    // 新订阅参数下不应回填旧缓冲
    clearLastStableLogs();
    setSkipSnapshotBackfill(false);
    refresh();
  }, [logLevel, refresh]);

  // 有数据时写入模块缓存，供再次进入页面时恢复
  useEffect(() => {
    const d = response.data;
    if (!Array.isArray(d) || d.length === 0) {
      if (response.error != null) {
        debugLog("[日志数据] SWR 订阅异常", response.error);
      }
      return;
    }
    latestStableLogs = d;
    debugLog("[日志数据] 已更新缓存条数", latestStableLogs.length);
  }, [response.data, response.error]);

  // 订阅 key 就绪后把上次缓存塞回 SWR，减轻 $sub$ mutate 触发的短暂空白
  useEffect(() => {
    if (subscriptionCacheKey) {
      lastCacheKeyRef.current = subscriptionCacheKey;
      if (clearedWhilePaused) {
        setClearedWhilePaused(false);
      }
    }
    if (!subscriptionCacheKey || latestStableLogs.length === 0) return;
    mutate(subscriptionCacheKey, latestStableLogs, {
      revalidate: false,
    });
    debugLog("[日志数据] 已从 latestStableLogs 回填", latestStableLogs.length);
  }, [subscriptionCacheKey, clearedWhilePaused]);

  const refreshGetClashLog = useCallback(
    (clear = false) => {
      if (clear) {
        clearBufferRef.current?.();
        clearLastStableLogs();
        setSkipSnapshotBackfill(true);
        if (subscriptionCacheKey) {
          void mutate(subscriptionCacheKey, EMPTY_LOG_FALLBACK, {
            revalidate: false,
          });
        } else {
          if (lastCacheKeyRef.current) {
            void mutate(lastCacheKeyRef.current, EMPTY_LOG_FALLBACK, {
              revalidate: false,
            });
          }
          refresh();
          setClearedWhilePaused(true);
        }
      } else {
        setSkipSnapshotBackfill(false);
        refresh();
      }
    },
    [refresh, subscriptionCacheKey],
  );

  const effectiveResponse = useMemo(
    () =>
      clearedWhilePaused && !enableLog
        ? { ...response, data: EMPTY_LOG_FALLBACK }
        : response,
    [clearedWhilePaused, enableLog, response],
  );

  return useMemo(
    () => ({ response: effectiveResponse, refreshGetClashLog }),
    [effectiveResponse, refreshGetClashLog],
  );
};
