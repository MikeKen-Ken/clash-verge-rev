import {
  alpha,
  Box,
  FormControlLabel,
  Switch,
  Typography,
} from "@mui/material";
import { useLockFn } from "ahooks";
import { useTranslation } from "react-i18next";

import { ProxyPageIpInfo } from "@/components/proxy/proxy-page-ip-info";
import { ProxySessionTraffic } from "@/components/proxy/proxy-session-traffic";
import { GuardState } from "@/components/setting/mods/guard-state";
import { resetConnectionTrafficSession } from "@/hooks/use-connection-data";
import { markProxyModeChanged } from "@/hooks/use-fallback-switch-notify";
import { useLanEndpoints } from "@/hooks/use-lan-endpoints";
import { useSystemState } from "@/hooks/use-system-state";
import { useVerge } from "@/hooks/use-verge";
import { showNotice } from "@/services/notice-service";

/** Compact bottom status card in the expanded Desktop sidebar (TUN toggle, live traffic, LAN endpoint). */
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

  const { enable_tun_mode } = verge ?? {};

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
