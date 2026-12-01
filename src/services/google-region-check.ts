import YAML from "js-yaml";
import { mutate } from "swr";
import { getProxies } from "tauri-plugin-mihomo-api";

import {
  checkProxyGoogleRegion,
  getProfiles,
  type ProxyGoogleCheckOptions,
  type ProxyGoogleCheckResult,
  readProfileFile,
} from "@/services/cmds";
import {
  buildGoogleNodeAllowlistFromNodes,
  buildGoogleNodeFingerprint,
  saveGoogleNodeAllowlist,
} from "@/services/google-node-allowlist";
import { showNotice } from "@/services/notice-service";
import {
  generateMergedProfile,
  getMergeSourceCandidates,
  isProfileIncludedInMerge,
  loadGroupSubscriptionInclusionMap,
  loadMergeInclusionMap,
} from "@/services/profile-merge";
import {
  buildConnectivityScoreContext,
  extractLeadingFlag,
} from "@/services/proxy-region-sort";

export type NodeGoogleCheckStatus =
  | "pending"
  | "running"
  | "ok"
  | "cn_blocked"
  | "geo_blocked"
  | "inconclusive"
  | "unreachable";

export interface NodeGoogleCheckItem {
  proxyName: string;
  fingerprint: string;
  flag: string;
  subscriptionUid: string;
  subscriptionName: string;
  status: NodeGoogleCheckStatus;
  result?: ProxyGoogleCheckResult;
}

export interface GoogleCheckReport {
  version: 2;
  startedAt: number;
  finishedAt: number | null;
  running: boolean;
  aborted: boolean;
  triggeredBy: "manual" | "scheduled";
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

export interface GoogleCheckConfig {
  url: string;
  fallbackUrl: string;
  crosscheckUrl: string;
  regionRegex: string;
  blockKeywords: string;
  autoCheckEnabled: boolean;
  autoCheckIntervalHours: number;
  autoApplyOnSchedule: boolean;
}

export const GOOGLE_CHECK_REPORT_STORAGE_KEY = "profiles.googleCheckReport";
export const GOOGLE_CHECK_CONFIG_STORAGE_KEY = "profiles.googleCheckConfig";
export const GOOGLE_CHECK_LAST_AUTO_AT_KEY = "profiles.googleCheckLastAutoAt";
export const GOOGLE_CHECK_CONFIG_UPDATED_EVENT = "google-check-config-updated";

export const GOOGLE_AUTO_CHECK_STARTUP_DELAY_MS = 45 * 1000;
export const GOOGLE_AUTO_CHECK_POLL_INTERVAL_MS = 5 * 60 * 1000;
export const GOOGLE_AUTO_CHECK_FAILURE_BACKOFF_MS = 30 * 60 * 1000;

export const DEFAULT_GOOGLE_CHECK_CONFIG: GoogleCheckConfig = {
  url: "https://gemini.google.com/?hl=en",
  fallbackUrl: "https://play.google.com/store/games",
  crosscheckUrl: "https://www.youtube.com/premium",
  regionRegex: "",
  blockKeywords: "",
  autoCheckEnabled: true,
  autoCheckIntervalHours: 24,
  autoApplyOnSchedule: true,
};

export const UNSUPPORTED_GOOGLE_FLAGS = new Set([
  "🇨🇳",
  "🇭🇰",
  "🇲🇴",
  "🇷🇺",
  "🇧🇾",
  "🇮🇷",
  "🇰🇵",
  "🇸🇾",
  "🇨🇺",
  "🇻🇪",
  "🇦🇫",
]);

const INFO_NODE_RE =
  /剩余流量|套餐到期|到期时间|过期时间|距离下次重置|重置流量|更新订阅|最新官网|官方网站|防失联|网址发布|traffic|expire/i;

const PUBLISH_THROTTLE_MS = 150;

let googleCheckReportCache: GoogleCheckReport | null | undefined;
let activeAbortController: AbortController | null = null;

function clampIntervalHours(raw: unknown): number {
  const num = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(num)) {
    return DEFAULT_GOOGLE_CHECK_CONFIG.autoCheckIntervalHours;
  }
  return Math.max(1, Math.min(168, Math.round(num)));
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
  const autoCheckIntervalHours = clampIntervalHours(
    raw?.autoCheckIntervalHours,
  );
  const autoApplyOnSchedule =
    typeof raw?.autoApplyOnSchedule === "boolean"
      ? raw.autoApplyOnSchedule
      : DEFAULT_GOOGLE_CHECK_CONFIG.autoApplyOnSchedule;

  return {
    url,
    fallbackUrl,
    crosscheckUrl,
    regionRegex,
    blockKeywords,
    autoCheckEnabled,
    autoCheckIntervalHours,
    autoApplyOnSchedule,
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

export function loadGoogleCheckConfig(): GoogleCheckConfig {
  if (typeof localStorage === "undefined") {
    return { ...DEFAULT_GOOGLE_CHECK_CONFIG };
  }
  try {
    const raw = localStorage.getItem(GOOGLE_CHECK_CONFIG_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_GOOGLE_CHECK_CONFIG };
    const parsed = JSON.parse(raw) as Partial<GoogleCheckConfig> | null;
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
        JSON.stringify(normalized),
      );
    } catch {
      // ignore storage errors
    }
  }
  dispatchConfigUpdatedEvent();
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
    }
  } catch {
    // ignore storage errors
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
  const intervalMs = clampIntervalHours(params.intervalHours) * 60 * 60 * 1000;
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
        ? "inconclusive"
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
    const flag = extractLeadingFlag(proxyName);
    if (!flag || UNSUPPORTED_GOOGLE_FLAGS.has(flag)) continue;

    const rest = proxyName.slice(flag.length).trimStart();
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
        scoreContext.scoreFor(b.proxyName) - scoreContext.scoreFor(a.proxyName),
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

  const bySub = matchLiveProxiesToSubscriptions(subscriptions, liveProxyNames);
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

  return interleaved;
}

export interface RunGoogleRegionCheckOptions {
  concurrency?: number;
  timeoutMs?: number;
  config?: GoogleCheckConfig;
  onlyRetestFailedOrUntested?: boolean;
  autoApply?: boolean;
  triggeredBy?: "manual" | "scheduled";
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

export async function runGoogleRegionCheck(
  options: RunGoogleRegionCheckOptions = {},
): Promise<GoogleCheckReport> {
  if (activeAbortController) {
    activeAbortController.abort();
  }
  const controller = new AbortController();
  activeAbortController = controller;

  const concurrency = Math.max(1, Math.min(12, options.concurrency ?? 6));
  const timeoutMs = options.timeoutMs ?? 10000;
  const triggeredBy = options.triggeredBy ?? "manual";
  const effectiveConfig = options.config ?? loadGoogleCheckConfig();
  const probeOptions = buildProbeOptionsFromConfig(effectiveConfig, timeoutMs);
  const probeFn = options.probeFn ?? checkProxyGoogleRegion;

  const previousOkByFingerprint = new Map<string, NodeGoogleCheckItem>();
  const previousOkByName = new Map<string, NodeGoogleCheckItem>();
  if (options.onlyRetestFailedOrUntested) {
    const previousReport = getGoogleCheckReport();
    for (const prev of previousReport?.nodes ?? []) {
      if (prev.status !== "ok") continue;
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

  const initialNodes: NodeGoogleCheckItem[] = rawCandidates.map((candidate) => {
    const prevOk = options.onlyRetestFailedOrUntested
      ? ((candidate.fingerprint
          ? previousOkByFingerprint.get(candidate.fingerprint)
          : undefined) ?? previousOkByName.get(candidate.proxyName))
      : undefined;

    if (prevOk) {
      return {
        ...candidate,
        status: "ok",
        result: prevOk.result,
      };
    }

    return {
      ...candidate,
      status: "pending",
    };
  });

  const report: GoogleCheckReport = {
    version: 2,
    startedAt: Date.now(),
    finishedAt: null,
    running: true,
    aborted: false,
    triggeredBy,
    nodes: initialNodes,
  };

  let lastPublishAt = 0;
  const publish = (force = false) => {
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

  publish(true);

  const pendingIndexes = report.nodes
    .map((node, idx) => (node.status === "pending" ? idx : -1))
    .filter((idx) => idx >= 0);

  let cursor = 0;

  const worker = async () => {
    while (!controller.signal.aborted) {
      const currentPos = cursor;
      cursor += 1;
      if (currentPos >= pendingIndexes.length) return;

      const nodeIndex = pendingIndexes[currentPos];
      const node = report.nodes[nodeIndex];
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
          break;
        }
        result = {
          status: "unreachable",
          supported: false,
          error: message,
          latencyMs: 0,
        };
      }

      if (controller.signal.aborted) {
        break;
      }

      node.result = result;
      node.status = result.status;
      publish();
    }
  };

  const workerCount = Math.min(concurrency, Math.max(1, pendingIndexes.length));
  if (pendingIndexes.length > 0) {
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
  }

  if (controller.signal.aborted && !report.error) {
    report.aborted = true;
  }

  for (const node of report.nodes) {
    if (node.status === "pending" || node.status === "running") {
      node.status = "inconclusive";
    }
  }

  report.running = false;
  report.finishedAt = Date.now();
  if (activeAbortController === controller) {
    activeAbortController = null;
  }

  if (!report.aborted && !report.error) {
    saveGoogleCheckLastRunAt(report.finishedAt);

    if (options.autoApply) {
      const okNodes = report.nodes.filter((n) => n.status === "ok");
      if (okNodes.length > 0) {
        saveGoogleNodeAllowlist(buildGoogleNodeAllowlistFromNodes(okNodes));
        await (options.applyMergedProfileFn ?? generateMergedProfile)();
        report.autoApplied = true;
      }
    }
  }

  publish(true);
  return report;
}
