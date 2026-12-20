/** 当前会话内、经代理转发（非 DIRECT）的累计上下行字节数 */
export interface NonDirectSessionTraffic {
  download: number;
  upload: number;
}

/**
 * 仅统计非直连（未走 DIRECT）、且在当前会话（sessionStartMs）之后建立的连接流量。
 * 切换 TUN 或重置会话后从 0 重新累计。
 */
type ConnectionTrafficInput = {
  activeConnections?: IConnectionsItem[];
  closedConnections?: IConnectionsItem[];
};

const startMsCache = new WeakMap<IConnectionsItem, number>();
const closedTrafficCache = new WeakMap<
  IConnectionsItem[],
  { sessionStartMs: number; download: number; upload: number }
>();
const snapshotTrafficCache = new WeakMap<
  ConnectionTrafficInput,
  { sessionStartMs: number; result: NonDirectSessionTraffic }
>();

export const getConnectionStartMs = (c: IConnectionsItem): number => {
  const cached = startMsCache.get(c);
  if (cached !== undefined) return cached;
  const ms = new Date(c.start || 0).getTime();
  const safeMs = Number.isFinite(ms) ? ms : 0;
  startMsCache.set(c, safeMs);
  return safeMs;
};

export const computeNonDirectSessionTraffic = (
  connections: ConnectionTrafficInput | undefined,
  sessionStartMs: number,
): NonDirectSessionTraffic => {
  if (!connections) {
    return { download: 0, upload: 0 };
  }
  const cachedSnapshot = snapshotTrafficCache.get(connections);
  if (cachedSnapshot && cachedSnapshot.sessionStartMs === sessionStartMs) {
    return cachedSnapshot.result;
  }
  const active = connections.activeConnections ?? [];
  const closed = connections.closedConnections ?? [];
  let download = 0;
  let upload = 0;
  for (const c of active) {
    if (c.chains?.includes?.("DIRECT")) continue;
    const connStartMs = getConnectionStartMs(c);
    if (connStartMs < sessionStartMs) continue;
    download += c.download ?? 0;
    upload += c.upload ?? 0;
  }
  const cachedClosed = closedTrafficCache.get(closed);
  if (cachedClosed && cachedClosed.sessionStartMs === sessionStartMs) {
    download += cachedClosed.download;
    upload += cachedClosed.upload;
    const result = { download, upload };
    snapshotTrafficCache.set(connections, { sessionStartMs, result });
    return result;
  }
  let closedDownload = 0;
  let closedUpload = 0;
  for (const c of closed) {
    if (c.chains?.includes?.("DIRECT")) continue;
    const connStartMs = getConnectionStartMs(c);
    if (connStartMs < sessionStartMs) continue;
    closedDownload += c.download ?? 0;
    closedUpload += c.upload ?? 0;
  }
  if (connections.closedConnections) {
    closedTrafficCache.set(closed, {
      sessionStartMs,
      download: closedDownload,
      upload: closedUpload,
    });
  }
  download += closedDownload;
  upload += closedUpload;
  const result = { download, upload };
  snapshotTrafficCache.set(connections, { sessionStartMs, result });
  return result;
};
