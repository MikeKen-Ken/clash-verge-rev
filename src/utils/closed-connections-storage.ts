/** One authoritative closed-history record, with throttled atomic snapshot writes. */
const DB_NAME = "verge_connections";
const DB_VERSION = 1;
const STORE_NAME = "closed";
const KEY = "list";
const SNAPSHOT_KEY = "snapshot";
export const CONNECTION_PERSIST_THROTTLE_MS = 30_000;

export interface ConnectionSnapshot {
  uploadTotal: number;
  downloadTotal: number;
  activeConnections: IConnectionsItem[];
  closedConnections: IConnectionsItem[];
}
export interface ConnectionPersistOptions {
  immediate?: boolean;
}
type StoredSnapshot = Omit<ConnectionSnapshot, "closedConnections">;
let pendingClosed: IConnectionsItem[] | null = null;
let pendingSnapshot: StoredSnapshot | null = null;
let latestClosed: IConnectionsItem[] | null = null;
let lastWrittenClosed: IConnectionsItem[] | null = null;
let lastWrittenClosedSig: number | null = null;
let lastWrittenActiveConnections: IConnectionsItem[] | null = null;
let lastWrittenActiveSig: number | null = null;
let dbPromise: Promise<IDBDatabase> | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;
let lifecycleHooked = false;
let writes: Promise<void> = Promise.resolve();

function hashStrInto(hash: number, str: string): number {
  let h = hash;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h;
}

function hashNumInto(hash: number, value: number): number {
  let h = hash;
  h ^= value | 0;
  h = Math.imul(h, 0x01000193);
  h ^= Math.floor(value / 0x100000000) | 0;
  h = Math.imul(h, 0x01000193);
  return h;
}

function computeClosedSignature(items: IConnectionsItem[]): number {
  let h = 0x811c9dc5;
  h = hashNumInto(h, items.length);
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    h = hashStrInto(h, item.id ?? "");
    h = hashNumInto(h, item.closedAt ?? 0);
    h = hashNumInto(h, item.upload ?? 0);
    h = hashNumInto(h, item.download ?? 0);
  }
  return h >>> 0;
}

function computeActiveSignature(items: IConnectionsItem[]): number {
  let h = 0x811c9dc5;
  h = hashNumInto(h, items.length);
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    h = hashStrInto(h, item.id ?? "");
    h = hashNumInto(h, item.upload ?? 0);
    h = hashNumInto(h, item.download ?? 0);
  }
  return h >>> 0;
}

function openDb(): Promise<IDBDatabase> {
  if (typeof window === "undefined" || !window.indexedDB) {
    return Promise.reject(new Error("IndexedDB not available"));
  }
  if (dbPromise) return dbPromise;
  const promise = new Promise<IDBDatabase>((resolve, reject) => {
    const req = window.indexedDB.open(DB_NAME, DB_VERSION);
    req.onerror = () => {
      dbPromise = null;
      reject(req.error);
    };
    req.onblocked = () => {
      dbPromise = null;
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onclose = () => {
        if (dbPromise === promise) dbPromise = null;
      };
      db.onversionchange = () => {
        db.close();
        if (dbPromise === promise) dbPromise = null;
      };
      resolve(db);
    };
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME))
        db.createObjectStore(STORE_NAME);
    };
  });
  dbPromise = promise;
  return promise;
}

function schedulePersist() {
  if (!lifecycleHooked && typeof window !== "undefined") {
    lifecycleHooked = true;
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") void flushConnectionPersist();
    });
    window.addEventListener("pagehide", () => {
      void flushConnectionPersist();
    });
  }
  if (timer == null) {
    timer = setTimeout(() => {
      void flushConnectionPersist();
    }, CONNECTION_PERSIST_THROTTLE_MS);
  }
}

async function writeNow(
  closed: IConnectionsItem[] | null,
  snapshot: StoredSnapshot | null,
) {
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    // Request success is not a commit: an aborted transaction must not resolve early.
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
    tx.onerror = () => reject(tx.error);
    const store = tx.objectStore(STORE_NAME);
    if (closed != null) {
      store.put(closed, KEY);
    }
    if (snapshot != null) {
      store.put(snapshot, SNAPSHOT_KEY);
    }
  });
}

/** Serialize flushes so an older write cannot overtake an explicit clear. */
export function flushConnectionPersist(): Promise<void> {
  if (timer != null) clearTimeout(timer);
  timer = null;
  const closed = pendingClosed;
  const snapshot = pendingSnapshot;
  pendingClosed = null;
  pendingSnapshot = null;

  let writeClosed = closed != null && closed !== lastWrittenClosed;
  let nextClosedSig: number | null = null;
  if (writeClosed && closed != null) {
    nextClosedSig = computeClosedSignature(closed);
    if (nextClosedSig === lastWrittenClosedSig) {
      lastWrittenClosed = closed;
      writeClosed = false;
    }
  }

  let writeSnapshot =
    snapshot != null &&
    snapshot.activeConnections !== lastWrittenActiveConnections;
  let nextActiveSig: number | null = null;
  if (writeSnapshot && snapshot != null) {
    nextActiveSig = computeActiveSignature(snapshot.activeConnections);
    if (nextActiveSig === lastWrittenActiveSig) {
      lastWrittenActiveConnections = snapshot.activeConnections;
      writeSnapshot = false;
    }
  }

  if (!writeClosed && !writeSnapshot) return writes;
  writes = writes
    .then(() =>
      writeNow(writeClosed ? closed : null, writeSnapshot ? snapshot : null),
    )
    .then(() => {
      if (writeClosed) {
        lastWrittenClosed = closed;
        lastWrittenClosedSig = nextClosedSig;
      }
      if (writeSnapshot && snapshot != null) {
        lastWrittenActiveConnections = snapshot.activeConnections;
        lastWrittenActiveSig = nextActiveSig;
      }
    })
    .catch(() => {
      // Best-effort storage; allow a later snapshot to retry after a failure.
      if (latestClosed === closed) latestClosed = null;
      if (writeClosed) {
        lastWrittenClosed = null;
        lastWrittenClosedSig = null;
      }
      if (writeSnapshot) {
        lastWrittenActiveConnections = null;
        lastWrittenActiveSig = null;
      }
    });
  return writes;
}

export function setClosedConnectionsInStorage(
  closed: IConnectionsItem[],
  options?: ConnectionPersistOptions,
): Promise<void> {
  if (latestClosed === closed && lastWrittenClosed === closed) {
    return options?.immediate ? writes : Promise.resolve();
  }
  latestClosed = closed;
  pendingClosed = closed;
  schedulePersist();
  return options?.immediate ? flushConnectionPersist() : Promise.resolve();
}

export function setConnectionSnapshot(
  data: ConnectionSnapshot,
  options?: ConnectionPersistOptions,
): void {
  const closedUnchanged =
    latestClosed === data.closedConnections &&
    lastWrittenClosed === data.closedConnections;
  const activeUnchanged =
    lastWrittenActiveConnections === data.activeConnections;
  if (closedUnchanged && activeUnchanged) {
    pendingClosed = null;
    pendingSnapshot = null;
    if (timer != null) {
      clearTimeout(timer);
      timer = null;
    }
    if (options?.immediate) void flushConnectionPersist();
    return;
  }
  // Immutable snapshots reuse history when it has not changed.
  if (data.closedConnections === lastWrittenClosed) {
    latestClosed = data.closedConnections;
    pendingClosed = null;
  } else if (latestClosed !== data.closedConnections) {
    latestClosed = data.closedConnections;
    pendingClosed = data.closedConnections;
  }
  if (activeUnchanged) {
    pendingSnapshot = null;
  } else {
    pendingSnapshot = {
      uploadTotal: 0,
      downloadTotal: 0,
      activeConnections: data.activeConnections,
    };
  }
  if (pendingClosed == null && pendingSnapshot == null) {
    if (timer != null) {
      clearTimeout(timer);
      timer = null;
    }
    if (options?.immediate) void flushConnectionPersist();
    return;
  }
  schedulePersist();
  if (options?.immediate) void flushConnectionPersist();
}

export async function readConnectionStorageState(): Promise<{
  snapshot: ConnectionSnapshot | null;
  closed: IConnectionsItem[];
}> {
  await writes;
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readonly");
    const store = tx.objectStore(STORE_NAME);
    const snapshotRequest = store.get(SNAPSHOT_KEY);
    const closedRequest = store.get(KEY);
    tx.onabort = () => reject(tx.error);
    tx.onerror = () => reject(tx.error);
    tx.oncomplete = () => {
      const raw = snapshotRequest.result as ConnectionSnapshot | undefined;
      // Legacy embedded history is a fallback only. An explicit empty list wins.
      const closed = Array.isArray(closedRequest.result)
        ? closedRequest.result
        : Array.isArray(raw?.closedConnections)
          ? raw.closedConnections
          : [];
      resolve({
        closed,
        snapshot:
          raw && typeof raw === "object"
            ? {
                uploadTotal: 0,
                downloadTotal: 0,
                activeConnections: Array.isArray(raw.activeConnections)
                  ? raw.activeConnections
                  : [],
                closedConnections: closed,
              }
            : null,
      });
    };
  });
}

export async function getConnectionSnapshot(): Promise<ConnectionSnapshot | null> {
  try {
    return (await readConnectionStorageState()).snapshot;
  } catch {
    return null;
  }
}
export async function getClosedConnectionsFromStorage(): Promise<
  IConnectionsItem[]
> {
  try {
    return (await readConnectionStorageState()).closed;
  } catch {
    return [];
  }
}
