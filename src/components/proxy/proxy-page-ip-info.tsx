import SyncRounded from "@mui/icons-material/SyncRounded";
import { alpha, Box, IconButton, Tooltip, Typography } from "@mui/material";
import type { Theme } from "@mui/material/styles";
import { useLockFn } from "ahooks";
import { useState } from "react";
import { useTranslation } from "react-i18next";

import { showNotice } from "@/services/notice-service";

interface Props {
  compact?: boolean;
  localIp?: string;
  /** 局域网连接已开启时高亮，并展示可复制的 ip:port */
  allowLan?: boolean;
  /** 对外监听端口（mixed / http / socks 等） */
  ports?: number[];
  /** 换成随机局域网端口；仅在 allow-lan 开启时显示按钮 */
  onRefreshPort?: () => Promise<void>;
}

const buildEndpoints = (localIp: string | undefined, ports: number[]): string[] => {
  if (!localIp || ports.length === 0) return [];
  return ports.map((port) => `${localIp}:${port}`);
};

export const ProxyPageIpInfo = ({
  compact = false,
  localIp,
  allowLan = false,
  ports = [],
  onRefreshPort,
}: Props) => {
  const { t } = useTranslation();
  const [refreshingPort, setRefreshingPort] = useState(false);
  const endpoints = allowLan ? buildEndpoints(localIp, ports) : [];
  const displayText =
    endpoints.length > 0 ? endpoints.join("  ") : (localIp ?? "—");
  const canCopy = endpoints.length > 0 || Boolean(localIp);
  const copyValue = endpoints[0] ?? localIp;

  const handleCopy = useLockFn(async (value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      showNotice.success("shared.feedback.notifications.common.copySuccess");
    } catch (err) {
      showNotice.error(
        "settings.sections.externalController.messages.copyFailed",
        err,
      );
    }
  });

  const cardSx = {
    ml: compact ? 0 : 0.5,
    px: 1,
    py: 0.5,
    borderRadius: "8px",
    minWidth: compact ? 0 : 160,
    width: compact ? "100%" : undefined,
    boxSizing: "border-box" as const,
    justifyContent: compact ? "space-between" : undefined,
    transition: "background-color 0.2s ease, border-color 0.2s ease",
    bgcolor: (theme: Theme) =>
      allowLan
        ? alpha(theme.palette.primary.main, 0.12)
        : alpha(theme.palette.divider, 0.06),
    border: (theme: Theme) =>
      `1px solid ${
        allowLan
          ? alpha(theme.palette.primary.main, 0.45)
          : alpha(theme.palette.divider, 0.14)
      }`,
  };

  const handleRefreshPort = useLockFn(async () => {
    if (!onRefreshPort) return;
    setRefreshingPort(true);
    try {
      await onRefreshPort();
    } finally {
      setRefreshingPort(false);
    }
  });

  const tooltipTitle = !canCopy
    ? t("proxies.page.labels.localIp")
    : allowLan && endpoints.length > 0
      ? t("proxies.page.tooltips.copyLanAddress")
      : t("proxies.page.tooltips.copyLocalIp");

  return (
    <Box sx={{ ...cardSx, display: "flex", alignItems: "center", gap: 0.5 }}>
      <Tooltip title={tooltipTitle}>
        <Box
          role={canCopy ? "button" : undefined}
          tabIndex={canCopy ? 0 : undefined}
          onClick={() => {
            if (copyValue) void handleCopy(copyValue);
          }}
          onKeyDown={(event) => {
            if (!canCopy || !copyValue) return;
            if (event.key === "Enter" || event.key === " ") {
              event.preventDefault();
              void handleCopy(copyValue);
            }
          }}
          sx={{
            display: "flex",
            alignItems: "center",
            gap: 0.75,
            cursor: canCopy ? "pointer" : "default",
          }}
        >
          <Typography
            variant="caption"
            color={allowLan ? "primary.main" : "text.secondary"}
            sx={{
              whiteSpace: "nowrap",
              flexShrink: 0,
              minWidth: compact ? undefined : 44,
              fontSize: compact ? 11 : undefined,
            }}
          >
            {compact
              ? t("proxies.page.labels.lanShort")
              : t("proxies.page.labels.localIp")}
          </Typography>
          {endpoints.length > 1 ? (
            <Box
              sx={{
                display: "flex",
                flexWrap: "wrap",
                alignItems: "center",
                gap: 0.75,
                minWidth: 0,
              }}
            >
              {endpoints.map((endpoint) => (
                <Typography
                  key={endpoint}
                  component="span"
                  variant="body2"
                  color="primary.main"
                  onClick={(event) => {
                    event.stopPropagation();
                    void handleCopy(endpoint);
                  }}
                  sx={{
                    fontFamily: "monospace",
                    fontVariantNumeric: "tabular-nums",
                    fontSize: compact ? 12 : undefined,
                    fontWeight: 600,
                    whiteSpace: "nowrap",
                    cursor: "pointer",
                    "&:hover": { textDecoration: "underline" },
                  }}
                >
                  {endpoint}
                </Typography>
              ))}
            </Box>
          ) : (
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
              }}
            >
              {displayText}
            </Typography>
          )}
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
              <SyncRounded fontSize="small" />
            </IconButton>
          </span>
        </Tooltip>
      ) : null}
    </Box>
  );
};
