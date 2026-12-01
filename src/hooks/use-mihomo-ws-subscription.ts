import { useLocalStorage } from "foxact/use-local-storage";
import { useCallback, useEffect, useRef } from "react";
import { mutate, type MutatorCallback } from "swr";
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

  const wsRef = useRef<MihomoWebSocket | null>(null);
  const wsFirstConnectionRef = useRef<boolean>(true);
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const response = useSWRSubscription<T, any, string | null>(
    subscriptKey,
    (_key, { next }) => {
      let isMounted = true;
      let retryDelayMs = BACKOFF_INITIAL_MS;

      const clearReconnectTimer = () => {
        if (timeoutRef.current) {
          clearTimeout(timeoutRef.current);
          timeoutRef.current = null;
        }
      };

      const closeSocket = async () => {
        if (wsRef.current) {
          await wsRef.current.close();
          wsRef.current = null;
        }
      };

      const nextBackoffDelay = () => {
        const delay = retryDelayMs;
        retryDelayMs = Math.min(retryDelayMs * 2, BACKOFF_MAX_MS);
        return delay;
      };

      const scheduleReconnect = async () => {
        if (!isMounted) return;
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
        clearReconnectTimer();
        cleanup?.();
        void closeSocket();
      };

      const handleMessage = (msg: Message) => {
        if (msg.type !== "Text") return;
        retryDelayMs = BACKOFF_INITIAL_MS;
        handleTextMessage(msg.data);
      };

      async function connectWs() {
        let openedWs: MihomoWebSocket | null = null;
        try {
          const ws_ = await connect();
          openedWs = ws_;
          if (!isMounted) {
            await ws_.close();
            return;
          }

          clearReconnectTimer();

          if (onConnected) {
            await onConnected(ws_);
            if (!isMounted) {
              await ws_.close();
              return;
            }
          }

          wsRef.current = ws_;
          ws_.addListener(handleMessage);
        } catch (ignoreError) {
          if (openedWs && wsRef.current !== openedWs) {
            await openedWs.close().catch(() => {});
          }
          if (!wsRef.current && isMounted) {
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
      mutate(subscriptionCacheKey);
    }
  }, [subscriptionCacheKey]);

  const refresh = useCallback(() => {
    setDate(Date.now());
  }, [setDate]);

  return { response, refresh, subscriptionCacheKey, wsRef };
};
