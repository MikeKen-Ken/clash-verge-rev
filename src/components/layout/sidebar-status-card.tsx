import ShieldRounded from "@mui/icons-material/ShieldRounded";
import {
  alpha,
  Box,
  FormControlLabel,
  IconButton,
  Switch,
  Tooltip,
  Typography,
} from "@mui/material";
import { useLockFn } from "ahooks";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";

import { ProxyPageIpInfo } from "@/components/proxy/proxy-page-ip-info";
import { ProxySessionTraffic } from "@/components/proxy/proxy-session-traffic";
import { GuardState } from "@/components/setting/mods/guard-state";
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
import parseTraffic from "@/utils/parse-traffic";

/** Compact bottom status card in the Desktop sidebar (full card when expanded, status pill when collapsed). */
export const SidebarStatusCard = () => {
  const { t } = useTranslation();
  const { verge, patchVerge, mutateVerge } = useVerge();
  const { isTunModeAvailable } = useSystemState();
  const {
    allowLan,
    preferredLanIpv4,
    lanListenPorts,
    handleRefreshLanPort,
  } = useLanEndpoints();
  const {
    response: { data: connections },
    sessionStartMs,
  } = useConnectionData();

  const { enable_tun_mode, collapse_navbar: navCollapsed = false } =
    verge ?? {};

  const nonDirectTraffic = useMemo(
    () => computeNonDirectSessionTraffic(connections, sessionStartMs),
    [connections, sessionStartMs],
  );
  const [dlVal, dlUnit] = parseTraffic(nonDirectTraffic.download);
  const [ulVal, ulUnit] = parseTraffic(nonDirectTraffic.upload);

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

  if (navCollapsed) {
    const tunEnabled = Boolean(enable_tun_mode);
    const lanText =
      allowLan && preferredLanIpv4 && lanListenPorts.length > 0
        ? `${preferredLanIpv4}:${lanListenPorts[0]}`
        : preferredLanIpv4 || "—";
    const tooltipContent = (
      <Box sx={{ display: "flex", flexDirection: "column", gap: 0.25, py: 0.25 }}>
        <Typography variant="caption" fontWeight={700}>
          {t("settings.sections.system.toggles.tunMode")}:{" "}
          {!isTunModeAvailable
            ? t("settings.sections.proxyControl.fields.tunModeRequiresAdmin")
            : tunEnabled
              ? "ON"
              : "OFF"}
        </Typography>
        <Typography variant="caption">
          ↓ {dlVal} {dlUnit} · ↑ {ulVal} {ulUnit}
        </Typography>
        <Typography variant="caption">
          {t("proxies.page.labels.lanShort")}: {lanText}
        </Typography>
      </Box>
    );

    return (
      <Box
        className="sidebar-status-card sidebar-status-card--compact"
        sx={{
          display: "flex",
          justifyContent: "center",
          mt: 1,
          mb: 0.5,
        }}
      >
        <Tooltip title={tooltipContent} placement="right" arrow>
          <span>
            <IconButton
              size="small"
              aria-label={t("settings.sections.system.toggles.tunMode")}
              onClick={() => void handleTunToggle(!tunEnabled)}
              sx={(theme) => ({
                width: 44,
                height: 44,
                borderRadius: "12px",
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
              <ShieldRounded fontSize="small" />
            </IconButton>
          </span>
        </Tooltip>
      </Box>
    );
  }

  return (
    <Box
      className="sidebar-status-card"
      sx={(theme) => ({
        mx: 1.5,
        mt: 1,
        p: 1.25,
        borderRadius: "12px",
        display: "flex",
        flexDirection: "column",
        gap: 1,
        bgcolor:
          theme.palette.mode === "dark"
            ? alpha("#FFFFFF", 0.04)
            : alpha("#0F172A", 0.03),
        border: `1px solid ${
          theme.palette.mode === "dark"
            ? "rgba(255, 255, 255, 0.08)"
            : "rgba(15, 23, 42, 0.08)"
        }`,
      })}
    >
      <FormControlLabel
        sx={{
          mx: 0,
          width: "100%",
          justifyContent: "space-between",
          "& .MuiFormControlLabel-label": { flex: 1, minWidth: 0 },
        }}
        labelPlacement="start"
        control={
          <GuardState
            value={enable_tun_mode ?? false}
            valueProps="checked"
            onFormat={(_, v) => v}
            onGuard={handleTunToggle}
          >
            <Switch size="small" disabled={!isTunModeAvailable} />
          </GuardState>
        }
        label={
          <Box sx={{ display: "flex", alignItems: "center", gap: 0.5, minWidth: 0 }}>
            <Typography variant="body2" fontWeight={600} noWrap>
              {t("settings.sections.system.toggles.tunMode")}
            </Typography>
            {!isTunModeAvailable && (
              <Typography
                variant="caption"
                color="error.main"
                sx={{ fontSize: 10 }}
                noWrap
              >
                {t("settings.sections.proxyControl.fields.tunModeRequiresAdmin")}
              </Typography>
            )}
          </Box>
        }
      />
      <ProxySessionTraffic compact />
      <ProxyPageIpInfo
        compact
        localIp={preferredLanIpv4}
        allowLan={allowLan}
        ports={lanListenPorts}
        onRefreshPort={handleRefreshLanPort}
      />
    </Box>
  );
};
