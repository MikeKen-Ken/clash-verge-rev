import {
  CheckCircleRounded,
  ErrorRounded,
  HelpOutlineRounded,
  RemoveCircleOutlineRounded,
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
  LinearProgress,
  List,
  ListItemButton,
  ListItemIcon,
  ListItemText,
  Stack,
  TextField,
  Typography,
} from "@mui/material";
import { useMemo, useState } from "react";
import useSWR from "swr";

import {
  buildRecommendedGoogleInclusion,
  cancelGoogleRegionCheck,
  DEFAULT_GOOGLE_CHECK_CONFIG,
  getGoogleCheckReport,
  type GoogleCheckConfig,
  loadGoogleCheckConfig,
  type NodeGoogleCheckRecord,
  resetGoogleCheckConfig,
  saveGoogleCheckConfig,
  type SubscriptionGoogleCheckItem,
} from "@/services/google-region-check";
import { showNotice } from "@/services/notice-service";
import {
  generateMergedProfile,
  loadGroupSubscriptionInclusionMap,
  saveGroupSubscriptionInclusionMap,
} from "@/services/profile-merge";

interface Props {
  open: boolean;
  onClose: () => void;
  onStartCheck: () => void;
  onApplied?: () => void;
}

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

const getBlockedNodes = (
  item: SubscriptionGoogleCheckItem,
): NodeGoogleCheckRecord[] => {
  if (Array.isArray(item.blockedNodes) && item.blockedNodes.length > 0) {
    return item.blockedNodes;
  }
  return item.blockedNode ? [item.blockedNode] : [];
};

const getOkCount = (item: SubscriptionGoogleCheckItem): number =>
  item.testedNodes.filter((node) => node.result.status === "ok").length;

const getBlockedRegionsText = (
  blockedNodes: NodeGoogleCheckRecord[],
): string => {
  const regions: string[] = [];
  for (const node of blockedNodes) {
    const region =
      node.result.region ||
      (node.result.status === "cn_blocked" ? "CN" : "受限");
    if (!regions.includes(region)) {
      regions.push(region);
    }
  }
  return regions.length > 0 ? ` · ${regions.join(", ")}` : "";
};

const renderStatusChip = (item: SubscriptionGoogleCheckItem) => {
  const blockedNodes = getBlockedNodes(item);
  const blockedCount = blockedNodes.length;
  const okCount = getOkCount(item);
  const conclusiveCount = okCount + blockedCount;
  const regionSuffix = getBlockedRegionsText(blockedNodes);

  switch (item.status) {
    case "blocked":
      return (
        <Chip
          size="small"
          color="error"
          icon={<ErrorRounded />}
          label={`送中 (${blockedCount}/${conclusiveCount || blockedCount}${regionSuffix})`}
        />
      );
    case "partial":
      return (
        <Chip
          size="small"
          color="warning"
          variant="outlined"
          icon={<WarningAmberRounded />}
          label={`部分异常 (${blockedCount}/${conclusiveCount}${regionSuffix})`}
        />
      );
    case "ok": {
      const regions =
        item.okRegions.length > 0 ? ` (${item.okRegions.join(", ")})` : "";
      return (
        <Chip
          size="small"
          color="success"
          variant="outlined"
          icon={<CheckCircleRounded />}
          label={`正常${regions}`}
        />
      );
    }
    case "unreachable":
      return (
        <Chip
          size="small"
          color="default"
          variant="outlined"
          icon={<HelpOutlineRounded />}
          label="不可达"
        />
      );
    case "running":
      return <Chip size="small" color="info" label="检测中…" />;
    case "pending":
      return <Chip size="small" variant="outlined" label="等待中" />;
    default:
      return (
        <Chip
          size="small"
          variant="outlined"
          icon={<RemoveCircleOutlineRounded />}
          label="无可测节点"
        />
      );
  }
};

const formatItemDetail = (item: SubscriptionGoogleCheckItem): string => {
  if (item.testedNodes.length === 0) {
    return item.candidateCount === 0
      ? "无符合 Google 地区的候选节点（已自动跳过 🇭🇰/🇷🇺 等地区）"
      : `候选节点 ${item.candidateCount} 个`;
  }

  const blockedCount = getBlockedNodes(item).length;
  const okCount = getOkCount(item);

  const summary = item.testedNodes
    .map(({ proxyName, result }) => {
      if (result.status === "ok") {
        return `${proxyName} (${result.region || "OK"}, ${result.latencyMs}ms)`;
      }
      if (result.status === "cn_blocked") {
        return `${proxyName} (送中:${result.region || "CN"})`;
      }
      if (result.status === "geo_blocked") {
        return `${proxyName} (地区受限:${result.region || "受限"})`;
      }
      if (result.status === "inconclusive") {
        return `${proxyName} (无法判定)`;
      }
      return `${proxyName} (超时)`;
    })
    .join(" · ");

  if (blockedCount > 0) {
    return `已测 ${item.testedNodes.length} 个（${blockedCount} 不可用 / ${okCount} 正常）：${summary}`;
  }
  return `已测 ${item.testedNodes.length} 个：${summary}`;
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

  return {
    ok: true,
    cleaned: {
      url,
      fallbackUrl,
      crosscheckUrl,
      regionRegex,
      blockKeywords,
    },
  };
};

const GoogleCheckDialogBody = ({
  onClose,
  onStartCheck,
  onApplied,
}: Omit<Props, "open">) => {
  const { data: report = null } = useSWR(
    "googleCheckReport",
    getGoogleCheckReport,
  );
  const [userOverrides, setUserOverrides] = useState<Record<string, boolean>>(
    {},
  );
  const [applying, setApplying] = useState(false);
  const [configOpen, setConfigOpen] = useState(false);
  const [configDraft, setConfigDraft] = useState<GoogleCheckConfig>(() =>
    loadGoogleCheckConfig(),
  );
  const [configError, setConfigError] = useState<string | null>(null);

  const savedInclusion = useMemo(() => loadGroupSubscriptionInclusionMap(), []);

  const recommendedGoogleMap = useMemo(() => {
    if (!report) return savedInclusion.Google ?? {};
    return buildRecommendedGoogleInclusion(report, savedInclusion);
  }, [report, savedInclusion]);

  const isIncluded = (uid: string) =>
    userOverrides[uid] !== undefined
      ? userOverrides[uid]
      : recommendedGoogleMap[uid] !== false;

  const stats = useMemo(() => {
    const items = report?.items ?? [];
    const total = items.length;
    const completed = items.filter(
      (i) => i.status !== "pending" && i.status !== "running",
    ).length;
    const blocked = items.filter((i) => i.status === "blocked").length;
    const partial = items.filter((i) => i.status === "partial").length;
    const ok = items.filter((i) => i.status === "ok").length;
    const unreachable = items.filter((i) => i.status === "unreachable").length;
    return { total, completed, blocked, partial, ok, unreachable };
  }, [report]);

  const handleToggle = (uid: string) => {
    const current = isIncluded(uid);
    setUserOverrides((prev) => ({ ...prev, [uid]: !current }));
  };

  const handleApplyRecommendation = () => {
    setUserOverrides({});
  };

  const handleIncludeAllOk = () => {
    if (!report) return;
    const next: Record<string, boolean> = {};
    for (const item of report.items) {
      next[item.uid] = item.status !== "blocked";
    }
    setUserOverrides(next);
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
      showNotice.success("检测网页配置已保存");
    }
    return true;
  };

  const handleResetConfig = () => {
    const defaults = resetGoogleCheckConfig();
    setConfigDraft(defaults);
    setConfigError(null);
    showNotice.info("已恢复默认检测网页配置");
  };

  const handleTriggerCheck = () => {
    if (!commitConfigDraft(false)) {
      return;
    }
    setUserOverrides({});
    onStartCheck();
  };

  const handleApplyAndMerge = async () => {
    if (!report) return;
    const currentAll = loadGroupSubscriptionInclusionMap();
    const nextGoogle: Record<string, boolean> = {
      ...(currentAll.Google ?? {}),
    };

    for (const item of report.items) {
      if (isIncluded(item.uid)) {
        delete nextGoogle[item.uid];
      } else {
        nextGoogle[item.uid] = false;
      }
    }

    if (
      report.items.length > 0 &&
      report.items.every((item) => nextGoogle[item.uid] === false)
    ) {
      showNotice.error("Google 组至少需要保留 1 个参与合并的订阅");
      return;
    }

    const nextAll = { ...currentAll };
    if (Object.keys(nextGoogle).length > 0) {
      nextAll.Google = nextGoogle;
    } else {
      delete nextAll.Google;
    }

    setApplying(true);
    try {
      await saveGroupSubscriptionInclusionMap(nextAll);
      await generateMergedProfile();
      onApplied?.();
      onClose();
    } catch (err: any) {
      showNotice.error(
        `应用 Google 分组过滤失败：${String(err?.message || err)}`,
      );
    } finally {
      setApplying(false);
    }
  };

  const progress =
    stats.total > 0 ? Math.round((stats.completed / stats.total) * 100) : 0;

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
          <span>Google 送中检测结果</span>
        </Box>
        <Box sx={{ display: "flex", alignItems: "center", gap: 1 }}>
          {report?.finishedAt && !report.running && (
            <Typography variant="caption" color="text.secondary">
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
            检测网页配置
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
              检测网页与自定义规则（保存即生效，无需重新打包）
            </Typography>
            <Typography
              variant="caption"
              color="text.secondary"
              display="block"
              sx={{ mb: 1.5 }}
            >
              全部请求以纯匿名无痕方式发起（不携带任何个人账号
              Cookie/Token）。若未来目标页面改版，可直接在此修改 URL
              或匹配规则。
            </Typography>

            {configError && (
              <Alert severity="error" sx={{ mb: 1.5 }}>
                {configError}
              </Alert>
            )}

            <Stack spacing={1.25}>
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
              暂无检测记录，点击下方按钮开始对当前参与合并的订阅进行按需检测。
            </Typography>
            <Button
              variant="contained"
              startIcon={<TravelExploreRounded />}
              onClick={handleTriggerCheck}
            >
              立即检测 Google 送中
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
                  }}
                >
                  <Typography variant="body2" color="text.secondary">
                    正在匿名抽样检测订阅（{stats.completed}/{stats.total}）…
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
                    color="error"
                    variant={stats.blocked > 0 ? "filled" : "outlined"}
                    label={`送中 ${stats.blocked}`}
                  />
                  {stats.partial > 0 && (
                    <Chip
                      size="small"
                      color="warning"
                      variant="outlined"
                      label={`部分异常 ${stats.partial}`}
                    />
                  )}
                  <Chip
                    size="small"
                    color="success"
                    variant="outlined"
                    label={`正常 ${stats.ok}`}
                  />
                  {stats.unreachable > 0 && (
                    <Chip
                      size="small"
                      variant="outlined"
                      label={`不可达 ${stats.unreachable}`}
                    />
                  )}
                </Stack>

                <Stack direction="row" spacing={0.5}>
                  <Button size="small" onClick={handleApplyRecommendation}>
                    按推荐排除送中
                  </Button>
                  <Button size="small" onClick={handleIncludeAllOk}>
                    恢复正常订阅
                  </Button>
                  <Button
                    size="small"
                    variant="outlined"
                    onClick={handleTriggerCheck}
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
              采用纯匿名 Gemini 地区探针（Google Play 回退 + YouTube
              半送中交叉校验）。下方勾选 = 保留在「Google」组，取消勾选 =
              从「Google」组排除；仅部分节点异常的订阅默认保留以便手动决定。
            </Typography>

            <List
              dense
              sx={{
                maxHeight: 360,
                overflowY: "auto",
                border: 1,
                borderColor: "divider",
                borderRadius: 1,
              }}
            >
              {report.items.map((item) => {
                const checked = isIncluded(item.uid);
                return (
                  <ListItemButton
                    key={item.uid}
                    dense
                    disabled={report.running}
                    onClick={() => handleToggle(item.uid)}
                    sx={{ alignItems: "flex-start", py: 1 }}
                  >
                    <ListItemIcon sx={{ minWidth: 36, mt: 0.25 }}>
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
                            fontWeight={600}
                            noWrap
                            sx={{ minWidth: 0 }}
                          >
                            {item.name}
                          </Typography>
                          {renderStatusChip(item)}
                        </Box>
                      }
                      secondary={formatItemDetail(item)}
                      secondaryTypographyProps={{
                        variant: "caption",
                        sx: {
                          display: "block",
                          mt: 0.25,
                          wordBreak: "break-word",
                        },
                      }}
                    />
                  </ListItemButton>
                );
              })}
            </List>
          </>
        )}
      </DialogContent>

      <DialogActions>
        <Button onClick={onClose} disabled={applying}>
          关闭
        </Button>
        {report && !report.running && report.items.length > 0 && (
          <LoadingButton
            variant="contained"
            loading={applying}
            onClick={() => void handleApplyAndMerge()}
          >
            应用到 Google 组并合并
          </LoadingButton>
        )}
      </DialogActions>
    </>
  );
};

export const GoogleCheckDialog = (props: Props) => {
  const { open, onClose, onStartCheck, onApplied } = props;

  return (
    <Dialog open={open} onClose={onClose} maxWidth="md" fullWidth>
      {open && (
        <GoogleCheckDialogBody
          onClose={onClose}
          onStartCheck={onStartCheck}
          onApplied={onApplied}
        />
      )}
    </Dialog>
  );
};
