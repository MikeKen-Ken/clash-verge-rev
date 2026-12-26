import {
  Box,
  Button,
  Chip,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Stack,
  ToggleButton,
  ToggleButtonGroup,
  Typography,
} from "@mui/material";
import { listen, UnlistenFn } from "@tauri-apps/api/event";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import QRCode from "react-qr-code";

import {
  allowWindowsFirewall,
  getWindowsFirewallStatus,
  removeWindowsFirewallRules,
  stopRuntimeConfigLanShare,
} from "@/services/cmds";
import { showNotice } from "@/services/notice-service";

type Props = {
  open: boolean;
  info: RuntimeLanShareInfo | null;
  onClosed: () => void;
};

type ShareMode = "lan" | "ipv6";

/** Dialog that shows QR + LAN IPv4 / Public IPv6 URLs + Windows Firewall controls. */
export function RuntimeLanShareDialog({ open, info, onClosed }: Props) {
  const { t } = useTranslation();
  const [consumedKey, setConsumedKey] = useState<string | null>(null);
  const [selectionOverride, setSelectionOverride] = useState<{
    key: string | null;
    mode: ShareMode;
    url: string;
  } | null>(null);
  const [firewallState, setFirewallState] =
    useState<WindowsFirewallState | null>(null);
  const [firewallBusy, setFirewallBusy] = useState(false);

  const lanUrls = useMemo(() => {
    if (!info) return [];
    if (info.lanUrls && info.lanUrls.length > 0) return info.lanUrls;
    return info.urls.filter((u) => !u.includes("://["));
  }, [info]);

  const ipv6Urls = useMemo(() => {
    if (!info) return [];
    if (info.ipv6Urls && info.ipv6Urls.length > 0) return info.ipv6Urls;
    return info.urls.filter((u) => u.includes("://["));
  }, [info]);

  const sessionKey = open && info ? info.primaryUrl : null;
  const defaultMode: ShareMode =
    lanUrls.length > 0 ? "lan" : ipv6Urls.length > 0 ? "ipv6" : "lan";
  const defaultUrl =
    lanUrls.length > 0
      ? lanUrls[0]
      : ipv6Urls.length > 0
        ? ipv6Urls[0]
        : (info?.primaryUrl ?? "");
  const consumed = Boolean(sessionKey && consumedKey === sessionKey);
  const mode: ShareMode =
    selectionOverride && selectionOverride.key === sessionKey
      ? selectionOverride.mode
      : defaultMode;
  const selectedUrl =
    selectionOverride && selectionOverride.key === sessionKey
      ? selectionOverride.url
      : defaultUrl;

  useEffect(() => {
    if (!sessionKey) {
      return;
    }

    let unlisten: UnlistenFn | null = null;
    let active = true;

    void listen("verge://runtime-lan-share-consumed", () => {
      if (active) setConsumedKey(sessionKey);
    }).then((fn) => {
      if (!active) {
        fn();
        return;
      }
      unlisten = fn;
    });

    return () => {
      active = false;
      if (unlisten) unlisten();
    };
  }, [sessionKey]);

  useEffect(() => {
    if (!open) return;
    let active = true;
    void getWindowsFirewallStatus()
      .then((state) => {
        if (active) setFirewallState(state);
      })
      .catch(() => {
        if (active) setFirewallState(null);
      });
    return () => {
      active = false;
    };
  }, [open]);

  const currentModeUrls = mode === "ipv6" ? ipv6Urls : lanUrls;
  const activeUrl = selectedUrl || currentModeUrls[0] || info?.primaryUrl || "";

  const handleModeChange = (
    _: React.MouseEvent<HTMLElement>,
    next: ShareMode | null,
  ) => {
    if (!next) return;
    const candidates = next === "ipv6" ? ipv6Urls : lanUrls;
    if (candidates.length === 0) return;
    setSelectionOverride({ key: sessionKey, mode: next, url: candidates[0] });
  };

  const finishClose = async () => {
    await stopRuntimeConfigLanShare().catch(() => {});
    onClosed();
  };

  const minutes = info ? Math.max(1, Math.round(info.ttlSecs / 60)) : 0;

  const handleCopyAddress = async () => {
    if (!activeUrl || consumed) return;
    try {
      await writeText(activeUrl);
      showNotice.success(t("profiles.modals.runtimeShare.copyDone"));
    } catch (e) {
      showNotice.error(
        "profiles.modals.runtimeShare.startFailed",
        e instanceof Error ? e : new Error(String(e)),
      );
    }
  };

  const handleAllowFirewall = async () => {
    if (firewallBusy) return;
    setFirewallBusy(true);
    try {
      const next = await allowWindowsFirewall();
      setFirewallState(next);
      if (next.status === "allowed") {
        showNotice.success(t("profiles.modals.runtimeShare.firewallAllowDone"));
      } else {
        showNotice.error(
          "profiles.modals.runtimeShare.firewallActionFailed",
          next.detail ? new Error(next.detail) : undefined,
        );
      }
    } catch (e) {
      showNotice.error(
        "profiles.modals.runtimeShare.firewallActionFailed",
        e instanceof Error ? e : new Error(String(e)),
      );
    } finally {
      setFirewallBusy(false);
    }
  };

  const handleRemoveFirewall = async () => {
    if (firewallBusy) return;
    setFirewallBusy(true);
    try {
      const next = await removeWindowsFirewallRules();
      setFirewallState(next);
      if (next.status === "not_configured") {
        showNotice.success(
          t("profiles.modals.runtimeShare.firewallRemoveDone"),
        );
      } else {
        showNotice.error(
          "profiles.modals.runtimeShare.firewallActionFailed",
          next.detail ? new Error(next.detail) : undefined,
        );
      }
    } catch (e) {
      showNotice.error(
        "profiles.modals.runtimeShare.firewallActionFailed",
        e instanceof Error ? e : new Error(String(e)),
      );
    } finally {
      setFirewallBusy(false);
    }
  };

  const showFirewallBar =
    firewallState != null && firewallState.status !== "unsupported";

  const firewallChipLabel =
    firewallState?.status === "allowed"
      ? t("profiles.modals.runtimeShare.firewallAllowed")
      : firewallState?.status === "not_configured"
        ? t("profiles.modals.runtimeShare.firewallNotConfigured")
        : t("profiles.modals.runtimeShare.firewallUnknown");

  const firewallChipColor: "success" | "warning" | "default" =
    firewallState?.status === "allowed"
      ? "success"
      : firewallState?.status === "not_configured"
        ? "warning"
        : "default";

  const extractHostLabel = (url: string) => {
    try {
      const parsed = new URL(url);
      return parsed.hostname;
    } catch {
      return url;
    }
  };

  return (
    <Dialog
      open={open}
      onClose={() => void finishClose()}
      maxWidth="sm"
      fullWidth
    >
      <DialogTitle>{t("profiles.modals.runtimeShare.title")}</DialogTitle>
      <DialogContent>
        <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>
          {t("profiles.modals.runtimeShare.hint")}
        </Typography>
        {mode === "ipv6" ? (
          <Typography variant="body2" color="warning.main" sx={{ mb: 1 }}>
            {t("profiles.modals.runtimeShare.ipv6Hint")}
          </Typography>
        ) : null}
        <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>
          {t("profiles.modals.runtimeShare.firewall")}
        </Typography>
        <Typography variant="body2" color="text.secondary" sx={{ mb: 1.5 }}>
          {t("profiles.modals.runtimeShare.cleartext")}
        </Typography>
        <Typography variant="body2" sx={{ mb: 1.5 }}>
          {t("profiles.modals.runtimeShare.ttl", { minutes })}
        </Typography>

        {showFirewallBar ? (
          <Box
            sx={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              flexWrap: "wrap",
              gap: 1,
              mb: 2,
              px: 1.5,
              py: 1,
              borderRadius: 1,
              bgcolor: "action.hover",
            }}
          >
            <Stack direction="row" spacing={1} alignItems="center">
              <Typography variant="body2">
                {t("profiles.modals.runtimeShare.firewallLabel")}
              </Typography>
              <Chip
                size="small"
                label={firewallChipLabel}
                color={firewallChipColor}
              />
            </Stack>
            {firewallState?.status === "allowed" ? (
              <Button
                size="small"
                color="inherit"
                variant="outlined"
                disabled={firewallBusy}
                onClick={() => void handleRemoveFirewall()}
              >
                {t("profiles.modals.runtimeShare.firewallRemoveBtn")}
              </Button>
            ) : (
              <Button
                size="small"
                variant="contained"
                disabled={firewallBusy}
                onClick={() => void handleAllowFirewall()}
              >
                {t("profiles.modals.runtimeShare.firewallAllowBtn")}
              </Button>
            )}
          </Box>
        ) : null}

        {lanUrls.length > 0 || ipv6Urls.length > 0 ? (
          <Box display="flex" justifyContent="center" sx={{ mb: 1.5 }}>
            <ToggleButtonGroup
              size="small"
              exclusive
              value={mode}
              onChange={handleModeChange}
              disabled={consumed}
            >
              <ToggleButton value="lan" disabled={lanUrls.length === 0}>
                {t("profiles.modals.runtimeShare.modeLan")}
              </ToggleButton>
              <ToggleButton value="ipv6" disabled={ipv6Urls.length === 0}>
                {ipv6Urls.length > 0
                  ? t("profiles.modals.runtimeShare.modeIpv6")
                  : t("profiles.modals.runtimeShare.noIpv6")}
              </ToggleButton>
            </ToggleButtonGroup>
          </Box>
        ) : null}

        {currentModeUrls.length > 1 ? (
          <Stack
            direction="row"
            spacing={0.75}
            useFlexGap
            flexWrap="wrap"
            justifyContent="center"
            sx={{ mb: 1.5 }}
          >
            {currentModeUrls.map((url) => (
              <Chip
                key={url}
                size="small"
                label={extractHostLabel(url)}
                color={activeUrl === url ? "primary" : "default"}
                variant={activeUrl === url ? "filled" : "outlined"}
                disabled={consumed}
                onClick={() =>
                  setSelectionOverride({ key: sessionKey, mode, url })
                }
              />
            ))}
          </Stack>
        ) : null}

        {consumed ? (
          <Typography variant="body2" color="warning.main" sx={{ mb: 2 }}>
            {t("profiles.modals.runtimeShare.consumed")}
          </Typography>
        ) : null}

        {activeUrl ? (
          <>
            <Box
              display="flex"
              justifyContent="center"
              sx={{
                mb: 2,
                p: 2,
                bgcolor: "background.paper",
                transition: "filter 0.2s ease, opacity 0.2s ease",
                filter: consumed ? "blur(4px)" : "none",
                opacity: consumed ? 0.6 : 1,
              }}
            >
              <QRCode
                value={activeUrl}
                size={220}
                fgColor="#111111"
                bgColor="#ffffff"
              />
            </Box>
            <Typography
              variant="caption"
              sx={{
                wordBreak: "break-all",
                display: "block",
                mb: 2,
                transition: "filter 0.2s ease, opacity 0.2s ease",
                filter: consumed ? "blur(2px)" : "none",
                opacity: consumed ? 0.7 : 1,
              }}
            >
              {activeUrl}
            </Typography>
          </>
        ) : null}
      </DialogContent>
      <DialogActions>
        <Button
          onClick={() => void handleCopyAddress()}
          disabled={!activeUrl || consumed}
        >
          {t("profiles.modals.runtimeShare.copyPrimary")}
        </Button>
        <Button variant="contained" onClick={() => void finishClose()}>
          {t("profiles.modals.runtimeShare.stopSharing")}
        </Button>
      </DialogActions>
    </Dialog>
  );
}
