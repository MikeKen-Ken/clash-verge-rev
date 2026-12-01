import {
  CheckCircleRounded,
  ErrorRounded,
  HelpOutlineRounded,
  RemoveCircleOutlineRounded,
  TravelExploreRounded,
} from "@mui/icons-material";
import { LoadingButton } from "@mui/lab";
import {
  Alert,
  Box,
  Button,
  Checkbox,
  Chip,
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
  Typography,
} from "@mui/material";
import { useMemo, useState } from "react";
import useSWR from "swr";

import {
  buildRecommendedGoogleInclusion,
  cancelGoogleRegionCheck,
  getGoogleCheckReport,
  type SubscriptionGoogleCheckItem,
} from "@/services/google-region-check";
import { showNotice } from "@/services/notice-service";
import {
  generateMergedProfile,
  loadGroupSubscriptionInclusionMap,
  loadMergeInclusionMap,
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

const renderStatusChip = (item: SubscriptionGoogleCheckItem) => {
  switch (item.status) {
    case "blocked":
      return (
        <Chip
          size="small"
          color="error"
          icon={<ErrorRounded />}
          label={`送中 (${item.blockedNode?.result.region || "CN"})`}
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
  if (item.status === "blocked" && item.blockedNode) {
    const reason =
      item.blockedNode.result.reason ||
      item.blockedNode.result.error ||
      "Google 地区不可用";
    return `触发节点：${item.blockedNode.proxyName} · ${reason}`;
  }
  if (item.testedNodes.length === 0) {
    return item.candidateCount === 0
      ? "无符合 Google 地区的候选节点（已自动跳过 🇭🇰/🇷🇺 等地区）"
      : `候选节点 ${item.candidateCount} 个`;
  }
  const summary = item.testedNodes
    .map(({ proxyName, result }) => {
      if (result.status === "ok") {
        return `${proxyName} (${result.region || "OK"}, ${result.latencyMs}ms)`;
      }
      if (result.status === "cn_blocked" || result.status === "geo_blocked") {
        return `${proxyName} (送中:${result.region || "CN"})`;
      }
      if (result.status === "inconclusive") {
        return `${proxyName} (无法判定)`;
      }
      return `${proxyName} (超时)`;
    })
    .join(" · ");
  return `已测 ${item.testedNodes.length} 个：${summary}`;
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

  const savedInclusion = useMemo(() => loadGroupSubscriptionInclusionMap(), []);
  const mergeInclusion = useMemo(() => loadMergeInclusionMap(), []);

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
    const ok = items.filter((i) => i.status === "ok").length;
    const unreachable = items.filter((i) => i.status === "unreachable").length;
    return { total, completed, blocked, ok, unreachable };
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

    const activeItems = report.items.filter(
      (item) => mergeInclusion[item.uid] !== false,
    );
    if (
      activeItems.length > 0 &&
      activeItems.every((item) => nextGoogle[item.uid] === false)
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
        {report?.finishedAt && !report.running && (
          <Typography variant="caption" color="text.secondary">
            {formatTimestamp(report.finishedAt)}
          </Typography>
        )}
      </DialogTitle>

      <DialogContent dividers>
        {!report ? (
          <Box sx={{ py: 4, textAlign: "center" }}>
            <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
              暂无检测记录，点击下方按钮开始对当前参与合并的订阅进行按需检测。
            </Typography>
            <Button
              variant="contained"
              startIcon={<TravelExploreRounded />}
              onClick={onStartCheck}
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
                    正在抽样检测订阅（{stats.completed}/{stats.total}）…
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
                    onClick={() => {
                      setUserOverrides({});
                      onStartCheck();
                    }}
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
              下方勾选状态仅控制「Google」策略组；关闭弹窗不会丢失本次结果，可随时从工具栏「查看送中检测结果」重新打开。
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
