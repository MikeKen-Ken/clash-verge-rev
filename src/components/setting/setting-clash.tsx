import { SettingsRounded } from "@mui/icons-material";
import BuildRounded from "@mui/icons-material/BuildRounded";
import DeleteForeverRounded from "@mui/icons-material/DeleteForeverRounded";
import ReplayRounded from "@mui/icons-material/ReplayRounded";
import { Box, Button, Switch, Typography } from "@mui/material";
import { useLockFn } from "ahooks";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { DialogRef, TooltipIcon } from "@/components/base";
import { useClash } from "@/hooks/use-clash";
import { resetConnectionTrafficSession } from "@/hooks/use-connection-data";
import { markProxyModeChanged } from "@/hooks/use-fallback-switch-notify";
import { useServiceInstaller } from "@/hooks/use-service-installer";
import { useServiceReinstaller } from "@/hooks/use-service-reinstaller";
import { useServiceUninstaller } from "@/hooks/use-service-uninstaller";
import { useSystemState } from "@/hooks/use-system-state";
import { useVerge } from "@/hooks/use-verge";
import {
  invoke_uwp_tool,
  openSystemNetworkProxySettings,
  openWindowsFirewallAllowedAppsSettings,
} from "@/services/cmds";
import { showNotice } from "@/services/notice-service";
import getSystem from "@/utils/get-system";

import { ClashCoreViewer } from "./mods/clash-core-viewer";
import { SettingItem, SettingList } from "./mods/setting-comp";

const isWIN = getSystem() === "windows";

interface Props {
  onError: (err: Error) => void;
  embedded?: boolean;
}

const SettingClash = ({ onError: _, embedded }: Props) => {
  const { t } = useTranslation();

  const { clash, version, patchClash } = useClash();
  const { verge, patchVerge, mutateVerge } = useVerge();
  const { isServiceOk, mutateSystemState } = useSystemState();
  const { installServiceAndRestartCore } = useServiceInstaller();
  const { reinstallServiceAndRestartCore } = useServiceReinstaller();
  const { uninstallServiceAndRestartCore } = useServiceUninstaller();
  const [confirmUninstall, setConfirmUninstall] = useState(false);

  const coreRef = useRef<DialogRef>(null);

  useEffect(() => {
    if (!confirmUninstall) return;
    const timer = window.setTimeout(() => setConfirmUninstall(false), 3500);
    return () => window.clearTimeout(timer);
  }, [confirmUninstall]);

  const onInstallService = useLockFn(async () => {
    try {
      await installServiceAndRestartCore();
      await mutateSystemState();
    } catch (err) {
      showNotice.error(err);
    }
  });

  const onReinstallService = useLockFn(async () => {
    try {
      await reinstallServiceAndRestartCore();
      await mutateSystemState();
    } catch (err) {
      showNotice.error(err);
    }
  });

  const onUninstallService = useLockFn(async () => {
    try {
      if (verge?.enable_tun_mode) {
        markProxyModeChanged();
        resetConnectionTrafficSession();
        mutateVerge({ ...verge, enable_tun_mode: false }, false);
        await patchVerge({ enable_tun_mode: false });
      }
      await uninstallServiceAndRestartCore();
      await mutateSystemState();
      setConfirmUninstall(false);
    } catch (err) {
      showNotice.error(err);
    }
  });

  const content = (
    <>
      <ClashCoreViewer ref={coreRef} />

      <SettingItem
        label={t("settings.sections.clash.form.fields.processLookup")}
        extra={
          <TooltipIcon
            title={t("settings.sections.clash.form.tooltips.processLookup")}
            sx={{ opacity: "0.7" }}
          />
        }
      >
        <Switch
          edge="end"
          checked={(clash?.["find-process-mode"] ?? verge?.find_process_mode) !== "off"}
          onChange={(_, checked) => {
            void patchClash({
              "find-process-mode": checked ? "strict" : "off",
            }).catch((err) => showNotice.error(err));
          }}
        />
      </SettingItem>

      <SettingItem
        label={t("settings.sections.clash.form.fields.clashCore")}
        extra={
          <TooltipIcon
            icon={SettingsRounded}
            onClick={() => coreRef.current?.open()}
          />
        }
      >
        <Typography sx={{ py: "7px", pr: 1 }}>{version}</Typography>
      </SettingItem>

      <SettingItem label={t("settings.sections.clash.form.fields.serviceMode")}>
        <Box
          sx={{
            display: "flex",
            alignItems: "center",
            gap: 1,
            flexWrap: "wrap",
          }}
        >
          {!isServiceOk && (
            <Button
              size="small"
              variant="outlined"
              startIcon={<BuildRounded fontSize="small" />}
              onClick={() => void onInstallService()}
              sx={{ justifyContent: "center", borderRadius: "8px" }}
            >
              {t("proxies.page.tools.installService")}
            </Button>
          )}
          <Button
            size="small"
            variant="outlined"
            startIcon={<ReplayRounded fontSize="small" />}
            onClick={() => void onReinstallService()}
            sx={{ justifyContent: "center", borderRadius: "8px" }}
          >
            {t("proxies.page.tools.reinstallService")}
          </Button>
          <Button
            size="small"
            variant={confirmUninstall ? "contained" : "outlined"}
            color="error"
            disabled={!isServiceOk}
            startIcon={<DeleteForeverRounded fontSize="small" />}
            onClick={() => {
              if (!confirmUninstall) {
                setConfirmUninstall(true);
                return;
              }
              void onUninstallService();
            }}
            sx={{ justifyContent: "center", borderRadius: "8px" }}
          >
            {confirmUninstall
              ? t("proxies.page.tools.confirmUninstall")
              : t("proxies.page.tools.uninstallService")}
          </Button>
        </Box>
      </SettingItem>

      {isWIN && (
        <>
          <SettingItem
            onClick={invoke_uwp_tool}
            label={t("settings.sections.clash.form.fields.openUwpTool")}
            extra={
              <TooltipIcon
                title={t("settings.sections.clash.form.tooltips.openUwpTool")}
                sx={{ opacity: "0.7" }}
              />
            }
          />
          <SettingItem
            onClick={openWindowsFirewallAllowedAppsSettings}
            label={t("proxies.page.tools.firewall")}
            extra={
              <TooltipIcon
                title={t("proxies.page.labels.openWindowsFirewallAppsTooltip")}
                sx={{ opacity: "0.7" }}
              />
            }
          />
          <SettingItem
            onClick={openSystemNetworkProxySettings}
            label={t("proxies.page.tools.systemProxy")}
            extra={
              <TooltipIcon
                title={t(
                  "proxies.page.labels.openWindowsSystemProxySettingsTooltip",
                )}
                sx={{ opacity: "0.7" }}
              />
            }
          />
        </>
      )}
    </>
  );

  if (embedded) return content;
  return (
    <SettingList title={t("settings.sections.clash.title")}>
      {content}
    </SettingList>
  );
};

export default SettingClash;
