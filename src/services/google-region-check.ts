import { mutate } from "swr";
import { getProxies } from "tauri-plugin-mihomo-api";

import {
  checkProxyGoogleRegion,
  getProfiles,
  type ProxyGoogleCheckResult,
} from "@/services/cmds";
import { showNotice } from "@/services/notice-service";
import {
  filterMergeProfileItems,
  type GroupSubscriptionInclusionMap,
  isPrimaryMergeTarget,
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

export const GOOGLE_CHECK_REPORT_STORAGE_KEY = "profiles.googleCheckReport";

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
    }
  }
  return next;
}

export interface RunGoogleRegionCheckOptions {
  sampleTarget?: number;
  maxAttemptsPerSub?: number;
  concurrency?: number;
  timeoutMs?: number;
  probeFn?: (
    proxyName: string,
    timeoutMs?: number,
  ) => Promise<ProxyGoogleCheckResult>;
  subscriptions?: Array<{ uid: string; name: string }>;
  liveProxyNames?: string[];
}

async function resolveDefaultInputs(): Promise<{
  subscriptions: Array<{ uid: string; name: string }>;
  liveProxyNames: string[];
}> {
  const [freshProfiles, proxyResp] = await Promise.all([
    getProfiles(),
    getProxies(),
  ]);
  const items = filterMergeProfileItems(freshProfiles?.items);
  const mergeInclusion = loadMergeInclusionMap();
  const targetIndex = items.findIndex(isPrimaryMergeTarget);
  const remoteSubs =
    targetIndex >= 0
      ? items
          .slice(targetIndex + 1)
          .filter(
            (item) =>
              item.type === "remote" && mergeInclusion[item.uid] !== false,
          )
      : items.filter(
          (item) =>
            item.type === "remote" && mergeInclusion[item.uid] !== false,
        );

  const subscriptions = remoteSubs.map((item) => ({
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
  const timeoutMs = options.timeoutMs ?? 8000;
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
      let hitBlocked = false;

      for (const candidate of candidates) {
        if (controller.signal.aborted) break;

        let result: ProxyGoogleCheckResult;
        try {
          result = await probeFn(candidate.proxyName, timeoutMs);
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
          item.status = "blocked";
          item.blockedNode = record;
          hitBlocked = true;
          publish();
          break;
        }

        if (result.status === "ok") {
          okCount += 1;
          if (result.region && !item.okRegions.includes(result.region)) {
            item.okRegions.push(result.region);
          }
          publish();
          if (okCount >= sampleTarget) {
            item.status = "ok";
            publish();
            break;
          }
        } else {
          publish();
        }
      }

      if (!hitBlocked && item.status === "running") {
        if (okCount > 0) {
          item.status = "ok";
        } else if (controller.signal.aborted) {
          item.status = "skipped";
        } else {
          item.status = "unreachable";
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
