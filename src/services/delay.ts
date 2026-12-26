import { hydrateConnectivityStatsFromDisk } from "@/services/proxy-connectivity-stats";
import { debugLog } from "@/utils/debug";

import { resolveDelayUpdate } from "./delay-result";
import { raceProxyDelayWithTimeout } from "./delay-timeout";

/** 默认测速 URL（与 Android `tunnel/connectivity.go` 中空 testURL 一致） */
export const DEFAULT_DELAY_TEST_URL = "https://www.gstatic.com/generate_204";

/** @deprecated 请使用 DEFAULT_DELAY_TEST_URL */
export const ANDROID_HEALTH_CHECK_FALLBACK_URL = DEFAULT_DELAY_TEST_URL;

/** 组件订阅键：仍按「组 + 出站名」区分单元格，避免同名节点在不同列表的监听器互相覆盖 */
const listenerSubscriptionKey = (group: string, name: string) =>
  `${String(group ?? "")}\u0000${name}`;

/** 配置里未指定时的默认超时（与 core/策略组一致） */
export const DEFAULT_GROUP_TIMEOUT_MS = 2000;

/** 由设置页/代理页快捷设置写入的全局默认（verge health_check_*），组未配置时使用 */
let defaultHealthCheckOverrides: {
  timeout?: number;
  selectedTimeout?: number;
} = {};

/**
 * 设置健康检测默认超时（来自 verge 快捷设置），组配置未指定时使用。
 */
export function setDefaultHealthCheck(overrides: {
  timeout?: number;
  selectedTimeout?: number;
}) {
  defaultHealthCheckOverrides = overrides ?? {};
}

/**
 * 从代理组配置取测速超时：仅当该节点为「手动选择」时用 selected-timeout，否则用 timeout。
 * 组未配置时使用 verge 快捷设置（setDefaultHealthCheck）或 DEFAULT_GROUP_TIMEOUT_MS。
 */
export function getGroupDelayTimeout(
  group: { timeout?: number; selectedTimeout?: number } | null | undefined,
  isManualSelection: boolean,
): number {
  if (isManualSelection) {
    const fromGroup = group?.selectedTimeout;
    if (fromGroup != null && fromGroup > 0) return fromGroup;
    const fromVerge = defaultHealthCheckOverrides.selectedTimeout;
    if (fromVerge != null && fromVerge > 0) return fromVerge;
    return DEFAULT_GROUP_TIMEOUT_MS;
  }
  const fromGroup = group?.timeout;
  if (fromGroup != null && fromGroup > 0) return fromGroup;
  const fromVerge = defaultHealthCheckOverrides.timeout;
  if (fromVerge != null && fromVerge > 0) return fromVerge;
  return group ? DEFAULT_GROUP_TIMEOUT_MS : DEFAULT_GROUP_TIMEOUT_MS;
}

export interface DelayUpdate {
  delay: number;
  elapsed?: number;
  updatedAt: number;
  timeoutMs?: number;
}

export function canReuseBulkDelay(
  cached: DelayUpdate | undefined,
  timeoutMs?: number,
): boolean {
  if (!cached || cached.delay === -2) return false;
  if (cached.delay > 0) return true;
  if (
    timeoutMs != null &&
    timeoutMs > 0 &&
    cached.timeoutMs != null &&
    cached.timeoutMs > 0
  ) {
    return cached.timeoutMs >= timeoutMs;
  }
  return true;
}

/** 批量测速会话内跨父组复用：与核心「同一出站名共享一条延迟」一致。仅用出站名作键：
 * 嵌套 selector（如 🔀）出现在多个父组时，若键含父组 URL/timeout 会误杀复用。 */
function bulkDelayReuseKey(name: string): string {
  return name;
}

export interface CheckDelayOptions {
  silentGlobal?: boolean;
  bulkReuseMap?: Map<string, DelayUpdate>;
  /** 同组新一轮测速已开始时停止写入旧结果 */
  isCancelled?: () => boolean;
}

export interface CheckListDelayOptions {
  concurrency?: number;
  bulkReuseMap?: Map<string, DelayUpdate>;
  onNodeSettled?: (name: string, delay: number) => void;
}

const CACHE_TTL = 30 * 60 * 1000;
/** 延迟缓存条数上限：超出时按 updatedAt 淘汰最旧项（订阅节点数通常远小于此） */
const CACHE_MAX_SIZE = 4096;
/** 非超容量时，主动扫 TTL 的最小间隔，避免每次 setDelay 全表扫描 */
const CACHE_PRUNE_INTERVAL_MS = 60_000;
const DELAY_CHECK_CONCURRENCY_STORAGE_KEY = "health_check_concurrency";
export const DELAY_CHECK_CONCURRENCY_PRESETS = [10, 20, 30, 50, 100] as const;

const DEFAULT_DELAY_CHECK_CONCURRENCY = 30;

const LEGACY_DELAY_CHECK_CONCURRENCY = new Set([40, 150, 200]);

function persistNormalizedDelayCheckConcurrency(value: number) {
  if (typeof window === "undefined") return;
  try {
    localStorage.setItem(DELAY_CHECK_CONCURRENCY_STORAGE_KEY, String(value));
  } catch {
    // ignore localStorage failure
  }
}

function resolveInitialDelayCheckConcurrency(): number {
  if (typeof window === "undefined") return DEFAULT_DELAY_CHECK_CONCURRENCY;
  try {
    const raw = localStorage.getItem(DELAY_CHECK_CONCURRENCY_STORAGE_KEY);
    if (raw == null || raw === "") {
      return DEFAULT_DELAY_CHECK_CONCURRENCY;
    }
    const parsed = Number(raw);
    if (
      (DELAY_CHECK_CONCURRENCY_PRESETS as readonly number[]).includes(parsed)
    ) {
      return parsed;
    }
    if (LEGACY_DELAY_CHECK_CONCURRENCY.has(parsed)) {
      persistNormalizedDelayCheckConcurrency(DEFAULT_DELAY_CHECK_CONCURRENCY);
      return DEFAULT_DELAY_CHECK_CONCURRENCY;
    }
    persistNormalizedDelayCheckConcurrency(DEFAULT_DELAY_CHECK_CONCURRENCY);
    return DEFAULT_DELAY_CHECK_CONCURRENCY;
  } catch {
    return DEFAULT_DELAY_CHECK_CONCURRENCY;
  }
}

let delayCheckConcurrency = resolveInitialDelayCheckConcurrency();

export function getDelayCheckConcurrency(): number {
  return delayCheckConcurrency;
}

export function setDelayCheckConcurrency(value: number) {
  const normalized = (
    DELAY_CHECK_CONCURRENCY_PRESETS as readonly number[]
  ).includes(value)
    ? value
    : DEFAULT_DELAY_CHECK_CONCURRENCY;
  delayCheckConcurrency = normalized;
  if (typeof window !== "undefined") {
    try {
      localStorage.setItem(
        DELAY_CHECK_CONCURRENCY_STORAGE_KEY,
        String(normalized),
      );
    } catch {
      // ignore localStorage failure
    }
  }
}

class DelayManager {
  /** 延迟按出站名一条（对齐 mihomo 核心单登记表）；组参数仅用于测速 URL 与订阅 UI */
  private cache = new Map<string, DelayUpdate>();
  private urlMap = new Map<string, string>();
  private lastCachePruneAt = 0;

  /** 来自 /proxies 快照，用于解析出站本体 test-url（对齐原生 Provider HealthCheckURL 语义） */
  private topoRecords: Record<string, IProxyItem> | undefined;
  private topoGroups: IProxyGroupItem[] | undefined;

  /** 出站名 → 订阅该节点的 listenerSubscriptionKey（多父组可多条） */
  private listenerKeysByName = new Map<string, Set<string>>();

  // 每个节点的监听
  private listenerMap = new Map<string, (update: DelayUpdate) => void>();

  /** 合并触发各组延迟排序刷新，避免多父组下仅当前组 reorder */
  private groupListenerBumpTimerId: number | undefined = undefined;
  private readonly GROUP_LISTENER_BUMP_MS = 120;

  // 每个分组的监听
  private groupListenerMap = new Map<string, () => void>();

  /** 任意延迟更新时触发一次（防抖），用于 UI 自动刷新以显示最新延迟 */
  private globalListener: (() => void) | null = null;
  private globalFlushScheduled = false;
  private readonly GLOBAL_DEBOUNCE_MS = 300;

  private pendingItemUpdates = new Map<string, DelayUpdate[]>();
  private pendingGroupUpdates = new Set<string>();
  private itemFlushScheduled = false;
  private groupFlushScheduled = false;
  /** 嵌套批量测速会话：>0 时抑制全局 refreshProxy / 每节点 hydrate */
  private bulkSessionDepth = 0;
  /** 同组重叠测速：新一轮会作废仍在跑的 help 循环 */
  private listCheckGenerationByGroup = new Map<string, number>();

  private scheduleItemFlush() {
    if (this.itemFlushScheduled) return;
    this.itemFlushScheduled = true;

    const run = () => {
      this.itemFlushScheduled = false;
      const updates = this.pendingItemUpdates;
      this.pendingItemUpdates = new Map();

      updates.forEach((queue, key) => {
        const listener = this.listenerMap.get(key);
        if (!listener) return;

        queue.forEach((update) => {
          try {
            listener(update);
          } catch (error) {
            console.error(
              `[DelayManager] Failed to notify delay listener for node: ${key}`,
              error,
            );
          }
        });
      });
    };

    if (typeof window !== "undefined") {
      if (typeof window.requestAnimationFrame === "function") {
        window.requestAnimationFrame(run);
        return;
      }
      if (typeof window.setTimeout === "function") {
        window.setTimeout(run, 0);
        return;
      }
    }

    Promise.resolve().then(run);
  }

  private scheduleGroupFlush() {
    if (this.groupFlushScheduled) return;
    this.groupFlushScheduled = true;

    const run = () => {
      this.groupFlushScheduled = false;
      const groups = this.pendingGroupUpdates;
      this.pendingGroupUpdates = new Set();

      groups.forEach((group) => {
        const listener = this.groupListenerMap.get(group);
        if (!listener) return;
        try {
          listener();
        } catch (error) {
          console.error(
            `[DelayManager] Failed to notify delay listener for group: ${group}`,
            error,
          );
        }
      });
    };

    if (typeof window !== "undefined") {
      if (typeof window.requestAnimationFrame === "function") {
        window.requestAnimationFrame(run);
        return;
      }
      if (typeof window.setTimeout === "function") {
        window.setTimeout(run, 0);
        return;
      }
    }

    Promise.resolve().then(run);
  }

  private queueGroupNotification(group: string) {
    this.pendingGroupUpdates.add(group);
    this.scheduleGroupFlush();
  }

  private scheduleGlobalFlush() {
    if (this.globalFlushScheduled || !this.globalListener) return;
    this.globalFlushScheduled = true;
    const run = () => {
      this.globalFlushScheduled = false;
      try {
        this.globalListener?.();
      } catch (error) {
        console.error(
          "[DelayManager] Global delay refresh callback failed",
          error,
        );
      }
    };
    if (typeof window !== "undefined" && window.setTimeout) {
      window.setTimeout(run, this.GLOBAL_DEBOUNCE_MS);
    } else {
      Promise.resolve().then(() => run());
    }
  }

  /** 防抖通知所有已注册 groupListener 的组（延迟排序等），与「出站名全局缓存」配套 */
  private scheduleNotifyAllGroupListeners() {
    if (this.groupListenerBumpTimerId !== undefined) return;
    const run = () => {
      this.groupListenerBumpTimerId = undefined;
      for (const g of this.groupListenerMap.keys()) {
        this.pendingGroupUpdates.add(g);
      }
      this.scheduleGroupFlush();
    };
    if (
      typeof window !== "undefined" &&
      typeof window.setTimeout === "function"
    ) {
      this.groupListenerBumpTimerId = window.setTimeout(
        run,
        this.GROUP_LISTENER_BUMP_MS,
      );
    } else {
      Promise.resolve().then(run);
    }
  }

  setGlobalListener(listener: () => void) {
    this.globalListener = listener;
  }

  removeGlobalListener() {
    this.globalListener = null;
  }

  /**
   * 同步代理列表快照（须在拉取 proxies 后调用）。用于按出站名解析 test-url，
   * 避免嵌套 selector 沿用父列表表头的 URL。
   */
  syncProxyTopo(
    records: Record<string, IProxyItem> | undefined,
    groups: IProxyGroupItem[] | undefined,
  ) {
    this.topoRecords = records;
    this.topoGroups = groups;
    // 组测速 URL 仅保留当前拓扑中仍存在的组，避免换订阅后 urlMap 只增不减
    if (groups) {
      const alive = new Set(groups.map((g) => g.name));
      for (const key of this.urlMap.keys()) {
        if (!alive.has(key)) {
          this.urlMap.delete(key);
        }
      }
    }
    this.maybePruneDelayCache(true);
  }

  /** 删除过期项；若仍超上限则按 updatedAt 淘汰最旧条目 */
  private pruneDelayCache(now = Date.now()) {
    for (const [name, entry] of this.cache) {
      if (now - entry.updatedAt > CACHE_TTL) {
        this.cache.delete(name);
      }
    }
    if (this.cache.size <= CACHE_MAX_SIZE) return;

    const ranked = Array.from(this.cache.entries()).sort(
      (a, b) => a[1].updatedAt - b[1].updatedAt,
    );
    const removeCount = ranked.length - CACHE_MAX_SIZE;
    for (let i = 0; i < removeCount; i++) {
      this.cache.delete(ranked[i][0]);
    }
  }

  private maybePruneDelayCache(force = false) {
    const now = Date.now();
    const overCapacity = this.cache.size > CACHE_MAX_SIZE;
    if (
      !force &&
      !overCapacity &&
      now - this.lastCachePruneAt < CACHE_PRUNE_INTERVAL_MS
    ) {
      return;
    }
    this.lastCachePruneAt = now;
    this.pruneDelayCache(now);
  }

  setUrl(group: string, url: string) {
    debugLog(`[DelayManager] Set test URL, group: ${group}, URL: ${url}`);
    this.urlMap.set(group, url);
  }

  getUrl(group: string) {
    const ui = this.urlMap.get(group)?.trim();
    if (ui) {
      debugLog(`[DelayManager] Using UI test URL, group: ${group}, URL: ${ui}`);
      return ui;
    }
    const fromTopo = this.topoGroups
      ?.find((g) => g.name === group)
      ?.testUrl?.trim();
    if (fromTopo) {
      debugLog(
        `[DelayManager] Using configured/core test URL, group: ${group}, URL: ${fromTopo}`,
      );
      return fromTopo;
    }
    debugLog(
      `[DelayManager] Using default test URL, group: ${group}, URL: ${DEFAULT_DELAY_TEST_URL}`,
    );
    return DEFAULT_DELAY_TEST_URL;
  }

  /**
   * 单节点测速：`records[name]` / 出站本身为 selector 时在 `groups` 中取 test-url；
   * 再用当前列表上下文组的有效 URL（与安卓组内对每个 proxy.URLTest 的 URL 链一致）。
   */
  getTestUrlForOutbound(outboundName: string, contextGroup: string): string {
    const recUrl = this.topoRecords?.[outboundName]?.testUrl?.trim();
    if (recUrl) {
      debugLog(
        `[DelayManager] Outbound ${outboundName} uses records.testUrl: ${recUrl}`,
      );
      return recUrl;
    }
    const asGroupUrl = this.topoGroups
      ?.find((g) => g.name === outboundName)
      ?.testUrl?.trim();
    if (asGroupUrl) {
      debugLog(
        `[DelayManager] Outbound ${outboundName} uses policy-group.testUrl: ${asGroupUrl}`,
      );
      return asGroupUrl;
    }
    return this.getUrl(contextGroup);
  }

  setListener(
    name: string,
    group: string,
    listener: (update: DelayUpdate) => void,
  ) {
    const key = listenerSubscriptionKey(group, name);
    this.listenerMap.set(key, listener);
    let subscribers = this.listenerKeysByName.get(name);
    if (!subscribers) {
      subscribers = new Set<string>();
      this.listenerKeysByName.set(name, subscribers);
    }
    subscribers.add(key);
  }

  removeListener(name: string, group: string) {
    const key = listenerSubscriptionKey(group, name);
    this.listenerMap.delete(key);
    const subscribers = this.listenerKeysByName.get(name);
    if (subscribers) {
      subscribers.delete(key);
      if (subscribers.size === 0) {
        this.listenerKeysByName.delete(name);
      }
    }
  }

  setGroupListener(group: string, listener: () => void) {
    this.groupListenerMap.set(group, listener);
  }

  removeGroupListener(group: string) {
    this.groupListenerMap.delete(group);
  }

  setDelay(
    name: string,
    group: string,
    delay: number,
    meta?: {
      elapsed?: number;
      /** 为 true 时不触发全量刷新，仅通知该节点的监听器 */ silentGlobal?: boolean;
    },
  ): DelayUpdate {
    debugLog(
      `[DelayManager] Set delay (shared by outbound name), proxy: ${name}, context group: ${group}, delay: ${delay}`,
    );
    const update: DelayUpdate = {
      delay,
      elapsed: meta?.elapsed,
      updatedAt: Date.now(),
    };

    this.cache.set(name, update);
    this.maybePruneDelayCache();

    const subscribers = this.listenerKeysByName.get(name);
    if (subscribers) {
      for (const lk of subscribers) {
        // 只保留最新一次，避免 rAF 卡住时队列按节点数线性膨胀
        this.pendingItemUpdates.set(lk, [update]);
      }
      this.scheduleItemFlush();
    }

    if (!meta?.silentGlobal && this.bulkSessionDepth === 0) {
      this.scheduleGlobalFlush();
      this.scheduleNotifyAllGroupListeners();
    }

    return update;
  }

  /** `group` 仅为兼容；读缓存与安卓/核心一致，仅按出站名 */
  getDelayUpdate(name: string, _group?: string) {
    let entry = this.cache.get(name);

    if (entry && Date.now() - entry.updatedAt > CACHE_TTL) {
      this.cache.delete(name);
      entry = undefined;
    }

    const update = resolveDelayUpdate(entry, this.topoRecords?.[name]?.history);
    return update ? { ...update } : undefined;
  }

  getDelay(name: string, group: string) {
    const update = this.getDelayUpdate(name, group);
    return update ? update.delay : -1;
  }

  getProxyDelayUpdate(proxy: IProxyItem, group: string) {
    // Provider nodes use the same name-keyed cache as inline nodes. Hide
    // unavailable reads this. Ignoring the cache left only the subscription
    // health check's first batch (default 30) visible until a manual retest.
    return resolveDelayUpdate(
      this.getDelayUpdate(proxy.name, group),
      proxy.history,
    );
  }

  getDelayFix(proxy: IProxyItem, group: string) {
    return this.getProxyDelayUpdate(proxy, group)?.delay ?? -1;
  }

  /// 批量获取一组节点的 getDelayFix 结果，用于过滤/排序时减少重复查 cache
  getDelaysForGroupFix(
    groupName: string,
    proxies: IProxyItem[],
  ): Map<string, number> {
    const map = new Map<string, number>();
    for (const proxy of proxies) {
      map.set(proxy.name, this.getDelayFix(proxy, groupName));
    }
    return map;
  }

  /** 多组测速外层会话：结束时才 hydrate + 刷新代理树 */
  beginBulkDelaySession() {
    this.bulkSessionDepth += 1;
  }

  endBulkDelaySession() {
    this.bulkSessionDepth = Math.max(0, this.bulkSessionDepth - 1);
    if (this.bulkSessionDepth === 0) {
      this.finishBulkDelaySession();
    }
  }

  /** 作废该组仍在进行的 checkListDelay（例如离开链式模式） */
  cancelGroupDelayCheck(group: string) {
    const next = (this.listCheckGenerationByGroup.get(group) ?? 0) + 1;
    this.listCheckGenerationByGroup.set(group, next);
  }

  private bumpGroupCheckGeneration(group: string) {
    const next = (this.listCheckGenerationByGroup.get(group) ?? 0) + 1;
    this.listCheckGenerationByGroup.set(group, next);
    return next;
  }

  private finishBulkDelaySession() {
    void hydrateConnectivityStatsFromDisk();
    this.scheduleGlobalFlush();
    this.scheduleNotifyAllGroupListeners();
  }

  async checkDelay(
    name: string,
    group: string,
    timeout: number,
    options?: CheckDelayOptions,
  ): Promise<DelayUpdate> {
    debugLog(
      `[DelayManager] Starting delay test, proxy: ${name}, group: ${group}, timeout: ${timeout}ms`,
    );

    const silent = options?.silentGlobal ?? false;
    const cancelled = () => options?.isCancelled?.() === true;
    if (cancelled()) {
      return (
        this.getDelayUpdate(name, group) ?? { delay: -1, updatedAt: Date.now() }
      );
    }

    const url = this.getTestUrlForOutbound(name, group);
    const reuseMap = options?.bulkReuseMap;
    const reuseKey = reuseMap ? bulkDelayReuseKey(name) : undefined;

    if (reuseMap != null && reuseKey !== undefined) {
      const cached = reuseMap.get(reuseKey);
      if (canReuseBulkDelay(cached, timeout) && cached) {
        debugLog(
          `[DelayManager] Reusing delay result from the same session, proxy:${name} group:${group} delay:${cached.delay}`,
        );
        return this.setDelay(name, group, cached.delay, {
          elapsed: cached.elapsed,
          silentGlobal: silent,
        });
      }
    }

    this.setDelay(name, group, -2, { silentGlobal: silent });

    let delay = -1;
    let elapsed = 0;
    const startTime = Date.now();

    try {
      debugLog(
        `[DelayManager] Calling delay test API, proxy: ${name}, URL: ${url}`,
      );
      const result = await raceProxyDelayWithTimeout(name, url, timeout);
      if (cancelled()) {
        return (
          this.getDelayUpdate(name, group) ?? {
            delay: -1,
            updatedAt: Date.now(),
          }
        );
      }
      delay = result.delay;
      elapsed = Date.now() - startTime;
      debugLog(
        `[DelayManager] API returned, proxy:${name} group:${group} delay:${delay}ms elapsed:${elapsed}ms timeout:${timeout}ms`,
      );
    } catch (error) {
      console.error(`[DelayManager] Delay test failed, proxy: ${name}`, error);
      delay = 1e6;
      elapsed = Date.now() - startTime;
    }

    if (cancelled()) {
      return (
        this.getDelayUpdate(name, group) ?? { delay: -1, updatedAt: Date.now() }
      );
    }

    const update = this.setDelay(name, group, delay, {
      elapsed,
      silentGlobal: silent,
    });
    if (update.delay !== -2 && this.bulkSessionDepth === 0) {
      void hydrateConnectivityStatsFromDisk();
    }
    if (reuseMap != null && reuseKey !== undefined && update.delay !== -2) {
      reuseMap.set(reuseKey, { ...update, timeoutMs: timeout });
    }
    return update;
  }

  async checkListDelay(
    nameList: string[],
    group: string,
    timeout: number,
    maybeOptions?: number | CheckListDelayOptions,
  ) {
    const options: CheckListDelayOptions =
      typeof maybeOptions === "number"
        ? { concurrency: maybeOptions }
        : (maybeOptions ?? {});
    const concurrency = options.concurrency;
    const bulkReuseMap = options.bulkReuseMap;

    const names = nameList.filter(Boolean);
    // 与 Android 一致：全量测速也走代理页并发设置，不再硬编码 175。
    const actualConcurrency = Math.min(
      concurrency ?? delayCheckConcurrency,
      delayCheckConcurrency,
      names.length,
    );
    debugLog(
      `[DelayManager] Batch test started, group:${group} count:${names.length} concurrency:${actualConcurrency} timeout:${timeout}ms`,
    );
    const startTime = Date.now();
    const gen = this.bumpGroupCheckGeneration(group);
    const isCancelled = () =>
      this.listCheckGenerationByGroup.get(group) !== gen;

    this.beginBulkDelaySession();
    try {
      const pending: string[] = [];
      for (const name of names) {
        const reuseKey = bulkReuseMap ? bulkDelayReuseKey(name) : undefined;
        const cached =
          reuseKey !== undefined ? bulkReuseMap?.get(reuseKey) : undefined;
        if (cached !== undefined && canReuseBulkDelay(cached, timeout)) {
          this.setDelay(name, group, cached.delay, {
            elapsed: cached.elapsed,
            silentGlobal: true,
          });
          options.onNodeSettled?.(name, cached.delay);
        } else {
          this.setDelay(name, group, -2, { silentGlobal: true });
          pending.push(name);
        }
      }

      let index = 0;
      const help = async (): Promise<void> => {
        if (isCancelled()) return;
        const currName = pending[index++];
        if (!currName) return;

        const nodeStart = Date.now();
        try {
          if (index > 1) {
            await new Promise((resolve) =>
              setTimeout(resolve, Math.random() * 200),
            );
            if (isCancelled()) return;
          }

          await this.checkDelay(currName, group, timeout, {
            bulkReuseMap,
            silentGlobal: true,
            isCancelled,
          });
          debugLog(
            `[DelayManager] Single-node API completed, proxy:${currName} elapsed:${Date.now() - nodeStart}ms`,
          );
          if (!isCancelled()) {
            const settled = this.getDelayUpdate(currName, group)?.delay ?? -1;
            options.onNodeSettled?.(currName, settled);
          }
        } catch (error) {
          console.error(
            `[DelayManager] Batch test failed for proxy: ${currName}`,
            error,
          );
          if (!isCancelled()) {
            this.setDelay(currName, group, 1e6, { silentGlobal: true });
            options.onNodeSettled?.(currName, 1e6);
          }
        }

        if (isCancelled()) return;
        return help();
      };

      if (pending.length > 0) {
        const workerCount = Math.min(actualConcurrency, pending.length);
        const promiseList: Promise<void>[] = [];
        for (let i = 0; i < workerCount; i++) {
          promiseList.push(help());
        }
        await Promise.all(promiseList);
      }
      debugLog(
        `[DelayManager] Batch test completed, group:${group} totalElapsed:${Date.now() - startTime}ms nodes:${names.length}`,
      );
    } finally {
      this.endBulkDelaySession();
    }
  }

  /**
   * 批量静默写入后触发一次全局与分组监听刷新（避免每条 setDelay 触发全量防抖风暴）。
   */
  flushAfterBulkSilentWrites() {
    if (this.bulkSessionDepth > 0) return;
    this.scheduleGlobalFlush();
    this.scheduleNotifyAllGroupListeners();
  }

  /** 组级测速开始前将成员标为测试中（-2） */
  markGroupDelayTesting(groupName: string, memberNames: string[]) {
    for (const name of memberNames) {
      if (!name || name === "DIRECT" || name === "REJECT") continue;
      this.setDelay(name, groupName, -2, { silentGlobal: true });
    }
    this.flushAfterBulkSilentWrites();
  }

  /**
   * 将内核组级 URLTest（`GET /group/{name}/delay`，与 Android `healthCheckWithTimeout` 同源）的
   * 结果写入 UI 缓存。未出现在 `delays` 中的成员视为测速失败或超时，按 delay 0 处理。
   */
  applyGroupUrlTestDelays(
    groupName: string,
    memberNames: string[],
    delays: Record<string, number>,
    opts?: { bulkReuseMap?: Map<string, DelayUpdate>; timeout?: number },
  ) {
    for (const name of memberNames) {
      if (!name || name === "DIRECT" || name === "REJECT") continue;
      const raw = delays[name];
      const value = raw != null && Number.isFinite(raw) && raw > 0 ? raw : 0;
      const update = this.setDelay(name, groupName, value, {
        silentGlobal: true,
      });
      opts?.bulkReuseMap?.set(name, {
        ...update,
        ...(opts?.timeout && opts.timeout > 0
          ? { timeoutMs: opts.timeout }
          : {}),
      });
    }
    if (this.bulkSessionDepth === 0) {
      void hydrateConnectivityStatsFromDisk();
    }
    this.flushAfterBulkSilentWrites();
  }

  /**
   * 无有效 bulk 缓存的出站名（不含 DIRECT/REJECT）。
   * 用于「全部测速」等会话：后续组可跳过已在同会话 `bulkReuseMap` 中的叶子。
   */
  listNamesMissingBulkReuse(
    memberNames: string[],
    reuseMap: Map<string, DelayUpdate>,
    timeoutMs?: number,
  ): string[] {
    const out: string[] = [];
    for (const name of memberNames) {
      if (!name || name === "DIRECT" || name === "REJECT") continue;
      const c = reuseMap.get(name);
      if (!canReuseBulkDelay(c, timeoutMs)) {
        out.push(name);
      }
    }
    return out;
  }

  /**
   * 将同会话 bulk 缓存中已有的延迟写入当前组上下文（不发起测速）。
   */
  applyBulkReuseHitsForGroup(
    groupName: string,
    memberNames: string[],
    reuseMap: Map<string, DelayUpdate>,
    timeoutMs?: number,
  ) {
    for (const name of memberNames) {
      if (!name || name === "DIRECT" || name === "REJECT") continue;
      const c = reuseMap.get(name);
      if (!canReuseBulkDelay(c, timeoutMs) || !c) continue;
      this.setDelay(name, groupName, c.delay, {
        elapsed: c.elapsed,
        silentGlobal: true,
      });
      debugLog(
        `[DelayManager] Reusing delay result from the same session, proxy:${name} group:${groupName} delay:${c.delay}`,
      );
    }
    this.flushAfterBulkSilentWrites();
  }

  formatDelay(delay: number, timeout = DEFAULT_GROUP_TIMEOUT_MS) {
    if (delay === -1) return "-";
    if (delay === -2) return "testing";
    if (delay === 0 || (delay >= timeout && delay <= 1e5)) return "T";
    if (delay > 1e5) return "E";
    return `${delay}`;
  }

  formatDelayColor(delay: number, timeout = DEFAULT_GROUP_TIMEOUT_MS) {
    if (delay < 0) return "";
    // T (timeout) 或 E (error) 显示为红色
    if (delay === 0 || (delay >= timeout && delay <= 1e5)) return "error.main";
    if (delay > 1e5) return "error.main";
    // 所有成功的节点（不是 T 或 E）都显示为浅绿色
    return "success.main";
  }
}

/** 经指定出站节点访问自定义 URL 的延迟（不走 Clash 规则路径，强制使用该节点） */
export async function checkProxyDelayForUrl(
  proxyName: string,
  url: string,
  timeout: number,
): Promise<number> {
  try {
    const result = await raceProxyDelayWithTimeout(proxyName, url, timeout);
    return result.delay;
  } catch {
    return 1e6;
  }
}

export default new DelayManager();
