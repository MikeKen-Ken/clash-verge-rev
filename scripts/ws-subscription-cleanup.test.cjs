const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const v8 = require("node:v8");

const root = path.resolve(__dirname, "..");
const ts = require(path.join(root, "node_modules/typescript"));

function loadTs(stubs, relative, globals = {}) {
  const modules = new Map();
  const load = (rel) => {
    const file = path.isAbsolute(rel) ? rel : path.join(root, rel);
    if (modules.has(file)) return modules.get(file);
    const exports = {};
    modules.set(file, exports);
    const code = ts.transpileModule(fs.readFileSync(file, "utf8"), {
      fileName: file,
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.ReactJSX,
      },
    }).outputText;
    vm.runInNewContext(code, {
      exports,
      console,
      setTimeout,
      clearTimeout,
      Date,
      Map,
      Set,
      Promise,
      WeakRef,
      require: (id) => {
        if (Object.hasOwn(stubs, id)) return stubs[id];
        const base = id.startsWith("@/")
          ? path.join(root, "src", id.slice(2))
          : path.resolve(path.dirname(file), id);
        return load(base + ".ts");
      },
      ...globals,
    });
    return exports;
  };
  return load(relative);
}

function createReactMock() {
  const states = [];
  const refs = [];
  const cleanups = [];
  const prevDeps = [];
  let stateIdx = 0;
  let refIdx = 0;
  let effectIdx = 0;
  let pendingEffects = [];

  const react = {
    useState(init) {
      const idx = stateIdx++;
      if (!(idx in states)) {
        states[idx] = typeof init === "function" ? init() : init;
      }
      const setState = (val) => {
        states[idx] = typeof val === "function" ? val(states[idx]) : val;
      };
      return [states[idx], setState];
    },
    useRef(init) {
      const idx = refIdx++;
      if (!(idx in refs)) {
        refs[idx] = { current: init };
      }
      return refs[idx];
    },
    useCallback(fn) {
      return fn;
    },
    useMemo(fn) {
      return fn();
    },
    useEffect(fn, deps) {
      const idx = effectIdx++;
      pendingEffects.push({ idx, fn, deps });
    },
  };

  return {
    react,
    beginRender() {
      stateIdx = 0;
      refIdx = 0;
      effectIdx = 0;
      pendingEffects = [];
    },
    flushEffects() {
      for (const eff of pendingEffects) {
        const last = prevDeps[eff.idx];
        const depsChanged =
          !last ||
          !eff.deps ||
          last.length !== eff.deps.length ||
          eff.deps.some((d, i) => !Object.is(d, last[i]));
        if (!depsChanged) continue;
        if (typeof cleanups[eff.idx] === "function") {
          cleanups[eff.idx]();
        }
        const ret = eff.fn();
        cleanups[eff.idx] = typeof ret === "function" ? ret : undefined;
        prevDeps[eff.idx] = eff.deps;
      }
      pendingEffects = [];
    },
    cleanupAll() {
      for (const fn of cleanups) {
        if (typeof fn === "function") fn();
      }
    },
  };
}

test("useMihomoWsSubscription evicts stale $sub$ key from SWR cache on refresh", () => {
  const r = createReactMock();
  const swrCache = new Map();
  let currentSubKey = null;
  let subCleanup = null;
  let localDate = 1000;

  const { useMihomoWsSubscription } = loadTs(
    {
      react: r.react,
      "foxact/use-local-storage": {
        useLocalStorage: () => [
          localDate,
          (nextVal) => {
            localDate = nextVal;
          },
        ],
      },
      swr: {
        mutate: () => {},
        useSWRConfig: () => ({ cache: swrCache }),
      },
      "swr/subscription": {
        __esModule: true,
        default: (key, subscribe) => {
          if (key !== currentSubKey) {
            if (subCleanup) subCleanup();
            currentSubKey = key;
            if (key) {
              subCleanup = subscribe(key, { next: () => {} });
            } else {
              subCleanup = null;
            }
          }
          return { data: undefined, error: undefined };
        },
      },
      "tauri-plugin-mihomo-api": {},
    },
    "src/hooks/use-mihomo-ws-subscription.ts",
  );

  const renderOnce = (visible) => {
    r.beginRender();
    const res = useMihomoWsSubscription({
      storageKey: "test_date",
      buildSubscriptKey: (d) => (visible ? `testKey-${d}` : null),
      fallbackData: [],
      connect: async () => ({ addListener() {}, close: async () => {} }),
      setupHandlers: () => ({ handleMessage() {} }),
    });
    r.flushEffects();
    return res;
  };

  const first = renderOnce(true);
  assert.equal(first.subscriptionCacheKey, "$sub$testKey-1000");
  swrCache.set("$sub$testKey-1000", [{ id: "old" }]);

  // Hiding keeps existing cache key intact
  renderOnce(false);
  assert.equal(swrCache.has("$sub$testKey-1000"), true);

  // Calling refresh() generates a new date key; old $sub$ key must be evicted
  first.refresh();
  const second = renderOnce(true);
  assert.notEqual(second.subscriptionCacheKey, "$sub$testKey-1000");
  assert.equal(
    swrCache.has("$sub$testKey-1000"),
    false,
    "stale $sub$ key should be evicted from SWR cache after refresh",
  );
  swrCache.set(second.subscriptionCacheKey, [{ id: "latest" }]);
  renderOnce(false);
  r.cleanupAll();
  assert.equal(
    swrCache.has(second.subscriptionCacheKey),
    false,
    "last $sub$ key should be evicted on unmount even after key turned null",
  );
});

test("useLogData cleanup releases buffered log objects even while handler closure is retained", async () => {
  v8.setFlagsFromString("--expose-gc");
  const gc = vm.runInNewContext("gc");
  const r = createReactMock();
  let capturedHandlers = null;
  let weakObjRef = null;

  const customJSON = {
    parse(str) {
      const obj = JSON.parse(str);
      weakObjRef = new WeakRef(obj);
      return obj;
    },
    stringify: JSON.stringify,
  };

  const { useLogData } = loadTs(
    {
      react: r.react,
      dayjs: () => ({ format: () => "00:00:00" }),
      swr: { mutate: () => {}, useSWRConfig: () => ({ cache: new Map() }) },
      "tauri-plugin-mihomo-api": {
        MihomoWebSocket: { connect_logs: async () => ({ addListener() {}, close: async () => {} }) },
        getClashLogs: async () => [],
      },
      "@/services/cmds": { getClashLogs: async () => [] },
      "@/utils/debug": { debugLog() {} },
      "./use-clash-log": { useClashLog: () => [{ logLevel: "info" }] },
      "./use-mihomo-ws-subscription": {
        useMihomoWsSubscription: (opts) => {
          if (!capturedHandlers) {
            capturedHandlers = opts.setupHandlers({
              next: () => {},
              scheduleReconnect: async () => {},
              isMounted: () => true,
            });
          }
          return { response: { data: [] }, refresh: () => {}, subscriptionCacheKey: "getClashLog-1" };
        },
      },
      "./use-visibility": { useVisibility: () => true },
      "./use-verge": { useVerge: () => ({ verge: { enable_log: true } }) },
    },
    "src/hooks/use-log-data.ts",
    { JSON: customJSON },
  );

  r.beginRender();
  useLogData({ isActive: false, skipSnapshotBackfill: true });
  r.flushEffects();

  capturedHandlers.handleMessage(JSON.stringify({ type: "info", payload: "buffered-msg" }));
  capturedHandlers.cleanup();
  // Keep capturedHandlers alive (simulating swr/subscription disposers Map retaining the closure).
  // ECMAScript WeakRef KeepDuringJob retains targets until the current turn finishes.
  await new Promise((resolve) => setTimeout(resolve, 0));
  gc();
  assert.equal(
    weakObjRef.deref(),
    undefined,
    "cleanup() must clear internal buffer so buffered log objects can be garbage collected",
  );
  assert.ok(capturedHandlers);
});

test("useConnectionData cleanup releases pendingRaw even while handler closure is retained", async () => {
  v8.setFlagsFromString("--expose-gc");
  const gc = vm.runInNewContext("gc");
  const r = createReactMock();
  let capturedHandlers = null;

  const { useConnectionData } = loadTs(
    {
      react: r.react,
      swr: { mutate: () => {}, useSWRConfig: () => ({ cache: new Map() }) },
      "tauri-plugin-mihomo-api": {
        MihomoWebSocket: { connect_connections: async () => ({ addListener() {}, close: async () => {} }) },
      },
      "@/utils/closed-connections-storage": {
        flushConnectionPersist: async () => {},
        getClosedConnectionsFromStorage: async () => [],
        getConnectionSnapshot: async () => null,
        readConnectionStorageState: async () => ({ snapshot: null, closedConnections: [] }),
        setClosedConnectionsInStorage: async () => {},
        setConnectionSnapshot: () => {},
      },
      "@/utils/reject-closed-dedupe": {
        compactRejectClosed: (x) => x,
        isRejectOutbound: () => false,
        upsertRejectClosedBatch: (a, b) => a.concat(b),
      },
      "@/utils/non-direct-session-traffic": { computeNonDirectSessionTraffic: () => ({ upload: 0, download: 0 }) },
      "./use-process-icon": { registerProcessPath() {} },
      "./use-mihomo-ws-subscription": {
        useMihomoWsSubscription: (opts) => {
          if (!capturedHandlers) {
            capturedHandlers = opts.setupHandlers({
              next: () => {},
              scheduleReconnect: async () => {},
              isMounted: () => true,
            });
          }
          return { response: { data: undefined }, refresh: () => {}, subscriptionCacheKey: "getClashConnection-1" };
        },
      },
      "./use-system-state": { useSystemState: () => ({ isTunModeAvailable: false }) },
      "./use-verge": { useVerge: () => ({ verge: { enable_tun_mode: false } }) },
      "./use-visibility": { useVisibility: () => false },
      "./use-connection-setting": {
        DEFAULT_CLOSED_CONNECTIONS_LIMIT: 2000,
        useConnectionSetting: () => [{ closedConnectionsLimit: 2000 }],
      },
    },
    "src/hooks/use-connection-data.ts",
  );

  r.beginRender();
  useConnectionData();
  r.flushEffects();

  let weakPayloadRef = null;
  (() => {
    const dynamicPayload = new String(
      JSON.stringify({ uploadTotal: 1, downloadTotal: 2, connections: [], pad: "x".repeat(128) }),
    );
    weakPayloadRef = new WeakRef(dynamicPayload);
    capturedHandlers.handleMessage(dynamicPayload);
  })();
  capturedHandlers.cleanup();
  await new Promise((resolve) => setTimeout(resolve, 0));
  gc();
  assert.equal(
    weakPayloadRef.deref(),
    undefined,
    "cleanup() must clear pendingRaw so large raw JSON snapshots can be garbage collected",
  );
  assert.ok(capturedHandlers);
});

test("MihomoWebSocket cleans up Channel callback on close and on failed invoke", async () => {
  const cjsPath = path.join(root, "vendor/tauri-plugin-mihomo/dist-js/index.cjs");
  let cleanupCalls = 0;
  let shouldRejectInvoke = false;
  let lastChannel = null;

  class FakeChannel {
    constructor() {
      this.onmessage = null;
      lastChannel = this;
    }
    cleanupCallback() {
      cleanupCalls += 1;
    }
  }

  const fakeCore = {
    Channel: FakeChannel,
    async invoke(cmd) {
      if (cmd === "plugin:mihomo|ws_logs" && shouldRejectInvoke) {
        throw new Error("invoke failed");
      }
      if (cmd === "plugin:mihomo|ws_disconnect") {
        throw new Error("disconnect failed");
      }
      return 77;
    },
  };

  const exportsObj = {};
  vm.runInNewContext(fs.readFileSync(cjsPath, "utf8"), {
    exports: exportsObj,
    module: { exports: exportsObj },
    require: (id) => (id === "@tauri-apps/api/core" ? fakeCore : {}),
    Set,
    Promise,
    Error,
  });

  const ws = await exportsObj.MihomoWebSocket.connect_logs("info");
  await ws.close();
  assert.equal(cleanupCalls, 1, "close() must clean up Channel even when ws_disconnect rejects");

  shouldRejectInvoke = true;
  await assert.rejects(() => exportsObj.MihomoWebSocket.connect_logs("info"), /invoke failed/);
  assert.equal(cleanupCalls, 2, "failed invoke must clean up newly created Channel");
  assert.equal(typeof lastChannel.onmessage, "function");
});

test("closed-connections-storage skips redundant IndexedDB writes when closed and active lists are unchanged", async () => {
  const putCalls = [];
  const fakeDb = {
    objectStoreNames: { contains: () => true },
    close() {},
    transaction() {
      const tx = {
        oncomplete: null,
        onabort: null,
        onerror: null,
        objectStore() {
          return {
            put(value, key) {
              putCalls.push({ key, value });
            },
            get() {
              return { result: undefined };
            },
          };
        },
      };
      queueMicrotask(() => tx.oncomplete && tx.oncomplete());
      return tx;
    },
  };
  const indexedDB = {
    open() {
      const req = { result: fakeDb, onsuccess: null, onerror: null, onupgradeneeded: null };
      queueMicrotask(() => req.onsuccess && req.onsuccess());
      return req;
    },
  };

  const storage = loadTs(
    {},
    "src/utils/closed-connections-storage.ts",
    {
      window: { indexedDB, addEventListener() {} },
      document: { visibilityState: "visible", addEventListener() {} },
    },
  );

  const closedList = [{ id: "c1" }];
  const activeList = [{ id: "a1" }];
  storage.setConnectionSnapshot(
    { uploadTotal: 0, downloadTotal: 0, activeConnections: activeList, closedConnections: closedList },
    { immediate: true },
  );
  await storage.flushConnectionPersist();
  assert.equal(putCalls.filter((c) => c.key === "list").length, 1);
  assert.equal(putCalls.filter((c) => c.key === "snapshot").length, 1);

  // Repeating setConnectionSnapshot with identical activeList & closedList references should be a no-op
  storage.setConnectionSnapshot(
    { uploadTotal: 0, downloadTotal: 0, activeConnections: activeList, closedConnections: closedList },
    { immediate: true },
  );
  await storage.flushConnectionPersist();

  assert.equal(putCalls.filter((c) => c.key === "list").length, 1);
  assert.equal(
    putCalls.filter((c) => c.key === "snapshot").length,
    1,
    "unchanged activeConnections & closedConnections should skip redundant snapshot write",
  );
});
