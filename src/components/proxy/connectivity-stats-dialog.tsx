import DeleteOutlineRounded from "@mui/icons-material/DeleteOutlineRounded";
import DeleteSweepRounded from "@mui/icons-material/DeleteSweepRounded";
import SyncRounded from "@mui/icons-material/SyncRounded";
import {
  Box,
  Button,
  Checkbox,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  FormControl,
  FormControlLabel,
  IconButton,
  List,
  ListItem,
  ListItemText,
  MenuItem,
  Select,
  TextField,
  Tooltip,
  Typography,
  alpha,
} from "@mui/material";
import { useLockFn } from "ahooks";
import { type TFunction } from "i18next";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Virtuoso } from "react-virtuoso";

import { TooltipIcon } from "@/components/base";
import { ConnectivityMergeStatusText } from "@/components/proxy/connectivity-merge-status";
import { useVerge } from "@/hooks/use-verge";
import { useAppData } from "@/providers/app-data-context";
import { hasDelayCheckManualOverride } from "@/services/delay-check-manual-override";
import { showNotice } from "@/services/notice-service";
import {
  clearConnectivityStats,
  clearConnectivityStatsForProxy,
  hasStoredConnectivityStats,
  hydrateConnectivityStatsFromDisk,
  listConnectivityScoreRows,
  type ConnectivityScoreRow,
} from "@/services/proxy-connectivity-stats";
import {
  isConnectivityWebdavConfigured,
  isConnectivityWebdavHttps,
  mergeConnectivityStatsNow,
} from "@/services/proxy-connectivity-webdav-sync";
import {
  applyLiveConnectivityOrderForGroups,
  isAutoSelectGroupType,
  memberNamesFromGroupAll,
} from "@/services/proxy-live-connectivity-order";
import { nativeConfirm } from "@/utils/native-confirm";

const KEY = "proxies.page.connectivityStats";

/** 策略组类型：列表只展示叶子出站 */
const PROXY_GROUP_TYPES = new Set([
  "Selector",
  "URLTest",
  "Fallback",
  "LoadBalance",
  "Relay",
  "Smart",
]);

const EXCLUDED_NAMES = new Set([
  "DIRECT",
  "REJECT",
  "REJECT-DROP",
  "PASS",
  "COMPATIBLE",
]);
const CONNECTIVITY_SYNC_INTERVAL_OPTIONS = [1, 6, 12, 24, 48, 168];

type SortMode = "score" | "delay" | "failures" | "name";

function formatCount(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0";
  return n >= 10 ? n.toFixed(0) : n.toFixed(1);
}

function formatLastSuccess(unixSeconds: number): string {
  return new Intl.DateTimeFormat("zh-CN", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(unixSeconds * 1000));
}

function formatRowSecondary(row: ConnectivityScoreRow, t: TFunction): string {
  if (!row.hasStats) return t(`${KEY}.noStats`);
  const delay = Number.isFinite(row.effectiveAvgDelayMs)
    ? `${Math.round(row.effectiveAvgDelayMs)}ms`
    : "—";
  const params = {
    score: row.score.toFixed(1),
    success: formatCount(row.weightedSuccess),
    failure: formatCount(row.weightedFailure),
    delay,
  };
  if (row.lastSuccessAt && row.lastSuccessAt > 0) {
    return t(`${KEY}.rowSummaryWithLastSuccess`, {
      ...params,
      time: formatLastSuccess(row.lastSuccessAt),
    });
  }
  return t(`${KEY}.rowSummary`, params);
}

function sortRows(rows: ConnectivityScoreRow[], mode: SortMode): ConnectivityScoreRow[] {
  if (mode === "score") return rows;
  const copy = [...rows];
  copy.sort((a, b) => {
    if (mode === "name") return a.name.localeCompare(b.name);
    if (a.hasStats !== b.hasStats) return a.hasStats ? -1 : 1;
    if (mode === "delay") {
      return a.effectiveAvgDelayMs - b.effectiveAvgDelayMs || b.score - a.score;
    }
    return b.weightedFailure - a.weightedFailure || a.score - b.score;
  });
  return copy;
}

export type ConnectivityStatsDialogProps = {
  open: boolean;
  onClose: () => void;
};

export const ConnectivityStatsDialog = ({
  open,
  onClose,
}: ConnectivityStatsDialogProps) => {
  const { t } = useTranslation();
  const { proxies, refreshProxy } = useAppData();
  const { verge, patchVerge } = useVerge();
  const [rows, setRows] = useState<ConnectivityScoreRow[]>([]);
  const [hasAnyStored, setHasAnyStored] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [search, setSearch] = useState("");
  const [withStatsOnly, setWithStatsOnly] = useState(false);
  const [sortMode, setSortMode] = useState<SortMode>("score");
  const manualMergeActiveRef = useRef(false);

  const configuredSyncInterval = verge?.connectivity_sync_interval_hours ?? 24;
  const syncIntervalHours = CONNECTIVITY_SYNC_INTERVAL_OPTIONS.includes(
    configuredSyncInterval,
  )
    ? configuredSyncInterval
    : 24;

  const leafProxyNames = useMemo(() => {
    const records = (proxies?.records ?? {}) as Record<
      string,
      { type?: string; name?: string }
    >;
    return Object.keys(records).filter((name) => {
      if (!name || EXCLUDED_NAMES.has(name)) return false;
      const type = records[name]?.type ?? "";
      return !PROXY_GROUP_TYPES.has(type);
    });
  }, [proxies?.records]);

  const reorderLiveAutoGroups = useCallback(async () => {
    const groups = (proxies?.groups ?? []) as IProxyGroupItem[];
    const targets = groups
      .filter(
        (g) =>
          isAutoSelectGroupType(g.type) &&
          g.name !== "Direct" &&
          g.name !== "Final",
      )
      .map((g) => ({
        name: g.name,
        type: g.type,
        members: memberNamesFromGroupAll(g.all),
      }));
    await applyLiveConnectivityOrderForGroups(targets, undefined, {
      has: hasDelayCheckManualOverride,
    });
  }, [proxies?.groups]);

  const reloadRows = useCallback(async () => {
    await hydrateConnectivityStatsFromDisk();
    setRows(listConnectivityScoreRows(leafProxyNames));
    setHasAnyStored(hasStoredConnectivityStats());
  }, [leafProxyNames]);

  useEffect(() => {
    if (open) {
      void reloadRows();
    }
  }, [open, reloadRows]);

  const visibleRows = useMemo(() => {
    const query = search.trim().toLowerCase();
    const filtered = rows.filter((row) => {
      if (withStatsOnly && !row.hasStats) return false;
      if (query && !row.name.toLowerCase().includes(query)) return false;
      return true;
    });
    return sortRows(filtered, sortMode);
  }, [rows, search, withStatsOnly, sortMode]);

  const handleClearOne = useLockFn(async (name: string) => {
    if (syncing || clearing) return;
    setClearing(true);
    try {
      await hydrateConnectivityStatsFromDisk();
      await clearConnectivityStatsForProxy(name);
      await reloadRows();
      await reorderLiveAutoGroups();
      showNotice.success(t(`${KEY}.clearOneSuccess`, { name }));
      await refreshProxy();
    } catch (error) {
      showNotice.error(t(`${KEY}.clearOneFailed`, { name }), error);
    } finally {
      setClearing(false);
    }
  });

  const handleClearAll = useLockFn(async () => {
    if (clearing || syncing) return;
    const ok = await nativeConfirm(t(`${KEY}.clearAllConfirm`));
    if (!ok) return;
    setClearing(true);
    try {
      await clearConnectivityStats();
      await reloadRows();
      await reorderLiveAutoGroups();
      showNotice.success(t(`${KEY}.clearAllSuccess`));
      await refreshProxy();
    } catch (error) {
      showNotice.error(t(`${KEY}.clearAllFailed`), error);
    } finally {
      setClearing(false);
    }
  });

  const handleMerge = useLockFn(async () => {
    if (clearing || syncing) return;
    if (!isConnectivityWebdavConfigured(verge)) {
      showNotice.error(t(`${KEY}.webdavRequired`));
      return;
    }
    if (!isConnectivityWebdavHttps(verge)) {
      showNotice.error(t(`${KEY}.httpsRequired`));
      return;
    }
    setSyncing(true);
    manualMergeActiveRef.current = true;
    try {
      const result = await mergeConnectivityStatsNow();
      await reloadRows();
      await reorderLiveAutoGroups();
      await refreshProxy();
      showNotice.success(
        t(`${KEY}.mergeSucceeded`, {
          count: result.deviceCount,
        }),
      );
    } catch (error) {
      showNotice.error(t(`${KEY}.mergeFailed`), error);
    } finally {
      manualMergeActiveRef.current = false;
      setSyncing(false);
    }
  });

  const clearDisabled =
    clearing || syncing || (!hasAnyStored && rows.every((r) => !r.hasStats));

  return (
    <Dialog open={open} onClose={onClose} maxWidth="sm" fullWidth>
      <DialogTitle>
        <Box
          display="flex"
          justifyContent="space-between"
          alignItems="center"
          gap={1}
        >
          <Typography variant="h6">{t(`${KEY}.title`)}</Typography>
          <Button
            variant="contained"
            size="small"
            color="error"
            disabled={clearDisabled}
            startIcon={<DeleteSweepRounded fontSize="small" />}
            onClick={() => {
              void handleClearAll();
            }}
          >
            {t(`${KEY}.clearAll`)}
          </Button>
        </Box>
      </DialogTitle>

      <DialogContent>
        <Box
          display="flex"
          alignItems="center"
          gap={1.5}
          flexWrap="wrap"
          sx={{ mb: 1.5, pt: 0.5 }}
        >
          <Button
            variant="contained"
            size="small"
            disabled={syncing || clearing}
            startIcon={<SyncRounded fontSize="small" />}
            onClick={() => void handleMerge()}
          >
            {syncing ? t(`${KEY}.merging`) : t(`${KEY}.mergeNow`)}
          </Button>
          <Box display="flex" alignItems="center" gap={0.5} minWidth={0}>
            <FormControl size="small" sx={{ minWidth: 140 }}>
              <Select
                aria-label={t(`${KEY}.intervalLabel`)}
                value={syncIntervalHours}
                onChange={(event) => {
                  void patchVerge({
                    connectivity_sync_interval_hours: Number(
                      event.target.value,
                    ),
                  }).catch((error) => {
                    showNotice.error(t(`${KEY}.intervalSaveFailed`), error);
                  });
                }}
              >
                {CONNECTIVITY_SYNC_INTERVAL_OPTIONS.map((hours) => (
                  <MenuItem key={hours} value={hours}>
                    {hours === 168
                      ? t(`${KEY}.interval7Days`)
                      : hours === 1
                        ? t(`${KEY}.intervalHour`)
                        : t(`${KEY}.intervalHours`, { hours })}
                  </MenuItem>
                ))}
              </Select>
            </FormControl>
            <TooltipIcon
              title={t(`${KEY}.intervalHint`)}
              aria-label={t(`${KEY}.intervalLabel`)}
            />
          </Box>
          <ConnectivityMergeStatusText
            active={open}
            onFinished={() => {
              if (!manualMergeActiveRef.current) {
                void reloadRows();
              }
            }}
          />
        </Box>

        <Box
          display="flex"
          alignItems="center"
          gap={1}
          flexWrap="wrap"
          sx={{ mb: 1.5 }}
        >
          <TextField
            size="small"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={t(`${KEY}.searchPlaceholder`)}
            sx={{ flex: 1, minWidth: 160 }}
          />
          <FormControl size="small" sx={{ minWidth: 130 }}>
            <Select
              aria-label={t(`${KEY}.sortLabel`)}
              value={sortMode}
              onChange={(e) => setSortMode(e.target.value as SortMode)}
            >
              <MenuItem value="score">{t(`${KEY}.sortScore`)}</MenuItem>
              <MenuItem value="delay">{t(`${KEY}.sortDelay`)}</MenuItem>
              <MenuItem value="failures">{t(`${KEY}.sortFailures`)}</MenuItem>
              <MenuItem value="name">{t(`${KEY}.sortName`)}</MenuItem>
            </Select>
          </FormControl>
          <FormControlLabel
            control={
              <Checkbox
                size="small"
                checked={withStatsOnly}
                onChange={(e) => setWithStatsOnly(e.target.checked)}
              />
            }
            label={
              <Typography variant="body2">{t(`${KEY}.withStatsOnly`)}</Typography>
            }
            sx={{ mr: 0 }}
          />
        </Box>

        <List sx={{ py: 0, minHeight: 250 }}>
          {visibleRows.length === 0 ? (
            <Typography variant="body2" color="text.secondary" sx={{ py: 2 }}>
              {rows.length === 0 ? t(`${KEY}.noNodes`) : t(`${KEY}.noMatchingNodes`)}
            </Typography>
          ) : (
            <Virtuoso
              style={{ height: Math.min(420, Math.max(250, visibleRows.length * 74)) }}
              totalCount={visibleRows.length}
              itemContent={(index) => {
                const row = visibleRows[index];
                return (
                  <ListItem
                    key={row.name}
                    sx={[
                      {
                        mb: "8px",
                        borderRadius: 2,
                        pr: 1,
                        display: "flex",
                        alignItems: "center",
                        gap: 1,
                      },
                      ({ palette: { mode, primary } }) => ({
                        backgroundColor:
                          mode === "light" ? "transparent" : "#24252f",
                        "&:hover": {
                          backgroundColor: alpha(primary.main, 0.08),
                        },
                      }),
                    ]}
                    secondaryAction={
                      <Tooltip
                        title={
                          row.hasStats
                            ? t(`${KEY}.clearOneTooltip`)
                            : t(`${KEY}.noStats`)
                        }
                      >
                        <span>
                          <IconButton
                            edge="end"
                            size="small"
                            color="error"
                            disabled={!row.hasStats || clearing || syncing}
                            aria-label={`清空 ${row.name}`}
                            onClick={() => {
                              void handleClearOne(row.name);
                            }}
                          >
                            <DeleteOutlineRounded fontSize="small" />
                          </IconButton>
                        </span>
                      </Tooltip>
                    }
                  >
                    <ListItemText
                      primary={
                        <Typography
                          variant="subtitle1"
                          component="div"
                          noWrap
                          title={row.name}
                        >
                          {row.name}
                        </Typography>
                      }
                      secondary={formatRowSecondary(row, t)}
                      sx={{ pr: 6 }}
                    />
                  </ListItem>
                );
              }}
            />
          )}
        </List>
      </DialogContent>

      <DialogActions>
        <Button onClick={onClose} variant="outlined">
          {t(`${KEY}.close`)}
        </Button>
      </DialogActions>
    </Dialog>
  );
};
