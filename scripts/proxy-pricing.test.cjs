const test = require("node:test");
const assert = require("node:assert/strict");
const createLoader = require("./helpers/load-typescript.cjs");

function makeStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem(k) {
      return map.has(k) ? map.get(k) : null;
    },
    setItem(k, v) {
      map.set(k, String(v));
    },
    removeItem(k) {
      map.delete(k);
    },
  };
}

function loadPricingAndStats(initialStorage = {}) {
  const savedFiles = [];
  const storage = makeStorage(initialStorage);
  const load = createLoader(
    {
      "@tauri-apps/api/core": {
        invoke: async (cmd, args) => {
          if (cmd === "save_proxy_pricing_file") {
            savedFiles.push(args.rawJson);
          }
          return null;
        },
      },
      "@/services/proxy-connectivity-sync": {
        publishConnectivityReset: async () => {},
        runConnectivityPersistenceTransaction: async (fn) => fn(),
        scheduleConnectivityPersistenceSync: () => {},
      },
    },
    {
      localStorage: storage,
      window: {},
    },
  );
  const pricing = load("src/services/proxy-pricing.ts");
  const stats = load("src/services/proxy-connectivity-stats.ts");
  return { pricing, stats, storage, savedFiles };
}

test("extractNodeTrafficMultiplier handles real airport names and avoids false positives", () => {
  const { pricing } = loadPricingAndStats();
  const extract = pricing.extractNodeTrafficMultiplier;

  const positive = [
    ["🇭🇰 香港 01 3x", 3],
    ["🇯🇵 游戏专线 [2X]", 2],
    ["🇺🇸 洛杉矶 0.2倍", 0.2],
    ["🇸🇬 狮城 倍率:5", 5],
    ["🇹🇼 台北 倍率：1.5", 1.5],
    ["🇰🇷 首尔 ×2.5", 2.5],
    ["🇺🇸 100Mbps 2倍", 2],
    ["🇩🇪 法兰克福 x0.5", 0.5],
    ["🇬🇧 伦敦 [×4]", 4],
    ["🇯🇵 东京 20x", 20],
    ["🇸🇬 坡县 0.05x", 0.05],
  ];
  for (const [name, expected] of positive) {
    assert.equal(extract(name), expected, `failed on ${name}`);
  }

  const unchanged = [
    "🇭🇰 HK-X2 01",
    "🇺🇸 CN2 GIA 01",
    "🇯🇵 Hysteria2 01",
    "🇸🇬 x64 Relay",
    "🇹🇼 x86 Tunnel",
    "🇺🇸 xudp Node",
    "🇭🇰 0x Invalid",
    "🇯🇵 1x Normal",
    "🇺🇸 100x OverLimit",
    "",
  ];
  for (const name of unchanged) {
    assert.equal(extract(name), 1, `false positive on ${name}`);
  }
});

test("resolveNodeCostFactor and longest-mark unicode fallback", () => {
  const { pricing } = loadPricingAndStats();
  const cfg = pricing.sanitizeProxyPricingConfig({
    v: 1,
    enabled: true,
    sensitivity: "balanced",
    subscriptionTiers: {
      sub_cheap: "cheap",
      sub_expensive: "expensive",
    },
    subscriptionNameTiers: {
      VIP: "normal",
      "VIP Pro": "expensive",
      "✅": "cheap",
    },
    nodeSources: {
      "🇯🇵 ✅ 01": "sub_cheap",
      "🇯🇵 游戏 01": "sub_expensive",
      "🇭🇰 VIP 01": "sub_missing",
    },
    nodeMultipliers: {
      "🇯🇵 游戏 01": 3.0,
    },
  });

  assert.ok(Math.abs(pricing.resolveNodeCostFactor("🇯🇵 ✅ 01", cfg) - 0.5) < 1e-9);
  assert.ok(Math.abs(pricing.resolveNodeCostFactor("🇯🇵 游戏 01", cfg) - 7.5) < 1e-9);
  assert.ok(Math.abs(pricing.resolveNodeCostFactor("🇺🇸 VIP Pro 01", cfg) - 2.5) < 1e-9);
  assert.ok(Math.abs(pricing.resolveNodeCostFactor("🇸🇬 Unknown 01", cfg) - 1.0) < 1e-9);
});

test("applyCostAdjustment matches Go and Rust numerical parity vectors", () => {
  const { pricing } = loadPricingAndStats();
  const balanced = pricing.sanitizeProxyPricingConfig({
    v: 1,
    enabled: true,
    sensitivity: "balanced",
  });
  const aggressive = pricing.sanitizeProxyPricingConfig({
    v: 1,
    enabled: true,
    sensitivity: "aggressive",
  });

  // Vector 1: quality=100, cost=0.5, balanced, default
  const v1 = pricing.applyCostAdjustment(100, 0.5, true, "default", balanced);
  assert.ok(Math.abs(v1 - 100 * Math.pow(0.5, 0.14)) < 1e-6);

  // Vector 2: quality=100, cost=7.5, balanced, google (scale 0.6 => beta=0.084)
  const v2 = pricing.applyCostAdjustment(100, 7.5, true, "google", balanced);
  assert.ok(Math.abs(v2 - 100 * Math.pow(7.5, 0.084)) < 1e-6);

  // Vector 3: quality=100, cost=7.5, aggressive, download => clamped to 150.0
  const v3 = pricing.applyCostAdjustment(100, 7.5, true, "download", aggressive);
  assert.ok(Math.abs(v3 - 150.0) < 1e-6);

  // Vector 3b: lower clamp 0.05 under aggressive download => clamped to 80.0
  const v3b = pricing.applyCostAdjustment(100, 0.05, true, "download", aggressive);
  assert.ok(Math.abs(v3b - 80.0) < 1e-6);

  // Vector 4: cold-start guard (untested cheap node does not get discount)
  const v4 = pricing.applyCostAdjustment(400, 0.5, false, "default", balanced);
  assert.ok(Math.abs(v4 - 400.0) < 1e-6);

  // Vector 5: untested expensive node still penalized
  const v5 = pricing.applyCostAdjustment(400, 2.5, false, "default", balanced);
  assert.ok(Math.abs(v5 - 400 * Math.pow(2.5, 0.14)) < 1e-6);
});

test("proxy-connectivity-stats integrates pricing into sorting while preserving quality delay", () => {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  const todayKey = `${y}-${m}-${d}`;
  const nowSec = Math.floor(now.getTime() / 1000);

  const statsPayload = {
    v: 2,
    data: {
      "cheap-node": {
        days: { [todayKey]: { s: 20, f: 0, ds: 20 * 120 } },
        ls: nowSec,
      },
      "expensive-node": {
        days: { [todayKey]: { s: 20, f: 0, ds: 20 * 105 } },
        ls: nowSec,
      },
      "unstable-cheap": {
        days: { [todayKey]: { s: 20, f: 0, ds: 20 * 110 } },
        ls: nowSec - 120,
        lf: nowSec - 60,
        cf: 1,
      },
    },
  };

  const pricingPayload = {
    v: 1,
    enabled: true,
    sensitivity: "balanced",
    subscriptionTiers: {
      sub_cheap: "cheap",
      sub_exp: "expensive",
    },
    nodeSources: {
      "cheap-node": "sub_cheap",
      "unstable-cheap": "sub_cheap",
      "expensive-node": "sub_exp",
    },
  };

  const { stats } = loadPricingAndStats({
    "proxy.connectivityStats": JSON.stringify(statsPayload),
    "proxy.pricingConfig": JSON.stringify(pricingPayload),
  });

  const ctx = stats.buildConnectivityScoreContext();
  assert.ok(
    ctx.scoreFor("cheap-node", "Auto") > ctx.scoreFor("expensive-node", "Auto"),
    "cheap-node should outrank expensive-node when scores are close",
  );
  assert.ok(
    ctx.scoreFor("expensive-node", "Auto") >
      ctx.scoreFor("unstable-cheap", "Auto"),
    "expensive-node should outrank unstable-cheap after consecutive failure",
  );

  // Quality delay remains untouched while effectiveScoreFor exposes adjusted score + costFactor
  const cheapDelay = stats.effectiveDelayMsFor("cheap-node", "Auto");
  const expDelay = stats.effectiveDelayMsFor("expensive-node", "Auto");
  assert.ok(cheapDelay > expDelay, "raw quality effective delay stays honest");

  const cheapInfo = stats.effectiveScoreFor("cheap-node", "Auto");
  const expInfo = stats.effectiveScoreFor("expensive-node", "Auto");
  assert.ok(cheapInfo.score > expInfo.score);
  assert.equal(cheapInfo.costFactor, 0.5);
  assert.equal(expInfo.costFactor, 2.5);

  const rows = stats.listConnectivityScoreRows([
    "expensive-node",
    "cheap-node",
    "unstable-cheap",
  ]);
  assert.equal(rows[0].name, "cheap-node");
  assert.equal(rows[1].name, "expensive-node");
  assert.equal(rows[2].name, "unstable-cheap");
  assert.ok(rows[0].qualityScore < rows[0].score);
});

test("badge display mode defaults to score and toggles cleanly", () => {
  const { pricing, storage } = loadPricingAndStats();
  assert.equal(pricing.getProxyBadgeMode(), "score");

  let notifications = 0;
  const unsub = pricing.subscribeProxyBadgeMode(() => {
    notifications += 1;
  });
  pricing.setProxyBadgeMode("delay");
  assert.equal(pricing.getProxyBadgeMode(), "delay");
  assert.equal(storage.getItem("proxy-badge-mode"), "delay");
  assert.equal(notifications, 1);

  pricing.setProxyBadgeMode("score");
  assert.equal(pricing.getProxyBadgeMode(), "score");
  assert.equal(storage.getItem("proxy-badge-mode"), "score");
  assert.equal(notifications, 2);
  unsub();
});

test("buildMergedYamlVariant uses primary group name in Download-Auto fallback instead of dangling Auto", () => {
  const path = require("node:path");
  const yaml = require(path.resolve(__dirname, "../node_modules/js-yaml"));
  const storage = makeStorage();
  const load = createLoader(
    {
      "@tauri-apps/api/core": { invoke: async () => null },
      "@/services/cmds": {
        createProfile: async () => {},
        deleteProfile: async () => {},
        enhanceProfiles: async () => {},
        exportRuntimeYamlWebdav: async () => {},
        getProfiles: async () => ({}),
        getVergeConfig: async () => ({}),
        patchProfile: async () => {},
        patchProfilesConfig: async () => {},
        readProfileFile: async () => "",
        saveProfileFile: async () => {},
      },
      "@/services/google-node-allowlist": {
        isProxyAllowedByGoogleAllowlist: () => true,
        loadGoogleNodeAllowlist: () => null,
      },
      "@/services/notice-service": {
        showNotice: { info: () => {}, error: () => {}, success: () => {} },
      },
      "@/services/ui-preferences-backup": {
        GROUP_SUBSCRIPTION_ALL_SENTINEL: "__all__",
        normalizeGroupRegionFilter: (x) => x,
        normalizeGroupSubscriptionInclusion: (x) => x,
        readGroupRegionFilterFromStorage: () => ({}),
        readGroupSubscriptionInclusionFromStorage: () => ({}),
        syncGroupRegionFilterToBackupFile: async () => {},
        syncGroupSubscriptionInclusionToBackupFile: async () => {},
        writeGroupRegionFilterToStorage: () => {},
        writeGroupSubscriptionInclusionToStorage: () => {},
      },
      "@/services/webdav-status": {
        isHttpsWebdavUrl: () => false,
        isWebdavConfigured: () => false,
      },
      "@/utils/debug": { debugLog: () => {} },
      "@/services/proxy-connectivity-sync": {
        publishConnectivityReset: async () => {},
        runConnectivityPersistenceTransaction: async (fn) => fn(),
        scheduleConnectivityPersistenceSync: () => {},
      },
      "js-yaml": { default: yaml, ...yaml },
      swr: { mutate: async () => {} },
    },
    {
      localStorage: storage,
      window: {},
    },
  );
  const mergeMod = load("src/services/profile-merge.ts");
  const baseYaml = {
    "proxy-groups": [
      { name: "🚀 节点选择", type: "select", proxies: ["DIRECT"] },
      { name: "🎯 全球直连", type: "select", proxies: ["DIRECT", "🚀 节点选择"] },
      { name: "🐟 漏网之鱼", type: "select", proxies: ["🚀 节点选择", "DIRECT"] },
    ],
  };
  const proxies = [
    { name: "🇯🇵 ✅ 01", type: "ss", server: "1.1.1.1", port: 443 },
  ];
  const dumped = mergeMod.buildMergedYamlVariant(baseYaml, proxies, {
    "Download-Auto": { subA: false },
  });
  const parsed = yaml.load(dumped);
  const dlGroup = parsed["proxy-groups"].find((g) => g.name === "Download-Auto");
  assert.ok(dlGroup, "Download-Auto group must exist");
  assert.ok(
    dlGroup.proxies.includes("🚀 节点选择"),
    `expected Download-Auto to fall back to 🚀 节点选择, got ${JSON.stringify(dlGroup.proxies)}`,
  );
  assert.ok(
    !dlGroup.proxies.includes("Auto"),
    `Download-Auto must not contain dangling Auto when primary group is 🚀 节点选择: ${JSON.stringify(dlGroup.proxies)}`,
  );
});

test("nodeSources normal subscription does not cross-match shorter expensive substring mark", () => {
  const { pricing } = loadPricingAndStats();
  const cfg = pricing.sanitizeProxyPricingConfig({
    v: 1,
    enabled: true,
    sensitivity: "balanced",
    subscriptionTiers: {
      sub_cat_exp: "expensive",
    },
    subscriptionNameTiers: {
      猫: "expensive",
      黑猫: "normal",
    },
    nodeSources: {
      "🇯🇵 黑猫 01": "sub_blackcat_normal",
      "🇯🇵 猫 01": "sub_cat_exp",
    },
  });

  assert.equal(pricing.resolveNodeCostFactor("🇯🇵 黑猫 01", cfg), 1.0);
  assert.equal(pricing.resolveNodeCostFactor("🇯🇵 猫 01", cfg), 2.5);
  assert.equal(pricing.resolveNodeCostFactor("🇺🇸 黑猫 Standalone 02", cfg), 1.0);
});

test("hydrateProxyPricingFromDisk treats disk file as authoritative over stale newer localStorage after backup restore", async () => {
  const restoredDiskJson = JSON.stringify({
    v: 1,
    enabled: true,
    sensitivity: "light",
    subscriptionTiers: { sub_restored: "cheap" },
    updatedAt: 1000,
  });
  const staleLocalJson = JSON.stringify({
    v: 1,
    enabled: true,
    sensitivity: "aggressive",
    subscriptionTiers: { sub_stale: "expensive" },
    updatedAt: 9999,
  });
  const savedToDisk = [];
  const storage = makeStorage({ "proxy.pricingConfig": staleLocalJson });
  const load = createLoader(
    {
      "@tauri-apps/api/core": {
        invoke: async (cmd, args) => {
          if (cmd === "get_proxy_pricing_file") return restoredDiskJson;
          if (cmd === "save_proxy_pricing_file") savedToDisk.push(args.rawJson);
          return null;
        },
      },
      "@/services/proxy-connectivity-sync": {
        publishConnectivityReset: async () => {},
        runConnectivityPersistenceTransaction: async (fn) => fn(),
        scheduleConnectivityPersistenceSync: () => {},
      },
    },
    { localStorage: storage, window: {} },
  );
  const pricing = load("src/services/proxy-pricing.ts");
  const hydrated = await pricing.hydrateProxyPricingFromDisk();
  assert.equal(hydrated.sensitivity, "light");
  assert.equal(hydrated.subscriptionTiers.sub_restored, "cheap");
  assert.equal(
    savedToDisk.length,
    0,
    "stale localStorage must NOT overwrite restored proxy-pricing.json on disk",
  );
});

test("sortProxiesByConnectivity pins nested Auto fallback at tail of Download-Auto", () => {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  const todayKey = `${y}-${m}-${d}`;
  const nowSec = Math.floor(now.getTime() / 1000);

  const statsPayload = {
    v: 2,
    data: {
      "dl-throttled": {
        days: { [todayKey]: { s: 4, f: 4, ds: 22000 } },
        lf: nowSec - 20,
        cf: 2,
        tp: 180,
        tpn: 6,
        tpt: nowSec,
      },
      "dl-fast": {
        days: { [todayKey]: { s: 10, f: 0, ds: 900 } },
        ls: nowSec,
        tp: 40000,
        tpn: 8,
        tpt: nowSec,
      },
    },
  };
  const storage = makeStorage({
    "proxy.connectivityStats": JSON.stringify(statsPayload),
  });
  const load = createLoader(
    {
      "@tauri-apps/api/core": { invoke: async () => null },
      "@/services/proxy-connectivity-sync": {
        publishConnectivityReset: async () => {},
        runConnectivityPersistenceTransaction: async (fn) => fn(),
        scheduleConnectivityPersistenceSync: () => {},
      },
    },
    { localStorage: storage, window: {} },
  );
  const stats = load("src/services/proxy-connectivity-stats.ts");
  const sortMod = load("src/services/proxy-region-sort.ts");
  const ctx = stats.buildConnectivityScoreContext();
  const sorted = sortMod.sortProxiesByConnectivity(
    ["dl-throttled", "dl-fast", "Auto"],
    (n) => n,
    ctx,
    "Download-Auto",
  );
  assert.deepEqual(Array.from(sorted), ["dl-fast", "dl-throttled", "Auto"]);
});

test("updatePricingFromMerge automatically emits normal disambiguation mark when subscription names overlap", async () => {
  const { pricing } = loadPricingAndStats({
    "proxy.pricingConfig": JSON.stringify({
      v: 1,
      enabled: true,
      sensitivity: "balanced",
      subscriptionTiers: {
        sub_cat: "expensive",
      },
    }),
  });
  const rawSym = Symbol("raw");
  const uidSym = Symbol("uid");
  const updated = await pricing.updatePricingFromMerge(
    [
      { name: "🇯🇵 猫 01", [uidSym]: "sub_cat", [rawSym]: "🇯🇵 猫 01" },
      { name: "🇯🇵 黑猫 01", [uidSym]: "sub_blackcat", [rawSym]: "🇯🇵 黑猫 01" },
    ],
    [
      { uid: "sub_cat", name: "猫" },
      { uid: "sub_blackcat", name: "黑猫" },
    ],
    rawSym,
    uidSym,
  );
  assert.equal(updated.subscriptionNameTiers["猫"], "expensive");
  assert.equal(updated.subscriptionNameTiers["黑猫"], "normal");
  // Even without nodeSources lookup (standalone node), "黑猫" disambiguates "猫" end-to-end!
  assert.equal(
    pricing.resolveNodeCostFactor("🇺🇸 黑猫 Standalone 09", updated),
    1.0,
  );
});

test("custom-clash-script preserves proxy-providers use backing without hijacking Auto or Google to DIRECT", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const vm = require("node:vm");
  const scriptCode = fs.readFileSync(
    path.resolve(__dirname, "../../config/custom-clash-script.js"),
    "utf8",
  );
  const clashMain = vm.runInNewContext(`${scriptCode}\nmain;`, { console });
  const providerConfig = {
    "proxy-providers": {
      ProviderA: {
        type: "http",
        url: "https://example.com/sub.yaml",
        path: "./providers/a.yaml",
      },
    },
    "proxy-groups": [
      { name: "🚀 节点选择", type: "select", use: ["ProviderA"] },
      { name: "🎯 全球直连", type: "select", proxies: ["DIRECT"] },
      { name: "🐟 漏网之鱼", type: "select", proxies: ["🚀 节点选择", "DIRECT"] },
    ],
    rules: ["MATCH,🐟 漏网之鱼"],
  };
  const out = clashMain(providerConfig);
  const autoGroup = out["proxy-groups"].find((g) => g.name === "Auto");
  const googleGroup = out["proxy-groups"].find((g) => g.name === "Google");
  assert.ok(autoGroup, "Auto group must exist");
  assert.deepEqual(Array.from(autoGroup.use ?? []), ["ProviderA"]);
  assert.equal(
    autoGroup.proxies,
    undefined,
    "Provider-backed Auto must not inject DIRECT at index 0",
  );
  assert.deepEqual(Array.from(googleGroup.use ?? []), ["ProviderA"]);
  assert.equal(googleGroup.proxies, undefined);
  assert.ok(
    typeof googleGroup["exclude-filter"] === "string" &&
      googleGroup["exclude-filter"].includes("🇭🇰"),
    "Provider-backed Google group must attach unsupported-region exclude-filter",
  );
});
