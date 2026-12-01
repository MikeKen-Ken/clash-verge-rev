import { invoke } from "@tauri-apps/api/core";

/** 与 connection-table.tsx 中 useLocalStorage 键名一致 */
export const CONNECTION_TABLE_ORDER_KEY = "connection-table-order";
export const CONNECTION_TABLE_VISIBILITY_KEY = "connection-table-visibility";
export const GROUP_SUBSCRIPTION_INCLUSION_KEY =
  "profiles.groupSubscriptionInclusion";

export type ConnectionTableVisibility = Record<string, boolean>;
export type GroupSubscriptionInclusionMap = Record<
  string,
  Record<string, boolean>
>;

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
    const excluded: Record<string, boolean> = {};
    for (const [uid, included] of Object.entries(subs)) {
      if (uid.trim() && included === false) {
        excluded[uid] = false;
      }
    }
    if (Object.keys(excluded).length > 0) {
      normalized[trimmedGroup] = excluded;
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

/** 创建任意备份前调用，确保 zip 包含最新 UI 状态 */
export async function prepareBackupUiPreferences() {
  await Promise.all([
    syncConnectionTableUiToBackupFile(),
    syncGroupSubscriptionInclusionToBackupFile(),
  ]);
}
