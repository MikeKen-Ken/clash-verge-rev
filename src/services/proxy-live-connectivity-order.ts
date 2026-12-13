import { applyGroupProxyOrder } from "@/services/cmds";
import {
  buildConnectivityScoreContext,
  hydrateConnectivityStatsFromDisk,
  type ConnectivityScoreContext,
} from "@/services/proxy-connectivity-stats";
import { sortProxiesByConnectivity } from "@/services/proxy-region-sort";

const NON_LEAF_POLICY_NAMES = new Set([
  "DIRECT",
  "REJECT",
  "REJECT-DROP",
  "PASS",
  "COMPATIBLE",
  "GLOBAL",
  "Auto",
  "Google",
  "Download",
  "Download-Auto",
  "Direct",
  "Final",
  "🚀 节点选择",
  "🎯 全球直连",
  "🐟 漏网之鱼",
]);

const POLICY_GROUP_ADAPTER_TYPES = new Set([
  "selector",
  "select",
  "urltest",
  "url-test",
  "fallback",
  "loadbalance",
  "load-balance",
  "relay",
]);

function isNonLeafPolicyOrGroupName(
  name: string,
  extraGroupNames?: ReadonlySet<string>,
): boolean {
  return (
    !name ||
    NON_LEAF_POLICY_NAMES.has(name) ||
    (extraGroupNames?.has(name) ?? false)
  );
}

export function isAutoSelectGroupType(type?: string): boolean {
  const normalized = type?.toLowerCase();
  return (
    normalized === "url-test" ||
    normalized === "urltest" ||
    normalized === "fallback"
  );
}

export function memberNamesFromGroupAll(
  members:
    | Array<string | { name?: string; type?: string; provider?: string }>
    | undefined,
  options?: {
    excludeGroups?: boolean;
    extraGroupNames?: ReadonlySet<string>;
  },
): string[] {
  if (!members?.length) return [];
  const names: string[] = [];
  for (const item of members) {
    const name = typeof item === "string" ? item : item?.name;
    if (
      !name ||
      name === "DIRECT" ||
      name === "REJECT" ||
      name === "REJECT-DROP" ||
      name === "PASS" ||
      name === "COMPATIBLE"
    ) {
      continue;
    }
    if (options?.excludeGroups) {
      const itemType =
        typeof item === "object" && item?.type ? item.type.toLowerCase() : "";
      if (
        (itemType && POLICY_GROUP_ADAPTER_TYPES.has(itemType)) ||
        isNonLeafPolicyOrGroupName(name, options.extraGroupNames)
      ) {
        continue;
      }
    }
    names.push(name);
  }
  return names;
}

export function orderedMemberNamesByConnectivity(
  names: string[],
  scoreContext?: ConnectivityScoreContext,
  groupName?: string,
  extraGroupNames?: ReadonlySet<string>,
): string[] {
  return sortProxiesByConnectivity(
    names.filter(Boolean),
    (name) => name,
    scoreContext,
    groupName,
    extraGroupNames,
  );
}

export type DelayTestEarlyPicker = {
  onResult: (name: string, delay: number) => void;
  stop: () => void;
  /** Drain automatic-order writes. Delay testing never owns a manual pin. */
  flush: () => Promise<void>;
};

export function createDelayTestEarlyPicker(input: {
  groupName: string;
  orderedNames: string[];
  timeoutMs: number;
  isCancelled?: () => boolean;
  extraGroupNames?: ReadonlySet<string>;
}): DelayTestEarlyPicker {
  const passed = new Set<string>();
  let best: string | null = null;
  let queue: Promise<void> = Promise.resolve();
  let stopped = false;

  const pick = (name: string, delay: number) => {
    if (stopped || input.isCancelled?.()) return;
    if (isNonLeafPolicyOrGroupName(name, input.extraGroupNames)) return;
    if (!(delay > 0 && delay < input.timeoutMs)) return;
    passed.add(name);
    const freshOrder = orderedMemberNamesByConnectivity(
      input.orderedNames,
      buildConnectivityScoreContext(),
      input.groupName,
      input.extraGroupNames,
    );
    let next: string | null = null;
    for (const candidate of freshOrder) {
      if (passed.has(candidate)) {
        next = candidate;
        break;
      }
    }
    if (!next || next === best) return;
    best = next;
    const groupName = input.groupName;
    const node = next;
    queue = queue.then(async () => {
      if (stopped || input.isCancelled?.() || best !== node) return;
      try {
        const latestOrder = orderedMemberNamesByConnectivity(
          input.orderedNames,
          buildConnectivityScoreContext(),
          groupName,
          input.extraGroupNames,
        );
        // Let the core choose the first healthy member; never persist a manual
        // selection merely because a test completed before another one.
        await applyGroupProxyOrder(groupName, latestOrder);
      } catch (error) {
        console.warn(
          `[LiveConnectivityOrder] early pick failed: ${groupName} -> ${node}`,
          error,
        );
      }
    });
  };

  return {
    onResult: pick,
    stop() {
      stopped = true;
    },
    async flush() {
      await queue;
    },
  };
}

/** Stop automatic-order updates and drain requests already in flight. */
export async function stopDelayTestEarlyPickers(
  pickers: Array<DelayTestEarlyPicker | null | undefined>,
): Promise<void> {
  await Promise.all(
    pickers.map(async (picker) => {
      if (!picker) return;
      picker.stop();
      await picker.flush();
    }),
  );
}

export async function applyLiveConnectivityOrderToGroup(
  groupName: string,
  memberNames: string[],
  scoreContext?: ConnectivityScoreContext,
  extraGroupNames?: ReadonlySet<string>,
): Promise<boolean> {
  const sorted = sortProxiesByConnectivity(
    memberNames.filter(Boolean),
    (name) => name,
    scoreContext,
    groupName,
    extraGroupNames,
  );
  if (sorted.length <= 1) {
    return true;
  }
  try {
    await applyGroupProxyOrder(groupName, sorted);
    return true;
  } catch (error) {
    console.warn(
      `[LiveConnectivityOrder] failed to reorder "${groupName}"`,
      error,
    );
    return false;
  }
}

/**
 * Startup reorders groups. It never releases a pin: only the user's explicit
 * unpin does that.
 */
export async function applyStartupLiveConnectivityOrder(
  groups: Array<{
    name: string;
    type?: string;
    members: string[];
    timeout?: number;
  }>,
  manualOverrides?: { has(name: string): boolean },
  providedGroupNames?: ReadonlySet<string>,
): Promise<void> {
  const allGroupNames =
    providedGroupNames ?? new Set(groups.map((g) => g.name).filter(Boolean));
  const targets = groups.filter(
    (group) =>
      !manualOverrides?.has(group.name) &&
      isAutoSelectGroupType(group.type) &&
      group.name !== "Direct" &&
      group.name !== "Final",
  );
  if (targets.length === 0) {
    return;
  }
  await hydrateConnectivityStatsFromDisk();
  const scoreContext = buildConnectivityScoreContext();
  const orderedTargets = targets.map((group) => ({
    ...group,
    members: orderedMemberNamesByConnectivity(
      group.members,
      scoreContext,
      group.name,
      allGroupNames,
    ),
  }));
  await applyLiveConnectivityOrderForGroups(
    orderedTargets,
    scoreContext,
    manualOverrides,
    allGroupNames,
  );
}

export async function applyLiveConnectivityOrderForGroups(
  groups: Array<{ name: string; type?: string; members: string[] }>,
  providedScoreContext?: ConnectivityScoreContext,
  manualOverrides?: { has(name: string): boolean },
  providedGroupNames?: ReadonlySet<string>,
): Promise<Map<string, boolean>> {
  if (!providedScoreContext) {
    await hydrateConnectivityStatsFromDisk();
  }
  const scoreContext = providedScoreContext ?? buildConnectivityScoreContext();
  const allGroupNames =
    providedGroupNames ?? new Set(groups.map((g) => g.name).filter(Boolean));
  const results = new Map<string, boolean>();
  for (const group of groups) {
    if (
      manualOverrides?.has(group.name) ||
      !isAutoSelectGroupType(group.type)
    ) {
      continue;
    }
    results.set(
      group.name,
      await applyLiveConnectivityOrderToGroup(
        group.name,
        group.members,
        scoreContext,
        allGroupNames,
      ),
    );
  }
  return results;
}

/**
 * 测速后按积分重排。测速永远不会解除固定：只有用户手动取消才会。
 */
export async function reorderGroupsAfterDelayTest(input: {
  groups: Array<{ name: string; type?: string; members: string[] }>;
  manualOverrides: { has(name: string): boolean };
}): Promise<void> {
  await applyLiveConnectivityOrderForGroups(
    input.groups,
    undefined,
    input.manualOverrides,
  );
}
