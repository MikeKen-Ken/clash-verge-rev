import { useCallback, useEffect, useRef } from "react";

import {
  GOOGLE_AUTO_CHECK_POLL_INTERVAL_MS,
  GOOGLE_AUTO_CHECK_STARTUP_DELAY_MS,
  GOOGLE_CHECK_CONFIG_UPDATED_EVENT,
  isGoogleRegionCheckRunning,
  loadGoogleCheckConfig,
  loadGoogleCheckLastRunAt,
  runGoogleRegionCheck,
  shouldRunScheduledGoogleCheck,
} from "@/services/google-region-check";

export const GoogleCheckSchedulerBridge = () => {
  const inProgressRef = useRef(false);
  const lastFailureAtRef = useRef(0);

  const runIfDue = useCallback(async () => {
    if (inProgressRef.current) return;
    const cfg = loadGoogleCheckConfig();
    const lastRunAtMs = loadGoogleCheckLastRunAt();
    if (
      !shouldRunScheduledGoogleCheck({
        enabled: cfg.autoCheckEnabled,
        intervalHours: cfg.autoCheckIntervalHours,
        lastRunAtMs,
        lastFailureAtMs: lastFailureAtRef.current,
        nowMs: Date.now(),
        isRunning: isGoogleRegionCheckRunning(),
      })
    ) {
      return;
    }

    inProgressRef.current = true;
    try {
      const report = await runGoogleRegionCheck({
        triggeredBy: "scheduled",
        autoApply: cfg.autoApplyOnSchedule,
      });
      if (report.error) {
        lastFailureAtRef.current = Date.now();
      } else {
        lastFailureAtRef.current = 0;
      }
    } catch (err) {
      lastFailureAtRef.current = Date.now();
      console.warn("[google-region-check] Scheduled check failed:", err);
    } finally {
      inProgressRef.current = false;
    }
  }, []);

  useEffect(() => {
    const startupTimer = window.setTimeout(() => {
      void runIfDue();
    }, GOOGLE_AUTO_CHECK_STARTUP_DELAY_MS);

    const periodicTimer = window.setInterval(() => {
      void runIfDue();
    }, GOOGLE_AUTO_CHECK_POLL_INTERVAL_MS);

    const onConfigUpdated = () => {
      void runIfDue();
    };
    window.addEventListener(GOOGLE_CHECK_CONFIG_UPDATED_EVENT, onConfigUpdated);

    return () => {
      window.clearTimeout(startupTimer);
      window.clearInterval(periodicTimer);
      window.removeEventListener(
        GOOGLE_CHECK_CONFIG_UPDATED_EVENT,
        onConfigUpdated,
      );
    };
  }, [runIfDue]);

  return null;
};
