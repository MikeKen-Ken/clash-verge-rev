import BuildRounded from "@mui/icons-material/BuildRounded";
import DeleteForeverRounded from "@mui/icons-material/DeleteForeverRounded";
import DnsRounded from "@mui/icons-material/DnsRounded";
import ReplayRounded from "@mui/icons-material/ReplayRounded";
import SystemUpdateAltRounded from "@mui/icons-material/SystemUpdateAltRounded";
import TuneRounded from "@mui/icons-material/TuneRounded";
import {
  Box,
  Button,
  Divider,
  FormControl,
  IconButton,
  MenuItem,
  Popover,
  Select,
  Switch,
  Tooltip,
  Typography,
} from "@mui/material";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import { ProxyPageIpInfo } from "@/components/proxy/proxy-page-ip-info";
import { GuardState } from "@/components/setting/mods/guard-state";
import { DELAY_CHECK_CONCURRENCY_PRESETS } from "@/services/delay";

interface Props {
  allowLan: boolean;
  onAllowLanChange: (checked: boolean) => Promise<void>;
  localIp?: string;
  lanPorts?: number[];
  onRefreshLanPort?: () => Promise<void>;
  strictRoute: boolean;
  onStrictRouteChange: (checked: boolean) => Promise<void>;
  proxyAdsBlock: boolean;
  onProxyAdsBlockToggle: (checked: boolean) => void;
  onProxyAdsBlockGuard: (checked: boolean) => Promise<void>;
  healthCheckTimeout: number | undefined;
  healthCheckPresets: readonly number[];
  onHealthCheckTimeoutChange: (raw: string) => void;
  healthCheckConcurrency: number;
  onDelayConcurrencyChange: (value: number) => void;
  isServiceOk: boolean;
  onInstallService: () => void;
  onReinstallService: () => void;
  onUninstallService: () => void;
  onFlushFakeIp: () => void;
  isWindows: boolean;
  onOpenFirewall: () => void;
  onOpenSystemProxy: () => void;
  checkingUpdate: boolean;
  onCheckUpdate: () => void;
}

/** Secondary network, health-check, service, and OS utility tools grouped in a clean header popover. */
export const ProxyToolsPopover = ({
  allowLan,
  onAllowLanChange,
  localIp,
  lanPorts,
  onRefreshLanPort,
  strictRoute,
  onStrictRouteChange,
  proxyAdsBlock,
  onProxyAdsBlockToggle,
  onProxyAdsBlockGuard,
  healthCheckTimeout,
  healthCheckPresets,
  onHealthCheckTimeoutChange,
  healthCheckConcurrency,
  onDelayConcurrencyChange,
  isServiceOk,
  onInstallService,
  onReinstallService,
  onUninstallService,
  onFlushFakeIp,
  isWindows,
  onOpenFirewall,
  onOpenSystemProxy,
  checkingUpdate,
  onCheckUpdate,
}: Props) => {
  const { t } = useTranslation();
  const [anchorEl, setAnchorEl] = useState<HTMLElement | null>(null);
  const [confirmUninstall, setConfirmUninstall] = useState(false);
  const open = Boolean(anchorEl);

  useEffect(() => {
    if (!confirmUninstall) return;
    const timer = window.setTimeout(() => setConfirmUninstall(false), 3500);
    return () => window.clearTimeout(timer);
  }, [confirmUninstall]);

  const handleClose = () => {
    setConfirmUninstall(false);
    setAnchorEl(null);
  };

  const timeoutValue =
    healthCheckTimeout != null &&
    healthCheckPresets.includes(healthCheckTimeout)
      ? String(healthCheckTimeout)
      : "";

  return (
    <>
      <Tooltip title={t("proxies.page.tooltips.networkTools")}>
        <IconButton
          size="small"
          aria-label={t("proxies.page.tooltips.networkTools")}
          aria-haspopup="true"
          aria-expanded={open ? "true" : undefined}
          onClick={(e) => setAnchorEl(e.currentTarget)}
          sx={(theme) => ({
            position: "relative",
            borderRadius: "8px",
            border: `1px solid ${
              open ? theme.palette.primary.main : theme.palette.divider
            }`,
            bgcolor: open ? `${theme.palette.primary.main}14` : "transparent",
          })}
        >
          <TuneRounded fontSize="small" />
          {allowLan && (
            <Box
              component="span"
              sx={(theme) => ({
                position: "absolute",
                top: 3,
                right: 3,
                width: 6,
                height: 6,
                borderRadius: "50%",
                bgcolor: theme.palette.primary.main,
              })}
            />
          )}
        </IconButton>
      </Tooltip>

      <Popover
        open={open}
        anchorEl={anchorEl}
        onClose={handleClose}
        anchorOrigin={{ vertical: "bottom", horizontal: "right" }}
        transformOrigin={{ vertical: "top", horizontal: "right" }}
        slotProps={{
          paper: {
            sx: {
              mt: 1,
              width: 300,
              p: 1.75,
              borderRadius: "12px",
              display: "flex",
              flexDirection: "column",
              gap: 1.5,
            },
          },
        }}
      >
        <Box sx={{ display: "flex", flexDirection: "column", gap: 0.75 }}>
          <Typography variant="caption" color="text.secondary" fontWeight={600}>
            {t("proxies.page.tools.networkToggles")}
          </Typography>
          <Box
            sx={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
            }}
          >
            <Typography variant="body2">
              {t("settings.sections.clash.form.fields.allowLan")}
            </Typography>
            <GuardState
              value={allowLan}
              valueProps="checked"
              onFormat={(_, v) => v}
              onGuard={onAllowLanChange}
            >
              <Switch size="small" />
            </GuardState>
          </Box>
          {allowLan ? (
            <ProxyPageIpInfo
              compact
              localIp={localIp}
              allowLan={allowLan}
              ports={lanPorts}
              onRefreshPort={onRefreshLanPort}
            />
          ) : null}
          <Box
            sx={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
            }}
          >
            <Typography variant="body2">
              {t("settings.modals.tun.fields.strictRoute")}
            </Typography>
            <GuardState
              value={strictRoute}
              valueProps="checked"
              onFormat={(_, v) => v}
              onGuard={onStrictRouteChange}
            >
              <Switch size="small" />
            </GuardState>
          </Box>
          <Box
            sx={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
            }}
          >
            <Typography variant="body2">
              {t("proxies.page.labels.blockAds")}
            </Typography>
            <GuardState
              value={proxyAdsBlock}
              valueProps="checked"
              onFormat={(_, checked) => checked}
              onChange={onProxyAdsBlockToggle}
              onGuard={onProxyAdsBlockGuard}
            >
              <Switch size="small" />
            </GuardState>
          </Box>
        </Box>

        <Divider />

        <Box>
          <Typography
            variant="caption"
            color="text.secondary"
            fontWeight={600}
            sx={{ display: "block", mb: 1 }}
          >
            {t("proxies.page.tools.healthCheckSection")}
          </Typography>
          <Box sx={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 1 }}>
            <FormControl size="small" fullWidth>
              <Select
                value={timeoutValue}
                displayEmpty
                onChange={(e) =>
                  onHealthCheckTimeoutChange(String(e.target.value))
                }
                sx={{ height: 32 }}
                renderValue={(v) => (v === "" ? "—" : `${v} ms`)}
              >
                <MenuItem value="">
                  <em>—</em>
                </MenuItem>
                {healthCheckPresets.map((n) => (
                  <MenuItem key={n} value={String(n)}>
                    {n} ms
                  </MenuItem>
                ))}
              </Select>
            </FormControl>
            <FormControl size="small" fullWidth>
              <Select
                value={healthCheckConcurrency}
                onChange={(e) =>
                  onDelayConcurrencyChange(Number(e.target.value))
                }
                sx={{ height: 32 }}
              >
                {DELAY_CHECK_CONCURRENCY_PRESETS.map((n) => (
                  <MenuItem key={n} value={n}>
                    {t("proxies.page.tools.threads", { count: n })}
                  </MenuItem>
                ))}
              </Select>
            </FormControl>
          </Box>
        </Box>

        <Divider />

        <Box sx={{ display: "flex", flexDirection: "column", gap: 0.75 }}>
          <Typography variant="caption" color="text.secondary" fontWeight={600}>
            {t("proxies.page.tools.coreAndDns")}
          </Typography>
          <Button
            size="small"
            variant="outlined"
            startIcon={<DnsRounded fontSize="small" />}
            onClick={() => {
              onFlushFakeIp();
              handleClose();
            }}
            sx={{ justifyContent: "flex-start", borderRadius: "8px" }}
          >
            {t("proxies.page.tooltips.flushFakeIp")}
          </Button>
          {!isServiceOk && (
            <Button
              size="small"
              variant="outlined"
              startIcon={<BuildRounded fontSize="small" />}
              onClick={() => {
                onInstallService();
                handleClose();
              }}
              sx={{ justifyContent: "flex-start", borderRadius: "8px" }}
            >
              {t("proxies.page.tools.installService")}
            </Button>
          )}
          <Box sx={{ display: "flex", gap: 0.75 }}>
            <Button
              size="small"
              variant="outlined"
              fullWidth
              startIcon={<ReplayRounded fontSize="small" />}
              onClick={() => {
                onReinstallService();
                handleClose();
              }}
              sx={{ borderRadius: "8px" }}
            >
              {t("proxies.page.tools.reinstallService")}
            </Button>
            <Button
              size="small"
              variant={confirmUninstall ? "contained" : "outlined"}
              color="error"
              fullWidth
              disabled={!isServiceOk}
              startIcon={<DeleteForeverRounded fontSize="small" />}
              onClick={() => {
                if (!confirmUninstall) {
                  setConfirmUninstall(true);
                  return;
                }
                onUninstallService();
                handleClose();
              }}
              sx={{ borderRadius: "8px" }}
            >
              {confirmUninstall
                ? t("proxies.page.tools.confirmUninstall")
                : t("proxies.page.tools.uninstallService")}
            </Button>
          </Box>
        </Box>

        <Divider />

        <Box sx={{ display: "flex", flexDirection: "column", gap: 0.75 }}>
          <Typography variant="caption" color="text.secondary" fontWeight={600}>
            {t("proxies.page.tools.systemSection")}
          </Typography>
          {isWindows && (
            <Box sx={{ display: "flex", gap: 0.75 }}>
              <Button
                size="small"
                variant="outlined"
                fullWidth
                onClick={() => {
                  onOpenFirewall();
                  handleClose();
                }}
                sx={{ borderRadius: "8px" }}
              >
                {t("proxies.page.tools.firewall")}
              </Button>
              <Button
                size="small"
                variant="outlined"
                fullWidth
                onClick={() => {
                  onOpenSystemProxy();
                  handleClose();
                }}
                sx={{ borderRadius: "8px" }}
              >
                {t("proxies.page.tools.systemProxy")}
              </Button>
            </Box>
          )}
          <Button
            size="small"
            variant="outlined"
            disabled={checkingUpdate}
            startIcon={<SystemUpdateAltRounded fontSize="small" />}
            onClick={() => {
              onCheckUpdate();
              handleClose();
            }}
            sx={{ justifyContent: "flex-start", borderRadius: "8px" }}
          >
            {t("proxies.page.tools.checkForUpdates")}
          </Button>
        </Box>
      </Popover>
    </>
  );
};
