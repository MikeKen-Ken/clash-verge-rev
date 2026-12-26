const test = require("node:test");
const assert = require("node:assert/strict");
const createLoader = require("./helpers/load-typescript.cjs");
const { connection } = require("./helpers/connection-fixture.cjs");

function loadTracker() {
  return createLoader({})("src/utils/connection-summary.ts");
}

test("ConnectionSummaryTracker tracks non-direct traffic and ignores DIRECT and pre-session connections", () => {
  const { ConnectionSummaryTracker } = loadTracker();
  const base = Date.UTC(2026, 0, 1, 0, 0, 10);
  const tracker = new ConnectionSummaryTracker(base);

  const directConn = {
    ...connection(1),
    chains: ["DIRECT"],
    start: new Date(base + 1000).toISOString(),
    download: 5000,
    upload: 3000,
  };
  const preSessionConn = {
    ...connection(2),
    chains: ["ProxyA"],
    start: new Date(base - 1000).toISOString(),
    download: 9000,
    upload: 4000,
  };
  const activeProxy = {
    ...connection(3),
    chains: ["ProxyA"],
    start: new Date(base + 2000).toISOString(),
    download: 1200,
    upload: 800,
  };

  const s1 = tracker.ingest({
    connections: [directConn, preSessionConn, activeProxy],
  });
  assert.deepEqual({ ...s1 }, {
    activeConnCount: 3,
    nonDirectDownload: 1200,
    nonDirectUpload: 800,
  });

  // Vanished active proxy folds into closed scalar totals without double counting recentClosed.
  const s2 = tracker.ingest({
    connections: [directConn],
    recentClosed: [activeProxy],
  });
  assert.deepEqual({ ...s2 }, {
    activeConnCount: 1,
    nonDirectDownload: 1200,
    nonDirectUpload: 800,
  });

  // Unseen recentClosed non-direct entry is counted once.
  const unseenClosed = {
    ...connection(4),
    chains: ["ProxyB"],
    start: new Date(base + 3000).toISOString(),
    download: 300,
    upload: 100,
  };
  const s3 = tracker.ingest({
    connections: [],
    recentClosed: [unseenClosed, unseenClosed],
  });
  assert.deepEqual({ ...s3 }, {
    activeConnCount: 0,
    nonDirectDownload: 1500,
    nonDirectUpload: 900,
  });
});

test("ConnectionSummaryTracker seedFromFullData and reset preserve continuity", () => {
  const { ConnectionSummaryTracker } = loadTracker();
  const base = Date.UTC(2026, 0, 1, 0, 0, 10);
  const tracker = new ConnectionSummaryTracker(base);

  const active = {
    ...connection(1),
    chains: ["ProxyA"],
    start: new Date(base + 1000).toISOString(),
    download: 400,
    upload: 150,
  };
  const closed = {
    ...connection(2),
    chains: ["ProxyB"],
    start: new Date(base + 500).toISOString(),
    download: 600,
    upload: 250,
  };

  const seeded = tracker.seedFromFullData(
    { activeConnections: [active], closedConnections: [closed] },
    base,
  );
  assert.deepEqual({ ...seeded }, {
    activeConnCount: 1,
    nonDirectDownload: 1000,
    nonDirectUpload: 400,
  });

  // Reset ignores previously accumulated traffic.
  const afterReset = tracker.reset(base + 10_000);
  assert.deepEqual({ ...afterReset }, {
    activeConnCount: 0,
    nonDirectDownload: 0,
    nonDirectUpload: 0,
  });
});

test("ConnectionSummaryTracker evicts oldest seenClosedIds in a sliding window instead of clearing recent IDs", () => {
  const { ConnectionSummaryTracker } = loadTracker();
  const base = Date.UTC(2026, 0, 1, 0, 0, 10);
  const tracker = new ConnectionSummaryTracker(base);

  const makeClosed = (id) => ({
    ...connection(id),
    chains: ["ProxyA"],
    start: new Date(base + 1000).toISOString(),
    download: 10,
    upload: 5,
  });

  // Fill up to MAX_SEEN_CLOSED_IDS (4096).
  const initialBatch = [];
  for (let i = 1; i <= 4096; i++) {
    initialBatch.push(makeClosed(i));
  }
  const filled = tracker.ingest({ connections: [], recentClosed: initialBatch });
  assert.deepEqual({ ...filled }, {
    activeConnCount: 0,
    nonDirectDownload: 4096 * 10,
    nonDirectUpload: 4096 * 5,
  });

  // Trigger eviction with 1 new entry, while replaying recent entries (#4090..#4096).
  const replayRecent = [];
  for (let i = 4090; i <= 4096; i++) {
    replayRecent.push(makeClosed(i));
  }
  replayRecent.push(makeClosed(4097));

  const afterOverflow = tracker.ingest({
    connections: [],
    recentClosed: replayRecent,
  });
  assert.deepEqual({ ...afterOverflow }, {
    activeConnCount: 0,
    nonDirectDownload: 4097 * 10,
    nonDirectUpload: 4097 * 5,
  });
});
