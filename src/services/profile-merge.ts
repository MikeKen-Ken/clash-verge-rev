import YAML from "js-yaml";
import { mutate } from "swr";

import {
  createProfile,
  deleteProfile,
  enhanceProfiles,
  exportRuntimeYamlWebdav,
  getProfiles,
  getVergeConfig,
  patchProfile,
  patchProfilesConfig,
  readProfileFile,
  saveProfileFile,
} from "@/services/cmds";
import { showNotice } from "@/services/notice-service";
import {
  resolveFlag,
  sortProxiesByConnectivity,
} from "@/services/proxy-region-sort";
import {
  isHttpsWebdavUrl,
  isWebdavConfigured,
} from "@/services/webdav-status";
import { debugLog } from "@/utils/debug";

const TRAFFIC_NODE_REGEX = /剩余流量|套餐到期|traffic|expire/i;
const LOCAL_BACKUP_DESC = "auto backup before merge";
const LOCAL_BACKUP_NAME_PATTERN = /^Local-backup-\d+$/i;
const LOCAL_BACKUP_KEEP = 2;

export const LOCAL_ALL_MERGE_NAME = "Local-All";
export const LOCAL_ALL_MERGE_DESC = "auto managed all-nodes merge variant";
const MANAGED_RUNTIME_UID = "LRuntimeYaml";
const MANAGED_RUNTIME_DESC = "Managed WebDAV runtime YAML slot";
const MANAGED_RUNTIME_ALL_UID = "LRuntimeYamlAll";
const MANAGED_RUNTIME_ALL_DESC = "Managed WebDAV runtime YAML slot (all nodes)";

export const MERGE_INCLUSION_STORAGE_KEY = "profiles.mergeInclusion";
export const UDP_FILTER_STORAGE_KEY = "profiles.udpFilterEnabled";

const buildGeneratedName = (
  flag: string,
  sourceName: string,
  index: number,
) => {
  const cleanedSourceName = sourceName.trim();
  const suffix = String(index).padStart(2, "0");
  return cleanedSourceName
    ? `${flag} ${cleanedSourceName} ${suffix}`
    : `${flag} ${suffix}`;
};

const ensureUniqueName = (baseName: string, usedNames: Set<string>) => {
  if (!usedNames.has(baseName)) {
    usedNames.add(baseName);
    return baseName;
  }

  let duplicateIndex = 2;
  let nextName = `${baseName} #${duplicateIndex}`;
  while (usedNames.has(nextName)) {
    duplicateIndex += 1;
    nextName = `${baseName} #${duplicateIndex}`;
  }
  usedNames.add(nextName);
  return nextName;
};

const isValidProxyNode = (proxy: any) => {
  if (!proxy || typeof proxy !== "object") return false;
  if (typeof proxy.name !== "string" || !proxy.name.trim()) return false;
  if (TRAFFIC_NODE_REGEX.test(proxy.name)) return false;
  if (proxy.server === "127.0.0.1") return false;
  return true;
};

export const isLocalMergeBackup = (item: IProfileItem) =>
  item.type === "local" &&
  (LOCAL_BACKUP_NAME_PATTERN.test(item.name || "") ||
    item.desc === LOCAL_BACKUP_DESC);

export const isLocalAllMergeProfile = (item: IProfileItem) =>
  item.type === "local" &&
  (item.desc === LOCAL_ALL_MERGE_DESC || item.name === LOCAL_ALL_MERGE_NAME);

export const isManagedPrimaryRuntimeSlot = (item: IProfileItem) =>
  item.type === "local" &&
  ((item.uid?.startsWith(MANAGED_RUNTIME_UID) &&
    !item.uid?.startsWith(MANAGED_RUNTIME_ALL_UID)) ||
    item.desc === MANAGED_RUNTIME_DESC);

export const isManagedAllRuntimeSlot = (item: IProfileItem) =>
  item.type === "local" &&
  (item.uid?.startsWith(MANAGED_RUNTIME_ALL_UID) ||
    item.desc === MANAGED_RUNTIME_ALL_DESC);

export const isManagedRuntimeSlot = (item: IProfileItem) =>
  isManagedPrimaryRuntimeSlot(item) || isManagedAllRuntimeSlot(item);

export const isHiddenCompanionProfile = (item: IProfileItem) =>
  isLocalAllMergeProfile(item) || isManagedAllRuntimeSlot(item);

export const isPrimaryMergeTarget = (item: IProfileItem) =>
  item.type === "local" &&
  !isLocalMergeBackup(item) &&
  !isManagedRuntimeSlot(item) &&
  !isLocalAllMergeProfile(item);

export const isUdpSupportedProxy = (proxy: any): boolean => {
  if (!proxy || typeof proxy !== "object") return false;
  if (proxy.udp === false) return false;
  const type = String(proxy.type || "").toLowerCase();
  return type !== "http" && type !== "ssh";
};

export const loadUdpFilterEnabled = (): boolean => {
  try {
    return localStorage.getItem(UDP_FILTER_STORAGE_KEY) !== "false";
  } catch {
    return true;
  }
};

export const saveUdpFilterEnabled = (enabled: boolean): void => {
  try {
    localStorage.setItem(UDP_FILTER_STORAGE_KEY, enabled ? "true" : "false");
  } catch {
    // ignore storage errors
  }
};

export const filterMergeProfileItems = (items: IProfileItem[] | undefined) =>
  (items || []).filter(
    (item): item is IProfileItem =>
      !!item && (item.type === "local" || item.type === "remote"),
  );

export const loadMergeInclusionMap = (): Record<string, boolean> => {
  try {
    const raw = localStorage.getItem(MERGE_INCLUSION_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== "object" || parsed === null) return {};
    return parsed as Record<string, boolean>;
  } catch {
    return {};
  }
};

const rotateLocalBackups = async (targetRaw: string) => {
  // 必须从后端拉取最新列表，避免 SWR/React 闭包中的 profileItems 过期导致重复创建备份
  const freshProfiles = await getProfiles();
  const localItems = filterMergeProfileItems(freshProfiles?.items).filter(
    (item) => item.type === "local",
  );
  const backups = localItems.filter(isLocalMergeBackup);
  backups.sort((a, b) => (b.updated || 0) - (a.updated || 0));

  // 删除多余备份，仅保留最近两个（第三个将由本次新建）
  const keep = backups.slice(0, LOCAL_BACKUP_KEEP);
  const remove = backups.slice(LOCAL_BACKUP_KEEP);
  for (const item of remove) {
    await deleteProfile(item.uid);
  }

  const older = keep[1];
  const newer = keep[0];

  if (older) {
    await patchProfile(older.uid, { name: "Local-backup-0" });
  }
  if (newer) {
    await patchProfile(newer.uid, { name: "Local-backup-1" });
  }

  await createProfile(
    {
      type: "local",
      name: "Local-backup-2",
      desc: LOCAL_BACKUP_DESC,
      url: "",
      option: {
        with_proxy: false,
        self_proxy: false,
      },
    },
    targetRaw,
  );
};

async function uploadMergedRuntimeYaml() {
  try {
    const verge = await getVergeConfig();
    if (!isWebdavConfigured(verge) || !isHttpsWebdavUrl(verge?.webdav_url)) {
      return;
    }
    await exportRuntimeYamlWebdav();
  } catch (error) {
    console.error("[ProfileMerge] runtime YAML upload failed", error);
    const message = error instanceof Error ? error.message : String(error);
    showNotice.error(`Failed to upload runtime YAML: ${message}`);
  }
}

let mergeInFlight: Promise<void> | null = null;

export function generateMergedProfile(
  inclusionOverride?: Record<string, boolean>,
): Promise<void> {
  if (mergeInFlight) return mergeInFlight;
  mergeInFlight = runGenerateMergedProfile(inclusionOverride).finally(() => {
    mergeInFlight = null;
  });
  return mergeInFlight;
}

const buildMergedYamlVariant = (
  baseYaml: Record<string, any>,
  proxies: any[],
): string => {
  const cloned = YAML.load(
    YAML.dump(baseYaml, { lineWidth: -1, noRefs: true }),
  ) as Record<string, any>;
  const names = proxies.map((proxy) => String(proxy.name));
  const profileGroups = Array.isArray(cloned["proxy-groups"])
    ? cloned["proxy-groups"]
    : [];
  const firstNodeGroup = profileGroups.find(
    (group: any) => group?.name === "🚀 节点选择",
  );
  if (firstNodeGroup && typeof firstNodeGroup === "object") {
    firstNodeGroup.proxies = names;
  }
  cloned.proxies = proxies;
  return YAML.dump(cloned, {
    lineWidth: -1,
    noRefs: true,
  });
};

async function runGenerateMergedProfile(
  inclusionOverride?: Record<string, boolean>,
) {
  showNotice.info("Starting profile merge", 1500);
  const freshProfiles = await getProfiles();
  const items = filterMergeProfileItems(freshProfiles?.items);
  const inclusion = inclusionOverride ?? loadMergeInclusionMap();
  const targetIndex = items.findIndex(isPrimaryMergeTarget);
  if (targetIndex === -1) {
    showNotice.error("No local target profile found");
    return;
  }

  const targetProfile = items[targetIndex];
  const sourceProfiles = items
    .slice(targetIndex + 1)
    .filter((item) => item.type === "remote" && inclusion[item.uid] !== false);

  if (!sourceProfiles.length) {
    showNotice.error("No remote subscriptions selected for merging");
    return;
  }

  try {
    const targetRaw = await readProfileFile(targetProfile.uid);
    const targetYaml = YAML.load(targetRaw) as Record<string, any>;
    if (!targetYaml || typeof targetYaml !== "object") {
      throw new Error("Target profile content is invalid");
    }

    const generatedProxies: any[] = [];
    const usedNames = new Set<string>();

    for (const source of sourceProfiles) {
      const sourceRaw = await readProfileFile(source.uid);
      const sourceYaml = YAML.load(sourceRaw) as Record<string, any>;
      const sourceProxies = Array.isArray(sourceYaml?.proxies)
        ? sourceYaml.proxies.filter(isValidProxyNode)
        : [];

      const sourceDisplayName = source.name || source.desc || source.uid;
      const localFlagCounters = new Map<string, number>();
      let droppedCount = 0;

      for (const proxy of sourceProxies) {
        const proxyName = String(proxy?.name || "");
        const flag = resolveFlag(proxyName);
        // 中文关键字未命中：归属无法确定，直接丢弃，不进入合并结果
        if (!flag) {
          droppedCount += 1;
          continue;
        }
        const nextIndex = (localFlagCounters.get(flag) || 0) + 1;
        localFlagCounters.set(flag, nextIndex);
        const baseName = buildGeneratedName(flag, sourceDisplayName, nextIndex);
        const generatedName = ensureUniqueName(baseName, usedNames);

        generatedProxies.push({
          ...proxy,
          name: generatedName,
        });
      }

      if (droppedCount > 0) {
        debugLog(
          `[ProfileMerge] ${sourceDisplayName}: skipped ${droppedCount} nodes without a matching country keyword`,
        );
      }
    }

    if (!generatedProxies.length) {
      throw new Error("No valid proxies generated from source subscriptions");
    }

    const allSortedProxies = sortProxiesByConnectivity(
      generatedProxies,
      (proxy) => String(proxy?.name || ""),
    );
    const udpCandidates = allSortedProxies.filter(isUdpSupportedProxy);
    const udpSortedProxies =
      udpCandidates.length > 0 ? udpCandidates : allSortedProxies;
    if (udpCandidates.length === 0) {
      debugLog(
        "[ProfileMerge] No UDP-capable nodes matched filter; falling back to all nodes",
      );
    }

    const udpText = buildMergedYamlVariant(targetYaml, udpSortedProxies);
    const allText = buildMergedYamlVariant(targetYaml, allSortedProxies);

    await rotateLocalBackups(targetRaw);

    await saveProfileFile(targetProfile.uid, udpText);

    const companionOption = targetProfile.option ?? {
      with_proxy: false,
      self_proxy: false,
    };
    const existingCompanion = items.find(isLocalAllMergeProfile);
    let companionUid = existingCompanion?.uid;
    if (companionUid) {
      await saveProfileFile(companionUid, allText);
      await patchProfile(companionUid, {
        name: LOCAL_ALL_MERGE_NAME,
        desc: LOCAL_ALL_MERGE_DESC,
        option: companionOption,
      });
    } else {
      await createProfile(
        {
          type: "local",
          name: LOCAL_ALL_MERGE_NAME,
          desc: LOCAL_ALL_MERGE_DESC,
          url: "",
          option: companionOption,
        },
        allText,
      );
      const afterCreate = await getProfiles();
      companionUid = filterMergeProfileItems(afterCreate?.items).find(
        isLocalAllMergeProfile,
      )?.uid;
    }

    const filterUdp = loadUdpFilterEnabled();
    const desiredUid = filterUdp
      ? targetProfile.uid
      : (companionUid ?? targetProfile.uid);
    if (freshProfiles?.current !== desiredUid) {
      await patchProfilesConfig({ current: desiredUid });
    } else {
      await enhanceProfiles();
    }
    await mutate("getProfiles");
    showNotice.success(
      `Merge complete: processed ${sourceProfiles.length} remote profiles`,
      3000,
    );
    await uploadMergedRuntimeYaml();
  } catch (err: any) {
    showNotice.error(
      `Failed to generate merged profile: ${String(err?.message || err)}`,
    );
  }
}

export async function switchUdpFilterMode(enabled: boolean): Promise<boolean> {
  saveUdpFilterEnabled(enabled);
  const freshProfiles = await getProfiles();
  const items = filterMergeProfileItems(freshProfiles?.items);
  const currentUid = freshProfiles?.current;

  const primary = items.find(isPrimaryMergeTarget);
  const companion = items.find(isLocalAllMergeProfile);
  const primarySlot = items.find(isManagedPrimaryRuntimeSlot);
  const allSlot = items.find(isManagedAllRuntimeSlot);

  const isOnMergedPair =
    Boolean(primary && companion) &&
    (currentUid === primary?.uid || currentUid === companion?.uid);
  const isOnRuntimePair =
    Boolean(primarySlot) &&
    (currentUid === primarySlot?.uid || currentUid === allSlot?.uid);

  if (isOnMergedPair || (primary && !isOnRuntimePair)) {
    if (!primary) return false;
    if (enabled) {
      if (currentUid !== primary.uid) {
        await patchProfilesConfig({ current: primary.uid });
      }
      await mutate("getProfiles");
      return true;
    }
    if (companion) {
      if (currentUid !== companion.uid) {
        await patchProfilesConfig({ current: companion.uid });
      }
      await mutate("getProfiles");
      return true;
    }
    await generateMergedProfile();
    return true;
  }

  if (primarySlot) {
    if (enabled) {
      if (currentUid !== primarySlot.uid) {
        await patchProfilesConfig({ current: primarySlot.uid });
      }
      await mutate("getProfiles");
      return true;
    }
    if (allSlot) {
      if (currentUid !== allSlot.uid) {
        await patchProfilesConfig({ current: allSlot.uid });
      }
      await mutate("getProfiles");
      return true;
    }
    saveUdpFilterEnabled(true);
    showNotice.error(
      "All-nodes runtime YAML has not been synced yet; please re-merge and upload first",
    );
    return false;
  }

  return false;
}
