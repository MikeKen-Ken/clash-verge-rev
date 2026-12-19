import { useRef } from "react";
import { useTranslation } from "react-i18next";

import { DialogRef, Switch, TooltipIcon } from "@/components/base";
import { useVerge } from "@/hooks/use-verge";

import { BackupViewer } from "./mods/backup-viewer";
import { GuardState } from "./mods/guard-state";
import { SettingItem, SettingList } from "./mods/setting-comp";

interface Props {
  onError?: (err: Error) => void;
  embedded?: boolean;
}

const SettingVergeAdvanced = ({ onError, embedded }: Props) => {
  const { t } = useTranslation();
  const { verge, mutateVerge, patchVerge } = useVerge();
  const autoCheckUpdate = verge?.auto_check_update ?? true;
  const autoInstallUpdate = verge?.auto_install_update ?? true;

  const backupRef = useRef<DialogRef>(null);

  const content = (
    <>
      <BackupViewer ref={backupRef} />

      <SettingItem
        label={t("settings.modals.misc.fields.autoCheckUpdate")}
        extra={
          <TooltipIcon
            title={t("settings.modals.misc.tooltips.autoCheckUpdate")}
            sx={{ opacity: "0.7" }}
          />
        }
      >
        <GuardState
          value={autoCheckUpdate}
          valueProps="checked"
          onCatch={onError}
          onFormat={(_, checked) => checked}
          onChange={(checked) => {
            mutateVerge(
              (prev) => (prev ? { ...prev, auto_check_update: checked } : prev),
              false,
            );
          }}
          onGuard={(checked) => patchVerge({ auto_check_update: checked })}
        >
          <Switch edge="end" />
        </GuardState>
      </SettingItem>

      <SettingItem
        label={t("settings.modals.misc.fields.autoInstallUpdate", {
          defaultValue: "自动静默更新",
        })}
        extra={
          <TooltipIcon
            title={t("settings.modals.misc.tooltips.autoInstallUpdate", {
              defaultValue:
                "发现新版本时后台静默下载，具备权限时自动完成覆盖安装并托盘重启",
            })}
            sx={{ opacity: "0.7" }}
          />
        }
      >
        <GuardState
          value={autoInstallUpdate}
          valueProps="checked"
          onCatch={onError}
          onFormat={(_, checked) => checked}
          onChange={(checked) => {
            mutateVerge(
              (prev) =>
                prev ? { ...prev, auto_install_update: checked } : prev,
              false,
            );
          }}
          onGuard={(checked) => patchVerge({ auto_install_update: checked })}
        >
          <Switch edge="end" disabled={!autoCheckUpdate} />
        </GuardState>
      </SettingItem>

      <SettingItem
        onClick={() => backupRef.current?.open()}
        label={t("settings.components.verge.advanced.fields.backupSetting")}
        extra={
          <TooltipIcon
            title={t("settings.components.verge.advanced.tooltips.backupInfo")}
            sx={{ opacity: "0.7" }}
          />
        }
      />
    </>
  );

  if (embedded) return content;
  return (
    <SettingList title={t("settings.components.verge.advanced.title")}>
      {content}
    </SettingList>
  );
};

export default SettingVergeAdvanced;
