import { useTranslation } from "react-i18next";

import { TooltipIcon } from "@/components/base";
import {
  invoke_uwp_tool,
  openSystemNetworkProxySettings,
  openWindowsFirewallAllowedAppsSettings,
} from "@/services/cmds";
import getSystem from "@/utils/get-system";

import { SettingItem, SettingList } from "./mods/setting-comp";

const isWIN = getSystem() === "windows";

interface Props {
  embedded?: boolean;
}

const SettingSystemTools = ({ embedded }: Props) => {
  const { t } = useTranslation();

  if (!isWIN) return null;

  const content = (
    <>
      <SettingItem
        onClick={openSystemNetworkProxySettings}
        label={t("settings.sections.systemTools.fields.windowsProxy")}
        extra={
          <TooltipIcon
            title={t(
              "proxies.page.labels.openWindowsSystemProxySettingsTooltip",
            )}
            sx={{ opacity: "0.7" }}
          />
        }
      />
      <SettingItem
        onClick={openWindowsFirewallAllowedAppsSettings}
        label={t("settings.sections.systemTools.fields.windowsFirewall")}
        extra={
          <TooltipIcon
            title={t("proxies.page.labels.openWindowsFirewallAppsTooltip")}
            sx={{ opacity: "0.7" }}
          />
        }
      />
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
    </>
  );

  if (embedded) return content;
  return (
    <SettingList title={t("settings.sections.systemTools.title")}>
      {content}
    </SettingList>
  );
};

export default SettingSystemTools;
