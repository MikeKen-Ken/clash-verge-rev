import { SettingsRounded } from "@mui/icons-material";
import BuildRounded from "@mui/icons-material/BuildRounded";
import DeleteForeverRounded from "@mui/icons-material/DeleteForeverRounded";
import ReplayRounded from "@mui/icons-material/ReplayRounded";
import { Box, Button, Input, Switch, Typography } from "@mui/material";
import { open } from "@tauri-apps/plugin-dialog";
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
import { showNotice } from "@/services/notice-service";

import { ClashCoreViewer } from "./mods/clash-core-viewer";
import { GuardState } from "./mods/guard-state";
import { MiscViewer } from "./mods/misc-viewer";
import { SettingItem, SettingList } from "./mods/setting-comp";

interface Props {
  onError: (err: Error) => void;
  embedded?: boolean;
}

const SettingClash = ({ onError, embedded }: Props) => {
  const { t } = useTranslation();

  const { clash, version, patchClash } = useClash();
  const { verge, patchVerge, mutateVerge } = useVerge();
  const { startup_script } = verge ?? {};
  const { isServiceOk, mutateSystemState } = useSystemState();
  const { installServiceAndRestartCore } = useServiceInstaller();
  const { reinstallServiceAndRestartCore } = useServiceReinstaller();
  const { uninstallServiceAndRestartCore } = useServiceUninstaller();
  const [confirmUninstall, setConfirmUninstall] = useState(false);

  const coreRef = useRef<DialogRef>(null);
  const miscRef = useRef<DialogRef>(null);

  useEffect(() => {
    if (!confirmUninstall) return;
    const timer = window.setTimeout(() => setConfirmUninstall(false), 3500);
    return () => window.clearTimeout(timer);
  }, [confirmUninstall]);

  const onChangeData = (patch: Partial<IVergeConfig>) => {
    mutateVerge({ ...verge, ...patch }, false);
  };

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
      <MiscViewer ref={miscRef} />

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

      <SettingItem
        onClick={() => miscRef.current?.open()}
        label={t("settings.components.verge.basic.fields.misc")}
      />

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
          checked={
            (clash?.["find-process-mode"] ?? verge?.find_process_mode) !== "off"
          }
          onChange={(_, checked) => {
            void patchClash({
              "find-process-mode": checked ? "strict" : "off",
            }).catch((err) => showNotice.error(err));
          }}
        />
      </SettingItem>

      <SettingItem
        label={t("settings.components.verge.basic.fields.startupScript")}
        extra={
          <TooltipIcon
            title={t("settings.components.verge.basic.tooltips.startupScript")}
            sx={{ opacity: "0.7" }}
          />
        }
      >
        <GuardState
          value={startup_script ?? ""}
          onCatch={onError}
          onFormat={(e: any) => e.target.value}
          onChange={(e) => onChangeData({ startup_script: e })}
          onGuard={(e) => patchVerge({ startup_script: e })}
        >
          <Input
            value={startup_script ?? ""}
            disabled
            disableUnderline
            sx={{ width: 230 }}
            endAdornment={
              <>
                <Button
                  onClick={async () => {
                    const selected = await open({
                      directory: false,
                      multiple: false,
                      filters: [
                        {
                          name: "Shell Script",
                          extensions: ["sh", "bat", "ps1"],
                        },
                      ],
                    });
                    if (selected) {
                      onChangeData({ startup_script: `${selected}` });
                      patchVerge({ startup_script: `${selected}` });
                    }
                  }}
                >
                  {t("settings.components.verge.basic.actions.browse")}
                </Button>
                {startup_script && (
                  <Button
                    onClick={async () => {
                      onChangeData({ startup_script: "" });
                      patchVerge({ startup_script: "" });
                    }}
                  >
                    {t("shared.actions.clear")}
                  </Button>
                )}
              </>
            }
          />
        </GuardState>
      </SettingItem>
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
