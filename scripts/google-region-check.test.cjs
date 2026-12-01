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

function loadGoogleRegionCheck(options = {}) {
  const storage = createMemoryStorage(options.initialStorage);
  const profilesData = options.profilesData ?? {
    items: [],
    current: undefined,
  };
  const proxiesData = options.proxiesData ?? { proxies: {} };
  const notices = [];
  const mutateCalls = [];

  const loader = createLoader(
    {
      "js-yaml": { default: jsYaml, ...jsYaml },
      swr: {
        mutate: async (key) => {
          mutateCalls.push(key);
        },
      },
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
        readProfileFile: async () => "",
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
        readGroupSubscriptionInclusionFromStorage: () => ({}),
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
      window: { localStorage: storage },
      AbortController,
    },
  );

  const mod = loader("src/services/google-region-check.ts");
  return { mod, storage, notices, mutateCalls };
}

test("runGoogleRegionCheck aggregates samples without breaking on first blocked node", async () => {
  const { mod } = loadGoogleRegionCheck();
  const seenCalls = [];

  const subscriptions = [
    { uid: "sub_ok", name: "GoodSub" },
    { uid: "sub_partial", name: "MixedSub" },
    { uid: "sub_blocked", name: "BadSub" },
    { uid: "sub_unreachable", name: "DeadSub" },
  ];

  const liveProxyNames = [
    "🇺🇸 GoodSub 01",
    "🇯🇵 GoodSub 02",
    "🇸🇬 GoodSub 03",
    "🇺🇸 MixedSub 01",
    "🇯🇵 MixedSub 02",
    "🇸🇬 MixedSub 03",
    "🇺🇸 BadSub 01",
    "🇯🇵 BadSub 02",
    "🇸🇬 BadSub 03",
    "🇺🇸 DeadSub 01",
    "🇯🇵 DeadSub 02",
    "🇸🇬 DeadSub 03",
  ];

  const responses = new Map([
    [
      "🇺🇸 GoodSub 01",
      { status: "ok", supported: true, region: "US", latencyMs: 100 },
    ],
    [
      "🇯🇵 GoodSub 02",
      { status: "ok", supported: true, region: "JP", latencyMs: 110 },
    ],
    [
      "🇸🇬 GoodSub 03",
      { status: "ok", supported: true, region: "SG", latencyMs: 120 },
    ],
    // MixedSub: 1st node blocked, 2nd & 3rd ok -> must NOT stop at 1st node -> "partial"
    [
      "🇺🇸 MixedSub 01",
      {
        status: "cn_blocked",
        supported: false,
        region: "CN",
        latencyMs: 90,
      },
    ],
    [
      "🇯🇵 MixedSub 02",
      { status: "ok", supported: true, region: "JP", latencyMs: 100 },
    ],
    [
      "🇸🇬 MixedSub 03",
      { status: "ok", supported: true, region: "SG", latencyMs: 110 },
    ],
    // BadSub: 2 blocked + 1 ok -> "blocked"
    [
      "🇺🇸 BadSub 01",
      {
        status: "cn_blocked",
        supported: false,
        region: "CN",
        latencyMs: 90,
      },
    ],
    [
      "🇯🇵 BadSub 02",
      { status: "ok", supported: true, region: "JP", latencyMs: 100 },
    ],
    [
      "🇸🇬 BadSub 03",
      {
        status: "geo_blocked",
        supported: false,
        region: "HK",
        latencyMs: 95,
      },
    ],
    // DeadSub: all inconclusive / unreachable -> "unreachable"
    [
      "🇺🇸 DeadSub 01",
      { status: "inconclusive", supported: false, latencyMs: 200 },
    ],
    [
      "🇯🇵 DeadSub 02",
      { status: "unreachable", supported: false, latencyMs: 8000 },
    ],
    [
      "🇸🇬 DeadSub 03",
      { status: "inconclusive", supported: false, latencyMs: 220 },
    ],
  ]);

  const report = await mod.runGoogleRegionCheck({
    subscriptions,
    liveProxyNames,
    sampleTarget: 3,
    concurrency: 2,
    probeFn: async (proxyName, opts) => {
      seenCalls.push({ proxyName, opts });
      return responses.get(proxyName);
    },
  });

  const byUid = Object.fromEntries(report.items.map((item) => [item.uid, item]));
  assert.equal(byUid.sub_ok.status, "ok");
  assert.equal(byUid.sub_ok.testedNodes.length, 3);
  assert.deepEqual(Array.from(byUid.sub_ok.okRegions).sort(), [
    "JP",
    "SG",
    "US",
  ]);
  assert.equal(byUid.sub_ok.blockedNodes.length, 0);

  assert.equal(byUid.sub_partial.status, "partial");
  assert.equal(byUid.sub_partial.testedNodes.length, 3);
  assert.equal(byUid.sub_partial.blockedNodes.length, 1);
  assert.deepEqual(Array.from(byUid.sub_partial.okRegions).sort(), [
    "JP",
    "SG",
  ]);

  assert.equal(byUid.sub_blocked.status, "blocked");
  assert.equal(byUid.sub_blocked.testedNodes.length, 3);
  assert.equal(byUid.sub_blocked.blockedNodes.length, 2);

  assert.equal(byUid.sub_unreachable.status, "unreachable");
  assert.equal(byUid.sub_unreachable.testedNodes.length, 3);

  assert.equal(
    seenCalls[0].opts.url,
    "https://gemini.google.com/?hl=en",
  );
  assert.equal(
    seenCalls[0].opts.fallbackUrl,
    "https://play.google.com/store/games",
  );
  assert.equal(
    seenCalls[0].opts.crosscheckUrl,
    "https://www.youtube.com/premium",
  );
});

test("buildRecommendedGoogleInclusion excludes blocked, restores ok, and preserves partial/unreachable", () => {
  const { mod } = loadGoogleRegionCheck();
  const report = {
    startedAt: 1,
    finishedAt: 2,
    running: false,
    aborted: false,
    items: [
      { uid: "was_blocked_now_ok", name: "A", status: "ok" },
      { uid: "now_blocked", name: "B", status: "blocked" },
      { uid: "partial_sub", name: "C", status: "partial" },
      { uid: "unreachable_sub", name: "D", status: "unreachable" },
    ],
  };

  const currentInclusion = {
    Google: {
      was_blocked_now_ok: false,
      partial_sub: false,
      unreachable_sub: true,
    },
  };

  const recommended = mod.buildRecommendedGoogleInclusion(
    report,
    currentInclusion,
  );
  assert.equal(recommended.was_blocked_now_ok, undefined);
  assert.equal(recommended.now_blocked, false);
  assert.equal(recommended.partial_sub, false);
  assert.equal(recommended.unreachable_sub, true);
});

test("getGoogleCheckReport normalizes legacy reports missing blockedNodes", () => {
  const legacyReport = {
    startedAt: 1000,
    finishedAt: 2000,
    running: true,
    aborted: false,
    items: [
      {
        uid: "sub_legacy",
        name: "Legacy",
        status: "blocked",
        candidateCount: 2,
        testedNodes: [
          {
            proxyName: "🇺🇸 Legacy 01",
            flag: "🇺🇸",
            result: {
              status: "cn_blocked",
              supported: false,
              region: "CN",
              latencyMs: 50,
            },
          },
        ],
        okRegions: [],
        blockedNode: {
          proxyName: "🇺🇸 Legacy 01",
          flag: "🇺🇸",
          result: {
            status: "cn_blocked",
            supported: false,
            region: "CN",
            latencyMs: 50,
          },
        },
      },
    ],
  };

  const { mod } = loadGoogleRegionCheck({
    initialStorage: {
      "profiles.googleCheckReport": JSON.stringify(legacyReport),
    },
  });

  const loaded = mod.getGoogleCheckReport();
  assert.ok(loaded);
  assert.equal(loaded.running, false);
  assert.equal(loaded.items[0].blockedNodes.length, 1);
  assert.equal(loaded.items[0].blockedNodes[0].proxyName, "🇺🇸 Legacy 01");
});

test("GoogleCheckConfig load/save/reset and buildProbeOptionsFromConfig preserve explicit empty disables", async () => {
  const { mod } = loadGoogleRegionCheck();
  const initial = mod.loadGoogleCheckConfig();
  assert.equal(initial.url, "https://gemini.google.com/?hl=en");
  assert.equal(initial.fallbackUrl, "https://play.google.com/store/games");
  assert.equal(initial.crosscheckUrl, "https://www.youtube.com/premium");

  const saved = mod.saveGoogleCheckConfig({
    url: " https://custom.example.com/probe ",
    fallbackUrl: "",
    crosscheckUrl: "",
    regionRegex: '"country":"([A-Z]{2,3})"',
    blockKeywords: "google.cn, blocked",
  });
  assert.equal(saved.url, "https://custom.example.com/probe");
  assert.equal(saved.fallbackUrl, "");
  assert.equal(saved.crosscheckUrl, "");

  const reloaded = mod.loadGoogleCheckConfig();
  assert.deepEqual({ ...reloaded }, { ...saved });

  const probeOptions = mod.buildProbeOptionsFromConfig(reloaded, 9000);
  assert.deepEqual(
    { ...probeOptions },
    {
      timeout: 9000,
      url: "https://custom.example.com/probe",
      fallbackUrl: "",
      crosscheckUrl: "",
      regionRegex: '"country":"([A-Z]{2,3})"',
      blockKeywords: "google.cn, blocked",
    },
  );

  let capturedOpts = null;
  await mod.runGoogleRegionCheck({
    subscriptions: [{ uid: "s1", name: "Sub1" }],
    liveProxyNames: ["🇯🇵 Sub1 01"],
    sampleTarget: 1,
    probeFn: async (_name, opts) => {
      capturedOpts = opts;
      return { status: "ok", supported: true, region: "JP", latencyMs: 30 };
    },
  });
  assert.equal(capturedOpts.url, "https://custom.example.com/probe");
  assert.equal(capturedOpts.fallbackUrl, "");
  assert.equal(capturedOpts.crosscheckUrl, "");
  assert.equal(capturedOpts.regionRegex, '"country":"([A-Z]{2,3})"');
  assert.equal(capturedOpts.blockKeywords, "google.cn, blocked");

  const reset = mod.resetGoogleCheckConfig();
  assert.equal(reset.url, "https://gemini.google.com/?hl=en");
  assert.equal(reset.fallbackUrl, "https://play.google.com/store/games");
});

test("resolveDefaultInputs includes opted-in local profiles and excludes unopted local profiles and backups", async () => {
  const { mod } = loadGoogleRegionCheck({
    initialStorage: {
      "profiles.mergeInclusion": JSON.stringify({
        vps_opted_in: true,
        sub_disabled: false,
        "Local-backup-1": true,
      }),
    },
    profilesData: {
      current: "primary_local",
      items: [
        { uid: "primary_local", type: "local", name: "MainLocal" },
        { uid: "Local-backup-1", type: "local", name: "Local-backup-1" },
        { uid: "vps_opted_in", type: "local", name: "自建VPS" },
        { uid: "vps_skipped", type: "local", name: "未启用本地" },
        { uid: "sub_active", type: "remote", name: "机场A" },
        { uid: "sub_disabled", type: "remote", name: "机场B" },
      ],
    },
    proxiesData: {
      proxies: {
        Auto: {
          all: ["🇯🇵 自建VPS 01", "🇺🇸 机场A 01", "DIRECT"],
        },
      },
    },
  });

  const { subscriptions, liveProxyNames } = await mod.resolveDefaultInputs();
  assert.deepEqual(
    subscriptions.map((s) => s.uid),
    ["vps_opted_in", "sub_active"],
  );
  assert.deepEqual(liveProxyNames, ["🇯🇵 自建VPS 01", "🇺🇸 机场A 01"]);
});
