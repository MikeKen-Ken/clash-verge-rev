import ArrowDownwardRounded from "@mui/icons-material/ArrowDownwardRounded";
import ArrowUpwardRounded from "@mui/icons-material/ArrowUpwardRounded";
import ShieldRounded from "@mui/icons-material/ShieldRounded";
import {
  alpha,
  Box,
  Divider,
  Switch,
  Tooltip,
  Typography,
} from "@mui/material";
import { memo } from "react";
import { useTranslation } from "react-i18next";

import { ProxyPageIpInfo } from "@/components/proxy/proxy-page-ip-info";
import { GuardState } from "@/components/setting/mods/guard-state";

export interface StatusPanelProps {
  tunEnabled: boolean;
  isTunModeAvailable: boolean;
  onTunToggle: (value: boolean) => Promise<void>;
  dlVal: string;
  dlUnit: string;
  ulVal: string;
  ulUnit: string;
  activeConnCount: number;
  onOpenConnections: () => void;
  allowLan: boolean;
  preferredLanIpv4: string | undefined;
  lanListenPorts: number[];
  onToggleAllowLan: (enabled: boolean) => Promise<void>;
  onRefreshLanPort: () => Promise<void>;
  inPopover?: boolean;
}

/** Shared status control body rendered in the expanded sidebar and the collapsed-sidebar popover. */
const SidebarStatusPanelInner = ({
  tunEnabled,
  isTunModeAvailable,
  onTunToggle,
  dlVal,
  dlUnit,
  ulVal,
  ulUnit,
  activeConnCount,
  onOpenConnections,
  allowLan,
  preferredLanIpv4,
  lanListenPorts,
  onToggleAllowLan,
  onRefreshLanPort,
  inPopover = false,
}: StatusPanelProps) => {
  const { t } = useTranslation();

  const tunSubLabel = !isTunModeAvailable
    ? t("proxies.page.statusCard.adminRequiredShort")
    : tunEnabled
      ? t("proxies.page.statusCard.activeWithConns", { count: activeConnCount })
      : t("proxies.page.statusCard.offWithConns", { count: activeConnCount });

  return (
    <Box
      sx={(theme) => ({
        borderRadius: "12px",
        overflow: "hidden",
        display: "flex",
        flexDirection: "column",
        bgcolor: inPopover
          ? theme.palette.background.paper
          : theme.palette.mode === "dark"
            ? alpha("#FFFFFF", 0.035)
            : alpha("#0F172A", 0.025),
        border: inPopover
          ? "none"
          : `1px solid ${
              theme.palette.mode === "dark"
                ? "rgba(255, 255, 255, 0.08)"
                : "rgba(15, 23, 42, 0.08)"
            }`,
      })}
    >
      {/* TUN control header */}
      <Box
        sx={{
          px: 1.25,
          py: 1,
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 1,
        }}
      >
        <Box
          sx={{ display: "flex", alignItems: "center", gap: 1, minWidth: 0 }}
        >
          <Box
            sx={(theme) => ({
              width: 28,
              height: 28,
              borderRadius: "8px",
              flexShrink: 0,
              position: "relative",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              color: !isTunModeAvailable
                ? theme.palette.error.main
                : tunEnabled
                  ? theme.palette.primary.main
                  : theme.palette.text.secondary,
              bgcolor: !isTunModeAvailable
                ? alpha(theme.palette.error.main, 0.12)
                : tunEnabled
                  ? alpha(theme.palette.primary.main, 0.14)
                  : alpha(theme.palette.text.secondary, 0.1),
            })}
          >
            <ShieldRounded sx={{ fontSize: 16 }} />
            <Box
              component="span"
              sx={(theme) => ({
                position: "absolute",
                top: -2,
                right: -2,
                width: 7,
                height: 7,
                borderRadius: "50%",
                border: `1.5px solid ${theme.palette.background.paper}`,
                bgcolor: !isTunModeAvailable
                  ? theme.palette.error.main
                  : tunEnabled
                    ? theme.palette.success.main
                    : alpha(theme.palette.text.secondary, 0.4),
              })}
            />
          </Box>
          <Box sx={{ minWidth: 0 }}>
            <Typography
              variant="body2"
              fontWeight={600}
              sx={{ fontSize: 12.5, lineHeight: 1.25 }}
              noWrap
            >
              {t("settings.sections.system.toggles.tunMode")}
            </Typography>
            <Tooltip
              title={
                !isTunModeAvailable
                  ? t("settings.sections.proxyControl.tooltips.tunUnavailable")
                  : ""
              }
            >
              <Typography
                variant="caption"
                color={!isTunModeAvailable ? "error.main" : "text.secondary"}
                sx={{ display: "block", fontSize: 10.5, lineHeight: 1.3 }}
                noWrap
              >
                {tunSubLabel}
              </Typography>
            </Tooltip>
          </Box>
        </Box>
        <GuardState
          value={tunEnabled}
          valueProps="checked"
          onFormat={(_, v) => v}
          onGuard={onTunToggle}
        >
          <Switch size="small" disabled={!isTunModeAvailable} />
        </GuardState>
      </Box>

      <Divider sx={{ opacity: 0.55 }} />

      {/* Interactive session traffic strip */}
      <Tooltip
        title={`${t("proxies.page.tooltips.tunnelTraffic")} · ${t("proxies.page.statusCard.openConnections")}`}
        placement="top"
      >
        <Box
          role="button"
          tabIndex={0}
          onClick={onOpenConnections}
          onKeyDown={(event) => {
            if (event.key === "Enter" || event.key === " ") {
              event.preventDefault();
              onOpenConnections();
            }
          }}
          sx={(theme) => ({
            px: 1.25,
            py: 0.75,
            display: "grid",
            gridTemplateColumns: "1fr 1fr",
            gap: 0.75,
            cursor: "pointer",
            transition: "background-color 0.16s ease",
            "&:hover": {
              bgcolor:
                theme.palette.mode === "dark"
                  ? alpha("#FFFFFF", 0.04)
                  : alpha("#0F172A", 0.035),
            },
          })}
        >
          <Box
            sx={{
              display: "flex",
              alignItems: "center",
              gap: 0.375,
              minWidth: 0,
            }}
          >
            <ArrowDownwardRounded
              sx={{ fontSize: 13, color: "primary.main", flexShrink: 0 }}
            />
            <Typography
              variant="caption"
              color="text.primary"
              sx={{
                fontFamily: "monospace",
                fontVariantNumeric: "tabular-nums",
                fontWeight: 600,
                fontSize: 11.5,
                whiteSpace: "nowrap",
                overflow: "hidden",
                textOverflow: "ellipsis",
              }}
            >
              {dlVal} {dlUnit}
            </Typography>
          </Box>
          <Box
            sx={{
              display: "flex",
              alignItems: "center",
              justifyContent: "flex-end",
              gap: 0.375,
              minWidth: 0,
            }}
          >
            <ArrowUpwardRounded
              sx={{ fontSize: 13, color: "secondary.main", flexShrink: 0 }}
            />
            <Typography
              variant="caption"
              color="text.primary"
              sx={{
                fontFamily: "monospace",
                fontVariantNumeric: "tabular-nums",
                fontWeight: 600,
                fontSize: 11.5,
                whiteSpace: "nowrap",
                overflow: "hidden",
                textOverflow: "ellipsis",
              }}
            >
              {ulVal} {ulUnit}
            </Typography>
          </Box>
        </Box>
      </Tooltip>

      <Divider sx={{ opacity: 0.55 }} />

      {/* Integrated LAN & 1-click Copy IP section */}
      <ProxyPageIpInfo
        embedded
        compact
        localIp={preferredLanIpv4}
        allowLan={allowLan}
        ports={lanListenPorts}
        onToggleAllowLan={onToggleAllowLan}
        onRefreshPort={onRefreshLanPort}
      />
    </Box>
  );
};

export const SidebarStatusPanel = memo(SidebarStatusPanelInner);
