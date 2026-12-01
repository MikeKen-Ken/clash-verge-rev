import {
  Box,
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Typography,
} from "@mui/material";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { useVerge } from "@/hooks/use-verge";
import {
  AUTO_CHECK_COOLDOWN_MS,
  AUTO_CHECK_MIGRATED_KEY,
  AUTO_CHECK_PERIODIC_MS,
  AUTO_CHECK_POLL_INTERVAL_MS,
  AUTO_CHECK_STARTUP_DELAY_MS,
  IGNORED_UPDATE_VERSION_KEY,
  isVersionIgnored,
  LAST_CHECK_UPDATE_KEY,
  OPEN_UPDATE_DIALOG_EVENT,
  shouldAutoPromptDesktopUpdate,
  shouldRunDesktopAutoCheck,
} from "@/services/auto-update-policy";
import { checkForkUpdate, type ForkUpdateInfo } from "@/services/fork-update";
import { showNotice } from "@/services/notice-service";
import { useSetUpdateState } from "@/services/states";

function readStoredNumber(key: string): number {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return 0;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  } catch {
    return 0;
  }
}

function readStoredString(key: string): string {
  try {
    return localStorage.getItem(key) ?? "";
  } catch {
    return "";
  }
}

function writeStoredString(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Ignore storage write errors (e.g., restricted webview storage)
  }
}

export const AutoUpdateBridge = () => {
  const { t } = useTranslation();
  const { verge, mutateVerge, patchVerge } = useVerge();
  const setUpdateState = useSetUpdateState();

  const [dialogInfo, setDialogInfo] = useState<ForkUpdateInfo | null>(null);
  const [downloading, setDownloading] = useState(false);

  const inProgressRef = useRef(false);
  const lastFailureAtRef = useRef(0);
  const promptedVersionRef = useRef<string | null>(null);
  const migratedCheckedRef = useRef(false);

  // 允许手动检查通过自定义事件复用同一套确认弹窗
  useEffect(() => {
    const onOpenDialog = (event: Event) => {
      const custom = event as CustomEvent<ForkUpdateInfo>;
      if (!custom.detail?.available) return;
      promptedVersionRef.current = custom.detail.version;
      setDialogInfo(custom.detail);
    };
    window.addEventListener(OPEN_UPDATE_DIALOG_EVENT, onOpenDialog);
    return () => {
      window.removeEventListener(OPEN_UPDATE_DIALOG_EVENT, onOpenDialog);
    };
  }, []);

  // 对历史用户的 auto_check_update: false 做一次性迁移（迁移后尊重用户主动关闭）
  useEffect(() => {
    if (!verge || migratedCheckedRef.current) return;
    migratedCheckedRef.current = true;
    if (readStoredString(AUTO_CHECK_MIGRATED_KEY) === "1") return;
    writeStoredString(AUTO_CHECK_MIGRATED_KEY, "1");
    if (verge.auto_check_update === false) {
      mutateVerge(
        (prev) => (prev ? { ...prev, auto_check_update: true } : prev),
        false,
      );
      void patchVerge({ auto_check_update: true }).catch((err) => {
        console.warn(
          "[auto-updater] Failed to migrate auto_check_update:",
          err,
        );
      });
    }
  }, [verge, mutateVerge, patchVerge]);

  const autoCheckEnabled = verge ? (verge.auto_check_update ?? true) : false;

  const runSilentCheck = useCallback(
    async (cooldownMs: number) => {
      if (inProgressRef.current) return;
      const nowMs = Date.now();
      const lastSuccessAtMs = readStoredNumber(LAST_CHECK_UPDATE_KEY);
      if (
        !shouldRunDesktopAutoCheck({
          enabled: autoCheckEnabled,
          lastSuccessAtMs,
          lastFailureAtMs: lastFailureAtRef.current,
          nowMs,
          cooldownMs,
        })
      ) {
        return;
      }

      inProgressRef.current = true;
      try {
        const info = await checkForkUpdate();
        writeStoredString(LAST_CHECK_UPDATE_KEY, String(Date.now()));
        lastFailureAtRef.current = 0;

        if (!info) {
          setUpdateState(false);
          return;
        }

        const ignoredVersion = readStoredString(IGNORED_UPDATE_VERSION_KEY);
        if (isVersionIgnored(ignoredVersion, info.version)) {
          setUpdateState(false);
          return;
        }

        setUpdateState(true);
        if (
          shouldAutoPromptDesktopUpdate({
            ignoredVersion,
            promptedVersion: promptedVersionRef.current,
            remoteVersion: info.version,
          })
        ) {
          promptedVersionRef.current = info.version;
          setDialogInfo(info);
        }
      } catch (err) {
        lastFailureAtRef.current = Date.now();
        console.warn("[auto-updater] Silent update check failed:", err);
      } finally {
        inProgressRef.current = false;
      }
    },
    [autoCheckEnabled, setUpdateState],
  );

  useEffect(() => {
    if (!verge || !autoCheckEnabled) return;

    const startupTimer = window.setTimeout(() => {
      void runSilentCheck(AUTO_CHECK_COOLDOWN_MS);
    }, AUTO_CHECK_STARTUP_DELAY_MS);

    const periodicTimer = window.setInterval(() => {
      void runSilentCheck(AUTO_CHECK_PERIODIC_MS);
    }, AUTO_CHECK_POLL_INTERVAL_MS);

    return () => {
      window.clearTimeout(startupTimer);
      window.clearInterval(periodicTimer);
    };
  }, [verge, autoCheckEnabled, runSilentCheck]);

  const handleClose = () => {
    if (downloading) return;
    setDialogInfo(null);
  };

  const handleIgnore = () => {
    if (!dialogInfo || downloading) return;
    writeStoredString(IGNORED_UPDATE_VERSION_KEY, dialogInfo.version);
    setUpdateState(false);
    setDialogInfo(null);
  };

  const handleDownload = async () => {
    if (!dialogInfo || downloading) return;
    setDownloading(true);
    try {
      await dialogInfo.downloadAndInstall();
      setDialogInfo(null);
    } catch (err) {
      showNotice.error(err);
    } finally {
      setDownloading(false);
    }
  };

  if (!dialogInfo) return null;

  return (
    <Dialog open onClose={handleClose} maxWidth="xs" fullWidth>
      <DialogTitle>{t("settings.modals.update.dialogTitle")}</DialogTitle>
      <DialogContent>
        <Box sx={{ display: "flex", flexDirection: "column", gap: 1, pt: 0.5 }}>
          <Typography variant="body2" color="text.secondary">
            {t("settings.modals.update.currentVersion")}：v
            {dialogInfo.currentVersion}
          </Typography>
          <Typography variant="body2" fontWeight={600}>
            {t("settings.modals.update.latestVersion")}：v{dialogInfo.version}
          </Typography>
          {dialogInfo.date ? (
            <Typography variant="caption" color="text.secondary">
              {t("shared.labels.updateAt")}：
              {new Date(dialogInfo.date).toLocaleString()}
            </Typography>
          ) : null}
        </Box>
      </DialogContent>
      <DialogActions sx={{ px: 3, pb: 2, gap: 1 }}>
        <Button color="inherit" onClick={handleIgnore} disabled={downloading}>
          {t("settings.modals.update.actions.ignore")}
        </Button>
        <Box sx={{ flex: 1 }} />
        <Button variant="outlined" onClick={handleClose} disabled={downloading}>
          {t("settings.modals.update.actions.later")}
        </Button>
        <Button
          variant="contained"
          onClick={() => void handleDownload()}
          disabled={downloading}
        >
          {t("settings.modals.update.actions.download")}
        </Button>
      </DialogActions>
    </Dialog>
  );
};
