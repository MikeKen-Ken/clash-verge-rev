const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const createLoader = require("./helpers/load-typescript.cjs");

const repoRoot = path.resolve(__dirname, "../..");
const jsYaml = require(
  path.join(repoRoot, "clash-verge-rev/node_modules/js-yaml"),
);

function createMemoryStorage(initial = {}) {
  const store = new Map(Object.entries(initial));
  return {
    getItem(key) {
      return store.has(key) ? store.get(key) : null;
    },
    setItem(key, value) {
      store.set(key, String(value));
    },
    removeItem(key) {
      store.delete(key);
    },
    clear() {
      store.clear();
    },
  };
}

function loadGoogleRegionModules(options = {}) {
  const storage = createMemoryStorage(options.initialStorage);
  const profilesData = options.profilesData ?? {
    items: [],
    current: undefined,
  };
  const proxiesData = options.proxiesData ?? { proxies: {} };
  const fileMap = new Map(Object.entries(options.files ?? {}));
  const groupInclusion = options.groupInclusion ?? {};
  const notices = [];
  const dispatchedEvents = [];

  const windowObj = {
    localStorage: storage,
    dispatchEvent: (evt) => {
      dispatchedEvents.push(evt?.type || evt);
    },
  };

  const loader = createLoader(
    {
      "js-yaml": { default: jsYaml, ...jsYaml },
      swr: { mutate: async () => {} },
      "tauri-plugin-mihomo-api": {
        getProxies: async () => proxiesData,
      },
      "@/services/cmds": {
        checkProxyGoogleRegion:
          options.checkProxyGoogleRegion ??
          (async () => ({
            status: "ok",
            supported: true,
            region: "JP",
            latencyMs: 50,
          })),
        getProfiles: options.getProfiles ?? (async () => profilesData),
        createProfile: async () => {},
        deleteProfile: async () => {},
        enhanceProfiles: async () => {},
        exportRuntimeYamlWebdav: async () => {},
        getVergeConfig: async () => ({}),
        patchProfile: async () => {},
        patchProfilesConfig: async () => {},
        readProfileFile: async (uid) => {
          if (!fileMap.has(uid)) {
            throw new Error(`Missing profile file: ${uid}`);
          }
          return fileMap.get(uid);
        },
        saveProfileFile: async () => {},
      },
      "@/services/notice-service": {
        showNotice: {
          info: (msg) => notices.push(["info", msg]),
          success: (msg) => notices.push(["success", msg]),
          error: (msg) => notices.push(["error", msg]),
        },
      },
      "@/services/proxy-connectivity-stats": {
        buildConnectivityScoreContext: () => ({
          priorDelayMs: 400,
          scoreFor: () => 0.5,
        }),
      },
      "@/services/proxy-connectivity-sync": {
        publishConnectivityReset: async () => {},
        runConnectivityPersistenceTransaction: async (fn) => fn(),
        scheduleConnectivityPersistenceSync: () => {},
      },
      "@tauri-apps/api/core": {
        invoke: async () => null,
      },
      "@/services/ui-preferences-backup": {
        GROUP_SUBSCRIPTION_ALL_SENTINEL: "__all__",
        normalizeGroupSubscriptionInclusion: (raw) => raw ?? {},
        readGroupSubscriptionInclusionFromStorage: () => groupInclusion,
        syncGroupSubscriptionInclusionToBackupFile: async () => {},
        writeGroupSubscriptionInclusionToStorage: () => {},
        normalizeGroupRegionFilter: (raw) => raw ?? {},
        readGroupRegionFilterFromStorage: () =>
          options.groupRegionFilter ?? {},
        syncGroupRegionFilterToBackupFile: async () => {},
        writeGroupRegionFilterToStorage: () => {},
      },
      "@/services/webdav-status": {
        isHttpsWebdavUrl: () => false,
        isWebdavConfigured: () => false,
      },
      "@/utils/debug": {
        debugLog: () => {},
      },
    },
    {
      localStorage: storage,
      window: windowObj,
      AbortController,
      CustomEvent: class CustomEvent {
        constructor(type) {
          this.type = type;
        }
      },
    },
  );

  const checkMod = loader("src/services/google-region-check.ts");
  const allowlistMod = loader("src/services/google-node-allowlist.ts");
  return { checkMod, allowlistMod, storage, notices, dispatchedEvents };
}

test("buildGoogleNodeFingerprint is stable across name re-indexing and disambiguates SNI/path", () => {
  const { allowlistMod } = loadGoogleRegionModules();
  const nodeA1 = {
    name: "🇺🇸 SubA 01",
    type: "vless",
    server: "198.51.100.10",
    port: 443,
    servername: "cdn1.example.com",
  };
  const nodeA2Renamed = {
    name: "🇺🇸 SubA 02",
    type: "VLESS",
    server: "198.51.100.10",
    port: 443,
    servername: "CDN1.EXAMPLE.COM",
  };
  const nodeB = {
    name: "🇺🇸 SubA 01",
    type: "vless",
    server: "198.51.100.10",
    port: 443,
    servername: "cdn2.example.com",
  };

  assert.equal(
    allowlistMod.buildGoogleNodeFingerprint(nodeA1),
    allowlistMod.buildGoogleNodeFingerprint(nodeA2Renamed),
  );
  assert.notEqual(
    allowlistMod.buildGoogleNodeFingerprint(nodeA1),
    allowlistMod.buildGoogleNodeFingerprint(nodeB),
  );
});

test("isProxyAllowedByGoogleAllowlist enforces strict fingerprint matching and blocks untested new nodes reusing old names", () => {
  const { allowlistMod } = loadGoogleRegionModules();
  const okNode = {
    name: "🇯🇵 SubA 02",
    type: "vmess",
    server: "203.0.113.20",
    port: 8443,
  };
  const allowlist = allowlistMod.buildGoogleNodeAllowlistFromNodes([
    {
      proxyName: okNode.name,
      fingerprint: allowlistMod.buildGoogleNodeFingerprint(okNode),
    },
  ]);

  assert.equal(
    allowlistMod.isProxyAllowedByGoogleAllowlist(
      { ...okNode, name: "🇯🇵 SubA 01" },
      allowlist,
    ),
    true,
  );
  assert.equal(
    allowlistMod.isProxyAllowedByGoogleAllowlist(
      {
        name: "🇯🇵 SubA 02",
        type: "vmess",
        server: "203.0.113.99",
        port: 8443,
      },
      allowlist,
    ),
    false,
  );
  assert.equal(
    allowlistMod.isProxyAllowedByGoogleAllowlist(
      { name: "🇯🇵 SubA 02" },
      allowlist,
    ),
    true,
  );
});

test("multi-round probing catches probabilistic CN node on round 2 and quarantines it for 7 days", async () => {
  const { checkMod } = loadGoogleRegionModules();
  const callsByNode = new Map();
  const nowMs = 1_700_000_000_000;

  const cfg = checkMod.saveGoogleCheckConfig({
    probesPerNode: 2,
    quarantineDays: 7,
    targetCleanCount: 0,
    minCleanNodes: 1,
    concurrency: 2,
  });

  const report = await checkMod.runGoogleRegionCheck({
    config: cfg,
    pacingMs: 0,
    nowFn: () => nowMs,
    candidates: [
      {
        proxyName: "🇯🇵 Clean 01",
        fingerprint: "ss|192.0.2.1:443",
        flag: "🇯🇵",
        subscriptionUid: "sub_a",
        subscriptionName: "SubA",
      },
      {
        proxyName: "🇺🇸 FlakyCN 01",
        fingerprint: "ss|192.0.2.2:443",
        flag: "🇺🇸",
        subscriptionUid: "sub_b",
        subscriptionName: "SubB",
      },
    ],
    probeFn: async (proxyName) => {
      const count = (callsByNode.get(proxyName) ?? 0) + 1;
      callsByNode.set(proxyName, count);
      if (proxyName === "🇺🇸 FlakyCN 01") {
        if (count === 1) {
          return { status: "ok", supported: true, region: "US", latencyMs: 60 };
        }
        return {
          status: "cn_blocked",
          supported: false,
          region: "CN",
          reason: "Gemini detected region CN",
          latencyMs: 70,
        };
      }
      return { status: "ok", supported: true, region: "JP", latencyMs: 50 };
    },
  });

  assert.equal(callsByNode.get("🇯🇵 Clean 01"), 2);
  assert.equal(callsByNode.get("🇺🇸 FlakyCN 01"), 2);

  const byName = Object.fromEntries(report.nodes.map((n) => [n.proxyName, n]));
  assert.equal(byName["🇯🇵 Clean 01"].status, "ok");
  assert.equal(byName["🇯🇵 Clean 01"].roundsPassed, 2);
  assert.equal(byName["🇺🇸 FlakyCN 01"].status, "cn_blocked");
  assert.ok(byName["🇺🇸 FlakyCN 01"].quarantineUntil > nowMs);

  const qMap = checkMod.loadGoogleNodeQuarantine(nowMs);
  assert.ok(qMap["ss|192.0.2.2:443"]);
  assert.equal(
    qMap["ss|192.0.2.2:443"].expiresAt,
    nowMs + 7 * 24 * 60 * 60 * 1000,
  );
});

test("7-day quarantine skips blocked nodes without probing, expires after 7 days, and never quarantines unreachable/inconclusive", async () => {
  const { checkMod } = loadGoogleRegionModules();
  const baseNow = 1_700_000_000_000;
  const DAY = 24 * 60 * 60 * 1000;

  const cfg = checkMod.saveGoogleCheckConfig({
    probesPerNode: 1,
    quarantineDays: 7,
    targetCleanCount: 0,
    minCleanNodes: 1,
    concurrency: 2,
  });

  const candidates = [
    {
      proxyName: "🇯🇵 Clean 01",
      fingerprint: "ss|192.0.2.1:443",
      flag: "🇯🇵",
      subscriptionUid: "sub_a",
      subscriptionName: "SubA",
    },
    {
      proxyName: "🇺🇸 Blocked 01",
      fingerprint: "ss|192.0.2.2:443",
      flag: "🇺🇸",
      subscriptionUid: "sub_b",
      subscriptionName: "SubB",
    },
    {
      proxyName: "🇸🇬 Timeout 01",
      fingerprint: "ss|192.0.2.3:443",
      flag: "🇸🇬",
      subscriptionUid: "sub_c",
      subscriptionName: "SubC",
    },
  ];

  // Run 1 at day 0
  await checkMod.runGoogleRegionCheck({
    config: cfg,
    pacingMs: 0,
    nowFn: () => baseNow,
    candidates,
    probeFn: async (name) => {
      if (name === "🇺🇸 Blocked 01") {
        return { status: "cn_blocked", supported: false, region: "CN", latencyMs: 50 };
      }
      if (name === "🇸🇬 Timeout 01") {
        return { status: "unreachable", supported: false, error: "timeout", latencyMs: 5000 };
      }
      return { status: "ok", supported: true, region: "JP", latencyMs: 50 };
    },
  });

  // Run 2 at day 3: Blocked 01 must be skipped (quarantined), Timeout 01 must be retried!
  const run2Calls = [];
  const report2 = await checkMod.runGoogleRegionCheck({
    config: cfg,
    pacingMs: 0,
    nowFn: () => baseNow + 3 * DAY,
    candidates,
    probeFn: async (name) => {
      run2Calls.push(name);
      return { status: "ok", supported: true, region: "SG", latencyMs: 50 };
    },
  });

  assert.deepEqual(run2Calls.sort(), ["🇯🇵 Clean 01", "🇸🇬 Timeout 01"].sort());
  const byName2 = Object.fromEntries(report2.nodes.map((n) => [n.proxyName, n]));
  assert.equal(byName2["🇺🇸 Blocked 01"].status, "quarantined");
  assert.equal(byName2["🇸🇬 Timeout 01"].status, "ok");

  // Run 3 at day 8 (expired): Blocked 01 becomes eligible again
  const run3Calls = [];
  const report3 = await checkMod.runGoogleRegionCheck({
    config: cfg,
    pacingMs: 0,
    nowFn: () => baseNow + 8 * DAY,
    candidates,
    probeFn: async (name) => {
      run3Calls.push(name);
      return { status: "ok", supported: true, region: "US", latencyMs: 50 };
    },
  });

  assert.ok(run3Calls.includes("🇺🇸 Blocked 01"));
  const byName3 = Object.fromEntries(report3.nodes.map((n) => [n.proxyName, n]));
  assert.equal(byName3["🇺🇸 Blocked 01"].status, "ok");
});

test("targetCleanCount stops early once enough round-robin clean nodes pass and leaves rest skipped", async () => {
  const { checkMod } = loadGoogleRegionModules();
  const cfg = checkMod.saveGoogleCheckConfig({
    probesPerNode: 2,
    quarantineDays: 7,
    targetCleanCount: 3,
    minCleanNodes: 2,
    concurrency: 3,
  });

  // 12 candidates interleaved round-robin across 3 subscriptions
  const candidates = [];
  for (let round = 1; round <= 4; round++) {
    for (const sub of ["A", "B", "C"]) {
      candidates.push({
        proxyName: `🇯🇵 Sub${sub} 0${round}`,
        fingerprint: `ss|192.0.2.${round}${sub.charCodeAt(0)}:443`,
        flag: "🇯🇵",
        subscriptionUid: `sub_${sub.toLowerCase()}`,
        subscriptionName: `Sub${sub}`,
      });
    }
  }

  const probed = [];
  const report = await checkMod.runGoogleRegionCheck({
    config: cfg,
    pacingMs: 0,
    candidates,
    probeFn: async (name) => {
      probed.push(name);
      return { status: "ok", supported: true, region: "JP", latencyMs: 40 };
    },
  });

  const okNodes = report.nodes.filter((n) => n.status === "ok");
  const skippedNodes = report.nodes.filter((n) => n.status === "skipped");
  assert.ok(okNodes.length >= 3 && okNodes.length <= 5);
  assert.ok(skippedNodes.length >= 7);
  // First 3 clean nodes come from all 3 subscriptions (balanced)
  const okSubs = new Set(okNodes.map((n) => n.subscriptionUid));
  assert.deepEqual(Array.from(okSubs).sort(), ["sub_a", "sub_b", "sub_c"]);
  assert.ok(probed.length <= 10);
});

test("per-subscription concurrency is strictly capped at 2 while different subscriptions run concurrently", async () => {
  const { checkMod } = loadGoogleRegionModules();
  const cfg = checkMod.saveGoogleCheckConfig({
    probesPerNode: 1,
    quarantineDays: 7,
    targetCleanCount: 0,
    minCleanNodes: 1,
    concurrency: 6,
  });

  const candidates = [
    {
      proxyName: "🇯🇵 SubA 01",
      fingerprint: "ss|10.0.0.1:443",
      flag: "🇯🇵",
      subscriptionUid: "sub_a",
      subscriptionName: "SubA",
    },
    {
      proxyName: "🇯🇵 SubB 01",
      fingerprint: "ss|10.0.0.2:443",
      flag: "🇯🇵",
      subscriptionUid: "sub_b",
      subscriptionName: "SubB",
    },
    {
      proxyName: "🇺🇸 SubA 02",
      fingerprint: "ss|10.0.0.3:443",
      flag: "🇺🇸",
      subscriptionUid: "sub_a",
      subscriptionName: "SubA",
    },
    {
      proxyName: "🇺🇸 SubB 02",
      fingerprint: "ss|10.0.0.4:443",
      flag: "🇺🇸",
      subscriptionUid: "sub_b",
      subscriptionName: "SubB",
    },
    {
      proxyName: "🇸🇬 SubA 03",
      fingerprint: "ss|10.0.0.5:443",
      flag: "🇸🇬",
      subscriptionUid: "sub_a",
      subscriptionName: "SubA",
    },
  ];

  const inFlightBySub = new Map();
  const maxBySub = new Map();
  let globalInFlight = 0;
  let maxGlobalInFlight = 0;

  await checkMod.runGoogleRegionCheck({
    config: cfg,
    pacingMs: 0,
    candidates,
    probeFn: async (name) => {
      const sub = name.includes("SubA") ? "sub_a" : "sub_b";
      const curSub = (inFlightBySub.get(sub) ?? 0) + 1;
      inFlightBySub.set(sub, curSub);
      maxBySub.set(sub, Math.max(maxBySub.get(sub) ?? 0, curSub));

      globalInFlight += 1;
      maxGlobalInFlight = Math.max(maxGlobalInFlight, globalInFlight);

      await new Promise((r) => setTimeout(r, 25));

      globalInFlight -= 1;
      inFlightBySub.set(sub, inFlightBySub.get(sub) - 1);
      return { status: "ok", supported: true, region: "JP", latencyMs: 25 };
    },
  });

  assert.equal(maxBySub.get("sub_a"), 2);
  assert.ok(maxBySub.get("sub_b") <= 2);
  assert.ok(maxGlobalInFlight >= 3);
});

test("minimum floor rescue re-probes oldest quarantined nodes first when clean nodes fall below minCleanNodes", async () => {
  const { checkMod } = loadGoogleRegionModules();
  const nowMs = 1_700_000_000_000;
  const DAY = 24 * 60 * 60 * 1000;

  checkMod.saveGoogleNodeQuarantine({
    "ss|192.0.2.10:443": {
      key: "ss|192.0.2.10:443",
      proxyName: "🇯🇵 OldestQuarantined",
      fingerprint: "ss|192.0.2.10:443",
      status: "cn_blocked",
      region: "CN",
      quarantinedAt: nowMs - 5 * DAY,
      expiresAt: nowMs + 2 * DAY,
    },
    "ss|192.0.2.11:443": {
      key: "ss|192.0.2.11:443",
      proxyName: "🇺🇸 NewerQuarantined",
      fingerprint: "ss|192.0.2.11:443",
      status: "cn_blocked",
      region: "CN",
      quarantinedAt: nowMs - 1 * DAY,
      expiresAt: nowMs + 6 * DAY,
    },
  });

  const cfg = checkMod.saveGoogleCheckConfig({
    probesPerNode: 2,
    quarantineDays: 7,
    targetCleanCount: 5,
    minCleanNodes: 1,
    concurrency: 1,
  });

  const rescueOrder = [];
  const report = await checkMod.runGoogleRegionCheck({
    config: cfg,
    pacingMs: 0,
    nowFn: () => nowMs,
    candidates: [
      {
        proxyName: "🇸🇬 FreshBad",
        fingerprint: "ss|192.0.2.1:443",
        flag: "🇸🇬",
        subscriptionUid: "sub_a",
        subscriptionName: "SubA",
      },
      {
        proxyName: "🇺🇸 NewerQuarantined",
        fingerprint: "ss|192.0.2.11:443",
        flag: "🇺🇸",
        subscriptionUid: "sub_b",
        subscriptionName: "SubB",
      },
      {
        proxyName: "🇯🇵 OldestQuarantined",
        fingerprint: "ss|192.0.2.10:443",
        flag: "🇯🇵",
        subscriptionUid: "sub_c",
        subscriptionName: "SubC",
      },
    ],
    probeFn: async (name) => {
      if (name === "🇸🇬 FreshBad") {
        return { status: "cn_blocked", supported: false, region: "CN", latencyMs: 50 };
      }
      rescueOrder.push(name);
      if (name === "🇯🇵 OldestQuarantined") {
        return { status: "ok", supported: true, region: "JP", latencyMs: 40 };
      }
      return { status: "cn_blocked", supported: false, region: "CN", latencyMs: 50 };
    },
  });

  assert.equal(report.rescueAttempted, true);
  assert.equal(rescueOrder[0], "🇯🇵 OldestQuarantined");

  const byName = Object.fromEntries(report.nodes.map((n) => [n.proxyName, n]));
  assert.equal(byName["🇯🇵 OldestQuarantined"].status, "ok");

  // Promoted node is removed from quarantine, while untouched NewerQuarantined remains quarantined
  const remainingQ = checkMod.loadGoogleNodeQuarantine(nowMs);
  assert.equal(remainingQ["ss|192.0.2.10:443"], undefined);
  assert.ok(remainingQ["ss|192.0.2.11:443"]);
});

test("fingerprint deduplication probes identical exit once per round and mirrors verdict to siblings", async () => {
  const { checkMod } = loadGoogleRegionModules();
  const cfg = checkMod.saveGoogleCheckConfig({
    probesPerNode: 2,
    quarantineDays: 7,
    targetCleanCount: 0,
    minCleanNodes: 1,
    concurrency: 2,
  });

  const probedNames = [];
  const report = await checkMod.runGoogleRegionCheck({
    config: cfg,
    pacingMs: 0,
    candidates: [
      {
        proxyName: "🇯🇵 SubA 01",
        fingerprint: "ss|198.51.100.50:443",
        flag: "🇯🇵",
        subscriptionUid: "sub_a",
        subscriptionName: "SubA",
      },
      {
        proxyName: "🇯🇵 SubB 01",
        fingerprint: "ss|198.51.100.50:443",
        flag: "🇯🇵",
        subscriptionUid: "sub_b",
        subscriptionName: "SubB",
      },
    ],
    probeFn: async (name) => {
      probedNames.push(name);
      return { status: "ok", supported: true, region: "JP", latencyMs: 35 };
    },
  });

  assert.deepEqual(probedNames, ["🇯🇵 SubA 01", "🇯🇵 SubA 01"]);
  assert.equal(report.nodes[0].status, "ok");
  assert.equal(report.nodes[1].status, "ok");
  assert.equal(report.nodes[1].roundsPassed, 2);
});

test("runGoogleRegionCheck supports onlyRetestFailedOrUntested and autoApply preserves old allowlist when 0 pass", async () => {
  const { checkMod, allowlistMod } = loadGoogleRegionModules();
  const cfg = checkMod.saveGoogleCheckConfig({
    probesPerNode: 1,
    quarantineDays: 0,
    targetCleanCount: 0,
    minCleanNodes: 1,
    concurrency: 2,
  });

  const candidates = [
    {
      proxyName: "🇯🇵 SubA 01",
      fingerprint: "ss|192.0.2.1:443",
      flag: "🇯🇵",
      subscriptionUid: "sub_a",
      subscriptionName: "SubA",
    },
    {
      proxyName: "🇸🇬 SubB 01",
      fingerprint: "ss|192.0.2.3:443",
      flag: "🇸🇬",
      subscriptionUid: "sub_b",
      subscriptionName: "SubB",
    },
  ];

  let mergeCalls = 0;
  await checkMod.runGoogleRegionCheck({
    config: cfg,
    pacingMs: 0,
    candidates,
    autoApply: true,
    applyMergedProfileFn: async () => {
      mergeCalls += 1;
    },
    probeFn: async (name) =>
      name === "🇯🇵 SubA 01"
        ? { status: "ok", supported: true, region: "JP", latencyMs: 50 }
        : { status: "unreachable", supported: false, error: "timeout", latencyMs: 5000 },
  });
  assert.equal(mergeCalls, 1);

  const retestCalls = [];
  const report2 = await checkMod.runGoogleRegionCheck({
    config: cfg,
    pacingMs: 0,
    candidates,
    onlyRetestFailedOrUntested: true,
    autoApply: true,
    applyMergedProfileFn: async () => {
      mergeCalls += 1;
    },
    probeFn: async (name) => {
      retestCalls.push(name);
      return { status: "ok", supported: true, region: "SG", latencyMs: 60 };
    },
  });

  assert.deepEqual(retestCalls, ["🇸🇬 SubB 01"]);
  assert.equal(mergeCalls, 2);
  assert.deepEqual(
    Array.from(checkMod.getRecommendedSelectedNodeKeys(report2)).sort(),
    ["ss|192.0.2.1:443", "ss|192.0.2.3:443"],
  );

  // If 0 pass in a standalone run, existing allowlist must NOT be overwritten
  await checkMod.runGoogleRegionCheck({
    config: cfg,
    pacingMs: 0,
    candidates: [
      {
        proxyName: "🇺🇸 Bad 01",
        fingerprint: "ss|192.0.2.99:443",
        flag: "🇺🇸",
        subscriptionUid: "sub_x",
        subscriptionName: "SubX",
      },
    ],
    autoApply: true,
    applyMergedProfileFn: async () => {
      mergeCalls += 1;
    },
    probeFn: async () => ({
      status: "cn_blocked",
      supported: false,
      region: "CN",
      latencyMs: 50,
    }),
  });
  assert.equal(mergeCalls, 2);
  assert.deepEqual(
    Array.from(allowlistMod.loadGoogleNodeAllowlist().fingerprints).sort(),
    ["ss|192.0.2.1:443", "ss|192.0.2.3:443"],
  );
});

test("GoogleCheckConfig clamps all wave, quarantine, concurrency, and schedule fields", () => {
  const { checkMod, dispatchedEvents } = loadGoogleRegionModules();
  const def = checkMod.loadGoogleCheckConfig();
  assert.equal(def.probesPerNode, 3);
  assert.equal(def.quarantineDays, 7);
  assert.equal(def.concurrency, 12);
  assert.equal(def.targetCleanCount, 0);
  assert.equal(def.minCleanNodes, 10);
  assert.equal(def.autoCheckIntervalHours, 6);

  const saved = checkMod.saveGoogleCheckConfig({
    probesPerNode: 99,
    quarantineDays: -5,
    concurrency: 99,
    targetCleanCount: 999,
    minCleanNodes: 0,
    autoCheckIntervalHours: 500,
  });
  assert.equal(saved.probesPerNode, 10);
  assert.equal(saved.quarantineDays, 0);
  assert.equal(saved.concurrency, 16);
  assert.equal(saved.targetCleanCount, 100);
  assert.equal(saved.minCleanNodes, 1);
  assert.equal(saved.autoCheckIntervalHours, 168);
  assert.ok(
    dispatchedEvents.includes(checkMod.GOOGLE_CHECK_CONFIG_UPDATED_EVENT),
  );
});

test("shouldRunScheduledGoogleCheck enforces enable flag, running lock, failure backoff, and interval", () => {
  const { checkMod } = loadGoogleRegionModules();
  const hour = 60 * 60 * 1000;
  const now = 100 * hour;

  assert.equal(
    checkMod.shouldRunScheduledGoogleCheck({
      enabled: false,
      intervalHours: 24,
      lastRunAtMs: 0,
      lastFailureAtMs: 0,
      nowMs: now,
      isRunning: false,
    }),
    false,
  );
  assert.equal(
    checkMod.shouldRunScheduledGoogleCheck({
      enabled: true,
      intervalHours: 24,
      lastRunAtMs: 0,
      lastFailureAtMs: 0,
      nowMs: now,
      isRunning: true,
    }),
    false,
  );
  assert.equal(
    checkMod.shouldRunScheduledGoogleCheck({
      enabled: true,
      intervalHours: 24,
      lastRunAtMs: 0,
      lastFailureAtMs: now - 10 * 60 * 1000,
      nowMs: now,
      isRunning: false,
    }),
    false,
  );
  assert.equal(
    checkMod.shouldRunScheduledGoogleCheck({
      enabled: true,
      intervalHours: 24,
      lastRunAtMs: now - 12 * hour,
      lastFailureAtMs: 0,
      nowMs: now,
      isRunning: false,
    }),
    false,
  );
  assert.equal(
    checkMod.shouldRunScheduledGoogleCheck({
      enabled: true,
      intervalHours: 24,
      lastRunAtMs: now - 25 * hour,
      lastFailureAtMs: 0,
      nowMs: now,
      isRunning: false,
    }),
    true,
  );
});

test("resolveGoogleCandidateNodes respects Layer 1 Google group inclusion, region filter, reads Auto, and attaches fingerprints", async () => {
  const { checkMod: defaultCheckMod } = loadGoogleRegionModules({
    profilesData: {
      current: "primary_local",
      items: [
        { uid: "primary_local", type: "local", name: "MainLocal" },
        { uid: "sub_active", type: "remote", name: "机场A" },
      ],
    },
    proxiesData: {
      proxies: {
        Auto: {
          all: [
            "🇯🇵 机场A 01",
            "🇺🇸 机场A 02",
            "🇨🇺 机场A 03",
            "🇲🇲 机场A 04",
            "🇭🇰 机场A 05",
            "DIRECT",
          ],
        },
      },
    },
  });
  const defaultCandidates = await defaultCheckMod.resolveGoogleCandidateNodes();
  assert.deepEqual(
    Array.from(defaultCandidates, (c) => c.proxyName),
    ["🇯🇵 机场A 01", "🇺🇸 机场A 02"],
  );

  const { checkMod } = loadGoogleRegionModules({
    initialStorage: {
      "profiles.mergeInclusion": JSON.stringify({
        vps_opted_in: true,
      }),
    },
    groupInclusion: {
      Google: {
        sub_excluded_from_google: false,
      },
    },
    groupRegionFilter: {
      Google: { mode: "all", flags: [] },
    },
    profilesData: {
      current: "primary_local",
      items: [
        { uid: "primary_local", type: "local", name: "MainLocal" },
        { uid: "vps_opted_in", type: "local", name: "自建VPS" },
        { uid: "sub_active", type: "remote", name: "机场A" },
        { uid: "sub_excluded_from_google", type: "remote", name: "机场C" },
      ],
    },
    files: {
      primary_local: `proxies:
  - name: "🇯🇵 自建VPS 01"
    type: vless
    server: 198.51.100.1
    port: 443
  - name: "🇺🇸 机场A 01"
    type: ss
    server: 192.0.2.2
    port: 8388
`,
    },
    proxiesData: {
      proxies: {
        Auto: {
          all: [
            "🇭🇰 自建VPS 01",
            "🇯🇵 自建VPS 01",
            "🇺🇸 机场A 01",
            "🇨🇺 机场A 02",
            "🇲🇲 机场A 03",
            "🇭🇰 机场A 04",
            "🇺🇸 机场C 01",
            "DIRECT",
          ],
        },
        Google: {
          all: ["🇯🇵 自建VPS 01"],
        },
      },
    },
  });

  const candidates = await checkMod.resolveGoogleCandidateNodes();
  assert.deepEqual(
    Array.from(candidates, (c) => ({
      proxyName: c.proxyName,
      fingerprint: c.fingerprint,
      subscriptionUid: c.subscriptionUid,
    })),
    [
      {
        proxyName: "🇯🇵 自建VPS 01",
        fingerprint: "vless|198.51.100.1:443",
        subscriptionUid: "vps_opted_in",
      },
      {
        proxyName: "🇺🇸 机场A 01",
        fingerprint: "ss|192.0.2.2:8388",
        subscriptionUid: "sub_active",
      },
    ],
  );
});

test("buildGoogleNodeFingerprint distinguishes relay nodes with different uuid/password and allowlist matches names too", () => {
  const { allowlistMod } = loadGoogleRegionModules();
  const fpA = allowlistMod.buildGoogleNodeFingerprint({
    type: "vless",
    server: "relay.example.com",
    port: 443,
    uuid: "11111111-1111-1111-1111-111111111111",
    "reality-opts": { "short-id": "aaaa" },
  });
  const fpB = allowlistMod.buildGoogleNodeFingerprint({
    type: "vless",
    server: "relay.example.com",
    port: 443,
    uuid: "22222222-2222-2222-2222-222222222222",
    "reality-opts": { "short-id": "bbbb" },
  });
  assert.notEqual(fpA, fpB);

  const allowlist = allowlistMod.normalizeGoogleNodeAllowlist({
    enabled: true,
    updatedAt: Date.now(),
    fingerprints: [fpA],
    names: ["🇯🇵 NameFallback 01"],
  });
  // Strict fingerprint check rejects untested node reusing an allowed name when it has a distinct fingerprint,
  // while matching nodes without computable fingerprints (e.g. name-only placeholder) by name.
  assert.equal(
    allowlistMod.isProxyAllowedByGoogleAllowlist(
      {
        name: "🇯🇵 NameFallback 01",
        type: "ss",
        server: "198.51.100.99",
        port: 8388,
      },
      allowlist,
    ),
    false,
  );
  assert.equal(
    allowlistMod.isProxyAllowedByGoogleAllowlist(
      { name: "🇯🇵 NameFallback 01" },
      allowlist,
    ),
    true,
  );
});

test("superseded runGoogleRegionCheck does not clobber newer run report", async () => {
  const { checkMod } = loadGoogleRegionModules();
  let releaseFirst;
  const firstGate = new Promise((resolve) => {
    releaseFirst = resolve;
  });

  const run1 = checkMod.runGoogleRegionCheck({
    pacingMs: 0,
    candidates: [
      {
        proxyName: "🇯🇵 Run1 01",
        fingerprint: "ss|192.0.2.10:443",
        flag: "🇯🇵",
        subscriptionUid: "sub1",
        subscriptionName: "Sub1",
      },
    ],
    config: { ...checkMod.DEFAULT_GOOGLE_CHECK_CONFIG, probesPerNode: 1 },
    probeFn: async () => {
      await firstGate;
      return { status: "ok", supported: true, region: "JP", latencyMs: 40 };
    },
  });

  await new Promise((r) => setTimeout(r, 15));

  const run2 = checkMod.runGoogleRegionCheck({
    pacingMs: 0,
    candidates: [
      {
        proxyName: "🇺🇸 Run2 01",
        fingerprint: "ss|192.0.2.20:443",
        flag: "🇺🇸",
        subscriptionUid: "sub2",
        subscriptionName: "Sub2",
      },
    ],
    config: { ...checkMod.DEFAULT_GOOGLE_CHECK_CONFIG, probesPerNode: 1 },
    probeFn: async () => ({
      status: "ok",
      supported: true,
      region: "US",
      latencyMs: 30,
    }),
  });

  const report2 = await run2;
  assert.equal(report2.nodes[0].proxyName, "🇺🇸 Run2 01");

  releaseFirst();
  await run1;

  const latest = checkMod.getGoogleCheckReport();
  assert.equal(latest.nodes[0].proxyName, "🇺🇸 Run2 01");
  assert.equal(latest.aborted, false);
});

test("matchLiveProxiesToSubscriptions recognizes multi-flag transit nodes via exit flag", () => {
  const { checkMod } = loadGoogleRegionModules();
  const matched = checkMod.matchLiveProxiesToSubscriptions(
    [{ uid: "sub_a", name: "专线" }],
    ["🇭🇰➡️🇯🇵 专线 01", "🇯🇵➡️🇭🇰 专线 02"],
  );
  assert.deepEqual(
    Array.from(matched.get("sub_a"), (item) => ({ ...item })),
    [{ proxyName: "🇭🇰➡️🇯🇵 专线 01", flag: "🇯🇵" }],
  );
});

test("early throw in resolveGoogleCandidateNodes or applyMergedProfileFn clears running state without deadlock", async () => {
  let shouldThrowProfiles = true;
  const { checkMod } = loadGoogleRegionModules({
    getProfiles: async () => {
      if (shouldThrowProfiles) {
        throw new Error("profiles unavailable");
      }
      return { items: [], current: undefined };
    },
  });

  await assert.rejects(
    () =>
      checkMod.runGoogleRegionCheck({
        pacingMs: 0,
        config: { ...checkMod.DEFAULT_GOOGLE_CHECK_CONFIG, probesPerNode: 1 },
      }),
    /profiles unavailable/,
  );
  assert.equal(checkMod.isGoogleRegionCheckRunning(), false);

  shouldThrowProfiles = false;
  await assert.rejects(
    () =>
      checkMod.runGoogleRegionCheck({
        pacingMs: 0,
        autoApply: true,
        candidates: [
          {
            proxyName: "🇯🇵 Clean 01",
            fingerprint: "ss|192.0.2.30:443",
            flag: "🇯🇵",
            subscriptionUid: "sub1",
            subscriptionName: "Sub1",
          },
        ],
        config: { ...checkMod.DEFAULT_GOOGLE_CHECK_CONFIG, probesPerNode: 1 },
        probeFn: async () => ({
          status: "ok",
          supported: true,
          region: "JP",
          latencyMs: 25,
        }),
        applyMergedProfileFn: async () => {
          throw new Error("merge failed");
        },
      }),
    /merge failed/,
  );
  assert.equal(checkMod.isGoogleRegionCheckRunning(), false);

  const recoveryReport = await checkMod.runGoogleRegionCheck({
    pacingMs: 0,
    candidates: [
      {
        proxyName: "🇯🇵 Clean 01",
        fingerprint: "ss|192.0.2.30:443",
        flag: "🇯🇵",
        subscriptionUid: "sub1",
        subscriptionName: "Sub1",
      },
    ],
    config: { ...checkMod.DEFAULT_GOOGLE_CHECK_CONFIG, probesPerNode: 1 },
    probeFn: async () => ({
      status: "ok",
      supported: true,
      region: "JP",
      latencyMs: 25,
    }),
  });
  assert.equal(checkMod.isGoogleRegionCheckRunning(), false);
  assert.equal(recoveryReport.nodes[0].status, "ok");
});

test("superseded run during applyMergedProfileFn does not set autoApplied or clear newer run", async () => {
  const { checkMod } = loadGoogleRegionModules();
  let releaseApply;
  const applyGate = new Promise((resolve) => {
    releaseApply = resolve;
  });

  const run1 = checkMod.runGoogleRegionCheck({
    pacingMs: 0,
    autoApply: true,
    candidates: [
      {
        proxyName: "🇯🇵 Run1 01",
        fingerprint: "ss|192.0.2.40:443",
        flag: "🇯🇵",
        subscriptionUid: "sub1",
        subscriptionName: "Sub1",
      },
    ],
    config: { ...checkMod.DEFAULT_GOOGLE_CHECK_CONFIG, probesPerNode: 1 },
    probeFn: async () => ({
      status: "ok",
      supported: true,
      region: "JP",
      latencyMs: 20,
    }),
    applyMergedProfileFn: async () => {
      await applyGate;
    },
  });

  await new Promise((r) => setTimeout(r, 15));

  let releaseRun2Probe;
  const run2ProbeGate = new Promise((resolve) => {
    releaseRun2Probe = resolve;
  });
  const run2 = checkMod.runGoogleRegionCheck({
    pacingMs: 0,
    candidates: [
      {
        proxyName: "🇺🇸 Run2 01",
        fingerprint: "ss|192.0.2.41:443",
        flag: "🇺🇸",
        subscriptionUid: "sub2",
        subscriptionName: "Sub2",
      },
    ],
    config: { ...checkMod.DEFAULT_GOOGLE_CHECK_CONFIG, probesPerNode: 1 },
    probeFn: async () => {
      await run2ProbeGate;
      return { status: "ok", supported: true, region: "US", latencyMs: 30 };
    },
  });

  releaseApply();
  const report1 = await run1;
  assert.notEqual(report1.autoApplied, true);
  assert.equal(checkMod.isGoogleRegionCheckRunning(), true);

  releaseRun2Probe();
  const report2 = await run2;
  assert.equal(report2.nodes[0].proxyName, "🇺🇸 Run2 01");
  assert.equal(checkMod.isGoogleRegionCheckRunning(), false);
});

test("legacy config migration upgrades v1/v3/v4 defaults to v5 while preserving custom values and post-migration edits", () => {
  const { checkMod, storage } = loadGoogleRegionModules();

  storage.setItem(
    checkMod.GOOGLE_CHECK_CONFIG_STORAGE_KEY,
    JSON.stringify({
      url: "https://gemini.google.com/?hl=en",
      probesPerNode: 2,
      targetCleanCount: 10,
      quarantineDays: 7,
    }),
  );
  const migratedV1 = checkMod.loadGoogleCheckConfig();
  assert.equal(migratedV1.probesPerNode, 3);
  assert.equal(migratedV1.targetCleanCount, 0);
  assert.equal(migratedV1.minCleanNodes, 10);
  assert.equal(migratedV1.concurrency, 12);

  // Explicit v3 config migrates default targetCleanCount 30 -> 0 while keeping explicit probesPerNode 2.
  storage.setItem(
    checkMod.GOOGLE_CHECK_CONFIG_STORAGE_KEY,
    JSON.stringify({
      configVersion: 3,
      url: "https://gemini.google.com/?hl=en",
      probesPerNode: 2,
      targetCleanCount: 30,
      minCleanNodes: 5,
      concurrency: 4,
      quarantineDays: 7,
    }),
  );
  const migratedV3 = checkMod.loadGoogleCheckConfig();
  assert.equal(migratedV3.probesPerNode, 2);
  assert.equal(migratedV3.targetCleanCount, 0);
  assert.equal(migratedV3.minCleanNodes, 10);
  assert.equal(migratedV3.concurrency, 12);

  // Explicit v4 config upgrades v4 defaults (probesPerNode 5, minCleanNodes 5, concurrency 4) -> v5 defaults.
  storage.setItem(
    checkMod.GOOGLE_CHECK_CONFIG_STORAGE_KEY,
    JSON.stringify({
      configVersion: 4,
      url: "https://gemini.google.com/?hl=en",
      probesPerNode: 5,
      targetCleanCount: 0,
      minCleanNodes: 5,
      concurrency: 4,
      quarantineDays: 7,
    }),
  );
  const migratedV4 = checkMod.loadGoogleCheckConfig();
  assert.equal(migratedV4.probesPerNode, 3);
  assert.equal(migratedV4.targetCleanCount, 0);
  assert.equal(migratedV4.minCleanNodes, 10);
  assert.equal(migratedV4.concurrency, 12);

  // Explicit choice after migration (e.g. 5 rounds, 30 target, 5 min, 8 concurrency) must be preserved.
  checkMod.saveGoogleCheckConfig({
    probesPerNode: 5,
    targetCleanCount: 30,
    minCleanNodes: 5,
    concurrency: 8,
  });
  const afterEdit = checkMod.loadGoogleCheckConfig();
  assert.equal(afterEdit.probesPerNode, 5);
  assert.equal(afterEdit.targetCleanCount, 30);
  assert.equal(afterEdit.minCleanNodes, 5);
  assert.equal(afterEdit.concurrency, 8);

  // Legacy custom values (non-default in v3/v4) are preserved during v4->v5 migration.
  storage.setItem(
    checkMod.GOOGLE_CHECK_CONFIG_STORAGE_KEY,
    JSON.stringify({
      configVersion: 4,
      url: "https://gemini.google.com/?hl=en",
      probesPerNode: 4,
      targetCleanCount: 18,
      minCleanNodes: 8,
      concurrency: 8,
      quarantineDays: 7,
    }),
  );
  const migratedCustom = checkMod.loadGoogleCheckConfig();
  assert.equal(migratedCustom.probesPerNode, 4);
  assert.equal(migratedCustom.targetCleanCount, 18);
  assert.equal(migratedCustom.minCleanNodes, 8);
  assert.equal(migratedCustom.concurrency, 8);
});

test("manual runGoogleRegionCheck defaults to 3 rounds and honors saved probesPerNode without explicit config", async () => {
  const { checkMod } = loadGoogleRegionModules();
  const candidates = [
    {
      proxyName: "🇯🇵 Manual 01",
      fingerprint: "ss|192.0.2.50:443",
      flag: "🇯🇵",
      subscriptionUid: "sub_a",
      subscriptionName: "SubA",
    },
  ];

  let defaultProbeCount = 0;
  const defaultReport = await checkMod.runGoogleRegionCheck({
    triggeredBy: "manual",
    pacingMs: 0,
    candidates,
    probeFn: async () => {
      defaultProbeCount += 1;
      return { status: "ok", supported: true, region: "JP", latencyMs: 30 };
    },
  });
  assert.equal(defaultProbeCount, 3);
  assert.equal(defaultReport.totalRounds, 3);
  assert.equal(defaultReport.nodes[0].roundsPassed, 3);
  assert.equal(defaultReport.nodes[0].roundsRequired, 3);

  checkMod.saveGoogleCheckConfig({ probesPerNode: 5 });
  let savedProbeCount = 0;
  const savedReport = await checkMod.runGoogleRegionCheck({
    triggeredBy: "manual",
    pacingMs: 0,
    candidates,
    probeFn: async () => {
      savedProbeCount += 1;
      return { status: "ok", supported: true, region: "JP", latencyMs: 30 };
    },
  });
  assert.equal(savedProbeCount, 5);
  assert.equal(savedReport.totalRounds, 5);
  assert.equal(savedReport.nodes[0].roundsPassed, 5);
  assert.equal(savedReport.nodes[0].roundsRequired, 5);
});

test("onlyRetestFailedOrUntested re-probes previous ok nodes when probesPerNode increases", async () => {
  const { checkMod } = loadGoogleRegionModules();
  const candidates = [
    {
      proxyName: "🇯🇵 Upgrade 01",
      fingerprint: "ss|192.0.2.60:443",
      flag: "🇯🇵",
      subscriptionUid: "sub_a",
      subscriptionName: "SubA",
    },
  ];

  checkMod.saveGoogleCheckConfig({ probesPerNode: 2, targetCleanCount: 0 });
  const initialReport = await checkMod.runGoogleRegionCheck({
    triggeredBy: "manual",
    pacingMs: 0,
    candidates,
    probeFn: async () => ({
      status: "ok",
      supported: true,
      region: "JP",
      latencyMs: 25,
    }),
  });
  assert.equal(initialReport.nodes[0].status, "ok");
  assert.equal(initialReport.nodes[0].roundsPassed, 2);

  checkMod.saveGoogleCheckConfig({ probesPerNode: 5, targetCleanCount: 0 });
  let retestProbeCount = 0;
  const retestReport = await checkMod.runGoogleRegionCheck({
    triggeredBy: "manual",
    onlyRetestFailedOrUntested: true,
    pacingMs: 0,
    candidates,
    probeFn: async () => {
      retestProbeCount += 1;
      return { status: "ok", supported: true, region: "JP", latencyMs: 25 };
    },
  });
  assert.equal(retestProbeCount, 5);
  assert.equal(retestReport.nodes[0].status, "ok");
  assert.equal(retestReport.nodes[0].roundsPassed, 5);
  assert.equal(retestReport.nodes[0].roundsRequired, 5);
});

function snakeToCamel(name) {
  return name.replace(/_([a-z])/g, (_, ch) => ch.toUpperCase());
}

test("GOOGLE_CHECK_PRESETS round-trip through detectGoogleCheckPresetId and pass URL/regex constraints", () => {
  const { checkMod } = loadGoogleRegionModules();
  const ids = Array.from(checkMod.GOOGLE_CHECK_PRESETS, (p) => p.id);
  assert.deepEqual(ids, ["google_default", "google_anti_hk", "ai_lightweight"]);

  for (const preset of checkMod.GOOGLE_CHECK_PRESETS) {
    const saved = checkMod.saveGoogleCheckConfig(preset.patch);
    assert.equal(checkMod.detectGoogleCheckPresetId(saved), preset.id);
    assert.equal(
      checkMod.detectGoogleCheckPresetId({
        ...saved,
        url: `  ${saved.url}  `,
        fallbackUrl: `  ${saved.fallbackUrl}  `,
        crosscheckUrl: `  ${saved.crosscheckUrl}  `,
        regionRegex: `  ${saved.regionRegex}  `,
        blockKeywords: `  ${saved.blockKeywords}  `,
      }),
      preset.id,
    );

    for (const urlField of ["url", "fallbackUrl", "crosscheckUrl"]) {
      const value = preset.patch[urlField];
      if (!value) continue;
      const parsed = new URL(value);
      assert.ok(parsed.protocol === "http:" || parsed.protocol === "https:");
      assert.ok(parsed.host.length > 0);
    }

    if (preset.patch.regionRegex) {
      assert.ok(preset.patch.regionRegex.length <= 256);
      const re = new RegExp(preset.patch.regionRegex);
      // Verify at least 1 capture group exists for Go /google-check parseGoogleProbeSpec.
      const captureProbe = new RegExp(`${re.source}|`);
      assert.ok(captureProbe.exec("").length >= 2);
    }
  }

  const antiHk = checkMod.GOOGLE_CHECK_PRESETS.find(
    (p) => p.id === "google_anti_hk",
  );
  assert.equal(
    antiHk.patch.url,
    "https://www.google.com/search?q=test&hl=en&gl=us",
  );
  assert.equal(antiHk.patch.fallbackUrl, "https://gemini.google.com/?hl=en");
  assert.equal(antiHk.patch.crosscheckUrl, "https://www.youtube.com/premium");
  const geminiMatch = new RegExp(antiHk.patch.regionRegex).exec(
    '[null,2,1,200,"USA"]',
  );
  assert.equal(geminiMatch?.[1], "USA");

  const aiLight = checkMod.GOOGLE_CHECK_PRESETS.find(
    (p) => p.id === "ai_lightweight",
  );
  const traceMatchStart = new RegExp(aiLight.patch.regionRegex).exec(
    "loc=JP\ntls=TLSv1.3",
  );
  const traceMatchMid = new RegExp(aiLight.patch.regionRegex).exec(
    "fl=123\nh=chatgpt.com\nloc=US\r\ntls=TLSv1.3",
  );
  assert.equal(traceMatchStart?.[1], "JP");
  assert.equal(traceMatchMid?.[1], "US");

  assert.equal(
    checkMod.detectGoogleCheckPresetId({
      ...checkMod.DEFAULT_GOOGLE_CHECK_CONFIG,
      url: "https://custom.example.com/check",
    }),
    null,
  );
});

test("anti-IP-hop pacing profile switches cleanly, handles boundary normalization, and drives runtime pacingMs", async () => {
  const { checkMod } = loadGoogleRegionModules();
  const def = checkMod.DEFAULT_GOOGLE_CHECK_CONFIG;

  assert.equal(checkMod.isAntiIpHopPacingActive(def), false);
  assert.equal(
    checkMod.computeEffectivePacingMs(def),
    checkMod.DEFAULT_PACING_MS,
  );

  const guarded = checkMod.applyAntiIpHopPacing(def);
  assert.equal(guarded.concurrency, 2);
  assert.equal(guarded.probesPerNode, 2);
  assert.equal(guarded.autoCheckIntervalHours, 12);
  assert.equal(guarded.url, def.url);
  assert.equal(guarded.fallbackUrl, def.fallbackUrl);
  assert.equal(guarded.crosscheckUrl, def.crosscheckUrl);
  assert.equal(checkMod.isAntiIpHopPacingActive(guarded), true);
  assert.ok(checkMod.computeEffectivePacingMs(guarded) >= 1000);
  assert.equal(
    checkMod.computeEffectivePacingMs(guarded),
    checkMod.ANTI_IP_HOP_PACING_MS,
  );

  // Stricter boundary values remain active; loosening any single field deactivates.
  assert.equal(
    checkMod.isAntiIpHopPacingActive({
      concurrency: 0,
      probesPerNode: 0,
      autoCheckIntervalHours: 500,
    }),
    true,
  );
  assert.equal(
    checkMod.isAntiIpHopPacingActive({ ...guarded, concurrency: 3 }),
    false,
  );
  assert.equal(
    checkMod.isAntiIpHopPacingActive({ ...guarded, probesPerNode: 3 }),
    false,
  );
  assert.equal(
    checkMod.isAntiIpHopPacingActive({
      ...guarded,
      autoCheckIntervalHours: 11,
    }),
    false,
  );
  assert.equal(
    checkMod.computeEffectivePacingMs({ ...guarded, concurrency: 3 }),
    checkMod.DEFAULT_PACING_MS,
  );

  // Verify runGoogleRegionCheck applies computeEffectivePacingMs when pacingMs is omitted.
  const timestamps = [];
  const runtimeCfg = {
    ...guarded,
    concurrency: 1,
    probesPerNode: 1,
    targetCleanCount: 0,
    minCleanNodes: 1,
  };
  await checkMod.runGoogleRegionCheck({
    config: runtimeCfg,
    candidates: [
      {
        proxyName: "🇯🇵 SubA 01",
        fingerprint: "ss|192.0.2.71:443",
        flag: "🇯🇵",
        subscriptionUid: "sub_a",
        subscriptionName: "SubA",
      },
      {
        proxyName: "🇺🇸 SubA 02",
        fingerprint: "ss|192.0.2.72:443",
        flag: "🇺🇸",
        subscriptionUid: "sub_a",
        subscriptionName: "SubA",
      },
    ],
    probeFn: async () => {
      timestamps.push(Date.now());
      return { status: "ok", supported: true, region: "US", latencyMs: 10 };
    },
  });
  assert.equal(timestamps.length, 2);
  assert.ok(
    timestamps[1] - timestamps[0] >= 1000,
    `expected anti-IP-hop pacing >= 1000ms, got ${timestamps[1] - timestamps[0]}ms`,
  );
});

test("GoogleCheckConfig keys and preset patches strictly match Rust serde GoogleCheckConfig", () => {
  const fs = require("node:fs");
  const { checkMod } = loadGoogleRegionModules();
  const rustPath = path.join(
    repoRoot,
    "clash-verge-rev/src-tauri/src/enhance/google_allowlist.rs",
  );
  const rustSource = fs.readFileSync(rustPath, "utf8");
  const structMatch = rustSource.match(
    /pub struct GoogleCheckConfig\s*\{([\s\S]*?)\n\}/,
  );
  assert.ok(structMatch, "expected pub struct GoogleCheckConfig in Rust file");

  const rustKeys = Array.from(
    structMatch[1].matchAll(/^\s*pub\s+([a-z0-9_]+)\s*:/gm),
    (m) => snakeToCamel(m[1]),
  ).sort();
  assert.equal(rustKeys.length, 13);

  assert.deepEqual(
    Object.keys(checkMod.DEFAULT_GOOGLE_CHECK_CONFIG).sort(),
    rustKeys,
  );
  assert.deepEqual(
    Object.keys(checkMod.loadGoogleCheckConfig()).sort(),
    rustKeys,
  );
  assert.deepEqual(
    Object.keys(
      checkMod.applyAntiIpHopPacing(checkMod.DEFAULT_GOOGLE_CHECK_CONFIG),
    ).sort(),
    rustKeys,
  );

  const rustKeySet = new Set(rustKeys);
  for (const preset of checkMod.GOOGLE_CHECK_PRESETS) {
    for (const key of Object.keys(preset.patch)) {
      assert.ok(
        rustKeySet.has(key),
        `preset ${preset.id} writes unknown Rust field: ${key}`,
      );
    }
  }
  for (const key of Object.keys(checkMod.ANTI_IP_HOP_GUARD_PROFILE)) {
    assert.ok(
      rustKeySet.has(key),
      `ANTI_IP_HOP_GUARD_PROFILE writes unknown Rust field: ${key}`,
    );
  }
});
