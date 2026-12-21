const test = require("node:test");
const assert = require("node:assert/strict");
const createLoader = require("./helpers/load-typescript.cjs");

function loadCloseConnections(options = {}) {
  const closedIds = [];
  const consoleErrors = [];
  const consoleWarnings = [];
  const getConnectionsCalls = { count: 0 };

  const getConnectionsImpl =
    options.getConnections ??
    (async () => {
      getConnectionsCalls.count += 1;
      return { connections: options.connections ?? [] };
    });

  const closeConnectionImpl =
    options.closeConnection ??
    (async (id) => {
      if (options.failIds?.has(id)) {
        throw new Error(`close failed for ${id}`);
      }
      closedIds.push(id);
    });

  const loader = createLoader(
    {
      "tauri-plugin-mihomo-api": {
        getConnections: async () => {
          getConnectionsCalls.count += 1;
          return getConnectionsImpl();
        },
        closeConnection: closeConnectionImpl,
      },
      "@/features/lan-devices/model": {
        isLanSourceIp: (ip) =>
          typeof ip === "string" && ip.startsWith("192.168."),
      },
      "./debug": {
        debugLog: () => {},
      },
    },
    {
      console: {
        error: (...args) => consoleErrors.push(args),
        warn: (...args) => consoleWarnings.push(args),
        log: () => {},
      },
    },
  );

  const mod = loader("src/utils/close-connections.ts");
  return { mod, closedIds, consoleErrors, consoleWarnings, getConnectionsCalls };
}

function makeConn(id, chains, metadata = {}) {
  return {
    id,
    chains,
    upload: 0,
    download: 0,
    start: "2026-01-01T00:00:00Z",
    rule: "",
    rulePayload: "",
    metadata: {
      network: "tcp",
      type: "HTTP",
      host: "example.com",
      sourceIP: "127.0.0.1",
      sourcePort: "12345",
      destinationPort: "443",
      ...metadata,
    },
  };
}

test("empty or missing connections returns 0 without calling closeConnection", async () => {
  const { mod, closedIds } = loadCloseConnections({ connections: [] });
  assert.equal(await mod.closeConnectionsExcludingDirect(), 0);
  assert.equal(await mod.closeConnectionsMatching(() => true), 0);
  assert.equal(await mod.closeConnectionsByChainTargets(["Proxy"]), 0);
  assert.equal(await mod.closeConnectionsByProcess("chrome.exe"), 0);
  assert.deepEqual(closedIds, []);

  const missing = loadCloseConnections({
    getConnections: async () => ({}),
  });
  assert.equal(await missing.mod.closeConnectionsMatching(() => true), 0);
  assert.deepEqual(missing.closedIds, []);
});

test("closeConnectionsExcludingDirect closes only non-DIRECT connections", async () => {
  const { mod, closedIds } = loadCloseConnections({
    connections: [
      makeConn("c1", ["DIRECT"]),
      makeConn("c2", ["NodeA", "ProxyGroup"]),
      makeConn("c3", ["NodeB", "DIRECT"]),
      makeConn("c4", ["NodeC", "Google"]),
      { id: "c5", metadata: { sourceIP: "127.0.0.1" } },
    ],
  });

  const count = await mod.closeConnectionsExcludingDirect();
  assert.equal(count, 2);
  assert.deepEqual(closedIds.sort(), ["c2", "c4"]);
});

test("closeConnectionsByChainTargets trims, dedupes, ignores empties, and matches group or exit node", async () => {
  const { mod, closedIds, getConnectionsCalls } = loadCloseConnections({
    connections: [
      makeConn("c1", ["ExitUS", "ChainGroup"]),
      makeConn("c2", ["ExitJP", "OtherGroup"]),
      makeConn("c3", ["DIRECT"]),
      makeConn("c4", ["ExitUS", "AnotherGroup"]),
    ],
  });

  assert.equal(await mod.closeConnectionsByChainTargets(["", "   "]), 0);
  assert.equal(getConnectionsCalls.count, 0);

  const count = await mod.closeConnectionsByChainTargets([
    "  ChainGroup  ",
    "ExitJP",
    "ExitJP",
    "",
  ]);
  assert.equal(count, 2);
  assert.deepEqual(closedIds.sort(), ["c1", "c2"]);
});

test("closeConnectionsByProcess matches metadata.process and processPath basename case-insensitively", async () => {
  const { mod, closedIds, getConnectionsCalls } = loadCloseConnections({
    connections: [
      makeConn("c1", ["Proxy"], { process: "Chrome.exe" }),
      makeConn("c2", ["Proxy"], {
        processPath: "C:\\Program Files\\Google\\Chrome\\chrome.exe",
      }),
      makeConn("c3", ["Proxy"], {
        processPath: "/usr/local/bin/CURL",
      }),
      makeConn("c4", ["Proxy"], {
        process: "firefox.exe",
        processPath: "/usr/bin/firefox",
      }),
    ],
  });

  assert.equal(await mod.closeConnectionsByProcess("   "), 0);
  assert.equal(getConnectionsCalls.count, 0);

  const chromeCount = await mod.closeConnectionsByProcess("CHROME.EXE");
  assert.equal(chromeCount, 2);
  assert.deepEqual(closedIds.sort(), ["c1", "c2"]);

  closedIds.length = 0;
  const curlCount = await mod.closeConnectionsByProcess("curl");
  assert.equal(curlCount, 1);
  assert.deepEqual(closedIds, ["c3"]);
});

test("single closeConnection error is tolerated and remaining matching connections still close", async () => {
  const { mod, closedIds, consoleErrors } = loadCloseConnections({
    connections: [
      makeConn("ok1", ["Proxy"]),
      makeConn("bad1", ["Proxy"]),
      makeConn("ok2", ["Proxy"]),
      makeConn("direct1", ["DIRECT"]),
    ],
    failIds: new Set(["bad1"]),
  });

  const count = await mod.closeConnectionsExcludingDirect();
  assert.equal(count, 2);
  assert.deepEqual(closedIds.sort(), ["ok1", "ok2"]);
  assert.equal(consoleErrors.length, 1);
});

test("closeConnectionsExcludingDirectWithFallback returns count on success and falls back only when getConnections fails", async () => {
  let fallbackCalls = 0;
  const ok = loadCloseConnections({
    connections: [makeConn("d1", ["DIRECT"])],
  });
  const okCount = await ok.mod.closeConnectionsExcludingDirectWithFallback(
    async () => {
      fallbackCalls += 1;
    },
  );
  assert.equal(okCount, 0);
  assert.equal(fallbackCalls, 0);

  const partial = loadCloseConnections({
    connections: [makeConn("p1", ["Proxy"]), makeConn("p2", ["Proxy"])],
    failIds: new Set(["p1"]),
  });
  const partialCount =
    await partial.mod.closeConnectionsExcludingDirectWithFallback(async () => {
      fallbackCalls += 1;
    });
  assert.equal(partialCount, 1);
  assert.equal(fallbackCalls, 0);

  const failing = loadCloseConnections({
    getConnections: async () => {
      throw new Error("mihomo ipc unavailable");
    },
  });
  const fallbackResult =
    await failing.mod.closeConnectionsExcludingDirectWithFallback(async () => {
      fallbackCalls += 1;
    });
  assert.equal(fallbackResult, null);
  assert.equal(fallbackCalls, 1);
  assert.equal(failing.consoleWarnings.length, 1);
});

test("existing exports remain intact (proxy group, source IP, LAN connections)", async () => {
  const { mod, closedIds } = loadCloseConnections({
    connections: [
      makeConn("g1", ["ExitA", "Google"], { sourceIP: "192.168.1.10" }),
      makeConn("g2", ["ExitB", "Auto"], { sourceIP: "10.0.0.2" }),
      makeConn("g3", ["DIRECT"], { sourceIP: "192.168.1.20" }),
    ],
  });

  assert.equal(await mod.closeConnectionsForProxyGroup(""), 0);
  assert.equal(await mod.closeConnectionsForProxyGroup("Google"), 1);
  assert.deepEqual(closedIds, ["g1"]);

  closedIds.length = 0;
  assert.equal(await mod.closeConnectionsBySourceIp("10.0.0.2"), 1);
  assert.deepEqual(closedIds, ["g2"]);

  closedIds.length = 0;
  assert.equal(await mod.closeLanConnections(), 2);
  assert.deepEqual(closedIds.sort(), ["g1", "g3"]);
});
