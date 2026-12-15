const test = require("node:test");
const assert = require("node:assert/strict");
const createLoader = require("./helpers/load-typescript.cjs");
const {
  loadConnectionMerge,
  connection,
} = require("./helpers/connection-fixture.cjs");

test("unchanged active snapshots retain rows and traffic changes keep metadata", () => {
  const merge = loadConnectionMerge();
  const first = merge({ connections: [connection(1)] });
  const unchanged = merge({ connections: [connection(1)] }, first);
  assert.equal(unchanged.activeConnections, first.activeConnections);
  const traffic = merge({ connections: [connection(1, 1)] }, unchanged);
  assert.equal(
    traffic.activeConnections[0].metadata,
    first.activeConnections[0].metadata,
  );
  assert.equal(traffic.activeConnections[0].curDownload, 100);
});

test("churn moves missing rows into bounded history while keeping surviving order", () => {
  const merge = loadConnectionMerge();
  let previous = merge({ connections: [connection(1), connection(2)] });
  const next = merge({ connections: [connection(3), connection(2)] }, previous);
  assert.deepEqual(
    Array.from(next.activeConnections, (c) => c.id),
    ["2", "3"],
  );
  assert.deepEqual(
    Array.from(next.closedConnections, (c) => c.id),
    ["1"],
  );
  for (let i = 0; i < 70; i++) {
    previous = merge(
      {
        connections: Array.from({ length: 100 }, (_, n) =>
          connection(i * 100 + n),
        ),
      },
      previous,
    );
    assert.ok(previous.closedConnections.length <= 5000);
  }
});

test("compactRejectClosed deduplicates REJECT entries in O(N) keeping newest timestamp", () => {
  const dedupe = createLoader({})("src/utils/reject-closed-dedupe.ts");
  const makeReject = (id, host, closedAt, chain = "REJECT") => ({
    ...connection(id),
    chains: [chain],
    rule: "DOMAIN-SUFFIX",
    rulePayload: "ads.example",
    closedAt,
    metadata: {
      ...connection(id).metadata,
      host,
    },
  });

  const compacted = dedupe.compactRejectClosed([
    makeReject(1, "ad.test", 1000),
    makeReject(2, "ad.test", 3000),
    makeReject(3, "ad.test", 2000),
    { ...connection(4), closedAt: 1500 },
    makeReject(5, "drop.test", 2500, "REJECT-DROP"),
    makeReject(6, "", 1800, "PASS"), // no target -> kept separately
  ]);

  assert.deepEqual(
    Array.from(compacted, (c) => c.id),
    ["2", "4", "5", "6"],
  );
  assert.equal(compacted[0].closedAt, 3000);
});

test("mergeConnectionSnapshot batch-inserts REJECT and non-REJECT closed items without dropping updates", () => {
  const merge = loadConnectionMerge();
  const makeReject = (id, host) => ({
    ...connection(id),
    chains: ["REJECT"],
    rule: "MATCH",
    rulePayload: "",
    metadata: {
      ...connection(id).metadata,
      host,
    },
  });

  const first = merge({
    connections: [
      makeReject(1, "tracker.test"),
      makeReject(2, "banner.test"),
      connection(3),
    ],
  });

  // All 3 close in one snapshot
  const closedAll = merge({ connections: [] }, first);
  assert.equal(closedAll.closedConnections.length, 3);

  // New reject hits for same hosts + another normal connection close in batch
  const second = merge(
    {
      connections: [
        makeReject(4, "tracker.test"),
        makeReject(5, "banner.test"),
        connection(6),
      ],
    },
    closedAll,
  );
  const batchClosed = merge({ connections: [] }, second);
  const ids = Array.from(batchClosed.closedConnections, (c) => c.id).sort();
  assert.deepEqual(ids, ["3", "4", "5", "6"]);
});

test("default closed connections limit is 2000 and unchanged snapshots retain closedConnections reference", () => {
  const settingMod = createLoader({
    "foxact/use-local-storage": { useLocalStorage: () => [null, () => {}] },
  })("src/hooks/use-connection-setting.ts");
  assert.equal(settingMod.DEFAULT_CLOSED_CONNECTIONS_LIMIT, 2000);

  const merge = loadConnectionMerge();
  const first = merge({ connections: [connection(1)] });
  const closed = merge({ connections: [] }, first);
  const next = merge({ connections: [connection(2)] }, closed);
  assert.equal(next.closedConnections, closed.closedConnections);
});

test("filterConnectionsForDisplay preserves zero-copy table fast path and filters TCP/UDP case-insensitively", () => {
  const { filterConnectionsForDisplay } = createLoader({})(
    "src/components/connection/filter-connections.ts",
  );
  const tcpConn = {
    ...connection(1),
    upload: 100,
    download: 200,
    metadata: { ...connection(1).metadata, host: "example.com", network: "tcp" },
  };
  const udpConn = {
    ...connection(2),
    upload: 300,
    download: 400,
    metadata: { ...connection(2).metadata, host: "example.com", network: "UDP" },
  };
  const activeList = [tcpConn, udpConn];
  const snapshot = {
    activeConnections: activeList,
    closedConnections: [tcpConn, udpConn],
  };

  // Default `networkFilter = "all"` on table layout without search must return the exact array reference.
  const fastPath = filterConnectionsForDisplay({
    connections: snapshot,
    connectionsType: "active",
    blockedLanIpSet: new Set(),
    match: () => true,
    orderKey: "default",
    mergeByDomain: false,
    isTableLayout: true,
    hasSearchQuery: false,
  });
  assert.equal(fastPath, activeList);

  const onlyUdp = filterConnectionsForDisplay({
    connections: snapshot,
    connectionsType: "active",
    blockedLanIpSet: new Set(),
    match: () => true,
    orderKey: "default",
    mergeByDomain: false,
    isTableLayout: true,
    hasSearchQuery: false,
    networkFilter: "udp",
  });
  assert.deepEqual(
    onlyUdp.map((c) => c.id),
    ["2"],
  );

  // Protocol filter runs before mergeByDomain on closed connections.
  const mergedUdpClosed = filterConnectionsForDisplay({
    connections: snapshot,
    connectionsType: "closed",
    blockedLanIpSet: new Set(),
    match: () => true,
    orderKey: "default",
    mergeByDomain: true,
    isTableLayout: true,
    hasSearchQuery: false,
    networkFilter: "udp",
  });
  assert.equal(mergedUdpClosed.length, 1);
  assert.equal(mergedUdpClosed[0].download, 400);
});
