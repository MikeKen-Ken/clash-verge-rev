import CheckRounded from "@mui/icons-material/CheckRounded";
import ContentCopyRounded from "@mui/icons-material/ContentCopyRounded";
import LanRounded from "@mui/icons-material/LanRounded";
import ShieldRounded from "@mui/icons-material/ShieldRounded";
import SwapVertRounded from "@mui/icons-material/SwapVertRounded";
import {
  alpha,
  Box,
  Divider,
  IconButton,
  Popover,
  Tooltip,
  Typography,
} from "@mui/material";
import { useLockFn } from "ahooks";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router";

import { SidebarStatusPanel } from "@/components/layout/sidebar-status-panel";
import {
  computeNonDirectSessionTraffic,
  resetConnectionTrafficSession,
  useConnectionData,
} from "@/hooks/use-connection-data";
import { markProxyModeChanged } from "@/hooks/use-fallback-switch-notify";
import { useLanEndpoints } from "@/hooks/use-lan-endpoints";
import { useSystemState } from "@/hooks/use-system-state";
import { useVerge } from "@/hooks/use-verge";
import { showNotice } from "@/services/notice-service";
import { copyTextToClipboard } from "@/utils/clipboard";
import parseTraffic from "@/utils/parse-traffic";

/** Unified bottom status dock in the Desktop sidebar (control card when expanded, quick action dock + popover when collapsed). */
export const SidebarStatusCard = () => {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { verge, patchVerge, mutateVerge } = useVerge();
  const { isTunModeAvailable } = useSystemState();
  const {
    allowLan,
    preferredLanIpv4,
    lanListenPorts,
    primaryCopyValue,
    handleToggleAllowLan,
    handleRefreshLanPort,
  } = useLanEndpoints();
  const {
    response: { data: connections },
    sessionStartMs,
  } = useConnectionData();

  const [popoverAnchor, setPopoverAnchor] = useState<HTMLElement | null>(null);
  const [compactCopied, setCompactCopied] = useState(false);
  const compactCopiedTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (compactCopiedTimerRef.current !== null) {
        window.clearTimeout(compactCopiedTimerRef.current);
      }
    };
  }, []);

  const { enable_tun_mode, collapse_navbar: navCollapsed = false } =
    verge ?? {};
  const tunEnabled = Boolean(enable_tun_mode);

  const nonDirectTraffic = useMemo(
    () => computeNonDirectSessionTraffic(connections, sessionStartMs),
    [connections, sessionStartMs],
  );
  const [dlVal, dlUnit] = useMemo(
    () => parseTraffic(nonDirectTraffic.download),
    [nonDirectTraffic.download],
  );
  const [ulVal, ulUnit] = useMemo(
    () => parseTraffic(nonDirectTraffic.upload),
    [nonDirectTraffic.upload],
  );
  const activeConnCount = connections?.activeConnections?.length ?? 0;

  const handleTunToggle = useLockFn(async (value: boolean) => {
    if (!isTunModeAvailable) {
      showNotice.error(
        t("settings.sections.proxyControl.tooltips.tunUnavailable"),
      );
      return;
    }
    if (value) markProxyModeChanged();
    resetConnectionTrafficSession();
    mutateVerge({ ...verge, enable_tun_mode: value }, false);
    await patchVerge({ enable_tun_mode: value });
  });

  const handleQuickCopyIp = useLockFn(async () => {
    if (!primaryCopyValue) {
      showNotice.error("proxies.page.labels.lanAccessNoIp");
      return;
    }
    try {
      await copyTextToClipboard(primaryCopyValue);
      setCompactCopied(true);
      if (compactCopiedTimerRef.current !== null) {
        window.clearTimeout(compactCopiedTimerRef.current);
      }
      compactCopiedTimerRef.current = window.setTimeout(() => {
        setCompactCopied(false);
      }, 1600);
      showNotice.success("shared.feedback.notifications.common.copySuccess");
    } catch (err) {
      showNotice.error(
        "settings.sections.externalController.messages.copyFailed",
        err,
      );
    }
  });

  const handleOpenConnections = () => {
    setPopoverAnchor(null);
    navigate("/connections");
  };

  if (navCollapsed) {
    const popoverOpen = Boolean(popoverAnchor);
    const lanDisplay = primaryCopyValue ?? "—";

    const tunTooltip = (
      <Box
        sx={{ display: "flex", flexDirection: "column", gap: 0.25, py: 0.25 }}
      >
        <Typography variant="caption" fontWeight={700}>
          {t("settings.sections.system.toggles.tunMode")}:{" "}
          {!isTunModeAvailable
            ? t("proxies.page.statusCard.adminRequiredShort")
            : tunEnabled
              ? t("proxies.page.statusCard.on")
              : t("proxies.page.statusCard.off")}
        </Typography>
        <Typography variant="caption">
          ↓ {dlVal} {dlUnit} · ↑ {ulVal} {ulUnit}
        </Typography>
      </Box>
    );

    const ipTooltip = (
      <Box
        sx={{ display: "flex", flexDirection: "column", gap: 0.25, py: 0.25 }}
      >
        <Typography variant="caption" fontWeight={700}>
          {t("proxies.page.labels.lanShort")}:{" "}
          {allowLan
            ? t("proxies.page.statusCard.on")
            : t("proxies.page.statusCard.off")}
        </Typography>
        <Typography
          variant="caption"
          sx={{ fontFamily: "monospace", fontWeight: 600 }}
        >
          {lanDisplay}
        </Typography>
        {primaryCopyValue ? (
          <Typography variant="caption" sx={{ opacity: 0.8 }}>
            {compactCopied
              ? t("proxies.page.statusCard.copied")
              : allowLan
                ? t("proxies.page.tooltips.copyLanAddress")
                : t("proxies.page.tooltips.copyLocalIp")}
          </Typography>
        ) : null}
      </Box>
    );

    const panelTooltip = (
      <Box
        sx={{ display: "flex", flexDirection: "column", gap: 0.25, py: 0.25 }}
      >
        <Typography variant="caption" fontWeight={700}>
          {t("proxies.page.statusCard.openStatusPanel")}
        </Typography>
        <Typography variant="caption">
          ↓ {dlVal} {dlUnit} · ↑ {ulVal} {ulUnit}
        </Typography>
        <Typography variant="caption">
          {t("proxies.page.statusCard.connectionsCount", {
            count: activeConnCount,
          })}
        </Typography>
      </Box>
    );

    return (
      <Box
        className="sidebar-status-card sidebar-status-card--compact"
        sx={{
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          gap: 0.75,
          mt: 0.75,
          mb: 0.5,
          px: 1,
        }}
      >
        <Divider sx={{ width: 32, opacity: 0.6, mb: 0.25 }} />

        {/* 1. TUN quick toggle */}
        <Tooltip title={tunTooltip} placement="right" arrow>
          <span>
            <IconButton
              size="small"
              aria-label={t("settings.sections.system.toggles.tunMode")}
              onClick={() => void handleTunToggle(!tunEnabled)}
              sx={(theme) => ({
                width: 44,
                height: 38,
                borderRadius: "10px",
                position: "relative",
                color: !isTunModeAvailable
                  ? theme.palette.error.main
                  : tunEnabled
                    ? theme.palette.primary.main
                    : theme.palette.text.secondary,
                bgcolor: tunEnabled
                  ? alpha(theme.palette.primary.main, 0.14)
                  : theme.palette.mode === "dark"
                    ? alpha("#FFFFFF", 0.04)
                    : alpha("#0F172A", 0.04),
                border: `1px solid ${
                  tunEnabled
                    ? alpha(theme.palette.primary.main, 0.4)
                    : theme.palette.divider
                }`,
              })}
            >
              <ShieldRounded sx={{ fontSize: 18 }} />
              <Box
                component="span"
                sx={(theme) => ({
                  position: "absolute",
                  top: 5,
                  right: 5,
                  width: 6,
                  height: 6,
                  borderRadius: "50%",
                  bgcolor: !isTunModeAvailable
                    ? theme.palette.error.main
                    : tunEnabled
                      ? theme.palette.success.main
                      : alpha(theme.palette.text.secondary, 0.4),
                })}
              />
            </IconButton>
          </span>
        </Tooltip>

        {/* 2. One-click copy IP / LAN address */}
        <Tooltip title={ipTooltip} placement="right" arrow>
          <span>
            <IconButton
              size="small"
              aria-label={
                allowLan
                  ? t("proxies.page.tooltips.copyLanAddress")
                  : t("proxies.page.tooltips.copyLocalIp")
              }
              disabled={!primaryCopyValue}
              onClick={() => void handleQuickCopyIp()}
              sx={(theme) => ({
                width: 44,
                height: 38,
                borderRadius: "10px",
                position: "relative",
                color: compactCopied
                  ? theme.palette.success.main
                  : allowLan
                    ? theme.palette.primary.main
                    : theme.palette.text.secondary,
                bgcolor: compactCopied
                  ? alpha(theme.palette.success.main, 0.14)
                  : allowLan
                    ? alpha(theme.palette.primary.main, 0.14)
                    : theme.palette.mode === "dark"
                      ? alpha("#FFFFFF", 0.04)
                      : alpha("#0F172A", 0.04),
                border: `1px solid ${
                  compactCopied
                    ? alpha(theme.palette.success.main, 0.45)
                    : allowLan
                      ? alpha(theme.palette.primary.main, 0.4)
                      : theme.palette.divider
                }`,
              })}
            >
              {compactCopied ? (
                <CheckRounded sx={{ fontSize: 18 }} />
              ) : allowLan ? (
                <LanRounded sx={{ fontSize: 18 }} />
              ) : (
                <ContentCopyRounded sx={{ fontSize: 16 }} />
              )}
            </IconButton>
          </span>
        </Tooltip>

        {/* 3. Open full status & LAN controls popover */}
        <Tooltip title={panelTooltip} placement="right" arrow>
          <IconButton
            size="small"
            aria-label={t("proxies.page.statusCard.openStatusPanel")}
            aria-haspopup="true"
            aria-expanded={popoverOpen ? "true" : undefined}
            onClick={(event) => setPopoverAnchor(event.currentTarget)}
            sx={(theme) => ({
              width: 44,
              height: 34,
              borderRadius: "10px",
              gap: 0.25,
              color: popoverOpen
                ? theme.palette.primary.main
                : theme.palette.text.secondary,
              bgcolor: popoverOpen
                ? alpha(theme.palette.primary.main, 0.14)
                : theme.palette.mode === "dark"
                  ? alpha("#FFFFFF", 0.03)
                  : alpha("#0F172A", 0.03),
              border: `1px solid ${
                popoverOpen
                  ? alpha(theme.palette.primary.main, 0.4)
                  : theme.palette.divider
              }`,
            })}
          >
            <SwapVertRounded sx={{ fontSize: 15 }} />
            {activeConnCount > 0 ? (
              <Typography
                component="span"
                sx={{
                  fontFamily: "monospace",
                  fontSize: 10,
                  fontWeight: 700,
                  lineHeight: 1,
                }}
              >
                {activeConnCount > 99 ? "99+" : activeConnCount}
              </Typography>
            ) : null}
          </IconButton>
        </Tooltip>

        <Popover
          open={popoverOpen}
          anchorEl={popoverAnchor}
          onClose={() => setPopoverAnchor(null)}
          anchorOrigin={{ vertical: "bottom", horizontal: "right" }}
          transformOrigin={{ vertical: "bottom", horizontal: "left" }}
          slotProps={{
            paper: {
              sx: {
                ml: 1,
                width: 236,
                borderRadius: "12px",
                overflow: "hidden",
              },
            },
          }}
        >
          <SidebarStatusPanel
            inPopover
            tunEnabled={tunEnabled}
            isTunModeAvailable={isTunModeAvailable}
            onTunToggle={handleTunToggle}
            dlVal={dlVal}
            dlUnit={dlUnit}
            ulVal={ulVal}
            ulUnit={ulUnit}
            activeConnCount={activeConnCount}
            onOpenConnections={handleOpenConnections}
            allowLan={allowLan}
            preferredLanIpv4={preferredLanIpv4}
            lanListenPorts={lanListenPorts}
            onToggleAllowLan={handleToggleAllowLan}
            onRefreshLanPort={handleRefreshLanPort}
          />
        </Popover>
      </Box>
    );
  }

  return (
    <Box
      className="sidebar-status-card"
      sx={{
        mx: 1.5,
        mt: 1,
      }}
    >
      <SidebarStatusPanel
        tunEnabled={tunEnabled}
        isTunModeAvailable={isTunModeAvailable}
        onTunToggle={handleTunToggle}
        dlVal={dlVal}
        dlUnit={dlUnit}
        ulVal={ulVal}
        ulUnit={ulUnit}
        activeConnCount={activeConnCount}
        onOpenConnections={handleOpenConnections}
        allowLan={allowLan}
        preferredLanIpv4={preferredLanIpv4}
        lanListenPorts={lanListenPorts}
        onToggleAllowLan={handleToggleAllowLan}
        onRefreshLanPort={handleRefreshLanPort}
      />
    </Box>
  );
};
