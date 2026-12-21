import DnsRounded from "@mui/icons-material/DnsRounded";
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
import { useState } from "react";
import { useTranslation } from "react-i18next";

import { TooltipIcon } from "@/components/base";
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
  onFlushFakeIp: () => void;
  checkingUpdate: boolean;
  hasUpdate?: boolean;
  onCheckUpdate: () => void;
}

/** Secondary network, health-check, DNS, and update tools grouped in a clean header popover. */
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
  onFlushFakeIp,
  checkingUpdate,
  hasUpdate = false,
  onCheckUpdate,
}: Props) => {
  const { t } = useTranslation();
  const [anchorEl, setAnchorEl] = useState<HTMLElement | null>(null);
  const open = Boolean(anchorEl);

  const handleClose = () => {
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
          {(hasUpdate || allowLan) && (
            <Box
              component="span"
              sx={(theme) => ({
                position: "absolute",
                top: 3,
                right: 3,
                width: 6,
                height: 6,
                borderRadius: "50%",
                bgcolor: hasUpdate
                  ? theme.palette.error.main
                  : theme.palette.primary.main,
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
            <Box sx={{ display: "flex", alignItems: "center", gap: 0.5 }}>
              <Typography variant="body2">
                {t("settings.modals.tun.fields.strictRoute")}
              </Typography>
              <TooltipIcon
                title={t("settings.modals.tun.tooltips.strictRoute")}
                sx={{ opacity: "0.7" }}
              />
            </Box>
            <GuardState
              value={strictRoute}
              valueProps="checked"
              onFormat={(_, v) => v}
              onGuard={onStrictRouteChange}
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
                renderValue={(v) =>
                  v === ""
                    ? `${t("proxies.page.tools.timeoutLabel")} ${t("proxies.page.tools.timeoutDefault")}`
                    : `${t("proxies.page.tools.timeoutLabel")} ${v} ms`
                }
              >
                <MenuItem value="">
                  <em>{t("proxies.page.tools.timeoutDefault")}</em>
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
            {t("proxies.page.tools.maintenanceSection")}
          </Typography>
          <Button
            size="small"
            variant="outlined"
            fullWidth
            startIcon={<DnsRounded fontSize="small" />}
            onClick={() => {
              onFlushFakeIp();
              handleClose();
            }}
            sx={{ justifyContent: "center", borderRadius: "8px" }}
          >
            {t("proxies.page.tooltips.flushFakeIp")}
          </Button>
          <Button
            size="small"
            variant="outlined"
            fullWidth
            disabled={checkingUpdate}
            startIcon={<SystemUpdateAltRounded fontSize="small" />}
            onClick={() => {
              onCheckUpdate();
              handleClose();
            }}
            sx={{
              justifyContent: "center",
              borderRadius: "8px",
              position: "relative",
            }}
          >
            {t("proxies.page.tools.checkForUpdates")}
            {hasUpdate && (
              <Box
                component="span"
                sx={(theme) => ({
                  ml: 0.75,
                  width: 7,
                  height: 7,
                  borderRadius: "50%",
                  bgcolor: theme.palette.error.main,
                  flexShrink: 0,
                })}
              />
            )}
          </Button>
        </Box>
      </Popover>
    </>
  );
};
