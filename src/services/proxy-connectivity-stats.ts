/** 节点测速联通统计（localStorage 持久化，最多保留 30 天，惩罚有效延迟 + 指数衰减）
 * 记账以桌面内核 URLTest 写入的 proxy-connectivity-stats.json 为准；前端负责 hydrate 与清空。
 */
import { invoke } from "@tauri-apps/api/core";

import {
  publishConnectivityReset,
  runConnectivityPersistenceTransaction,
  scheduleConnectivityPersistenceSync,
} from "@/services/proxy-connectivity-sync";
import {
  applyCostAdjustment,
  getProxyPricingConfig,
  resolveNodeCostFactor,
  subscribeProxyPricing,
} from "@/services/proxy-pricing";

const STORAGE_KEY = "proxy.connectivityStats";
const STORE_VERSION = 2;

/** 原始按天数据最多保留天数（超过则物理删除） */
export const CONNECTIVITY_RETENTION_DAYS = 30;
/** 指数衰减半衰期（天）：age 天前的数据权重 = 0.5 ^ (age / halfLife) */
export const CONNECTIVITY_DECAY_HALF_LIFE_DAYS = 1.5;
/** 平滑平均有效延迟的虚拟样本数 k */
export const CONNECTIVITY_PRIOR_VIRTUAL_SAMPLES = 12;
/** 全局无实测时的默认先验延迟（ms） */
export const CONNECTIVITY_FALLBACK_DELAY_MS = 400;
/** 先验中位数下限（ms） */
export const CONNECTIVITY_PRIOR_MIN_DELAY_MS = 150;
/** 先验中位数上限（ms） */
export const CONNECTIVITY_PRIOR_MAX_DELAY_MS = 600;
/** 排序分参考延迟（ms）：avg = D0 时 score = 0.5 */
export const CONNECTIVITY_SCORE_REFERENCE_DELAY_MS = 400;
/** 失败按固定惩罚延迟（ms）记账 */
export const CONNECTIVITY_DEFAULT_PENALTY_DELAY_MS = 5000;
/** 抖动样本虚拟数 */
export const CONNECTIVITY_JITTER_VIRTUAL_SAMPLES = 5;
/** 抖动惩罚系数 λ */
export const CONNECTIVITY_JITTER_PENALTY_WEIGHT = 0.5;
/** 抖动标准差截断上限（ms） */
export const CONNECTIVITY_JITTER_MAX_STDDEV_MS = 1000;
/** 近期连败快速降权半衰期（秒）：2 小时 */
export const CONNECTIVITY_RECENT_FAILURE_HALF_LIFE_SECS = 7200;
/** 近期连败快速降权最大生效窗口（秒）：24 小时 */
export const CONNECTIVITY_RECENT_FAILURE_MAX_AGE_SECS = 86400;
/** 每次连续失败的基础惩罚（ms） */
export const CONNECTIVITY_RECENT_FAILURE_PENALTY_PER_STREAK_MS = 600;
/** 近期连败快速降权惩罚上限（ms） */
export const CONNECTIVITY_RECENT_FAILURE_MAX_PENALTY_MS = 3000;
/** 连续失败计数上限 */
export const CONNECTIVITY_MAX_CONSECUTIVE_FAILURES = 20;
/** 单日有效样本上限（防止高频被动探测节点按样本量碾压低频节点） */
export const CONNECTIVITY_MAX_EFFECTIVE_DAILY_TRIALS = 50;
/** 近期失败率惩罚最小有效样本 */
export const CONNECTIVITY_RECENT_FAIL_RATE_MIN_TRIALS = 3;
export const CONNECTIVITY_RECENT_FAIL_RATE_VIRTUAL_SAMPLES = 6;
export const CONNECTIVITY_RECENT_FAIL_RATE_WEIGHT_MS = 3000;
export const CONNECTIVITY_RECENT_FAIL_RATE_MAX_PENALTY_MS = 2500;
/** 被动吞吐估计上限（KB/s） */
export const CONNECTIVITY_THROUGHPUT_MAX_KBPS = 500_000;
/** 被动吞吐样本上限 */
export const CONNECTIVITY_THROUGHPUT_MAX_SAMPLES = 200;
/** 被动吞吐新鲜度半衰期（秒）：2 天 */
export const CONNECTIVITY_THROUGHPUT_HALF_LIFE_SECS = 2 * 86400;
/** 被动吞吐最大保留窗口（秒）：30 天 */
export const CONNECTIVITY_THROUGHPUT_RETENTION_SECS = 30 * 86400;
/** 面板展示分：有效延迟 ≤ 该值记 100 分（ms） */
export const CONNECTIVITY_DISPLAY_SCORE_BEST_DELAY_MS = 50;
/** 面板展示分：指数衰减尺度延迟（ms） */
export const CONNECTIVITY_DISPLAY_SCORE_SCALE_DELAY_MS = 2800;
/** 兼容旧引用：最大测速参考阈值（ms） */
export const CONNECTIVITY_DISPLAY_SCORE_WORST_DELAY_MS = 5000;

const RETENTION_DAYS = CONNECTIVITY_RETENTION_DAYS;
const MS_PER_DAY = 86_400_000;
const MAX_FUTURE_TIMESTAMP_SKEW_SECS = 300;
const DAY_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;

function clampSafeCount(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return Math.min(Math.floor(value), Number.MAX_SAFE_INTEGER);
}

function clampTimestampSecs(value: unknown, nowSec: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return 0;
  }
  const ts = Math.floor(value);
  if (nowSec > 0 && ts > nowSec + MAX_FUTURE_TIMESTAMP_SKEW_SECS) {
    return nowSec;
  }
  return ts;
}

interface DayCounts {
  s: number;
  f: number;
  ds?: number;
  js?: number;
  jd?: number;
  jd2?: number;
}

interface ProxyConnectivityEntry {
  days: Record<string, DayCounts>;
  ls?: number;
  lf?: number;
  cf?: number;
  tp?: number;
  tpn?: number;
  tpt?: number;
}

export type ConnectivityScoreProfile = "default" | "google" | "download";

export function resolveConnectivityScoreProfile(
  groupName?: string,
): ConnectivityScoreProfile {
  const lower = (groupName ?? "").toLowerCase();
  if (lower.includes("download")) return "download";
  if (lower.includes("google")) return "google";
  return "default";
}

interface StatsFileV2 {
  v: number;
  data: Record<string, ProxyConnectivityEntry>;
}

/** @deprecated v1 flat entry */
interface LegacyProxyConnectivityStats {
  success: number;
  failure: number;
}

/** 加权后的测速统计（s=成功次数，f=失败次数，delaySum=有效延迟总和，及抖动/近期连败/被动吞吐元数据） */
export interface ProxyConnectivityStats {
  success: number;
  failure: number;
  delaySum: number;
  recentSuccess?: number;
  recentFailure?: number;
  jitterCount?: number;
  jitterDelaySum?: number;
  jitterDelaySqSum?: number;
  lastSuccessAt?: number;
  lastFailureAt?: number;
  consecutiveFailures?: number;
  throughputKbps?: number;
  throughputSamples?: number;
  throughputUpdatedAt?: number;
}

export interface ConnectivityScoreContext {
  priorDelayMs: number;
  scoreFor: (proxyName: string, groupName?: string) => number;
}

let cachedStore: Record<string, ProxyConnectivityEntry> | null = null;
const connectivityStatsListeners = new Set<() => void>();

function notifyConnectivityStats() {
  connectivityStatsListeners.forEach((listener) => {
    listener();
  });
}

export function subscribeConnectivityStats(listener: () => void): () => void {
  connectivityStatsListeners.add(listener);
  return () => {
    connectivityStatsListeners.delete(listener);
  };
}

function formatDayKey(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function cutoffDayKey(now: Date): string {
  const cutoff = new Date(now);
  cutoff.setDate(cutoff.getDate() - (RETENTION_DAYS - 1));
  return formatDayKey(cutoff);
}

function maxAllowedDayKey(now: Date): string {
  const maxDay = new Date(now);
  maxDay.setDate(maxDay.getDate() + 1);
  return formatDayKey(maxDay);
}

function isValidDayKey(dayKey: string): boolean {
  if (!DAY_KEY_RE.test(dayKey)) return false;
  const [y, m, d] = dayKey.split("-").map(Number);
  const parsed = new Date(y, m - 1, d);
  return (
    parsed.getFullYear() === y &&
    parsed.getMonth() === m - 1 &&
    parsed.getDate() === d
  );
}

function pruneDays(days: Record<string, DayCounts>, now: Date): void {
  const cutoff = cutoffDayKey(now);
  const maxDay = maxAllowedDayKey(now);
  for (const [key, counts] of Object.entries(days)) {
    if (!isValidDayKey(key) || key < cutoff || key > maxDay || !counts) {
      delete days[key];
      continue;
    }
    const s = clampSafeCount(counts.s);
    const f = clampSafeCount(counts.f);
    const ds = clampSafeCount(counts.ds);
    const js = clampSafeCount(counts.js);
    const jd = clampSafeCount(counts.jd);
    const jd2 = clampSafeCount(counts.jd2);
    if (s === 0 && f === 0 && ds === 0 && js === 0 && jd === 0 && jd2 === 0) {
      delete days[key];
      continue;
    }
    if (
      s !== counts.s ||
      f !== counts.f ||
      (ds > 0 && ds !== counts.ds) ||
      (counts.ds !== undefined && ds !== counts.ds) ||
      (counts.js !== undefined && js !== counts.js) ||
      (counts.jd !== undefined && jd !== counts.jd) ||
      (counts.jd2 !== undefined && jd2 !== counts.jd2)
    ) {
      const clean: DayCounts = { s, f };
      if (ds > 0) clean.ds = ds;
      if (js > 0) clean.js = js;
      if (jd > 0) clean.jd = jd;
      if (jd2 > 0) clean.jd2 = jd2;
      days[key] = clean;
    }
  }
}

function dayAgeInDays(dayKey: string, now: Date): number {
  const parts = dayKey.split("-").map(Number);
  if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) {
    return Number.POSITIVE_INFINITY;
  }
  const [y, m, d] = parts;
  const dayStart = new Date(y, m - 1, d);
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  return Math.round((todayStart.getTime() - dayStart.getTime()) / MS_PER_DAY);
}

/** weight = 0.5 ^ (ageDays / halfLife); tolerates -1 day for midnight/timezone skew */
export function connectivityDecayWeight(
  ageDays: number,
  halfLifeDays = CONNECTIVITY_DECAY_HALF_LIFE_DAYS,
): number {
  if (!Number.isFinite(ageDays) || ageDays < -1) return 0;
  if (ageDays >= RETENTION_DAYS) return 0;
  if (ageDays <= 0) return 1;
  if (halfLifeDays <= 0) return 0;
  return 0.5 ** (ageDays / halfLifeDays);
}

function sumWeightedDays(
  days: Record<string, DayCounts>,
  now: Date,
): ProxyConnectivityStats {
  let success = 0;
  let failure = 0;
  let delaySum = 0;
  let recentSuccess = 0;
  let recentFailure = 0;
  let jitterCount = 0;
  let jitterDelaySum = 0;
  let jitterDelaySqSum = 0;
  for (const [day, counts] of Object.entries(days)) {
    if (!counts) continue;
    const age = dayAgeInDays(day, now);
    const weight = connectivityDecayWeight(age);
    if (weight <= 0) continue;
    const s = clampSafeCount(counts.s);
    const f = clampSafeCount(counts.f);
    const ds = clampSafeCount(counts.ds);
    const js = clampSafeCount(counts.js);
    const jd = clampSafeCount(counts.jd);
    const jd2 = clampSafeCount(counts.jd2);
    const trials = s + f;
    const scale =
      trials > CONNECTIVITY_MAX_EFFECTIVE_DAILY_TRIALS
        ? CONNECTIVITY_MAX_EFFECTIVE_DAILY_TRIALS / trials
        : 1;
    const effWeight = scale * weight;
    success += s * effWeight;
    failure += f * effWeight;
    delaySum += ds * effWeight;
    if (age <= 1) {
      const recentWeight = age <= 0 ? 1 : 0.5;
      recentSuccess += s * scale * recentWeight;
      recentFailure += f * scale * recentWeight;
    }
    if (js > 0 && jd2 > 0) {
      jitterCount += js * effWeight;
      jitterDelaySum += jd * effWeight;
      jitterDelaySqSum += jd2 * effWeight;
    }
  }
  return {
    success,
    failure,
    delaySum,
    recentSuccess,
    recentFailure,
    jitterCount,
    jitterDelaySum,
    jitterDelaySqSum,
  };
}

function weightedTrialCount(stats: ProxyConnectivityStats): number {
  return stats.success + stats.failure;
}

function migrateLegacyStore(
  legacy: Record<string, LegacyProxyConnectivityStats>,
): Record<string, ProxyConnectivityEntry> {
  const today = formatDayKey(new Date());
  const next: Record<string, ProxyConnectivityEntry> = {};
  for (const [name, entry] of Object.entries(legacy)) {
    const success = clampSafeCount(entry?.success);
    const failure = clampSafeCount(entry?.failure);
    if (success === 0 && failure === 0) continue;
    next[name] = { days: { [today]: { s: success, f: failure } } };
  }
  return next;
}

function pruneEmptyProxyEntries(
  store: Record<string, ProxyConnectivityEntry>,
  now = new Date(),
): { store: Record<string, ProxyConnectivityEntry>; changed: boolean } {
  let changed = false;
  const nowSec = Math.floor(now.getTime() / 1000);
  const next: Record<string, ProxyConnectivityEntry> = {};
  for (const [name, entry] of Object.entries(store)) {
    if (!entry || typeof entry !== "object") {
      changed = true;
      continue;
    }
    const rawDays =
      entry.days && typeof entry.days === "object" ? entry.days : {};
    const days = { ...rawDays };
    pruneDays(days, now);
    const sanitized = retainEntryMetadata({ days }, entry, nowSec);
    if (Object.keys(days).length === 0 && (sanitized.tp ?? 0) <= 0) {
      changed = true;
      continue;
    }
    const daysChanged =
      !entry.days ||
      Object.keys(days).length !== Object.keys(entry.days).length ||
      Object.keys(days).some((k) => days[k] !== entry.days[k]);
    const metaChanged =
      sanitized.ls !== entry.ls ||
      sanitized.lf !== entry.lf ||
      sanitized.cf !== entry.cf ||
      sanitized.tp !== entry.tp ||
      sanitized.tpn !== entry.tpn ||
      sanitized.tpt !== entry.tpt;
    if (daysChanged || metaChanged) {
      changed = true;
      next[name] = sanitized;
    } else {
      next[name] = entry;
    }
  }
  return { store: next, changed };
}

function retainEntryMetadata(
  entry: ProxyConnectivityEntry,
  source: ProxyConnectivityEntry,
  nowSec = Math.floor(Date.now() / 1000),
): ProxyConnectivityEntry {
  const next: ProxyConnectivityEntry = { ...entry };
  const ls = clampTimestampSecs(source.ls, nowSec);
  const lf = clampTimestampSecs(source.lf, nowSec);
  if (ls > 0) {
    next.ls = ls;
  }
  if (lf > 0) {
    next.lf = lf;
  }
  const cf = clampSafeCount(source.cf);
  if (cf > 0 && ls <= lf) {
    next.cf = Math.min(cf, CONNECTIVITY_MAX_CONSECUTIVE_FAILURES);
  }
  const tp = clampSafeCount(source.tp);
  const tpn = clampSafeCount(source.tpn);
  const tpt = clampTimestampSecs(source.tpt, nowSec);
  if (
    tp > 0 &&
    tpn > 0 &&
    tpt > 0 &&
    nowSec - tpt < CONNECTIVITY_THROUGHPUT_RETENTION_SECS
  ) {
    next.tp = Math.min(tp, CONNECTIVITY_THROUGHPUT_MAX_KBPS);
    next.tpn = Math.min(tpn, CONNECTIVITY_THROUGHPUT_MAX_SAMPLES);
    next.tpt = tpt;
  }
  return next;
}

function loadStore(): Record<string, ProxyConnectivityEntry> {
  if (cachedStore) return cachedStore;
  if (typeof window === "undefined") {
    cachedStore = {};
    return cachedStore;
  }
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) {
      cachedStore = {};
      return cachedStore;
    }
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== "object" || parsed === null) {
      cachedStore = {};
      return cachedStore;
    }
    const maybeV2 = parsed as StatsFileV2;
    const loaded =
      maybeV2.v === STORE_VERSION &&
      maybeV2.data &&
      typeof maybeV2.data === "object"
        ? maybeV2.data
        : migrateLegacyStore(
            parsed as Record<string, LegacyProxyConnectivityStats>,
          );
    const { store, changed } = pruneEmptyProxyEntries(loaded);
    cachedStore = store;
    if (changed || maybeV2.v !== STORE_VERSION) {
      persistStore(cachedStore);
    }
    return cachedStore;
  } catch {
    cachedStore = {};
    return cachedStore;
  }
}

function persistStore(store: Record<string, ProxyConnectivityEntry>) {
  cachedStore = store;
  if (typeof window === "undefined") return;
  try {
    const payload: StatsFileV2 = { v: STORE_VERSION, data: store };
    localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // ignore localStorage failure
  }
}

export function hasStoredConnectivityStats(): boolean {
  return Object.keys(loadStore()).length > 0;
}

let hydrateInFlight: Promise<void> | null = null;
let hydratePending = false;
let lastHydratedRaw: string | null = null;

/**
 * 从数据目录拉取内核写入的联通统计，覆盖 localStorage 缓存。
 * 若磁盘尚无数据而 localStorage 仍有旧账，先把 LS 推到磁盘，避免升级后丢历史。
 */
export async function hydrateConnectivityStatsFromDisk(): Promise<void> {
  if (typeof window === "undefined") return;
  if (hydrateInFlight) {
    hydratePending = true;
    return hydrateInFlight;
  }
  const run = (async () => {
    do {
      hydratePending = false;
      try {
        const raw = await invoke<string>("read_connectivity_stats_file");
        if (raw === lastHydratedRaw && cachedStore !== null) {
          continue;
        }
        const diskStoreRaw = parseStatsPayload(raw);
        const { store: diskStore } = pruneEmptyProxyEntries(diskStoreRaw);
        const diskHasData = Object.keys(diskStore).length > 0;

        if (!diskHasData) {
          const existing = loadStore();
          // An empty file that already has sync metadata is a finished clear-all.
          // Copying localStorage back would restore the counters the wipe removed.
          if (
            Object.keys(existing).length > 0 &&
            !diskCarriesSyncMetadata(raw)
          ) {
            persistStore(existing);
            scheduleConnectivityPersistenceSync();
            continue;
          }
        }

        cachedStore = diskStore;
        lastHydratedRaw = raw;
        const payload: StatsFileV2 = { v: STORE_VERSION, data: diskStore };
        localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
        notifyConnectivityStats();
      } catch {
        // ignore hydrate failure
      }
    } while (hydratePending);
  })().finally(() => {
    hydrateInFlight = null;
  });
  hydrateInFlight = run;
  return run;
}

function diskCarriesSyncMetadata(raw: string): boolean {
  try {
    const parsed = JSON.parse(raw) as { _sync?: unknown };
    return (
      typeof parsed === "object" && parsed !== null && parsed._sync != null
    );
  } catch {
    return false;
  }
}

function parseStatsPayload(
  raw: string | null | undefined,
): Record<string, ProxyConnectivityEntry> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== "object" || parsed === null) return {};
    const maybeV2 = parsed as StatsFileV2;
    if (
      maybeV2.v === STORE_VERSION &&
      maybeV2.data &&
      typeof maybeV2.data === "object"
    ) {
      return maybeV2.data;
    }
    return migrateLegacyStore(
      parsed as Record<string, LegacyProxyConnectivityStats>,
    );
  } catch {
    return {};
  }
}

function sanitizeThroughputMeta(
  entry: ProxyConnectivityEntry,
  nowSec: number,
): {
  throughputKbps: number;
  throughputSamples: number;
  throughputUpdatedAt: number;
} {
  const tp = clampSafeCount(entry.tp);
  const tpn = clampSafeCount(entry.tpn);
  const tpt = clampTimestampSecs(entry.tpt, nowSec);
  if (
    tp <= 0 ||
    tpn <= 0 ||
    tpt <= 0 ||
    nowSec - tpt >= CONNECTIVITY_THROUGHPUT_RETENTION_SECS
  ) {
    return {
      throughputKbps: 0,
      throughputSamples: 0,
      throughputUpdatedAt: 0,
    };
  }
  return {
    throughputKbps: Math.min(tp, CONNECTIVITY_THROUGHPUT_MAX_KBPS),
    throughputSamples: Math.min(tpn, CONNECTIVITY_THROUGHPUT_MAX_SAMPLES),
    throughputUpdatedAt: tpt,
  };
}

export function getConnectivityStats(
  proxyName: string,
): ProxyConnectivityStats {
  if (!proxyName) return { success: 0, failure: 0, delaySum: 0 };
  const store = loadStore();
  const entry = store[proxyName];
  if (!entry) return { success: 0, failure: 0, delaySum: 0 };
  const now = new Date();
  const nowSec = Math.floor(now.getTime() / 1000);
  const weighted = entry.days
    ? sumWeightedDays(entry.days, now)
    : { success: 0, failure: 0, delaySum: 0 };
  const ls = clampTimestampSecs(entry.ls, nowSec);
  const lf = clampTimestampSecs(entry.lf, nowSec);
  const cf =
    ls > lf
      ? 0
      : Math.min(
          clampSafeCount(entry.cf),
          CONNECTIVITY_MAX_CONSECUTIVE_FAILURES,
        );
  const tpMeta = sanitizeThroughputMeta(entry, nowSec);
  return {
    ...weighted,
    lastSuccessAt: ls,
    lastFailureAt: lf,
    consecutiveFailures: cf,
    ...tpMeta,
  };
}

export function getConnectivitySuccessCount(proxyName: string): number {
  return getConnectivityStats(proxyName).success;
}

function collectWeightedStatsFromStore(
  store: Record<string, ProxyConnectivityEntry>,
  now = new Date(),
  allowedNames?: ReadonlySet<string>,
): {
  global: ProxyConnectivityStats;
  byProxy: Record<string, ProxyConnectivityStats>;
} {
  const global = { success: 0, failure: 0, delaySum: 0 };
  const byProxy: Record<string, ProxyConnectivityStats> = {};
  const nowSec = Math.floor(now.getTime() / 1000);

  for (const [name, entry] of Object.entries(store)) {
    if (!entry) continue;
    if (allowedNames && !allowedNames.has(name)) continue;
    const weighted = entry.days
      ? sumWeightedDays(entry.days, now)
      : { success: 0, failure: 0, delaySum: 0 };
    const tpMeta = sanitizeThroughputMeta(entry, nowSec);
    if (
      weighted.success <= 0 &&
      weighted.failure <= 0 &&
      tpMeta.throughputKbps <= 0
    ) {
      continue;
    }
    const ls = clampTimestampSecs(entry.ls, nowSec);
    const lf = clampTimestampSecs(entry.lf, nowSec);
    const cf =
      ls > lf
        ? 0
        : Math.min(
            clampSafeCount(entry.cf),
            CONNECTIVITY_MAX_CONSECUTIVE_FAILURES,
          );
    byProxy[name] = {
      ...weighted,
      lastSuccessAt: ls,
      lastFailureAt: lf,
      consecutiveFailures: cf,
      ...tpMeta,
    };
    global.success += weighted.success;
    global.failure += weighted.failure;
    global.delaySum += weighted.delaySum;
  }

  return { global, byProxy };
}

/** 基于有成功记录的节点有效延迟中位数计算先验，并钳位到 [150, 600] ms */
export function computePriorEffectiveDelayMsFromProxies(
  byProxy: Record<string, ProxyConnectivityStats> | ProxyConnectivityStats[],
): number {
  const list = Array.isArray(byProxy) ? byProxy : Object.values(byProxy);
  const avgs: number[] = [];
  for (const entry of list) {
    if (!entry || entry.success <= 0) continue;
    const trials = weightedTrialCount(entry);
    if (trials <= 0) continue;
    const avg = entry.delaySum / trials;
    if (Number.isFinite(avg) && avg >= 0) {
      avgs.push(avg);
    }
  }
  if (avgs.length === 0) return CONNECTIVITY_FALLBACK_DELAY_MS;
  avgs.sort((a, b) => a - b);
  const mid = Math.floor(avgs.length / 2);
  const median =
    avgs.length % 2 === 1 ? avgs[mid] : (avgs[mid - 1] + avgs[mid]) / 2;
  return Math.min(
    CONNECTIVITY_PRIOR_MAX_DELAY_MS,
    Math.max(CONNECTIVITY_PRIOR_MIN_DELAY_MS, median),
  );
}

/** 全局加权平均有效延迟，无数据时用默认 400ms */
export function computePriorEffectiveDelayMs(
  global: ProxyConnectivityStats = { success: 0, failure: 0, delaySum: 0 },
): number {
  const trials = weightedTrialCount(global);
  if (trials <= 0) return CONNECTIVITY_FALLBACK_DELAY_MS;
  const avg = global.delaySum / trials;
  if (!Number.isFinite(avg) || avg < 0) return CONNECTIVITY_FALLBACK_DELAY_MS;
  return avg;
}

let effectiveDelayCache: {
  store: Record<string, ProxyConnectivityEntry>;
  dayKey: string;
  byProxy: Record<string, ProxyConnectivityStats>;
  priorDelayMs: number;
} | null = null;

if (typeof window !== "undefined") {
  subscribeProxyPricing(() => {
    effectiveDelayCache = null;
    notifyConnectivityStats();
  });
}

function getCachedWeightedSnapshot(now: Date) {
  const store = loadStore();
  const dayKey = formatDayKey(now);
  if (
    !effectiveDelayCache ||
    effectiveDelayCache.store !== store ||
    effectiveDelayCache.dayKey !== dayKey
  ) {
    const { byProxy } = collectWeightedStatsFromStore(store, now);
    effectiveDelayCache = {
      store,
      dayKey,
      byProxy,
      priorDelayMs: computePriorEffectiveDelayMsFromProxies(byProxy),
    };
  }
  return effectiveDelayCache;
}

/** Card number for one node (pure quality effective delay in ms). Null when that node has no samples of its own. */
export function effectiveDelayMsFor(
  proxyName: string,
  groupName?: string,
): number | null {
  if (!proxyName) return null;
  const now = new Date();
  const cache = getCachedWeightedSnapshot(now);
  const stats = cache.byProxy[proxyName];
  if (!stats || (stats.success <= 0 && stats.failure <= 0)) return null;
  const ms = computeSmoothedEffectiveAvgDelay(
    stats,
    cache.priorDelayMs,
    Math.floor(now.getTime() / 1000),
    resolveConnectivityScoreProfile(groupName),
  );
  if (!Number.isFinite(ms) || ms < 0) return null;
  return Math.round(ms);
}

export interface EffectiveNodeScoreDetails {
  score: number;
  qualityScore: number;
  effectiveDelayMs: number;
  costFactor: number;
}

/** Cost-adjusted 0-100 display score + quality breakdown for one node. Null when node has no samples. */
export function effectiveScoreFor(
  proxyName: string,
  groupName?: string,
): EffectiveNodeScoreDetails | null {
  if (!proxyName) return null;
  const now = new Date();
  const cache = getCachedWeightedSnapshot(now);
  const stats = cache.byProxy[proxyName];
  if (!stats || (stats.success <= 0 && stats.failure <= 0)) return null;
  const profile = resolveConnectivityScoreProfile(groupName);
  const qualityDelayMs = computeSmoothedEffectiveAvgDelay(
    stats,
    cache.priorDelayMs,
    Math.floor(now.getTime() / 1000),
    profile,
  );
  if (!Number.isFinite(qualityDelayMs) || qualityDelayMs < 0) return null;
  const pricing = getProxyPricingConfig();
  const costFactor = resolveNodeCostFactor(proxyName, pricing);
  const sortDelayMs = applyCostAdjustment(
    qualityDelayMs,
    costFactor,
    true,
    profile,
    pricing,
  );
  const score = Math.round(computeConnectivityDisplayScore(sortDelayMs));
  const qualityScore = Math.round(
    computeConnectivityDisplayScore(qualityDelayMs),
  );
  return {
    score,
    qualityScore,
    effectiveDelayMs: Math.round(qualityDelayMs),
    costFactor,
  };
}

export function computeJitterPenaltyMs(stats: ProxyConnectivityStats): number {
  const jitterCount = stats.jitterCount ?? 0;
  const jitterDelaySum = stats.jitterDelaySum ?? 0;
  const jitterDelaySqSum = stats.jitterDelaySqSum ?? 0;
  if (jitterCount < 2 || jitterDelaySqSum <= 0) return 0;
  const mean = jitterDelaySum / jitterCount;
  const variance = Math.max(0, jitterDelaySqSum / jitterCount - mean * mean);
  const stddev = Math.sqrt(variance);
  if (!Number.isFinite(stddev)) return 0;
  const clamped = Math.min(CONNECTIVITY_JITTER_MAX_STDDEV_MS, stddev);
  const confidence =
    jitterCount / (jitterCount + CONNECTIVITY_JITTER_VIRTUAL_SAMPLES);
  return CONNECTIVITY_JITTER_PENALTY_WEIGHT * clamped * confidence;
}

export function computeRecentFailurePenaltyMs(
  stats: ProxyConnectivityStats,
  nowSec = Math.floor(Date.now() / 1000),
): number {
  const cf = stats.consecutiveFailures ?? 0;
  const lf = stats.lastFailureAt ?? 0;
  const ls = stats.lastSuccessAt ?? 0;
  if (cf <= 0 || lf <= 0 || ls > lf) return 0;
  const ageSec = Math.max(0, nowSec - lf);
  if (ageSec >= CONNECTIVITY_RECENT_FAILURE_MAX_AGE_SECS) return 0;
  const penalty =
    cf *
    CONNECTIVITY_RECENT_FAILURE_PENALTY_PER_STREAK_MS *
    0.5 ** (ageSec / CONNECTIVITY_RECENT_FAILURE_HALF_LIFE_SECS);
  return Math.min(CONNECTIVITY_RECENT_FAILURE_MAX_PENALTY_MS, penalty);
}

export function computeRecentFailRatePenaltyMs(
  stats: ProxyConnectivityStats,
): number {
  const rs = stats.recentSuccess ?? 0;
  const rf = stats.recentFailure ?? 0;
  const recentTotal = rs + rf;
  if (recentTotal < CONNECTIVITY_RECENT_FAIL_RATE_MIN_TRIALS || rf <= 0) {
    return 0;
  }
  const failRate = rf / recentTotal;
  const conf =
    recentTotal / (recentTotal + CONNECTIVITY_RECENT_FAIL_RATE_VIRTUAL_SAMPLES);
  return Math.min(
    CONNECTIVITY_RECENT_FAIL_RATE_MAX_PENALTY_MS,
    failRate * CONNECTIVITY_RECENT_FAIL_RATE_WEIGHT_MS * conf,
  );
}

export function computeThroughputDeltaMs(
  stats: ProxyConnectivityStats,
  profile: ConnectivityScoreProfile = "default",
  nowSec = Math.floor(Date.now() / 1000),
): number {
  const tp = stats.throughputKbps ?? 0;
  const tpn = stats.throughputSamples ?? 0;
  const tpt = stats.throughputUpdatedAt ?? 0;
  if (tp <= 0 || tpn <= 0 || tpt <= 0) return 0;
  const ageSec = Math.max(0, nowSec - tpt);
  if (ageSec >= CONNECTIVITY_THROUGHPUT_RETENTION_SECS) return 0;
  const freshness = 0.5 ** (ageSec / CONNECTIVITY_THROUGHPUT_HALF_LIFE_SECS);
  const sampleConf = tpn / (tpn + 2);
  const w = freshness * sampleConf;

  if (profile === "download") {
    if (tp < 1024) {
      return 900 * ((1024 - tp) / 1024) * w;
    }
    if (tp >= 4096) {
      const gain = Math.min(1, Math.log2(tp / 4096) / 3.5);
      return -260 * gain * w;
    }
    return 0;
  }
  if (profile === "google") {
    if (tp < 512) {
      return 1600 * ((512 - tp) / 512) * w;
    }
    if (tp >= 768) {
      const bonus = Math.min(1, Math.log2(tp / 768) / 4);
      return -280 * bonus * w;
    }
    return 0;
  }
  if (tp < 512) {
    return 1000 * ((512 - tp) / 512) * w;
  }
  if (tp >= 1024) {
    const bonus = Math.min(1, Math.log2(tp / 1024) / 4);
    return -120 * bonus * w;
  }
  return 0;
}

/** avg = (Wds + k × priorDelay) / (Wn + k) + jitterPenalty + recentFailurePenalty + recentFailRatePenalty + throughputDelta */
export function computeSmoothedEffectiveAvgDelay(
  stats: ProxyConnectivityStats,
  priorDelayMs: number,
  nowSec = Math.floor(Date.now() / 1000),
  profile: ConnectivityScoreProfile = "default",
): number {
  const k = CONNECTIVITY_PRIOR_VIRTUAL_SAMPLES;
  const trials = weightedTrialCount(stats);
  const prior =
    Number.isFinite(priorDelayMs) && priorDelayMs > 0
      ? priorDelayMs
      : CONNECTIVITY_FALLBACK_DELAY_MS;
  const base = (stats.delaySum + k * prior) / (trials + k);
  const total =
    base +
    computeJitterPenaltyMs(stats) +
    computeRecentFailurePenaltyMs(stats, nowSec) +
    computeRecentFailRatePenaltyMs(stats) +
    computeThroughputDeltaMs(stats, profile, nowSec);
  return Math.max(10, total);
}

/** score = 1 / (1 + avg / D0)，越高越靠前 */
export function computeConnectivityScoreFromAvgDelay(
  avgDelayMs: number,
): number {
  if (!Number.isFinite(avgDelayMs) || avgDelayMs < 0) {
    return (
      1 /
      (1 +
        CONNECTIVITY_FALLBACK_DELAY_MS / CONNECTIVITY_SCORE_REFERENCE_DELAY_MS)
    );
  }
  return 1 / (1 + avgDelayMs / CONNECTIVITY_SCORE_REFERENCE_DELAY_MS);
}

/**
 * 面板展示分 0–100，按指数衰减平滑映射有效延迟，高延迟区间仍保持单调区分度。
 */
export function computeConnectivityDisplayScore(avgDelayMs: number): number {
  const best = CONNECTIVITY_DISPLAY_SCORE_BEST_DELAY_MS;
  const scale = CONNECTIVITY_DISPLAY_SCORE_SCALE_DELAY_MS;
  const avg =
    Number.isFinite(avgDelayMs) && avgDelayMs >= 0
      ? avgDelayMs
      : CONNECTIVITY_FALLBACK_DELAY_MS;
  if (avg <= best) return 100;
  return 100 * Math.exp(-(avg - best) / scale);
}

export function computePenalizedDelayConnectivityScore(
  stats: ProxyConnectivityStats,
  priorDelayMs: number,
  nowSec = Math.floor(Date.now() / 1000),
  profile: ConnectivityScoreProfile = "default",
): number {
  const avg = computeSmoothedEffectiveAvgDelay(
    stats,
    priorDelayMs,
    nowSec,
    profile,
  );
  return computeConnectivityScoreFromAvgDelay(avg);
}

/** 一次性构建排序上下文，避免批量排序时重复扫描 store */
export function buildConnectivityScoreContext(): ConnectivityScoreContext {
  const now = new Date();
  const { byProxy } = collectWeightedStatsFromStore(loadStore(), now);
  const priorDelayMs = computePriorEffectiveDelayMsFromProxies(byProxy);
  const nowSec = Math.floor(now.getTime() / 1000);
  const pricing = getProxyPricingConfig();

  return {
    priorDelayMs,
    scoreFor: (proxyName: string, groupName?: string) => {
      const stats = byProxy[proxyName] ?? {
        success: 0,
        failure: 0,
        delaySum: 0,
      };
      const hasSamples = stats.success > 0 || stats.failure > 0;
      const profile = resolveConnectivityScoreProfile(groupName);
      const qualityAvg = computeSmoothedEffectiveAvgDelay(
        stats,
        priorDelayMs,
        nowSec,
        profile,
      );
      const costFactor = resolveNodeCostFactor(proxyName, pricing);
      const sortAvg = applyCostAdjustment(
        qualityAvg,
        costFactor,
        hasSamples,
        profile,
        pricing,
      );
      return computeConnectivityScoreFromAvgDelay(sortAvg);
    },
  };
}

export function getConnectivityBayesianScore(proxyName: string): number {
  return buildConnectivityScoreContext().scoreFor(proxyName);
}

/** 根据测速 delay 累加（成功=真实 delay，失败=timeout 惩罚延迟）
 * @deprecated 桌面记账改由内核 URLTest 写入磁盘；保留空实现以免旧调用报错。
 */
export function recordDelayTestResult(
  _proxyName: string,
  _delay: number,
  _timeout: number,
): void {
  void hydrateConnectivityStatsFromDisk();
}

/** 批量写入组级 URLTest 结果（启动测速、delayGroup 等场景）
 * @deprecated 同 recordDelayTestResult，改为 hydrate 磁盘统计。
 */
export function recordGroupDelayResults(
  _memberNames: string[],
  _delays: Record<string, number>,
  _timeout: number,
): void {
  void hydrateConnectivityStatsFromDisk();
}

/** 一键清空全部节点的测速联通统计（写盘完成后再返回，避免随后 hydrate 读到旧数据） */
export async function clearConnectivityStats(): Promise<void> {
  if (typeof window === "undefined") return;
  await runConnectivityPersistenceTransaction(async () => {
    await publishConnectivityReset();
    cachedStore = {};
    lastHydratedRaw = null;
    try {
      const payload: StatsFileV2 = { v: STORE_VERSION, data: {} };
      localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
    } catch {
      // The native reset is authoritative even if the UI cache cannot persist.
    }
  });
  notifyConnectivityStats();
}

/** 清空单个节点的测速联通统计（写盘完成后再返回） */
export async function clearConnectivityStatsForProxy(
  proxyName: string,
): Promise<void> {
  if (!proxyName) return;
  if (typeof window === "undefined") return;
  let removed = false;
  await runConnectivityPersistenceTransaction(async () => {
    const current = loadStore();
    if (!(proxyName in current)) return;
    await publishConnectivityReset(proxyName);
    // Re-read after awaiting async IPC so concurrent hydrate updates are preserved.
    const latest = { ...loadStore() };
    delete latest[proxyName];
    cachedStore = latest;
    lastHydratedRaw = null;
    removed = true;
    try {
      const payload: StatsFileV2 = { v: STORE_VERSION, data: latest };
      localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
    } catch {
      // The native reset is authoritative even if the UI cache cannot persist.
    }
  });
  if (removed) {
    notifyConnectivityStats();
  }
}

/** 面板列表行：分数 + 质量分 + 成本系数 + 加权成功/失败 + 平滑有效延迟 */
export interface ConnectivityScoreRow {
  name: string;
  score: number;
  qualityScore?: number;
  costFactor?: number;
  weightedSuccess: number;
  weightedFailure: number;
  effectiveAvgDelayMs: number;
  lastSuccessAt?: number;
  hasStats: boolean;
}

/**
 * 按联通分降序列出节点（同分保序）。
 * hasStats=false 时仍给出先验平滑分数，有效延迟供展示用。
 */
export function listConnectivityScoreRows(
  proxyNames: string[],
): ConnectivityScoreRow[] {
  if (proxyNames.length === 0) return [];

  const store = loadStore();
  const now = new Date();
  const nowSec = Math.floor(now.getTime() / 1000);
  // Compute prior across the entire store to match effectiveDelayMsFor & buildConnectivityScoreContext.
  const { byProxy } = collectWeightedStatsFromStore(store, now);
  const priorDelayMs = computePriorEffectiveDelayMsFromProxies(byProxy);
  const pricing = getProxyPricingConfig();

  const keyed = proxyNames.map((name, index) => {
    const stats = byProxy[name] ?? { success: 0, failure: 0, delaySum: 0 };
    const hasStats = stats.success > 0 || stats.failure > 0;
    const effectiveAvgDelayMs = computeSmoothedEffectiveAvgDelay(
      stats,
      priorDelayMs,
      nowSec,
    );
    const pricingActive = pricing.enabled && pricing.sensitivity !== "off";
    const costFactor = pricingActive
      ? resolveNodeCostFactor(name, pricing)
      : 1.0;
    const sortAvgDelayMs = pricingActive
      ? applyCostAdjustment(
          effectiveAvgDelayMs,
          costFactor,
          hasStats,
          "default",
          pricing,
        )
      : effectiveAvgDelayMs;
    const lastSuccessAt = stats.lastSuccessAt;
    return {
      index,
      rankScore: computeConnectivityScoreFromAvgDelay(sortAvgDelayMs),
      row: {
        name,
        score: computeConnectivityDisplayScore(sortAvgDelayMs),
        qualityScore: computeConnectivityDisplayScore(effectiveAvgDelayMs),
        costFactor,
        weightedSuccess: stats.success,
        weightedFailure: stats.failure,
        effectiveAvgDelayMs,
        ...(lastSuccessAt && lastSuccessAt > 0 ? { lastSuccessAt } : {}),
        hasStats,
      } satisfies ConnectivityScoreRow,
    };
  });

  keyed.sort((a, b) => {
    if (a.rankScore !== b.rankScore) return b.rankScore - a.rankScore;
    return a.index - b.index;
  });

  return keyed.map((k) => k.row);
}
