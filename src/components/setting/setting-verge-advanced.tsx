import { useRef } from "react";
import { useTranslation } from "react-i18next";

import { DialogRef, TooltipIcon } from "@/components/base";

import { BackupViewer } from "./mods/backup-viewer";
import { SettingItem, SettingList } from "./mods/setting-comp";

interface Props {
  onError?: (err: Error) => void;
  embedded?: boolean;
}

const SettingVergeAdvanced = ({ onError: _, embedded }: Props) => {
  const { t } = useTranslation();

  const backupRef = useRef<DialogRef>(null);

  const content = (
    <>
      <BackupViewer ref={backupRef} />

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
