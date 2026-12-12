import { getVergeConfig } from "./cmds";
import { cacheLanguage, FALLBACK_LANGUAGE, initializeLanguage } from "./i18n";
import { hydrateConnectivityStatsFromDisk } from "./proxy-connectivity-stats";
import { hydrateProxyPricingFromDisk } from "./proxy-pricing";
import { flushConnectivityPersistenceSync } from "./proxy-connectivity-sync";
import {
  applyConnectionTableUiFromBackupFile,
  applyGroupRegionFilterFromBackupFile,
  applyGroupSubscriptionInclusionFromBackupFile,
} from "./ui-preferences-backup";

let vergeConfigCache: IVergeConfig | null | undefined;

const detectSystemTheme = (): "light" | "dark" => {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function")
    return "light";
  return window.matchMedia("(prefers-color-scheme: dark)").matches
    ? "dark"
    : "light";
};

const getThemeModeFromWindow = (): IVergeConfig["theme_mode"] | undefined => {
  if (typeof window === "undefined") return undefined;
  const mode = (
    window as typeof window & {
      __VERGE_INITIAL_THEME_MODE?: unknown;
    }
  ).__VERGE_INITIAL_THEME_MODE;
  if (mode === "light" || mode === "dark" || mode === "system") {
    return mode;
  }
  return undefined;
};

export const resolveThemeMode = (
  vergeConfig?: IVergeConfig | null,
): "light" | "dark" => {
  const initialMode = vergeConfig?.theme_mode ?? getThemeModeFromWindow();
  if (initialMode === "dark" || initialMode === "light") {
    return initialMode;
  }
  return detectSystemTheme();
};

export const setPreloadConfig = (config: IVergeConfig | null) => {
  vergeConfigCache = config;
};

export const getPreloadConfig = () => vergeConfigCache;

export const preloadConfig = async () => {
  try {
    const config = await getVergeConfig();
    setPreloadConfig(config);
    return config;
  } catch (error) {
    console.warn("[preload.ts] Failed to read Verge config:", error);
    setPreloadConfig(null);
    return null;
  }
};

/** 仅中文：忽略本地缓存、配置与系统语言，始终加载 zh */
export const preloadLanguage = async (
  _vergeConfig?: IVergeConfig | null,
  _loadConfig?: () => Promise<IVergeConfig | null>,
) => {
  cacheLanguage(FALLBACK_LANGUAGE);
  return FALLBACK_LANGUAGE;
};

export const preloadUiPreferences = async () => {
  try {
    await applyConnectionTableUiFromBackupFile();
    await applyGroupSubscriptionInclusionFromBackupFile();
    await applyGroupRegionFilterFromBackupFile();
    await hydrateProxyPricingFromDisk();
    await hydrateConnectivityStatsFromDisk();
  } catch (error) {
    console.warn("[preload.ts] Failed to load UI preferences:", error);
  }
};

export const preloadAppData = async () => {
  const configPromise = preloadConfig();
  const initialLanguage = await preloadLanguage(undefined, () => configPromise);
  const [config] = await Promise.all([
    configPromise,
    initializeLanguage(initialLanguage),
    preloadUiPreferences(),
    flushConnectivityPersistenceSync(),
  ]);
  const initialThemeMode = resolveThemeMode(config);
  return { initialThemeMode };
};
