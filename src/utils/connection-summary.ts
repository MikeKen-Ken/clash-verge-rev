import { getConnectionStartMs } from "@/utils/non-direct-session-traffic";

export interface ConnectionSummarySnapshot {
  activeConnCount: number;
  nonDirectDownload: number;
  nonDirectUpload: number;
}

interface TrafficPair {
  download: number;
  upload: number;
}

const MAX_SEEN_CLOSED_IDS = 4096;
const SEEN_CLOSED_EVICT_BATCH = 1024;

const isDirectConnection = (conn: IConnectionsItem): boolean =>
  Boolean(conn.chains?.includes?.("DIRECT"));

/**
 * Lightweight tracker for sidebar / header connection summary.
 * Keeps only per-active-ID (download, upload) numbers and scalar closed totals —
 * no metadata/chains/rule cloning, no closedConnections array, and no IndexedDB writes.
 */
export class ConnectionSummaryTracker {
  private sessionStartMs: number;
  private activeConnCount = 0;
  private closedNonDirectDownload = 0;
  private closedNonDirectUpload = 0;
  private activeNonDirect = new Map<string, TrafficPair>();
  private seenClosedIds = new Set<string>();

  constructor(sessionStartMs: number) {
    this.sessionStartMs = sessionStartMs;
  }

  getSessionStartMs(): number {
    return this.sessionStartMs;
  }

  getSummary(): ConnectionSummarySnapshot {
    let download = this.closedNonDirectDownload;
    let upload = this.closedNonDirectUpload;
    this.activeNonDirect.forEach((pair) => {
      download += pair.download;
      upload += pair.upload;
    });
    return {
      activeConnCount: this.activeConnCount,
      nonDirectDownload: download,
      nonDirectUpload: upload,
    };
  }

  reset(sessionStartMs: number): ConnectionSummarySnapshot {
    this.sessionStartMs = sessionStartMs;
    this.activeConnCount = 0;
    this.closedNonDirectDownload = 0;
    this.closedNonDirectUpload = 0;
    this.activeNonDirect.clear();
    this.seenClosedIds.clear();
    return this.getSummary();
  }

  seedFromFullData(
    data: {
      activeConnections?: IConnectionsItem[];
      closedConnections?: IConnectionsItem[];
    },
    sessionStartMs: number,
  ): ConnectionSummarySnapshot {
    this.sessionStartMs = sessionStartMs;
    this.activeNonDirect.clear();
    this.seenClosedIds.clear();
    this.closedNonDirectDownload = 0;
    this.closedNonDirectUpload = 0;

    const active = data.activeConnections ?? [];
    const closed = data.closedConnections ?? [];
    this.activeConnCount = active.length;

    for (const conn of active) {
      if (!conn.id || isDirectConnection(conn)) continue;
      if (getConnectionStartMs(conn) < sessionStartMs) continue;
      this.activeNonDirect.set(conn.id, {
        download: conn.download ?? 0,
        upload: conn.upload ?? 0,
      });
    }

    for (const conn of closed) {
      if (!conn.id || this.seenClosedIds.has(conn.id)) continue;
      this.trackSeenClosedId(conn.id);
      if (isDirectConnection(conn)) continue;
      if (getConnectionStartMs(conn) < sessionStartMs) continue;
      this.closedNonDirectDownload += conn.download ?? 0;
      this.closedNonDirectUpload += conn.upload ?? 0;
    }

    return this.getSummary();
  }

  ingest(payload: IConnections): ConnectionSummarySnapshot {
    const nextConnections = payload.connections ?? [];
    const nextActive = new Map<string, TrafficPair>();
    const nextActiveIds = new Set<string>();

    for (const conn of nextConnections) {
      if (!conn.id) continue;
      nextActiveIds.add(conn.id);
      if (isDirectConnection(conn)) continue;
      if (getConnectionStartMs(conn) < this.sessionStartMs) continue;
      nextActive.set(conn.id, {
        download: conn.download ?? 0,
        upload: conn.upload ?? 0,
      });
    }

    // Move vanished active non-direct connections into closed scalar totals.
    this.activeNonDirect.forEach((pair, id) => {
      if (!nextActiveIds.has(id) && !this.seenClosedIds.has(id)) {
        this.closedNonDirectDownload += pair.download;
        this.closedNonDirectUpload += pair.upload;
        this.trackSeenClosedId(id);
      }
    });

    // Fold unseen recentClosed entries that didn't appear in active map.
    const recentClosed = payload.recentClosed;
    if (recentClosed && recentClosed.length > 0) {
      for (const conn of recentClosed) {
        if (
          !conn.id ||
          nextActiveIds.has(conn.id) ||
          this.seenClosedIds.has(conn.id)
        ) {
          continue;
        }
        this.trackSeenClosedId(conn.id);
        if (isDirectConnection(conn)) continue;
        if (getConnectionStartMs(conn) < this.sessionStartMs) continue;
        this.closedNonDirectDownload += conn.download ?? 0;
        this.closedNonDirectUpload += conn.upload ?? 0;
      }
    }

    this.activeNonDirect = nextActive;
    this.activeConnCount = nextConnections.length;
    return this.getSummary();
  }

  private trackSeenClosedId(id: string): void {
    if (this.seenClosedIds.has(id)) {
      this.seenClosedIds.delete(id);
      this.seenClosedIds.add(id);
      return;
    }
    if (this.seenClosedIds.size >= MAX_SEEN_CLOSED_IDS) {
      let evicted = 0;
      for (const oldest of this.seenClosedIds) {
        this.seenClosedIds.delete(oldest);
        evicted += 1;
        if (evicted >= SEEN_CLOSED_EVICT_BATCH) break;
      }
    }
    this.seenClosedIds.add(id);
  }
}

export const summaryEquals = (
  a: ConnectionSummarySnapshot,
  b: ConnectionSummarySnapshot,
): boolean =>
  a.activeConnCount === b.activeConnCount &&
  a.nonDirectDownload === b.nonDirectDownload &&
  a.nonDirectUpload === b.nonDirectUpload;
