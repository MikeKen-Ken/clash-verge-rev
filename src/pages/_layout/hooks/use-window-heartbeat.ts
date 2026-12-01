import { invoke } from "@tauri-apps/api/core";
import { useEffect } from "react";

const HEARTBEAT_GAP_MS = 5_000;

/**
 * Posts at a bounded 5s cadence. When the document is visible, each probe waits
 * for one requestAnimationFrame so a hung compositor stops heartbeats. When the
 * document is occluded/hidden behind another app, Chromium pauses rAF, so the
 * timer posts directly to avoid destroying a healthy backgrounded window.
 */
export function useWindowHeartbeat() {
  useEffect(() => {
    let stopped = false;
    let inFlight = false;
    let lastSent = -HEARTBEAT_GAP_MS;
    let frame = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const send = (now: number) => {
      if (stopped || inFlight || now - lastSent < HEARTBEAT_GAP_MS) return;
      inFlight = true;
      lastSent = now;
      void invoke("window_heartbeat")
        .catch(() => {})
        .finally(() => {
          inFlight = false;
        });
    };

    const schedule = () => {
      if (stopped) return;
      if (timer !== null) {
        clearTimeout(timer);
      }
      timer = setTimeout(() => {
        timer = null;
        if (stopped) return;
        if (document.visibilityState === "visible") {
          frame = window.requestAnimationFrame((now) => {
            send(now);
            schedule();
          });
        } else {
          send(performance.now());
          schedule();
        }
      }, HEARTBEAT_GAP_MS);
    };

    frame = window.requestAnimationFrame((now) => {
      send(now);
      schedule();
    });

    const onVisible = () => {
      if (document.visibilityState === "visible") {
        lastSent = -HEARTBEAT_GAP_MS;
        window.cancelAnimationFrame(frame);
        frame = window.requestAnimationFrame((now) => {
          send(now);
          schedule();
        });
      }
    };
    document.addEventListener("visibilitychange", onVisible);

    return () => {
      stopped = true;
      if (timer !== null) {
        clearTimeout(timer);
      }
      window.cancelAnimationFrame(frame);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);
}
