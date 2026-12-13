import { invoke } from "@tauri-apps/api/core";

import type { ConnectivityScoreProfile } from "@/services/proxy-connectivity-stats";

export type ProxyPriceTier = "cheap" | "normal" | "expensive";
export type ProxyPriceSensitivity =
  | "off"
  | "light"
  | "balanced"
  | "aggressive";
export type ProxyBadgeDisplayMode = "score" | "delay";

export interface ProxyPricingConfig {
  v: number;
  enabled: boolean;
  sensitivity: ProxyPriceSensitivity;
  subscriptionTiers: Record<string, ProxyPriceTier>;
  subscriptionNameTiers: Record<string, ProxyPriceTier>;
  nodeSources: Record<string, string>;
  nodeMultipliers: Record<string, number>;
  updatedAt: number;
}

const PRICING_STORAGE_KEY = "proxy.pricingConfig";
const BADGE_MODE_STORAGE_KEY = "proxy-badge-mode";
const MIN_MULTIPLIER = 0.05;
const MAX_NODE_MULTIPLIER = 20.0;
const MAX_COST_FACTOR = 50.0;
const MIN_ADJ_FACTOR = 0.8;
const MAX_ADJ_FACTOR = 1.5;

const pricingListeners = new Set<() => void>();
const badgeModeListeners = new Set<() => void>();

let cachedPricingConfig: ProxyPricingConfig | null = null;
let cachedBadgeMode: ProxyBadgeDisplayMode | null = null;

export function createDefaultProxyPricingConfig(): ProxyPricingConfig {
  return {
    v: 1,
    enabled: true,
    sensitivity: "balanced",
    subscriptionTiers: {},
    subscriptionNameTiers: {},
    nodeSources: {},
    nodeMultipliers: {},
    updatedAt: 0,
  };
}

function normalizeTier(raw: unknown): ProxyPriceTier | null {
  if (typeof raw !== "string") return null;
  const lower = raw.trim().toLowerCase();
  if (lower === "cheap" || lower === "normal" || lower === "expensive") {
    return lower;
  }
  return null;
}

function normalizeSensitivity(raw: unknown): ProxyPriceSensitivity {
  if (typeof raw !== "string") return "balanced";
  const lower = raw.trim().toLowerCase();
  if (
    lower === "off" ||
    lower === "light" ||
    lower === "balanced" ||
    lower === "aggressive"
  ) {
    return lower;
  }
  return "balanced";
}

function clampNodeMultiplier(raw: unknown): number | null {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) {
    return null;
  }
  const clamped = Math.min(MAX_NODE_MULTIPLIER, Math.max(MIN_MULTIPLIER, raw));
  const rounded = Math.round(clamped * 100) / 100;
  return Math.max(MIN_MULTIPLIER, rounded);
}

export function sanitizeProxyPricingConfig(raw: unknown): ProxyPricingConfig {
  const base = createDefaultProxyPricingConfig();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return base;
  }
  const obj = raw as Record<string, unknown>;
  const v =
    typeof obj.v === "number" && Number.isInteger(obj.v) && obj.v > 0
      ? obj.v
      : 1;
  const enabled = typeof obj.enabled === "boolean" ? obj.enabled : true;
  const sensitivity = normalizeSensitivity(obj.sensitivity);
  const updatedAt =
    typeof obj.updatedAt === "number" &&
    Number.isFinite(obj.updatedAt) &&
    obj.updatedAt > 0
      ? Math.floor(obj.updatedAt)
      : 0;

  const subscriptionTiers: Record<string, ProxyPriceTier> = {};
  if (
    obj.subscriptionTiers &&
    typeof obj.subscriptionTiers === "object" &&
    !Array.isArray(obj.subscriptionTiers)
  ) {
    for (const [k, tierVal] of Object.entries(obj.subscriptionTiers)) {
      const key = k.trim();
      if (!key) continue;
      const tier = normalizeTier(tierVal);
      if (tier && tier !== "normal") {
        subscriptionTiers[key] = tier;
      }
    }
  }

  const subscriptionNameTiers: Record<string, ProxyPriceTier> = {};
  if (
    obj.subscriptionNameTiers &&
    typeof obj.subscriptionNameTiers === "object" &&
    !Array.isArray(obj.subscriptionNameTiers)
  ) {
    for (const [k, tierVal] of Object.entries(obj.subscriptionNameTiers)) {
      const key = k.trim();
      if (!key) continue;
      const tier = normalizeTier(tierVal);
      // Preserve explicit "normal" in subscriptionNameTiers so longer normal
      // subscription names disambiguate shorter non-normal substring marks.
      if (tier) {
        subscriptionNameTiers[key] = tier;
      }
    }
  }

  const nodeSources: Record<string, string> = {};
  if (
    obj.nodeSources &&
    typeof obj.nodeSources === "object" &&
    !Array.isArray(obj.nodeSources)
  ) {
    for (const [k, uidVal] of Object.entries(obj.nodeSources)) {
      const key = k.trim();
      const uid = typeof uidVal === "string" ? uidVal.trim() : "";
      if (key && uid) {
        nodeSources[key] = uid;
      }
    }
  }

  const nodeMultipliers: Record<string, number> = {};
  if (
    obj.nodeMultipliers &&
    typeof obj.nodeMultipliers === "object" &&
    !Array.isArray(obj.nodeMultipliers)
  ) {
    for (const [k, multVal] of Object.entries(obj.nodeMultipliers)) {
      const key = k.trim();
      if (!key) continue;
      const clamped = clampNodeMultiplier(multVal);
      if (clamped !== null && Math.abs(clamped - 1) >= 0.005) {
        nodeMultipliers[key] = clamped;
      }
    }
  }

  return {
    v,
    enabled,
    sensitivity,
    subscriptionTiers,
    subscriptionNameTiers,
    nodeSources,
    nodeMultipliers,
    updatedAt,
  };
}

/**
 * 从原始节点名中自动提取流量倍率（如 `3x`、`[2X]`、`0.2倍`、`倍率:5`、`×1.5`）。
 * 无法识别或超出 [0.05, 20] 时返回 1。
 */
export function extractNodeTrafficMultiplier(rawName: string): number {
  if (typeof rawName !== "string" || !rawName.trim()) return 1;

  const normalize = (numStr: string | undefined): number | null => {
    if (!numStr) return null;
    const val = Number.parseFloat(numStr);
    if (!Number.isFinite(val) || val < MIN_MULTIPLIER || val > MAX_NODE_MULTIPLIER) {
      return null;
    }
    const rounded = Math.round(val * 100) / 100;
    return Math.abs(rounded - 1) < 0.005 ? 1 : rounded;
  };

  // 1. 显式中文前缀: 倍率:3 / 倍率 0.5
  const prefixZh = rawName.match(/倍率\s*[:：]?\s*(\d+(?:\.\d{1,2})?)/i);
  if (prefixZh) {
    const val = normalize(prefixZh[1]);
    if (val !== null) return val;
  }

  // 2. 数字后跟 x/X/×/倍/倍率（如 3x、0.2倍、1.5X），取最后一个有效匹配
  const suffixMatches = [
    ...rawName.matchAll(
      /(?<![A-Za-z0-9.])(\d+(?:\.\d{1,2})?)\s*(?:倍率?|×|[xX])(?![A-Za-z0-9])/g,
    ),
  ];
  for (let i = suffixMatches.length - 1; i >= 0; i -= 1) {
    const val = normalize(suffixMatches[i][1]);
    if (val !== null) return val;
  }

  // 3. 孤立的 x/× 前缀（需位于行首、空白或括号边界，避免误匹配 HK-X2 / x64 / xudp）
  const prefixMatches = [
    ...rawName.matchAll(
      /(?:^|[\s\[(|【（])(?:×|x)(\d+(?:\.\d{1,2})?)(?=$|[\s\])|】）])/g,
    ),
  ];
  for (let i = prefixMatches.length - 1; i >= 0; i -= 1) {
    const val = normalize(prefixMatches[i][1]);
    if (val !== null) return val;
  }

  return 1;
}

function tierFactor(tier: ProxyPriceTier): number {
  if (tier === "cheap") return 0.5;
  if (tier === "expensive") return 2.5;
  return 1.0;
}

function sensitivityBaseBeta(sensitivity: ProxyPriceSensitivity): number {
  switch (sensitivity) {
    case "light":
      return 0.08;
    case "balanced":
      return 0.14;
    case "aggressive":
      return 0.24;
    default:
      return 0;
  }
}

function profileBetaScale(profile: ConnectivityScoreProfile): number {
  if (profile === "google") return 0.6;
  if (profile === "download") return 1.5;
  return 1.0;
}

export function resolveNodeCostFactor(
  proxyName: string,
  config: ProxyPricingConfig,
): number {
  if (!proxyName) return 1.0;
  let tier: ProxyPriceTier = "normal";
  let resolved = false;

  const uid = config.nodeSources[proxyName];
  if (uid) {
    const mapped = config.subscriptionTiers[uid];
    if (mapped) {
      tier = mapped;
    }
    resolved = true;
  }

  if (!resolved) {
    let bestMark = "";
    let bestLen = 0;
    let bestTier: ProxyPriceTier = "normal";
    for (const [mark, t] of Object.entries(config.subscriptionNameTiers)) {
      if (!mark || !proxyName.includes(mark)) continue;
      const markLen = Array.from(mark).length;
      if (markLen > bestLen || (markLen === bestLen && mark < bestMark)) {
        bestLen = markLen;
        bestMark = mark;
        bestTier = t;
      }
    }
    if (bestLen > 0) {
      tier = bestTier;
    }
  }

  const rawMult = config.nodeMultipliers[proxyName];
  const mult = clampNodeMultiplier(rawMult) ?? 1.0;
  const cost = tierFactor(tier) * mult;
  return Math.min(MAX_COST_FACTOR, Math.max(MIN_MULTIPLIER, cost));
}

export function applyCostAdjustment(
  qualityDelayMs: number,
  costFactor: number,
  hasSamples: boolean,
  profile: ConnectivityScoreProfile,
  config: ProxyPricingConfig,
): number {
  if (
    !config.enabled ||
    config.sensitivity === "off" ||
    !Number.isFinite(costFactor) ||
    costFactor <= 0 ||
    Math.abs(costFactor - 1.0) < 1e-9
  ) {
    return qualityDelayMs;
  }
  const beta = sensitivityBaseBeta(config.sensitivity) * profileBetaScale(profile);
  if (beta <= 0) return qualityDelayMs;

  let adj = Math.pow(costFactor, beta);
  if (!hasSamples && adj < 1.0) {
    adj = 1.0;
  }
  adj = Math.min(MAX_ADJ_FACTOR, Math.max(MIN_ADJ_FACTOR, adj));
  return Math.max(10, qualityDelayMs * adj);
}

export function getProxyPricingConfig(): ProxyPricingConfig {
  if (cachedPricingConfig) return cachedPricingConfig;
  if (typeof localStorage === "undefined") {
    cachedPricingConfig = createDefaultProxyPricingConfig();
    return cachedPricingConfig;
  }
  try {
    const raw = localStorage.getItem(PRICING_STORAGE_KEY);
    if (!raw) {
      cachedPricingConfig = createDefaultProxyPricingConfig();
      return cachedPricingConfig;
    }
    cachedPricingConfig = sanitizeProxyPricingConfig(JSON.parse(raw));
  } catch {
    cachedPricingConfig = createDefaultProxyPricingConfig();
  }
  return cachedPricingConfig;
}

function notifyPricingListeners(): void {
  pricingListeners.forEach((listener) => {
    listener();
  });
}

export function subscribeProxyPricing(listener: () => void): () => void {
  pricingListeners.add(listener);
  return () => {
    pricingListeners.delete(listener);
  };
}

function writePricingToLocalStorage(config: ProxyPricingConfig): void {
  cachedPricingConfig = config;
  if (typeof localStorage !== "undefined") {
    try {
      localStorage.setItem(PRICING_STORAGE_KEY, JSON.stringify(config));
    } catch {
      // ignore storage errors
    }
  }
}

export async function saveProxyPricingConfig(
  next: ProxyPricingConfig,
  options?: { syncWebdav?: boolean },
): Promise<ProxyPricingConfig> {
  const cleaned = sanitizeProxyPricingConfig({
    ...next,
    updatedAt: Math.floor(Date.now() / 1000),
  });
  writePricingToLocalStorage(cleaned);
  notifyPricingListeners();
  if (typeof window !== "undefined") {
    try {
      await invoke<void>("save_proxy_pricing_file", {
        rawJson: JSON.stringify(cleaned),
      });
      if (options?.syncWebdav) {
        await invoke<void>("upload_proxy_pricing_webdav").catch(() => {});
      }
    } catch (err) {
      console.warn("[ProxyPricing] failed to save proxy-pricing.json", err);
    }
  }
  return cleaned;
}

export async function reloadProxyPricingFromDisk(): Promise<ProxyPricingConfig> {
  if (typeof window === "undefined") return getProxyPricingConfig();
  try {
    const raw = await invoke<string>("get_proxy_pricing_file");
    if (raw) {
      const disk = sanitizeProxyPricingConfig(JSON.parse(raw));
      writePricingToLocalStorage(disk);
      notifyPricingListeners();
      return disk;
    }
  } catch (err) {
    console.warn("[ProxyPricing] failed to reload proxy-pricing.json", err);
  }
  return getProxyPricingConfig();
}

export async function hydrateProxyPricingFromDisk(): Promise<ProxyPricingConfig> {
  const local = getProxyPricingConfig();
  if (typeof window === "undefined") return local;
  try {
    const raw = await invoke<string>("get_proxy_pricing_file");
    if (!raw) return local;
    const disk = sanitizeProxyPricingConfig(JSON.parse(raw));
    const diskHasData =
      disk.updatedAt > 0 ||
      !disk.enabled ||
      disk.sensitivity !== "balanced" ||
      Object.keys(disk.subscriptionTiers).length > 0 ||
      Object.keys(disk.subscriptionNameTiers).length > 0 ||
      Object.keys(disk.nodeSources).length > 0 ||
      Object.keys(disk.nodeMultipliers).length > 0;
    const localHasData =
      local.updatedAt > 0 ||
      !local.enabled ||
      local.sensitivity !== "balanced" ||
      Object.keys(local.subscriptionTiers).length > 0 ||
      Object.keys(local.subscriptionNameTiers).length > 0 ||
      Object.keys(local.nodeSources).length > 0 ||
      Object.keys(local.nodeMultipliers).length > 0;

    // Disk file is the authoritative source of truth (updated by WebDAV download
    // and backup restore). Only migrate from localStorage once when disk is default/empty.
    if (diskHasData || !localHasData) {
      writePricingToLocalStorage(disk);
      notifyPricingListeners();
      return disk;
    }
    await invoke<void>("save_proxy_pricing_file", {
      rawJson: JSON.stringify(local),
    }).catch(() => {});
  } catch (err) {
    console.warn("[ProxyPricing] failed to hydrate proxy-pricing.json", err);
  }
  return getProxyPricingConfig();
}

export async function setSubscriptionPriceTier(
  profileUid: string,
  tier: ProxyPriceTier,
  profileName?: string,
  options?: { syncWebdav?: boolean },
): Promise<ProxyPricingConfig> {
  const current = getProxyPricingConfig();
  const nextSubscriptionTiers = { ...current.subscriptionTiers };
  const nextNameTiers = { ...current.subscriptionNameTiers };
  const trimmedName = profileName?.trim() ?? "";
  if (tier === "normal") {
    delete nextSubscriptionTiers[profileUid];
    if (trimmedName) {
      const needsSubstringDisambiguation = Object.entries(nextNameTiers).some(
        ([mark, t]) =>
          mark !== trimmedName &&
          t !== "normal" &&
          trimmedName.includes(mark),
      );
      if (needsSubstringDisambiguation) {
        nextNameTiers[trimmedName] = "normal";
      } else {
        delete nextNameTiers[trimmedName];
      }
    }
  } else {
    nextSubscriptionTiers[profileUid] = tier;
    if (trimmedName) {
      nextNameTiers[trimmedName] = tier;
    }
  }
  return saveProxyPricingConfig(
    {
      ...current,
      subscriptionTiers: nextSubscriptionTiers,
      subscriptionNameTiers: nextNameTiers,
    },
    options,
  );
}

export async function updatePricingFromMerge(
  mergedProxies: Array<Record<string, any>>,
  sources: Array<{ uid: string; name: string }>,
  rawNameSymbol: symbol,
  sourceUidSymbol: symbol,
): Promise<ProxyPricingConfig> {
  const current = getProxyPricingConfig();
  const nodeSources: Record<string, string> = {};
  const nodeMultipliers: Record<string, number> = {};

  for (const proxy of mergedProxies) {
    const name = typeof proxy?.name === "string" ? proxy.name.trim() : "";
    if (!name) continue;
    const rec = proxy as Record<PropertyKey, unknown>;
    const uid =
      typeof rec[sourceUidSymbol] === "string"
        ? (rec[sourceUidSymbol] as string).trim()
        : "";
    if (uid) {
      nodeSources[name] = uid;
    }
    const rawName =
      typeof rec[rawNameSymbol] === "string"
        ? (rec[rawNameSymbol] as string)
        : "";
    if (rawName) {
      const mult = extractNodeTrafficMultiplier(rawName);
      if (Math.abs(mult - 1) >= 0.005) {
        nodeMultipliers[name] = mult;
      }
    }
  }

  const nextNameTiers: Record<string, ProxyPriceTier> = {};
  const nonNormalMarks: string[] = [];
  for (const source of sources) {
    const trimmedName = source.name.trim();
    if (!trimmedName) continue;
    const tier = current.subscriptionTiers[source.uid];
    if (tier && tier !== "normal") {
      nextNameTiers[trimmedName] = tier;
      nonNormalMarks.push(trimmedName);
    }
  }
  // Emit explicit "normal" for normal subscription names that contain a shorter
  // non-normal mark (e.g. "黑猫" vs "猫": "expensive") so standalone fallback never cross-matches.
  if (nonNormalMarks.length > 0) {
    for (const source of sources) {
      const trimmedName = source.name.trim();
      if (!trimmedName || nextNameTiers[trimmedName]) continue;
      if (nonNormalMarks.some((mark) => trimmedName.includes(mark))) {
        nextNameTiers[trimmedName] = "normal";
      }
    }
  }

  return saveProxyPricingConfig({
    ...current,
    subscriptionNameTiers: nextNameTiers,
    nodeSources,
    nodeMultipliers,
  });
}

export function getProxyBadgeMode(): ProxyBadgeDisplayMode {
  if (cachedBadgeMode) return cachedBadgeMode;
  if (typeof localStorage === "undefined") {
    cachedBadgeMode = "score";
    return cachedBadgeMode;
  }
  try {
    const raw = localStorage.getItem(BADGE_MODE_STORAGE_KEY);
    cachedBadgeMode = raw === "delay" ? "delay" : "score";
  } catch {
    cachedBadgeMode = "score";
  }
  return cachedBadgeMode;
}

export function setProxyBadgeMode(mode: ProxyBadgeDisplayMode): void {
  const normalized: ProxyBadgeDisplayMode =
    mode === "delay" ? "delay" : "score";
  if (cachedBadgeMode === normalized) return;
  cachedBadgeMode = normalized;
  if (typeof localStorage !== "undefined") {
    try {
      localStorage.setItem(BADGE_MODE_STORAGE_KEY, normalized);
    } catch {
      // ignore storage errors
    }
  }
  badgeModeListeners.forEach((listener) => {
    listener();
  });
}

export function subscribeProxyBadgeMode(listener: () => void): () => void {
  badgeModeListeners.add(listener);
  return () => {
    badgeModeListeners.delete(listener);
  };
}
