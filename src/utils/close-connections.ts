import { closeConnection, getConnections } from "tauri-plugin-mihomo-api";

import { isLanSourceIp } from "@/features/lan-devices/model";

import { debugLog } from "./debug";

async function closeConnectionsMatchingWithTag(
  predicate: (conn: IConnectionsItem) => boolean,
  tag: string,
  emptyMatchMessage?: string,
): Promise<number> {
  try {
    const { connections } = await getConnections();
    if (!connections || connections.length === 0) {
      debugLog(`[${tag}] No connections found`);
      return 0;
    }

    const connectionsToClose = connections.filter(predicate);
    if (connectionsToClose.length === 0) {
      if (emptyMatchMessage) {
        debugLog(`[${tag}] ${emptyMatchMessage}`);
      }
      return 0;
    }

    debugLog(`[${tag}] Closing ${connectionsToClose.length} connections`);

    const closePromises = connectionsToClose.map((conn) =>
      closeConnection(conn.id).catch((error) => {
        console.error(`[${tag}] Failed to close connection ${conn.id}:`, error);
        return null;
      }),
    );

    const results = await Promise.allSettled(closePromises);
    const successCount = results.filter(
      (result) => result.status === "fulfilled" && result.value !== null,
    ).length;

    debugLog(
      `[${tag}] Successfully closed ${successCount}/${connectionsToClose.length} connections`,
    );

    return successCount;
  } catch (error) {
    console.error(`[${tag}] Error closing connections:`, error);
    throw error;
  }
}

function extractProcessBasename(processPath: string): string {
  const parts = processPath.split(/[\\/]/);
  return parts[parts.length - 1] ?? "";
}

/**
 * 按自定义条件精确逐条关闭匹配的连接（单条关闭失败容错）。
 */
export async function closeConnectionsMatching(
  predicate: (conn: IConnectionsItem) => boolean,
): Promise<number> {
  return closeConnectionsMatchingWithTag(predicate, "CloseConnectionsMatching");
}

/**
 * 关闭链路中包含任意指定代理组或出口节点名称的连接。
 */
export async function closeConnectionsByChainTargets(
  targets: string[],
): Promise<number> {
  const targetSet = new Set(
    targets
      .filter((name): name is string => typeof name === "string")
      .map((name) => name.trim())
      .filter((name) => name.length > 0),
  );
  if (targetSet.size === 0) {
    return 0;
  }

  return closeConnectionsMatchingWithTag(
    (conn) =>
      Array.isArray(conn.chains) &&
      conn.chains.some((chain) => targetSet.has(chain)),
    "CloseConnectionsByChainTargets",
    "No connections matched target chains",
  );
}

/**
 * 按进程名精确关闭连接（不区分大小写，匹配 metadata.process 或 metadata.processPath basename）。
 */
export async function closeConnectionsByProcess(
  processName: string,
): Promise<number> {
  const needle = processName.trim().toLowerCase();
  if (!needle) {
    return 0;
  }

  return closeConnectionsMatchingWithTag(
    (conn) => {
      const proc = conn.metadata?.process?.trim().toLowerCase() ?? "";
      if (proc && proc === needle) {
        return true;
      }
      const procPath = conn.metadata?.processPath?.trim() ?? "";
      if (!procPath) {
        return false;
      }
      return extractProcessBasename(procPath).trim().toLowerCase() === needle;
    },
    "CloseConnectionsByProcess",
    `No connections matched process ${processName}`,
  );
}

/**
 * 关闭链路中包含指定代理组的连接（手动切换组内节点后使用）。
 */
export async function closeConnectionsForProxyGroup(
  groupName: string,
): Promise<number> {
  if (!groupName) {
    return 0;
  }
  return closeConnectionsMatchingWithTag(
    (conn) => Array.isArray(conn.chains) && conn.chains.includes(groupName),
    "CloseConnectionsForProxyGroup",
    `No connections via group ${groupName}`,
  );
}

/**
 * 关闭所有连接，但排除包含 DIRECT 的连接
 * @returns 返回关闭的连接数量
 */
export async function closeConnectionsExcludingDirect(): Promise<number> {
  return closeConnectionsMatchingWithTag(
    (conn) => Array.isArray(conn.chains) && !conn.chains.includes("DIRECT"),
    "CloseConnections",
    "No connections to close (all are DIRECT)",
  );
}

/**
 * 优先按 ID 精确关闭非 DIRECT 连接；仅在 getConnections 等前置读取异常时安全回退全量关闭。
 * @returns 返回关闭的连接数量；返回 null 表示已走 fallbackCloseAll 回退路径
 */
export async function closeConnectionsExcludingDirectWithFallback(
  fallbackCloseAll: () => Promise<void>,
): Promise<number | null> {
  try {
    return await closeConnectionsExcludingDirect();
  } catch (error) {
    console.warn(
      "[CloseConnections] Falling back to closeAllConnections:",
      error,
    );
    await fallbackCloseAll();
    return null;
  }
}

/**
 * 根据 sourceIP 批量关闭连接
 * @returns 返回关闭的连接数量
 */
export async function closeConnectionsBySourceIp(
  sourceIp: string,
): Promise<number> {
  return closeConnectionsMatchingWithTag(
    (conn) => conn.metadata?.sourceIP === sourceIp,
    "CloseConnectionsBySourceIp",
    `No connections for ${sourceIp}`,
  );
}

/**
 * 关闭全部局域网来源连接
 * @returns 返回关闭的连接数量
 */
export async function closeLanConnections(): Promise<number> {
  return closeConnectionsMatchingWithTag(
    (conn) => isLanSourceIp(conn.metadata?.sourceIP),
    "CloseLanConnections",
    "No LAN connections to close",
  );
}
