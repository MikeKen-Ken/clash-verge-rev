import { useLocalStorage } from "foxact/use-local-storage";
import { useCallback, useEffect, useRef } from "react";
import { mutate, useSWRConfig, type MutatorCallback } from "swr";
import useSWRSubscription from "swr/subscription";
import { type Message, type MihomoWebSocket } from "tauri-plugin-mihomo-api";

export const RECONNECT_DELAY_MS = 100;
const BACKOFF_INITIAL_MS = 250;
const BACKOFF_MAX_MS = 5_000;

type NextFn<T> = (error?: any, data?: T | MutatorCallback<T>) => void;

interface HandlerContext<T> {
  next: NextFn<T>;
  scheduleReconnect: () => Promise<void>;
  isMounted: () => boolean;
}

interface HandlerResult {
  handleMessage: (data: string) => void;
  onConnected?: (ws: MihomoWebSocket) => Promise<void> | void;
  cleanup?: () => void;
}

interface UseMihomoWsSubscriptionOptions<T> {
  storageKey: string;
  buildSubscriptKey: (date: number) => string | null;
  fallbackData: T;
  connect: () => Promise<MihomoWebSocket>;
  keepPreviousData?: boolean;
  setupHandlers: (ctx: HandlerContext<T>) => HandlerResult;
}

export const useMihomoWsSubscription = <T>(
  options: UseMihomoWsSubscriptionOptions<T>,
) => {
  const {
    storageKey,
    buildSubscriptKey,
    fallbackData,
    connect,
    keepPreviousData = true,
    setupHandlers,
  } = options;

  const [date, setDate] = useLocalStorage(storageKey, Date.now());
  const subscriptKey = buildSubscriptKey(date);
  const subscriptionCacheKey = subscriptKey ? `$sub$${subscriptKey}` : null;
  const { cache } = useSWRConfig();
  const prevNonNullCacheKeyRef = useRef<string | null>(null);

  const wsRef = useRef<MihomoWebSocket | null>(null);
  const wsFirstConnectionRef = useRef<boolean>(true);
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const response = useSWRSubscription<T, any, string | null>(
    subscriptKey,
    (_key, { next }) => {
      let isMounted = true;
      let connectGen = 0;
      let localWs: MihomoWebSocket | null = null;
      let retryDelayMs = BACKOFF_INITIAL_MS;

      const clearReconnectTimer = () => {
        if (timeoutRef.current) {
          clearTimeout(timeoutRef.current);
          timeoutRef.current = null;
        }
      };

      const closeSocket = async () => {
        const target = localWs ?? wsRef.current;
        localWs = null;
        if (target && wsRef.current === target) {
          wsRef.current = null;
        }
        if (target) {
          await target.close().catch(() => {});
        }
      };

      const nextBackoffDelay = () => {
        const delay = retryDelayMs;
        retryDelayMs = Math.min(retryDelayMs * 2, BACKOFF_MAX_MS);
        return delay;
      };

      const scheduleReconnect = async () => {
        if (!isMounted) return;
        connectGen += 1;
        clearReconnectTimer();
        await closeSocket();
        if (!isMounted) return;
        timeoutRef.current = setTimeout(connectWs, nextBackoffDelay());
      };

      const {
        handleMessage: handleTextMessage,
        onConnected,
        cleanup,
      } = setupHandlers({
        next,
        scheduleReconnect,
        isMounted: () => isMounted,
      });

      const cleanupAll = () => {
        connectGen += 1;
        clearReconnectTimer();
        cleanup?.();
        void closeSocket();
      };

      const handleMessage = (msg: Message) => {
        if (!isMounted) return;
        if (msg.type === "Close") {
          void scheduleReconnect();
          return;
        }
        if (msg.type !== "Text") return;
        retryDelayMs = BACKOFF_INITIAL_MS;
        handleTextMessage(msg.data);
      };

      async function connectWs() {
        const myGen = ++connectGen;
        let openedWs: MihomoWebSocket | null = null;
        try {
          const ws_ = await connect();
          openedWs = ws_;
          if (!isMounted || myGen !== connectGen) {
            await ws_.close().catch(() => {});
            return;
          }

          clearReconnectTimer();

          if (onConnected) {
            await onConnected(ws_);
            if (!isMounted || myGen !== connectGen) {
              await ws_.close().catch(() => {});
              return;
            }
          }

          localWs = ws_;
          wsRef.current = ws_;
          ws_.addListener(handleMessage);
        } catch (ignoreError) {
          if (openedWs && localWs !== openedWs) {
            await openedWs.close().catch(() => {});
          }
          if (!localWs && isMounted && myGen === connectGen) {
            clearReconnectTimer();
            timeoutRef.current = setTimeout(connectWs, nextBackoffDelay());
          }
        }
      }

      if (wsFirstConnectionRef.current || !wsRef.current) {
        wsFirstConnectionRef.current = false;
        cleanupAll();
        void connectWs();
      }

      return () => {
        isMounted = false;
        wsFirstConnectionRef.current = true;
        cleanupAll();
      };
    },
    {
      fallbackData,
      keepPreviousData,
    },
  );

  useEffect(() => {
    if (subscriptionCacheKey) {
      if (
        prevNonNullCacheKeyRef.current &&
        prevNonNullCacheKeyRef.current !== subscriptionCacheKey
      ) {
        (cache as Map<string, unknown>).delete(prevNonNullCacheKeyRef.current);
      }
      prevNonNullCacheKeyRef.current = subscriptionCacheKey;
      mutate(subscriptionCacheKey);
    }
  }, [cache, subscriptionCacheKey]);

  useEffect(() => {
    return () => {
      if (prevNonNullCacheKeyRef.current) {
        (cache as Map<string, unknown>).delete(prevNonNullCacheKeyRef.current);
        prevNonNullCacheKeyRef.current = null;
      }
    };
  }, [cache]);

  const refresh = useCallback(() => {
    setDate(Date.now());
  }, [setDate]);

  return { response, refresh, subscriptionCacheKey, wsRef };
};
