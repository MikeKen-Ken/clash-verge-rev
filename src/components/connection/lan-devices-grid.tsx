import { Box, Button, Typography } from "@mui/material";
import dayjs from "dayjs";
import { useTranslation } from "react-i18next";

import type { LanDeviceItem } from "@/features/lan-devices/model";
import parseTraffic from "@/utils/parse-traffic";

export interface DisconnectedDeviceItem {
  ip: string;
  lastUsed: number;
  status: "silent" | "disconnected";
}

interface Props {
  lanDeviceItems: LanDeviceItem[];
  blockedLanIps: string[];
  blockedLastUsedMap: Map<string, number>;
  disconnectedDeviceItems: DisconnectedDeviceItem[];
  onDisconnectDevice: (ip: string) => void;
  onDisableDevice: (ip: string) => void;
  onEnableDevice: (ip: string) => void;
}

/** Responsive grid of active, disabled, and idle/disconnected LAN client devices. */
export const LanDevicesGrid = ({
  lanDeviceItems,
  blockedLanIps,
  blockedLastUsedMap,
  disconnectedDeviceItems,
  onDisconnectDevice,
  onDisableDevice,
  onEnableDevice,
}: Props) => {
  const { t } = useTranslation();

  return (
    <Box
      sx={{
        px: 1.5,
        pb: 1.5,
        display: "grid",
        gridTemplateColumns: "repeat(auto-fill, minmax(260px, 1fr))",
        gap: 1,
        overflowY: "auto",
      }}
    >
      {lanDeviceItems.map((device) => (
        <Box
          key={device.sourceIp}
          sx={(theme) => ({
            bgcolor: theme.palette.mode === "dark" ? "#1B202B" : "#FFFFFF",
            border: `1px solid ${theme.palette.divider}`,
            borderRadius: "12px",
            p: 1.5,
            display: "flex",
            flexDirection: "column",
            gap: 0.625,
          })}
        >
          <Box
            sx={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 1,
            }}
          >
            <Typography variant="body2" fontWeight={700}>
              {device.sourceIp}
            </Typography>
            <Box
              component="span"
              sx={(theme) => ({
                px: 0.875,
                py: 0.125,
                borderRadius: "999px",
                fontSize: 11,
                fontWeight: 600,
                bgcolor: `${theme.palette.success.main}1A`,
                color: theme.palette.success.main,
              })}
            >
              {t("connections.components.devices.active")}
            </Box>
          </Box>
          <Typography variant="caption" color="text.secondary">
            {t("connections.components.devices.connections", {
              count: device.connectionCount,
            })}
          </Typography>
          <Typography variant="caption" color="text.secondary" noWrap>
            {t("connections.components.devices.latestHost", {
              host: device.latestHost || "-",
            })}
          </Typography>
          <Typography variant="caption" color="text.secondary">
            {t("connections.components.devices.started", {
              time: dayjs(device.latestStart).format("YYYY-MM-DD HH:mm:ss"),
            })}
          </Typography>
          <Typography variant="caption" color="text.secondary">
            ↓ {parseTraffic(device.download)} / ↑ {parseTraffic(device.upload)}
          </Typography>
          <Box sx={{ pt: 0.5, display: "flex", gap: 0.75, flexWrap: "wrap" }}>
            <Button
              size="small"
              color="info"
              variant="outlined"
              sx={{ borderRadius: "8px" }}
              onClick={() => onDisconnectDevice(device.sourceIp)}
            >
              {t("connections.components.devices.disconnect")}
            </Button>
            <Button
              size="small"
              color="warning"
              variant="outlined"
              sx={{ borderRadius: "8px" }}
              onClick={() => onDisableDevice(device.sourceIp)}
            >
              {t("connections.components.devices.disable")}
            </Button>
          </Box>
        </Box>
      ))}
      {blockedLanIps.map((ip) => (
        <Box
          key={`blocked-${ip}`}
          sx={(theme) => ({
            bgcolor: theme.palette.mode === "dark" ? "#1B202B" : "#FFFFFF",
            border: "1px dashed",
            borderColor: "warning.main",
            borderRadius: "12px",
            p: 1.5,
            display: "flex",
            flexDirection: "column",
            gap: 0.625,
          })}
        >
          <Box
            sx={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 1,
            }}
          >
            <Typography variant="body2" fontWeight={700}>
              {ip}
            </Typography>
            <Box
              component="span"
              sx={(theme) => ({
                px: 0.875,
                py: 0.125,
                borderRadius: "999px",
                fontSize: 11,
                fontWeight: 600,
                bgcolor: `${theme.palette.warning.main}1A`,
                color: theme.palette.warning.main,
              })}
            >
              {t("connections.components.devices.disabled")}
            </Box>
          </Box>
          <Typography variant="caption" color="text.secondary">
            {t("connections.components.devices.lastUsed", {
              time: (() => {
                const ts = blockedLastUsedMap.get(ip) ?? 0;
                return ts > 0
                  ? dayjs(ts).format("YYYY-MM-DD HH:mm:ss")
                  : t("connections.components.devices.noRecord");
              })(),
            })}
          </Typography>
          <Box sx={{ pt: 0.5 }}>
            <Button
              size="small"
              color="info"
              variant="outlined"
              sx={{ borderRadius: "8px" }}
              onClick={() => onEnableDevice(ip)}
            >
              {t("connections.components.devices.removeDisable")}
            </Button>
          </Box>
        </Box>
      ))}
      {disconnectedDeviceItems.map((item) => (
        <Box
          key={`disconnected-${item.ip}`}
          sx={(theme) => ({
            bgcolor: theme.palette.mode === "dark" ? "#1B202B" : "#FFFFFF",
            border: `1px dashed ${theme.palette.divider}`,
            borderRadius: "12px",
            p: 1.5,
            display: "flex",
            flexDirection: "column",
            gap: 0.625,
          })}
        >
          <Box
            sx={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 1,
            }}
          >
            <Typography variant="body2" fontWeight={700}>
              {item.ip}
            </Typography>
            <Box
              component="span"
              sx={(theme) => ({
                px: 0.875,
                py: 0.125,
                borderRadius: "999px",
                fontSize: 11,
                fontWeight: 600,
                bgcolor: `${theme.palette.text.secondary}1A`,
                color: theme.palette.text.secondary,
              })}
            >
              {item.status === "silent"
                ? t("connections.components.devices.idle")
                : t("connections.components.devices.disconnected")}
            </Box>
          </Box>
          <Typography variant="caption" color="text.secondary">
            {item.status === "silent"
              ? t("connections.components.devices.idleDetail")
              : t("connections.components.devices.disconnected")}
          </Typography>
          <Typography variant="caption" color="text.secondary">
            {t("connections.components.devices.lastUsed", {
              time: dayjs(item.lastUsed).format("YYYY-MM-DD HH:mm:ss"),
            })}
          </Typography>
          <Box sx={{ pt: 0.5, display: "flex", gap: 0.75, flexWrap: "wrap" }}>
            <Button
              size="small"
              color="info"
              variant="outlined"
              sx={{ borderRadius: "8px" }}
              onClick={() => onDisconnectDevice(item.ip)}
            >
              {t("connections.components.devices.disconnect")}
            </Button>
            <Button
              size="small"
              color="warning"
              variant="outlined"
              sx={{ borderRadius: "8px" }}
              onClick={() => onDisableDevice(item.ip)}
            >
              {t("connections.components.devices.disable")}
            </Button>
          </Box>
        </Box>
      ))}
    </Box>
  );
};
