import {
  buildConnectivityScoreContext,
  type ConnectivityScoreContext,
} from "./proxy-connectivity-stats";

export { buildConnectivityScoreContext, type ConnectivityScoreContext };

export const CUSTOM_PROXY_ORDER_STORAGE_KEY = "profiles.customProxyOrder";

export const DEFAULT_CUSTOM_PROXY_ORDER = [
  "🇭🇰",
  "🇯🇵",
  "🇸🇬",
  "🇹🇼",
  "🇺🇸",
] as const;

// 仅按节点名里的中文国家/地区关键字识别归属，避免英文缩写误命中（如 "in" 命中 "Origin"）。
// 顺序敏感（first-match）：当一个关键字是另一个的子串时，长的必须放前面，否则会被错判。
const COUNTRY_FLAG_KEYWORDS: Array<{ flag: string; keywords: string[] }> = [
  { flag: "🇭🇰", keywords: ["香港"] },
  { flag: "🇲🇴", keywords: ["澳门"] },
  { flag: "🇹🇼", keywords: ["台湾", "台北", "高雄", "台中", "台南"] },
  {
    flag: "🇨🇳",
    keywords: [
      "中国",
      "大陆",
      "回国",
      "上海",
      "北京",
      "广州",
      "深圳",
      "成都",
      "杭州",
    ],
  },
  {
    flag: "🇯🇵",
    keywords: [
      "日本",
      "东京",
      "大阪",
      "名古屋",
      "京都",
      "福冈",
      "札幌",
      "横滨",
    ],
  },
  { flag: "🇰🇷", keywords: ["韩国", "南韩", "首尔", "釜山"] },
  { flag: "🇲🇳", keywords: ["蒙古"] },
  { flag: "🇸🇬", keywords: ["新加坡", "狮城"] },
  { flag: "🇮🇩", keywords: ["印度尼西亚", "印尼", "雅加达", "巴厘岛"] },
  { flag: "🇲🇾", keywords: ["马来西亚", "吉隆坡"] },
  { flag: "🇹🇭", keywords: ["泰国", "曼谷"] },
  { flag: "🇻🇳", keywords: ["越南", "胡志明", "河内"] },
  { flag: "🇵🇭", keywords: ["菲律宾", "马尼拉"] },
  { flag: "🇰🇭", keywords: ["柬埔寨", "金边"] },
  { flag: "🇱🇦", keywords: ["老挝"] },
  { flag: "🇲🇲", keywords: ["缅甸"] },
  { flag: "🇮🇳", keywords: ["印度", "孟买", "新德里", "班加罗尔"] },
  { flag: "🇵🇰", keywords: ["巴基斯坦"] },
  { flag: "🇧🇩", keywords: ["孟加拉"] },
  { flag: "🇱🇰", keywords: ["斯里兰卡"] },
  { flag: "🇰🇿", keywords: ["哈萨克斯坦", "哈萨克"] },
  { flag: "🇦🇪", keywords: ["阿联酋", "迪拜", "阿布扎比"] },
  { flag: "🇸🇦", keywords: ["沙特"] },
  { flag: "🇶🇦", keywords: ["卡塔尔"] },
  { flag: "🇮🇱", keywords: ["以色列"] },
  { flag: "🇮🇷", keywords: ["伊朗"] },
  { flag: "🇰🇵", keywords: ["朝鲜", "北韩"] },
  { flag: "🇸🇾", keywords: ["叙利亚"] },
  { flag: "🇨🇺", keywords: ["古巴"] },
  { flag: "🇻🇪", keywords: ["委内瑞拉"] },
  { flag: "🇦🇫", keywords: ["阿富汗"] },
  { flag: "🇹🇷", keywords: ["土耳其", "伊斯坦布尔"] },
  { flag: "🇧🇾", keywords: ["白俄罗斯"] },
  { flag: "🇷🇺", keywords: ["俄罗斯", "莫斯科", "圣彼得堡"] },
  { flag: "🇺🇦", keywords: ["乌克兰"] },
  { flag: "🇷🇴", keywords: ["罗马尼亚"] },
  { flag: "🇩🇪", keywords: ["德国", "法兰克福", "柏林", "慕尼黑", "汉堡"] },
  { flag: "🇫🇷", keywords: ["法国", "巴黎", "马赛"] },
  { flag: "🇬🇧", keywords: ["英国", "伦敦", "曼彻斯特"] },
  { flag: "🇮🇪", keywords: ["爱尔兰", "都柏林"] },
  { flag: "🇳🇱", keywords: ["荷兰", "阿姆斯特丹"] },
  { flag: "🇧🇪", keywords: ["比利时", "布鲁塞尔"] },
  { flag: "🇱🇺", keywords: ["卢森堡"] },
  { flag: "🇨🇭", keywords: ["瑞士", "苏黎世", "日内瓦"] },
  { flag: "🇦🇹", keywords: ["奥地利", "维也纳"] },
  { flag: "🇮🇹", keywords: ["意大利", "罗马", "米兰"] },
  { flag: "🇪🇸", keywords: ["西班牙", "马德里", "巴塞罗那"] },
  { flag: "🇵🇹", keywords: ["葡萄牙", "里斯本"] },
  { flag: "🇬🇷", keywords: ["希腊", "雅典"] },
  { flag: "🇸🇪", keywords: ["瑞典", "斯德哥尔摩"] },
  { flag: "🇳🇴", keywords: ["挪威", "奥斯陆"] },
  { flag: "🇫🇮", keywords: ["芬兰", "赫尔辛基"] },
  { flag: "🇩🇰", keywords: ["丹麦", "哥本哈根"] },
  { flag: "🇮🇸", keywords: ["冰岛"] },
  { flag: "🇵🇱", keywords: ["波兰", "华沙"] },
  { flag: "🇱🇻", keywords: ["拉脱维亚", "里加"] },
  { flag: "🇪🇪", keywords: ["爱沙尼亚", "塔林"] },
  { flag: "🇱🇹", keywords: ["立陶宛", "维尔纽斯"] },
  { flag: "🇨🇿", keywords: ["捷克"] },
  { flag: "🇸🇰", keywords: ["斯洛伐克"] },
  { flag: "🇸🇮", keywords: ["斯洛文尼亚"] },
  { flag: "🇭🇺", keywords: ["匈牙利", "布达佩斯"] },
  { flag: "🇧🇬", keywords: ["保加利亚"] },
  { flag: "🇷🇸", keywords: ["塞尔维亚"] },
  { flag: "🇭🇷", keywords: ["克罗地亚"] },
  {
    flag: "🇺🇸",
    keywords: [
      "美国",
      "纽约",
      "洛杉矶",
      "圣何塞",
      "阿什本",
      "华盛顿",
      "波士顿",
      "迈阿密",
      "西雅图",
      "芝加哥",
      "达拉斯",
      "休斯顿",
      "丹佛",
      "凤凰城",
      "圣地亚哥",
      "夏威夷",
      "硅谷",
    ],
  },
  { flag: "🇨🇦", keywords: ["加拿大", "多伦多", "温哥华", "蒙特利尔"] },
  { flag: "🇲🇽", keywords: ["墨西哥"] },
  { flag: "🇧🇷", keywords: ["巴西", "圣保罗", "里约"] },
  { flag: "🇦🇷", keywords: ["阿根廷"] },
  { flag: "🇨🇱", keywords: ["智利"] },
  { flag: "🇨🇴", keywords: ["哥伦比亚"] },
  { flag: "🇵🇪", keywords: ["秘鲁"] },
  { flag: "🇿🇦", keywords: ["南非", "约翰内斯堡"] },
  { flag: "🇪🇬", keywords: ["埃及", "开罗"] },
  { flag: "🇳🇬", keywords: ["尼日利亚"] },
  { flag: "🇰🇪", keywords: ["肯尼亚"] },
  { flag: "🇲🇦", keywords: ["摩洛哥"] },
  {
    flag: "🇦🇺",
    keywords: ["澳大利亚", "澳洲", "悉尼", "墨尔本", "布里斯班", "珀斯"],
  },
  { flag: "🇳🇿", keywords: ["新西兰", "奥克兰"] },
];

export const REGION_FLAG_LABELS: Record<string, string> = Object.fromEntries(
  COUNTRY_FLAG_KEYWORDS.map((rule) => [rule.flag, rule.keywords[0]]),
);

const ISO_REGION_CODES: ReadonlySet<string> = new Set([
  "AD",
  "AE",
  "AF",
  "AG",
  "AI",
  "AL",
  "AM",
  "AO",
  "AQ",
  "AR",
  "AS",
  "AT",
  "AU",
  "AW",
  "AX",
  "AZ",
  "BA",
  "BB",
  "BD",
  "BE",
  "BF",
  "BG",
  "BH",
  "BI",
  "BJ",
  "BL",
  "BM",
  "BN",
  "BO",
  "BQ",
  "BR",
  "BS",
  "BT",
  "BV",
  "BW",
  "BY",
  "BZ",
  "CA",
  "CC",
  "CD",
  "CF",
  "CG",
  "CH",
  "CI",
  "CK",
  "CL",
  "CM",
  "CN",
  "CO",
  "CR",
  "CU",
  "CV",
  "CW",
  "CX",
  "CY",
  "CZ",
  "DE",
  "DJ",
  "DK",
  "DM",
  "DO",
  "DZ",
  "EC",
  "EE",
  "EG",
  "EH",
  "ER",
  "ES",
  "ET",
  "FI",
  "FJ",
  "FK",
  "FM",
  "FO",
  "FR",
  "GA",
  "GB",
  "GD",
  "GE",
  "GF",
  "GG",
  "GH",
  "GI",
  "GL",
  "GM",
  "GN",
  "GP",
  "GQ",
  "GR",
  "GS",
  "GT",
  "GU",
  "GW",
  "GY",
  "HK",
  "HM",
  "HN",
  "HR",
  "HT",
  "HU",
  "ID",
  "IE",
  "IL",
  "IM",
  "IN",
  "IO",
  "IQ",
  "IR",
  "IS",
  "IT",
  "JE",
  "JM",
  "JO",
  "JP",
  "KE",
  "KG",
  "KH",
  "KI",
  "KM",
  "KN",
  "KP",
  "KR",
  "KW",
  "KY",
  "KZ",
  "LA",
  "LB",
  "LC",
  "LI",
  "LK",
  "LR",
  "LS",
  "LT",
  "LU",
  "LV",
  "LY",
  "MA",
  "MC",
  "MD",
  "ME",
  "MF",
  "MG",
  "MH",
  "MK",
  "ML",
  "MM",
  "MN",
  "MO",
  "MP",
  "MQ",
  "MR",
  "MS",
  "MT",
  "MU",
  "MV",
  "MW",
  "MX",
  "MY",
  "MZ",
  "NA",
  "NC",
  "NE",
  "NF",
  "NG",
  "NI",
  "NL",
  "NO",
  "NP",
  "NR",
  "NU",
  "NZ",
  "OM",
  "PA",
  "PE",
  "PF",
  "PG",
  "PH",
  "PK",
  "PL",
  "PM",
  "PN",
  "PR",
  "PS",
  "PT",
  "PW",
  "PY",
  "QA",
  "RE",
  "RO",
  "RS",
  "RU",
  "RW",
  "SA",
  "SB",
  "SC",
  "SD",
  "SE",
  "SG",
  "SH",
  "SI",
  "SJ",
  "SK",
  "SL",
  "SM",
  "SN",
  "SO",
  "SR",
  "SS",
  "ST",
  "SV",
  "SX",
  "SY",
  "SZ",
  "TC",
  "TD",
  "TF",
  "TG",
  "TH",
  "TJ",
  "TK",
  "TL",
  "TM",
  "TN",
  "TO",
  "TR",
  "TT",
  "TV",
  "TW",
  "TZ",
  "UA",
  "UG",
  "UM",
  "US",
  "UY",
  "UZ",
  "VA",
  "VC",
  "VE",
  "VG",
  "VI",
  "VN",
  "VU",
  "WF",
  "WS",
  "XK",
  "YE",
  "YT",
  "ZA",
  "ZM",
  "ZW",
]);

const ISO_PREFIX_REGEX = /^([A-Z]{2})-[A-Za-z]/;
const dynamicRegionLabelCache = new Map<string, string>();
let regionDisplayNames: Intl.DisplayNames | null | undefined;

const getRegionDisplayNames = (): Intl.DisplayNames | null => {
  if (regionDisplayNames !== undefined) return regionDisplayNames;
  if (typeof Intl !== "undefined" && typeof Intl.DisplayNames === "function") {
    try {
      regionDisplayNames = new Intl.DisplayNames(["zh-CN"], { type: "region" });
    } catch {
      regionDisplayNames = null;
    }
  } else {
    regionDisplayNames = null;
  }
  return regionDisplayNames;
};

/** 将两位 ISO 3166-1 alpha-2 地区码（兼容 UK -> GB）转换为对应国旗 emoji */
export function isoCodeToFlag(code: string): string | null {
  const trimmed = code.trim().toUpperCase();
  const normalized = trimmed === "UK" ? "GB" : trimmed;
  if (!ISO_REGION_CODES.has(normalized)) return null;
  return String.fromCodePoint(
    0x1f1e6 + normalized.charCodeAt(0) - 65,
    0x1f1e6 + normalized.charCodeAt(1) - 65,
  );
}

/** 将国旗 emoji 还原为合法 ISO 两位地区码；非合法国旗返回 null */
export function flagToIsoCode(flag: string): string | null {
  if (flag.length !== 4) return null;
  const cp1 = flag.codePointAt(0);
  const cp2 = flag.codePointAt(2);
  if (
    cp1 === undefined ||
    cp2 === undefined ||
    cp1 < 0x1f1e6 ||
    cp1 > 0x1f1ff ||
    cp2 < 0x1f1e6 ||
    cp2 > 0x1f1ff
  ) {
    return null;
  }
  const code = String.fromCharCode(65 + cp1 - 0x1f1e6, 65 + cp2 - 0x1f1e6);
  return ISO_REGION_CODES.has(code) ? code : null;
}

/** 提取字符串开头的合法地区国旗 emoji */
export function extractLeadingFlag(text: string): string | null {
  const trimmed = text.trim();
  if (trimmed.length < 4) return null;
  const candidate = trimmed.slice(0, 4);
  return flagToIsoCode(candidate) ? candidate : null;
}

/** 获取国旗对应的中文地区名称（优先本地简表，未知地区通过 Intl.DisplayNames 兜底） */
export function getRegionFlagLabel(flag: string): string {
  const known = REGION_FLAG_LABELS[flag];
  if (known) return known;

  const cached = dynamicRegionLabelCache.get(flag);
  if (cached) return cached;

  const code = flagToIsoCode(flag);
  if (!code) return flag;

  const displayNames = getRegionDisplayNames();
  if (displayNames) {
    try {
      const resolved = displayNames.of(code);
      if (resolved && resolved !== code) {
        dynamicRegionLabelCache.set(flag, resolved);
        return resolved;
      }
    } catch {
      // ignore invalid region code
    }
  }

  return flag;
}

export interface RegionOption {
  flag: string;
  label: string;
}

/** 非选择组中出现的国家/地区，按中文拼音排序展示。 */
export function listAvailableRegionsFromProxyGroups(
  groups: Array<{ type?: string; all?: Array<{ name: string }> }>,
): RegionOption[] {
  const flagSet = new Set<string>();

  for (const group of groups) {
    const type = (group.type ?? "").toLowerCase();
    if (type === "select" || type === "selector") continue;
    for (const proxy of group.all ?? []) {
      const flag = resolveRegionFlag(proxy.name);
      if (flag) flagSet.add(flag);
    }
  }

  return Array.from(flagSet)
    .map((flag) => ({
      flag,
      label: getRegionFlagLabel(flag),
    }))
    .sort((a, b) =>
      a.label.localeCompare(b.label, "zh-CN", { sensitivity: "base" }),
    );
}

/** 中文关键字优先，其次行首国旗，最后严格行首 ISO 两位前缀（^[A-Z]{2}-[A-Za-z]）；未命中返回 null */
export function resolveFlag(proxyName: string): string | null {
  for (const rule of COUNTRY_FLAG_KEYWORDS) {
    if (rule.keywords.some((keyword) => proxyName.includes(keyword))) {
      return rule.flag;
    }
  }
  const leadingFlag = extractLeadingFlag(proxyName);
  if (leadingFlag) return leadingFlag;

  const isoMatch = ISO_PREFIX_REGEX.exec(proxyName.trim());
  if (isoMatch) {
    return isoCodeToFlag(isoMatch[1]);
  }
  return null;
}

/** 零数组分配提取节点名中最后一个地区国旗 emoji（连续两个 Regional Indicator 码位），兼顾中转落地地区 */
export function extractExitFlag(proxyName: string): string | null {
  if (!proxyName) return null;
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
  return lastFlag;
}

/** 优先匹配节点名中的落地地区 emoji（多国旗如 🇨🇳➡️🇯🇵 取最后一个），再回退中文关键字与严格 ISO 前缀 */
export function resolveRegionFlag(proxyName: string): string {
  const trimmed = proxyName.trim();
  return (
    extractExitFlag(trimmed) ??
    extractLeadingFlag(trimmed) ??
    resolveFlag(trimmed) ??
    ""
  );
}

export function parseCustomProxyOrderText(text: string): string[] {
  return text
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

export function loadCustomProxyOrderFromStorage(): string[] {
  if (typeof window === "undefined") {
    return [...DEFAULT_CUSTOM_PROXY_ORDER];
  }
  try {
    const saved = localStorage.getItem(CUSTOM_PROXY_ORDER_STORAGE_KEY);
    if (saved && saved.trim()) {
      const parsed = parseCustomProxyOrderText(saved);
      if (parsed.length > 0) return parsed;
    }
  } catch {
    // ignore
  }
  return [...DEFAULT_CUSTOM_PROXY_ORDER];
}

const BUILTIN_OR_KNOWN_GROUP_NAMES = new Set([
  "DIRECT",
  "REJECT",
  "REJECT-DROP",
  "PASS",
  "COMPATIBLE",
  "GLOBAL",
  "Auto",
  "Google",
  "Download",
  "Download-Auto",
  "Direct",
  "Final",
  "🚀 节点选择",
  "🎯 全球直连",
  "🐟 漏网之鱼",
]);

export function isNonLeafPolicyOrGroupName(
  name: string,
  extraGroupNames?: ReadonlySet<string>,
): boolean {
  if (!name) return true;
  if (BUILTIN_OR_KNOWN_GROUP_NAMES.has(name)) return true;
  return extraGroupNames?.has(name) ?? false;
}

/** 全局按贝叶斯平滑成功率降序，相同时保留原顺序；嵌套策略组与内置策略保持钉在末尾 */
export function sortProxiesByConnectivity<T>(
  items: T[],
  getName: (item: T) => string,
  scoreContext?: ConnectivityScoreContext,
  groupName?: string,
  extraGroupNames?: ReadonlySet<string>,
): T[] {
  if (items.length <= 1) return items;

  const context = scoreContext ?? buildConnectivityScoreContext();
  const decorated: Array<{ item: T; originalIndex: number; score: number }> =
    [];
  const pinnedTail: T[] = [];

  items.forEach((item, originalIndex) => {
    const name = getName(item);
    if (isNonLeafPolicyOrGroupName(name, extraGroupNames)) {
      pinnedTail.push(item);
    } else {
      decorated.push({
        item,
        originalIndex,
        score: context.scoreFor(name, groupName),
      });
    }
  });

  if (decorated.length > 1) {
    decorated.sort((a, b) => {
      if (a.score !== b.score) return b.score - a.score;
      return a.originalIndex - b.originalIndex;
    });
  }

  return [...decorated.map((entry) => entry.item), ...pinnedTail];
}

/** 比较两个节点名：非叶子组/策略置底，其余先按联通综合分降序，再按原索引升序 */
export function compareProxyNamesByConnectivity(
  nameA: string,
  nameB: string,
  originalIndexA: number,
  originalIndexB: number,
  scoreContext?: ConnectivityScoreContext,
  groupName?: string,
  extraGroupNames?: ReadonlySet<string>,
): number {
  const nonLeafA = isNonLeafPolicyOrGroupName(nameA, extraGroupNames);
  const nonLeafB = isNonLeafPolicyOrGroupName(nameB, extraGroupNames);
  if (nonLeafA !== nonLeafB) {
    return nonLeafA ? 1 : -1;
  }
  const context = scoreContext ?? buildConnectivityScoreContext();
  const scoreA = context.scoreFor(nameA, groupName);
  const scoreB = context.scoreFor(nameB, groupName);
  if (scoreA !== scoreB) return scoreB - scoreA;
  return originalIndexA - originalIndexB;
}

/** @deprecated 请改用 sortProxiesByConnectivity */
export function sortProxiesByRegionAndConnectivity<T>(
  items: T[],
  _customOrder: string[],
  getName: (item: T) => string,
): T[] {
  return sortProxiesByConnectivity(items, getName);
}

/** @deprecated 请改用 compareProxyNamesByConnectivity */
export function compareProxyNamesByRegionAndConnectivity(
  nameA: string,
  nameB: string,
  originalIndexA: number,
  originalIndexB: number,
  _customOrder: string[],
): number {
  return compareProxyNamesByConnectivity(
    nameA,
    nameB,
    originalIndexA,
    originalIndexB,
  );
}
