import {
  CheckCircleRounded,
  ChevronRightRounded,
  ErrorRounded,
  ExpandMoreRounded,
  HelpOutlineRounded,
  RemoveCircleOutlineRounded,
  ScheduleRounded,
  SettingsRounded,
  TravelExploreRounded,
  WarningAmberRounded,
} from "@mui/icons-material";
import { LoadingButton } from "@mui/lab";
import {
  Alert,
  Box,
  Button,
  Checkbox,
  Chip,
  Collapse,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Divider,
  FormControlLabel,
  LinearProgress,
  List,
  ListItemButton,
  ListItemIcon,
  ListItemText,
  Stack,
  Switch,
  TextField,
  Typography,
} from "@mui/material";
import { type RefObject, useEffect, useMemo, useRef, useState } from "react";
import useSWR from "swr";

import {
  buildGoogleNodeAllowlistFromNodes,
  loadGoogleNodeAllowlist,
  saveGoogleNodeAllowlist,
} from "@/services/google-node-allowlist";
import {
  ANTI_IP_HOP_GUARD_PROFILE,
  ANTI_IP_HOP_PACING_MS,
  applyAntiIpHopPacing,
  buildNodeKey,
  cancelGoogleRegionCheck,
  clearGoogleNodeQuarantine,
  computeEffectivePacingMs,
  DEFAULT_GOOGLE_CHECK_CONFIG,
  DEFAULT_PACING_MS,
  detectGoogleCheckPresetId,
  getGoogleCheckReport,
  getRecommendedSelectedNodeKeys,
  GOOGLE_CHECK_PRESETS,
  type GoogleCheckConfig,
  type GoogleCheckPreset,
  isAntiIpHopPacingActive,
  loadGoogleCheckConfig,
  loadGoogleCheckLastRunAt,
  MAX_GLOBAL_CONCURRENCY,
  MAX_PER_SUBSCRIPTION_CONCURRENCY,
  MAX_PROBES_PER_NODE,
  MIN_PROBES_PER_NODE,
  type NodeGoogleCheckItem,
  releaseQuarantinedNode,
  resetGoogleCheckConfig,
  saveGoogleCheckConfig,
} from "@/services/google-region-check";
import { showNotice } from "@/services/notice-service";
import { generateMergedProfile } from "@/services/profile-merge";

interface Props {
  open: boolean;
  onClose: () => void;
  onStartCheck: (opts?: { onlyRetestFailedOrUntested?: boolean }) => void;
  onApplied?: () => void;
}

type StatusFilter =
  | "all"
  | "ok"
  | "blocked"
  | "quarantined"
  | "other"
  | "skipped";

interface SubscriptionNodeGroup {
  subscriptionUid: string;
  subscriptionName: string;
  nodes: NodeGoogleCheckItem[];
}

const DAY_MS = 24 * 60 * 60 * 1000;

const formatTimestamp = (ts: number | null) => {
  if (!ts) return "";
  try {
    return new Date(ts).toLocaleString("zh-CN", {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  } catch {
    return "";
  }
};

const isBlockedStatus = (status: NodeGoogleCheckItem["status"]): boolean =>
  status === "cn_blocked" || status === "geo_blocked";

const isOtherStatus = (status: NodeGoogleCheckItem["status"]): boolean =>
  status === "inconclusive" || status === "unreachable";

const nodeSortRank = (status: NodeGoogleCheckItem["status"]): number => {
  switch (status) {
    case "ok":
      return 0;
    case "cn_blocked":
    case "geo_blocked":
      return 1;
    case "running":
    case "pending":
      return 2;
    case "inconclusive":
    case "unreachable":
      return 3;
    case "quarantined":
      return 4;
    default:
      return 5;
  }
};

const matchesFilter = (
  node: NodeGoogleCheckItem,
  filter: StatusFilter,
): boolean => {
  if (filter === "all") return true;
  if (filter === "ok") return node.status === "ok";
  if (filter === "blocked") return isBlockedStatus(node.status);
  if (filter === "quarantined") return node.status === "quarantined";
  if (filter === "skipped") return node.status === "skipped";
  return isOtherStatus(node.status);
};

const renderNodeStatusChip = (node: NodeGoogleCheckItem) => {
  const region = node.result?.region;
  const latency = node.result?.latencyMs;
  switch (node.status) {
    case "ok": {
      const details = [region || "OK", latency ? `${latency}ms` : ""]
        .filter(Boolean)
        .join(", ");
      const roundsSuffix =
        node.roundsRequired && node.roundsRequired > 1
          ? ` · ${node.roundsPassed ?? node.roundsRequired}/${node.roundsRequired}轮`
          : "";
      return (
        <Chip
          size="small"
          color="success"
          variant="outlined"
          icon={<CheckCircleRounded />}
          label={`正常 (${details}${roundsSuffix})`}
        />
      );
    }
    case "cn_blocked":
      return (
        <Chip
          size="small"
          color="error"
          icon={<ErrorRounded />}
          label={`送中 (${region || "CN"})`}
        />
      );
    case "geo_blocked":
      return (
        <Chip
          size="small"
          color="warning"
          icon={<WarningAmberRounded />}
          label={`地区受限 (${region || "受限"})`}
        />
      );
    case "quarantined": {
      const daysLeft = node.quarantineUntil
        ? Math.max(1, Math.ceil((node.quarantineUntil - Date.now()) / DAY_MS))
        : 7;
      const regionTag = region ? ` · ${region}` : "";
      return (
        <Chip
          size="small"
          color="warning"
          variant="outlined"
          icon={<ScheduleRounded />}
          label={`冷却中 · 剩${daysLeft}天${regionTag}`}
        />
      );
    }
    case "inconclusive":
      return (
        <Chip
          size="small"
          color="default"
          variant="outlined"
          icon={<HelpOutlineRounded />}
          label="无法判定"
        />
      );
    case "unreachable":
      return (
        <Chip
          size="small"
          color="default"
          variant="outlined"
          icon={<HelpOutlineRounded />}
          label="超时/不可达"
        />
      );
    case "skipped":
      return (
        <Chip
          size="small"
          variant="outlined"
          icon={<RemoveCircleOutlineRounded />}
          label="未测（已达目标）"
        />
      );
    case "running":
      return <Chip size="small" color="info" label="检测中…" />;
    default: {
      const progressTag =
        node.roundsPassed && node.roundsRequired
          ? ` (${node.roundsPassed}/${node.roundsRequired}轮)`
          : "";
      return (
        <Chip size="small" variant="outlined" label={`等待中${progressTag}`} />
      );
    }
  }
};

const isValidHttpUrl = (value: string): boolean => {
  try {
    const parsed = new URL(value);
    return (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      parsed.host.length > 0
    );
  } catch {
    return false;
  }
};

const validateGoogleCheckConfig = (
  draft: GoogleCheckConfig,
): { ok: true; cleaned: GoogleCheckConfig } | { ok: false; error: string } => {
  const url = draft.url.trim() || DEFAULT_GOOGLE_CHECK_CONFIG.url;
  const fallbackUrl = draft.fallbackUrl.trim();
  const crosscheckUrl = draft.crosscheckUrl.trim();
  const regionRegex = draft.regionRegex.trim();
  const blockKeywords = draft.blockKeywords.trim();
  const intervalHours = Number(draft.autoCheckIntervalHours);
  const probesPerNode = Number(draft.probesPerNode);
  const quarantineDays = Number(draft.quarantineDays);
  const concurrency = Number(draft.concurrency);
  const targetCleanCount = Number(draft.targetCleanCount);
  const minCleanNodes = Number(draft.minCleanNodes);

  if (!isValidHttpUrl(url)) {
    return {
      ok: false,
      error: "主检测网页 URL 必须以 http:// 或 https:// 开头",
    };
  }
  if (fallbackUrl && !isValidHttpUrl(fallbackUrl)) {
    return {
      ok: false,
      error: "回退检测网页 URL 必须以 http:// 或 https:// 开头",
    };
  }
  if (crosscheckUrl && !isValidHttpUrl(crosscheckUrl)) {
    return {
      ok: false,
      error: "交叉校验网页 URL 必须以 http:// 或 https:// 开头",
    };
  }
  if (regionRegex) {
    try {
      new RegExp(regionRegex);
    } catch (err: any) {
      return {
        ok: false,
        error: `自定义地区正则语法无效：${String(err?.message || err)}`,
      };
    }
  }
  if (
    !Number.isFinite(intervalHours) ||
    intervalHours < 1 ||
    intervalHours > 168
  ) {
    return {
      ok: false,
      error: "定时检测间隔须为 1–168 小时之间的整数",
    };
  }
  if (
    !Number.isFinite(probesPerNode) ||
    probesPerNode < MIN_PROBES_PER_NODE ||
    probesPerNode > MAX_PROBES_PER_NODE
  ) {
    return {
      ok: false,
      error: `每节点检测轮数须为 ${MIN_PROBES_PER_NODE}–${MAX_PROBES_PER_NODE} 之间的整数`,
    };
  }
  if (
    !Number.isFinite(quarantineDays) ||
    quarantineDays < 0 ||
    quarantineDays > 30
  ) {
    return {
      ok: false,
      error: "送中冷却天数须为 0–30 之间的整数",
    };
  }
  if (
    !Number.isFinite(concurrency) ||
    concurrency < 1 ||
    concurrency > MAX_GLOBAL_CONCURRENCY
  ) {
    return {
      ok: false,
      error: `全局并发数须为 1–${MAX_GLOBAL_CONCURRENCY} 之间的整数`,
    };
  }
  if (
    !Number.isFinite(targetCleanCount) ||
    targetCleanCount < 0 ||
    targetCleanCount > 100
  ) {
    return {
      ok: false,
      error: "目标干净节点数须为 0–100 之间的整数（0 为全量检测）",
    };
  }
  if (
    !Number.isFinite(minCleanNodes) ||
    minCleanNodes < 1 ||
    minCleanNodes > 50
  ) {
    return {
      ok: false,
      error: "保底最少节点数须为 1–50 之间的整数",
    };
  }

  return {
    ok: true,
    cleaned: {
      url,
      fallbackUrl,
      crosscheckUrl,
      regionRegex,
      blockKeywords,
      autoCheckEnabled: Boolean(draft.autoCheckEnabled),
      autoCheckIntervalHours: Math.round(intervalHours),
      autoApplyOnSchedule: Boolean(draft.autoApplyOnSchedule),
      probesPerNode: Math.round(probesPerNode),
      quarantineDays: Math.round(quarantineDays),
      concurrency: Math.round(concurrency),
      targetCleanCount: Math.round(targetCleanCount),
      minCleanNodes: Math.round(minCleanNodes),
    },
  };
};

const isGoogleCheckConfigEqual = (
  a: GoogleCheckConfig,
  b: GoogleCheckConfig,
): boolean =>
  a.url === b.url &&
  a.fallbackUrl === b.fallbackUrl &&
  a.crosscheckUrl === b.crosscheckUrl &&
  a.regionRegex === b.regionRegex &&
  a.blockKeywords === b.blockKeywords &&
  a.autoCheckEnabled === b.autoCheckEnabled &&
  a.autoCheckIntervalHours === b.autoCheckIntervalHours &&
  a.autoApplyOnSchedule === b.autoApplyOnSchedule &&
  a.probesPerNode === b.probesPerNode &&
  a.quarantineDays === b.quarantineDays &&
  a.concurrency === b.concurrency &&
  a.targetCleanCount === b.targetCleanCount &&
  a.minCleanNodes === b.minCleanNodes;

const GoogleCheckDialogBody = ({
  onClose,
  onStartCheck,
  onApplied,
  beforeCloseRef,
}: Omit<Props, "open"> & {
  beforeCloseRef: RefObject<(() => void) | null>;
}) => {
  const { data: report = null } = useSWR(
    "googleCheckReport",
    getGoogleCheckReport,
  );
  const [userOverrides, setUserOverrides] = useState<Record<string, boolean>>(
    {},
  );
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [collapsedSubs, setCollapsedSubs] = useState<Record<string, boolean>>(
    {},
  );
  const [applying, setApplying] = useState(false);
  const [configOpen, setConfigOpen] = useState(false);
  const [configDraft, setConfigDraft] = useState<GoogleCheckConfig>(() =>
    loadGoogleCheckConfig(),
  );
  const [configError, setConfigError] = useState<string | null>(null);
  const [allowlistActive, setAllowlistActive] = useState(() =>
    Boolean(loadGoogleNodeAllowlist()?.enabled),
  );

  useEffect(() => {
    beforeCloseRef.current = () => {
      const validation = validateGoogleCheckConfig(configDraft);
      if (!validation.ok) return;
      const saved = loadGoogleCheckConfig();
      if (!isGoogleCheckConfigEqual(validation.cleaned, saved)) {
        saveGoogleCheckConfig(validation.cleaned);
        showNotice.info("已自动保存修改的检测配置");
      }
    };
    return () => {
      beforeCloseRef.current = null;
    };
  }, [beforeCloseRef, configDraft]);

  const recommendedKeys = useMemo(() => {
    if (!report) return new Set<string>();
    return getRecommendedSelectedNodeKeys(report);
  }, [report]);

  const isNodeSelected = (node: NodeGoogleCheckItem) => {
    const key = buildNodeKey(node);
    if (userOverrides[key] !== undefined) {
      return userOverrides[key];
    }
    return recommendedKeys.has(key);
  };

  const stats = useMemo(() => {
    const nodes = report?.nodes ?? [];
    const total = nodes.length;
    const completed = nodes.filter(
      (n) => n.status !== "pending" && n.status !== "running",
    ).length;
    const ok = nodes.filter((n) => n.status === "ok").length;
    const blocked = nodes.filter((n) => isBlockedStatus(n.status)).length;
    const quarantined = nodes.filter((n) => n.status === "quarantined").length;
    const other = nodes.filter((n) => isOtherStatus(n.status)).length;
    const skipped = nodes.filter((n) => n.status === "skipped").length;
    return { total, completed, ok, blocked, quarantined, other, skipped };
  }, [report]);

  const groupedSubscriptions = useMemo<SubscriptionNodeGroup[]>(() => {
    const nodes = report?.nodes ?? [];
    const groups: SubscriptionNodeGroup[] = [];
    const byUid = new Map<string, SubscriptionNodeGroup>();
    for (const node of nodes) {
      let group = byUid.get(node.subscriptionUid);
      if (!group) {
        group = {
          subscriptionUid: node.subscriptionUid,
          subscriptionName: node.subscriptionName,
          nodes: [],
        };
        byUid.set(node.subscriptionUid, group);
        groups.push(group);
      }
      group.nodes.push(node);
    }
    for (const group of groups) {
      group.nodes.sort(
        (a, b) => nodeSortRank(a.status) - nodeSortRank(b.status),
      );
    }
    return groups;
  }, [report]);

  const selectedNodes = useMemo(() => {
    const nodes = report?.nodes ?? [];
    return nodes.filter((node) => {
      const key = buildNodeKey(node);
      if (userOverrides[key] !== undefined) {
        return userOverrides[key];
      }
      return recommendedKeys.has(key);
    });
  }, [report, userOverrides, recommendedKeys]);

  const handleToggleNode = (node: NodeGoogleCheckItem) => {
    const key = buildNodeKey(node);
    const current = isNodeSelected(node);
    setUserOverrides((prev) => ({ ...prev, [key]: !current }));
  };

  const handleToggleGroup = (group: SubscriptionNodeGroup) => {
    const allSelected =
      group.nodes.length > 0 &&
      group.nodes.every((node) => isNodeSelected(node));
    const nextValue = !allSelected;
    setUserOverrides((prev) => {
      const next = { ...prev };
      for (const node of group.nodes) {
        next[buildNodeKey(node)] = nextValue;
      }
      return next;
    });
  };

  const handleToggleCollapse = (uid: string) => {
    setCollapsedSubs((prev) => ({ ...prev, [uid]: !prev[uid] }));
  };

  const handleKeepOkOnly = () => {
    setUserOverrides({});
  };

  const commitConfigDraft = (notifySuccess: boolean): boolean => {
    const validation = validateGoogleCheckConfig(configDraft);
    if (!validation.ok) {
      setConfigError(validation.error);
      setConfigOpen(true);
      return false;
    }
    setConfigError(null);
    const saved = saveGoogleCheckConfig(validation.cleaned);
    setConfigDraft(saved);
    if (notifySuccess) {
      showNotice.success("检测、防风控与定时配置已保存");
    }
    return true;
  };

  const activePresetId = useMemo(
    () => detectGoogleCheckPresetId(configDraft),
    [configDraft],
  );
  const activePreset = useMemo(
    () => GOOGLE_CHECK_PRESETS.find((p) => p.id === activePresetId) ?? null,
    [activePresetId],
  );
  const antiIpHopActive = useMemo(
    () => isAntiIpHopPacingActive(configDraft),
    [configDraft],
  );
  const effectivePacingMs = useMemo(
    () => computeEffectivePacingMs(configDraft),
    [configDraft],
  );

  const handleApplyPreset = (preset: GoogleCheckPreset) => {
    setConfigDraft((prev) => ({
      ...prev,
      ...preset.patch,
    }));
    setConfigError(null);
  };

  const handleToggleAntiIpHopPacing = () => {
    setConfigDraft((prev) =>
      antiIpHopActive
        ? {
            ...prev,
            concurrency: DEFAULT_GOOGLE_CHECK_CONFIG.concurrency,
            probesPerNode: DEFAULT_GOOGLE_CHECK_CONFIG.probesPerNode,
            autoCheckIntervalHours:
              DEFAULT_GOOGLE_CHECK_CONFIG.autoCheckIntervalHours,
          }
        : applyAntiIpHopPacing(prev),
    );
    setConfigError(null);
  };

  const handleResetConfig = () => {
    const defaults = resetGoogleCheckConfig();
    setConfigDraft(defaults);
    setConfigError(null);
    showNotice.info("已恢复默认检测配置");
  };

  const handleTriggerCheck = (onlyRetestFailedOrUntested: boolean) => {
    if (!commitConfigDraft(false)) {
      return;
    }
    if (!onlyRetestFailedOrUntested) {
      setUserOverrides({});
    }
    onStartCheck(
      onlyRetestFailedOrUntested
        ? { onlyRetestFailedOrUntested: true }
        : undefined,
    );
  };

  const handleClearQuarantine = () => {
    clearGoogleNodeQuarantine();
    showNotice.info("已清空所有节点的 7 天冷却记录");
  };

  const handleApplyAndMerge = async () => {
    if (!report) return;
    if (selectedNodes.length === 0) {
      showNotice.error("Google 组至少需要保留 1 个通过检测的节点");
      return;
    }

    setApplying(true);
    try {
      saveGoogleNodeAllowlist(buildGoogleNodeAllowlistFromNodes(selectedNodes));
      setAllowlistActive(true);
      await generateMergedProfile();
      onApplied?.();
      onClose();
    } catch (err: any) {
      showNotice.error(
        `应用节点白名单到 Google 组失败：${String(err?.message || err)}`,
      );
    } finally {
      setApplying(false);
    }
  };

  const handleClearAllowlist = async () => {
    setApplying(true);
    try {
      saveGoogleNodeAllowlist(null);
      setAllowlistActive(false);
      await generateMergedProfile();
      showNotice.success("已清除节点白名单，Google 组恢复按订阅全量收录");
      onApplied?.();
    } catch (err: any) {
      showNotice.error(`清除节点白名单失败：${String(err?.message || err)}`);
    } finally {
      setApplying(false);
    }
  };

  const progress =
    report?.targetCleanCount && report.targetCleanCount > 0
      ? Math.min(100, Math.round((stats.ok / report.targetCleanCount) * 100))
      : stats.total > 0
        ? Math.round((stats.completed / stats.total) * 100)
        : 0;
  const lastAutoRunAt = loadGoogleCheckLastRunAt();
  const nextAutoRunAt =
    configDraft.autoCheckEnabled && lastAutoRunAt > 0
      ? lastAutoRunAt +
        Math.max(1, Math.round(configDraft.autoCheckIntervalHours || 6)) *
          60 *
          60 *
          1000
      : 0;

  return (
    <>
      <DialogTitle
        sx={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 1,
        }}
      >
        <Box sx={{ display: "flex", alignItems: "center", gap: 1 }}>
          <TravelExploreRounded color="primary" fontSize="small" />
          <span>Google 节点级送中检测</span>
        </Box>
        <Box sx={{ display: "flex", alignItems: "center", gap: 1 }}>
          {report?.finishedAt && !report.running && (
            <Typography variant="caption" color="text.secondary">
              {report.triggeredBy === "scheduled" ? "定时检测 · " : ""}
              {report.autoApplied ? "已自动应用 · " : ""}
              {formatTimestamp(report.finishedAt)}
            </Typography>
          )}
          <Button
            size="small"
            variant={configOpen ? "contained" : "outlined"}
            startIcon={<SettingsRounded fontSize="small" />}
            onClick={() => setConfigOpen((prev) => !prev)}
            disabled={Boolean(report?.running)}
          >
            检测与定时配置
          </Button>
        </Box>
      </DialogTitle>

      <DialogContent dividers>
        <Collapse in={configOpen}>
          <Box
            sx={{
              mb: 2,
              p: 1.5,
              border: 1,
              borderColor: "divider",
              borderRadius: 1,
              bgcolor: "action.hover",
            }}
          >
            <Typography variant="subtitle2" sx={{ mb: 0.5 }}>
              多轮防概率送中、7 天冷却与定时配置（保存即生效，无需重新打包）
            </Typography>
            <Typography
              variant="caption"
              color="text.secondary"
              display="block"
              sx={{ mb: 1.5 }}
            >
              全流程纯匿名无痕请求（不带个人账号 Cookie/Token）；单订阅内最多{" "}
              {MAX_PER_SUBSCRIPTION_CONCURRENCY} 并发并自动退避
              429；目标数为 0 时全量检测，大于 0 时凑够即停。
            </Typography>

            {configError && (
              <Alert severity="error" sx={{ mb: 1.5 }}>
                {configError}
              </Alert>
            )}

            <Stack spacing={1.25}>
              <Box>
                <Stack
                  direction="row"
                  spacing={0.75}
                  alignItems="center"
                  flexWrap="wrap"
                  useFlexGap
                  sx={{ mb: 0.5 }}
                >
                  <Typography variant="caption" color="text.secondary">
                    探测预设：
                  </Typography>
                  {GOOGLE_CHECK_PRESETS.map((preset) => {
                    const selected = activePresetId === preset.id;
                    return (
                      <Chip
                        key={preset.id}
                        size="small"
                        clickable
                        label={preset.label}
                        color={selected ? "primary" : "default"}
                        variant={selected ? "filled" : "outlined"}
                        onClick={() => handleApplyPreset(preset)}
                      />
                    );
                  })}
                  {activePresetId === null && (
                    <Chip
                      size="small"
                      label="自定义"
                      color="default"
                      variant="outlined"
                    />
                  )}
                </Stack>
                <Typography
                  variant="caption"
                  color="text.secondary"
                  display="block"
                >
                  {activePreset
                    ? activePreset.description
                    : "当前为自定义探测 URL 或匹配规则"}
                </Typography>
              </Box>

              <Stack
                direction={{ xs: "column", sm: "row" }}
                spacing={1}
                alignItems={{ xs: "flex-start", sm: "center" }}
                justifyContent="space-between"
                sx={{
                  px: 1.25,
                  py: 0.75,
                  border: 1,
                  borderColor: antiIpHopActive ? "success.main" : "divider",
                  borderRadius: 1,
                  bgcolor: "background.paper",
                }}
              >
                <Box>
                  <Stack
                    direction="row"
                    spacing={0.75}
                    alignItems="center"
                    flexWrap="wrap"
                    useFlexGap
                  >
                    <Typography variant="body2" fontWeight={500}>
                      防跳 IP 降频保护
                    </Typography>
                    <Chip
                      size="small"
                      color={antiIpHopActive ? "success" : "default"}
                      variant={antiIpHopActive ? "filled" : "outlined"}
                      label={antiIpHopActive ? "已启用" : "未启用"}
                    />
                  </Stack>
                  <Typography
                    variant="caption"
                    color="text.secondary"
                    display="block"
                  >
                    {antiIpHopActive
                      ? `低频保守模式：并发 ≤${ANTI_IP_HOP_GUARD_PROFILE.concurrency}、每节点 ≤${ANTI_IP_HOP_GUARD_PROFILE.probesPerNode} 轮、间隔 ≥${ANTI_IP_HOP_GUARD_PROFILE.autoCheckIntervalHours}h、探测间距 ${effectivePacingMs}ms（适合合租 / 随身 Wi-Fi / 高风控 IP）`
                      : `标准节奏（探测间距 ${DEFAULT_PACING_MS}ms）；启用后切换为并发 ${ANTI_IP_HOP_GUARD_PROFILE.concurrency}、${ANTI_IP_HOP_GUARD_PROFILE.probesPerNode} 轮、${ANTI_IP_HOP_GUARD_PROFILE.autoCheckIntervalHours}h 间隔、${ANTI_IP_HOP_PACING_MS}ms 间距`}
                  </Typography>
                </Box>
                <Button
                  size="small"
                  variant={antiIpHopActive ? "outlined" : "contained"}
                  color={antiIpHopActive ? "inherit" : "success"}
                  onClick={handleToggleAntiIpHopPacing}
                  sx={{ flexShrink: 0 }}
                >
                  {antiIpHopActive ? "恢复标准节奏" : "一键降频保护"}
                </Button>
              </Stack>

              <Divider />

              <Stack
                direction={{ xs: "column", sm: "row" }}
                spacing={1.25}
                flexWrap="wrap"
                useFlexGap
              >
                <TextField
                  size="small"
                  type="number"
                  label="目标干净节点数"
                  value={configDraft.targetCleanCount}
                  onChange={(e) =>
                    setConfigDraft((prev) => ({
                      ...prev,
                      targetCleanCount: Number(e.target.value),
                    }))
                  }
                  helperText="0 为全量检测（默认），大于 0 时凑够即停"
                  slotProps={{ htmlInput: { min: 0, max: 100 } }}
                  sx={{ width: 170 }}
                />
                <TextField
                  size="small"
                  type="number"
                  label="保底最少节点数"
                  value={configDraft.minCleanNodes}
                  onChange={(e) =>
                    setConfigDraft((prev) => ({
                      ...prev,
                      minCleanNodes: Number(e.target.value),
                    }))
                  }
                  helperText="不足时自动复查冷却节点"
                  slotProps={{ htmlInput: { min: 1, max: 50 } }}
                  sx={{ width: 170 }}
                />
                <TextField
                  size="small"
                  type="number"
                  label="每节点检测轮数"
                  value={configDraft.probesPerNode}
                  onChange={(e) =>
                    setConfigDraft((prev) => ({
                      ...prev,
                      probesPerNode: Number(e.target.value),
                    }))
                  }
                  helperText={`须全部轮次通过 (${MIN_PROBES_PER_NODE}–${MAX_PROBES_PER_NODE})`}
                  slotProps={{
                    htmlInput: {
                      min: MIN_PROBES_PER_NODE,
                      max: MAX_PROBES_PER_NODE,
                    },
                  }}
                  sx={{ width: 160 }}
                />
                <TextField
                  size="small"
                  type="number"
                  label="送中冷却天数"
                  value={configDraft.quarantineDays}
                  onChange={(e) =>
                    setConfigDraft((prev) => ({
                      ...prev,
                      quarantineDays: Number(e.target.value),
                    }))
                  }
                  helperText="0 为关闭冷却 (0–30)"
                  slotProps={{ htmlInput: { min: 0, max: 30 } }}
                  sx={{ width: 155 }}
                />
                <TextField
                  size="small"
                  type="number"
                  label="全局并发数"
                  value={configDraft.concurrency}
                  onChange={(e) =>
                    setConfigDraft((prev) => ({
                      ...prev,
                      concurrency: Number(e.target.value),
                    }))
                  }
                  helperText={`单订阅最多 ${MAX_PER_SUBSCRIPTION_CONCURRENCY} 并发 (1–${MAX_GLOBAL_CONCURRENCY})`}
                  slotProps={{
                    htmlInput: { min: 1, max: MAX_GLOBAL_CONCURRENCY },
                  }}
                  sx={{ width: 155 }}
                />
              </Stack>

              <Divider />

              <Stack
                direction={{ xs: "column", sm: "row" }}
                spacing={1.5}
                alignItems={{ xs: "flex-start", sm: "center" }}
              >
                <FormControlLabel
                  control={
                    <Switch
                      size="small"
                      checked={configDraft.autoCheckEnabled}
                      onChange={(_, checked) =>
                        setConfigDraft((prev) => ({
                          ...prev,
                          autoCheckEnabled: checked,
                        }))
                      }
                    />
                  }
                  label="开启后台定时匿名检测"
                />
                <TextField
                  size="small"
                  type="number"
                  label="检测间隔（小时）"
                  value={configDraft.autoCheckIntervalHours}
                  onChange={(e) =>
                    setConfigDraft((prev) => ({
                      ...prev,
                      autoCheckIntervalHours: Number(e.target.value),
                    }))
                  }
                  disabled={!configDraft.autoCheckEnabled}
                  slotProps={{ htmlInput: { min: 1, max: 168 } }}
                  sx={{ width: 160 }}
                />
                <FormControlLabel
                  control={
                    <Switch
                      size="small"
                      checked={configDraft.autoApplyOnSchedule}
                      onChange={(_, checked) =>
                        setConfigDraft((prev) => ({
                          ...prev,
                          autoApplyOnSchedule: checked,
                        }))
                      }
                    />
                  }
                  label="完成后自动更新 Google 组"
                />
              </Stack>

              <Typography variant="caption" color="text.secondary">
                {lastAutoRunAt > 0
                  ? `上次完成：${formatTimestamp(lastAutoRunAt)}${
                      nextAutoRunAt > 0
                        ? ` · 下次预计：${formatTimestamp(nextAutoRunAt)}`
                        : ""
                    }`
                  : configDraft.autoCheckEnabled
                    ? "尚未执行过定时检测，将在应用运行期间按间隔自动触发"
                    : "后台定时检测已关闭"}
              </Typography>

              <Divider />

              <TextField
                size="small"
                fullWidth
                label="主检测网页 URL"
                value={configDraft.url}
                onChange={(e) =>
                  setConfigDraft((prev) => ({ ...prev, url: e.target.value }))
                }
                placeholder={DEFAULT_GOOGLE_CHECK_CONFIG.url}
              />
              <TextField
                size="small"
                fullWidth
                label="回退检测网页 URL"
                value={configDraft.fallbackUrl}
                onChange={(e) =>
                  setConfigDraft((prev) => ({
                    ...prev,
                    fallbackUrl: e.target.value,
                  }))
                }
                helperText="主检测无法判定时自动回退到此网页；留空则关闭回退"
                placeholder={DEFAULT_GOOGLE_CHECK_CONFIG.fallbackUrl}
              />
              <TextField
                size="small"
                fullWidth
                label="半送中交叉校验 URL"
                value={configDraft.crosscheckUrl}
                onChange={(e) =>
                  setConfigDraft((prev) => ({
                    ...prev,
                    crosscheckUrl: e.target.value,
                  }))
                }
                helperText="主检测通过后二次排查 www.google.cn / CN 等硬性送中信号；留空则关闭交叉校验"
                placeholder={DEFAULT_GOOGLE_CHECK_CONFIG.crosscheckUrl}
              />
              <Stack direction={{ xs: "column", sm: "row" }} spacing={1.25}>
                <TextField
                  size="small"
                  fullWidth
                  label="自定义地区正则（可选）"
                  value={configDraft.regionRegex}
                  onChange={(e) =>
                    setConfigDraft((prev) => ({
                      ...prev,
                      regionRegex: e.target.value,
                    }))
                  }
                  helperText='含 1 个国家码捕获组（如 "country":"([A-Z]{2,3})"）；留空用内置解析'
                />
                <TextField
                  size="small"
                  fullWidth
                  label="自定义不可用关键词（可选）"
                  value={configDraft.blockKeywords}
                  onChange={(e) =>
                    setConfigDraft((prev) => ({
                      ...prev,
                      blockKeywords: e.target.value,
                    }))
                  }
                  helperText="多个用英文逗号分隔；命中即判定该节点不可用"
                />
              </Stack>
              <Stack direction="row" spacing={1} justifyContent="flex-end">
                <Button size="small" onClick={handleResetConfig}>
                  恢复默认
                </Button>
                <Button
                  size="small"
                  variant="contained"
                  onClick={() => commitConfigDraft(true)}
                >
                  保存配置
                </Button>
              </Stack>
            </Stack>
          </Box>
        </Collapse>

        {!report ? (
          <Box sx={{ py: 4, textAlign: "center" }}>
            <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
              将按各订阅轮转分波、每节点多轮纯匿名探测，
              {configDraft.targetCleanCount > 0
                ? "凑够目标干净节点即停"
                : "全量检测所有合规候选节点"}
              ；明确送中节点按指纹冷却{" "}
              {configDraft.quarantineDays}{" "}
              天，不满足保底时自动复查早期冷却节点。
            </Typography>
            <Button
              variant="contained"
              startIcon={<TravelExploreRounded />}
              onClick={() => handleTriggerCheck(false)}
            >
              立即检测节点
            </Button>
          </Box>
        ) : (
          <>
            {report.error && (
              <Alert severity="error" sx={{ mb: 1.5 }}>
                {report.error}
              </Alert>
            )}

            {report.running ? (
              <Box sx={{ mb: 1.5 }}>
                <Box
                  sx={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    mb: 0.75,
                    gap: 1,
                  }}
                >
                  <Typography variant="body2" color="text.secondary">
                    第 {report.currentRound || 1}/
                    {report.totalRounds || configDraft.probesPerNode}{" "}
                    轮纯匿名检测（{stats.completed}/{stats.total} · 正常{" "}
                    {stats.ok}
                    {report.targetCleanCount
                      ? `/${report.targetCleanCount}`
                      : ""}{" "}
                    · 送中 {stats.blocked} · 冷却 {stats.quarantined}）…
                  </Typography>
                  <Button
                    size="small"
                    color="error"
                    onClick={cancelGoogleRegionCheck}
                  >
                    停止检测
                  </Button>
                </Box>
                <LinearProgress variant="determinate" value={progress} />
              </Box>
            ) : (
              <Box
                sx={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  flexWrap: "wrap",
                  gap: 1,
                  mb: 1.5,
                }}
              >
                <Stack
                  direction="row"
                  spacing={0.75}
                  flexWrap="wrap"
                  useFlexGap
                >
                  <Chip
                    size="small"
                    clickable
                    label={`全部 ${stats.total}`}
                    color={statusFilter === "all" ? "primary" : "default"}
                    variant={statusFilter === "all" ? "filled" : "outlined"}
                    onClick={() => setStatusFilter("all")}
                  />
                  <Chip
                    size="small"
                    clickable
                    label={`正常 ${stats.ok}`}
                    color="success"
                    variant={statusFilter === "ok" ? "filled" : "outlined"}
                    onClick={() => setStatusFilter("ok")}
                  />
                  <Chip
                    size="small"
                    clickable
                    label={`送中/受限 ${stats.blocked}`}
                    color="error"
                    variant={statusFilter === "blocked" ? "filled" : "outlined"}
                    onClick={() => setStatusFilter("blocked")}
                  />
                  {stats.quarantined > 0 && (
                    <Chip
                      size="small"
                      clickable
                      label={`冷却中 ${stats.quarantined}`}
                      color="warning"
                      variant={
                        statusFilter === "quarantined" ? "filled" : "outlined"
                      }
                      onClick={() => setStatusFilter("quarantined")}
                    />
                  )}
                  {stats.other > 0 && (
                    <Chip
                      size="small"
                      clickable
                      label={`不可达/未定 ${stats.other}`}
                      color={statusFilter === "other" ? "primary" : "default"}
                      variant={statusFilter === "other" ? "filled" : "outlined"}
                      onClick={() => setStatusFilter("other")}
                    />
                  )}
                  {stats.skipped > 0 && (
                    <Chip
                      size="small"
                      clickable
                      label={`未测 ${stats.skipped}`}
                      color={statusFilter === "skipped" ? "primary" : "default"}
                      variant={
                        statusFilter === "skipped" ? "filled" : "outlined"
                      }
                      onClick={() => setStatusFilter("skipped")}
                    />
                  )}
                </Stack>

                <Stack direction="row" spacing={0.5} flexWrap="wrap" useFlexGap>
                  <Button size="small" onClick={handleKeepOkOnly}>
                    仅保留通过节点
                  </Button>
                  {stats.quarantined > 0 && (
                    <Button
                      size="small"
                      color="warning"
                      onClick={handleClearQuarantine}
                    >
                      清空冷却
                    </Button>
                  )}
                  <Button size="small" onClick={() => handleTriggerCheck(true)}>
                    仅重测异常/未测
                  </Button>
                  <Button
                    size="small"
                    variant="outlined"
                    onClick={() => handleTriggerCheck(false)}
                  >
                    重新检测
                  </Button>
                </Stack>
              </Box>
            )}

            <Typography
              variant="caption"
              color="text.secondary"
              display="block"
              sx={{ mb: 1 }}
            >
              严格白名单：仅全轮次通过的节点会被勾选进「Google」组；送中节点在冷却期内自动跳过。
              {report.rescueAttempted
                ? "本次因未冷却节点不足保底数，已自动复查部分冷却节点。"
                : ""}
            </Typography>

            {groupedSubscriptions.length === 0 ? (
              <Typography
                variant="body2"
                color="text.secondary"
                sx={{ py: 3, textAlign: "center" }}
              >
                当前没有符合 Google 地区的候选节点。
              </Typography>
            ) : (
              <Box
                sx={{
                  maxHeight: 380,
                  overflowY: "auto",
                  border: 1,
                  borderColor: "divider",
                  borderRadius: 1,
                }}
              >
                {groupedSubscriptions.map((group, groupIndex) => {
                  const groupSelectedCount = group.nodes.filter((n) =>
                    isNodeSelected(n),
                  ).length;
                  const groupOkCount = group.nodes.filter(
                    (n) => n.status === "ok",
                  ).length;
                  const groupBlockedCount = group.nodes.filter(
                    (n) =>
                      isBlockedStatus(n.status) || n.status === "quarantined",
                  ).length;
                  const visibleNodes = group.nodes.filter((n) =>
                    matchesFilter(n, statusFilter),
                  );
                  if (statusFilter !== "all" && visibleNodes.length === 0) {
                    return null;
                  }
                  const collapsed = Boolean(
                    collapsedSubs[group.subscriptionUid],
                  );
                  const allGroupSelected =
                    group.nodes.length > 0 &&
                    groupSelectedCount === group.nodes.length;
                  const someGroupSelected =
                    groupSelectedCount > 0 &&
                    groupSelectedCount < group.nodes.length;

                  return (
                    <Box key={group.subscriptionUid}>
                      {groupIndex > 0 && <Divider />}
                      <Box
                        sx={{
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          px: 1,
                          py: 0.5,
                          bgcolor: "action.hover",
                        }}
                      >
                        <Box
                          sx={{
                            display: "flex",
                            alignItems: "center",
                            minWidth: 0,
                          }}
                        >
                          <Button
                            size="small"
                            sx={{ minWidth: 28, p: 0.25 }}
                            onClick={() =>
                              handleToggleCollapse(group.subscriptionUid)
                            }
                          >
                            {collapsed ? (
                              <ChevronRightRounded fontSize="small" />
                            ) : (
                              <ExpandMoreRounded fontSize="small" />
                            )}
                          </Button>
                          <Checkbox
                            size="small"
                            checked={allGroupSelected}
                            indeterminate={someGroupSelected}
                            disabled={report.running}
                            onChange={() => handleToggleGroup(group)}
                          />
                          <Typography
                            variant="body2"
                            fontWeight={600}
                            noWrap
                            sx={{ cursor: "pointer" }}
                            onClick={() =>
                              handleToggleCollapse(group.subscriptionUid)
                            }
                          >
                            {group.subscriptionName}
                          </Typography>
                        </Box>
                        <Typography
                          variant="caption"
                          color="text.secondary"
                          sx={{ flexShrink: 0, ml: 1 }}
                        >
                          已选 {groupSelectedCount} / 正常 {groupOkCount} / 异常{" "}
                          {groupBlockedCount} / 总 {group.nodes.length}
                        </Typography>
                      </Box>

                      <Collapse in={!collapsed}>
                        <List dense disablePadding>
                          {visibleNodes.map((node) => {
                            const checked = isNodeSelected(node);
                            const reasonText =
                              node.status !== "ok" &&
                              node.status !== "pending" &&
                              node.status !== "running" &&
                              node.status !== "skipped"
                                ? node.result?.reason || node.result?.error
                                : undefined;

                            return (
                              <ListItemButton
                                key={buildNodeKey(node)}
                                dense
                                disabled={report.running}
                                onClick={() => handleToggleNode(node)}
                                sx={{ pl: 4, py: 0.5 }}
                              >
                                <ListItemIcon sx={{ minWidth: 32 }}>
                                  <Checkbox
                                    edge="start"
                                    size="small"
                                    checked={checked}
                                    disabled={report.running}
                                    tabIndex={-1}
                                    disableRipple
                                  />
                                </ListItemIcon>
                                <ListItemText
                                  primary={
                                    <Box
                                      sx={{
                                        display: "flex",
                                        alignItems: "center",
                                        justifyContent: "space-between",
                                        gap: 1,
                                      }}
                                    >
                                      <Typography
                                        variant="body2"
                                        noWrap
                                        sx={{ minWidth: 0 }}
                                      >
                                        {node.proxyName}
                                      </Typography>
                                      <Stack
                                        direction="row"
                                        spacing={0.5}
                                        alignItems="center"
                                        flexShrink={0}
                                      >
                                        {node.status === "quarantined" &&
                                          !report.running && (
                                            <Button
                                              size="small"
                                              sx={{ minWidth: 0, px: 0.75 }}
                                              onClick={(e) => {
                                                e.stopPropagation();
                                                releaseQuarantinedNode(
                                                  buildNodeKey(node),
                                                );
                                              }}
                                            >
                                              解除冷却
                                            </Button>
                                          )}
                                        {renderNodeStatusChip(node)}
                                      </Stack>
                                    </Box>
                                  }
                                  secondary={reasonText}
                                  secondaryTypographyProps={{
                                    variant: "caption",
                                    noWrap: true,
                                  }}
                                />
                              </ListItemButton>
                            );
                          })}
                        </List>
                      </Collapse>
                    </Box>
                  );
                })}
              </Box>
            )}
          </>
        )}
      </DialogContent>

      <DialogActions sx={{ justifyContent: "space-between", px: 2 }}>
        <Typography variant="caption" color="text.secondary">
          {report
            ? `已选 ${selectedNodes.length} / ${report.nodes.length} 个节点（严格白名单）`
            : allowlistActive
              ? "当前已启用节点白名单"
              : "尚未启用节点白名单"}
        </Typography>
        <Stack direction="row" spacing={1}>
          {(allowlistActive || Boolean(report?.autoApplied)) && (
            <Button
              color="warning"
              disabled={applying || Boolean(report?.running)}
              onClick={() => void handleClearAllowlist()}
            >
              清除白名单
            </Button>
          )}
          <Button onClick={onClose} disabled={applying}>
            关闭
          </Button>
          {report && !report.running && report.nodes.length > 0 && (
            <LoadingButton
              variant="contained"
              loading={applying}
              onClick={() => void handleApplyAndMerge()}
            >
              应用选中节点到 Google 组并合并
            </LoadingButton>
          )}
        </Stack>
      </DialogActions>
    </>
  );
};

export const GoogleCheckDialog = (props: Props) => {
  const { open, onClose, onStartCheck, onApplied } = props;
  const beforeCloseRef = useRef<(() => void) | null>(null);

  const handleClose = () => {
    beforeCloseRef.current?.();
    onClose();
  };

  return (
    <Dialog open={open} onClose={handleClose} maxWidth="md" fullWidth>
      {open && (
        <GoogleCheckDialogBody
          onClose={handleClose}
          onStartCheck={onStartCheck}
          onApplied={onApplied}
          beforeCloseRef={beforeCloseRef}
        />
      )}
    </Dialog>
  );
};
