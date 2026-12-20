import { createContext, use, useMemo } from "react";
import {
  BaseConfig,
  ProxyProvider,
  Rule,
  RuleProvider,
} from "tauri-plugin-mihomo-api";

export interface AppProxyDataContextType {
  proxies: any;
  refreshProxy: () => Promise<any>;
}

export interface AppStaticDataContextType {
  clashConfig: BaseConfig;
  rules: Rule[];
  sysproxy: any;
  runningMode?: string;
  uptime: number;
  proxyProviders: Record<string, ProxyProvider>;
  ruleProviders: Record<string, RuleProvider>;
  systemProxyAddress: string;

  refreshProxy: () => Promise<any>;
  refreshClashConfig: () => Promise<any>;
  refreshRules: () => Promise<any>;
  refreshSysproxy: () => Promise<any>;
  refreshProxyProviders: () => Promise<any>;
  refreshRuleProviders: () => Promise<any>;
  refreshAll: () => Promise<any>;
  enableRulesFetch: () => void;
  enableRuleProvidersFetch: () => void;
}

export interface AppDataContextType extends AppStaticDataContextType {
  proxies: any;
}

export interface ConnectionWithSpeed extends IConnectionsItem {
  curUpload: number;
  curDownload: number;
}

export interface ConnectionSpeedData {
  id: string;
  upload: number;
  download: number;
  timestamp: number;
}

export const AppProxyDataContext =
  createContext<AppProxyDataContextType | null>(null);
export const AppStaticDataContext =
  createContext<AppStaticDataContextType | null>(null);
export const AppDataContext = createContext<AppDataContextType | null>(null);

export const useAppProxies = () => {
  const context = use(AppProxyDataContext);
  if (!context) {
    throw new Error("useAppProxies must be used within AppDataProvider");
  }
  return context;
};

export const useAppStaticData = () => {
  const context = use(AppStaticDataContext);
  if (!context) {
    throw new Error("useAppStaticData must be used within AppDataProvider");
  }
  return context;
};

export const useAppData = (): AppDataContextType => {
  const proxyCtx = use(AppProxyDataContext);
  const staticCtx = use(AppStaticDataContext);

  if (!proxyCtx || !staticCtx) {
    throw new Error("useAppData must be used within AppDataProvider");
  }

  return useMemo(
    () => ({
      ...staticCtx,
      proxies: proxyCtx.proxies,
      refreshProxy: proxyCtx.refreshProxy,
    }),
    [proxyCtx.proxies, proxyCtx.refreshProxy, staticCtx],
  );
};
