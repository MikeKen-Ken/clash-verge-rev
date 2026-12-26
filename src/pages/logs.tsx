import {
  PlayCircleOutlineRounded,
  PauseCircleOutlineRounded,
  SwapVertRounded,
  FileDownloadOutlined,
} from "@mui/icons-material";
import { Box, Button, IconButton, MenuItem, Tooltip } from "@mui/material";
import { save } from "@tauri-apps/plugin-dialog";
import { useLockFn } from "ahooks";
import dayjs from "dayjs";
import { useEffect, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { Virtuoso } from "react-virtuoso";

import {
  BaseEmpty,
  BasePage,
  BaseSearchBox,
  BaseStyledSelect,
} from "@/components/base";
import { compileLogHighlightRegex } from "@/components/log/log-highlight";
import LogItem from "@/components/log/log-item";
import { useClash } from "@/hooks/use-clash";
import { useClashLog } from "@/hooks/use-clash-log";
import { usePageSearch } from "@/hooks/use-page-search";
import { useLogDataContext } from "@/providers/log-data-context";
import { exportTextFile, patchRuntimeConfig } from "@/services/cmds";
import { showNotice } from "@/services/notice-service";
import { debugLog } from "@/utils/debug";

const KERNEL_LOG_LEVELS = [
  "debug",
  "info",
  "warning",
  "error",
  "silent",
] as const;

const toUiLogLevel = (level?: string) => (level === "warn" ? "warning" : level);

const toKernelLogLevel = (level: string) =>
  level === "warning" ? "warn" : level;

function formatLogExportLines(items: ILogItem[]): string {
  return items
    .map((row) => {
      const proc = row.processName ? ` [${row.processName}]` : "";
      return `[${row.time ?? "-"}] [${row.type}]${proc} ${row.payload}`;
    })
    .join("\n");
}

const LogPage = () => {
  const { t } = useTranslation();
  const { clash } = useClash();
  const [clashLog, setClashLog] = useClashLog();
  const enableLog = clashLog.enable;
  const logState = clashLog.logFilter;
  const kernelLogLevel =
    toUiLogLevel(clashLog.logLevel) ??
    toUiLogLevel(clash?.["log-level"]) ??
    "info";
  const logOrder = clashLog.logOrder ?? "asc";
  const isDescending = logOrder === "desc";

  const { searchState, match, onSearch } = usePageSearch("logs");
  const searchHighlightRegex = useMemo(
    () => compileLogHighlightRegex(searchState),
    [searchState],
  );
  const {
    response: { data: logData, error: logSubscriptionError },
    refreshGetClashLog,
  } = useLogDataContext();

  const filterLogs = useMemo(() => {
    if (!logData || logData.length === 0) {
      return [];
    }

    // Server-side filtering handles level filtering via query parameters
    // We only need to apply search filtering here
    return logData.filter((data) => {
      // 构建完整的搜索文本（含时间、类型、进程名和内容；由 compileStringMatcher 统一处理大小写）
      const searchText = `${data.time || ""} ${data.type} ${data.processName || ""} ${data.payload}`;

      const matchesSearch = match(searchText);

      const rawType = String(data.type ?? "").toLowerCase();
      const state = String(logState);
      const matchesLevel =
        logState === "all" ||
        (state === "warn" && rawType.includes("warn")) ||
        (state === "err" && rawType.includes("err")) ||
        (state !== "all" && state !== "warn" && state !== "err"
          ? rawType.includes(state)
          : false);

      return matchesLevel && matchesSearch;
    });
  }, [logData, logState, match]);

  useEffect(() => {
    debugLog("[LogsPage] State", {
      rawCount: logData?.length ?? 0,
      filteredCount: filterLogs.length,
      loggingEnabled: enableLog,
      subscriptionError: logSubscriptionError,
    });
  }, [logData, filterLogs.length, enableLog, logSubscriptionError]);

  const filteredLogs = useMemo(
    () => (isDescending ? [...filterLogs].reverse() : filterLogs),
    [filterLogs, isDescending],
  );

  const handleExportLogs = useLockFn(async () => {
    const raw = logData ?? [];
    if (raw.length === 0) {
      showNotice.info("当前没有可导出的日志");
      return;
    }
    const defaultPath = `clash-verge-logs-${dayjs().format("YYYY-MM-DD_HH-mm-ss")}.txt`;
    const savePath = await save({
      title: "导出日志",
      defaultPath,
    });
    if (!savePath || Array.isArray(savePath)) {
      return;
    }
    try {
      await exportTextFile(savePath, formatLogExportLines(raw));
      showNotice.success("日志已导出");
    } catch (error) {
      console.error(error);
      showNotice.error(
        error instanceof Error ? `导出失败：${error.message}` : "导出失败",
      );
    }
  });

  const handleLogFilterChange = (newLevel: string) => {
    setClashLog((pre: any) => ({ ...pre, logFilter: newLevel }));
  };

  const handleKernelLogLevelChange = async (newLevel: string) => {
    setClashLog((pre: any) => ({ ...pre, logLevel: newLevel }));
    await patchRuntimeConfig({ "log-level": toKernelLogLevel(newLevel) });
  };

  const handleToggleLog = async () => {
    setClashLog((pre: any) => ({ ...pre, enable: !enableLog }));
  };

  const handleToggleOrder = () => {
    setClashLog((pre: any) => ({
      ...pre,
      logOrder: pre.logOrder === "desc" ? "asc" : "desc",
    }));
  };

  return (
    <BasePage
      full
      title={t("logs.page.title")}
      contentStyle={{
        height: "100%",
        display: "flex",
        flexDirection: "column",
        overflow: "auto",
      }}
      header={
        <Box sx={{ display: "flex", alignItems: "center", gap: 1.5 }}>
          <Tooltip
            title={t(
              enableLog ? "shared.actions.pause" : "shared.actions.resume",
            )}
          >
            <IconButton
              aria-label={t(
                enableLog ? "shared.actions.pause" : "shared.actions.resume",
              )}
              size="small"
              color="inherit"
              onClick={handleToggleLog}
            >
              {enableLog ? (
                <PauseCircleOutlineRounded />
              ) : (
                <PlayCircleOutlineRounded />
              )}
            </IconButton>
          </Tooltip>
          <Tooltip
            title={t(
              isDescending
                ? "logs.actions.showAscending"
                : "logs.actions.showDescending",
            )}
          >
            <IconButton
              aria-label={t(
                isDescending
                  ? "logs.actions.showAscending"
                  : "logs.actions.showDescending",
              )}
              size="small"
              color="inherit"
              onClick={handleToggleOrder}
            >
              <SwapVertRounded
                sx={{
                  transform: isDescending ? "scaleY(-1)" : "none",
                  transition: "transform 0.2s ease",
                }}
              />
            </IconButton>
          </Tooltip>

          <Button
            size="small"
            variant="outlined"
            startIcon={<FileDownloadOutlined />}
            onClick={() => {
              void handleExportLogs();
            }}
          >
            {t("logs.actions.exportLogs")}
          </Button>
          <Button
            size="small"
            variant="contained"
            onClick={() => {
              refreshGetClashLog(true);
            }}
          >
            {t("logs.actions.clearLogs")}
          </Button>
        </Box>
      }
    >
      <Box
        sx={{
          pt: 1,
          mb: 0.5,
          mx: "10px",
          height: "39px",
          display: "flex",
          alignItems: "center",
          gap: 1,
        }}
      >
        <Tooltip title={t("logs.filters.kernelLevelTooltip")}>
          <span style={{ display: "inline-flex", flexShrink: 0 }}>
            <BaseStyledSelect
              value={kernelLogLevel}
              onChange={(e) =>
                handleKernelLogLevelChange(e.target.value as string)
              }
              sx={{
                minWidth: 148,
                width: "auto",
                height: 33.375,
                '[role="button"]': { py: 0.65 },
              }}
              renderValue={(value) =>
                `${t("logs.filters.kernelLevelPrefix")}: ${t(`settings.sections.clash.form.options.logLevel.${String(value)}`)}`
              }
            >
              {KERNEL_LOG_LEVELS.map((level) => (
                <MenuItem key={level} value={level}>
                  {t(`settings.sections.clash.form.options.logLevel.${level}`)}
                </MenuItem>
              ))}
            </BaseStyledSelect>
          </span>
        </Tooltip>
        <Tooltip title={t("logs.filters.displayFilterTooltip")}>
          <span style={{ display: "inline-flex", flexShrink: 0 }}>
            <BaseStyledSelect
              value={logState}
              onChange={(e) =>
                handleLogFilterChange(e.target.value as LogFilter)
              }
              sx={{
                minWidth: 148,
                width: "auto",
                height: 33.375,
                '[role="button"]': { py: 0.65 },
              }}
              renderValue={(value) => {
                const labelKey = value === "err" ? "error" : String(value);
                return `${t("logs.filters.displayFilterPrefix")}: ${t(`shared.filters.logLevels.${labelKey}`)}`;
              }}
            >
              <MenuItem value="all">
                {t("shared.filters.logLevels.all")}
              </MenuItem>
              <MenuItem value="debug">
                {t("shared.filters.logLevels.debug")}
              </MenuItem>
              <MenuItem value="info">
                {t("shared.filters.logLevels.info")}
              </MenuItem>
              <MenuItem value="warn">
                {t("shared.filters.logLevels.warn")}
              </MenuItem>
              <MenuItem value="err">
                {t("shared.filters.logLevels.error")}
              </MenuItem>
            </BaseStyledSelect>
          </span>
        </Tooltip>
        <BaseSearchBox
          defaultValue={searchState.text}
          matchCase={searchState.matchCase}
          matchWholeWord={searchState.matchWholeWord}
          useRegularExpression={searchState.useRegularExpression}
          onSearch={onSearch}
        />
      </Box>

      {filteredLogs.length > 0 ? (
        <Virtuoso
          initialTopMostItemIndex={
            isDescending ? 0 : Math.max(0, filteredLogs.length - 1)
          }
          data={filteredLogs}
          style={{
            flex: 1,
          }}
          itemContent={(index, item) => (
            <LogItem
              value={item}
              searchState={searchState}
              searchRegex={searchHighlightRegex}
            />
          )}
          followOutput={isDescending ? false : "smooth"}
        />
      ) : (
        <BaseEmpty />
      )}
    </BasePage>
  );
};

export default LogPage;
