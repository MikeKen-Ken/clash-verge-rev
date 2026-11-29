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
  Tooltip,
  Typography,
} from "@mui/material";
import { useState } from "react";
import { useTranslation } from "react-i18next";

import { DELAY_CHECK_CONCURRENCY_PRESETS } from "@/services/delay";

interface Props {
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
  const open = Boolean(anchorEl);

  const timeoutValue =
    healthCheckTimeout != null &&
    healthCheckPresets.includes(healthCheckTimeout)
      ? String(healthCheckTimeout)
      : "";

  return (
    <>
      <Tooltip title="Network & test tools">
        <IconButton
          size="small"
          aria-label="Network & test tools"
          aria-haspopup="true"
          aria-expanded={open ? "true" : undefined}
          onClick={(e) => setAnchorEl(e.currentTarget)}
          sx={(theme) => ({
            borderRadius: "8px",
            border: `1px solid ${
              open ? theme.palette.primary.main : theme.palette.divider
            }`,
            bgcolor: open ? `${theme.palette.primary.main}14` : "transparent",
          })}
        >
          <TuneRounded fontSize="small" />
        </IconButton>
      </Tooltip>

      <Popover
        open={open}
        anchorEl={anchorEl}
        onClose={() => setAnchorEl(null)}
        anchorOrigin={{ vertical: "bottom", horizontal: "right" }}
        transformOrigin={{ vertical: "top", horizontal: "right" }}
        slotProps={{
          paper: {
            sx: {
              mt: 1,
              width: 292,
              p: 1.75,
              borderRadius: "12px",
              display: "flex",
              flexDirection: "column",
              gap: 1.5,
            },
          },
        }}
      >
        <Box>
          <Typography
            variant="caption"
            color="text.secondary"
            fontWeight={600}
            sx={{ display: "block", mb: 1 }}
          >
            {t("proxies.page.labels.healthCheckTimeout")} & Concurrency
          </Typography>
          <Box sx={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 1 }}>
            <FormControl size="small" fullWidth>
              <Select
                value={timeoutValue}
                displayEmpty
                onChange={(e) => onHealthCheckTimeoutChange(String(e.target.value))}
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
                onChange={(e) => onDelayConcurrencyChange(Number(e.target.value))}
                sx={{ height: 32 }}
              >
                {DELAY_CHECK_CONCURRENCY_PRESETS.map((n) => (
                  <MenuItem key={n} value={n}>
                    {n} threads
                  </MenuItem>
                ))}
              </Select>
            </FormControl>
          </Box>
        </Box>

        <Divider />

        <Box sx={{ display: "flex", flexDirection: "column", gap: 0.75 }}>
          <Typography variant="caption" color="text.secondary" fontWeight={600}>
            Core & DNS
          </Typography>
          <Button
            size="small"
            variant="outlined"
            startIcon={<DnsRounded fontSize="small" />}
            onClick={() => {
              onFlushFakeIp();
              setAnchorEl(null);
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
                setAnchorEl(null);
              }}
              sx={{ justifyContent: "flex-start", borderRadius: "8px" }}
            >
              Install service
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
                setAnchorEl(null);
              }}
              sx={{ borderRadius: "8px" }}
            >
              Reinstall
            </Button>
            <Button
              size="small"
              variant="outlined"
              color="error"
              fullWidth
              disabled={!isServiceOk}
              startIcon={<DeleteForeverRounded fontSize="small" />}
              onClick={() => {
                onUninstallService();
                setAnchorEl(null);
              }}
              sx={{ borderRadius: "8px" }}
            >
              Uninstall
            </Button>
          </Box>
        </Box>

        <Divider />

        <Box sx={{ display: "flex", flexDirection: "column", gap: 0.75 }}>
          <Typography variant="caption" color="text.secondary" fontWeight={600}>
            System
          </Typography>
          {isWindows && (
            <Box sx={{ display: "flex", gap: 0.75 }}>
              <Button
                size="small"
                variant="outlined"
                fullWidth
                onClick={() => {
                  onOpenFirewall();
                  setAnchorEl(null);
                }}
                sx={{ borderRadius: "8px" }}
              >
                Firewall
              </Button>
              <Button
                size="small"
                variant="outlined"
                fullWidth
                onClick={() => {
                  onOpenSystemProxy();
                  setAnchorEl(null);
                }}
                sx={{ borderRadius: "8px" }}
              >
                System Proxy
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
              setAnchorEl(null);
            }}
            sx={{ justifyContent: "flex-start", borderRadius: "8px" }}
          >
            Check for updates
          </Button>
        </Box>
      </Popover>
    </>
  );
};
