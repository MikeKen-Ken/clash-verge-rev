import { mutate } from "swr";
import { getProxies } from "tauri-plugin-mihomo-api";

import {
  checkProxyGoogleRegion,
  getProfiles,
  type ProxyGoogleCheckOptions,
  type ProxyGoogleCheckResult,
} from "@/services/cmds";
import { showNotice } from "@/services/notice-service";
import {
  getMergeSourceCandidates,
  type GroupSubscriptionInclusionMap,
  isProfileIncludedInMerge,
  loadMergeInclusionMap,
} from "@/services/profile-merge";
import {
  buildConnectivityScoreContext,
  extractLeadingFlag,
} from "@/services/proxy-region-sort";

export interface NodeGoogleCheckRecord {
  proxyName: string;
  flag: string;
  result: ProxyGoogleCheckResult;
}

export type SubscriptionGoogleCheckStatus =
  | "pending"
  | "running"
  | "ok"
  | "partial"
  | "blocked"
  | "unreachable"
  | "skipped";

export interface SubscriptionGoogleCheckItem {
  uid: string;
  name: string;
  status: SubscriptionGoogleCheckStatus;
  candidateCount: number;
  testedNodes: NodeGoogleCheckRecord[];
  okRegions: string[];
  blockedNodes: NodeGoogleCheckRecord[];
  blockedNode?: NodeGoogleCheckRecord;
}

export interface GoogleCheckReport {
  startedAt: number;
  finishedAt: number | null;
  running: boolean;
  aborted: boolean;
  error?: string;
  items: SubscriptionGoogleCheckItem[];
}

export interface SubscriptionCandidateNode {
  proxyName: string;
  flag: string;
}

export interface GoogleCheckConfig {
  url: string;
  fallbackUrl: string;
  crosscheckUrl: string;
  regionRegex: string;
  blockKeywords: string;
}

export const GOOGLE_CHECK_REPORT_STORAGE_KEY = "profiles.googleCheckReport";
export const GOOGLE_CHECK_CONFIG_STORAGE_KEY = "profiles.googleCheckConfig";

export const DEFAULT_GOOGLE_CHECK_CONFIG: GoogleCheckConfig = {
  url: "https://gemini.google.com/?hl=en",
  fallbackUrl: "https://play.google.com/store/games",
  crosscheckUrl: "https://www.youtube.com/premium",
  regionRegex: "",
  blockKeywords: "",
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

let googleCheckReportCache: GoogleCheckReport | null | undefined;
let activeAbortController: AbortController | null = null;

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

  return {
    url,
    fallbackUrl,
    crosscheckUrl,
    regionRegex,
    blockKeywords,
  };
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
  return defaults;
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

function normalizeCheckItem(
  item: SubscriptionGoogleCheckItem,
): SubscriptionGoogleCheckItem {
  const blockedNodes = Array.isArray(item.blockedNodes)
    ? item.blockedNodes
    : item.blockedNode
      ? [item.blockedNode]
      : [];
  return {
    ...item,
    testedNodes: Array.isArray(item.testedNodes) ? item.testedNodes : [],
    okRegions: Array.isArray(item.okRegions) ? item.okRegions : [],
    blockedNodes,
    blockedNode: item.blockedNode ?? blockedNodes[0],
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
    const parsed = JSON.parse(raw) as GoogleCheckReport | null;
    if (!parsed || !Array.isArray(parsed.items)) {
      googleCheckReportCache = null;
      return null;
    }
    const normalized: GoogleCheckReport = {
      ...parsed,
      running: false,
      finishedAt: parsed.finishedAt ?? parsed.startedAt,
      items: parsed.items.map(normalizeCheckItem),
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

export function cancelGoogleRegionCheck(): void {
  activeAbortController?.abort();
}

export function matchLiveProxiesToSubscriptions(
  subscriptions: Array<{ uid: string; name: string }>,
  liveProxyNames: string[],
): Map<string, SubscriptionCandidateNode[]> {
  const bySub = new Map<string, SubscriptionCandidateNode[]>();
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

    const buckets = new Map<string, SubscriptionCandidateNode[]>();
    for (const node of sorted) {
      const list = buckets.get(node.flag) ?? [];
      list.push(node);
      buckets.set(node.flag, list);
    }

    const stratified: SubscriptionCandidateNode[] = [];
    const queues = Array.from(buckets.values());
    let round = 0;
    let added = true;
    while (added) {
      added = false;
      for (const queue of queues) {
        if (round < queue.length) {
          stratified.push(queue[round]);
          added = true;
        }
      }
      round += 1;
    }

    bySub.set(uid, stratified);
  }

  return bySub;
}

export function buildRecommendedGoogleInclusion(
  report: GoogleCheckReport,
  currentInclusion: GroupSubscriptionInclusionMap,
): Record<string, boolean> {
  const next: Record<string, boolean> = { ...(currentInclusion.Google ?? {}) };
  for (const item of report.items) {
    if (item.status === "blocked") {
      next[item.uid] = false;
    } else if (item.status === "ok") {
      delete next[item.uid];
    }
  }
  return next;
}

export interface RunGoogleRegionCheckOptions {
  sampleTarget?: number;
  maxAttemptsPerSub?: number;
  concurrency?: number;
  timeoutMs?: number;
  config?: GoogleCheckConfig;
  probeFn?: (
    proxyName: string,
    options?: ProxyGoogleCheckOptions,
  ) => Promise<ProxyGoogleCheckResult>;
  subscriptions?: Array<{ uid: string; name: string }>;
  liveProxyNames?: string[];
}

export async function resolveDefaultInputs(): Promise<{
  subscriptions: Array<{ uid: string; name: string }>;
  liveProxyNames: string[];
}> {
  const [freshProfiles, proxyResp] = await Promise.all([
    getProfiles(),
    getProxies(),
  ]);
  const mergeInclusion = loadMergeInclusionMap();
  const { candidates } = getMergeSourceCandidates(freshProfiles?.items);
  const activeSources = candidates.filter((item) =>
    isProfileIncludedInMerge(item, mergeInclusion),
  );

  const subscriptions = activeSources.map((item) => ({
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

  return { subscriptions, liveProxyNames };
}

export async function runGoogleRegionCheck(
  options: RunGoogleRegionCheckOptions = {},
): Promise<GoogleCheckReport> {
  if (activeAbortController) {
    activeAbortController.abort();
  }
  const controller = new AbortController();
  activeAbortController = controller;

  const sampleTarget = options.sampleTarget ?? 3;
  const maxAttemptsPerSub = options.maxAttemptsPerSub ?? 8;
  const concurrency = Math.max(1, options.concurrency ?? 4);
  const timeoutMs = options.timeoutMs ?? 10000;
  const effectiveConfig = options.config ?? loadGoogleCheckConfig();
  const probeOptions = buildProbeOptionsFromConfig(effectiveConfig, timeoutMs);
  const probeFn = options.probeFn ?? checkProxyGoogleRegion;

  const { subscriptions, liveProxyNames } =
    options.subscriptions && options.liveProxyNames
      ? {
          subscriptions: options.subscriptions,
          liveProxyNames: options.liveProxyNames,
        }
      : await resolveDefaultInputs();

  const candidatesBySub = matchLiveProxiesToSubscriptions(
    subscriptions,
    liveProxyNames,
  );

  const report: GoogleCheckReport = {
    startedAt: Date.now(),
    finishedAt: null,
    running: true,
    aborted: false,
    items: subscriptions.map((sub) => {
      const candidates = candidatesBySub.get(sub.uid) ?? [];
      return {
        uid: sub.uid,
        name: sub.name,
        status: candidates.length > 0 ? "pending" : "skipped",
        candidateCount: candidates.length,
        testedNodes: [],
        okRegions: [],
        blockedNodes: [],
      };
    }),
  };

  const publish = () => {
    saveGoogleCheckReport({
      ...report,
      items: report.items.map((item) => ({
        ...item,
        testedNodes: [...item.testedNodes],
        okRegions: [...item.okRegions],
        blockedNodes: [...item.blockedNodes],
      })),
    });
  };

  publish();

  const pendingIndexes = report.items
    .map((item, idx) => (item.status === "pending" ? idx : -1))
    .filter((idx) => idx >= 0);

  let cursor = 0;

  const worker = async () => {
    while (!controller.signal.aborted) {
      const currentPos = cursor;
      cursor += 1;
      if (currentPos >= pendingIndexes.length) return;

      const itemIndex = pendingIndexes[currentPos];
      const item = report.items[itemIndex];
      const candidates = (candidatesBySub.get(item.uid) ?? []).slice(
        0,
        maxAttemptsPerSub,
      );

      item.status = "running";
      publish();

      let okCount = 0;
      let blockedCount = 0;

      for (const candidate of candidates) {
        if (controller.signal.aborted) break;

        let result: ProxyGoogleCheckResult;
        try {
          result = await probeFn(candidate.proxyName, probeOptions);
        } catch (err: any) {
          const message = String(err?.message || err);
          if (message.includes("UNSUPPORTED_MIHOMO_GOOGLE_CHECK")) {
            report.error =
              "当前 Mihomo 内核不支持 /google-check 接口，请更新内核后再试";
            report.aborted = true;
            controller.abort();
            showNotice.error(report.error);
            break;
          }
          result = {
            status: "unreachable",
            supported: false,
            error: message,
            latencyMs: 0,
          };
        }

        const record: NodeGoogleCheckRecord = {
          proxyName: candidate.proxyName,
          flag: candidate.flag,
          result,
        };
        item.testedNodes.push(record);

        if (result.status === "cn_blocked" || result.status === "geo_blocked") {
          blockedCount += 1;
          item.blockedNodes.push(record);
          item.blockedNode ??= record;
        } else if (result.status === "ok") {
          okCount += 1;
          if (result.region && !item.okRegions.includes(result.region)) {
            item.okRegions.push(result.region);
          }
        }

        publish();

        if (okCount + blockedCount >= sampleTarget) {
          break;
        }
      }

      if (item.status === "running") {
        const conclusiveCount = okCount + blockedCount;
        if (conclusiveCount === 0) {
          item.status = controller.signal.aborted ? "skipped" : "unreachable";
        } else if (blockedCount === 0) {
          item.status = "ok";
        } else if (okCount === 0 || blockedCount * 2 >= conclusiveCount) {
          item.status = "blocked";
        } else {
          item.status = "partial";
        }
        publish();
      }
    }
  };

  const workers = Array.from(
    { length: Math.min(concurrency, pendingIndexes.length || 1) },
    () => worker(),
  );
  await Promise.all(workers);

  if (controller.signal.aborted && !report.error) {
    report.aborted = true;
    for (const item of report.items) {
      if (item.status === "pending" || item.status === "running") {
        item.status = "skipped";
      }
    }
  }

  report.running = false;
  report.finishedAt = Date.now();
  if (activeAbortController === controller) {
    activeAbortController = null;
  }
  publish();
  return report;
}
