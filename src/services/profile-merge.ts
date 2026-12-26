import YAML from "js-yaml";
import { mutate } from "swr";

import {
  createProfile,
  deleteProfile,
  enhanceProfiles,
  exportRuntimeYamlWebdav,
  getProfiles,
  getVergeConfig,
  patchProfile,
  patchProfilesConfig,
  readProfileFile,
  saveProfileFile,
} from "@/services/cmds";
import {
  type GoogleNodeAllowlist,
  isProxyAllowedByGoogleAllowlist,
  loadGoogleNodeAllowlist,
} from "@/services/google-node-allowlist";
import { showNotice } from "@/services/notice-service";
import { updatePricingFromMerge } from "@/services/proxy-pricing";
import {
  isoCodeToFlag,
  resolveFlag,
  resolveRegionFlag,
  sortProxiesByConnectivity,
} from "@/services/proxy-region-sort";
import {
  GROUP_SUBSCRIPTION_ALL_SENTINEL,
  type GroupRegionFilterMap,
  type GroupRegionFilterRule,
  type GroupSubscriptionInclusionMap,
  normalizeGroupRegionFilter,
  normalizeGroupSubscriptionInclusion,
  readGroupRegionFilterFromStorage,
  readGroupSubscriptionInclusionFromStorage,
  syncGroupRegionFilterToBackupFile,
  syncGroupSubscriptionInclusionToBackupFile,
  writeGroupRegionFilterToStorage,
  writeGroupSubscriptionInclusionToStorage,
} from "@/services/ui-preferences-backup";
import { isHttpsWebdavUrl, isWebdavConfigured } from "@/services/webdav-status";
import { debugLog } from "@/utils/debug";

const TRAFFIC_NODE_REGEX =
  /剩余流量|套餐到期|到期时间|过期时间|距离下次重置|重置流量|更新订阅|最新官网|官方网站|防失联|网址发布|traffic|expire/i;
const LOCAL_BACKUP_DESC = "auto backup before merge";
const LOCAL_BACKUP_NAME_PATTERN = /^Local-backup-\d+$/i;
const LOCAL_BACKUP_KEEP = 2;

export const LOCAL_ALL_MERGE_NAME = "Local-All";
export const LOCAL_ALL_MERGE_DESC = "auto managed all-nodes merge variant";
const MANAGED_RUNTIME_UID = "LRuntimeYaml";
const MANAGED_RUNTIME_DESC = "Managed WebDAV runtime YAML slot";
const MANAGED_RUNTIME_ALL_UID = "LRuntimeYamlAll";
const MANAGED_RUNTIME_ALL_DESC = "Managed WebDAV runtime YAML slot (all nodes)";

export const DOWNLOAD_AUTO_GROUP_NAME = "Download-Auto";
export const DEFAULT_DOWNLOAD_SUB_MARK = "✅";
export const UNSUPPORTED_GOOGLE_FLAG_LIST: readonly string[] = [
  "🇨🇳", // 中国大陆
  "🇭🇰", // 香港
  "🇲🇴", // 澳门
  "🇷🇺", // 俄罗斯
  "🇧🇾", // 白俄罗斯
  "🇮🇷", // 伊朗
  "🇰🇵", // 朝鲜
  "🇸🇾", // 叙利亚
  "🇨🇺", // 古巴
  "🇻🇪", // 委内瑞拉
  "🇦🇫", // 阿富汗
  "🇲🇲", // 缅甸
];
export const UNSUPPORTED_GOOGLE_FLAGS: ReadonlySet<string> = new Set(
  UNSUPPORTED_GOOGLE_FLAG_LIST,
);

export function isUnsupportedGoogleRegionFlag(
  flag: string | null | undefined,
): boolean {
  return Boolean(flag && UNSUPPORTED_GOOGLE_FLAGS.has(flag));
}

export const DEFAULT_GROUP_REGION_FILTERS: Readonly<GroupRegionFilterMap> = {
  [DOWNLOAD_AUTO_GROUP_NAME]: { mode: "exclude", flags: ["🇨🇳"] },
};

export const MERGE_INCLUSION_STORAGE_KEY = "profiles.mergeInclusion";
export const UDP_FILTER_STORAGE_KEY = "profiles.udpFilterEnabled";
export const MERGE_SCRIPT_UID = "MergeScript";
export const MERGE_SOURCE_UID_SYMBOL = Symbol("mergeSourceUid");
export const MERGE_SOURCE_NAME_SYMBOL = Symbol("mergeSourceName");
export const MERGE_RAW_NAME_SYMBOL = Symbol("mergeRawName");
export type {
  GroupRegionFilterMap,
  GroupRegionFilterMode,
  GroupRegionFilterRule,
} from "@/services/ui-preferences-backup";
export type { GroupSubscriptionInclusionMap };
const MERGE_SCRIPT_LOGS_STORAGE_KEY = "profiles.mergeScriptLogs";
const MAX_MERGE_SCRIPT_LOGS = 500;
const PLACEHOLDER_CREDENTIAL_REGEX = /^(?:null|none)$/i;

export function loadGroupSubscriptionInclusionMap(): GroupSubscriptionInclusionMap {
  return readGroupSubscriptionInclusionFromStorage();
}

export async function saveGroupSubscriptionInclusionMap(
  map: GroupSubscriptionInclusionMap,
): Promise<void> {
  const normalized = normalizeGroupSubscriptionInclusion(map);
  writeGroupSubscriptionInclusionToStorage(normalized);
  try {
    await syncGroupSubscriptionInclusionToBackupFile(normalized);
  } catch (err) {
    debugLog(
      "[ProfileMerge] sync group subscription inclusion failed",
      String(err),
    );
  }
}

export function loadGroupRegionFilterMap(): GroupRegionFilterMap {
  return readGroupRegionFilterFromStorage();
}

export async function saveGroupRegionFilterMap(
  map: GroupRegionFilterMap,
): Promise<void> {
  const normalized = normalizeGroupRegionFilter(map);
  writeGroupRegionFilterToStorage(normalized);
  try {
    await syncGroupRegionFilterToBackupFile(normalized);
  } catch (err) {
    debugLog("[ProfileMerge] sync group region filter failed", String(err));
  }
}

const UNSUPPORTED_GOOGLE_TEXT_FALLBACKS: Array<[RegExp, string]> = [
  [
    /香港|\bHong\s*Kong\b|(?:^|[^A-Za-z])HK(?:G|T|BN|IX)?(?:$|[^A-Za-z])/i,
    "🇭🇰",
  ],
  [/澳门|\b(?:Macau|Macao)\b/i, "🇲🇴"],
  [/(?:^|[^A-Za-z/-])MO(?:$|[^A-Za-z])/, "🇲🇴"],
  [
    /中国(?!台湾|台北|高雄|台中|台南|新北|桃园|新竹|基隆|嘉义)|大陆|回国|\b(?:China|Mainland)\b|(?:^|[^A-Za-z])CN(?!2)(?:$|[^A-Za-z])/i,
    "🇨🇳",
  ],
  [
    /俄罗斯|莫斯科|圣彼得堡|克里米亚|\b(?:Russia|Moscow|Crimea)\b|(?:^|[^A-Za-z])RU(?:$|[^A-Za-z])/i,
    "🇷🇺",
  ],
  [/白俄罗斯|明斯克|\b(?:Belarus|Minsk)\b/i, "🇧🇾"],
  [/伊朗|德黑兰|\b(?:Iran|Tehran)\b/i, "🇮🇷"],
  [/朝鲜|北韩|\b(?:North\s*Korea|DPRK)\b/i, "🇰🇵"],
  [/古巴|\bCuba\b/i, "🇨🇺"],
  [/叙利亚|\bSyria\b/i, "🇸🇾"],
  [/委内瑞拉|\bVenezuela\b/i, "🇻🇪"],
  [/阿富汗|\bAfghanistan\b/i, "🇦🇫"],
  [/缅甸|\b(?:Myanmar|Burma)\b/i, "🇲🇲"],
];

/** 提取节点名中的落地地区国旗 emoji（有多个国旗时取最后一个；无国旗时回退关键字/ISO 与不支持地区中英文名识别） */
export function extractExitRegionFlag(proxyName: string): string | null {
  if (typeof proxyName !== "string" || !proxyName) return null;
  let lastFlag: string | null = null;
  for (let i = 0; i < proxyName.length; ) {
    const cp1 = proxyName.codePointAt(i);
    if (cp1 === undefined) break;
    const step1 = cp1 > 0xffff ? 2 : 1;
    if (cp1 >= 0x1f1e6 && cp1 <= 0x1f1ff && i + step1 < proxyName.length) {
      const cp2 = proxyName.codePointAt(i + step1);
      if (cp2 !== undefined && cp2 >= 0x1f1e6 && cp2 <= 0x1f1ff) {
        const step2 = cp2 > 0xffff ? 2 : 1;
        lastFlag = proxyName.slice(i, i + step1 + step2);
        i += step1 + step2;
        continue;
      }
    }
    i += step1;
  }
  if (lastFlag) {
    return lastFlag;
  }
  for (const [re, flag] of UNSUPPORTED_GOOGLE_TEXT_FALLBACKS) {
    if (re.test(proxyName)) {
      return flag;
    }
  }
  return resolveRegionFlag(proxyName) || resolveFlag(proxyName) || null;
}

export function sanitizeGoogleRegionRule(
  rule: GroupRegionFilterRule | null | undefined,
): GroupRegionFilterRule | null {
  if (!rule || rule.mode === "all") return null;
  const flags = rule.flags.filter(
    (flag) => !UNSUPPORTED_GOOGLE_FLAGS.has(flag),
  );
  if (flags.length === 0) return null;
  return { mode: rule.mode, flags };
}

export function resolveEffectiveGroupRegionRule(
  groupName: string,
  regionFilterMap: GroupRegionFilterMap = {},
): GroupRegionFilterRule | null {
  if (Object.prototype.hasOwnProperty.call(regionFilterMap, groupName)) {
    const rule = regionFilterMap[groupName];
    if (groupName === "Google") {
      return sanitizeGoogleRegionRule(rule);
    }
    return rule && rule.mode !== "all" ? rule : null;
  }
  const def = DEFAULT_GROUP_REGION_FILTERS[groupName];
  return def && def.mode !== "all" ? def : null;
}

export function isProxyAllowedByRegionRule(
  proxy: Record<string, any>,
  rule: GroupRegionFilterRule | null,
): boolean {
  if (!rule || rule.mode === "all") return true;
  const flag = extractExitRegionFlag(String(proxy?.name ?? ""));
  if (rule.mode === "allow") {
    return flag !== null && rule.flags.includes(flag);
  }
  if (rule.mode === "exclude") {
    return flag === null || !rule.flags.includes(flag);
  }
  return true;
}

export function filterProxyNamesForGroup(
  groupName: string,
  proxies: Record<string, any>[],
  groupInclusion: GroupSubscriptionInclusionMap,
  googleAllowlist: GoogleNodeAllowlist | null = null,
  groupRegionFilter: GroupRegionFilterMap = {},
  fallbackGroupName = "Auto",
): string[] {
  const allNames = proxies.map((p) => String(p.name));
  const rules = groupInclusion[groupName];
  const hasExplicitRules = Boolean(rules && Object.keys(rules).length > 0);
  const hasAllSentinel = Boolean(
    rules && rules[GROUP_SUBSCRIPTION_ALL_SENTINEL] === true,
  );
  const hasSubExclusions = Boolean(
    rules && Object.values(rules).some((v) => v === false),
  );

  let subFilteredProxies: Record<string, any>[];
  if (groupName === DOWNLOAD_AUTO_GROUP_NAME && !hasExplicitRules) {
    const defaultDownloadProxies = proxies.filter((proxy) => {
      const sourceName = (proxy as Record<PropertyKey, unknown>)[
        MERGE_SOURCE_NAME_SYMBOL
      ];
      if (
        typeof sourceName === "string" &&
        sourceName.includes(DEFAULT_DOWNLOAD_SUB_MARK)
      ) {
        return true;
      }
      return String(proxy?.name ?? "").includes(DEFAULT_DOWNLOAD_SUB_MARK);
    });
    subFilteredProxies =
      defaultDownloadProxies.length > 0 ? defaultDownloadProxies : proxies;
  } else if (hasAllSentinel && !hasSubExclusions) {
    subFilteredProxies = proxies;
  } else if (hasSubExclusions) {
    subFilteredProxies = proxies.filter((proxy) => {
      const uid = (proxy as Record<PropertyKey, unknown>)[
        MERGE_SOURCE_UID_SYMBOL
      ];
      return typeof uid !== "string" || rules[uid] !== false;
    });
  } else {
    subFilteredProxies = proxies;
  }

  let baseProxies = subFilteredProxies;
  if (groupName === "Google") {
    const supported = subFilteredProxies.filter((proxy) => {
      const flag = extractExitRegionFlag(String(proxy?.name ?? ""));
      return !isUnsupportedGoogleRegionFlag(flag);
    });
    if (supported.length > 0) {
      baseProxies = supported;
    } else {
      debugLog(
        "[ProfileMerge] Google builtin unsupported-region filter matched 0 supported nodes; falling back to subscription-filtered nodes",
      );
    }
  }

  const regionRule = resolveEffectiveGroupRegionRule(
    groupName,
    groupRegionFilter,
  );
  let regionFilteredProxies = baseProxies;
  if (regionRule) {
    const matched = baseProxies.filter((proxy) =>
      isProxyAllowedByRegionRule(proxy, regionRule),
    );
    if (matched.length > 0) {
      regionFilteredProxies = matched;
    } else if (groupName === DOWNLOAD_AUTO_GROUP_NAME) {
      debugLog(
        `[ProfileMerge] Region filter for ${DOWNLOAD_AUTO_GROUP_NAME} matched 0 nodes; falling back to ${fallbackGroupName}`,
      );
      return [fallbackGroupName];
    } else if (groupName === "Google") {
      regionFilteredProxies = baseProxies;
      debugLog(
        "[ProfileMerge] Google region filter matched 0 nodes; falling back to supported regions",
      );
    } else {
      debugLog(
        `[ProfileMerge] Region filter for ${groupName} matched 0 nodes; falling back`,
      );
    }
  }

  const regionFilteredNames = regionFilteredProxies.map((proxy) =>
    String(proxy.name),
  );

  if (groupName === "Google" && googleAllowlist?.enabled) {
    const nodeFiltered = regionFilteredProxies.filter((proxy) =>
      isProxyAllowedByGoogleAllowlist(proxy, googleAllowlist),
    );
    if (nodeFiltered.length > 0) {
      return nodeFiltered.map((proxy) => String(proxy.name));
    }
    debugLog(
      "[ProfileMerge] Google node allowlist matched 0 nodes; falling back to region-filtered nodes",
    );
  }

  if (regionFilteredNames.length > 0) return regionFilteredNames;
  if (groupName === DOWNLOAD_AUTO_GROUP_NAME) return [fallbackGroupName];
  return allNames.length > 0 ? allNames : ["DIRECT"];
}

export interface MergeSourceInput {
  uid: string;
  name: string;
  desc: string;
  proxies: Record<string, any>[];
}

export interface MergeScriptHelpers {
  resolveFlag: typeof resolveFlag;
  resolveRegionFlag: typeof resolveRegionFlag;
  isoCodeToFlag: typeof isoCodeToFlag;
  isValidProxyNode: (proxy: any) => boolean;
  isUdpSupportedProxy: (proxy: any) => boolean;
  buildName: typeof buildGeneratedName;
  ensureUniqueName: typeof ensureUniqueName;
  sanitizeProxy: typeof sanitizeMergedProxy;
}

export type MergeScriptLogEntry = [string, string];

let mergeScriptLogsCache: MergeScriptLogEntry[] | null = null;

export const sanitizeMergedProxy = (
  proxy: Record<string, any>,
  generatedName: string,
): Record<string, any> => {
  const sanitized: Record<string, any> = {
    ...proxy,
    name: generatedName,
  };
  const type = String(sanitized.type || "").toLowerCase();
  if (type === "http" || type === "socks5") {
    if (
      typeof sanitized.username === "string" &&
      PLACEHOLDER_CREDENTIAL_REGEX.test(sanitized.username.trim())
    ) {
      delete sanitized.username;
    }
    if (
      typeof sanitized.password === "string" &&
      PLACEHOLDER_CREDENTIAL_REGEX.test(sanitized.password.trim())
    ) {
      delete sanitized.password;
    }
  }
  return sanitized;
};

export function getMergeScriptLogs(): MergeScriptLogEntry[] {
  if (mergeScriptLogsCache) return mergeScriptLogsCache;
  if (typeof localStorage === "undefined") return [];
  try {
    const raw = localStorage.getItem(MERGE_SCRIPT_LOGS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const normalized = parsed.filter(
      (entry): entry is MergeScriptLogEntry =>
        Array.isArray(entry) &&
        entry.length === 2 &&
        typeof entry[0] === "string" &&
        typeof entry[1] === "string",
    );
    mergeScriptLogsCache = normalized;
    return normalized;
  } catch {
    return [];
  }
}

export function saveMergeScriptLogs(entries: MergeScriptLogEntry[]): void {
  const bounded = entries.slice(-MAX_MERGE_SCRIPT_LOGS);
  mergeScriptLogsCache = bounded;
  if (typeof localStorage !== "undefined") {
    try {
      localStorage.setItem(
        MERGE_SCRIPT_LOGS_STORAGE_KEY,
        JSON.stringify(bounded),
      );
    } catch {
      // ignore storage errors
    }
  }
  void mutate("mergeScriptLogs");
}

const formatConsoleArgs = (args: unknown[]): string =>
  args
    .map((arg) => {
      if (typeof arg === "string") return arg;
      try {
        return JSON.stringify(arg, null, 2);
      } catch {
        return String(arg);
      }
    })
    .join(" ");

export const buildMergeScriptHelpers = (): MergeScriptHelpers => ({
  resolveFlag,
  resolveRegionFlag,
  isoCodeToFlag,
  isValidProxyNode,
  isUdpSupportedProxy,
  buildName: buildGeneratedName,
  ensureUniqueName,
  sanitizeProxy: sanitizeMergedProxy,
});

const ENGLISH_REGION_FALLBACKS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b(?:Japan|Tokyo|Osaka|Nagoya|Fukuoka|Sapporo)\b/i, "🇯🇵"],
  [/\b(?:Singapore)\b/i, "🇸🇬"],
  [
    /\b(?:United\s*States|USA|America|Los\s*Angeles|Seattle|San\s*Jose|Silicon\s*Valley|New\s*York|Dallas|Chicago|Miami)\b/i,
    "🇺🇸",
  ],
  [/\b(?:Taiwan|Taipei|Kaohsiung|Taichung)\b/i, "🇹🇼"],
  [/\b(?:Korea|Seoul|Busan)\b/i, "🇰🇷"],
  [/\b(?:Hong\s*Kong)\b/i, "🇭🇰"],
  [/\b(?:Macau|Macao)\b/i, "🇲🇴"],
  [/\b(?:Germany|Frankfurt|Berlin|Munich)\b/i, "🇩🇪"],
  [/\b(?:United\s*Kingdom|Britain|London|Manchester)\b/i, "🇬🇧"],
  [/\b(?:France|Paris|Marseille)\b/i, "🇫🇷"],
  [/\b(?:Netherlands|Amsterdam|Haarlem)\b/i, "🇳🇱"],
  [/\b(?:Canada|Toronto|Vancouver|Montreal)\b/i, "🇨🇦"],
  [/\b(?:Australia|Sydney|Melbourne)\b/i, "🇦🇺"],
  [/\b(?:India|Mumbai|Chennai)\b/i, "🇮🇳"],
  [/\b(?:Turkey|Türkiye|Istanbul)\b/i, "🇹🇷"],
  [/\b(?:Russia|Moscow)\b/i, "🇷🇺"],
  [/\b(?:Malaysia|Kuala\s*Lumpur)\b/i, "🇲🇾"],
  [/\b(?:Thailand|Bangkok)\b/i, "🇹🇭"],
  [/\b(?:Vietnam|Hanoi|Ho\s*Chi\s*Minh)\b/i, "🇻🇳"],
  [/\b(?:Philippines|Manila)\b/i, "🇵🇭"],
  [/\b(?:Indonesia|Jakarta)\b/i, "🇮🇩"],
  [/\b(?:Brazil|S[aã]o\s*Paulo)\b/i, "🇧🇷"],
  [/\b(?:Dubai|UAE|Emirates)\b/i, "🇦🇪"],
  [/\b(?:Spain|Madrid|Barcelona)\b/i, "🇪🇸"],
  [/\b(?:Italy|Milan|Rome)\b/i, "🇮🇹"],
  [/\b(?:Switzerland|Zurich|Geneva)\b/i, "🇨🇭"],
];

function extractExitFlagEmoji(rawName: unknown): string | null {
  if (typeof rawName !== "string" || !rawName) return null;
  let lastFlag: string | null = null;
  const len = rawName.length;
  for (let i = 0; i < len; ) {
    const cp1 = rawName.codePointAt(i);
    if (cp1 === undefined) break;
    const step1 = cp1 > 0xffff ? 2 : 1;
    if (cp1 >= 0x1f1e6 && cp1 <= 0x1f1ff && i + step1 < len) {
      const cp2 = rawName.codePointAt(i + step1);
      if (cp2 !== undefined && cp2 >= 0x1f1e6 && cp2 <= 0x1f1ff) {
        const step2 = cp2 > 0xffff ? 2 : 1;
        lastFlag = rawName.slice(i, i + step1 + step2);
        i += step1 + step2;
        continue;
      }
    }
    i += step1;
  }
  return lastFlag;
}

function resolveEnglishRegionFlag(rawName: unknown): string | null {
  if (typeof rawName !== "string" || !rawName) return null;
  for (const [re, flag] of ENGLISH_REGION_FALLBACKS) {
    if (re.test(rawName)) {
      return flag;
    }
  }
  return null;
}

export function runDefaultMerge(
  sources: MergeSourceInput[],
  helpers: MergeScriptHelpers,
  log?: (level: string, message: string) => void,
): Record<string, any>[] {
  const result: Record<string, any>[] = [];
  const usedNames = new Set<string>();

  for (const source of sources) {
    const counters = new Map<string, number>();
    let kept = 0;
    let dropped = 0;

    for (const rawProxy of source.proxies) {
      if (!helpers.isValidProxyNode(rawProxy)) {
        continue;
      }
      // 地区识别优先级与 config/custom-merge-script.js 一致：末尾落地国旗 → helpers.resolveFlag → 英文国家/城市名兜底
      const flag =
        extractExitFlagEmoji(rawProxy.name) ||
        helpers.resolveFlag(rawProxy.name) ||
        resolveEnglishRegionFlag(rawProxy.name);
      if (!flag) {
        dropped += 1;
        continue;
      }
      const index = (counters.get(flag) || 0) + 1;
      counters.set(flag, index);
      const name = helpers.ensureUniqueName(
        helpers.buildName(flag, source.name, index),
        usedNames,
      );
      result.push(helpers.sanitizeProxy(rawProxy, name));
      kept += 1;
    }

    if (dropped > 0) {
      log?.(
        "warn",
        `[${source.name}] 保留 ${kept} 个节点，跳过 ${dropped} 个未识别地区节点`,
      );
    } else {
      log?.("info", `[${source.name}] 保留 ${kept} 个节点`);
    }
  }

  return result;
}

export function executeMergeScript(
  scriptSource: string,
  sources: MergeSourceInput[],
  helpers: MergeScriptHelpers,
  logsOut?: MergeScriptLogEntry[],
): { proxies: Record<string, any>[]; logs: MergeScriptLogEntry[] } {
  const logs: MergeScriptLogEntry[] = logsOut ?? [];
  const pushLog = (level: string, ...args: unknown[]) => {
    if (logs.length >= MAX_MERGE_SCRIPT_LOGS) return;
    logs.push([level, formatConsoleArgs(args)]);
  };

  const scopedConsole = Object.freeze({
    log: (...args: unknown[]) => pushLog("log", ...args),
    info: (...args: unknown[]) => pushLog("info", ...args),
    warn: (...args: unknown[]) => pushLog("warn", ...args),
    error: (...args: unknown[]) => pushLog("error", ...args),
    debug: (...args: unknown[]) => pushLog("debug", ...args),
  });

  const runner = new Function(
    "sources",
    "helpers",
    "console",
    `"use strict";\n${scriptSource}\nif (typeof main !== "function") {\n  throw new Error("合并脚本缺少 main 函数");\n}\nreturn main(sources, helpers);`,
  ) as (
    sources: MergeSourceInput[],
    helpers: MergeScriptHelpers,
    console: typeof scopedConsole,
  ) => unknown;

  const rawResult = runner(sources, helpers, scopedConsole);
  const candidateList = Array.isArray(rawResult)
    ? rawResult
    : rawResult &&
        typeof rawResult === "object" &&
        Array.isArray((rawResult as Record<string, unknown>).proxies)
      ? ((rawResult as Record<string, unknown>).proxies as unknown[])
      : null;

  if (!candidateList) {
    throw new Error("合并脚本 main() 必须返回代理节点数组");
  }

  const proxies: Record<string, any>[] = [];
  for (let i = 0; i < candidateList.length; i++) {
    const item = candidateList[i] as Record<string, any>;
    if (
      !item ||
      typeof item !== "object" ||
      typeof item.name !== "string" ||
      !item.name.trim()
    ) {
      throw new Error(`合并脚本返回的第 ${i + 1} 个节点无效或缺少 name`);
    }
    proxies.push(item);
  }

  return { proxies, logs };
}

const buildGeneratedName = (
  flag: string,
  sourceName: string,
  index: number,
) => {
  const cleanedSourceName = sourceName.trim();
  const suffix = String(index).padStart(2, "0");
  return cleanedSourceName
    ? `${flag} ${cleanedSourceName} ${suffix}`
    : `${flag} ${suffix}`;
};

const ensureUniqueName = (baseName: string, usedNames: Set<string>) => {
  if (!usedNames.has(baseName)) {
    usedNames.add(baseName);
    return baseName;
  }

  let duplicateIndex = 2;
  let nextName = `${baseName} #${duplicateIndex}`;
  while (usedNames.has(nextName)) {
    duplicateIndex += 1;
    nextName = `${baseName} #${duplicateIndex}`;
  }
  usedNames.add(nextName);
  return nextName;
};

const isValidProxyNode = (proxy: any) => {
  if (!proxy || typeof proxy !== "object") return false;
  if (typeof proxy.name !== "string" || !proxy.name.trim()) return false;
  if (TRAFFIC_NODE_REGEX.test(proxy.name)) return false;
  if (proxy.server === "127.0.0.1") return false;
  return true;
};

export const isLocalMergeBackup = (item: IProfileItem) =>
  item.type === "local" &&
  (LOCAL_BACKUP_NAME_PATTERN.test(item.name || "") ||
    item.desc === LOCAL_BACKUP_DESC);

export const isLocalAllMergeProfile = (item: IProfileItem) =>
  item.type === "local" &&
  (item.desc === LOCAL_ALL_MERGE_DESC || item.name === LOCAL_ALL_MERGE_NAME);

export const isManagedPrimaryRuntimeSlot = (item: IProfileItem) =>
  item.type === "local" &&
  ((item.uid?.startsWith(MANAGED_RUNTIME_UID) &&
    !item.uid?.startsWith(MANAGED_RUNTIME_ALL_UID)) ||
    item.desc === MANAGED_RUNTIME_DESC);

export const isManagedAllRuntimeSlot = (item: IProfileItem) =>
  item.type === "local" &&
  (item.uid?.startsWith(MANAGED_RUNTIME_ALL_UID) ||
    item.desc === MANAGED_RUNTIME_ALL_DESC);

export const isManagedRuntimeSlot = (item: IProfileItem) =>
  isManagedPrimaryRuntimeSlot(item) || isManagedAllRuntimeSlot(item);

export const isHiddenCompanionProfile = (item: IProfileItem) =>
  isLocalAllMergeProfile(item) || isManagedAllRuntimeSlot(item);

export function resolveActiveProfileVariantUid(
  item: IProfileItem,
  context: {
    firstLocalUid?: string;
    localAllUid?: string;
    runtimePrimaryUid?: string;
    runtimeAllUid?: string;
    udpFilterEnabled: boolean;
    currentUid?: string;
  },
): string {
  const {
    firstLocalUid,
    localAllUid,
    runtimePrimaryUid,
    runtimeAllUid,
    udpFilterEnabled,
    currentUid,
  } = context;

  if (item.uid === firstLocalUid && localAllUid) {
    if (
      currentUid === localAllUid ||
      (!udpFilterEnabled && currentUid !== firstLocalUid)
    ) {
      return localAllUid;
    }
    return firstLocalUid;
  }

  if (item.uid === runtimePrimaryUid && runtimeAllUid) {
    if (
      currentUid === runtimeAllUid ||
      (!udpFilterEnabled && currentUid !== runtimePrimaryUid)
    ) {
      return runtimeAllUid;
    }
    return runtimePrimaryUid;
  }

  return item.uid;
}

export const resolvePrimaryProfileUid = (
  uid: string | undefined,
  items: IProfileItem[] | undefined,
): string => {
  if (!uid || !items?.length) return uid || "";
  const currentItem = items.find((item) => item.uid === uid);
  if (!currentItem) return uid;
  if (isLocalAllMergeProfile(currentItem)) {
    return items.find(isPrimaryMergeTarget)?.uid || uid;
  }
  if (isManagedAllRuntimeSlot(currentItem)) {
    return items.find(isManagedPrimaryRuntimeSlot)?.uid || uid;
  }
  return uid;
};

const BUILTIN_PROXY_TARGETS = new Set([
  "DIRECT",
  "REJECT",
  "REJECT-DROP",
  "PASS",
  "COMPATIBLE",
]);

export async function syncCompanionTemplateEditsToPrimary(
  primaryUid: string,
  editedCompanionYaml: string,
): Promise<boolean> {
  if (!primaryUid || !editedCompanionYaml.trim()) return false;
  try {
    const editedDoc = YAML.load(editedCompanionYaml) as Record<
      string,
      any
    > | null;
    if (
      !editedDoc ||
      typeof editedDoc !== "object" ||
      Array.isArray(editedDoc)
    ) {
      return false;
    }
    const primaryRaw = await readProfileFile(primaryUid);
    const primaryDoc = YAML.load(primaryRaw) as Record<string, any> | null;
    if (
      !primaryDoc ||
      typeof primaryDoc !== "object" ||
      Array.isArray(primaryDoc)
    ) {
      return false;
    }

    const nextPrimary: Record<string, any> = {};
    for (const [key, value] of Object.entries(editedDoc)) {
      if (key === "proxies") continue;
      nextPrimary[key] = value;
    }
    if (primaryDoc.proxies !== undefined) {
      nextPrimary.proxies = primaryDoc.proxies;
    }

    if (Array.isArray(nextPrimary["proxy-groups"])) {
      const validTargets = new Set<string>(BUILTIN_PROXY_TARGETS);
      if (Array.isArray(primaryDoc.proxies)) {
        for (const proxy of primaryDoc.proxies) {
          if (
            proxy &&
            typeof proxy === "object" &&
            typeof proxy.name === "string" &&
            proxy.name
          ) {
            validTargets.add(proxy.name);
          }
        }
      }
      for (const group of nextPrimary["proxy-groups"]) {
        if (
          group &&
          typeof group === "object" &&
          typeof group.name === "string" &&
          group.name
        ) {
          validTargets.add(group.name);
        }
      }

      nextPrimary["proxy-groups"] = nextPrimary["proxy-groups"].map(
        (group: any) => {
          if (
            !group ||
            typeof group !== "object" ||
            !Array.isArray(group.proxies)
          ) {
            return group;
          }
          const filtered = group.proxies.filter(
            (name: unknown): name is string =>
              typeof name === "string" &&
              name !== group.name &&
              validTargets.has(name),
          );
          if (filtered.length > 0) {
            return { ...group, proxies: filtered };
          }
          if (Array.isArray(group.use) && group.use.length > 0) {
            const rest = { ...group };
            delete rest.proxies;
            return rest;
          }
          return { ...group, proxies: ["DIRECT"] };
        },
      );
    }

    const dumped = YAML.dump(nextPrimary, { lineWidth: -1, noRefs: true });
    await saveProfileFile(primaryUid, dumped);
    return true;
  } catch {
    return false;
  }
}

export const isPrimaryMergeTarget = (item: IProfileItem) =>
  item.type === "local" &&
  !isLocalMergeBackup(item) &&
  !isManagedRuntimeSlot(item) &&
  !isLocalAllMergeProfile(item);

export const isMergeSourceCandidate = (item: IProfileItem) =>
  item.type === "remote" || isPrimaryMergeTarget(item);

export const isProfileIncludedInMerge = (
  item: IProfileItem,
  inclusion: Record<string, boolean>,
): boolean => {
  const saved = inclusion[item.uid];
  if (typeof saved === "boolean") return saved;
  return item.type === "remote";
};

export const getMergeSourceCandidates = (
  items: IProfileItem[] | undefined,
): {
  targetIndex: number;
  targetProfile?: IProfileItem;
  candidates: IProfileItem[];
} => {
  const mergeItems = filterMergeProfileItems(items);
  const targetIndex = mergeItems.findIndex(isPrimaryMergeTarget);
  if (targetIndex === -1) {
    return { targetIndex: -1, candidates: [] };
  }
  return {
    targetIndex,
    targetProfile: mergeItems[targetIndex],
    candidates: mergeItems
      .slice(targetIndex + 1)
      .filter(isMergeSourceCandidate),
  };
};

export const isUdpSupportedProxy = (proxy: any): boolean => {
  if (!proxy || typeof proxy !== "object") return false;
  if (proxy.udp === false) return false;
  const type = String(proxy.type || "").toLowerCase();
  return type !== "http" && type !== "ssh";
};

export const loadUdpFilterEnabled = (): boolean => {
  try {
    return localStorage.getItem(UDP_FILTER_STORAGE_KEY) !== "false";
  } catch {
    return true;
  }
};

export const saveUdpFilterEnabled = (enabled: boolean): void => {
  try {
    localStorage.setItem(UDP_FILTER_STORAGE_KEY, enabled ? "true" : "false");
  } catch {
    // ignore storage errors
  }
};

export const filterMergeProfileItems = (items: IProfileItem[] | undefined) =>
  (items || []).filter(
    (item): item is IProfileItem =>
      !!item && (item.type === "local" || item.type === "remote"),
  );

export const loadMergeInclusionMap = (): Record<string, boolean> => {
  try {
    const raw = localStorage.getItem(MERGE_INCLUSION_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== "object" || parsed === null) return {};
    return parsed as Record<string, boolean>;
  } catch {
    return {};
  }
};

const rotateLocalBackups = async (targetRaw: string) => {
  // 必须从后端拉取最新列表，避免 SWR/React 闭包中的 profileItems 过期导致重复创建备份
  const freshProfiles = await getProfiles();
  const localItems = filterMergeProfileItems(freshProfiles?.items).filter(
    (item) => item.type === "local",
  );
  const backups = localItems.filter(isLocalMergeBackup);
  backups.sort((a, b) => (b.updated || 0) - (a.updated || 0));

  // 删除多余备份，仅保留最近两个（第三个将由本次新建）
  const keep = backups.slice(0, LOCAL_BACKUP_KEEP);
  const remove = backups.slice(LOCAL_BACKUP_KEEP);
  for (const item of remove) {
    await deleteProfile(item.uid);
  }

  const older = keep[1];
  const newer = keep[0];

  if (older) {
    await patchProfile(older.uid, { name: "Local-backup-0" });
  }
  if (newer) {
    await patchProfile(newer.uid, { name: "Local-backup-1" });
  }

  await createProfile(
    {
      type: "local",
      name: "Local-backup-2",
      desc: LOCAL_BACKUP_DESC,
      url: "",
      option: {
        with_proxy: false,
        self_proxy: false,
      },
    },
    targetRaw,
  );
};

async function uploadMergedRuntimeYaml() {
  try {
    const verge = await getVergeConfig();
    if (!isWebdavConfigured(verge) || !isHttpsWebdavUrl(verge?.webdav_url)) {
      return;
    }
    await exportRuntimeYamlWebdav();
  } catch (error) {
    console.error("[ProfileMerge] runtime YAML upload failed", error);
    const message = error instanceof Error ? error.message : String(error);
    showNotice.error(`上传运行时 YAML 失败：${message}`);
  }
}

let mergeInFlight: Promise<void> | null = null;

export function generateMergedProfile(
  inclusionOverride?: Record<string, boolean>,
): Promise<void> {
  if (mergeInFlight) return mergeInFlight;
  mergeInFlight = runGenerateMergedProfile(inclusionOverride).finally(() => {
    mergeInFlight = null;
  });
  return mergeInFlight;
}

const RESERVED_POLICY_GROUP_NAMES = new Set([
  "🚀 节点选择",
  "Auto",
  "Download",
  "DIRECT",
  "🎯 全球直连",
  "Direct",
  "FALLBACK",
  "🐟 漏网之鱼",
  "Final",
]);

export const buildMergedYamlVariant = (
  baseYaml: Record<string, any>,
  proxies: Record<string, any>[],
  groupInclusion: GroupSubscriptionInclusionMap = {},
  googleAllowlist: GoogleNodeAllowlist | null = null,
  groupRegionFilter: GroupRegionFilterMap = {},
  downloadPoolProxies?: Record<string, any>[],
): string => {
  const cloned = YAML.load(
    YAML.dump(baseYaml, { lineWidth: -1, noRefs: true }),
  ) as Record<string, any>;
  if (!Array.isArray(cloned["proxy-groups"])) {
    cloned["proxy-groups"] = [];
  }
  const profileGroups: Record<string, any>[] = cloned["proxy-groups"];
  const firstNodeIndex = profileGroups.findIndex(
    (group) => group?.name === "🚀 节点选择" || group?.name === "Auto",
  );
  const firstNodeGroup =
    firstNodeIndex >= 0 ? profileGroups[firstNodeIndex] : undefined;
  const primaryGroupName =
    typeof firstNodeGroup?.name === "string" && firstNodeGroup.name.trim()
      ? firstNodeGroup.name.trim()
      : "Auto";
  if (firstNodeGroup && typeof firstNodeGroup === "object") {
    const firstNames = filterProxyNamesForGroup(
      "Auto",
      proxies,
      groupInclusion,
      null,
      groupRegionFilter,
      primaryGroupName,
    );
    firstNodeGroup.proxies = sortProxiesByConnectivity(
      firstNames,
      (name) => name,
      undefined,
      primaryGroupName,
    );
  }

  const dynamicGroupNames = new Set<string>([
    "Google",
    DOWNLOAD_AUTO_GROUP_NAME,
  ]);
  for (const [groupName, rules] of Object.entries(groupInclusion)) {
    if (
      groupName !== "Auto" &&
      groupName !== "🚀 节点选择" &&
      Object.keys(rules).length > 0
    ) {
      dynamicGroupNames.add(groupName);
    }
  }
  for (const groupName of Object.keys(groupRegionFilter)) {
    if (groupName !== "Auto" && groupName !== "🚀 节点选择") {
      dynamicGroupNames.add(groupName);
    }
  }
  for (const group of profileGroups) {
    if (
      group &&
      typeof group.name === "string" &&
      !RESERVED_POLICY_GROUP_NAMES.has(group.name) &&
      group.type &&
      group.type !== "select"
    ) {
      dynamicGroupNames.add(group.name);
    }
  }

  let insertPos = firstNodeIndex >= 0 ? firstNodeIndex + 1 : 0;
  const referencedDownloadNames = new Set<string>();
  for (const groupName of dynamicGroupNames) {
    const groupPool =
      groupName === DOWNLOAD_AUTO_GROUP_NAME && downloadPoolProxies
        ? downloadPoolProxies
        : proxies;
    const rawGroupProxyNames = filterProxyNamesForGroup(
      groupName,
      groupPool,
      groupInclusion,
      googleAllowlist,
      groupRegionFilter,
      primaryGroupName,
    );
    const groupProxyNames = sortProxiesByConnectivity(
      rawGroupProxyNames,
      (name) => name,
      undefined,
      groupName,
    );
    if (groupName === DOWNLOAD_AUTO_GROUP_NAME) {
      for (const name of groupProxyNames) {
        if (name !== primaryGroupName && name !== "Auto") {
          referencedDownloadNames.add(name);
        }
      }
    }
    const finalGroupProxies =
      groupName === DOWNLOAD_AUTO_GROUP_NAME &&
      firstNodeGroup &&
      !groupProxyNames.includes(primaryGroupName)
        ? [...groupProxyNames, primaryGroupName]
        : groupProxyNames;
    const existing = profileGroups.find((g) => g?.name === groupName);
    if (existing && typeof existing === "object") {
      existing.proxies = finalGroupProxies;
    } else if (groupName === DOWNLOAD_AUTO_GROUP_NAME) {
      profileGroups.splice(insertPos, 0, {
        name: groupName,
        type: "fallback",
        url: "https://www.gstatic.com/generate_204",
        interval: 600,
        timeout: 1500,
        lazy: true,
        proxies: finalGroupProxies,
      });
      insertPos += 1;
    } else {
      profileGroups.splice(insertPos, 0, {
        name: groupName,
        type: "fallback",
        url: "https://www.gstatic.com/generate_204",
        interval: 7200,
        proxies: finalGroupProxies,
      });
      insertPos += 1;
    }
  }

  const mergedProxies = [...proxies];
  if (downloadPoolProxies && referencedDownloadNames.size > 0) {
    const existingProxyNames = new Set(
      mergedProxies.map((proxy) => String(proxy?.name ?? "")),
    );
    for (const proxy of downloadPoolProxies) {
      const name = String(proxy?.name ?? "");
      if (
        name &&
        referencedDownloadNames.has(name) &&
        !existingProxyNames.has(name)
      ) {
        existingProxyNames.add(name);
        mergedProxies.push(proxy);
      }
    }
  }

  cloned.proxies = mergedProxies;
  return YAML.dump(cloned, {
    lineWidth: -1,
    noRefs: true,
  });
};

async function runGenerateMergedProfile(
  inclusionOverride?: Record<string, boolean>,
) {
  showNotice.info("开始执行配置合并", 1500);
  const freshProfiles = await getProfiles();
  const items = filterMergeProfileItems(freshProfiles?.items);
  const inclusion = inclusionOverride ?? loadMergeInclusionMap();
  const { targetIndex, targetProfile, candidates } = getMergeSourceCandidates(
    freshProfiles?.items,
  );
  if (targetIndex === -1 || !targetProfile) {
    showNotice.error("未找到本地合并目标配置");
    return;
  }

  const sourceProfiles = candidates.filter((item) =>
    isProfileIncludedInMerge(item, inclusion),
  );

  if (!sourceProfiles.length) {
    showNotice.error("没有勾选参与合并的配置");
    return;
  }

  try {
    const targetRaw = await readProfileFile(targetProfile.uid);
    const targetYaml = YAML.load(targetRaw) as Record<string, any>;
    if (!targetYaml || typeof targetYaml !== "object") {
      throw new Error("目标配置内容无效");
    }

    const sources: MergeSourceInput[] = [];
    for (const source of sourceProfiles) {
      const sourceRaw = await readProfileFile(source.uid);
      const sourceYaml = YAML.load(sourceRaw) as Record<string, any>;
      const rawProxies = Array.isArray(sourceYaml?.proxies)
        ? sourceYaml.proxies
        : [];
      const sourceDisplayName = source.name || source.desc || source.uid;
      const sourceProxies = rawProxies.map((proxy: any) =>
        proxy && typeof proxy === "object"
          ? {
              ...proxy,
              [MERGE_SOURCE_UID_SYMBOL]: source.uid,
              [MERGE_SOURCE_NAME_SYMBOL]: sourceDisplayName,
              [MERGE_RAW_NAME_SYMBOL]:
                typeof proxy.name === "string" ? proxy.name : "",
            }
          : proxy,
      );
      sources.push({
        uid: source.uid,
        name: sourceDisplayName,
        desc: source.desc || "",
        proxies: sourceProxies,
      });
    }

    const helpers = buildMergeScriptHelpers();
    const scriptLogs: MergeScriptLogEntry[] = [];
    let mergeScriptSource = "";
    try {
      mergeScriptSource = await readProfileFile(MERGE_SCRIPT_UID);
    } catch {
      mergeScriptSource = "";
    }

    let generatedProxies: Record<string, any>[];
    if (mergeScriptSource.trim()) {
      try {
        const executed = executeMergeScript(
          mergeScriptSource,
          sources,
          helpers,
          scriptLogs,
        );
        generatedProxies = executed.proxies;
        saveMergeScriptLogs(scriptLogs);
      } catch (scriptErr: any) {
        const message = String(scriptErr?.message || scriptErr);
        scriptLogs.push(["exception", message]);
        saveMergeScriptLogs(scriptLogs);
        throw scriptErr;
      }
    } else {
      generatedProxies = runDefaultMerge(sources, helpers, (level, message) => {
        if (scriptLogs.length < MAX_MERGE_SCRIPT_LOGS) {
          scriptLogs.push([level, message]);
        }
      });
      saveMergeScriptLogs(scriptLogs);
    }

    debugLog(
      `[ProfileMerge] generated ${generatedProxies.length} nodes from ${sources.length} source profiles`,
    );

    if (!generatedProxies.length) {
      throw new Error("源订阅未生成任何有效代理节点");
    }

    await updatePricingFromMerge(
      generatedProxies,
      sources,
      MERGE_RAW_NAME_SYMBOL,
      MERGE_SOURCE_UID_SYMBOL,
    );

    const allSortedProxies = sortProxiesByConnectivity(
      generatedProxies,
      (proxy) => String(proxy?.name || ""),
    );
    const udpCandidates = allSortedProxies.filter(isUdpSupportedProxy);
    const udpSortedProxies =
      udpCandidates.length > 0 ? udpCandidates : allSortedProxies;
    if (udpCandidates.length === 0) {
      debugLog(
        "[ProfileMerge] No UDP-capable nodes matched filter; falling back to all nodes",
      );
    }

    const groupInclusion = loadGroupSubscriptionInclusionMap();
    const googleAllowlist = loadGoogleNodeAllowlist();
    const groupRegionFilter = loadGroupRegionFilterMap();
    const udpText = buildMergedYamlVariant(
      targetYaml,
      udpSortedProxies,
      groupInclusion,
      googleAllowlist,
      groupRegionFilter,
      allSortedProxies,
    );
    const allText = buildMergedYamlVariant(
      targetYaml,
      allSortedProxies,
      groupInclusion,
      googleAllowlist,
      groupRegionFilter,
      allSortedProxies,
    );

    await rotateLocalBackups(targetRaw);

    await saveProfileFile(targetProfile.uid, udpText);

    const companionOption = targetProfile.option ?? {
      with_proxy: false,
      self_proxy: false,
    };
    const existingCompanion = items.find(isLocalAllMergeProfile);
    let companionUid = existingCompanion?.uid;
    if (companionUid) {
      await saveProfileFile(companionUid, allText);
      await patchProfile(companionUid, {
        name: LOCAL_ALL_MERGE_NAME,
        desc: LOCAL_ALL_MERGE_DESC,
        option: companionOption,
      });
    } else {
      await createProfile(
        {
          type: "local",
          name: LOCAL_ALL_MERGE_NAME,
          desc: LOCAL_ALL_MERGE_DESC,
          url: "",
          option: companionOption,
        },
        allText,
      );
      const afterCreate = await getProfiles();
      companionUid = filterMergeProfileItems(afterCreate?.items).find(
        isLocalAllMergeProfile,
      )?.uid;
    }

    const filterUdp = loadUdpFilterEnabled();
    const desiredUid = filterUdp
      ? targetProfile.uid
      : (companionUid ?? targetProfile.uid);
    if (freshProfiles?.current !== desiredUid) {
      await patchProfilesConfig({ current: desiredUid });
    } else {
      await enhanceProfiles();
    }
    await mutate("getProfiles");
    showNotice.success(
      `合并完成：已处理 ${sourceProfiles.length} 个配置`,
      3000,
    );
    await uploadMergedRuntimeYaml();
  } catch (err: any) {
    showNotice.error(`合并配置生成失败：${String(err?.message || err)}`);
  }
}

export async function switchUdpFilterMode(enabled: boolean): Promise<boolean> {
  saveUdpFilterEnabled(enabled);
  const freshProfiles = await getProfiles();
  const items = filterMergeProfileItems(freshProfiles?.items);
  const currentUid = freshProfiles?.current;

  const primary = items.find(isPrimaryMergeTarget);
  const companion = items.find(isLocalAllMergeProfile);
  const primarySlot = items.find(isManagedPrimaryRuntimeSlot);
  const allSlot = items.find(isManagedAllRuntimeSlot);

  const isOnMergedPair =
    Boolean(primary && companion) &&
    (currentUid === primary?.uid || currentUid === companion?.uid);
  const isOnRuntimePair =
    Boolean(primarySlot) &&
    (currentUid === primarySlot?.uid || currentUid === allSlot?.uid);

  if (isOnMergedPair || (primary && !isOnRuntimePair)) {
    if (!primary) return false;
    if (enabled) {
      if (currentUid !== primary.uid) {
        await patchProfilesConfig({ current: primary.uid });
      }
      await mutate("getProfiles");
      return true;
    }
    if (companion) {
      if (currentUid !== companion.uid) {
        await patchProfilesConfig({ current: companion.uid });
      }
      await mutate("getProfiles");
      return true;
    }
    await generateMergedProfile();
    return true;
  }

  if (primarySlot) {
    if (enabled) {
      if (currentUid !== primarySlot.uid) {
        await patchProfilesConfig({ current: primarySlot.uid });
      }
      await mutate("getProfiles");
      return true;
    }
    if (allSlot) {
      if (currentUid !== allSlot.uid) {
        await patchProfilesConfig({ current: allSlot.uid });
      }
      await mutate("getProfiles");
      return true;
    }
    saveUdpFilterEnabled(true);
    showNotice.error("尚未同步到全量节点配置，请先重新合并并上传");
    return false;
  }

  return false;
}
