const assert = require("node:assert/strict");
const test = require("node:test");
const createLoader = require("./helpers/load-typescript.cjs");
const noop = async () => {};
const load = () =>
  createLoader({
    "@/services/proxy-connectivity-stats": {
      hydrateConnectivityStatsFromDisk: noop,
    },
    "@/utils/debug": { debugLog: noop },
    "tauri-plugin-mihomo-api": {
      delayProxyByName: async () => ({ delay: 75 }),
    },
  })("src/services/delay.ts").default;

test("new automatic success replaces cached timeout in cards and shared lookups", () => {
  const manager = load();
  const cached = manager.setDelay("node", "group", 0);
  const proxy = {
    name: "node",
    history: [
      { time: new Date(cached.updatedAt + 1000).toISOString(), delay: 75 },
    ],
  };
  assert.equal(manager.getDelayFix(proxy, "group"), 75);
  assert.equal(manager.getProxyDelayUpdate(proxy, "group").delay, 75);
  manager.syncProxyTopo({ node: proxy }, []);
  assert.equal(manager.getDelayUpdate("node", "group").delay, 75);
});

test("new automatic failure replaces cached success, older history does not", () => {
  const manager = load();
  const cached = manager.setDelay("node", "group", 75);
  const proxy = {
    name: "node",
    history: [
      { time: new Date(cached.updatedAt - 1000).toISOString(), delay: 0 },
    ],
  };
  assert.equal(manager.getDelayFix(proxy, "group"), 75);
  proxy.history[0].time = new Date(cached.updatedAt + 1000).toISOString();
  assert.equal(manager.getDelayFix(proxy, "group"), 1e6);
});

test("in-flight tests and valid cache survive stale or malformed snapshots", () => {
  const manager = load();
  const cached = manager.setDelay("node", "group", -2);
  const proxy = {
    name: "node",
    history: [
      { time: new Date(cached.updatedAt + 1000).toISOString(), delay: 75 },
    ],
  };
  assert.equal(manager.getDelayFix(proxy, "group"), -2);
  manager.setDelay("node", "group", 80);
  proxy.history[0].time = "invalid";
  assert.equal(manager.getDelayFix(proxy, "group"), 80);
});

test("cross-group bulk reuse ignores short-timeout timeouts for longer-timeout groups", async () => {
  let probeCalls = 0;
  let nextDelay = 0;
  const mod = createLoader({
    "@/services/proxy-connectivity-stats": {
      hydrateConnectivityStatsFromDisk: noop,
    },
    "@/utils/debug": { debugLog: noop },
    "tauri-plugin-mihomo-api": {
      delayProxyByName: async () => {
        probeCalls += 1;
        return { delay: nextDelay };
      },
    },
  })("src/services/delay.ts");
  const manager = mod.default;
  const reuseMap = new Map();

  // 1500ms group times out (delay=0) -> 5000ms group must NOT reuse that timeout and should re-probe.
  nextDelay = 0;
  await manager.checkListDelay(["node"], "Download-Auto", 1500, {
    bulkReuseMap: reuseMap,
  });
  assert.equal(probeCalls, 1);
  assert.deepEqual(
    Array.from(manager.listNamesMissingBulkReuse(["node"], reuseMap, 5000)),
    ["node"],
  );

  // Re-probe succeeds at 1800ms for 5000ms group.
  nextDelay = 1800;
  await manager.checkListDelay(["node"], "Auto", 5000, {
    bulkReuseMap: reuseMap,
  });
  assert.equal(probeCalls, 2);
  assert.equal(manager.getDelayUpdate("node", "Auto").delay, 1800);

  // Positive latency IS reused by another 1500ms group without probing again, and judged against 1500ms.
  assert.deepEqual(
    Array.from(manager.listNamesMissingBulkReuse(["node"], reuseMap, 1500)),
    [],
  );
  await manager.checkListDelay(["node"], "Google", 1500, {
    bulkReuseMap: reuseMap,
  });
  assert.equal(probeCalls, 2);
  assert.equal(manager.getDelayUpdate("node", "Google").delay, 1800);

  // A 5000ms timeout IS reused by a stricter 1500ms group without re-probing.
  const strictMap = new Map([
    ["slow", { delay: 0, updatedAt: Date.now(), timeoutMs: 5000 }],
  ]);
  assert.equal(mod.canReuseBulkDelay(strictMap.get("slow"), 1500), true);
  assert.equal(mod.canReuseBulkDelay({ delay: 0, updatedAt: Date.now(), timeoutMs: 1500 }, 5000), false);
});

test("delay timeout default and concurrency presets stay within safe practical bounds", () => {
  const storage = new Map([["health_check_concurrency", "200"]]);
  const mod = createLoader(
    {
      "@/services/proxy-connectivity-stats": {
        hydrateConnectivityStatsFromDisk: noop,
      },
      "@/utils/debug": { debugLog: noop },
      "tauri-plugin-mihomo-api": {
        delayProxyByName: async () => ({ delay: 75 }),
      },
    },
    {
      window: {},
      localStorage: {
        getItem: (k) => (storage.has(k) ? storage.get(k) : null),
        setItem: (k, v) => storage.set(k, String(v)),
      },
    },
  )("src/services/delay.ts");

  assert.equal(mod.DEFAULT_GROUP_TIMEOUT_MS, 2000);
  assert.deepEqual(Array.from(mod.DELAY_CHECK_CONCURRENCY_PRESETS), [10, 20, 30, 50, 100]);
  assert.equal(mod.getDelayCheckConcurrency(), 30);
  assert.equal(storage.get("health_check_concurrency"), "30");

  mod.setDelayCheckConcurrency(200);
  assert.equal(mod.getDelayCheckConcurrency(), 30);
  mod.setDelayCheckConcurrency(150);
  assert.equal(mod.getDelayCheckConcurrency(), 30);
  mod.setDelayCheckConcurrency(20);
  assert.equal(mod.getDelayCheckConcurrency(), 20);
});
