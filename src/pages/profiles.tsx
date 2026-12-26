import {
  closestCenter,
  DndContext,
  DragEndEvent,
  DragOverlay,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import {
  SortableContext,
  sortableKeyboardCoordinates,
} from "@dnd-kit/sortable";
import {
  ClearRounded,
  ContentPasteRounded,
  DataObjectRounded,
  FactCheckRounded,
  FolderOpenRounded,
  RefreshRounded,
  RuleRounded,
  TextSnippetOutlined,
  TravelExploreRounded,
  TuneRounded,
} from "@mui/icons-material";
import { LoadingButton } from "@mui/lab";
import {
  Badge,
  Box,
  Button,
  Checkbox,
  CircularProgress,
  Divider,
  FormControl,
  FormControlLabel,
  Grid,
  IconButton,
  MenuItem,
  Select,
  Stack,
  Tooltip,
} from "@mui/material";
import { listen, TauriEvent } from "@tauri-apps/api/event";
import { readText } from "@tauri-apps/plugin-clipboard-manager";
import { readTextFile } from "@tauri-apps/plugin-fs";
import { useLockFn } from "ahooks";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { useLocation } from "react-router";
import useSWR, { mutate } from "swr";
import { closeAllConnections } from "tauri-plugin-mihomo-api";

import { BasePage, BaseStyledTextField, DialogRef } from "@/components/base";
import { GoogleCheckDialog } from "@/components/profile/google-check-dialog";
import { GroupSubscriptionDialog } from "@/components/profile/group-subscription-dialog";
import { ProfileActivationStatus } from "@/components/profile/profile-activation-status";
import { ProfileItem } from "@/components/profile/profile-item";
import { ProfileMore } from "@/components/profile/profile-more";
import {
  ProfileViewer,
  ProfileViewerRef,
} from "@/components/profile/profile-viewer";
import { RuntimeYamlTransferActions } from "@/components/profile/runtime-yaml-transfer-actions";
import { ConfigViewer } from "@/components/setting/mods/config-viewer";
import { useListen } from "@/hooks/use-listen";
import { useProfiles } from "@/hooks/use-profiles";
import {
  createProfile,
  deleteProfile,
  enhanceProfiles,
  getProfiles,
  //restartCore,
  getRuntimeLogs,
  importProfile,
  openAppDir,
  patchProfile,
  reorderProfile,
} from "@/services/cmds";
import {
  getGoogleCheckReport,
  loadGoogleCheckConfig,
  runGoogleRegionCheck,
} from "@/services/google-region-check";
import { showNotice } from "@/services/notice-service";
import {
  applyProfileGlobalUpdateHours,
  GLOBAL_UPDATE_INTERVAL_OPTIONS,
  readProfileGlobalUpdateHours,
  updateAllRemoteAndMerge,
} from "@/services/profile-global-update";
import {
  filterMergeProfileItems,
  generateMergedProfile,
  getMergeScriptLogs,
  isHiddenCompanionProfile,
  isLocalAllMergeProfile,
  isManagedAllRuntimeSlot,
  isManagedPrimaryRuntimeSlot,
  isMergeSourceCandidate,
  isPrimaryMergeTarget,
  isProfileIncludedInMerge,
  loadMergeInclusionMap,
  loadUdpFilterEnabled,
  MERGE_INCLUSION_STORAGE_KEY,
  resolveActiveProfileVariantUid,
  switchUdpFilterMode,
} from "@/services/profile-merge";
import { useThemeMode } from "@/services/states";
import { closeConnectionsExcludingDirect } from "@/utils/close-connections";
import { debugLog } from "@/utils/debug";

const ConfigToolsDialog = lazy(() =>
  import("@/components/profile/config-tools-dialog").then((m) => ({
    default: m.ConfigToolsDialog,
  })),
);

// 记录profile切换状态
const debugProfileSwitch = (action: string, profile: string, extra?: any) => {
  const timestamp = new Date().toISOString().substring(11, 23);
  debugLog(`[Profile-Debug][${timestamp}] ${action}: ${profile}`, extra || "");
};

// 检查请求是否已过期
const isRequestOutdated = (
  currentSequence: number,
  requestSequenceRef: any,
  profile: string,
) => {
  if (currentSequence !== requestSequenceRef.current) {
    debugProfileSwitch(
      "REQUEST_OUTDATED",
      profile,
      `当前序列号: ${currentSequence}, 最新序列号: ${requestSequenceRef.current}`,
    );
    return true;
  }
  return false;
};

// 检查是否被中断
const isOperationAborted = (
  abortController: AbortController,
  profile: string,
) => {
  if (abortController.signal.aborted) {
    debugProfileSwitch("OPERATION_ABORTED", profile);
    return true;
  }
  return false;
};

const ProfilePage = () => {
  const { t } = useTranslation();
  const location = useLocation();
  const { addListener } = useListen();
  const [url, setUrl] = useState("");
  const [disabled, setDisabled] = useState(false);
  const [activatings, setActivatings] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const [globalUpdateHours, setGlobalUpdateHours] = useState(() =>
    readProfileGlobalUpdateHours(),
  );
  const [mergeInclusion, setMergeInclusion] = useState<Record<string, boolean>>(
    loadMergeInclusionMap,
  );
  const [udpFilterEnabled, setUdpFilterEnabled] =
    useState<boolean>(loadUdpFilterEnabled);

  // 防止重复切换
  const switchingProfileRef = useRef<string | null>(null);

  // 支持中断当前切换操作
  const abortControllerRef = useRef<AbortController | null>(null);

  // 只处理最新的切换请求
  const requestSequenceRef = useRef<number>(0);

  // 待处理请求跟踪，取消排队的请求
  const pendingRequestRef = useRef<Promise<any> | null>(null);

  // 处理profile切换中断
  const handleProfileInterrupt = useCallback(
    (previousSwitching: string, newProfile: string) => {
      debugProfileSwitch(
        "INTERRUPT_PREVIOUS",
        previousSwitching,
        `被 ${newProfile} 中断`,
      );

      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
        debugProfileSwitch("ABORT_CONTROLLER_TRIGGERED", previousSwitching);
      }

      if (pendingRequestRef.current) {
        debugProfileSwitch("CANCEL_PENDING_REQUEST", previousSwitching);
      }

      setActivatings((prev) => prev.filter((id) => id !== previousSwitching));
      showNotice.info(
        "profiles.page.feedback.notifications.switchInterrupted",
        `${previousSwitching} → ${newProfile}`,
        3000,
      );
    },
    [],
  );

  // 清理切换状态
  const cleanupSwitchState = useCallback(
    (profile: string, sequence: number) => {
      setActivatings((prev) => prev.filter((id) => id !== profile));
      switchingProfileRef.current = null;
      abortControllerRef.current = null;
      pendingRequestRef.current = null;
      debugProfileSwitch("SWITCH_END", profile, `Sequence: ${sequence}`);
    },
    [],
  );
  const sensors = useSensors(
    useSensor(PointerSensor),
    useSensor(KeyboardSensor, {
      coordinateGetter: sortableKeyboardCoordinates,
    }),
  );
  const { current } = location.state || {};

  const {
    profiles = {},
    activateSelected,
    patchProfiles,
    mutateProfiles,
    error,
    isStale,
  } = useProfiles();

  useEffect(() => {
    const handleFileDrop = async () => {
      const unlisten = await addListener(
        TauriEvent.DRAG_DROP,
        async (event: any) => {
          const paths = event.payload.paths;

          for (const file of paths) {
            if (!file.endsWith(".yaml") && !file.endsWith(".yml")) {
              showNotice.error("profiles.page.feedback.errors.onlyYaml");
              continue;
            }
            const item = {
              type: "local",
              name: file.split(/\/|\\/).pop() ?? "New Profile",
              desc: "",
              url: "",
              option: {
                with_proxy: false,
                self_proxy: false,
              },
            } as IProfileItem;
            const data = await readTextFile(file);
            await createProfile(item, data);
            await mutateProfiles();
          }
        },
      );

      return unlisten;
    };

    const unsubscribe = handleFileDrop();

    return () => {
      unsubscribe.then((cleanup) => cleanup());
    };
  }, [addListener, mutateProfiles, t]);

  const disablePerProfileAutoUpdate = useLockFn(async () => {
    const remoteItems = (profiles.items || []).filter(
      (item) =>
        item?.type === "remote" &&
        (item.option?.allow_auto_update !== false ||
          (item.option?.update_interval != null &&
            item.option.update_interval !== 0)),
    );
    for (const item of remoteItems) {
      try {
        await patchProfile(item.uid, {
          option: {
            ...(item.option || {}),
            allow_auto_update: false,
            update_interval: 0,
          },
        });
      } catch {
        // ignore individual patch failures
      }
    }
  });

  const onGenerateMergedProfile = useCallback(
    (inclusionOverride?: Record<string, boolean>) =>
      generateMergedProfile(inclusionOverride),
    [],
  );

  // 添加紧急恢复功能
  const onEmergencyRefresh = useLockFn(async () => {
    debugLog("[EmergencyRefresh] Starting forced refresh of all data");

    try {
      // 清除所有SWR缓存
      await mutate(() => true, undefined, { revalidate: false });

      // 强制重新获取配置数据
      await mutateProfiles(undefined, {
        revalidate: true,
        rollbackOnError: false,
      });

      // 等待状态稳定后增强配置
      await new Promise((resolve) => setTimeout(resolve, 500));
      await onEnhance(false);
      await onGenerateMergedProfile();

      showNotice.success(
        "profiles.page.feedback.notices.forceRefreshCompleted",
        2000,
      );
    } catch (error) {
      console.error("[EmergencyRefresh] Failed:", error);
      showNotice.error(
        "profiles.page.feedback.notices.emergencyRefreshFailed",
        { message: String(error) },
        4000,
      );
    }
  });

  const { data: chainLogs = {}, mutate: mutateLogs } = useSWR(
    "getRuntimeLogs",
    getRuntimeLogs,
  );
  const { data: mergeScriptLogs = [] } = useSWR(
    "mergeScriptLogs",
    getMergeScriptLogs,
  );
  const { data: googleCheckReport = null } = useSWR(
    "googleCheckReport",
    getGoogleCheckReport,
  );

  const viewerRef = useRef<ProfileViewerRef>(null);
  const configRef = useRef<DialogRef>(null);
  const [groupSubDialogOpen, setGroupSubDialogOpen] = useState(false);
  const [googleCheckDialogOpen, setGoogleCheckDialogOpen] = useState(false);
  const [configToolsDialogOpen, setConfigToolsDialogOpen] = useState(false);

  const googleCheckRunning = Boolean(googleCheckReport?.running);
  const googleBlockedCount =
    googleCheckReport?.nodes.filter(
      (node) => node.status === "cn_blocked" || node.status === "geo_blocked",
    ).length ?? 0;

  const handleStartGoogleCheck = useCallback(
    (opts?: { onlyRetestFailedOrUntested?: boolean }) => {
      if (googleCheckRunning) {
        setGoogleCheckDialogOpen(true);
        return;
      }
      const config = loadGoogleCheckConfig();
      void runGoogleRegionCheck({
        config,
        triggeredBy: "manual",
        onlyRetestFailedOrUntested: opts?.onlyRetestFailedOrUntested,
        autoApply: config.autoApplyOnSchedule,
      })
        .then((report) => {
          if (!report.aborted && !report.autoApplied) {
            setGoogleCheckDialogOpen(true);
          }
        })
        .catch((err) => {
          showNotice.error(
            `Google 送中检测失败：${String(err?.message || err)}`,
          );
        });
    },
    [googleCheckRunning],
  );

  // distinguish type
  const profileItems = useMemo(
    () => filterMergeProfileItems(profiles.items),
    [profiles],
  );

  const mergeTargetIndex = useMemo(
    () => profileItems.findIndex(isPrimaryMergeTarget),
    [profileItems],
  );

  const firstLocalUid =
    mergeTargetIndex >= 0 ? profileItems[mergeTargetIndex]?.uid : undefined;

  const visibleProfileItems = useMemo(
    () => profileItems.filter((item) => !isHiddenCompanionProfile(item)),
    [profileItems],
  );

  const localAllUid = useMemo(
    () => profileItems.find(isLocalAllMergeProfile)?.uid,
    [profileItems],
  );

  const runtimePrimaryUid = useMemo(
    () => profileItems.find(isManagedPrimaryRuntimeSlot)?.uid,
    [profileItems],
  );

  const runtimeAllUid = useMemo(
    () => profileItems.find(isManagedAllRuntimeSlot)?.uid,
    [profileItems],
  );

  const currentProfileUid = profiles.current;
  const desiredActiveUid = useMemo(() => {
    if (
      runtimePrimaryUid &&
      (currentProfileUid === runtimePrimaryUid ||
        currentProfileUid === runtimeAllUid)
    ) {
      return !udpFilterEnabled && runtimeAllUid
        ? runtimeAllUid
        : runtimePrimaryUid;
    }
    if (!udpFilterEnabled && localAllUid) {
      return localAllUid;
    }
    return firstLocalUid;
  }, [
    currentProfileUid,
    firstLocalUid,
    localAllUid,
    runtimeAllUid,
    runtimePrimaryUid,
    udpFilterEnabled,
  ]);

  const onToggleUdpFilter = useLockFn(async (checked: boolean) => {
    const prevSwitching = switchingProfileRef.current;
    if (!prevSwitching) {
      switchingProfileRef.current = "__udp_filter_toggle__";
    }
    setUdpFilterEnabled(checked);
    try {
      const switched = await switchUdpFilterMode(checked);
      setUdpFilterEnabled(loadUdpFilterEnabled());
      if (switched) {
        await mutateProfiles();
        await mutateLogs();
      }
    } catch (error) {
      setUdpFilterEnabled(loadUdpFilterEnabled());
      showNotice.error(String(error));
    } finally {
      if (switchingProfileRef.current === "__udp_filter_toggle__") {
        switchingProfileRef.current = prevSwitching;
      }
    }
  });

  const effectiveMergeInclusion = useMemo(() => {
    if (mergeTargetIndex < 0) return mergeInclusion;
    let changed = false;
    const next = { ...mergeInclusion };
    profileItems.slice(mergeTargetIndex + 1).forEach((item) => {
      if (!isMergeSourceCandidate(item) || next[item.uid] !== undefined) return;
      next[item.uid] = item.type === "remote";
      changed = true;
    });
    return changed ? next : mergeInclusion;
  }, [mergeInclusion, profileItems, mergeTargetIndex]);

  const onMergeInclusionChange = useLockFn(
    async (uid: string, included: boolean) => {
      const next = { ...effectiveMergeInclusion, [uid]: included };
      setMergeInclusion(next);
      localStorage.setItem(MERGE_INCLUSION_STORAGE_KEY, JSON.stringify(next));
      await onGenerateMergedProfile(next);
    },
  );

  useEffect(() => {
    if (effectiveMergeInclusion === mergeInclusion) return;
    localStorage.setItem(
      MERGE_INCLUSION_STORAGE_KEY,
      JSON.stringify(effectiveMergeInclusion),
    );
  }, [effectiveMergeInclusion, mergeInclusion]);

  const currentActivatings = () => {
    return [...new Set([profiles.current ?? ""])].filter(Boolean);
  };

  const onImport = async () => {
    if (!url) return;
    // 校验url是否为http/https
    if (!/^https?:\/\//i.test(url)) {
      showNotice.error("profiles.page.feedback.errors.invalidUrl");
      return;
    }
    setLoading(true);

    const prevCurrent = profiles.current;

    const handleImportSuccess = async (noticeKey: string) => {
      showNotice.success(noticeKey);
      setUrl("");
      await performRobustRefresh(prevCurrent);
    };

    try {
      // 尝试正常导入
      await importProfile(url);
      await handleImportSuccess("shared.feedback.notifications.importSuccess");
    } catch (initialErr) {
      console.warn("[ProfileImport] Initial import failed:", initialErr);

      showNotice.info("profiles.page.feedback.notifications.importRetry");
      try {
        // 使用自身代理尝试导入
        await importProfile(url, {
          with_proxy: false,
          self_proxy: true,
        });
        await handleImportSuccess(
          "shared.feedback.notifications.importWithClashProxy",
        );
      } catch (retryErr) {
        // 回退导入也失败
        showNotice.error(
          "profiles.page.feedback.notifications.importFail",
          String(retryErr),
        );
      }
    } finally {
      setDisabled(false);
      setLoading(false);
    }
  };

  // 强化的刷新策略
  const performRobustRefresh = async (prevCurrent?: string) => {
    let retryCount = 0;
    const maxRetries = 5;
    const baseDelay = 200;

    while (retryCount < maxRetries) {
      try {
        debugLog(
          `[ImportRefresh] Refreshing profile data, attempt ${retryCount + 1}`,
        );

        // 强制刷新，绕过所有缓存
        const fresh = await mutateProfiles(undefined, {
          revalidate: true,
          rollbackOnError: false,
        });

        // 等待状态稳定
        await new Promise((resolve) =>
          setTimeout(resolve, baseDelay * (retryCount + 1)),
        );

        if (fresh?.current !== prevCurrent) {
          await onEnhance(false);
        }
        return;
      } catch (error) {
        console.error(
          `[ImportRefresh] Refresh attempt ${retryCount + 1} failed:`,
          error,
        );
        retryCount++;
        await new Promise((resolve) =>
          setTimeout(resolve, baseDelay * retryCount),
        );
      }
    }

    // 所有重试失败后的最后尝试
    console.warn(
      `[ImportRefresh] Regular refresh failed; clearing cache and retrying`,
    );
    try {
      // 清除SWR缓存并重新获取
      const fresh = await mutate("getProfiles", getProfiles(), {
        revalidate: true,
      });
      if (fresh?.current !== prevCurrent) {
        await onEnhance(false);
      }
      showNotice.error(
        "profiles.page.feedback.notifications.importNeedsRefresh",
        3000,
      );
    } catch (finalError) {
      console.error(
        `[ImportRefresh] Final refresh attempt failed:`,
        finalError,
      );
      showNotice.error(
        "profiles.page.feedback.notifications.importSuccess",
        5000,
      );
    }
  };

  const onDragEnd = async (event: DragEndEvent) => {
    const { active, over } = event;
    if (over) {
      if (active.id !== over.id) {
        await reorderProfile(active.id.toString(), over.id.toString());
        mutateProfiles();
      }
    }
  };

  const executeBackgroundTasks = useCallback(
    async (
      profile: string,
      sequence: number,
      abortController: AbortController,
    ) => {
      try {
        if (
          sequence === requestSequenceRef.current &&
          !abortController.signal.aborted
        ) {
          await activateSelected();
          debugLog(
            `[Profile] Background processing completed, sequence: ${sequence}`,
          );
        } else {
          debugProfileSwitch(
            "BACKGROUND_TASK_SKIPPED",
            profile,
            `序列号过期或被中断: ${sequence} vs ${requestSequenceRef.current}`,
          );
        }
      } catch (err: any) {
        console.warn("Failed to activate selected proxies:", err);
      }
    },
    [activateSelected],
  );

  const activateProfile = useCallback(
    async (profile: string, notifySuccess: boolean) => {
      if (profiles.current === profile && !notifySuccess) {
        debugLog(
          `[Profile] Target profile ${profile} is already active; skipping switch`,
        );
        return;
      }

      const currentSequence = ++requestSequenceRef.current;
      debugProfileSwitch(
        "NEW_REQUEST",
        profile,
        `Sequence: ${currentSequence}`,
      );

      // 处理中断逻辑
      const previousSwitching = switchingProfileRef.current;
      if (previousSwitching && previousSwitching !== profile) {
        handleProfileInterrupt(previousSwitching, profile);
      }

      // 防止重复切换同一个profile
      if (switchingProfileRef.current === profile) {
        debugProfileSwitch("DUPLICATE_SWITCH_BLOCKED", profile);
        return;
      }

      // 初始化切换状态
      switchingProfileRef.current = profile;
      debugProfileSwitch(
        "SWITCH_START",
        profile,
        `Sequence: ${currentSequence}`,
      );

      const currentAbortController = new AbortController();
      abortControllerRef.current = currentAbortController;

      setActivatings((prev) => {
        if (prev.includes(profile)) return prev;
        return [...prev, profile];
      });

      try {
        debugLog(
          `[Profile] Switching to ${profile}, sequence: ${currentSequence}`,
        );

        // 检查请求有效性
        if (
          isRequestOutdated(currentSequence, requestSequenceRef, profile) ||
          isOperationAborted(currentAbortController, profile)
        ) {
          return;
        }

        // 执行切换请求
        const requestPromise = patchProfiles(
          { current: profile },
          currentAbortController.signal,
        );
        pendingRequestRef.current = requestPromise;

        const success = await requestPromise;

        if (pendingRequestRef.current === requestPromise) {
          pendingRequestRef.current = null;
        }

        // 再次检查有效性
        if (
          isRequestOutdated(currentSequence, requestSequenceRef, profile) ||
          isOperationAborted(currentAbortController, profile)
        ) {
          return;
        }

        // 完成切换
        await mutateLogs();
        void closeConnectionsExcludingDirect().catch(() =>
          closeAllConnections(),
        );

        if (notifySuccess && success) {
          showNotice.success(
            "profiles.page.feedback.notifications.profileSwitched",
            1000,
          );
        }

        debugLog(
          `[Profile] Switched to ${profile}, sequence: ${currentSequence}; starting background processing`,
        );

        // 延迟执行后台任务
        setTimeout(
          () =>
            executeBackgroundTasks(
              profile,
              currentSequence,
              currentAbortController,
            ),
          50,
        );
      } catch (err: any) {
        if (pendingRequestRef.current) {
          pendingRequestRef.current = null;
        }

        // 检查是否因为中断或过期而出错
        if (
          isOperationAborted(currentAbortController, profile) ||
          isRequestOutdated(currentSequence, requestSequenceRef, profile)
        ) {
          return;
        }

        console.error(`[Profile] Switch failed:`, err);
        showNotice.error(err, 4000);
      } finally {
        // 只有当前profile仍然是正在切换的profile且序列号匹配时才清理状态
        if (
          switchingProfileRef.current === profile &&
          currentSequence === requestSequenceRef.current
        ) {
          cleanupSwitchState(profile, currentSequence);
        } else {
          debugProfileSwitch(
            "CLEANUP_SKIPPED",
            profile,
            `序列号不匹配或已被接管: ${currentSequence} vs ${requestSequenceRef.current}`,
          );
        }
      }
    },
    [
      profiles,
      patchProfiles,
      mutateLogs,
      executeBackgroundTasks,
      handleProfileInterrupt,
      cleanupSwitchState,
    ],
  );

  useEffect(() => {
    (async () => {
      if (current) {
        mutateProfiles();
        await activateProfile(current, false);
      }
    })();
  }, [current, activateProfile, mutateProfiles]);

  // 强制使用当前 UDP 过滤开关对应的本地主配置或隐藏全量配置
  useEffect(() => {
    if (!desiredActiveUid) return;
    if (currentProfileUid === desiredActiveUid) return;
    if (switchingProfileRef.current) return;
    void activateProfile(desiredActiveUid, false);
  }, [desiredActiveUid, currentProfileUid, activateProfile]);

  const onEnhance = useLockFn(async (notifySuccess: boolean) => {
    if (switchingProfileRef.current) {
      debugLog(
        `[Profile] Profile switch already in progress (${switchingProfileRef.current}); skipping enhance`,
      );
      return;
    }

    const currentProfiles = currentActivatings();
    setActivatings((prev) => [...new Set([...prev, ...currentProfiles])]);

    try {
      await enhanceProfiles();
      mutateLogs();
      if (notifySuccess) {
        showNotice.success(
          "profiles.page.feedback.notifications.profileReactivated",
          1000,
        );
      }
    } catch (err: any) {
      showNotice.error(err, 3000);
    } finally {
      // 保留正在切换的profile，清除其他状态
      setActivatings((prev) =>
        prev.filter((id) => id === switchingProfileRef.current),
      );
    }
  });

  const onDelete = useLockFn(async (uid: string) => {
    const companionUidToDelete =
      uid === firstLocalUid
        ? localAllUid
        : uid === runtimePrimaryUid
          ? runtimeAllUid
          : undefined;
    const wasCurrent =
      profiles.current === uid ||
      (Boolean(companionUidToDelete) &&
        profiles.current === companionUidToDelete);
    const wasMergeSource =
      mergeTargetIndex >= 0 &&
      profileItems
        .slice(mergeTargetIndex + 1)
        .some(
          (item) =>
            item.uid === uid &&
            isMergeSourceCandidate(item) &&
            isProfileIncludedInMerge(item, effectiveMergeInclusion),
        );
    try {
      setActivatings([
        ...(wasCurrent ? currentActivatings() : []),
        uid,
        ...(companionUidToDelete ? [companionUidToDelete] : []),
      ]);
      if (wasCurrent) {
        const fallbackVisible = visibleProfileItems.find(
          (item) =>
            item.uid !== uid &&
            item.uid !== companionUidToDelete &&
            (item.type === "remote" || item.type === "local"),
        );
        if (fallbackVisible) {
          await activateProfile(fallbackVisible.uid, false);
        }
      }
      // Delete hidden companion BEFORE primary so shared option files and active
      // pointers don't fall back to a hidden backup or dangling chain item.
      if (companionUidToDelete) {
        await deleteProfile(companionUidToDelete).catch(() => {});
      }
      await deleteProfile(uid);
      if (mergeInclusion[uid] !== undefined) {
        setMergeInclusion((prev) => {
          const next = { ...prev };
          delete next[uid];
          localStorage.setItem(
            MERGE_INCLUSION_STORAGE_KEY,
            JSON.stringify(next),
          );
          return next;
        });
      }
      mutateProfiles();
      mutateLogs();
      if (wasCurrent && uid !== firstLocalUid && firstLocalUid) {
        await activateProfile(firstLocalUid, false);
      }
      if (wasMergeSource) {
        await onGenerateMergedProfile();
      } else if (wasCurrent) {
        await onEnhance(false);
      }
    } catch (err: any) {
      showNotice.error(err);
    } finally {
      setActivatings([]);
    }
  });

  const onUpdateAll = useLockFn(async () => {
    await updateAllRemoteAndMerge("手动刷新");
  });

  const onCopyLink = async () => {
    const text = await readText();
    if (text) setUrl(text);
  };

  useEffect(() => {
    disablePerProfileAutoUpdate();
  }, [disablePerProfileAutoUpdate]);

  const mode = useThemeMode();
  const isLight = mode === "light";
  const dividercolor = isLight
    ? "rgba(0, 0, 0, 0.06)"
    : "rgba(255, 255, 255, 0.06)";

  // 监听后端配置变更
  useEffect(() => {
    let unlistenPromise: Promise<() => void> | undefined;
    let lastProfileId: string | null = null;
    let lastUpdateTime = 0;
    const debounceDelay = 200;

    let refreshTimer: number | null = null;

    const setupListener = async () => {
      unlistenPromise = listen<string>("profile-changed", (event) => {
        const newProfileId = event.payload;
        const now = Date.now();

        debugLog(`[Profile] Received profile change event: ${newProfileId}`);

        if (
          lastProfileId === newProfileId &&
          now - lastUpdateTime < debounceDelay
        ) {
          debugLog(`[Profile] Duplicate event suppressed`);
          return;
        }

        lastProfileId = newProfileId;
        lastUpdateTime = now;

        debugLog(`[Profile] Refreshing profile data`);

        if (refreshTimer !== null) {
          window.clearTimeout(refreshTimer);
        }

        // 使用异步调度避免阻塞事件处理
        refreshTimer = window.setTimeout(() => {
          mutateProfiles().catch((error) => {
            console.error("[Profile] Failed to refresh profile data:", error);
          });
          refreshTimer = null;
        }, 0);
      });
    };

    setupListener();

    return () => {
      if (refreshTimer !== null) {
        window.clearTimeout(refreshTimer);
      }
      unlistenPromise?.then((unlisten) => unlisten()).catch(console.error);
    };
  }, [mutateProfiles]);

  // 组件卸载时清理中断控制器
  useEffect(() => {
    return () => {
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
        debugProfileSwitch("COMPONENT_UNMOUNT_CLEANUP", "all");
      }
    };
  }, []);

  return (
    <BasePage
      full
      title={t("profiles.page.title")}
      contentStyle={{ height: "100%" }}
      header={
        <Box
          sx={{
            display: "flex",
            alignItems: "center",
            gap: 0.75,
            flexWrap: "wrap",
          }}
        >
          {/* 订阅更新 */}
          <Tooltip title={t("profiles.page.actions.updateAll")}>
            <IconButton
              size="small"
              color="inherit"
              aria-label={t("profiles.page.actions.updateAll")}
              onClick={onUpdateAll}
            >
              <RefreshRounded />
            </IconButton>
          </Tooltip>

          <Tooltip
            title={`每 ${globalUpdateHours === 168 ? "1 周" : `${globalUpdateHours} 小时`}自动更新远程订阅`}
          >
            <FormControl size="small" sx={{ minWidth: 136 }}>
              <Select
                value={globalUpdateHours}
                inputProps={{
                  "aria-label": "自动更新订阅间隔",
                }}
                renderValue={(hours) =>
                  t("profiles.page.actions.autoUpdateIntervalLabel", {
                    interval: Number(hours) === 168 ? "每周" : `${hours} 小时`,
                  })
                }
                onChange={(event) => {
                  const hours = Number(event.target.value);
                  setGlobalUpdateHours(hours);
                  applyProfileGlobalUpdateHours(hours);
                }}
              >
                {GLOBAL_UPDATE_INTERVAL_OPTIONS.map((hours) => (
                  <MenuItem key={hours} value={hours}>
                    {hours === 168 ? "每周" : `每 ${hours} 小时`}
                  </MenuItem>
                ))}
              </Select>
            </FormControl>
          </Tooltip>

          <Divider orientation="vertical" flexItem sx={{ mx: 0.25, my: 0.5 }} />

          {/* 合并与筛选 */}
          <Tooltip title={t("profiles.page.actions.generateMerged")}>
            <IconButton
              size="small"
              color="inherit"
              aria-label={t("profiles.page.actions.generateMerged")}
              onClick={() => void onGenerateMergedProfile()}
            >
              <DataObjectRounded />
            </IconButton>
          </Tooltip>

          <Tooltip title={t("profiles.page.actions.groupSubscriptions")}>
            <IconButton
              size="small"
              color="inherit"
              aria-label={t("profiles.page.actions.groupSubscriptions")}
              onClick={() => setGroupSubDialogOpen(true)}
            >
              <TuneRounded />
            </IconButton>
          </Tooltip>

          <Tooltip title={t("profiles.page.actions.filterNoUdpTooltip")}>
            <FormControlLabel
              sx={{ ml: 0, mr: 0 }}
              control={
                <Checkbox
                  size="small"
                  checked={udpFilterEnabled}
                  onChange={(_, checked) => void onToggleUdpFilter(checked)}
                />
              }
              label={t("profiles.page.actions.filterNoUdp")}
              slotProps={{
                typography: {
                  variant: "body2",
                  noWrap: true,
                },
              }}
            />
          </Tooltip>

          <Divider orientation="vertical" flexItem sx={{ mx: 0.25, my: 0.5 }} />

          {/* Google 送中检测 */}
          <Tooltip title={t("profiles.page.actions.googleRegionCheck")}>
            <IconButton
              size="small"
              color={googleCheckRunning ? "primary" : "inherit"}
              aria-label={t("profiles.page.actions.googleRegionCheck")}
              onClick={() => handleStartGoogleCheck()}
            >
              {googleCheckRunning ? (
                <CircularProgress size={18} color="inherit" />
              ) : (
                <TravelExploreRounded />
              )}
            </IconButton>
          </Tooltip>

          <Tooltip title={t("profiles.page.actions.googleRegionResult")}>
            <IconButton
              size="small"
              color="inherit"
              aria-label={t("profiles.page.actions.googleRegionResult")}
              onClick={() => setGoogleCheckDialogOpen(true)}
            >
              <Badge
                color="error"
                badgeContent={googleBlockedCount}
                invisible={googleBlockedCount === 0}
              >
                <FactCheckRounded />
              </Badge>
            </IconButton>
          </Tooltip>

          <Divider orientation="vertical" flexItem sx={{ mx: 0.25, my: 0.5 }} />

          {/* 运行配置与同步 */}
          <Tooltip title={t("profiles.page.actions.viewRuntimeConfig")}>
            <IconButton
              size="small"
              color="inherit"
              aria-label={t("profiles.page.actions.viewRuntimeConfig")}
              onClick={() => configRef.current?.open()}
            >
              <TextSnippetOutlined />
            </IconButton>
          </Tooltip>

          <Tooltip title={t("profiles.page.actions.configTools")}>
            <IconButton
              size="small"
              color="inherit"
              aria-label={t("profiles.page.actions.configTools")}
              onClick={() => setConfigToolsDialogOpen(true)}
            >
              <RuleRounded />
            </IconButton>
          </Tooltip>

          <RuntimeYamlTransferActions
            onImported={async () => {
              setUdpFilterEnabled(loadUdpFilterEnabled());
              await mutateProfiles();
              await mutateLogs();
            }}
          />

          <Tooltip title={t("profiles.page.actions.openDataDir")}>
            <IconButton
              size="small"
              color="inherit"
              aria-label={t("profiles.page.actions.openDataDir")}
              onClick={() => void openAppDir()}
            >
              <FolderOpenRounded />
            </IconButton>
          </Tooltip>

          {(error || isStale) && (
            <Tooltip title="数据异常，点击强制刷新">
              <IconButton
                size="small"
                color="warning"
                aria-label="数据异常，点击强制刷新"
                onClick={onEmergencyRefresh}
                sx={{
                  animation: "pulse 2s infinite",
                  "@keyframes pulse": {
                    "0%": { opacity: 1 },
                    "50%": { opacity: 0.5 },
                    "100%": { opacity: 1 },
                  },
                }}
              >
                <ClearRounded />
              </IconButton>
            </Tooltip>
          )}
        </Box>
      }
    >
      <ProfileActivationStatus />
      <Stack
        direction="row"
        spacing={1}
        sx={{
          pt: 1,
          mb: 0.5,
          mx: "10px",
          height: "36px",
          display: "flex",
          alignItems: "center",
        }}
      >
        <BaseStyledTextField
          value={url}
          variant="outlined"
          onChange={(e) => setUrl(e.target.value)}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.nativeEvent.isComposing) {
              return;
            }
            if (!url || disabled || loading) {
              return;
            }
            event.preventDefault();
            void onImport();
          }}
          placeholder={t("profiles.page.importForm.placeholder")}
          slotProps={{
            input: {
              sx: { pr: 1 },
              endAdornment: !url ? (
                <IconButton
                  size="small"
                  sx={{ p: 0.5 }}
                  title={t("profiles.page.importForm.actions.paste")}
                  onClick={onCopyLink}
                >
                  <ContentPasteRounded fontSize="inherit" />
                </IconButton>
              ) : (
                <IconButton
                  size="small"
                  sx={{ p: 0.5 }}
                  title={t("shared.actions.clear")}
                  onClick={() => setUrl("")}
                >
                  <ClearRounded fontSize="inherit" />
                </IconButton>
              ),
            },
          }}
        />
        <LoadingButton
          disabled={!url || disabled}
          loading={loading}
          variant="contained"
          size="small"
          sx={{ borderRadius: "8px" }}
          onClick={onImport}
        >
          {t("profiles.page.actions.import")}
        </LoadingButton>
        <Button
          variant="contained"
          size="small"
          sx={{ borderRadius: "8px" }}
          onClick={() => viewerRef.current?.create()}
        >
          {t("shared.actions.new")}
        </Button>
      </Stack>

      <DndContext
        sensors={sensors}
        collisionDetection={closestCenter}
        onDragEnd={onDragEnd}
      >
        <Box
          sx={{
            pl: "10px",
            pr: "10px",
            height: "calc(100% - 48px)",
            overflowY: "auto",
          }}
        >
          <Box sx={{ mb: 1.5 }}>
            <Grid container spacing={{ xs: 1, lg: 1 }}>
              <SortableContext
                items={visibleProfileItems.map((x) => {
                  return x.uid;
                })}
              >
                {visibleProfileItems.map((item) => {
                  const rawIndex = profileItems.findIndex(
                    (p) => p.uid === item.uid,
                  );
                  const isActivePrimary =
                    item.uid === firstLocalUid
                      ? profiles.current === firstLocalUid ||
                        profiles.current === localAllUid
                      : item.uid === runtimePrimaryUid
                        ? profiles.current === runtimePrimaryUid ||
                          profiles.current === runtimeAllUid
                        : profiles.current === item.uid;
                  const canMergeInclude =
                    mergeTargetIndex >= 0 &&
                    rawIndex > mergeTargetIndex &&
                    isMergeSourceCandidate(item);
                  const mergeIncluded = isProfileIncludedInMerge(
                    item,
                    effectiveMergeInclusion,
                  );
                  const activeFileUid = resolveActiveProfileVariantUid(item, {
                    firstLocalUid,
                    localAllUid,
                    runtimePrimaryUid,
                    runtimeAllUid,
                    udpFilterEnabled,
                    currentUid: profiles.current,
                  });
                  return (
                    <Grid
                      size={{ xs: 12, sm: 6, md: 4, lg: 3 }}
                      key={item.file}
                    >
                      <ProfileItem
                        id={item.uid}
                        selected={isActivePrimary}
                        activating={
                          activatings.includes(item.uid) ||
                          activatings.includes(activeFileUid)
                        }
                        itemData={item}
                        activeFileUid={activeFileUid}
                        allowProfileSelect={false}
                        mergeIncludeEnabled={canMergeInclude}
                        mergeIncluded={mergeIncluded}
                        onMergeIncludedChange={(included) =>
                          onMergeInclusionChange(item.uid, included)
                        }
                        onSelect={() => {}}
                        onEdit={() => viewerRef.current?.edit(item)}
                        onSave={async (prev, curr) => {
                          if (prev !== curr) {
                            if (
                              firstLocalUid === item.uid ||
                              (runtimePrimaryUid === item.uid &&
                                isActivePrimary)
                            ) {
                              await onEnhance(false);
                              //  await restartCore();
                              //   Notice.success(t("settings.feedback.notifications.clash.restartSuccess"), 1000);
                            } else if (canMergeInclude && mergeIncluded) {
                              await onGenerateMergedProfile();
                            }
                          }
                        }}
                        onDelete={() => onDelete(item.uid)}
                        batchMode={false}
                        isSelected={false}
                        onSelectionChange={() => {}}
                      />
                    </Grid>
                  );
                })}
              </SortableContext>
            </Grid>
          </Box>
          <Divider
            variant="middle"
            flexItem
            sx={{ width: `calc(100% - 32px)`, borderColor: dividercolor }}
          ></Divider>
          <Box sx={{ mt: 1.5, mb: "10px" }}>
            <Grid container spacing={{ xs: 1, lg: 1 }}>
              <Grid size={{ xs: 12, sm: 4, md: 4, lg: 4 }}>
                <ProfileMore id="Merge" />
              </Grid>
              <Grid size={{ xs: 12, sm: 4, md: 4, lg: 4 }}>
                <ProfileMore
                  id="Script"
                  logInfo={chainLogs["Script"]}
                  onSave={async () => {
                    await mutateLogs();
                  }}
                />
              </Grid>
              <Grid size={{ xs: 12, sm: 4, md: 4, lg: 4 }}>
                <ProfileMore id="MergeScript" logInfo={mergeScriptLogs} />
              </Grid>
            </Grid>
          </Box>
        </Box>
        <DragOverlay />
      </DndContext>

      <ProfileViewer
        ref={viewerRef}
        onChange={async (isActivating) => {
          mutateProfiles();
          // 只有更改当前激活的配置时才触发全局重新加载
          if (isActivating) {
            await onEnhance(false);
          }
        }}
      />
      <ConfigViewer ref={configRef} />
      <GroupSubscriptionDialog
        open={groupSubDialogOpen}
        onClose={() => setGroupSubDialogOpen(false)}
      />
      <GoogleCheckDialog
        open={googleCheckDialogOpen}
        onClose={() => setGoogleCheckDialogOpen(false)}
        onStartCheck={handleStartGoogleCheck}
      />
      {configToolsDialogOpen && (
        <Suspense fallback={null}>
          <ConfigToolsDialog
            open={configToolsDialogOpen}
            onClose={() => setConfigToolsDialogOpen(false)}
          />
        </Suspense>
      )}
    </BasePage>
  );
};

export default ProfilePage;
