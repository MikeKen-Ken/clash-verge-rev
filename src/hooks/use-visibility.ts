import type { UnlistenFn } from "@tauri-apps/api/event";
import { useSyncExternalStore } from "react";

export const WINDOW_VISIBILITY_EVENT = "verge://window-visibility";

type Listener = () => void;

interface EventTargetLike {
  addEventListener: (type: string, listener: () => void) => void;
  removeEventListener: (type: string, listener: () => void) => void;
}

interface DocumentLike extends EventTargetLike {
  visibilityState: string;
}

export interface VisibilityStoreDeps {
  doc?: DocumentLike | null;
  win?: EventTargetLike | null;
  isTauri?: () => boolean;
  listenWindowVisibility?: (
    handler: (visible: boolean) => void,
  ) => Promise<UnlistenFn>;
  getWindowVisible?: () => Promise<boolean>;
}

const isTauriRuntime = () =>
  typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

export const createVisibilityStore = (deps: VisibilityStoreDeps = {}) => {
  const doc =
    deps.doc !== undefined
      ? deps.doc
      : typeof document === "undefined"
        ? null
        : document;
  const win =
    deps.win !== undefined
      ? deps.win
      : typeof window === "undefined"
        ? null
        : window;
  const checkTauri = deps.isTauri ?? isTauriRuntime;
  const listenVisibility =
    deps.listenWindowVisibility ??
    (async (handler: (visible: boolean) => void) => {
      const { listen } = await import("@tauri-apps/api/event");
      return listen<boolean>(WINDOW_VISIBILITY_EVENT, (event) => {
        handler(Boolean(event.payload));
      });
    });
  const queryWindowVisible =
    deps.getWindowVisible ??
    (async () => {
      const { getCurrentWindow } = await import("@tauri-apps/api/window");
      return getCurrentWindow().isVisible();
    });

  let docVisible = doc ? doc.visibilityState === "visible" : true;
  let windowVisible = true;
  let version = 0;
  let teardown: (() => void) | null = null;
  const listeners = new Set<Listener>();

  const getSnapshot = () => docVisible && windowVisible;

  const updateState = (nextDocVisible: boolean, nextWindowVisible: boolean) => {
    const prevEffective = getSnapshot();
    docVisible = nextDocVisible;
    windowVisible = nextWindowVisible;
    version += 1;
    if (getSnapshot() !== prevEffective) {
      listeners.forEach((listener) => listener());
    }
  };

  const attach = () => {
    docVisible = doc ? doc.visibilityState === "visible" : true;
    let disposed = false;
    let unlistenWindowVisibility: UnlistenFn | null = null;

    const handleVisibilityChange = () => {
      const nextDocVisible = doc ? doc.visibilityState === "visible" : true;
      updateState(nextDocVisible, windowVisible);
    };

    const handleInteractive = () => {
      updateState(true, true);
    };

    if (doc) {
      doc.addEventListener("visibilitychange", handleVisibilityChange);
      doc.addEventListener("pointerdown", handleInteractive);
    }
    if (win) {
      win.addEventListener("focus", handleInteractive);
    }

    if (checkTauri()) {
      const initVersion = version;
      void listenVisibility((visible) => {
        if (disposed) return;
        const nextWindowVisible = Boolean(visible);
        const nextDocVisible =
          nextWindowVisible && doc
            ? doc.visibilityState === "visible"
            : docVisible;
        updateState(nextDocVisible, nextWindowVisible);
      })
        .then((unlisten) => {
          if (disposed) {
            unlisten();
            return;
          }
          unlistenWindowVisibility = unlisten;
        })
        .catch(() => {});

      void queryWindowVisible()
        .then((isVis) => {
          if (disposed || version !== initVersion) return;
          updateState(docVisible, Boolean(isVis));
        })
        .catch(() => {});
    }

    return () => {
      disposed = true;
      if (doc) {
        doc.removeEventListener("visibilitychange", handleVisibilityChange);
        doc.removeEventListener("pointerdown", handleInteractive);
      }
      if (win) {
        win.removeEventListener("focus", handleInteractive);
      }
      if (unlistenWindowVisibility) {
        unlistenWindowVisibility();
        unlistenWindowVisibility = null;
      }
    };
  };

  const subscribe = (listener: Listener) => {
    listeners.add(listener);
    if (listeners.size === 1 && !teardown) {
      teardown = attach();
    }
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0 && teardown) {
        teardown();
        teardown = null;
      }
    };
  };

  return {
    subscribe,
    getSnapshot,
  };
};

const defaultVisibilityStore = createVisibilityStore();

export const useVisibility = () =>
  useSyncExternalStore(
    defaultVisibilityStore.subscribe,
    defaultVisibilityStore.getSnapshot,
    () => true,
  );
