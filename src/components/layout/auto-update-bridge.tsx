import SystemUpdateAltRounded from "@mui/icons-material/SystemUpdateAltRounded";
import {
  Alert,
  Box,
  Button,
  CircularProgress,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  LinearProgress,
  Paper,
  Typography,
} from "@mui/material";
import { listen } from "@tauri-apps/api/event";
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
import {
  type AppUpdateSnapshot,
  type AppUpdateStage,
  cancelAppUpdate,
  getAppUpdateStatus,
  installStagedAppUpdate,
  setIgnoredAppUpdateVersion,
  UPDATE_PROGRESS_EVENT,
} from "@/services/cmds";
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

function isStageActive(stage?: AppUpdateStage): boolean {
  return (
    stage === "connecting" ||
    stage === "downloading" ||
    stage === "verifying" ||
    stage === "installing"
  );
}

function isStageCancellable(stage?: AppUpdateStage): boolean {
  return (
    stage === "connecting" || stage === "downloading" || stage === "verifying"
  );
}

function formatBytes(bytes?: number | null): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) {
    return "0 B";
  }
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let unitIdx = 0;
  while (value >= 1024 && unitIdx < units.length - 1) {
    value /= 1024;
    unitIdx += 1;
  }
  return `${value.toFixed(unitIdx === 0 ? 0 : 1)} ${units[unitIdx]}`;
}

export const AutoUpdateBridge = () => {
  const { t } = useTranslation();
  const { verge, mutateVerge, patchVerge } = useVerge();
  const setUpdateState = useSetUpdateState();

  const [dialogInfo, setDialogInfo] = useState<ForkUpdateInfo | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [progress, setProgress] = useState<AppUpdateSnapshot | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const inProgressRef = useRef(false);
  const lastFailureAtRef = useRef(0);
  const promptedVersionRef = useRef<string | null>(null);
  const migratedCheckedRef = useRef(false);
  const latestTaskIdRef = useRef(0);

  const applySnapshot = useCallback(
    (snap: AppUpdateSnapshot) => {
      if (snap.taskId > 0 && snap.taskId < latestTaskIdRef.current) {
        return;
      }
      if (snap.taskId > latestTaskIdRef.current) {
        latestTaskIdRef.current = snap.taskId;
      }
      setProgress(snap);
      if (snap.stage === "readyToInstall") {
        setUpdateState(true);
      }
      if (snap.stage === "error" && !snap.silent) {
        setDialogOpen(true);
      }
    },
    [setUpdateState],
  );

  // 订阅 Rust 更新下载/校验/安装进度事件，并在挂载时恢复可能的后台任务状态
  useEffect(() => {
    let disposed = false;
    let unlistenFn: (() => void) | null = null;

    void getAppUpdateStatus()
      .then((snap) => {
        if (!disposed && latestTaskIdRef.current === 0 && snap.taskId > 0) {
          applySnapshot(snap);
        }
      })
      .catch(() => {});

    void listen<AppUpdateSnapshot>(UPDATE_PROGRESS_EVENT, (event) => {
      if (!disposed && event.payload) {
        applySnapshot(event.payload);
      }
    }).then((unlisten) => {
      if (disposed) {
        unlisten();
      } else {
        unlistenFn = unlisten;
      }
    });

    return () => {
      disposed = true;
      if (unlistenFn) {
        unlistenFn();
      }
    };
  }, [applySnapshot]);

  // 允许手动检查通过自定义事件复用同一套确认与进度弹窗
  useEffect(() => {
    const onOpenDialog = (event: Event) => {
      const custom = event as CustomEvent<ForkUpdateInfo>;
      if (!custom.detail?.available) return;
      promptedVersionRef.current = custom.detail.version;
      setDialogInfo(custom.detail);
      setDialogOpen(true);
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
  const autoInstallEnabled = verge
    ? (verge.auto_install_update ?? true)
    : false;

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
        setDialogInfo(info);
        if (
          shouldAutoPromptDesktopUpdate({
            ignoredVersion,
            promptedVersion: promptedVersionRef.current,
            remoteVersion: info.version,
            autoInstallEnabled,
          })
        ) {
          promptedVersionRef.current = info.version;
          setDialogOpen(true);
        }
      } catch (err) {
        lastFailureAtRef.current = Date.now();
        console.warn("[auto-updater] Silent update check failed:", err);
      } finally {
        inProgressRef.current = false;
      }
    },
    [autoCheckEnabled, autoInstallEnabled, setUpdateState],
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

  const effectiveProgress =
    progress &&
    (!dialogInfo ||
      !progress.version ||
      progress.version === dialogInfo.version ||
      isStageActive(progress.stage))
      ? progress
      : null;
  const stage = effectiveProgress?.stage;
  const activeUpdating = isStageActive(stage);
  const readyToInstall = stage === "readyToInstall";
  const isSilentActive = activeUpdating && Boolean(effectiveProgress?.silent);
  const cancellable = isStageCancellable(stage);
  const installingLocked = stage === "installing" || stage === "completed";
  const targetVersion = effectiveProgress?.version || dialogInfo?.version || "";
  const canRenderDialog =
    dialogOpen && Boolean(dialogInfo || effectiveProgress);

  // 关闭/收起弹窗：若正在后台下载或已就绪待安装，仅收起弹窗，绝不阻塞主界面
  const handleMinimizeOrClose = () => {
    if (installingLocked) return;
    setDialogOpen(false);
    if (!activeUpdating && !readyToInstall) {
      setProgress((prev) => (prev && !isStageActive(prev.stage) ? null : prev));
    }
  };

  const handleIgnore = () => {
    const versionToIgnore = dialogInfo?.version || effectiveProgress?.version;
    if (!versionToIgnore || activeUpdating || submitting) return;
    writeStoredString(IGNORED_UPDATE_VERSION_KEY, versionToIgnore);
    void setIgnoredAppUpdateVersion(versionToIgnore).catch(() => {});
    setUpdateState(false);
    setProgress((prev) => (prev?.stage === "readyToInstall" ? null : prev));
    setDialogOpen(false);
  };

  const handleOpenBrowserFallback = async () => {
    if (!dialogInfo) return;
    try {
      await dialogInfo.openInBrowser();
    } catch (err) {
      showNotice.error(err);
    }
  };

  const handleStartInAppUpdate = async () => {
    if (activeUpdating || submitting) return;
    if (!readyToInstall && !dialogInfo) return;
    setSubmitting(true);
    try {
      const snap = readyToInstall
        ? await installStagedAppUpdate()
        : await dialogInfo!.downloadAndInstall();
      applySnapshot(snap);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("PORTABLE_UNSUPPORTED")) {
        showNotice.error("settings.modals.update.messages.portableError");
        await handleOpenBrowserFallback();
      } else if (msg.includes("UNSUPPORTED_PLATFORM")) {
        await handleOpenBrowserFallback();
      } else {
        setProgress({
          taskId: latestTaskIdRef.current,
          version: dialogInfo?.version ?? effectiveProgress?.version ?? "",
          stage: "error",
          downloadedBytes: 0,
          totalBytes: dialogInfo?.expectedSize ?? null,
          percent: null,
          error: msg,
        });
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleCancelDownload = async () => {
    if (!cancellable) return;
    try {
      const snap = await cancelAppUpdate();
      applySnapshot(snap);
    } catch (err) {
      showNotice.error(err);
    }
  };

  const renderStageText = (): string => {
    switch (stage) {
      case "connecting":
        return t("settings.modals.update.status.connecting", {
          defaultValue: "正在连接更新源…",
        });
      case "downloading":
        return t("settings.modals.update.status.downloading", {
          defaultValue: "正在下载更新安装包…",
        });
      case "verifying":
        return t("settings.modals.update.status.verifying", {
          defaultValue: "正在校验安装包完整性 (SHA-256)…",
        });
      case "readyToInstall":
        return effectiveProgress?.needsElevation
          ? t("settings.modals.update.status.readyToInstallElevation", {
              defaultValue: "新版本已下载校验完成，点击授权即可完成覆盖安装",
            })
          : t("settings.modals.update.status.readyToInstall", {
              defaultValue: "新版本已下载校验完成，等待安装",
            });
      case "installing":
      case "completed":
        return t("settings.modals.update.status.installing", {
          defaultValue: "正在覆盖安装并准备自动重启…",
        });
      case "cancelled":
        return t("settings.modals.update.status.cancelled", {
          defaultValue: "已取消下载并清理临时文件",
        });
      default:
        return "";
    }
  };

  const percentValue =
    typeof effectiveProgress?.percent === "number" &&
    Number.isFinite(effectiveProgress.percent)
      ? Math.round(effectiveProgress.percent)
      : null;

  return (
    <>
      {!dialogOpen &&
        ((activeUpdating && !isSilentActive) || readyToInstall) && (
          <Paper
            elevation={4}
            onClick={() => setDialogOpen(true)}
            sx={(theme) => ({
              position: "fixed",
              right: 20,
              bottom: 20,
              zIndex: theme.zIndex.modal - 1,
              px: 1.75,
              py: 1,
              borderRadius: "999px",
              display: "flex",
              alignItems: "center",
              gap: 1.25,
              cursor: "pointer",
              border: `1px solid ${theme.palette.primary.main}40`,
              bgcolor: theme.palette.background.paper,
            })}
          >
            {activeUpdating && (
              <CircularProgress
                size={18}
                thickness={5}
                variant={percentValue != null ? "determinate" : "indeterminate"}
                value={percentValue ?? 0}
              />
            )}
            <SystemUpdateAltRounded fontSize="small" color="primary" />
            <Typography variant="caption" fontWeight={600}>
              {readyToInstall
                ? effectiveProgress?.needsElevation
                  ? t("settings.modals.update.status.readyElevationBadge", {
                      defaultValue: "新版本已就绪，点击授权安装",
                    })
                  : t("settings.modals.update.status.readyBadge", {
                      defaultValue: "新版本已就绪，点击更新",
                    })
                : stage === "installing"
                  ? t("settings.modals.update.status.installingShort", {
                      defaultValue: "正在自动安装…",
                    })
                  : `${t("settings.modals.update.status.backgroundBadge", {
                      defaultValue: "正在下载更新",
                    })}${percentValue != null ? ` ${percentValue}%` : ""}`}
            </Typography>
          </Paper>
        )}

      {canRenderDialog && (
        <Dialog open onClose={handleMinimizeOrClose} maxWidth="xs" fullWidth>
          <DialogTitle>{t("settings.modals.update.dialogTitle")}</DialogTitle>
          <DialogContent>
            <Box
              sx={{
                display: "flex",
                flexDirection: "column",
                gap: 1.25,
                pt: 0.5,
              }}
            >
              {dialogInfo?.currentVersion ? (
                <Typography variant="body2" color="text.secondary">
                  {t("settings.modals.update.currentVersion")}：v
                  {dialogInfo.currentVersion}
                </Typography>
              ) : null}
              {targetVersion ? (
                <Typography variant="body2" fontWeight={600}>
                  {t("settings.modals.update.latestVersion")}：v{targetVersion}
                </Typography>
              ) : null}
              {dialogInfo?.date ? (
                <Typography variant="caption" color="text.secondary">
                  {t("shared.labels.updateAt")}：
                  {new Date(dialogInfo.date).toLocaleString()}
                </Typography>
              ) : null}
              {dialogInfo?.expectedSize ? (
                <Typography variant="caption" color="text.secondary">
                  {t("settings.modals.update.packageSize", {
                    defaultValue: "安装包大小",
                  })}
                  ：{formatBytes(dialogInfo.expectedSize)}
                </Typography>
              ) : null}

              {(activeUpdating || stage === "completed") && (
                <Box
                  sx={{
                    mt: 0.75,
                    display: "flex",
                    flexDirection: "column",
                    gap: 0.75,
                  }}
                >
                  <Box
                    sx={{
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                    }}
                  >
                    <Typography
                      variant="caption"
                      color="primary"
                      fontWeight={600}
                    >
                      {renderStageText()}
                    </Typography>
                    {percentValue != null && (
                      <Typography variant="caption" color="text.secondary">
                        {percentValue}%
                      </Typography>
                    )}
                  </Box>
                  <LinearProgress
                    variant={
                      percentValue != null && stage === "downloading"
                        ? "determinate"
                        : "indeterminate"
                    }
                    value={percentValue ?? 0}
                    sx={{ height: 6, borderRadius: 3 }}
                  />
                  {effectiveProgress &&
                    effectiveProgress.downloadedBytes > 0 && (
                      <Typography variant="caption" color="text.secondary">
                        {formatBytes(effectiveProgress.downloadedBytes)}
                        {effectiveProgress.totalBytes
                          ? ` / ${formatBytes(effectiveProgress.totalBytes)}`
                          : ""}
                      </Typography>
                    )}
                </Box>
              )}

              {readyToInstall && (
                <Alert severity="info" sx={{ py: 0.5, mt: 0.5 }}>
                  <Typography variant="caption">{renderStageText()}</Typography>
                </Alert>
              )}

              {stage === "cancelled" && (
                <Typography variant="caption" color="text.secondary">
                  {renderStageText()}
                </Typography>
              )}

              {stage === "error" && effectiveProgress?.error && (
                <Alert severity="error" sx={{ py: 0.5, mt: 0.5 }}>
                  <Typography
                    variant="caption"
                    sx={{ wordBreak: "break-word" }}
                  >
                    {effectiveProgress.error}
                  </Typography>
                </Alert>
              )}
            </Box>
          </DialogContent>

          <DialogActions sx={{ px: 3, pb: 2, gap: 1, flexWrap: "wrap" }}>
            {activeUpdating ? (
              <>
                {cancellable && (
                  <Button
                    color="error"
                    onClick={() => void handleCancelDownload()}
                  >
                    {t("settings.modals.update.actions.cancelDownload", {
                      defaultValue: "取消下载",
                    })}
                  </Button>
                )}
                <Box sx={{ flex: 1 }} />
                <Button
                  variant="outlined"
                  onClick={handleMinimizeOrClose}
                  disabled={installingLocked}
                >
                  {t("settings.modals.update.actions.runInBackground", {
                    defaultValue: "后台下载",
                  })}
                </Button>
              </>
            ) : (
              <>
                {(dialogInfo || readyToInstall) && (
                  <>
                    <Button
                      color="inherit"
                      size="small"
                      onClick={handleIgnore}
                      disabled={submitting}
                    >
                      {t("settings.modals.update.actions.ignore")}
                    </Button>
                    {dialogInfo && (
                      <Button
                        color="inherit"
                        size="small"
                        onClick={() => void handleOpenBrowserFallback()}
                        disabled={submitting}
                      >
                        {t("settings.modals.update.actions.browserDownload", {
                          defaultValue: "浏览器下载",
                        })}
                      </Button>
                    )}
                  </>
                )}
                <Box sx={{ flex: 1 }} />
                <Button
                  variant="outlined"
                  onClick={handleMinimizeOrClose}
                  disabled={submitting}
                >
                  {t("settings.modals.update.actions.later")}
                </Button>
                {(dialogInfo || readyToInstall) && (
                  <Button
                    variant="contained"
                    onClick={() => void handleStartInAppUpdate()}
                    disabled={submitting}
                  >
                    {readyToInstall
                      ? effectiveProgress?.needsElevation
                        ? t("settings.modals.update.actions.authorizeInstall", {
                            defaultValue: "授权并安装",
                          })
                        : t("settings.modals.update.actions.installReadyNow", {
                            defaultValue: "立即重启更新",
                          })
                      : stage === "error"
                        ? t("settings.modals.update.actions.retry", {
                            defaultValue: "重试更新",
                          })
                        : t("settings.modals.update.actions.updateNow", {
                            defaultValue: "立即更新",
                          })}
                  </Button>
                )}
              </>
            )}
          </DialogActions>
        </Dialog>
      )}
    </>
  );
};
