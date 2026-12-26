import { invoke } from "@tauri-apps/api/core";
import dayjs from "dayjs";
import { mutate } from "swr";
import { getProxies, getProxyProviders } from "tauri-plugin-mihomo-api";

import { DEFAULT_DELAY_TEST_URL } from "@/services/delay";
import { showNotice } from "@/services/notice-service";
import { flushConnectivityPersistenceSync } from "@/services/proxy-connectivity-sync";
import type { IRuleProviderPreview } from "@/services/rule-provider-preview";
import { debugLog } from "@/utils/debug";

import {
  checkProfileOutcome,
  type ProfileUpdateOutcome,
} from "./profile-activation";

export async function copyClashEnv() {
  return invoke<void>("copy_clash_env");
}

export async function getProfiles() {
  return invoke<IProfilesConfig>("get_profiles");
}

export async function enhanceProfiles() {
  invalidateRuntimeConfigCache();
  await flushConnectivityPersistenceSync();
  return invoke<void>("enhance_profiles");
}

export async function patchProfilesConfig(profiles: IProfilesConfig) {
  invalidateRuntimeConfigCache();
  return invoke<void>("patch_profiles_config", { profiles });
}

export async function createProfile(
  item: Partial<IProfileItem>,
  fileData?: string | null,
) {
  return invoke<void>("create_profile", { item, fileData });
}

export async function viewProfile(index: string) {
  return invoke<void>("view_profile", { index });
}

export async function readProfileFile(index: string) {
  return invoke<string>("read_profile_file", { index });
}

export async function saveProfileFile(index: string, fileData: string) {
  invalidateRuntimeConfigCache();
  return invoke<void>("save_profile_file", { index, fileData });
}

export async function importProfile(url: string, option?: IProfileOption) {
  return invoke<void>("import_profile", {
    url,
    option: option || { with_proxy: true },
  });
}

export async function reorderProfile(activeId: string, overId: string) {
  return invoke<void>("reorder_profile", {
    activeId,
    overId,
  });
}

export async function updateProfile(index: string, option?: IProfileOption) {
  invalidateRuntimeConfigCache();
  await flushConnectivityPersistenceSync();
  try {
    const outcome = await invoke<ProfileUpdateOutcome>("update_profile", {
      index,
      option,
    });
    checkProfileOutcome(outcome);
    return outcome;
  } finally {
    await mutate("profileActivation");
  }
}

export async function applyManualConnectivityProxyOrder() {
  await flushConnectivityPersistenceSync();
  // Backend persists YAML order only; it does not reload the core after delay tests.
  return invoke<void>("apply_manual_connectivity_proxy_order");
}

export async function deleteProfile(index: string) {
  return invoke<void>("delete_profile", { index });
}

export async function patchProfile(
  index: string,
  profile: Partial<IProfileItem>,
) {
  await flushConnectivityPersistenceSync();
  return invoke<void>("patch_profile", { index, profile });
}

export async function getClashInfo() {
  return invoke<IClashInfo | null>("get_clash_info");
}

const RUNTIME_CONFIG_CACHE_TTL_MS = 30_000;
let cachedRuntimeConfig: {
  value: IConfigData | null;
  fetchedAt: number;
} | null = null;
let runtimeConfigInFlight: Promise<IConfigData | null> | null = null;

export function invalidateRuntimeConfigCache() {
  cachedRuntimeConfig = null;
}

// Get runtime config which controlled by verge
export async function getRuntimeConfig() {
  const data = await invoke<IConfigData | null>("get_runtime_config");
  cachedRuntimeConfig = { value: data, fetchedAt: Date.now() };
  return data;
}

async function getRuntimeConfigCached() {
  const now = Date.now();
  if (
    cachedRuntimeConfig &&
    now - cachedRuntimeConfig.fetchedAt < RUNTIME_CONFIG_CACHE_TTL_MS
  ) {
    return cachedRuntimeConfig.value;
  }
  if (!runtimeConfigInFlight) {
    runtimeConfigInFlight = getRuntimeConfig().finally(() => {
      runtimeConfigInFlight = null;
    });
  }
  return runtimeConfigInFlight;
}

export async function getRuntimeYaml() {
  return invoke<string | null>("get_runtime_yaml");
}

export async function exportRuntimeYamlWebdav() {
  return invoke<void>("export_runtime_yaml_webdav");
}

export async function importRuntimeYamlFromWebdav() {
  invalidateRuntimeConfigCache();
  return invoke<string>("import_runtime_yaml_from_webdav");
}

export async function startRuntimeConfigLanShare() {
  return invoke<RuntimeLanShareInfo>("start_runtime_config_lan_share");
}

export async function stopRuntimeConfigLanShare() {
  return invoke<void>("stop_runtime_config_lan_share");
}

export async function getWindowsFirewallStatus() {
  return invoke<WindowsFirewallState>("get_windows_firewall_status");
}

export async function allowWindowsFirewall() {
  return invoke<WindowsFirewallState>("allow_windows_firewall");
}

export async function removeWindowsFirewallRules() {
  return invoke<WindowsFirewallState>("remove_windows_firewall_rules");
}

export async function getRuntimeExists() {
  return invoke<string[]>("get_runtime_exists");
}

export async function getRuntimeLogs() {
  return invoke<Record<string, [string, string][]>>("get_runtime_logs");
}

export async function getRuntimeProxyChainConfig(proxyChainExitNode: string) {
  return invoke<string>("get_runtime_proxy_chain_config", {
    proxyChainExitNode,
  });
}

export async function updateProxyChainConfigInRuntime(proxyChainConfig: any) {
  return invoke<void>("update_proxy_chain_config_in_runtime", {
    proxyChainConfig,
  });
}

export async function patchRuntimeConfig(payload: Partial<IConfigData>) {
  invalidateRuntimeConfigCache();
  return invoke<void>("patch_runtime_config", { payload });
}

export async function refreshLanPort() {
  return invoke<number>("refresh_lan_port");
}

/** @deprecated 请改用 patchRuntimeConfig，避免写入 clash_config。 */
export async function patchClashConfig(payload: Partial<IConfigData>) {
  return patchRuntimeConfig(payload);
}

export async function patchClashMode(payload: string) {
  return invoke<void>("patch_clash_mode", { payload });
}

export async function syncTrayProxySelection() {
  return invoke<void>("sync_tray_proxy_selection");
}

export async function forceSelectGroupProxy(group: string, name: string) {
  return invoke<void>("force_select_group_proxy", { group, name });
}

export async function applyGroupProxyOrder(group: string, proxies: string[]) {
  return invoke<void>("apply_group_proxy_order", { group, proxies });
}

export async function clearProxyGroupManualSelection(group: string) {
  return invoke<void>("clear_proxy_group_manual_selection", { group });
}

export interface ProxyGoogleCheckResult {
  status: "ok" | "cn_blocked" | "geo_blocked" | "inconclusive" | "unreachable";
  supported: boolean;
  region?: string;
  probe?: string;
  reason?: string;
  error?: string;
  httpStatus?: number;
  latencyMs: number;
}

export interface ProxyGoogleCheckOptions {
  timeout?: number;
  url?: string;
  fallbackUrl?: string;
  crosscheckUrl?: string;
  regionRegex?: string;
  blockKeywords?: string;
}

export async function checkProxyGoogleRegion(
  name: string,
  timeoutOrOptions?: number | ProxyGoogleCheckOptions,
) {
  const opts =
    typeof timeoutOrOptions === "number"
      ? { timeout: timeoutOrOptions }
      : (timeoutOrOptions ?? {});
  return invoke<ProxyGoogleCheckResult>("check_proxy_google_region", {
    name,
    timeout: opts.timeout,
    url: opts.url,
    fallbackUrl: opts.fallbackUrl,
    crosscheckUrl: opts.crosscheckUrl,
    regionRegex: opts.regionRegex,
    blockKeywords: opts.blockKeywords,
  });
}

export async function readGoogleCheckDiskState() {
  return invoke<Record<string, unknown> | null>("read_google_check_disk_state");
}

export async function writeGoogleCheckDiskState(
  state: Record<string, unknown>,
) {
  return invoke<void>("write_google_check_disk_state", { state });
}

/** Save (name set) or remove (name null) one group's pin on the current profile, atomically. */
export async function setProfileGroupPin(group: string, name: string | null) {
  return invoke<void>("set_profile_group_pin", { group, name });
}

type RuntimeGroupDisplayConfig = {
  timeout?: number;
  selectedTimeout?: number;
  maxConnectTimes?: number;
};

/** 从 runtime config 的 proxy-groups 提取组显示配置（与 Android 一致，不依赖 core 返回） */
function getGroupDisplayConfigMapFromConfig(
  config: IConfigData | null | undefined,
): Map<string, RuntimeGroupDisplayConfig> {
  const map = new Map<string, RuntimeGroupDisplayConfig>();
  const groups = config?.["proxy-groups"];
  if (!Array.isArray(groups)) return map;
  let firstConfig: RuntimeGroupDisplayConfig | undefined;
  for (const g of groups) {
    const name = (g as { name?: string }).name;
    if (!name) continue;
    const raw = g as {
      timeout?: number;
      "selected-timeout"?: number;
      "max-connect-times"?: number;
    };
    const cfg = {
      timeout: raw.timeout,
      selectedTimeout: raw["selected-timeout"],
      maxConnectTimes: raw["max-connect-times"],
    };
    map.set(name, cfg);
    if (
      firstConfig === undefined &&
      (raw.timeout != null ||
        raw["selected-timeout"] != null ||
        raw["max-connect-times"] != null)
    ) {
      firstConfig = cfg;
    }
  }
  if (!map.has("GLOBAL") && firstConfig !== undefined) {
    map.set("GLOBAL", firstConfig);
  }
  return map;
}

export async function calcuProxies(): Promise<{
  global: IProxyGroupItem;
  direct: IProxyItem;
  groups: IProxyGroupItem[];
  records: Record<string, IProxyItem>;
  proxies: IProxyItem[];
}> {
  const [proxyResponse, providerResponse, runtimeConfig] = await Promise.all([
    getProxies(),
    calcuProxyProviders(),
    getRuntimeConfigCached(),
  ]);

  const proxyRecord = proxyResponse.proxies;
  const providerRecord = providerResponse;
  const groupDisplayConfigMap = getGroupDisplayConfigMapFromConfig(
    runtimeConfig ?? undefined,
  );
  const mergeGroupConfig = (name: string, obj: Record<string, any>) => {
    const cfg = groupDisplayConfigMap.get(name);
    if (!cfg) return obj;
    return {
      ...obj,
      timeout: cfg.timeout,
      selectedTimeout: cfg.selectedTimeout,
      maxConnectTimes: obj.maxConnectTimes ?? cfg.maxConnectTimes,
      connectTimes: obj.connectTimes ?? 0,
    };
  };

  // provider name map
  const providerMap = Object.fromEntries(
    Object.entries(providerRecord).flatMap(([provider, item]) =>
      item!.proxies.map((p) => [p.name, { ...p, provider }]),
    ),
  );

  // compatible with proxy-providers
  const generateItem = (name: string) => {
    if (proxyRecord[name]) return proxyRecord[name];
    if (providerMap[name]) return providerMap[name];
    return {
      name,
      type: "unknown",
      udp: false,
      xudp: false,
      tfo: false,
      mptcp: false,
      smux: false,
      history: [],
    };
  };
  const uniqueGroupAll = (all?: string[]) => {
    if (!Array.isArray(all)) return [];

    const seen = new Set<string>();
    return all.filter((name) => {
      if (seen.has(name)) return false;
      seen.add(name);
      return true;
    });
  };

  const { GLOBAL: global, DIRECT: direct, REJECT: reject } = proxyRecord;

  let groups: IProxyGroupItem[] = Object.values(proxyRecord).reduce<
    IProxyGroupItem[]
  >((acc, each) => {
    if (each?.name !== "GLOBAL" && each?.all) {
      acc.push(
        mergeGroupConfig(each.name, {
          ...each,
          all: uniqueGroupAll(each.all).map((item) => generateItem(item)),
        }) as IProxyGroupItem,
      );
    }

    return acc;
  }, []);

  if (global?.all) {
    const globalGroups: IProxyGroupItem[] = global.all.reduce<
      IProxyGroupItem[]
    >((acc, name) => {
      if (proxyRecord[name]?.all) {
        const g = proxyRecord[name];
        acc.push(
          mergeGroupConfig(g.name, {
            ...g,
            all: uniqueGroupAll(g.all).map((item) => generateItem(item)),
          }) as IProxyGroupItem,
        );
      }
      return acc;
    }, []);

    const globalNames = new Set(globalGroups.map((each) => each.name));
    groups = groups
      .filter((group) => {
        return !globalNames.has(group.name);
      })
      .concat(globalGroups);
  }

  const proxies = [direct, reject].concat(
    Object.values(proxyRecord).filter(
      (p) => !p?.all?.length && p?.name !== "DIRECT" && p?.name !== "REJECT",
    ),
  );

  const _global = mergeGroupConfig("GLOBAL", {
    ...global,
    all: uniqueGroupAll(global?.all).map((item) => generateItem(item)),
  }) as IProxyGroupItem;

  const records: Record<string, IProxyItem> = {};
  for (const name of Object.keys(proxyRecord)) {
    const r = proxyRecord[name];
    if (r) {
      records[name] = r.all
        ? (mergeGroupConfig(name, {
            ...r,
            all: uniqueGroupAll(r.all),
          }) as IProxyItem)
        : (r as IProxyItem);
    }
  }

  return {
    global: _global,
    direct: direct as IProxyItem,
    groups,
    records,
    proxies: (proxies as IProxyItem[]) ?? [],
  };
}

export async function calcuProxyProviders() {
  const providers = await getProxyProviders();
  return Object.fromEntries(
    Object.entries(providers.providers)
      .sort()
      .filter(
        ([_, item]) =>
          item?.vehicleType === "HTTP" || item?.vehicleType === "File",
      ),
  );
}

/**
 * Extract process name from log payload
 * Matches patterns like (xxx.exe) in log messages
 * Example: "[TCP] 198.18.0.1:10369(BaiduNetdiskUnite.exe) --> pan.baidu.com:443"
 */
function extractProcessName(payload: string): string | undefined {
  if (!payload) return undefined;

  // Match process name in parentheses, e.g., (BaiduNetdiskUnite.exe)
  const processMatch = payload.match(/\(([^)]+\.exe)\)/i);
  if (processMatch) {
    return processMatch[1];
  }

  // Match macOS app bundles
  const macMatch = payload.match(/\(([^)]+\.app)\)/i);
  if (macMatch) {
    return macMatch[1];
  }

  // Match process without extension in parentheses (Linux/macOS)
  const linuxMatch = payload.match(/\(([a-zA-Z0-9_-]+)\)/);
  if (linuxMatch) {
    const name = linuxMatch[1];
    // Filter out common non-process patterns
    if (name.length > 2 && !name.includes(".") && !/^\d+$/.test(name)) {
      return name;
    }
  }

  return undefined;
}

function normalizeLogPayload(payload: string): string {
  return payload
    .replace(/\\t/g, "\t")
    .replace(/\\n/g, "\n")
    .replace(/\\r/g, "\r");
}

export async function getRuleProviderPreview(providerName: string) {
  return invoke<IRuleProviderPreview>("get_rule_provider_preview", {
    providerName,
  });
}

export async function getClashLogs() {
  const regex = /time="(.+?)"\s+level=(.+?)\s+msg="(.+?)"/;
  const newRegex = /(.+?)\s+(.+?)\s+(.+)/;
  const logs = await invoke<string[]>("get_clash_logs");

  return logs.reduce<ILogItem[]>((acc, log) => {
    const result = log.match(regex);
    if (result) {
      const [_, _time, type, payload] = result;
      const time = dayjs(_time).format("MM-DD HH:mm:ss");
      const normalizedPayload = normalizeLogPayload(payload);
      const processName = extractProcessName(normalizedPayload);
      acc.push({ time, type, payload: normalizedPayload, processName });
      return acc;
    }

    const result2 = log.match(newRegex);
    if (result2) {
      const [_, time, type, payload] = result2;
      const normalizedPayload = normalizeLogPayload(payload);
      const processName = extractProcessName(normalizedPayload);
      acc.push({ time, type, payload: normalizedPayload, processName });
    }
    return acc;
  }, []);
}

export async function clearLogs() {
  return invoke<void>("clear_logs");
}

export async function getVergeConfig() {
  return invoke<IVergeConfig>("get_verge_config");
}

export async function patchVergeConfig(payload: IVergeConfig) {
  return invoke<void>("patch_verge_config", { payload });
}

export async function getSystemProxy() {
  return invoke<{
    enable: boolean;
    server: string;
    bypass: string;
  }>("get_sys_proxy");
}

export async function getAutotemProxy() {
  try {
    debugLog("[API] Calling get_auto_proxy");
    const result = await invoke<{
      enable: boolean;
      url: string;
    }>("get_auto_proxy");
    debugLog("[API] get_auto_proxy call succeeded:", result);
    return result;
  } catch (error) {
    console.error("[API] get_auto_proxy call failed:", error);
    return {
      enable: false,
      url: "",
    };
  }
}

export async function getAutoLaunchStatus() {
  try {
    return await invoke<boolean>("get_auto_launch_status");
  } catch (error) {
    console.error("Failed to get auto-start status:", error);
    return false;
  }
}

export async function changeClashCore(clashCore: string) {
  return invoke<string | null>("change_clash_core", { clashCore });
}

export async function startCore() {
  return invoke<void>("start_core");
}

export async function stopCore() {
  return invoke<void>("stop_core");
}

export async function restartCore() {
  return invoke<void>("restart_core");
}

export async function restartApp() {
  return invoke<void>("restart_app");
}

export async function getAppDir() {
  return invoke<string>("get_app_dir");
}

export async function openAppDir() {
  return invoke<void>("open_app_dir").catch((err) => showNotice.error(err));
}

export async function openCoreDir() {
  return invoke<void>("open_core_dir").catch((err) => showNotice.error(err));
}

export async function exportTextFile(destination: string, content: string) {
  return invoke<void>("export_text_file", { destination, content });
}

export async function openLogsDir() {
  return invoke<void>("open_logs_dir").catch((err) => showNotice.error(err));
}

export const openWebUrl = async (url: string) => {
  try {
    await invoke("open_web_url", { url });
  } catch (err: any) {
    showNotice.error(err);
  }
};

/** Windows：优先打开经典 firewall.cpl（左侧可进入「允许应用通过防火墙」），失败则打开设置中的防火墙页 */
export async function openWindowsFirewallAllowedAppsSettings() {
  return invoke<void>("open_windows_firewall_allowed_apps_settings").catch(
    (err) => showNotice.error(err),
  );
}

/** Windows：打开系统「代理」设置（手动 HTTP 代理等） */
export async function openSystemNetworkProxySettings() {
  return invoke<void>("open_system_network_proxy_settings").catch((err) =>
    showNotice.error(err),
  );
}

export async function cmdGetProxyDelay(
  name: string,
  timeout: number,
  url?: string,
) {
  // 确保URL不为空
  // 未传 url 时与 delay 默认测速一致
  const testUrl = url || DEFAULT_DELAY_TEST_URL;

  try {
    // 不再在前端编码代理名称，由后端统一处理编码
    const result = await invoke<{ delay: number }>(
      "clash_api_get_proxy_delay",
      {
        name,
        url: testUrl, // 传递经过验证的URL
        timeout,
      },
    );

    // 验证返回结果中是否有delay字段，并且值是一个有效的数字
    if (result && typeof result.delay === "number") {
      return result;
    } else {
      // 返回一个有效的结果对象，但标记为超时
      return { delay: 1e6 };
    }
  } catch {
    // 返回一个有效的结果对象，但标记为错误
    return { delay: 1e6 };
  }
}

export async function cmdTestDelay(url: string) {
  return invoke<number>("test_delay", { url });
}

export async function invoke_uwp_tool() {
  return invoke<void>("invoke_uwp_tool").catch((err) =>
    showNotice.error(err, 1500),
  );
}

export async function getPortableFlag() {
  return invoke<boolean>("get_portable_flag");
}

export async function openDevTools() {
  return invoke("open_devtools");
}

export async function exitApp() {
  return invoke("exit_app");
}

export async function exportDiagnosticInfo() {
  return invoke("export_diagnostic_info");
}

export async function getSystemInfo() {
  return invoke<string>("get_system_info");
}

export async function copyIconFile(
  path: string,
  name: "common" | "sysproxy" | "tun",
) {
  const key = `icon_${name}_update_time`;
  const previousTime = localStorage.getItem(key) || "";

  const currentTime = String(Date.now());
  localStorage.setItem(key, currentTime);

  const iconInfo = {
    name,
    previous_t: previousTime,
    current_t: currentTime,
  };

  return invoke<void>("copy_icon_file", { path, iconInfo });
}

export async function downloadIconCache(url: string, name: string) {
  return invoke<string>("download_icon_cache", { url, name });
}

export async function getNetworkInterfaces() {
  return invoke<string[]>("get_network_interfaces");
}

export async function getSystemHostname() {
  return invoke<string>("get_system_hostname");
}

export async function getNetworkInterfacesInfo() {
  return invoke<INetworkInterface[]>("get_network_interfaces_info");
}

export async function createWebdavBackup() {
  return invoke<void>("create_webdav_backup");
}

export async function createLocalBackup() {
  return invoke<void>("create_local_backup");
}

export async function deleteWebdavBackup(filename: string) {
  return invoke<void>("delete_webdav_backup", { filename });
}

export async function deleteLocalBackup(filename: string) {
  return invoke<void>("delete_local_backup", { filename });
}

export async function restoreWebDavBackup(filename: string) {
  return invoke<void>("restore_webdav_backup", { filename });
}

export async function restoreLocalBackup(filename: string) {
  return invoke<void>("restore_local_backup", { filename });
}

export async function importLocalBackup(source: string) {
  return invoke<string>("import_local_backup", { source });
}

export async function exportLocalBackup(filename: string, destination: string) {
  return invoke<void>("export_local_backup", { filename, destination });
}

export async function saveWebdavConfig(
  url: string,
  username: string,
  password: string,
) {
  return invoke<void>("save_webdav_config", {
    url,
    username,
    password,
  });
}

export async function listWebDavBackup() {
  const list: IWebDavFile[] = await invoke<IWebDavFile[]>("list_webdav_backup");
  list.map((item) => {
    item.filename = item.href.split("/").pop() as string;
  });
  return list;
}

export interface ConnectivityWebdavSyncResult {
  deviceCount: number;
  proxyCount: number;
  lastSyncAt: number;
  uploaded: ConnectivityPulledDevice;
  pulled: ConnectivityPulledDevice[];
  skipped: string[];
}

export async function mergeConnectivityStatsWebdav() {
  return invoke<ConnectivityWebdavSyncResult>(
    "merge_connectivity_stats_webdav",
  );
}

export async function connectivityLastSyncAt() {
  return invoke<number>("connectivity_last_sync_at");
}

export interface ConnectivityPulledDevice {
  device: string;
  updatedAt: number;
  proxyCount: number;
}

export interface ConnectivityMergeStatus {
  phase: "idle" | "running" | "success" | "partial" | "failed";
  progress: number;
  finishedAt: number;
  error?: string | null;
  uploaded?: ConnectivityPulledDevice | null;
  pulled: ConnectivityPulledDevice[];
  skipped: string[];
}

export const CONNECTIVITY_MERGE_STATUS_EVENT =
  "verge://connectivity-merge-status";

export async function connectivityMergeStatus() {
  return invoke<ConnectivityMergeStatus>("connectivity_merge_status");
}

export async function listLocalBackup() {
  return invoke<ILocalBackupFile[]>("list_local_backup");
}

export async function scriptValidateNotice(status: string, msg: string) {
  return invoke<void>("script_validate_notice", { status, msg });
}

export async function validateScriptFile(filePath: string) {
  return invoke<boolean>("validate_script_file", { filePath });
}

// 获取当前运行模式
export const getRunningMode = async () => {
  return invoke<string>("get_running_mode");
};

// 获取应用运行时间
export const getAppUptime = async () => {
  return invoke<number>("get_app_uptime");
};

// 安装系统服务
export const installService = async () => {
  return invoke<void>("install_service");
};

// 卸载系统服务
export const uninstallService = async () => {
  return invoke<void>("uninstall_service");
};

// 重装系统服务
export const reinstallService = async () => {
  return invoke<void>("reinstall_service");
};

// 修复系统服务
export const repairService = async () => {
  return invoke<void>("repair_service");
};

// 系统服务是否可用（Sidecar 模式下未安装服务时失败为预期，不刷控制台）
export const isServiceAvailable = async () => {
  try {
    return await invoke<boolean>("is_service_available");
  } catch {
    return false;
  }
};
export const entry_lightweight_mode = async () => {
  return invoke<void>("entry_lightweight_mode");
};

export const exit_lightweight_mode = async () => {
  return invoke<void>("exit_lightweight_mode");
};

export const isAdmin = async () => {
  try {
    return await invoke<boolean>("app_is_admin");
  } catch (error) {
    console.error("Failed to check administrator privileges:", error);
    return false;
  }
};

export async function getNextUpdateTime(uid: string) {
  return invoke<number | null>("get_next_update_time", { uid });
}

export const isPortInUse = async (port: number) => {
  try {
    return await invoke<boolean>("is_port_in_use", { port });
  } catch (error) {
    console.error("Failed to check port usage:", error);
    return false;
  }
};

export async function getProxyPricingFile() {
  return invoke<string>("get_proxy_pricing_file");
}

export async function saveProxyPricingFile(rawJson: string) {
  return invoke<void>("save_proxy_pricing_file", { rawJson });
}

export async function uploadProxyPricingWebdav() {
  return invoke<void>("upload_proxy_pricing_webdav");
}

export async function downloadProxyPricingWebdav() {
  return invoke<string | null>("download_proxy_pricing_webdav");
}

export const UPDATE_PROGRESS_EVENT = "rocketx://update-progress";

export type AppUpdateStage =
  | "idle"
  | "connecting"
  | "downloading"
  | "verifying"
  | "readyToInstall"
  | "installing"
  | "completed"
  | "cancelled"
  | "error";

export interface AppUpdateSnapshot {
  taskId: number;
  version: string;
  stage: AppUpdateStage;
  downloadedBytes: number;
  totalBytes: number | null;
  percent: number | null;
  error: string | null;
  silent?: boolean;
  needsElevation?: boolean;
}

export interface AppUpdateRequest {
  version: string;
  urls: string[];
  expectedSha256?: string;
  expectedSize?: number;
}

export async function fetchAppUpdateManifest() {
  return invoke<string>("fetch_app_update_manifest");
}

export async function startAppUpdate(request: AppUpdateRequest) {
  return invoke<AppUpdateSnapshot>("start_app_update", { request });
}

export async function cancelAppUpdate() {
  return invoke<AppUpdateSnapshot>("cancel_app_update");
}

export async function getAppUpdateStatus() {
  return invoke<AppUpdateSnapshot>("get_app_update_status");
}

export async function installStagedAppUpdate() {
  return invoke<AppUpdateSnapshot>("install_staged_app_update");
}

export async function setIgnoredAppUpdateVersion(version: string) {
  return invoke<void>("set_ignored_app_update_version", { version });
}
