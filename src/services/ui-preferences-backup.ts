import { invoke } from "@tauri-apps/api/core";

/** 与 connection-table.tsx 中 useLocalStorage 键名一致 */
export const CONNECTION_TABLE_ORDER_KEY = "connection-table-order";
export const CONNECTION_TABLE_VISIBILITY_KEY = "connection-table-visibility";
export const GROUP_SUBSCRIPTION_INCLUSION_KEY =
  "profiles.groupSubscriptionInclusion";
export const GROUP_SUBSCRIPTION_ALL_SENTINEL = "__all__";
export const GROUP_REGION_FILTER_KEY = "profiles.groupRegionFilter";

export type ConnectionTableVisibility = Record<string, boolean>;
export type GroupSubscriptionInclusionMap = Record<
  string,
  Record<string, boolean>
>;
export type GroupRegionFilterMode = "all" | "allow" | "exclude";
export interface GroupRegionFilterRule {
  mode: GroupRegionFilterMode;
  flags: string[];
}
export type GroupRegionFilterMap = Record<string, GroupRegionFilterRule>;

export interface ConnectionTableUiState {
  order: string[] | null;
  visibility: ConnectionTableVisibility | null;
}

export function readConnectionTableOrderFromStorage(): string[] {
  if (typeof localStorage === "undefined") return [];
  try {
    const raw = localStorage.getItem(CONNECTION_TABLE_ORDER_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((f) => typeof f === "string")
      : [];
  } catch {
    return [];
  }
}

export function readConnectionTableVisibilityFromStorage(): ConnectionTableVisibility {
  if (typeof localStorage === "undefined") return {};
  try {
    const raw = localStorage.getItem(CONNECTION_TABLE_VISIBILITY_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    const result: ConnectionTableVisibility = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (value === false) result[key] = false;
    }
    return result;
  } catch {
    return {};
  }
}

export function writeConnectionTableOrderToStorage(order: string[]) {
  if (typeof localStorage === "undefined") return;
  localStorage.setItem(CONNECTION_TABLE_ORDER_KEY, JSON.stringify(order));
}

export function writeConnectionTableVisibilityToStorage(
  visibility: ConnectionTableVisibility,
) {
  if (typeof localStorage === "undefined") return;
  localStorage.setItem(
    CONNECTION_TABLE_VISIBILITY_KEY,
    JSON.stringify(visibility),
  );
}

/** 将列顺序与列勾选状态同步到磁盘，供备份 zip 打包 */
export async function syncConnectionTableUiToBackupFile(options?: {
  order?: string[];
  visibility?: ConnectionTableVisibility;
}) {
  const order = options?.order ?? readConnectionTableOrderFromStorage();
  const visibility =
    options?.visibility ?? readConnectionTableVisibilityFromStorage();
  await invoke<void>("save_connection_table_ui", { order, visibility });
}

/** 从磁盘读取还原后的连接表 UI 并写回 localStorage */
export async function applyConnectionTableUiFromBackupFile() {
  const state = await invoke<ConnectionTableUiState>("get_connection_table_ui");
  if (state.order?.length) {
    writeConnectionTableOrderToStorage(state.order);
  }
  if (state.visibility != null) {
    writeConnectionTableVisibilityToStorage(state.visibility);
  }
}

export function normalizeGroupSubscriptionInclusion(
  raw: unknown,
): GroupSubscriptionInclusionMap {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {};
  }
  const normalized: GroupSubscriptionInclusionMap = {};
  for (const [groupName, subs] of Object.entries(raw)) {
    const trimmedGroup = groupName.trim();
    if (
      !trimmedGroup ||
      !subs ||
      typeof subs !== "object" ||
      Array.isArray(subs)
    ) {
      continue;
    }
    const entries: Record<string, boolean> = {};
    for (const [uid, included] of Object.entries(subs)) {
      const trimmedUid = uid.trim();
      if (!trimmedUid) continue;
      if (
        included === false ||
        (trimmedUid === GROUP_SUBSCRIPTION_ALL_SENTINEL && included === true)
      ) {
        entries[trimmedUid] = included;
      }
    }
    if (Object.keys(entries).length > 0) {
      normalized[trimmedGroup] = entries;
    }
  }
  return normalized;
}

export function readGroupSubscriptionInclusionFromStorage(): GroupSubscriptionInclusionMap {
  if (typeof localStorage === "undefined") return {};
  try {
    const raw = localStorage.getItem(GROUP_SUBSCRIPTION_INCLUSION_KEY);
    if (!raw) return {};
    return normalizeGroupSubscriptionInclusion(JSON.parse(raw));
  } catch {
    return {};
  }
}

export function writeGroupSubscriptionInclusionToStorage(
  inclusion: GroupSubscriptionInclusionMap,
): void {
  if (typeof localStorage === "undefined") return;
  const normalized = normalizeGroupSubscriptionInclusion(inclusion);
  localStorage.setItem(
    GROUP_SUBSCRIPTION_INCLUSION_KEY,
    JSON.stringify(normalized),
  );
}

/** 将各策略组订阅排除状态同步到磁盘，供备份 zip 打包 */
export async function syncGroupSubscriptionInclusionToBackupFile(
  inclusion?: GroupSubscriptionInclusionMap,
) {
  const normalized = normalizeGroupSubscriptionInclusion(
    inclusion ?? readGroupSubscriptionInclusionFromStorage(),
  );
  await invoke<void>("save_group_subscription_inclusion", {
    inclusion: normalized,
  });
}

/** 从磁盘读取还原后的策略组订阅勾选状态并写回 localStorage */
export async function applyGroupSubscriptionInclusionFromBackupFile() {
  const state = await invoke<GroupSubscriptionInclusionMap | null>(
    "get_group_subscription_inclusion",
  );
  if (state != null) {
    writeGroupSubscriptionInclusionToStorage(state);
  }
}

export function normalizeGroupRegionFilter(raw: unknown): GroupRegionFilterMap {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {};
  }
  const normalized: GroupRegionFilterMap = {};
  for (const [groupName, rule] of Object.entries(raw)) {
    const trimmedGroup = groupName.trim();
    if (
      !trimmedGroup ||
      !rule ||
      typeof rule !== "object" ||
      Array.isArray(rule)
    ) {
      continue;
    }
    const rawRule = rule as Record<string, unknown>;
    const rawMode =
      typeof rawRule.mode === "string" ? rawRule.mode.trim().toLowerCase() : "";
    if (rawMode !== "all" && rawMode !== "allow" && rawMode !== "exclude") {
      continue;
    }
    const seen = new Set<string>();
    const flags: string[] = [];
    if (Array.isArray(rawRule.flags)) {
      for (const item of rawRule.flags) {
        if (typeof item !== "string") continue;
        const trimmedFlag = item.trim();
        if (!trimmedFlag || seen.has(trimmedFlag)) continue;
        seen.add(trimmedFlag);
        flags.push(trimmedFlag);
      }
    }
    if (rawMode === "all") {
      normalized[trimmedGroup] = { mode: "all", flags: [] };
    } else if (rawMode === "allow") {
      if (flags.length > 0) {
        normalized[trimmedGroup] = { mode: "allow", flags };
      }
    } else if (flags.length === 0) {
      normalized[trimmedGroup] = { mode: "all", flags: [] };
    } else {
      normalized[trimmedGroup] = { mode: "exclude", flags };
    }
  }
  return normalized;
}

export function readGroupRegionFilterFromStorage(): GroupRegionFilterMap {
  if (typeof localStorage === "undefined") return {};
  try {
    const raw = localStorage.getItem(GROUP_REGION_FILTER_KEY);
    if (!raw) return {};
    return normalizeGroupRegionFilter(JSON.parse(raw));
  } catch {
    return {};
  }
}

export function writeGroupRegionFilterToStorage(
  filter: GroupRegionFilterMap,
): void {
  if (typeof localStorage === "undefined") return;
  const normalized = normalizeGroupRegionFilter(filter);
  localStorage.setItem(GROUP_REGION_FILTER_KEY, JSON.stringify(normalized));
}

/** 将各策略组国家/地区过滤规则同步到磁盘，供备份 zip 打包 */
export async function syncGroupRegionFilterToBackupFile(
  filter?: GroupRegionFilterMap,
) {
  const normalized = normalizeGroupRegionFilter(
    filter ?? readGroupRegionFilterFromStorage(),
  );
  await invoke<void>("save_group_region_filter", {
    filter: normalized,
  });
}

/** 从磁盘读取还原后的策略组国家/地区过滤规则并写回 localStorage */
export async function applyGroupRegionFilterFromBackupFile() {
  const state = await invoke<GroupRegionFilterMap | null>(
    "get_group_region_filter",
  );
  if (state != null) {
    writeGroupRegionFilterToStorage(state);
  }
}

/** 创建任意备份前调用，确保 zip 包含最新 UI 状态 */
export async function prepareBackupUiPreferences() {
  await Promise.all([
    syncConnectionTableUiToBackupFile(),
    syncGroupSubscriptionInclusionToBackupFile(),
    syncGroupRegionFilterToBackupFile(),
  ]);
}
