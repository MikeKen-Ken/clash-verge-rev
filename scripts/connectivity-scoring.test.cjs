const assert = require("node:assert/strict");
const test = require("node:test");
const createLoader = require("./helpers/load-typescript.cjs");

function formatTodayKey(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function setup(initialStore = null) {
  const mem = new Map();
  if (initialStore) {
    mem.set("proxy.connectivityStats", JSON.stringify(initialStore));
  }
  const localStorage = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => mem.set(k, String(v)),
    removeItem: (k) => mem.delete(k),
  };
  const mod = createLoader(
    {
      "@tauri-apps/api/core": { invoke: async () => "{}" },
      "@/services/proxy-connectivity-sync": {
        publishConnectivityReset: async () => {},
        runConnectivityPersistenceTransaction: async (fn) => fn(),
        scheduleConnectivityPersistenceSync: () => {},
      },
    },
    { window: {}, localStorage },
  )("src/services/proxy-connectivity-stats.ts");
  mod.__mem = mem;
  return mod;
}

test("jitter penalty prefers steady node over jittery node at equal mean delay", () => {
  const mod = setup();
  const prior = 400;
  const nowSec = Math.floor(Date.now() / 1000);
  const steady = mod.computePenalizedDelayConnectivityScore(
    {
      success: 10,
      failure: 0,
      delaySum: 2200,
      jitterCount: 10,
      jitterDelaySum: 2200,
      jitterDelaySqSum: 10 * 220 * 220,
    },
    prior,
    nowSec,
  );
  const jittery = mod.computePenalizedDelayConnectivityScore(
    {
      success: 10,
      failure: 0,
      delaySum: 2200,
      jitterCount: 10,
      jitterDelaySum: 2200,
      jitterDelaySqSum: 5 * 80 * 80 + 5 * 360 * 360,
    },
    prior,
    nowSec,
  );
  assert.ok(steady > jittery, `steady=${steady} should > jittery=${jittery}`);
});

test("recent consecutive failure demotes immediately, decays over 2h half-life, and clears on newer success", () => {
  const mod = setup();
  const prior = 300;
  const nowSec = 1_800_000_000;
  const healthy = { success: 50, failure: 0, delaySum: 50 * 150 };
  const failed = {
    success: 50,
    failure: 2,
    delaySum: 50 * 150 + 2 * 5000,
    lastSuccessAt: nowSec - 600,
    lastFailureAt: nowSec,
    consecutiveFailures: 2,
  };
  const recovered = {
    ...failed,
    lastSuccessAt: nowSec + 10,
  };

  const avgHealthy = mod.computeSmoothedEffectiveAvgDelay(healthy, prior, nowSec);
  const avgFailedNow = mod.computeSmoothedEffectiveAvgDelay(failed, prior, nowSec);
  const avgFailed4h = mod.computeSmoothedEffectiveAvgDelay(
    failed,
    prior,
    nowSec + 4 * 3600,
  );
  const avgRecovered = mod.computeSmoothedEffectiveAvgDelay(
    recovered,
    prior,
    nowSec + 20,
  );

  assert.ok(avgFailedNow > avgHealthy + 1000);
  assert.ok(avgFailed4h < avgFailedNow);
  assert.ok(avgRecovered < avgFailedNow);
});

test("median prior ignores dead 0%-success nodes and clamps to [150, 600]", () => {
  const mod = setup();
  const clampedLow = mod.computePriorEffectiveDelayMsFromProxies({
    dead1: { success: 0, failure: 50, delaySum: 50 * 5000 },
    dead2: { success: 0, failure: 50, delaySum: 50 * 5000 },
    fast1: { success: 10, failure: 0, delaySum: 800 },
    fast2: { success: 10, failure: 0, delaySum: 900 },
    mid: { success: 10, failure: 0, delaySum: 2200 },
  });
  assert.equal(clampedLow, 150);

  const clampedHigh = mod.computePriorEffectiveDelayMsFromProxies({
    slow1: { success: 10, failure: 0, delaySum: 9000 },
    slow2: { success: 10, failure: 0, delaySum: 12000 },
  });
  assert.equal(clampedHigh, 600);
});

test("listConnectivityScoreRows and buildConnectivityScoreContext apply jitter and recent failure from store", () => {
  const today = formatTodayKey();
  const nowSec = Math.floor(Date.now() / 1000);
  const mod = setup({
    v: 2,
    data: {
      steady: {
        days: {
          [today]: { s: 20, f: 0, ds: 4000, js: 20, jd: 4000, jd2: 20 * 200 * 200 },
        },
        ls: nowSec,
      },
      jittery: {
        days: {
          [today]: {
            s: 20,
            f: 0,
            ds: 4000,
            js: 20,
            jd: 4000,
            jd2: 10 * 50 * 50 + 10 * 350 * 350,
          },
        },
        ls: nowSec,
      },
      flakyNow: {
        days: {
          [today]: { s: 40, f: 2, ds: 40 * 150 + 2 * 5000, js: 40, jd: 6000, jd2: 40 * 150 * 150 },
        },
        ls: nowSec - 600,
        lf: nowSec - 10,
        cf: 2,
      },
    },
  });

  const rows = mod.listConnectivityScoreRows(["flakyNow", "jittery", "steady"]);
  assert.deepEqual(
    rows.map((r) => r.name),
    ["steady", "jittery", "flakyNow"],
  );
  const ctx = mod.buildConnectivityScoreContext();
  assert.ok(ctx.scoreFor("steady") > ctx.scoreFor("jittery"));
  assert.ok(ctx.scoreFor("jittery") > ctx.scoreFor("flakyNow"));
});

test("differentiated throughput scoring separates Auto, Google, and Download-Auto profiles", () => {
  const today = formatTodayKey();
  const nowSec = Math.floor(Date.now() / 1000);
  const mod = setup({
    v: 2,
    data: {
      lowRttMidPipe: {
        days: { [today]: { s: 20, f: 0, ds: 20 * 60, js: 20, jd: 1200, jd2: 20 * 60 * 60 } },
        ls: nowSec,
        tp: 10_000,
        tpn: 5,
        tpt: nowSec,
      },
      highRttBigPipe: {
        days: { [today]: { s: 20, f: 0, ds: 20 * 170, js: 20, jd: 3400, jd2: 20 * 170 * 170 } },
        ls: nowSec,
        tp: 35_000,
        tpn: 5,
        tpt: nowSec,
      },
      lowRttThrottled: {
        days: { [today]: { s: 20, f: 0, ds: 20 * 60, js: 20, jd: 1200, jd2: 20 * 60 * 60 } },
        ls: nowSec,
        tp: 300,
        tpn: 5,
        tpt: nowSec,
      },
      unstableBigPipe: {
        days: { [today]: { s: 20, f: 3, ds: 20 * 60 + 3 * 5000, js: 20, jd: 1200, jd2: 20 * 60 * 60 } },
        ls: nowSec - 600,
        lf: nowSec,
        cf: 3,
        tp: 50_000,
        tpn: 5,
        tpt: nowSec,
      },
    },
  });

  const ctx = mod.buildConnectivityScoreContext();
  // Auto: prefers low-RTT 60ms over high-RTT 170ms; demotes throttled 300KB/s.
  assert.ok(ctx.scoreFor("lowRttMidPipe", "Auto") > ctx.scoreFor("highRttBigPipe", "Auto"));
  assert.ok(ctx.scoreFor("lowRttMidPipe", "Auto") > ctx.scoreFor("lowRttThrottled", "Auto"));

  // Google: demotes severely throttled 300KB/s node.
  assert.ok(ctx.scoreFor("highRttBigPipe", "Google") > ctx.scoreFor("lowRttThrottled", "Google"));

  // Download-Auto: big pipe wins over throttled; unstable pipe still loses.
  assert.ok(ctx.scoreFor("highRttBigPipe", "Download-Auto") > ctx.scoreFor("lowRttThrottled", "Download-Auto"));
  assert.ok(ctx.scoreFor("highRttBigPipe", "Download-Auto") > ctx.scoreFor("unstableBigPipe", "Download-Auto"));

  // Unobserved throughput stays neutral.
  assert.equal(mod.computeThroughputDeltaMs({ success: 10, failure: 0, delaySum: 1000 }, "download", nowSec), 0);

  // Displayed card effective delay respects groupName so card numbers match sort order.
  const dlBig = mod.effectiveDelayMsFor("highRttBigPipe", "Download-Auto");
  const dlThrottled = mod.effectiveDelayMsFor("lowRttThrottled", "Download-Auto");
  const autoBig = mod.effectiveDelayMsFor("highRttBigPipe", "Auto");
  assert.ok(dlBig < dlThrottled, `expected Download-Auto big=${dlBig} < throttled=${dlThrottled}`);
  assert.notEqual(autoBig, dlBig);
});

test("loading store prunes stale throughput and clears cf when ls > lf", () => {
  const today = formatTodayKey();
  const futureDate = new Date(Date.now() + 5 * 86400 * 1000);
  const futureDay = formatTodayKey(futureDate);
  const nowSec = Math.floor(Date.now() / 1000);
  const mod = setup({
    v: 2,
    data: {
      node: {
        days: {
          [today]: { s: 2, f: 0, ds: 200 },
          [futureDay]: { s: 99, f: 0, ds: 990 },
          "invalid-day": { s: 10 },
        },
        ls: 500,
        lf: 400,
        cf: 3,
        tp: 10_000,
        tpn: 4,
        tpt: nowSec - 31 * 86400,
      },
      "tp-only": {
        days: {},
        tp: 25_000,
        tpn: 3,
        tpt: nowSec - 60,
      },
    },
  });
  const stats = mod.getConnectivityStats("node");
  assert.equal(stats.consecutiveFailures, 0);
  assert.equal(stats.throughputKbps, 0);
  assert.equal(stats.throughputSamples, 0);
  assert.equal(stats.throughputUpdatedAt, 0);

  // Verify persisted localStorage itself was pruned (not just read-time masking)
  const persisted = JSON.parse(mod.__mem.get("proxy.connectivityStats"));
  assert.equal(persisted.data.node.cf, undefined);
  assert.equal(persisted.data.node.tp, undefined);
  assert.equal(persisted.data.node.tpn, undefined);
  assert.equal(persisted.data.node.tpt, undefined);
  assert.equal(persisted.data.node.days[futureDay], undefined);
  assert.equal(persisted.data.node.days["invalid-day"], undefined);
  assert.ok(persisted.data["tp-only"], "throughput-only node must survive pruning");
  assert.equal(mod.effectiveDelayMsFor("tp-only"), null);
});

test("listConnectivityScoreRows uses full-store prior matching effectiveDelayMsFor", () => {
  const today = formatTodayKey();
  const mod = setup({
    v: 2,
    data: {
      target: { days: { [today]: { s: 1, f: 0, ds: 50 } } },
      fast1: { days: { [today]: { s: 5, f: 0, ds: 250 } } },
      fast2: { days: { [today]: { s: 5, f: 0, ds: 250 } } },
      fast3: { days: { [today]: { s: 5, f: 0, ds: 250 } } },
    },
  });
  const rows = mod.listConnectivityScoreRows(["target"]);
  assert.equal(Math.round(rows[0].effectiveAvgDelayMs), mod.effectiveDelayMsFor("target"));
});

test("daily sample cap and recent fail-rate penalty prevent stale lossy node lock-in and neutral video throughput", () => {
  const now = new Date();
  const today = formatTodayKey(now);
  const yesterday = formatTodayKey(new Date(now.getTime() - 86400 * 1000));
  const nowSec = Math.floor(now.getTime() / 1000);

  const mod = setup({
    v: 2,
    data: {
      "lossy-heavy": {
        days: {
          [yesterday]: { s: 2500, f: 50, ds: 2500 * 700 + 50 * 5000 },
          [today]: { s: 200, f: 40, ds: 200 * 900 + 40 * 5000 },
        },
        ls: nowSec,
        lf: nowSec - 10,
        cf: 0,
        tp: 600,
        tpn: 20,
        tpt: nowSec,
      },
      "clean-today": {
        days: {
          [yesterday]: { s: 20, f: 0, ds: 20 * 400 },
          [today]: { s: 14, f: 0, ds: 14 * 400 },
        },
        ls: nowSec,
      },
    },
  });

  const ctx = mod.buildConnectivityScoreContext();
  assert.ok(
    ctx.scoreFor("clean-today", "Google") > ctx.scoreFor("lossy-heavy", "Google"),
    "clean-today should outrank lossy-heavy in Google group",
  );
  assert.equal(
    mod.computeThroughputDeltaMs(
      { success: 20, failure: 0, delaySum: 8000, throughputKbps: 600, throughputSamples: 20, throughputUpdatedAt: nowSec },
      "google",
      nowSec,
    ),
    0,
  );
});

test("1.5d half-life and stronger Google throughput penalty demote throttled node with old history", () => {
  const now = new Date();
  const today = formatTodayKey(now);
  const fiveDaysAgo = formatTodayKey(new Date(now.getTime() - 5 * 86400 * 1000));
  const nowSec = Math.floor(now.getTime() / 1000);

  const mod = setup({
    v: 2,
    data: {
      "throttled-old-star": {
        days: {
          [fiveDaysAgo]: { s: 50, f: 0, ds: 50 * 240 },
          [today]: { s: 45, f: 5, ds: 45 * 640 + 5 * 5000 },
        },
        ls: nowSec,
        tp: 245,
        tpn: 200,
        tpt: nowSec,
      },
      "clean-recent": {
        days: {
          [fiveDaysAgo]: { s: 50, f: 0, ds: 50 * 900 },
          [today]: { s: 50, f: 0, ds: 50 * 500 },
        },
        ls: nowSec,
      },
      "fast-1000kbps": {
        days: {
          [fiveDaysAgo]: { s: 50, f: 0, ds: 50 * 750 },
          [today]: { s: 46, f: 4, ds: 46 * 680 + 4 * 5000 },
        },
        ls: nowSec,
        tp: 1000,
        tpn: 50,
        tpt: nowSec,
      },
    },
  });

  assert.equal(mod.connectivityDecayWeight(3), 0.25);

  const ctx = mod.buildConnectivityScoreContext();
  assert.ok(
    ctx.scoreFor("clean-recent", "Google") > ctx.scoreFor("throttled-old-star", "Google"),
    "clean-recent must outrank throttled-old-star in Google",
  );
  assert.ok(
    ctx.scoreFor("fast-1000kbps", "Google") > ctx.scoreFor("throttled-old-star", "Google"),
    "fast-1000kbps must outrank throttled-old-star in Google",
  );
  assert.equal(
    mod.computeThroughputDeltaMs(
      { success: 20, failure: 0, delaySum: 8000, throughputKbps: 600, throughputSamples: 10, throughputUpdatedAt: nowSec },
      "google",
      nowSec,
    ),
    0,
  );
});

test("stronger Auto and Google throughput weights demote 160KB/s node below 1500KB/s node with single failure", () => {
  const today = formatTodayKey();
  const nowSec = Math.floor(Date.now() / 1000);
  const mod = setup({
    v: 2,
    data: {
      "slow-160": {
        days: { [today]: { s: 40, f: 0, ds: 40 * 450 } },
        ls: nowSec,
        tp: 160,
        tpn: 20,
        tpt: nowSec,
      },
      "fast-1500": {
        days: { [today]: { s: 40, f: 0, ds: 40 * 480 } },
        ls: nowSec - 120,
        lf: nowSec - 60,
        cf: 1,
        tp: 1500,
        tpn: 10,
        tpt: nowSec,
      },
    },
  });
  const ctx = mod.buildConnectivityScoreContext();
  for (const group of ["Auto", "Google"]) {
    assert.ok(
      ctx.scoreFor("fast-1500", group) > ctx.scoreFor("slow-160", group),
      `expected fast-1500 to outrank slow-160 in ${group}`,
    );
  }
});
