import { useEffect, useMemo, useReducer } from "react";

import { useRuntimeConfig } from "@/hooks/use-clash";
import { useVerge } from "@/hooks/use-verge";
import { useAppData } from "@/providers/app-data-context";
import delayManager, { DEFAULT_GROUP_TIMEOUT_MS } from "@/services/delay";
import { subscribeConnectivityStats } from "@/services/proxy-connectivity-stats";
import { buildConnectivityScoreContext } from "@/services/proxy-region-sort";

import { filterSort } from "./use-filter-sort";
import {
  DEFAULT_STATE,
  useHeadStateNew,
  type HeadState,
} from "./use-head-state";
import { useWindowWidth } from "./use-window-width";

const UNAVAILABLE_FILTER_DELAY_LISTENER = "proxy-unavailable-filter";

// 定义代理项接口
interface IProxyItem {
  name: string;
  type: string;
  udp: boolean;
  xudp: boolean;
  tfo: boolean;
  mptcp: boolean;
  smux: boolean;
  history: {
    time: string;
    delay: number;
  }[];
  provider?: string;
  testUrl?: string;
  [key: string]: any; // 添加索引签名以适应其他可能的属性
}

// 代理组类型
type ProxyGroup = {
  name: string;
  type: string;
  udp: boolean;
  xudp: boolean;
  tfo: boolean;
  mptcp: boolean;
  smux: boolean;
  history: {
    time: string;
    delay: number;
  }[];
  now: string;
  all: IProxyItem[];
  hidden?: boolean;
  icon?: string;
  testUrl?: string;
  provider?: string;
  timeout?: number;
  selectedTimeout?: number;
  connectTimes?: number;
  maxConnectTimes?: number;
  fixed?: string;
};

export interface IRenderItem {
  // 组 | head | item | empty | item col
  type: 0 | 1 | 2 | 3 | 4;
  key: string;
  group: ProxyGroup;
  proxy?: IProxyItem;
  col?: number;
  proxyCol?: IProxyItem[];
  headState?: HeadState;
  // 新增支持图标和其他元数据
  icon?: string;
  provider?: string;
  testUrl?: string;
}

// 优化列布局计算 - 最大20列
const calculateColumns = (width: number, configCol: number): number => {
  // 如果配置了固定列数（1-20，排除6因为6是自动模式）
  if (configCol > 0 && configCol !== 6 && configCol <= 20) {
    return Math.min(configCol, 20);
  }

  // 自动模式：根据窗口宽度计算，最大20列
  if (width > 3840) return 20; // 4K+ 显示器
  if (width > 3200) return 16;
  if (width > 2560) return 14;
  if (width > 1920) return 10;
  if (width > 1450) return 8;
  if (width > 1024) return 6;
  if (width > 900) return 4;
  if (width >= 600) return 4;
  return 1;
};

// 优化分组逻辑
const groupProxies = <T = any>(list: T[], size: number): T[][] => {
  return list.reduce((acc, item) => {
    const lastGroup = acc[acc.length - 1];
    if (!lastGroup || lastGroup.length >= size) {
      acc.push([item]);
    } else {
      lastGroup.push(item);
    }
    return acc;
  }, [] as T[][]);
};

export const useRenderList = (
  mode: string,
  isChainMode?: boolean,
  selectedGroup?: string | null,
  regionFilter?: string,
  hideUnavailableNodes = false,
  searchQuery?: string,
) => {
  // 使用全局数据提供者
  const { proxies: proxiesData, refreshProxy } = useAppData();
  const { verge } = useVerge();
  const { width } = useWindowWidth();
  const [headStates, setHeadState] = useHeadStateNew();
  const [delayRevision, bumpDelayRevision] = useReducer(
    (revision: number) => revision + 1,
    0,
  );
  const [statsRevision, bumpStatsRevision] = useReducer(
    (revision: number) => revision + 1,
    0,
  );

  useEffect(() => subscribeConnectivityStats(bumpStatsRevision), []);

  useEffect(() => {
    if (!hideUnavailableNodes) return;

    delayManager.setGroupListener(
      UNAVAILABLE_FILTER_DELAY_LISTENER,
      bumpDelayRevision,
    );
    return () => {
      delayManager.removeGroupListener(UNAVAILABLE_FILTER_DELAY_LISTENER);
    };
  }, [hideUnavailableNodes]);

  // 获取运行时配置用于链式代理模式
  const { data: runtimeConfig } = useRuntimeConfig(!!isChainMode);

  // 计算列数
  const col = useMemo(
    () => calculateColumns(width, verge?.proxy_layout_column || 6),
    [width, verge?.proxy_layout_column],
  );

  // 确保代理数据加载
  useEffect(() => {
    if (!proxiesData) return;
    const { groups, proxies } = proxiesData;

    if (
      (mode === "rule" && !groups.length) ||
      (mode === "global" && proxies.length < 2)
    ) {
      const handle = setTimeout(() => refreshProxy(), 500);
      return () => clearTimeout(handle);
    }
  }, [proxiesData, mode, refreshProxy]);

  // 处理渲染列表
  const renderList: IRenderItem[] = useMemo(() => {
    // Rebuild when a delay test or a connectivity merge changes order.
    void delayRevision;
    void statsRevision;
    if (!proxiesData) return [];

    // 链式代理模式下，显示代理组和其节点
    if (isChainMode && runtimeConfig && mode === "rule") {
      // 使用正常的规则模式代理组
      const allGroups = proxiesData.groups.length
        ? proxiesData.groups
        : proxiesData.global
          ? [proxiesData.global]
          : [];

      // 如果选择了特定代理组，只显示该组的节点
      if (selectedGroup) {
        const targetGroup = allGroups.find(
          (g: any) => g.name === selectedGroup,
        );
        if (targetGroup) {
          const proxies = filterSort(
            targetGroup.all,
            targetGroup.name,
            "",
            0,
            targetGroup?.timeout ?? DEFAULT_GROUP_TIMEOUT_MS,
            undefined,
            targetGroup.type,
          );

          if (col > 1) {
            return groupProxies(proxies, col).map((proxyCol, colIndex) => ({
              type: 4,
              key: `chain-col-${selectedGroup}-${colIndex}`,
              group: targetGroup,
              headState: DEFAULT_STATE,
              col,
              proxyCol,
              provider: proxyCol[0]?.provider,
            }));
          } else {
            return proxies.map((proxy) => ({
              type: 2,
              key: `chain-${selectedGroup}-${proxy!.name}`,
              group: targetGroup,
              proxy,
              headState: DEFAULT_STATE,
              provider: proxy.provider,
            }));
          }
        }
        return [];
      }

      // 如果没有选择特定组，显示第一个组的节点（如果有组的话）
      if (allGroups.length > 0) {
        const firstGroup = allGroups[0];
        const proxies = filterSort(
          firstGroup.all,
          firstGroup.name,
          "",
          0,
          firstGroup?.timeout ?? DEFAULT_GROUP_TIMEOUT_MS,
          undefined,
          firstGroup.type,
        );

        if (col > 1) {
          return groupProxies(proxies, col).map((proxyCol, colIndex) => ({
            type: 4,
            key: `chain-col-first-${colIndex}`,
            group: firstGroup,
            headState: DEFAULT_STATE,
            col,
            proxyCol,
            provider: proxyCol[0]?.provider,
          }));
        } else {
          return proxies.map((proxy) => ({
            type: 2,
            key: `chain-first-${proxy!.name}`,
            group: firstGroup,
            proxy,
            headState: DEFAULT_STATE,
            provider: proxy.provider,
          }));
        }
      }

      // 如果没有组，显示所有节点
      const allProxies: IProxyItem[] = allGroups.flatMap(
        (group: any) => group.all,
      );

      // 为每个节点获取延迟信息
      const proxiesWithDelay = allProxies.map((proxy) => {
        const delay = delayManager.getDelay(proxy.name, "chain-mode");
        return {
          ...proxy,
          // 如果delayManager有延迟数据，更新history
          history:
            delay >= 0
              ? [{ time: new Date().toISOString(), delay }]
              : proxy.history || [],
        };
      });

      // 创建一个虚拟的组来容纳所有节点
      const virtualGroup: ProxyGroup = {
        name: "All Proxies",
        type: "Selector",
        udp: false,
        xudp: false,
        tfo: false,
        mptcp: false,
        smux: false,
        history: [],
        now: "",
        all: proxiesWithDelay,
      };

      if (col > 1) {
        return groupProxies(proxiesWithDelay, col).map(
          (proxyCol, colIndex) => ({
            type: 4,
            key: `chain-col-all-${colIndex}`,
            group: virtualGroup,
            headState: DEFAULT_STATE,
            col,
            proxyCol,
            provider: proxyCol[0]?.provider,
          }),
        );
      } else {
        return proxiesWithDelay.map((proxy) => ({
          type: 2,
          key: `chain-all-${proxy.name}`,
          group: virtualGroup,
          proxy,
          headState: DEFAULT_STATE,
          provider: proxy.provider,
        }));
      }
    }

    // 链式代理模式下的其他模式（如global）仍显示所有节点
    if (isChainMode && runtimeConfig) {
      // 从运行时配置直接获取 proxies 列表 (需要类型断言)
      const allProxies: IProxyItem[] = Object.values(
        (runtimeConfig as any).proxies || {},
      );

      // 为每个节点获取延迟信息
      const proxiesWithDelay = allProxies.map((proxy) => {
        const delay = delayManager.getDelay(proxy.name, "chain-mode");
        return {
          ...proxy,
          // 如果delayManager有延迟数据，更新history
          history:
            delay >= 0
              ? [{ time: new Date().toISOString(), delay }]
              : proxy.history || [],
        };
      });

      // 创建一个虚拟的组来容纳所有节点
      const virtualGroup: ProxyGroup = {
        name: "All Proxies",
        type: "Selector",
        udp: false,
        xudp: false,
        tfo: false,
        mptcp: false,
        smux: false,
        history: [],
        now: "",
        all: proxiesWithDelay,
      };

      // 返回节点列表（不显示组头）
      if (col > 1) {
        return groupProxies(proxiesWithDelay, col).map(
          (proxyCol, colIndex) => ({
            type: 4,
            key: `chain-col-${colIndex}`,
            group: virtualGroup,
            headState: DEFAULT_STATE,
            col,
            proxyCol,
            provider: proxyCol[0]?.provider,
          }),
        );
      } else {
        return proxiesWithDelay.map((proxy) => ({
          type: 2,
          key: `chain-${proxy.name}`,
          group: virtualGroup,
          proxy,
          headState: DEFAULT_STATE,
          provider: proxy.provider,
        }));
      }
    }

    // 正常模式的渲染逻辑；直连/全局模式不切换组，与规则模式同表
    const useRule =
      mode === "rule" ||
      mode === "script" ||
      mode === "global" ||
      mode === "direct" ||
      mode === "offline";
    const renderGroups =
      useRule && proxiesData.groups.length
        ? proxiesData.groups
        : proxiesData.global
          ? [proxiesData.global]
          : [];
    const sharedScoreContext = buildConnectivityScoreContext();
    const trimmedSearch = (searchQuery ?? "").trim();
    const hasGlobalSearch = trimmedSearch.length > 0;

    const retList = renderGroups.flatMap((group: ProxyGroup) => {
      const headState = headStates[group.name] || DEFAULT_STATE;
      const shouldRenderItems =
        hasGlobalSearch || Boolean(headState?.open) || !useRule;

      let proxies: IProxyItem[] = [];
      if (shouldRenderItems) {
        const effectiveFilter = hasGlobalSearch
          ? trimmedSearch
          : headState.filterText;
        proxies = filterSort(
          group.all,
          group.name,
          effectiveFilter,
          0,
          group?.timeout ?? DEFAULT_GROUP_TIMEOUT_MS,
          hasGlobalSearch
            ? undefined
            : {
                matchCase: headState.filterMatchCase,
                matchWholeWord: headState.filterMatchWholeWord,
                useRegularExpression: headState.filterUseRegularExpression,
              },
          group.type,
          regionFilter,
          hideUnavailableNodes,
          [group.now, group.fixed].filter((name): name is string =>
            Boolean(name),
          ),
          sharedScoreContext,
        );
        if (hasGlobalSearch && headState.filterText.trim()) {
          proxies = filterSort(
            proxies,
            group.name,
            headState.filterText,
            0,
            group?.timeout ?? DEFAULT_GROUP_TIMEOUT_MS,
            {
              matchCase: headState.filterMatchCase,
              matchWholeWord: headState.filterMatchWholeWord,
              useRegularExpression: headState.filterUseRegularExpression,
            },
            group.type,
            "",
            false,
            undefined,
            sharedScoreContext,
          );
        }
      }

      if (hasGlobalSearch && useRule && proxies.length === 0) {
        return [];
      }

      const ret: IRenderItem[] = [
        {
          type: 0,
          key: group.name,
          group,
          headState: hasGlobalSearch ? { ...headState, open: true } : headState,
          icon: group.icon,
          testUrl: group.testUrl,
        },
      ];

      if (shouldRenderItems) {
        if (!proxies.length) {
          ret.push({
            type: 3,
            key: `empty-${group.name}`,
            group,
            headState,
          });
        } else if (col > 1) {
          return ret.concat(
            groupProxies(proxies, col).map((proxyCol, colIndex) => ({
              type: 4,
              key: `col-${group.name}-${proxyCol[0].name}-${colIndex}`,
              group,
              headState,
              col,
              proxyCol,
              provider: proxyCol[0].provider,
            })),
          );
        } else {
          return ret.concat(
            proxies.map((proxy) => ({
              type: 2,
              key: `${group.name}-${proxy!.name}`,
              group,
              proxy,
              headState,
              provider: proxy.provider,
            })),
          );
        }
      }
      return ret;
    });

    if (!useRule) return retList.slice(1);
    const visibleItems = retList.filter(
      (item: IRenderItem) => !item.group.hidden,
    );
    if (
      hasGlobalSearch &&
      visibleItems.length === 0 &&
      renderGroups.length > 0
    ) {
      return [
        {
          type: 3,
          key: "empty-search-results",
          group: renderGroups[0],
          headState: DEFAULT_STATE,
        },
      ];
    }
    return visibleItems;
  }, [
    headStates,
    proxiesData,
    mode,
    col,
    isChainMode,
    runtimeConfig,
    selectedGroup,
    regionFilter,
    hideUnavailableNodes,
    searchQuery,
    delayRevision,
    statsRevision,
  ]);

  return {
    renderList,
    onProxies: refreshProxy,
    onHeadState: setHeadState,
    currentColumns: col,
  };
};

// 优化建议：如有大数据量，建议用虚拟滚动（已在 ProxyGroups 组件中实现），此处无需额外处理。
