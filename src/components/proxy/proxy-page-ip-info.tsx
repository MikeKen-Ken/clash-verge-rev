import CheckRounded from "@mui/icons-material/CheckRounded";
import ContentCopyRounded from "@mui/icons-material/ContentCopyRounded";
import SyncRounded from "@mui/icons-material/SyncRounded";
import { alpha, Box, IconButton, Tooltip, Typography } from "@mui/material";
import type { Theme } from "@mui/material/styles";
import { useLockFn } from "ahooks";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { showNotice } from "@/services/notice-service";
import { copyTextToClipboard } from "@/utils/clipboard";

interface Props {
  compact?: boolean;
  /** 嵌入统一状态卡片时去掉外层边框，避免盒中盒 */
  embedded?: boolean;
  localIp?: string;
  /** 局域网连接已开启时高亮，并展示可复制的 ip:port */
  allowLan?: boolean;
  /** 对外监听端口（mixed / http / socks 等） */
  ports?: number[];
  /** 直接切换局域网连接；传入时在标题行显示可点击 ON/OFF 胶囊 */
  onToggleAllowLan?: (enabled: boolean) => Promise<void>;
  /** 换成随机局域网端口；仅在 allow-lan 开启时显示按钮 */
  onRefreshPort?: () => Promise<void>;
}

const EMPTY_PORTS: number[] = [];

const buildEndpoints = (
  localIp: string | undefined,
  ports: number[],
): string[] => {
  if (!localIp || ports.length === 0) return [];
  return ports.map((port) => `${localIp}:${port}`);
};

export const ProxyPageIpInfo = ({
  compact = false,
  embedded = false,
  localIp,
  allowLan = false,
  ports = EMPTY_PORTS,
  onToggleAllowLan,
  onRefreshPort,
}: Props) => {
  const { t } = useTranslation();
  const [refreshingPort, setRefreshingPort] = useState(false);
  const [togglingLan, setTogglingLan] = useState(false);
  const [copiedValue, setCopiedValue] = useState<string | null>(null);
  const copiedTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current);
      }
    };
  }, []);

  const endpoints = allowLan ? buildEndpoints(localIp, ports) : [];
  const primaryValue = endpoints[0] ?? localIp;
  const extraEndpoints = endpoints.slice(1);
  const displayText = primaryValue ?? "—";
  const canCopy = Boolean(primaryValue);

  const handleCopy = useLockFn(async (value: string) => {
    try {
      await copyTextToClipboard(value);
      setCopiedValue(value);
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current);
      }
      copiedTimerRef.current = window.setTimeout(() => {
        setCopiedValue(null);
      }, 1600);
      showNotice.success("shared.feedback.notifications.common.copySuccess");
    } catch (err) {
      showNotice.error(
        "settings.sections.externalController.messages.copyFailed",
        err,
      );
    }
  });

  const handleRefreshPort = useLockFn(async () => {
    if (!onRefreshPort) return;
    setRefreshingPort(true);
    try {
      await onRefreshPort();
    } finally {
      setRefreshingPort(false);
    }
  });

  const handleToggleLan = useLockFn(async () => {
    if (!onToggleAllowLan) return;
    setTogglingLan(true);
    try {
      await onToggleAllowLan(!allowLan);
    } catch (err) {
      showNotice.error(err);
    } finally {
      setTogglingLan(false);
    }
  });

  const primaryCopied = Boolean(primaryValue && copiedValue === primaryValue);
  const tooltipTitle = !canCopy
    ? t("proxies.page.labels.localIp")
    : primaryCopied
      ? t("proxies.page.statusCard.copied")
      : allowLan && endpoints.length > 0
        ? t("proxies.page.tooltips.copyLanAddress")
        : t("proxies.page.tooltips.copyLocalIp");

  if (embedded) {
    return (
      <Box
        sx={(theme) => ({
          px: 1.25,
          py: 1,
          display: "flex",
          flexDirection: "column",
          gap: 0.625,
          transition: "background-color 0.2s ease",
          bgcolor: allowLan
            ? alpha(
                theme.palette.primary.main,
                theme.palette.mode === "dark" ? 0.1 : 0.06,
              )
            : "transparent",
        })}
      >
        <Box
          sx={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 0.5,
            minHeight: 20,
          }}
        >
          <Box
            sx={{
              display: "flex",
              alignItems: "center",
              gap: 0.625,
              minWidth: 0,
            }}
          >
            <Box
              component="span"
              sx={(theme) => ({
                width: 6,
                height: 6,
                borderRadius: "50%",
                flexShrink: 0,
                bgcolor: allowLan
                  ? theme.palette.primary.main
                  : alpha(theme.palette.text.secondary, 0.35),
                boxShadow: allowLan
                  ? `0 0 0 3px ${alpha(theme.palette.primary.main, 0.18)}`
                  : "none",
              })}
            />
            <Typography
              variant="caption"
              color={allowLan ? "primary.main" : "text.secondary"}
              sx={{ fontSize: 11, fontWeight: 600, letterSpacing: "0.02em" }}
              noWrap
            >
              {t("proxies.page.labels.lanShort")}
            </Typography>
            {onToggleAllowLan ? (
              <Tooltip
                title={
                  allowLan
                    ? t("proxies.page.statusCard.disableLan")
                    : t("proxies.page.statusCard.enableLan")
                }
              >
                <Box
                  component="button"
                  type="button"
                  disabled={togglingLan}
                  onClick={() => void handleToggleLan()}
                  sx={(theme) => ({
                    border: "none",
                    outline: "none",
                    cursor: togglingLan ? "wait" : "pointer",
                    px: 0.75,
                    py: 0.125,
                    borderRadius: "999px",
                    fontSize: 10,
                    fontWeight: 700,
                    lineHeight: 1.4,
                    letterSpacing: "0.03em",
                    transition: "background-color 0.16s ease, color 0.16s ease",
                    bgcolor: allowLan
                      ? alpha(theme.palette.primary.main, 0.18)
                      : alpha(theme.palette.text.secondary, 0.12),
                    color: allowLan
                      ? theme.palette.primary.main
                      : theme.palette.text.secondary,
                    "&:hover": {
                      bgcolor: allowLan
                        ? alpha(theme.palette.primary.main, 0.28)
                        : alpha(theme.palette.text.secondary, 0.2),
                    },
                  })}
                >
                  {allowLan
                    ? t("proxies.page.statusCard.on")
                    : t("proxies.page.statusCard.off")}
                </Box>
              </Tooltip>
            ) : null}
          </Box>
          {allowLan && onRefreshPort ? (
            <Tooltip title={t("proxies.page.tooltips.refreshLanPort")}>
              <span>
                <IconButton
                  size="small"
                  aria-label={t("proxies.page.tooltips.refreshLanPort")}
                  disabled={refreshingPort}
                  onClick={() => void handleRefreshPort()}
                  sx={{
                    p: 0.25,
                    color: "text.secondary",
                    "&:hover": { color: "primary.main" },
                    ...(refreshingPort && {
                      "@keyframes lanPortSpin": {
                        from: { transform: "rotate(0deg)" },
                        to: { transform: "rotate(360deg)" },
                      },
                      "& svg": { animation: "lanPortSpin 1s linear infinite" },
                    }),
                  }}
                >
                  <SyncRounded sx={{ fontSize: 14 }} />
                </IconButton>
              </span>
            </Tooltip>
          ) : null}
        </Box>

        <Tooltip title={tooltipTitle} placement="top">
          <Box
            role={canCopy ? "button" : undefined}
            tabIndex={canCopy ? 0 : undefined}
            onClick={() => {
              if (primaryValue) void handleCopy(primaryValue);
            }}
            onKeyDown={(event) => {
              if (!canCopy || !primaryValue) return;
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                void handleCopy(primaryValue);
              }
            }}
            sx={(theme) => ({
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 0.75,
              px: 0.875,
              py: 0.5,
              borderRadius: "8px",
              minWidth: 0,
              cursor: canCopy ? "pointer" : "default",
              transition: "background-color 0.16s ease",
              bgcolor:
                theme.palette.mode === "dark"
                  ? alpha("#FFFFFF", allowLan ? 0.06 : 0.04)
                  : alpha("#0F172A", allowLan ? 0.05 : 0.035),
              "&:hover": canCopy
                ? {
                    bgcolor: allowLan
                      ? alpha(theme.palette.primary.main, 0.16)
                      : theme.palette.mode === "dark"
                        ? alpha("#FFFFFF", 0.1)
                        : alpha("#0F172A", 0.07),
                  }
                : undefined,
            })}
          >
            <Typography
              variant="body2"
              color={allowLan ? "primary.main" : "text.primary"}
              sx={{
                fontFamily: "monospace",
                fontVariantNumeric: "tabular-nums",
                fontSize: 12,
                fontWeight: 600,
                whiteSpace: "nowrap",
                overflow: "hidden",
                textOverflow: "ellipsis",
                minWidth: 0,
                flex: 1,
              }}
            >
              {displayText}
            </Typography>
            {canCopy ? (
              primaryCopied ? (
                <CheckRounded
                  sx={{ fontSize: 14, color: "success.main", flexShrink: 0 }}
                />
              ) : (
                <ContentCopyRounded
                  sx={{
                    fontSize: 13,
                    color: allowLan ? "primary.main" : "text.secondary",
                    opacity: 0.85,
                    flexShrink: 0,
                  }}
                />
              )
            ) : null}
          </Box>
        </Tooltip>

        {extraEndpoints.length > 0 ? (
          <Box sx={{ display: "flex", flexWrap: "wrap", gap: 0.5 }}>
            {extraEndpoints.map((endpoint) => {
              const isCopied = copiedValue === endpoint;
              return (
                <Box
                  key={endpoint}
                  component="button"
                  type="button"
                  onClick={() => void handleCopy(endpoint)}
                  sx={(theme) => ({
                    border: "none",
                    outline: "none",
                    cursor: "pointer",
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 0.375,
                    px: 0.625,
                    py: 0.25,
                    borderRadius: "6px",
                    fontFamily: "monospace",
                    fontSize: 11,
                    fontWeight: 600,
                    color: isCopied
                      ? theme.palette.success.main
                      : theme.palette.primary.main,
                    bgcolor: alpha(theme.palette.primary.main, 0.1),
                    "&:hover": {
                      bgcolor: alpha(theme.palette.primary.main, 0.18),
                    },
                  })}
                >
                  <span>{endpoint}</span>
                  {isCopied ? (
                    <CheckRounded sx={{ fontSize: 11 }} />
                  ) : (
                    <ContentCopyRounded sx={{ fontSize: 11, opacity: 0.75 }} />
                  )}
                </Box>
              );
            })}
          </Box>
        ) : null}
      </Box>
    );
  }

  const cardSx = {
    ml: compact ? 0 : 0.5,
    px: 1,
    py: 0.625,
    borderRadius: "8px",
    minWidth: compact ? 0 : 160,
    width: compact ? "100%" : undefined,
    boxSizing: "border-box" as const,
    justifyContent: "space-between",
    transition: "background-color 0.2s ease, border-color 0.2s ease",
    bgcolor: (theme: Theme) =>
      allowLan
        ? alpha(theme.palette.primary.main, 0.1)
        : alpha(theme.palette.divider, 0.06),
    border: (theme: Theme) =>
      `1px solid ${
        allowLan
          ? alpha(theme.palette.primary.main, 0.38)
          : alpha(theme.palette.divider, 0.16)
      }`,
  };

  return (
    <Box sx={{ ...cardSx, display: "flex", alignItems: "center", gap: 0.5 }}>
      <Tooltip title={tooltipTitle}>
        <Box
          role={canCopy ? "button" : undefined}
          tabIndex={canCopy ? 0 : undefined}
          onClick={() => {
            if (primaryValue) void handleCopy(primaryValue);
          }}
          onKeyDown={(event) => {
            if (!canCopy || !primaryValue) return;
            if (event.key === "Enter" || event.key === " ") {
              event.preventDefault();
              void handleCopy(primaryValue);
            }
          }}
          sx={{
            display: "flex",
            alignItems: "center",
            gap: 0.625,
            minWidth: 0,
            flex: 1,
            cursor: canCopy ? "pointer" : "default",
          }}
        >
          <Typography
            variant="body2"
            color={allowLan ? "primary.main" : "text.primary"}
            sx={{
              fontFamily: "monospace",
              fontVariantNumeric: "tabular-nums",
              fontSize: compact ? 12 : undefined,
              fontWeight: 600,
              whiteSpace: "nowrap",
              overflow: "hidden",
              textOverflow: "ellipsis",
              minWidth: 0,
              flex: 1,
            }}
          >
            {displayText}
          </Typography>
          {canCopy ? (
            primaryCopied ? (
              <CheckRounded
                sx={{ fontSize: 14, color: "success.main", flexShrink: 0 }}
              />
            ) : (
              <ContentCopyRounded
                sx={{
                  fontSize: 13,
                  color: allowLan ? "primary.main" : "text.secondary",
                  opacity: 0.85,
                  flexShrink: 0,
                }}
              />
            )
          ) : null}
        </Box>
      </Tooltip>
      {allowLan && onRefreshPort ? (
        <Tooltip title={t("proxies.page.tooltips.refreshLanPort")}>
          <span>
            <IconButton
              size="small"
              aria-label={t("proxies.page.tooltips.refreshLanPort")}
              disabled={refreshingPort}
              onClick={() => void handleRefreshPort()}
              sx={{
                p: 0.25,
                ...(refreshingPort && {
                  "@keyframes lanPortSpin": {
                    from: { transform: "rotate(0deg)" },
                    to: { transform: "rotate(360deg)" },
                  },
                  "& svg": { animation: "lanPortSpin 1s linear infinite" },
                }),
              }}
            >
              <SyncRounded sx={{ fontSize: 15 }} />
            </IconButton>
          </span>
        </Tooltip>
      ) : null}
    </Box>
  );
};
