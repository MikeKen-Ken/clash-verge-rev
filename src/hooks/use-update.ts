import useSWR, { SWRConfiguration } from "swr";

import {
  IGNORED_UPDATE_VERSION_KEY,
  isVersionIgnored,
} from "@/services/auto-update-policy";
import { checkForkUpdate, type ForkUpdateInfo } from "@/services/fork-update";
import { useSetUpdateState } from "@/services/states";

export type UpdateInfo = ForkUpdateInfo;

const readIgnoredVersion = (): string => {
  try {
    return localStorage.getItem(IGNORED_UPDATE_VERSION_KEY) ?? "";
  } catch {
    return "";
  }
};

/**
 * 检查更新 Hook：默认不自动请求，由 AutoUpdateBridge 或用户手动调用 checkUpdate() 触发。
 * 同步更新全局 UpdateState 红点标识。
 */
export const useUpdate = (
  _enabled: boolean = false,
  options?: SWRConfiguration,
) => {
  const setUpdateState = useSetUpdateState();

  const {
    data: updateInfo,
    mutate,
    isValidating,
  } = useSWR("checkForkUpdate", checkForkUpdate, {
    errorRetryCount: 1,
    revalidateOnMount: false,
    revalidateIfStale: false,
    revalidateOnFocus: false,
    revalidateOnReconnect: false,
    refreshInterval: 0,
    ...options,
  });

  const checkUpdate = async (): Promise<UpdateInfo | null> => {
    const result = await checkForkUpdate();
    await mutate(result, { revalidate: false, populateCache: true });
    if (!result) {
      setUpdateState(false);
    } else {
      const ignored = isVersionIgnored(readIgnoredVersion(), result.version);
      setUpdateState(!ignored);
    }
    return result;
  };

  return {
    updateInfo,
    checkUpdate,
    loading: isValidating,
  };
};
