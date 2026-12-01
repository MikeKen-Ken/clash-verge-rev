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
        getProfiles: async () => profilesData,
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
        normalizeGroupSubscriptionInclusion: (raw) => raw ?? {},
        readGroupSubscriptionInclusionFromStorage: () => groupInclusion,
        syncGroupSubscriptionInclusionToBackupFile: async () => {},
        writeGroupSubscriptionInclusionToStorage: () => {},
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

  // Same server shifted from index 02 -> 01 after provider deleted node 01: ALLOWED
  assert.equal(
    allowlistMod.isProxyAllowedByGoogleAllowlist(
      { ...okNode, name: "🇯🇵 SubA 01" },
      allowlist,
    ),
    true,
  );

  // Brand-new untested server reusing name "🇯🇵 SubA 02": REJECTED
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

  // Fallback to name matching only when proxy has no fingerprint fields
  assert.equal(
    allowlistMod.isProxyAllowedByGoogleAllowlist(
      { name: "🇯🇵 SubA 02" },
      allowlist,
    ),
    true,
  );
});

test("runGoogleRegionCheck tests all candidate nodes, supports onlyRetestFailedOrUntested, and autoApply saves strict allowlist", async () => {
  const { checkMod, allowlistMod } = loadGoogleRegionModules();

  const candidates = [
    {
      proxyName: "🇯🇵 SubA 01",
      fingerprint: "ss|192.0.2.1:443",
      flag: "🇯🇵",
      subscriptionUid: "sub_a",
      subscriptionName: "SubA",
    },
    {
      proxyName: "🇺🇸 SubA 02",
      fingerprint: "ss|192.0.2.2:443",
      flag: "🇺🇸",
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

  const probeCalls1 = [];
  let mergeCalls = 0;

  const report1 = await checkMod.runGoogleRegionCheck({
    candidates,
    concurrency: 3,
    autoApply: true,
    applyMergedProfileFn: async () => {
      mergeCalls += 1;
    },
    probeFn: async (proxyName) => {
      probeCalls1.push(proxyName);
      if (proxyName === "🇺🇸 SubA 02") {
        return {
          status: "cn_blocked",
          supported: false,
          region: "CN",
          latencyMs: 80,
        };
      }
      if (proxyName === "🇸🇬 SubB 01") {
        return {
          status: "unreachable",
          supported: false,
          error: "timeout",
          latencyMs: 5000,
        };
      }
      return {
        status: "ok",
        supported: true,
        region: "JP",
        latencyMs: 120,
      };
    },
  });

  assert.equal(probeCalls1.length, 3);
  assert.equal(report1.version, 2);
  assert.equal(report1.autoApplied, true);
  assert.equal(mergeCalls, 1);

  const allowlist = allowlistMod.loadGoogleNodeAllowlist();
  assert.ok(allowlist);
  assert.deepEqual(Array.from(allowlist.fingerprints), ["ss|192.0.2.1:443"]);

  // Second run with onlyRetestFailedOrUntested: skips 🇯🇵 SubA 01 (already ok)
  const probeCalls2 = [];
  const report2 = await checkMod.runGoogleRegionCheck({
    candidates,
    onlyRetestFailedOrUntested: true,
    autoApply: true,
    applyMergedProfileFn: async () => {
      mergeCalls += 1;
    },
    probeFn: async (proxyName) => {
      probeCalls2.push(proxyName);
      if (proxyName === "🇸🇬 SubB 01") {
        return {
          status: "ok",
          supported: true,
          region: "SG",
          latencyMs: 90,
        };
      }
      return {
        status: "cn_blocked",
        supported: false,
        region: "CN",
        latencyMs: 70,
      };
    },
  });

  assert.deepEqual(probeCalls2.sort(), ["🇺🇸 SubA 02", "🇸🇬 SubB 01"].sort());
  const okKeys = Array.from(checkMod.getRecommendedSelectedNodeKeys(report2));
  assert.deepEqual(okKeys.sort(), ["ss|192.0.2.1:443", "ss|192.0.2.3:443"]);
  assert.equal(mergeCalls, 2);
});

test("runGoogleRegionCheck with autoApply preserves previous allowlist if 0 nodes pass", async () => {
  const { checkMod, allowlistMod } = loadGoogleRegionModules();
  allowlistMod.saveGoogleNodeAllowlist({
    enabled: true,
    updatedAt: 1000,
    fingerprints: ["ss|192.0.2.1:443"],
    names: ["🇯🇵 Old 01"],
  });

  let mergeCalls = 0;
  const report = await checkMod.runGoogleRegionCheck({
    candidates: [
      {
        proxyName: "🇺🇸 SubA 01",
        fingerprint: "ss|192.0.2.9:443",
        flag: "🇺🇸",
        subscriptionUid: "sub_a",
        subscriptionName: "SubA",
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

  assert.equal(report.autoApplied, undefined);
  assert.equal(mergeCalls, 0);
  assert.deepEqual(Array.from(allowlistMod.loadGoogleNodeAllowlist().fingerprints), [
    "ss|192.0.2.1:443",
  ]);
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

test("GoogleCheckConfig clamps autoCheckIntervalHours and emits update events", () => {
  const { checkMod, dispatchedEvents } = loadGoogleRegionModules();
  const def = checkMod.loadGoogleCheckConfig();
  assert.equal(def.autoCheckEnabled, true);
  assert.equal(def.autoCheckIntervalHours, 24);
  assert.equal(def.autoApplyOnSchedule, true);

  const saved = checkMod.saveGoogleCheckConfig({
    autoCheckEnabled: false,
    autoCheckIntervalHours: 500,
    autoApplyOnSchedule: false,
    fallbackUrl: "",
  });
  assert.equal(saved.autoCheckEnabled, false);
  assert.equal(saved.autoCheckIntervalHours, 168);
  assert.equal(saved.autoApplyOnSchedule, false);
  assert.equal(saved.fallbackUrl, "");
  assert.ok(
    dispatchedEvents.includes(checkMod.GOOGLE_CHECK_CONFIG_UPDATED_EVENT),
  );

  const reset = checkMod.resetGoogleCheckConfig();
  assert.equal(reset.autoCheckIntervalHours, 24);
  assert.equal(reset.autoCheckEnabled, true);
});

test("resolveGoogleCandidateNodes respects Layer 1 Google group inclusion, reads Auto, and attaches fingerprints", async () => {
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
