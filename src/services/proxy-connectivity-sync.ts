import { invoke } from "@tauri-apps/api/core";

const STORAGE_KEY = "proxy.connectivityStats";

/** 串行化磁盘同步，避免 reload 时读到未写完的统计文件 */
let persistenceSyncChain: Promise<void> = Promise.resolve();

function enqueuePersistenceSync(task: () => Promise<void>): void {
  persistenceSyncChain = persistenceSyncChain.then(task).catch(() => {});
}

/** Serialize a mutation with every queued localStorage-to-disk write. */
export async function runConnectivityPersistenceTransaction(
  task: () => Promise<void>,
): Promise<void> {
  const transaction = persistenceSyncChain.then(task);
  persistenceSyncChain = transaction.catch(() => {});
  await transaction;
}

/** 将 localStorage 中的联通统计同步到数据目录，供 generate/reload 时写入核心顺序（不触发 reload）。 */
export async function syncConnectivityStatsToDisk(): Promise<void> {
  if (typeof window === "undefined") return;
  try {
    const raw =
      localStorage.getItem(STORAGE_KEY) ?? JSON.stringify({ v: 2, data: {} });
    await invoke<void>("sync_connectivity_stats_file", { rawJson: raw });
  } catch {
    // ignore sync failure
  }
}

/** 仅当磁盘为空且无同步元数据时，由 hydrateConnectivityStatsFromDisk 调用将旧 localStorage 迁移到磁盘。 */
export async function syncConnectivityPersistenceToDisk(): Promise<void> {
  await persistenceSyncChain;
}

/** 测速记统计后调度异步同步（仅在遗留空盘迁移路径使用，不阻塞 UI）。 */
export function scheduleConnectivityPersistenceSync(): void {
  enqueuePersistenceSync(() => syncConnectivityStatsToDisk());
}

/** 在触发配置 generate/reload 前等待正在进行的迁移或重置事务完成，不再用陈旧 localStorage 覆写磁盘。 */
export async function flushConnectivityPersistenceSync(): Promise<void> {
  await persistenceSyncChain;
}

/** Atomically publish a reset generation before clearing aggregate counters. */
export async function publishConnectivityReset(
  proxyName?: string,
): Promise<void> {
  await invoke<void>("reset_connectivity_stats_sync_baseline", {
    proxyName: proxyName || null,
  });
}
