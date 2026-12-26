import YAML from "js-yaml";
import { mutate } from "swr";
import { getProxies } from "tauri-plugin-mihomo-api";

import {
  checkProxyGoogleRegion,
  getProfiles,
  type ProxyGoogleCheckOptions,
  type ProxyGoogleCheckResult,
  readGoogleCheckDiskState,
  readProfileFile,
  writeGoogleCheckDiskState,
} from "@/services/cmds";
import {
  buildGoogleNodeAllowlistFromNodes,
  buildGoogleNodeFingerprint,
  loadGoogleNodeAllowlist,
  GoogleNodeAllowlist,
  normalizeGoogleNodeAllowlist,
  saveGoogleNodeAllowlist,
  setGoogleNodeAllowlistChangeListener,
} from "@/services/google-node-allowlist";
import { showNotice } from "@/services/notice-service";
import {
  extractExitRegionFlag,
  generateMergedProfile,
  getMergeSourceCandidates,
  isProfileIncludedInMerge,
  isProxyAllowedByRegionRule,
  loadGroupRegionFilterMap,
  loadGroupSubscriptionInclusionMap,
  loadMergeInclusionMap,
  resolveEffectiveGroupRegionRule,
  UNSUPPORTED_GOOGLE_FLAGS,
} from "@/services/profile-merge";
import { buildConnectivityScoreContext } from "@/services/proxy-region-sort";

export { UNSUPPORTED_GOOGLE_FLAGS };

export type NodeGoogleCheckStatus =
  | "pending"
  | "running"
  | "ok"
  | "cn_blocked"
  | "geo_blocked"
  | "inconclusive"
  | "unreachable"
  | "quarantined"
  | "skipped";

export interface NodeGoogleCheckItem {
  proxyName: string;
  fingerprint: string;
  flag: string;
  subscriptionUid: string;
  subscriptionName: string;
  status: NodeGoogleCheckStatus;
  roundsPassed?: number;
  roundsRequired?: number;
  quarantineUntil?: number;
  result?: ProxyGoogleCheckResult;
}

export interface GoogleCheckReport {
  version: 2;
  startedAt: number;
  finishedAt: number | null;
  running: boolean;
  aborted: boolean;
  triggeredBy: "manual" | "scheduled";
  currentRound?: number;
  totalRounds?: number;
  targetCleanCount?: number;
  rescueAttempted?: boolean;
  autoApplied?: boolean;
  error?: string;
  nodes: NodeGoogleCheckItem[];
}

export interface GoogleCandidateNode {
  proxyName: string;
  fingerprint: string;
  flag: string;
  subscriptionUid: string;
  subscriptionName: string;
}

export interface GoogleNodeQuarantineEntry {
  key: string;
  proxyName: string;
  fingerprint: string;
  status: "cn_blocked" | "geo_blocked";
  region?: string;
  reason?: string;
  quarantinedAt: number;
  expiresAt: number;
}

export interface GoogleCheckConfig {
  url: string;
  fallbackUrl: string;
  crosscheckUrl: string;
  regionRegex: string;
  blockKeywords: string;
  autoCheckEnabled: boolean;
  autoCheckIntervalHours: number;
  autoApplyOnSchedule: boolean;
  probesPerNode: number;
  quarantineDays: number;
  concurrency: number;
  targetCleanCount: number;
  minCleanNodes: number;
}

export const GOOGLE_CHECK_REPORT_STORAGE_KEY = "profiles.googleCheckReport";
export const GOOGLE_CHECK_CONFIG_STORAGE_KEY = "profiles.googleCheckConfig";
export const GOOGLE_CHECK_LAST_AUTO_AT_KEY = "profiles.googleCheckLastAutoAt";
export const GOOGLE_NODE_QUARANTINE_STORAGE_KEY =
  "profiles.googleNodeQuarantine";
export const GOOGLE_CHECK_CONFIG_UPDATED_EVENT = "google-check-config-updated";

export const GOOGLE_AUTO_CHECK_STARTUP_DELAY_MS = 45 * 1000;
export const GOOGLE_AUTO_CHECK_POLL_INTERVAL_MS = 5 * 60 * 1000;
export const GOOGLE_AUTO_CHECK_FAILURE_BACKOFF_MS = 30 * 60 * 1000;

const DAY_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_PACING_MS = 250;
export const ANTI_IP_HOP_PACING_MS = 1200;
const DEFAULT_RATE_LIMIT_BACKOFF_MS = 3000;
const PUBLISH_THROTTLE_MS = 150;

export const GOOGLE_CHECK_CONFIG_VERSION = 5;
export const MIN_PROBES_PER_NODE = 1;
export const MAX_PROBES_PER_NODE = 10;
export const MAX_GLOBAL_CONCURRENCY = 16;
export const MAX_PER_SUBSCRIPTION_CONCURRENCY = 2;
const LEGACY_V1_PROBES_PER_NODE = 2;
const LEGACY_V2_PROBES_PER_NODE = 5;
const LEGACY_V1_TARGET_CLEAN_COUNT = 10;
const LEGACY_V3_TARGET_CLEAN_COUNT = 30;
const LEGACY_V4_MIN_CLEAN_NODES = 5;
const LEGACY_V4_CONCURRENCY = 4;

export const DEFAULT_GOOGLE_CHECK_CONFIG: GoogleCheckConfig = {
  url: "https://gemini.google.com/?hl=en",
  fallbackUrl: "https://play.google.com/store/games",
  crosscheckUrl: "https://www.youtube.com/premium",
  regionRegex: "",
  blockKeywords: "",
  autoCheckEnabled: true,
  autoCheckIntervalHours: 6,
  autoApplyOnSchedule: true,
  probesPerNode: 3,
  quarantineDays: 7,
  concurrency: 12,
  targetCleanCount: 0,
  minCleanNodes: 10,
};

export type GoogleCheckPresetId =
  | "google_default"
  | "google_anti_hk"
  | "ai_lightweight";

export interface GoogleCheckPreset {
  id: GoogleCheckPresetId;
  label: string;
  description: string;
  patch: Pick<
    GoogleCheckConfig,
    "url" | "fallbackUrl" | "crosscheckUrl" | "regionRegex" | "blockKeywords"
  >;
}

/**
 * 纯净探测预设（仅写入现有 GoogleCheckConfig 13 个持久化字段，严格兼容 Rust serde 结构）。
 *
 * 与 Go `/google-check` 路由判定逻辑兼容性核验：
 * - `google_default`: Gemini 主测 + Play 回退 + YouTube 交叉校验（内核原生支持）。
 * - `google_anti_hk`: Google Search 反 HK/CN 主测，配合 `regionRegex` 让 `classifyFallbackResponse`
 *   能解析 Gemini 回退页的 ISO-3 地区码（避免回退落入 Play 解析器导致误判 `inconclusive`），
 *   并用 `blockKeywords` 拦截 `www.google.cn` / `www.google.com.hk` 重定向。
 *   注：Go `classifyFallbackResponse` 命中自定义 `regionRegex` 时会提前返回，不会额外校验 Gemini 的
 *   `45631641=false` 标记。
 * - `ai_lightweight`: 选用 `https://chatgpt.com/cdn-cgi/trace` + `(?:^|\n)loc=([A-Z]{2})`（Go RE2 与
 *   JS RegExp 双端兼容），返回 HTTP 200 与 `loc=XX` 地区码，避免普通 OpenAI 200/401 页因缺少地区标记被误判
 *   `inconclusive`；回退 Play 防偶发波动；交叉校验指向 `https://gemini.google.com/?hl=en`（内核交叉校验
 *   阶段仅拦截 `www.google.cn` 与 YT 地区字段，不误报 `inconclusive`/`geo_blocked`，亦不替代 Gemini 地区解析）。
 */
export const GOOGLE_CHECK_PRESETS: readonly GoogleCheckPreset[] = [
  {
    id: "google_default",
    label: "Google 全家桶",
    description: "Gemini + Play + YouTube（默认）",
    patch: {
      url: "https://gemini.google.com/?hl=en",
      fallbackUrl: "https://play.google.com/store/games",
      crosscheckUrl: "https://www.youtube.com/premium",
      regionRegex: "",
      blockKeywords: "",
    },
  },
  {
    id: "google_anti_hk",
    label: "反送中增强",
    description: "Google Search 反 HK + Gemini + YouTube",
    patch: {
      url: "https://www.google.com/search?q=test&hl=en&gl=us",
      fallbackUrl: "https://gemini.google.com/?hl=en",
      crosscheckUrl: "https://www.youtube.com/premium",
      regionRegex: ',2,1,200,"([A-Z]{3})"',
      blockKeywords: "www.google.cn,www.google.com.hk",
    },
  },
  {
    id: "ai_lightweight",
    label: "AI 轻量守护",
    description: "OpenAI 200 轻量探测（trace）+ Gemini 交叉核验",
    patch: {
      url: "https://chatgpt.com/cdn-cgi/trace",
      fallbackUrl: "https://play.google.com/store/games",
      crosscheckUrl: "https://gemini.google.com/?hl=en",
      regionRegex: "(?:^|\\n)loc=([A-Z]{2})",
      blockKeywords: "",
    },
  },
] as const;

export const ANTI_IP_HOP_GUARD_PROFILE = {
  concurrency: 2,
  probesPerNode: 2,
  autoCheckIntervalHours: 12,
} as const satisfies Pick<
  GoogleCheckConfig,
  "concurrency" | "probesPerNode" | "autoCheckIntervalHours"
>;

export function detectGoogleCheckPresetId(
  config: Partial<GoogleCheckConfig> | null | undefined,
): GoogleCheckPresetId | null {
  const normalized = normalizeGoogleCheckConfig(config);
  for (const preset of GOOGLE_CHECK_PRESETS) {
    const p = preset.patch;
    if (
      normalized.url === p.url &&
      normalized.fallbackUrl === p.fallbackUrl &&
      normalized.crosscheckUrl === p.crosscheckUrl &&
      normalized.regionRegex === p.regionRegex &&
      normalized.blockKeywords === p.blockKeywords
    ) {
      return preset.id;
    }
  }
  return null;
}

export function applyAntiIpHopPacing(
  config: GoogleCheckConfig,
): GoogleCheckConfig {
  return normalizeGoogleCheckConfig({
    ...config,
    ...ANTI_IP_HOP_GUARD_PROFILE,
  });
}

export function isAntiIpHopPacingActive(
  config: Partial<GoogleCheckConfig> | null | undefined,
): boolean {
  const normalized = normalizeGoogleCheckConfig(config);
  return (
    normalized.concurrency <= ANTI_IP_HOP_GUARD_PROFILE.concurrency &&
    normalized.probesPerNode <= ANTI_IP_HOP_GUARD_PROFILE.probesPerNode &&
    normalized.autoCheckIntervalHours >=
      ANTI_IP_HOP_GUARD_PROFILE.autoCheckIntervalHours
  );
}

export function computeEffectivePacingMs(
  config: Partial<GoogleCheckConfig> | null | undefined,
): number {
  return isAntiIpHopPacingActive(config)
    ? ANTI_IP_HOP_PACING_MS
    : DEFAULT_PACING_MS;
}

const INFO_NODE_RE =
  /剩余流量|套餐到期|到期时间|过期时间|距离下次重置|重置流量|更新订阅|最新官网|官方网站|防失联|网址发布|traffic|expire/i;

let googleCheckReportCache: GoogleCheckReport | null | undefined;
let activeAbortController: AbortController | null = null;
let suppressDiskMirror = false;

function isTauriRuntime(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof (window as unknown as Record<string, unknown>)
      .__TAURI_INTERNALS__ !== "undefined"
  );
}

function mirrorGoogleCheckStateToDisk(): void {
  if (suppressDiskMirror || !isTauriRuntime()) return;
  const payload: Record<string, unknown> = {
    v: 1,
    updatedAt: Date.now(),
    config: loadGoogleCheckConfig(),
    lastRunAt: loadGoogleCheckLastRunAt() || null,
    quarantine: loadGoogleNodeQuarantine(),
    report: (() => {
      const r = getGoogleCheckReport();
      return r && !r.running ? r : null;
    })(),
    allowlist: loadGoogleNodeAllowlist(),
  };
  void writeGoogleCheckDiskState(payload).catch(() => {
    // best-effort sync
  });
}

setGoogleNodeAllowlistChangeListener(() => {
  mirrorGoogleCheckStateToDisk();
});

export async function hydrateGoogleCheckStateFromDisk(): Promise<void> {
  if (!isTauriRuntime() || typeof localStorage === "undefined") return;
  try {
    const disk = await readGoogleCheckDiskState();
    if (!disk || typeof disk !== "object") {
      mirrorGoogleCheckStateToDisk();
      return;
    }

    let changed = false;
    suppressDiskMirror = true;
    try {
      const hasLocalConfig = Boolean(
        localStorage.getItem(GOOGLE_CHECK_CONFIG_STORAGE_KEY),
      );
      if (!hasLocalConfig && disk.config && typeof disk.config === "object") {
        const normalized = normalizeGoogleCheckConfig(
          disk.config as Partial<GoogleCheckConfig>,
        );
        localStorage.setItem(
          GOOGLE_CHECK_CONFIG_STORAGE_KEY,
          JSON.stringify({
            ...normalized,
            configVersion: GOOGLE_CHECK_CONFIG_VERSION,
          }),
        );
        changed = true;
      }

      const diskLastRunAt =
        typeof disk.lastRunAt === "number" && Number.isFinite(disk.lastRunAt)
          ? disk.lastRunAt
          : 0;
      const localLastRunAt = loadGoogleCheckLastRunAt();
      if (diskLastRunAt > localLastRunAt) {
        localStorage.setItem(
          GOOGLE_CHECK_LAST_AUTO_AT_KEY,
          String(diskLastRunAt),
        );
        changed = true;
      }

      const diskReport = disk.report as
        | Partial<GoogleCheckReport>
        | null
        | undefined;
      const localReport = getGoogleCheckReport();
      const diskFinishedAt =
        diskReport && typeof diskReport.finishedAt === "number"
          ? diskReport.finishedAt
          : 0;
      const localFinishedAt = localReport?.finishedAt ?? 0;
      if (
        diskReport &&
        diskReport.version === 2 &&
        Array.isArray(diskReport.nodes) &&
        diskFinishedAt > localFinishedAt
      ) {
        const normalizedReport: GoogleCheckReport = {
          version: 2,
          startedAt: diskReport.startedAt ?? diskFinishedAt,
          finishedAt: diskFinishedAt,
          running: false,
          aborted: Boolean(diskReport.aborted),
          triggeredBy:
            diskReport.triggeredBy === "scheduled" ? "scheduled" : "manual",
          currentRound: diskReport.currentRound,
          totalRounds: diskReport.totalRounds,
          targetCleanCount: diskReport.targetCleanCount,
          rescueAttempted: diskReport.rescueAttempted,
          autoApplied: diskReport.autoApplied,
          error: diskReport.error,
          nodes: diskReport.nodes.map(normalizeNodeCheckItem),
        };
        googleCheckReportCache = normalizedReport;
        localStorage.setItem(
          GOOGLE_CHECK_REPORT_STORAGE_KEY,
          JSON.stringify(normalizedReport),
        );

        if (disk.quarantine && typeof disk.quarantine === "object") {
          const nowMs = Date.now();
          const active: Record<string, GoogleNodeQuarantineEntry> = {};
          for (const [k, entry] of Object.entries(
            disk.quarantine as Record<string, GoogleNodeQuarantineEntry>,
          )) {
            if (
              entry &&
              typeof entry === "object" &&
              typeof entry.key === "string" &&
              typeof entry.expiresAt === "number" &&
              entry.expiresAt > nowMs &&
              (entry.status === "cn_blocked" || entry.status === "geo_blocked")
            ) {
              active[k] = entry;
            }
          }
          if (Object.keys(active).length === 0) {
            localStorage.removeItem(GOOGLE_NODE_QUARANTINE_STORAGE_KEY);
          } else {
            localStorage.setItem(
              GOOGLE_NODE_QUARANTINE_STORAGE_KEY,
              JSON.stringify(active),
            );
          }
        }
        changed = true;
      }

      const diskAllowlist = normalizeGoogleNodeAllowlist(disk.allowlist);
      const localAllowlist = loadGoogleNodeAllowlist();
      if (
        diskAllowlist &&
        diskAllowlist.updatedAt > (localAllowlist?.updatedAt ?? 0)
      ) {
        saveGoogleNodeAllowlist(diskAllowlist, { skipListener: true });
        changed = true;
      }
    } finally {
      suppressDiskMirror = false;
    }

    if (changed) {
      void mutate("googleCheckReport");
      dispatchConfigUpdatedEvent();
    }
  } catch {
    // best-effort hydration
  }
}

function clampInt(
  raw: unknown,
  fallback: number,
  min: number,
  max: number,
): number {
  const num = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.round(num)));
}

function normalizeGoogleCheckConfig(
  raw: Partial<GoogleCheckConfig> | null | undefined,
): GoogleCheckConfig {
  const url =
    typeof raw?.url === "string" && raw.url.trim().length > 0
      ? raw.url.trim()
      : DEFAULT_GOOGLE_CHECK_CONFIG.url;
  const fallbackUrl =
    typeof raw?.fallbackUrl === "string"
      ? raw.fallbackUrl.trim()
      : DEFAULT_GOOGLE_CHECK_CONFIG.fallbackUrl;
  const crosscheckUrl =
    typeof raw?.crosscheckUrl === "string"
      ? raw.crosscheckUrl.trim()
      : DEFAULT_GOOGLE_CHECK_CONFIG.crosscheckUrl;
  const regionRegex =
    typeof raw?.regionRegex === "string" ? raw.regionRegex.trim() : "";
  const blockKeywords =
    typeof raw?.blockKeywords === "string" ? raw.blockKeywords.trim() : "";
  const autoCheckEnabled =
    typeof raw?.autoCheckEnabled === "boolean"
      ? raw.autoCheckEnabled
      : DEFAULT_GOOGLE_CHECK_CONFIG.autoCheckEnabled;
  const autoCheckIntervalHours = clampInt(
    raw?.autoCheckIntervalHours,
    DEFAULT_GOOGLE_CHECK_CONFIG.autoCheckIntervalHours,
    1,
    168,
  );
  const autoApplyOnSchedule =
    typeof raw?.autoApplyOnSchedule === "boolean"
      ? raw.autoApplyOnSchedule
      : DEFAULT_GOOGLE_CHECK_CONFIG.autoApplyOnSchedule;
  const probesPerNode = clampInt(
    raw?.probesPerNode,
    DEFAULT_GOOGLE_CHECK_CONFIG.probesPerNode,
    MIN_PROBES_PER_NODE,
    MAX_PROBES_PER_NODE,
  );
  const quarantineDays = clampInt(
    raw?.quarantineDays,
    DEFAULT_GOOGLE_CHECK_CONFIG.quarantineDays,
    0,
    30,
  );
  const concurrency = clampInt(
    raw?.concurrency,
    DEFAULT_GOOGLE_CHECK_CONFIG.concurrency,
    1,
    MAX_GLOBAL_CONCURRENCY,
  );
  const targetCleanCount = clampInt(
    raw?.targetCleanCount,
    DEFAULT_GOOGLE_CHECK_CONFIG.targetCleanCount,
    0,
    100,
  );
  const minCleanNodes = clampInt(
    raw?.minCleanNodes,
    DEFAULT_GOOGLE_CHECK_CONFIG.minCleanNodes,
    1,
    50,
  );

  return {
    url,
    fallbackUrl,
    crosscheckUrl,
    regionRegex,
    blockKeywords,
    autoCheckEnabled,
    autoCheckIntervalHours,
    autoApplyOnSchedule,
    probesPerNode,
    quarantineDays,
    concurrency,
    targetCleanCount,
    minCleanNodes,
  };
}

function dispatchConfigUpdatedEvent(): void {
  if (
    typeof window !== "undefined" &&
    typeof window.dispatchEvent === "function" &&
    typeof CustomEvent === "function"
  ) {
    window.dispatchEvent(new CustomEvent(GOOGLE_CHECK_CONFIG_UPDATED_EVENT));
  }
}

type StoredGoogleCheckConfig = Partial<GoogleCheckConfig> & {
  configVersion?: number;
};

export function loadGoogleCheckConfig(): GoogleCheckConfig {
  if (typeof localStorage === "undefined") {
    return { ...DEFAULT_GOOGLE_CHECK_CONFIG };
  }
  try {
    const raw = localStorage.getItem(GOOGLE_CHECK_CONFIG_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_GOOGLE_CHECK_CONFIG };
    const parsed = JSON.parse(raw) as StoredGoogleCheckConfig | null;
    const storedVersion =
      typeof parsed?.configVersion === "number" ? parsed.configVersion : 1;

    if (storedVersion < GOOGLE_CHECK_CONFIG_VERSION) {
      const migratedRaw: Partial<GoogleCheckConfig> = { ...(parsed ?? {}) };
      if (
        (storedVersion < 2 &&
          parsed?.probesPerNode === LEGACY_V1_PROBES_PER_NODE) ||
        (storedVersion < 5 &&
          parsed?.probesPerNode === LEGACY_V2_PROBES_PER_NODE)
      ) {
        migratedRaw.probesPerNode = DEFAULT_GOOGLE_CHECK_CONFIG.probesPerNode;
      }
      if (
        (storedVersion < 3 &&
          parsed?.targetCleanCount === LEGACY_V1_TARGET_CLEAN_COUNT) ||
        (storedVersion < 4 &&
          parsed?.targetCleanCount === LEGACY_V3_TARGET_CLEAN_COUNT)
      ) {
        migratedRaw.targetCleanCount =
          DEFAULT_GOOGLE_CHECK_CONFIG.targetCleanCount;
      }
      if (
        storedVersion < 5 &&
        parsed?.minCleanNodes === LEGACY_V4_MIN_CLEAN_NODES
      ) {
        migratedRaw.minCleanNodes = DEFAULT_GOOGLE_CHECK_CONFIG.minCleanNodes;
      }
      if (storedVersion < 5 && parsed?.concurrency === LEGACY_V4_CONCURRENCY) {
        migratedRaw.concurrency = DEFAULT_GOOGLE_CHECK_CONFIG.concurrency;
      }
      const normalized = normalizeGoogleCheckConfig(migratedRaw);
      try {
        localStorage.setItem(
          GOOGLE_CHECK_CONFIG_STORAGE_KEY,
          JSON.stringify({
            ...normalized,
            configVersion: GOOGLE_CHECK_CONFIG_VERSION,
          }),
        );
      } catch {
        // ignore storage errors
      }
      return normalized;
    }

    return normalizeGoogleCheckConfig(parsed);
  } catch {
    return { ...DEFAULT_GOOGLE_CHECK_CONFIG };
  }
}

export function saveGoogleCheckConfig(
  config: Partial<GoogleCheckConfig>,
): GoogleCheckConfig {
  const current = loadGoogleCheckConfig();
  const normalized = normalizeGoogleCheckConfig({ ...current, ...config });
  if (typeof localStorage !== "undefined") {
    try {
      localStorage.setItem(
        GOOGLE_CHECK_CONFIG_STORAGE_KEY,
        JSON.stringify({
          ...normalized,
          configVersion: GOOGLE_CHECK_CONFIG_VERSION,
        }),
      );
    } catch {
      // ignore storage errors
    }
  }
  dispatchConfigUpdatedEvent();
  mirrorGoogleCheckStateToDisk();
  return normalized;
}

export function resetGoogleCheckConfig(): GoogleCheckConfig {
  const defaults = { ...DEFAULT_GOOGLE_CHECK_CONFIG };
  if (typeof localStorage !== "undefined") {
    try {
      localStorage.removeItem(GOOGLE_CHECK_CONFIG_STORAGE_KEY);
    } catch {
      // ignore storage errors
    }
  }
  dispatchConfigUpdatedEvent();
  mirrorGoogleCheckStateToDisk();
  return defaults;
}

export function loadGoogleCheckLastRunAt(): number {
  if (typeof localStorage === "undefined") return 0;
  try {
    const raw = localStorage.getItem(GOOGLE_CHECK_LAST_AUTO_AT_KEY);
    if (!raw) return 0;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  } catch {
    return 0;
  }
}

export function saveGoogleCheckLastRunAt(ts: number): void {
  if (typeof localStorage === "undefined") return;
  try {
    if (Number.isFinite(ts) && ts > 0) {
      localStorage.setItem(GOOGLE_CHECK_LAST_AUTO_AT_KEY, String(ts));
      mirrorGoogleCheckStateToDisk();
    }
  } catch {
    // ignore storage errors
  }
}

export function loadGoogleNodeQuarantine(
  nowMs = Date.now(),
): Record<string, GoogleNodeQuarantineEntry> {
  if (typeof localStorage === "undefined") return {};
  try {
    const raw = localStorage.getItem(GOOGLE_NODE_QUARANTINE_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<
      string,
      GoogleNodeQuarantineEntry
    > | null;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    const active: Record<string, GoogleNodeQuarantineEntry> = {};
    for (const [key, entry] of Object.entries(parsed)) {
      if (
        entry &&
        typeof entry === "object" &&
        typeof entry.key === "string" &&
        typeof entry.expiresAt === "number" &&
        entry.expiresAt > nowMs &&
        (entry.status === "cn_blocked" || entry.status === "geo_blocked")
      ) {
        active[key] = entry;
      }
    }
    return active;
  } catch {
    return {};
  }
}

export function saveGoogleNodeQuarantine(
  map: Record<string, GoogleNodeQuarantineEntry>,
): void {
  if (typeof localStorage === "undefined") return;
  try {
    if (Object.keys(map).length === 0) {
      localStorage.removeItem(GOOGLE_NODE_QUARANTINE_STORAGE_KEY);
    } else {
      localStorage.setItem(
        GOOGLE_NODE_QUARANTINE_STORAGE_KEY,
        JSON.stringify(map),
      );
    }
    mirrorGoogleCheckStateToDisk();
  } catch {
    // ignore storage errors
  }
}

export function releaseQuarantinedNode(key: string): void {
  const map = loadGoogleNodeQuarantine();
  if (Object.hasOwn(map, key)) {
    delete map[key];
    saveGoogleNodeQuarantine(map);
  }
  const report = getGoogleCheckReport();
  if (report && !report.running) {
    let changed = false;
    const nextNodes = report.nodes.map((node) => {
      if (buildNodeKey(node) === key && node.status === "quarantined") {
        changed = true;
        return {
          ...node,
          status: "skipped" as const,
          quarantineUntil: undefined,
        };
      }
      return node;
    });
    if (changed) {
      saveGoogleCheckReport({ ...report, nodes: nextNodes });
    }
  }
}

export function clearGoogleNodeQuarantine(): void {
  saveGoogleNodeQuarantine({});
  const report = getGoogleCheckReport();
  if (report && !report.running) {
    let changed = false;
    const nextNodes = report.nodes.map((node) => {
      if (node.status === "quarantined") {
        changed = true;
        return {
          ...node,
          status: "skipped" as const,
          quarantineUntil: undefined,
        };
      }
      return node;
    });
    if (changed) {
      saveGoogleCheckReport({ ...report, nodes: nextNodes });
    }
  }
}

export function shouldRunScheduledGoogleCheck(params: {
  enabled: boolean;
  intervalHours: number;
  lastRunAtMs: number;
  lastFailureAtMs: number;
  nowMs: number;
  isRunning: boolean;
}): boolean {
  if (!params.enabled || params.isRunning) {
    return false;
  }
  if (
    params.lastFailureAtMs > 0 &&
    params.nowMs - params.lastFailureAtMs < GOOGLE_AUTO_CHECK_FAILURE_BACKOFF_MS
  ) {
    return false;
  }
  const intervalMs = clampInt(params.intervalHours, 6, 1, 168) * 60 * 60 * 1000;
  if (
    params.lastRunAtMs > 0 &&
    params.nowMs - params.lastRunAtMs < intervalMs
  ) {
    return false;
  }
  return true;
}

export function buildProbeOptionsFromConfig(
  config: GoogleCheckConfig,
  timeoutMs: number,
): ProxyGoogleCheckOptions {
  const normalized = normalizeGoogleCheckConfig(config);
  const options: ProxyGoogleCheckOptions = {
    timeout: timeoutMs,
    url: normalized.url,
    // Keep empty strings so the core explicitly disables fallback/crosscheck when cleared.
    fallbackUrl: normalized.fallbackUrl,
    crosscheckUrl: normalized.crosscheckUrl,
  };
  if (normalized.regionRegex) {
    options.regionRegex = normalized.regionRegex;
  }
  if (normalized.blockKeywords) {
    options.blockKeywords = normalized.blockKeywords;
  }
  return options;
}

function normalizeNodeCheckItem(
  item: NodeGoogleCheckItem,
): NodeGoogleCheckItem {
  return {
    ...item,
    fingerprint: typeof item.fingerprint === "string" ? item.fingerprint : "",
    status:
      item.status === "pending" || item.status === "running"
        ? "skipped"
        : item.status,
  };
}

export function getGoogleCheckReport(): GoogleCheckReport | null {
  if (googleCheckReportCache !== undefined) {
    return googleCheckReportCache;
  }
  if (typeof localStorage === "undefined") {
    googleCheckReportCache = null;
    return null;
  }
  try {
    const raw = localStorage.getItem(GOOGLE_CHECK_REPORT_STORAGE_KEY);
    if (!raw) {
      googleCheckReportCache = null;
      return null;
    }
    const parsed = JSON.parse(raw) as Partial<GoogleCheckReport> | null;
    if (!parsed || parsed.version !== 2 || !Array.isArray(parsed.nodes)) {
      googleCheckReportCache = null;
      return null;
    }
    const normalized: GoogleCheckReport = {
      version: 2,
      startedAt: parsed.startedAt ?? Date.now(),
      finishedAt: parsed.finishedAt ?? parsed.startedAt ?? Date.now(),
      running: false,
      aborted: Boolean(parsed.aborted),
      triggeredBy: parsed.triggeredBy === "scheduled" ? "scheduled" : "manual",
      currentRound: parsed.currentRound,
      totalRounds: parsed.totalRounds,
      targetCleanCount: parsed.targetCleanCount,
      rescueAttempted: parsed.rescueAttempted,
      autoApplied: parsed.autoApplied,
      error: parsed.error,
      nodes: parsed.nodes.map(normalizeNodeCheckItem),
    };
    googleCheckReportCache = normalized;
    return normalized;
  } catch {
    googleCheckReportCache = null;
    return null;
  }
}

export function saveGoogleCheckReport(report: GoogleCheckReport | null): void {
  googleCheckReportCache = report;
  if (typeof localStorage !== "undefined") {
    try {
      if (report) {
        localStorage.setItem(
          GOOGLE_CHECK_REPORT_STORAGE_KEY,
          JSON.stringify(report),
        );
      } else {
        localStorage.removeItem(GOOGLE_CHECK_REPORT_STORAGE_KEY);
      }
    } catch {
      // ignore storage errors
    }
  }
  void mutate("googleCheckReport");
  if (!report || !report.running) {
    mirrorGoogleCheckStateToDisk();
  }
}

export function isGoogleRegionCheckRunning(): boolean {
  return Boolean(activeAbortController);
}

export function cancelGoogleRegionCheck(): void {
  activeAbortController?.abort();
}

export function buildNodeKey(node: {
  proxyName: string;
  fingerprint?: string;
}): string {
  const fp =
    typeof node.fingerprint === "string" ? node.fingerprint.trim() : "";
  return fp || node.proxyName;
}

export function getRecommendedSelectedNodeKeys(
  report: GoogleCheckReport,
): Set<string> {
  const selected = new Set<string>();
  for (const node of report.nodes) {
    if (node.status === "ok") {
      selected.add(buildNodeKey(node));
    }
  }
  return selected;
}

function stripLeadingRegionPrefix(proxyName: string): string {
  const chars = Array.from(proxyName);
  let i = 0;
  let sawFlag = false;
  while (i < chars.length) {
    const ch = chars[i];
    const cp = ch.codePointAt(0) ?? 0;
    const isRegional = cp >= 0x1f1e6 && cp <= 0x1f1ff;
    if (isRegional && i + 1 < chars.length) {
      const nextCp = chars[i + 1].codePointAt(0) ?? 0;
      if (nextCp >= 0x1f1e6 && nextCp <= 0x1f1ff) {
        sawFlag = true;
        i += 2;
        continue;
      }
    }
    if (
      sawFlag &&
      (ch === " " ||
        ch === "\t" ||
        ch === "-" ||
        ch === ">" ||
        ch === "=" ||
        ch === "→" ||
        ch === "➡" ||
        ch === "️" ||
        ch === "/" ||
        ch === "|")
    ) {
      i += 1;
      continue;
    }
    break;
  }
  return chars.slice(i).join("").trimStart();
}

export function matchLiveProxiesToSubscriptions(
  subscriptions: Array<{ uid: string; name: string }>,
  liveProxyNames: string[],
): Map<string, Array<{ proxyName: string; flag: string }>> {
  const bySub = new Map<string, Array<{ proxyName: string; flag: string }>>();
  for (const sub of subscriptions) {
    bySub.set(sub.uid, []);
  }

  const orderedSubs = [...subscriptions]
    .filter((sub) => sub.name.trim().length > 0)
    .sort((a, b) => b.name.trim().length - a.name.trim().length);

  for (const proxyName of liveProxyNames) {
    if (INFO_NODE_RE.test(proxyName)) continue;
    const flag = extractExitRegionFlag(proxyName);
    if (!flag || UNSUPPORTED_GOOGLE_FLAGS.has(flag)) continue;

    const rest = stripLeadingRegionPrefix(proxyName);
    if (!rest) continue;

    for (const sub of orderedSubs) {
      const subName = sub.name.trim();
      if (rest === subName || rest.startsWith(`${subName} `)) {
        bySub.get(sub.uid)?.push({ proxyName, flag });
        break;
      }
    }
  }

  const scoreContext = buildConnectivityScoreContext();
  for (const [uid, nodes] of bySub.entries()) {
    if (nodes.length <= 1) continue;
    const sorted = [...nodes].sort(
      (a, b) =>
        scoreContext.scoreFor(b.proxyName, "Google") -
        scoreContext.scoreFor(a.proxyName, "Google"),
    );
    bySub.set(uid, sorted);
  }

  return bySub;
}

export async function resolveGoogleCandidateNodes(): Promise<
  GoogleCandidateNode[]
> {
  const [freshProfiles, proxyResp] = await Promise.all([
    getProfiles(),
    getProxies(),
  ]);

  const mergeInclusion = loadMergeInclusionMap();
  const groupInclusion = loadGroupSubscriptionInclusionMap();
  const googleGroupRules = groupInclusion.Google ?? {};
  const googleRegionRule = resolveEffectiveGroupRegionRule(
    "Google",
    loadGroupRegionFilterMap(),
  );

  const { targetProfile, candidates } = getMergeSourceCandidates(
    freshProfiles?.items,
  );
  const googleEligibleSubs = candidates.filter(
    (item) =>
      isProfileIncludedInMerge(item, mergeInclusion) &&
      googleGroupRules[item.uid] !== false,
  );

  const subscriptions = googleEligibleSubs.map((item) => ({
    uid: item.uid,
    name: item.name || item.desc || item.uid,
  }));

  const proxyRecord = (proxyResp?.proxies ?? {}) as Record<
    string,
    { all?: string[] }
  >;
  const autoGroup = proxyRecord.Auto ?? proxyRecord["🚀 节点选择"];
  let liveProxyNames: string[];
  if (Array.isArray(autoGroup?.all) && autoGroup.all.length > 0) {
    liveProxyNames = autoGroup.all.filter(
      (name) => name !== "DIRECT" && name !== "REJECT",
    );
  } else {
    liveProxyNames = Object.entries(proxyRecord)
      .filter(
        ([name, value]) =>
          name !== "DIRECT" && name !== "REJECT" && !Array.isArray(value?.all),
      )
      .map(([name]) => name);
  }

  const fingerprintByName = new Map<string, string>();
  const activeProfileUid = freshProfiles?.current || targetProfile?.uid;
  if (activeProfileUid) {
    try {
      const activeRaw = await readProfileFile(activeProfileUid);
      const parsedYaml = YAML.load(activeRaw) as Record<string, any> | null;
      if (Array.isArray(parsedYaml?.proxies)) {
        for (const proxy of parsedYaml.proxies) {
          if (
            proxy &&
            typeof proxy === "object" &&
            typeof proxy.name === "string"
          ) {
            const fp = buildGoogleNodeFingerprint(proxy);
            if (fp) {
              fingerprintByName.set(proxy.name, fp);
            }
          }
        }
      }
    } catch {
      // Best-effort fingerprint lookup; falls back to proxyName when unavailable.
    }
  }

  const rawNodes = matchLiveProxiesToSubscriptions(
    subscriptions,
    liveProxyNames,
  );
  const bySub = new Map<
    string,
    typeof rawNodes extends Map<string, infer V> ? V : never
  >();
  if (googleRegionRule) {
    let matchedCount = 0;
    for (const [uid, nodes] of rawNodes.entries()) {
      const filtered = nodes.filter((node) =>
        isProxyAllowedByRegionRule({ name: node.proxyName }, googleRegionRule),
      );
      matchedCount += filtered.length;
      bySub.set(uid, filtered);
    }
    if (matchedCount === 0) {
      for (const [uid, nodes] of rawNodes.entries()) {
        bySub.set(uid, nodes);
      }
    }
  } else {
    for (const [uid, nodes] of rawNodes.entries()) {
      bySub.set(uid, nodes);
    }
  }
  const subNameMap = new Map(subscriptions.map((s) => [s.uid, s.name]));
  const queues = subscriptions
    .map((sub) => ({
      uid: sub.uid,
      name: subNameMap.get(sub.uid) ?? sub.uid,
      nodes: bySub.get(sub.uid) ?? [],
    }))
    .filter((entry) => entry.nodes.length > 0);

  // Round-robin across subscriptions so concurrent requests spread evenly across providers.
  const interleaved: GoogleCandidateNode[] = [];
  let round = 0;
  let hasMore = true;
  while (hasMore) {
    hasMore = false;
    for (const queue of queues) {
      if (round < queue.nodes.length) {
        const node = queue.nodes[round];
        interleaved.push({
          proxyName: node.proxyName,
          fingerprint: fingerprintByName.get(node.proxyName) ?? "",
          flag: node.flag,
          subscriptionUid: queue.uid,
          subscriptionName: queue.name,
        });
        hasMore = true;
      }
    }
    round += 1;
  }

  // Fallback for imported runtime YAML / custom MergeScript naming when subscription
  // prefix matching yields 0 candidates.
  if (interleaved.length === 0 && liveProxyNames.length > 0) {
    const scoreContext = buildConnectivityScoreContext();
    const fallbackNodes: Array<{ proxyName: string; flag: string }> = [];
    for (const proxyName of liveProxyNames) {
      if (INFO_NODE_RE.test(proxyName)) continue;
      const flag = extractExitRegionFlag(proxyName);
      if (!flag || UNSUPPORTED_GOOGLE_FLAGS.has(flag)) continue;
      fallbackNodes.push({ proxyName, flag });
    }
    const filteredFallback = googleRegionRule
      ? fallbackNodes.filter((node) =>
          isProxyAllowedByRegionRule(
            { name: node.proxyName },
            googleRegionRule,
          ),
        )
      : fallbackNodes;
    const finalFallback =
      filteredFallback.length > 0 ? filteredFallback : fallbackNodes;
    finalFallback.sort(
      (a, b) =>
        scoreContext.scoreFor(b.proxyName, "Google") -
        scoreContext.scoreFor(a.proxyName, "Google"),
    );
    for (const node of finalFallback) {
      interleaved.push({
        proxyName: node.proxyName,
        fingerprint: fingerprintByName.get(node.proxyName) ?? "",
        flag: node.flag,
        subscriptionUid: "__live__",
        subscriptionName: "当前配置",
      });
    }
  }

  return interleaved;
}

export interface RunGoogleRegionCheckOptions {
  concurrency?: number;
  timeoutMs?: number;
  config?: GoogleCheckConfig;
  onlyRetestFailedOrUntested?: boolean;
  autoApply?: boolean;
  triggeredBy?: "manual" | "scheduled";
  pacingMs?: number;
  rateLimitBackoffMs?: number;
  ignoreQuarantine?: boolean;
  nowFn?: () => number;
  probeFn?: (
    proxyName: string,
    options?: ProxyGoogleCheckOptions,
  ) => Promise<ProxyGoogleCheckResult>;
  candidates?: Array<{
    proxyName: string;
    fingerprint?: string;
    flag: string;
    subscriptionUid: string;
    subscriptionName: string;
  }>;
  applyMergedProfileFn?: () => Promise<void>;
}

function isRateLimitResult(result: ProxyGoogleCheckResult): boolean {
  if (result.status !== "inconclusive") return false;
  if (result.httpStatus === 429) return true;
  return /rate limit|captcha|sorry|too many requests/i.test(
    result.reason ?? "",
  );
}

function sameStringSet(a: string[], b: string[]): boolean {
  const setA = new Set(a.map((s) => s.trim()).filter(Boolean));
  const setB = new Set(b.map((s) => s.trim()).filter(Boolean));
  if (setA.size !== setB.size) return false;
  for (const item of setA) {
    if (!setB.has(item)) return false;
  }
  return true;
}

function isSameGoogleNodeAllowlist(
  prev: GoogleNodeAllowlist | null,
  next: GoogleNodeAllowlist,
): boolean {
  if (!prev) return false;
  return (
    prev.enabled === next.enabled &&
    sameStringSet(prev.fingerprints, next.fingerprints) &&
    sameStringSet(prev.names, next.names)
  );
}

export async function runGoogleRegionCheck(
  options: RunGoogleRegionCheckOptions = {},
): Promise<GoogleCheckReport> {
  if (activeAbortController) {
    activeAbortController.abort();
  }
  const controller = new AbortController();
  activeAbortController = controller;

  try {
    const nowFn = options.nowFn ?? Date.now;
    const effectiveConfig = options.config
      ? normalizeGoogleCheckConfig(options.config)
      : loadGoogleCheckConfig();
    const concurrency = clampInt(
      options.concurrency ?? effectiveConfig.concurrency,
      effectiveConfig.concurrency,
      1,
      MAX_GLOBAL_CONCURRENCY,
    );
    const probesPerNode = effectiveConfig.probesPerNode;
    const quarantineDays = effectiveConfig.quarantineDays;
    const targetCleanCount = effectiveConfig.targetCleanCount;
    const minCleanNodes = effectiveConfig.minCleanNodes;
    const pacingMs = Math.max(
      0,
      options.pacingMs ?? computeEffectivePacingMs(effectiveConfig),
    );
    const rateLimitBackoffMs = Math.max(
      0,
      options.rateLimitBackoffMs ?? DEFAULT_RATE_LIMIT_BACKOFF_MS,
    );
    const timeoutMs = options.timeoutMs ?? 8000;
    const triggeredBy = options.triggeredBy ?? "manual";
    const probeOptions = buildProbeOptionsFromConfig(
      effectiveConfig,
      timeoutMs,
    );
    const probeFn = options.probeFn ?? checkProxyGoogleRegion;

    const previousOkByFingerprint = new Map<string, NodeGoogleCheckItem>();
    const previousOkByName = new Map<string, NodeGoogleCheckItem>();
    if (options.onlyRetestFailedOrUntested) {
      const previousReport = getGoogleCheckReport();
      for (const prev of previousReport?.nodes ?? []) {
        if (prev.status !== "ok") continue;
        if ((prev.roundsPassed ?? prev.roundsRequired ?? 1) < probesPerNode) {
          continue;
        }
        if (prev.fingerprint) {
          previousOkByFingerprint.set(prev.fingerprint, prev);
        }
        previousOkByName.set(prev.proxyName, prev);
      }
    }

    const rawCandidates = options.candidates
      ? options.candidates.map((c) => ({
          proxyName: c.proxyName,
          fingerprint: c.fingerprint ?? "",
          flag: c.flag,
          subscriptionUid: c.subscriptionUid,
          subscriptionName: c.subscriptionName,
        }))
      : await resolveGoogleCandidateNodes();

    const isOwnedRun = () =>
      activeAbortController === controller && !controller.signal.aborted;

    if (controller.signal.aborted || activeAbortController !== controller) {
      return {
        version: 2,
        startedAt: nowFn(),
        finishedAt: nowFn(),
        running: false,
        aborted: true,
        triggeredBy,
        currentRound: 0,
        totalRounds: probesPerNode,
        targetCleanCount,
        nodes: [],
      };
    }

    const startNow = nowFn();
    const quarantineMap =
      quarantineDays > 0 && !options.ignoreQuarantine
        ? loadGoogleNodeQuarantine(startNow)
        : {};

    // Persist pruned quarantine map if expired entries were filtered out.
    if (quarantineDays > 0 && !options.ignoreQuarantine) {
      saveGoogleNodeQuarantine(quarantineMap);
    }

    const initialNodes: NodeGoogleCheckItem[] = rawCandidates.map(
      (candidate) => {
        const key = buildNodeKey(candidate);
        const qEntry = quarantineMap[key];
        if (qEntry) {
          return {
            ...candidate,
            status: "quarantined",
            roundsPassed: 0,
            roundsRequired: probesPerNode,
            quarantineUntil: qEntry.expiresAt,
            result: {
              status: qEntry.status,
              supported: false,
              region: qEntry.region,
              reason: qEntry.reason,
              latencyMs: 0,
            },
          };
        }

        const prevOk = options.onlyRetestFailedOrUntested
          ? ((candidate.fingerprint
              ? previousOkByFingerprint.get(candidate.fingerprint)
              : undefined) ?? previousOkByName.get(candidate.proxyName))
          : undefined;

        if (prevOk) {
          return {
            ...candidate,
            status: "ok",
            roundsPassed: prevOk.roundsPassed ?? probesPerNode,
            roundsRequired: probesPerNode,
            result: prevOk.result,
          };
        }

        return {
          ...candidate,
          status: "pending",
          roundsPassed: 0,
          roundsRequired: probesPerNode,
        };
      },
    );

    const report: GoogleCheckReport = {
      version: 2,
      startedAt: startNow,
      finishedAt: null,
      running: true,
      aborted: false,
      triggeredBy,
      currentRound: 1,
      totalRounds: probesPerNode,
      targetCleanCount,
      nodes: initialNodes,
    };

    let lastPublishAt = 0;
    const publish = (force = false) => {
      // Never let a superseded/aborted run overwrite a newer run's report or storage.
      if (activeAbortController !== controller) {
        return;
      }
      const now = Date.now();
      if (!force && now - lastPublishAt < PUBLISH_THROTTLE_MS) {
        return;
      }
      lastPublishAt = now;
      saveGoogleCheckReport({
        ...report,
        nodes: report.nodes.map((node) => ({ ...node })),
      });
    };

    // Deduplicate by non-empty fingerprint so identical exit configs are probed once.
    const dedupKeyOf = (idx: number): string => {
      const fp = report.nodes[idx].fingerprint;
      return fp ? `fp:${fp}` : `idx:${idx}`;
    };
    const repByDedupKey = new Map<string, number>();
    const siblingsByRep = new Map<number, number[]>();
    const allRepIndexes: number[] = [];

    for (let i = 0; i < report.nodes.length; i++) {
      const dKey = dedupKeyOf(i);
      const existingRep = repByDedupKey.get(dKey);
      if (existingRep === undefined) {
        repByDedupKey.set(dKey, i);
        siblingsByRep.set(i, []);
        allRepIndexes.push(i);
      } else {
        siblingsByRep.get(existingRep)?.push(i);
      }
    }

    const mirrorRepToSiblings = (repIdx: number) => {
      const rep = report.nodes[repIdx];
      const siblings = siblingsByRep.get(repIdx);
      if (!siblings || siblings.length === 0) return;
      for (const sibIdx of siblings) {
        const sib = report.nodes[sibIdx];
        sib.status = rep.status;
        sib.result = rep.result;
        sib.roundsPassed = rep.roundsPassed;
        sib.roundsRequired = rep.roundsRequired;
        sib.quarantineUntil = rep.quarantineUntil;
      }
    };

    const countUniqueOk = (): number => {
      let count = 0;
      for (const repIdx of allRepIndexes) {
        if (report.nodes[repIdx].status === "ok") {
          count += 1;
        }
      }
      return count;
    };

    publish(true);

    const activeSubCounts = new Map<string, number>();
    const subNextAllowedAt = new Map<string, number>();
    const releaseSub = (subUid: string) => {
      const nextCount = (activeSubCounts.get(subUid) ?? 0) - 1;
      if (nextCount > 0) {
        activeSubCounts.set(subUid, nextCount);
      } else {
        activeSubCounts.delete(subUid);
      }
    };

    const runSingleRound = async (
      repIndexes: number[],
      stopAtUniqueOk: number,
    ): Promise<void> => {
      const queue = [...repIndexes];
      if (queue.length === 0) return;

      const wakeWaiters = new Set<() => void>();
      const notifyWaiters = () => {
        if (wakeWaiters.size === 0) return;
        const pending = Array.from(wakeWaiters);
        wakeWaiters.clear();
        for (const fn of pending) {
          fn();
        }
      };
      const waitBriefly = (ms: number) =>
        new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            wakeWaiters.delete(done);
            resolve();
          }, ms);
          const done = () => {
            clearTimeout(timer);
            wakeWaiters.delete(done);
            resolve();
          };
          wakeWaiters.add(done);
        });

      const worker = async () => {
        while (!controller.signal.aborted) {
          if (stopAtUniqueOk > 0 && countUniqueOk() >= stopAtUniqueOk) {
            return;
          }

          const now = nowFn();
          let pickedPos = -1;
          let soonestWait = Infinity;

          for (let i = 0; i < queue.length; i++) {
            const idx = queue[i];
            const subUid = report.nodes[idx].subscriptionUid;
            if (
              (activeSubCounts.get(subUid) ?? 0) >=
              MAX_PER_SUBSCRIPTION_CONCURRENCY
            ) {
              continue;
            }
            const allowedAt = subNextAllowedAt.get(subUid) ?? 0;
            if (allowedAt <= now) {
              pickedPos = i;
              break;
            }
            soonestWait = Math.min(soonestWait, allowedAt - now);
          }

          if (pickedPos === -1) {
            if (queue.length === 0) {
              return;
            }
            const waitMs =
              soonestWait < Infinity
                ? Math.max(1, Math.min(25, soonestWait))
                : 15;
            await waitBriefly(waitMs);
            continue;
          }

          const [repIdx] = queue.splice(pickedPos, 1);
          const node = report.nodes[repIdx];
          const subUid = node.subscriptionUid;
          activeSubCounts.set(subUid, (activeSubCounts.get(subUid) ?? 0) + 1);
          if (pacingMs > 0) {
            subNextAllowedAt.set(
              subUid,
              Math.max(subNextAllowedAt.get(subUid) ?? 0, now + pacingMs),
            );
          }
          node.status = "running";
          publish();

          let result: ProxyGoogleCheckResult;
          try {
            result = await probeFn(node.proxyName, probeOptions);
          } catch (err: any) {
            const message = String(err?.message || err);
            if (message.includes("UNSUPPORTED_MIHOMO_GOOGLE_CHECK")) {
              report.error =
                "当前 Mihomo 内核不支持 /google-check 接口，请更新内核后再试";
              report.aborted = true;
              controller.abort();
              if (triggeredBy === "manual") {
                showNotice.error(report.error);
              }
              releaseSub(subUid);
              notifyWaiters();
              return;
            }
            result = {
              status: "unreachable",
              supported: false,
              error: message,
              latencyMs: 0,
            };
          }

          const finishNow = nowFn();
          const cooldownMs = isRateLimitResult(result)
            ? rateLimitBackoffMs
            : pacingMs;
          subNextAllowedAt.set(
            subUid,
            Math.max(subNextAllowedAt.get(subUid) ?? 0, finishNow + cooldownMs),
          );
          releaseSub(subUid);

          if (controller.signal.aborted) {
            if (node.status === "running") {
              node.status = "skipped";
              mirrorRepToSiblings(repIdx);
            }
            notifyWaiters();
            return;
          }

          node.result = result;
          if (result.status === "ok") {
            node.roundsPassed = (node.roundsPassed ?? 0) + 1;
            if (node.roundsPassed >= probesPerNode) {
              node.status = "ok";
              delete node.quarantineUntil;
              const nodeKey = buildNodeKey(node);
              if (Object.hasOwn(quarantineMap, nodeKey)) {
                delete quarantineMap[nodeKey];
                saveGoogleNodeQuarantine(quarantineMap);
              }
            } else {
              node.status = "pending";
            }
          } else if (
            result.status === "cn_blocked" ||
            result.status === "geo_blocked"
          ) {
            node.status = result.status;
            if (quarantineDays > 0) {
              const nodeKey = buildNodeKey(node);
              const expiresAt = finishNow + quarantineDays * DAY_MS;
              quarantineMap[nodeKey] = {
                key: nodeKey,
                proxyName: node.proxyName,
                fingerprint: node.fingerprint,
                status: result.status,
                region: result.region,
                reason: result.reason,
                quarantinedAt: finishNow,
                expiresAt,
              };
              if (isOwnedRun()) {
                saveGoogleNodeQuarantine(quarantineMap);
              }
              node.quarantineUntil = expiresAt;
            }
          } else {
            node.status = result.status;
          }

          mirrorRepToSiblings(repIdx);
          publish();
          notifyWaiters();
        }
      };

      const workerCount = Math.min(concurrency, queue.length);
      await Promise.all(Array.from({ length: workerCount }, () => worker()));
    };

    const runWaveMultiRound = async (
      repQueue: number[],
      stopTarget: number,
    ): Promise<void> => {
      const pendingQueue = [...repQueue];
      while (pendingQueue.length > 0 && !controller.signal.aborted) {
        if (stopTarget > 0 && countUniqueOk() >= stopTarget) {
          break;
        }

        const waveSize =
          stopTarget === 0
            ? pendingQueue.length
            : Math.max(
                Math.ceil((stopTarget - countUniqueOk()) * 1.5),
                concurrency,
              );
        let survivors = pendingQueue.splice(0, waveSize);

        for (let round = 1; round <= probesPerNode; round++) {
          if (
            survivors.length === 0 ||
            controller.signal.aborted ||
            (stopTarget > 0 && countUniqueOk() >= stopTarget)
          ) {
            break;
          }
          report.currentRound = round;
          report.totalRounds = probesPerNode;
          publish(true);

          await runSingleRound(survivors, stopTarget);
          survivors = survivors.filter(
            (idx) => report.nodes[idx].status === "pending",
          );
        }

        // Any survivor left pending because stopTarget was hit mid-wave is unverified.
        for (const idx of survivors) {
          if (report.nodes[idx].status === "pending") {
            report.nodes[idx].status = "skipped";
            mirrorRepToSiblings(idx);
          }
        }
      }
    };

    // Phase 1: Wave multi-round check on non-quarantined pending representatives,
    // prioritized by current Google connectivity score so fast/low-loss nodes are probed first.
    const scoreContext = buildConnectivityScoreContext();
    const initialPendingReps = allRepIndexes
      .filter((idx) => report.nodes[idx].status === "pending")
      .sort((a, b) => {
        const sa = scoreContext.scoreFor(report.nodes[a].proxyName, "Google");
        const sb = scoreContext.scoreFor(report.nodes[b].proxyName, "Google");
        if (sb !== sa) return sb - sa;
        return a - b;
      });
    await runWaveMultiRound(initialPendingReps, targetCleanCount);

    // Mark any unprobed pending nodes (e.g., stopped early after hitting targetCleanCount) as skipped.
    for (const repIdx of allRepIndexes) {
      if (
        report.nodes[repIdx].status === "pending" ||
        report.nodes[repIdx].status === "running"
      ) {
        report.nodes[repIdx].status = "skipped";
        mirrorRepToSiblings(repIdx);
      }
    }

    // Phase 2: Minimum floor rescue — if clean count is below minCleanNodes,
    // re-probe oldest quarantined nodes first until effectiveMin is met or exhausted.
    const effectiveMin =
      targetCleanCount > 0
        ? Math.min(minCleanNodes, targetCleanCount)
        : minCleanNodes;

    if (
      !controller.signal.aborted &&
      !report.error &&
      countUniqueOk() < effectiveMin
    ) {
      const quarantinedReps = allRepIndexes
        .filter((idx) => report.nodes[idx].status === "quarantined")
        .sort((a, b) => {
          const qa =
            quarantineMap[buildNodeKey(report.nodes[a])]?.quarantinedAt ?? 0;
          const qb =
            quarantineMap[buildNodeKey(report.nodes[b])]?.quarantinedAt ?? 0;
          return qa - qb;
        });

      if (quarantinedReps.length > 0) {
        report.rescueAttempted = true;
        const savedQuarantineSnapshot = new Map<
          number,
          {
            quarantineUntil?: number;
            result?: ProxyGoogleCheckResult;
          }
        >();
        for (const repIdx of quarantinedReps) {
          savedQuarantineSnapshot.set(repIdx, {
            quarantineUntil: report.nodes[repIdx].quarantineUntil,
            result: report.nodes[repIdx].result,
          });
          report.nodes[repIdx].status = "pending";
          report.nodes[repIdx].roundsPassed = 0;
          mirrorRepToSiblings(repIdx);
        }

        await runWaveMultiRound(quarantinedReps, effectiveMin);

        // Restore "quarantined" status for any rescue candidate that was not probed
        // (either because effectiveMin was already met or rescue was aborted).
        for (const repIdx of quarantinedReps) {
          const node = report.nodes[repIdx];
          if (
            node.status === "pending" ||
            node.status === "running" ||
            node.status === "skipped"
          ) {
            const snap = savedQuarantineSnapshot.get(repIdx);
            node.status = "quarantined";
            node.quarantineUntil = snap?.quarantineUntil;
            node.result = snap?.result;
            mirrorRepToSiblings(repIdx);
          }
        }
      }
    }

    if (controller.signal.aborted && !report.error) {
      report.aborted = true;
    }

    report.running = false;
    report.finishedAt = nowFn();

    if (
      activeAbortController === controller &&
      !report.aborted &&
      !report.error
    ) {
      saveGoogleCheckLastRunAt(report.finishedAt);

      if (options.autoApply) {
        const okNodes = report.nodes.filter((n) => n.status === "ok");
        if (okNodes.length > 0) {
          const prevAllowlist = loadGoogleNodeAllowlist();
          const nextAllowlist = buildGoogleNodeAllowlistFromNodes(okNodes);
          if (!isSameGoogleNodeAllowlist(prevAllowlist, nextAllowlist)) {
            saveGoogleNodeAllowlist(nextAllowlist);
            await (options.applyMergedProfileFn ?? generateMergedProfile)();
            if (activeAbortController === controller) {
              report.autoApplied = true;
            }
          }
        } else if (triggeredBy === "manual") {
          showNotice.error(
            "本次未检测到通过的节点，已保留原有 Google 组白名单",
          );
        }
      }
    }

    if (activeAbortController === controller) {
      publish(true);
    }
    return report;
  } finally {
    if (activeAbortController === controller) {
      activeAbortController = null;
    }
  }
}
