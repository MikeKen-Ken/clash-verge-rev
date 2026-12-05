const test = require("node:test");
const assert = require("node:assert/strict");
const createLoader = require("./helpers/load-typescript.cjs");

function createEmitter() {
  const listeners = new Map();
  return {
    addEventListener(type, fn) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    emit(type) {
      for (const fn of [...(listeners.get(type) ?? [])]) {
        fn();
      }
    },
    listenerCount(type) {
      return listeners.get(type)?.size ?? 0;
    },
  };
}

function loadVisibilityModule() {
  return createLoader({
    "@tauri-apps/api/event": { listen: async () => () => {} },
    "@tauri-apps/api/window": {
      getCurrentWindow: () => ({ isVisible: async () => true }),
    },
    react: {
      useSyncExternalStore: (_sub, getSnapshot) => getSnapshot(),
    },
  })("src/hooks/use-visibility.ts");
}

test("tauri window visibility event toggles snapshot even when document stays visible", async () => {
  const { createVisibilityStore } = loadVisibilityModule();
  const doc = { ...createEmitter(), visibilityState: "visible" };
  const win = createEmitter();
  let emitTauriVisibility = null;

  const store = createVisibilityStore({
    doc,
    win,
    isTauri: () => true,
    listenWindowVisibility: async (handler) => {
      emitTauriVisibility = handler;
      return () => {};
    },
    getWindowVisible: async () => true,
  });

  let notifications = 0;
  const unsubscribe = store.subscribe(() => {
    notifications += 1;
  });
  await Promise.resolve();

  assert.equal(store.getSnapshot(), true);
  emitTauriVisibility(false);
  assert.equal(store.getSnapshot(), false);
  assert.equal(notifications, 1);

  emitTauriVisibility(true);
  assert.equal(store.getSnapshot(), true);
  assert.equal(notifications, 2);

  unsubscribe();
});

test("focus and pointerdown self-heal windowVisible back to true", async () => {
  const { createVisibilityStore } = loadVisibilityModule();
  const doc = { ...createEmitter(), visibilityState: "visible" };
  const win = createEmitter();
  let emitTauriVisibility = null;

  const store = createVisibilityStore({
    doc,
    win,
    isTauri: () => true,
    listenWindowVisibility: async (handler) => {
      emitTauriVisibility = handler;
      return () => {};
    },
    getWindowVisible: async () => true,
  });

  const unsubscribe = store.subscribe(() => {});
  await Promise.resolve();

  emitTauriVisibility(false);
  assert.equal(store.getSnapshot(), false);
  win.emit("focus");
  assert.equal(store.getSnapshot(), true);

  emitTauriVisibility(false);
  assert.equal(store.getSnapshot(), false);
  doc.emit("pointerdown");
  assert.equal(store.getSnapshot(), true);

  unsubscribe();
});

test("late initial isVisible() result does not overwrite newer visibility event", async () => {
  const { createVisibilityStore } = loadVisibilityModule();
  const doc = { ...createEmitter(), visibilityState: "visible" };
  const win = createEmitter();
  let emitTauriVisibility = null;
  let resolveInitialVisible = null;

  const store = createVisibilityStore({
    doc,
    win,
    isTauri: () => true,
    listenWindowVisibility: async (handler) => {
      emitTauriVisibility = handler;
      return () => {};
    },
    getWindowVisible: () =>
      new Promise((resolve) => {
        resolveInitialVisible = resolve;
      }),
  });

  const unsubscribe = store.subscribe(() => {});
  await Promise.resolve();

  emitTauriVisibility(false);
  assert.equal(store.getSnapshot(), false);

  resolveInitialVisible(true);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(store.getSnapshot(), false);

  unsubscribe();
});

test("document visibilitychange combines with windowVisible via logical AND", async () => {
  const { createVisibilityStore } = loadVisibilityModule();
  const doc = { ...createEmitter(), visibilityState: "visible" };
  const win = createEmitter();
  let emitTauriVisibility = null;

  const store = createVisibilityStore({
    doc,
    win,
    isTauri: () => true,
    listenWindowVisibility: async (handler) => {
      emitTauriVisibility = handler;
      return () => {};
    },
    getWindowVisible: async () => true,
  });

  const unsubscribe = store.subscribe(() => {});
  await Promise.resolve();

  doc.visibilityState = "hidden";
  doc.emit("visibilitychange");
  assert.equal(store.getSnapshot(), false);

  emitTauriVisibility(false);
  doc.visibilityState = "visible";
  doc.emit("visibilitychange");
  assert.equal(store.getSnapshot(), false);

  emitTauriVisibility(true);
  assert.equal(store.getSnapshot(), true);

  unsubscribe();
});

test("unsubscribing before listen() resolves calls unlisten without leaking listeners", async () => {
  const { createVisibilityStore } = loadVisibilityModule();
  const doc = { ...createEmitter(), visibilityState: "visible" };
  const win = createEmitter();
  let resolveListen = null;
  let unlistenCalls = 0;

  const store = createVisibilityStore({
    doc,
    win,
    isTauri: () => true,
    listenWindowVisibility: () =>
      new Promise((resolve) => {
        resolveListen = resolve;
      }),
    getWindowVisible: async () => true,
  });

  const unsubscribe = store.subscribe(() => {});
  assert.equal(doc.listenerCount("visibilitychange"), 1);
  assert.equal(doc.listenerCount("pointerdown"), 1);
  assert.equal(win.listenerCount("focus"), 1);

  unsubscribe();
  assert.equal(doc.listenerCount("visibilitychange"), 0);
  assert.equal(doc.listenerCount("pointerdown"), 0);
  assert.equal(win.listenerCount("focus"), 0);

  resolveListen(() => {
    unlistenCalls += 1;
  });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(unlistenCalls, 1);
});
