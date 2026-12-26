import { TuneRounded } from "@mui/icons-material";
import { LoadingButton } from "@mui/lab";
import {
  Box,
  Button,
  Checkbox,
  Chip,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  List,
  ListItemButton,
  ListItemIcon,
  ListItemText,
  Stack,
  ToggleButton,
  ToggleButtonGroup,
  Typography,
} from "@mui/material";
import { useMemo, useState } from "react";

import { useProfiles } from "@/hooks/use-profiles";
import { useAppData } from "@/providers/app-data-context";
import { showNotice } from "@/services/notice-service";
import {
  DEFAULT_DOWNLOAD_SUB_MARK,
  DEFAULT_GROUP_REGION_FILTERS,
  DOWNLOAD_AUTO_GROUP_NAME,
  extractExitRegionFlag,
  filterMergeProfileItems,
  generateMergedProfile,
  type GroupRegionFilterMap,
  type GroupRegionFilterRule,
  type GroupSubscriptionInclusionMap,
  isMergeSourceCandidate,
  isPrimaryMergeTarget,
  isProfileIncludedInMerge,
  isUnsupportedGoogleRegionFlag,
  loadGroupRegionFilterMap,
  loadGroupSubscriptionInclusionMap,
  loadMergeInclusionMap,
  resolveEffectiveGroupRegionRule,
  sanitizeGoogleRegionRule,
  saveGroupRegionFilterMap,
  saveGroupSubscriptionInclusionMap,
} from "@/services/profile-merge";
import {
  getProxyPricingConfig,
  saveProxyPricingConfig,
  type ProxyPriceTier,
} from "@/services/proxy-pricing";
import {
  DEFAULT_CUSTOM_PROXY_ORDER,
  getRegionFlagLabel,
  REGION_FLAG_LABELS,
} from "@/services/proxy-region-sort";
import { GROUP_SUBSCRIPTION_ALL_SENTINEL } from "@/services/ui-preferences-backup";

interface Props {
  open: boolean;
  initialGroup?: string;
  availableGroups?: string[];
  onClose: () => void;
  onApplied?: () => void;
}

interface InnerProps {
  initialGroup?: string;
  availableGroups?: string[];
  onClose: () => void;
  onApplied?: () => void;
}

const DEFAULT_DYNAMIC_GROUPS = [
  "Auto",
  "Google",
  DOWNLOAD_AUTO_GROUP_NAME,
] as const;
const COMMON_PRESET_FLAGS = [
  "🇯🇵",
  "🇭🇰",
  "🇸🇬",
  "🇹🇼",
  "🇺🇸",
  "🇰🇷",
  "🇬🇧",
  "🇩🇪",
  "🇨🇳",
] as const;
const EXCLUDED_RUNTIME_GROUPS = new Set([
  "DIRECT",
  "GLOBAL",
  "Direct",
  "Download",
  "Final",
  "🎯 全球直连",
  "🐟 漏网之鱼",
]);

function normalizeGroupDisplayKey(name: string): string {
  return name === "🚀 节点选择" ? "Auto" : name;
}

const GroupSubscriptionDialogBody = ({
  initialGroup,
  availableGroups,
  onClose,
  onApplied,
}: InnerProps) => {
  const { profiles } = useProfiles();
  const { proxies: proxiesData } = useAppData();

  const [draft, setDraft] = useState<GroupSubscriptionInclusionMap>(() =>
    loadGroupSubscriptionInclusionMap(),
  );
  const [regionDraft, setRegionDraft] = useState<GroupRegionFilterMap>(() =>
    loadGroupRegionFilterMap(),
  );
  const [tierDraft, setTierDraft] = useState<Record<string, ProxyPriceTier>>(
    () => ({
      ...getProxyPricingConfig().subscriptionTiers,
    }),
  );
  const [saving, setSaving] = useState(false);

  const mergeSources = useMemo(() => {
    const items = filterMergeProfileItems(profiles?.items);
    const targetIndex = items.findIndex(isPrimaryMergeTarget);
    if (targetIndex === -1) {
      return items.filter((item) => item.type === "remote");
    }
    return items.slice(targetIndex + 1).filter(isMergeSourceCandidate);
  }, [profiles]);

  const mergeInclusion = useMemo(() => loadMergeInclusionMap(), []);

  const groupNames = useMemo(() => {
    const ordered: string[] = [];
    const seen = new Set<string>();
    const pushGroup = (rawName: string | undefined) => {
      if (!rawName) return;
      const name = normalizeGroupDisplayKey(rawName.trim());
      if (!name || EXCLUDED_RUNTIME_GROUPS.has(name) || seen.has(name)) return;
      seen.add(name);
      ordered.push(name);
    };

    for (const def of DEFAULT_DYNAMIC_GROUPS) {
      pushGroup(def);
    }
    for (const name of availableGroups ?? []) {
      pushGroup(name);
    }
    for (const group of proxiesData?.groups ?? []) {
      const type = String(group?.type ?? "").toLowerCase();
      if (type && type !== "select" && type !== "selector") {
        pushGroup(group.name);
      }
    }
    for (const savedGroup of Object.keys(draft)) {
      pushGroup(savedGroup);
    }
    for (const savedGroup of Object.keys(regionDraft)) {
      pushGroup(savedGroup);
    }
    pushGroup(initialGroup);
    return ordered;
  }, [availableGroups, draft, initialGroup, proxiesData?.groups, regionDraft]);

  const [selectedGroup, setSelectedGroup] = useState<string>(() => {
    const normalized = initialGroup
      ? normalizeGroupDisplayKey(initialGroup.trim())
      : "";
    return normalized || "Google";
  });

  const activeGroup = groupNames.includes(selectedGroup)
    ? selectedGroup
    : (groupNames[0] ?? "Google");
  const isGoogleGroup = activeGroup === "Google";

  const activeRules = draft[activeGroup] ?? {};
  const hasExplicitSubRules = Object.keys(activeRules).length > 0;
  const hasDefaultDownloadMarkSubs =
    activeGroup === DOWNLOAD_AUTO_GROUP_NAME &&
    mergeSources.some((sub) =>
      (sub.name || sub.desc || "").includes(DEFAULT_DOWNLOAD_SUB_MARK),
    );

  const isSubCheckedForGroup = (
    groupName: string,
    sub: { uid: string; name?: string; desc?: string },
  ) => {
    const rules = draft[groupName];
    const hasRules = Boolean(rules && Object.keys(rules).length > 0);
    if (groupName === DOWNLOAD_AUTO_GROUP_NAME && !hasRules) {
      const hasMarkSub = mergeSources.some((item) =>
        (item.name || item.desc || "").includes(DEFAULT_DOWNLOAD_SUB_MARK),
      );
      if (hasMarkSub) {
        return (sub.name || sub.desc || "").includes(DEFAULT_DOWNLOAD_SUB_MARK);
      }
      return true;
    }
    if (!rules) return true;
    const hasExclusions = Object.values(rules).some((v) => v === false);
    if (rules[GROUP_SUBSCRIPTION_ALL_SENTINEL] === true && !hasExclusions) {
      return true;
    }
    return rules[sub.uid] !== false;
  };

  const availableFlags = useMemo(() => {
    const flagSet = new Set<string>(COMMON_PRESET_FLAGS);
    for (const group of proxiesData?.groups ?? []) {
      for (const proxy of group?.all ?? []) {
        const flag = extractExitRegionFlag(proxy?.name ?? "");
        if (flag) flagSet.add(flag);
      }
    }
    for (const rule of Object.values(DEFAULT_GROUP_REGION_FILTERS)) {
      for (const flag of rule.flags) {
        flagSet.add(flag);
      }
    }
    for (const rule of Object.values(regionDraft)) {
      for (const flag of rule.flags) {
        flagSet.add(flag);
      }
    }

    const customOrderIndex = new Map<string, number>(
      DEFAULT_CUSTOM_PROXY_ORDER.map((flag, index) => [flag, index]),
    );
    const labelKeys = Object.keys(REGION_FLAG_LABELS);
    const labelOrderIndex = new Map<string, number>(
      labelKeys.map((flag, index) => [flag, index]),
    );

    return Array.from(flagSet)
      .filter((flag) => !isGoogleGroup || !isUnsupportedGoogleRegionFlag(flag))
      .sort((a, b) => {
        const ca = customOrderIndex.get(a);
        const cb = customOrderIndex.get(b);
        if (ca !== undefined && cb !== undefined) return ca - cb;
        if (ca !== undefined) return -1;
        if (cb !== undefined) return 1;

        const la = labelOrderIndex.get(a);
        const lb = labelOrderIndex.get(b);
        if (la !== undefined && lb !== undefined) return la - lb;
        if (la !== undefined) return -1;
        if (lb !== undefined) return 1;

        return getRegionFlagLabel(a).localeCompare(
          getRegionFlagLabel(b),
          "zh-CN",
        );
      });
  }, [isGoogleGroup, proxiesData?.groups, regionDraft]);

  const activeRegionRule = resolveEffectiveGroupRegionRule(
    activeGroup,
    regionDraft,
  );

  const isFlagChecked = (flag: string): boolean => {
    if (!activeRegionRule || activeRegionRule.mode === "all") return true;
    if (activeRegionRule.mode === "allow") {
      return activeRegionRule.flags.includes(flag);
    }
    return !activeRegionRule.flags.includes(flag);
  };

  const setRegionRuleForActiveGroup = (rule: GroupRegionFilterRule | null) => {
    const normalizedRule = isGoogleGroup
      ? sanitizeGoogleRegionRule(rule)
      : rule && rule.mode !== "all"
        ? rule
        : null;
    const defaultRule = DEFAULT_GROUP_REGION_FILTERS[activeGroup];
    const hasNonAllDefault = Boolean(defaultRule && defaultRule.mode !== "all");
    setRegionDraft((prev) => {
      const next = { ...prev };
      if (!normalizedRule) {
        if (hasNonAllDefault) {
          next[activeGroup] = { mode: "all", flags: [] };
        } else {
          delete next[activeGroup];
        }
        return next;
      }
      if (
        defaultRule &&
        defaultRule.mode === normalizedRule.mode &&
        defaultRule.flags.length === normalizedRule.flags.length &&
        defaultRule.flags.every(
          (flag, index) => flag === normalizedRule.flags[index],
        )
      ) {
        delete next[activeGroup];
      } else {
        next[activeGroup] = normalizedRule;
      }
      return next;
    });
  };

  const toggleRegionFlag = (flag: string) => {
    if (isGoogleGroup && isUnsupportedGoogleRegionFlag(flag)) {
      return;
    }
    if (!activeRegionRule || activeRegionRule.mode === "all") {
      setRegionRuleForActiveGroup({ mode: "exclude", flags: [flag] });
      return;
    }
    if (activeRegionRule.mode === "exclude") {
      const exists = activeRegionRule.flags.includes(flag);
      const nextFlags = exists
        ? activeRegionRule.flags.filter((f) => f !== flag)
        : [...activeRegionRule.flags, flag];
      if (nextFlags.length === 0) {
        setRegionRuleForActiveGroup(null);
      } else {
        setRegionRuleForActiveGroup({ mode: "exclude", flags: nextFlags });
      }
      return;
    }
    const exists = activeRegionRule.flags.includes(flag);
    if (exists) {
      if (activeRegionRule.flags.length <= 1) {
        showNotice.info("至少保留 1 个国家/地区，或点击「全部地区」", 2000);
        return;
      }
      setRegionRuleForActiveGroup({
        mode: "allow",
        flags: activeRegionRule.flags.filter((f) => f !== flag),
      });
      return;
    }
    const nextFlags = [...activeRegionRule.flags, flag];
    if (availableFlags.every((f) => nextFlags.includes(f))) {
      setRegionRuleForActiveGroup(null);
    } else {
      setRegionRuleForActiveGroup({ mode: "allow", flags: nextFlags });
    }
  };

  const getGroupBadgeParts = (groupName: string) => {
    const parts: string[] = [];
    const regionRule = resolveEffectiveGroupRegionRule(groupName, regionDraft);
    if (regionRule?.mode === "allow" && regionRule.flags.length > 0) {
      parts.push(`仅 ${regionRule.flags.join("")}`);
    } else if (regionRule?.mode === "exclude" && regionRule.flags.length > 0) {
      parts.push(`排除 ${regionRule.flags.join("")}`);
    }

    const rules = draft[groupName];
    const hasRules = Boolean(rules && Object.keys(rules).length > 0);
    if (groupName === DOWNLOAD_AUTO_GROUP_NAME && !hasRules) {
      if (
        mergeSources.some((sub) =>
          (sub.name || sub.desc || "").includes(DEFAULT_DOWNLOAD_SUB_MARK),
        )
      ) {
        parts.push(`默认 ${DEFAULT_DOWNLOAD_SUB_MARK}`);
      }
    } else if (rules) {
      const excludedCount = mergeSources.filter(
        (sub) => rules[sub.uid] === false,
      ).length;
      if (excludedCount > 0) {
        parts.push(`排除 ${excludedCount} 订阅`);
      }
    }
    return parts;
  };

  const commitGroupSubscriptionSet = (
    groupName: string,
    checkedByUid: Map<string, boolean>,
  ) => {
    const nextGroup: Record<string, boolean> = {};
    for (const sub of mergeSources) {
      if (checkedByUid.get(sub.uid) === false) {
        nextGroup[sub.uid] = false;
      }
    }
    const isDownloadDefaultGroup =
      groupName === DOWNLOAD_AUTO_GROUP_NAME &&
      mergeSources.some((sub) =>
        (sub.name || sub.desc || "").includes(DEFAULT_DOWNLOAD_SUB_MARK),
      );
    setDraft((prev) => {
      const next = { ...prev };
      if (Object.keys(nextGroup).length > 0) {
        next[groupName] = nextGroup;
      } else if (isDownloadDefaultGroup) {
        next[groupName] = { [GROUP_SUBSCRIPTION_ALL_SENTINEL]: true };
      } else {
        delete next[groupName];
      }
      return next;
    });
  };

  const toggleSubscription = (uid: string) => {
    const checkedByUid = new Map<string, boolean>();
    for (const sub of mergeSources) {
      const cur = isSubCheckedForGroup(activeGroup, sub);
      checkedByUid.set(sub.uid, sub.uid === uid ? !cur : cur);
    }
    commitGroupSubscriptionSet(activeGroup, checkedByUid);
  };

  const handleSelectAllForGroup = () => {
    setDraft((prev) => {
      const next = { ...prev };
      if (hasDefaultDownloadMarkSubs) {
        next[activeGroup] = { [GROUP_SUBSCRIPTION_ALL_SENTINEL]: true };
      } else {
        delete next[activeGroup];
      }
      return next;
    });
  };

  const handleInvertForGroup = () => {
    const checkedByUid = new Map<string, boolean>();
    for (const sub of mergeSources) {
      checkedByUid.set(sub.uid, !isSubCheckedForGroup(activeGroup, sub));
    }
    commitGroupSubscriptionSet(activeGroup, checkedByUid);
  };

  const handleApplyAndMerge = async () => {
    const mergedSubs = mergeSources.filter((sub) =>
      isProfileIncludedInMerge(sub, mergeInclusion),
    );
    if (mergedSubs.length > 0) {
      for (const [groupName, rules] of Object.entries(draft)) {
        const hasExclusions = Object.values(rules).some((v) => v === false);
        if (!hasExclusions) continue;
        const remaining = mergedSubs.filter((sub) => rules[sub.uid] !== false);
        if (remaining.length === 0) {
          showNotice.error(
            `策略组「${groupName}」至少需要保留 1 个参与合并的订阅`,
          );
          setSelectedGroup(groupName);
          return;
        }
      }
    }

    const sanitizedRegionDraft: GroupRegionFilterMap = { ...regionDraft };
    if (Object.prototype.hasOwnProperty.call(sanitizedRegionDraft, "Google")) {
      const cleanedGoogleRule = sanitizeGoogleRegionRule(
        sanitizedRegionDraft.Google,
      );
      if (cleanedGoogleRule) {
        sanitizedRegionDraft.Google = cleanedGoogleRule;
      } else {
        delete sanitizedRegionDraft.Google;
      }
    }

    setSaving(true);
    try {
      const currentPricing = getProxyPricingConfig();
      const nextSubTiers: Record<string, ProxyPriceTier> = {};
      const nextNameTiers: Record<string, ProxyPriceTier> = {};
      for (const [uid, tier] of Object.entries(tierDraft)) {
        if (tier !== "normal") {
          nextSubTiers[uid] = tier;
        }
      }
      for (const sub of mergeSources) {
        const tier = nextSubTiers[sub.uid];
        const subName = (sub.name || sub.desc || "").trim();
        if (tier && subName) {
          nextNameTiers[subName] = tier;
        }
      }
      await Promise.all([
        saveGroupSubscriptionInclusionMap(draft),
        saveGroupRegionFilterMap(sanitizedRegionDraft),
        saveProxyPricingConfig({
          ...currentPricing,
          subscriptionTiers: nextSubTiers,
          subscriptionNameTiers: nextNameTiers,
        }),
      ]);
      await generateMergedProfile();
      onApplied?.();
      onClose();
    } catch (err: any) {
      showNotice.error(
        `保存分组订阅与地区设置失败：${String(err?.message || err)}`,
      );
    } finally {
      setSaving(false);
    }
  };

  const regionSummaryText = isGoogleGroup
    ? !activeRegionRule || activeRegionRule.mode === "all"
      ? "当前：全部可用地区（已内置排除不支持地区）"
      : activeRegionRule.mode === "allow"
        ? `当前：仅保留 ${activeRegionRule.flags.length} 个地区（已内置排除不支持地区）`
        : `当前：额外排除 ${activeRegionRule.flags.length} 个地区（已内置排除不支持地区）`
    : !activeRegionRule || activeRegionRule.mode === "all"
      ? "当前：全部地区"
      : activeRegionRule.mode === "allow"
        ? `当前：仅保留 ${activeRegionRule.flags.length} 个地区`
        : `当前：已排除 ${activeRegionRule.flags.length} 个地区`;

  return (
    <>
      <DialogTitle sx={{ display: "flex", alignItems: "center", gap: 1 }}>
        <TuneRounded color="primary" fontSize="small" />
        <span>按策略组配置订阅与地区</span>
      </DialogTitle>

      <DialogContent dividers>
        <Box sx={{ mb: 1.5 }}>
          <Typography variant="caption" color="text.secondary" display="block">
            选择要配置的策略组（各组独立生效，互不影响）：
          </Typography>
          <Stack
            direction="row"
            spacing={0.75}
            useFlexGap
            flexWrap="wrap"
            sx={{ mt: 1 }}
          >
            {groupNames.map((groupName) => {
              const badgeParts = getGroupBadgeParts(groupName);
              const label =
                badgeParts.length > 0
                  ? `${groupName} · ${badgeParts.join(" · ")}`
                  : groupName;
              const isSelected = groupName === activeGroup;
              return (
                <Chip
                  key={groupName}
                  label={label}
                  size="small"
                  clickable
                  color={isSelected ? "primary" : "default"}
                  variant={isSelected ? "filled" : "outlined"}
                  onClick={() => setSelectedGroup(groupName)}
                />
              );
            })}
          </Stack>
        </Box>

        <Box
          sx={{
            mb: 1.5,
            p: 1.25,
            border: 1,
            borderColor: "divider",
            borderRadius: 1,
          }}
        >
          <Box
            sx={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 1,
              mb: 1,
            }}
          >
            <Typography variant="body2" color="text.secondary">
              国家 / 地区筛选（{regionSummaryText}）
            </Typography>
            <Stack direction="row" spacing={0.5} flexShrink={0}>
              <Button
                size="small"
                onClick={() => setRegionRuleForActiveGroup(null)}
              >
                {isGoogleGroup ? "全部可用地区" : "全部地区"}
              </Button>
              <Button
                size="small"
                onClick={() =>
                  setRegionRuleForActiveGroup({
                    mode: "allow",
                    flags: ["🇯🇵"],
                  })
                }
              >
                仅日本
              </Button>
              {!isGoogleGroup && (
                <Button
                  size="small"
                  onClick={() =>
                    setRegionRuleForActiveGroup({
                      mode: "exclude",
                      flags: ["🇨🇳"],
                    })
                  }
                >
                  排除中国
                </Button>
              )}
            </Stack>
          </Box>
          <Stack direction="row" spacing={0.75} useFlexGap flexWrap="wrap">
            {availableFlags.map((flag) => {
              const checked = isFlagChecked(flag);
              const regionName = getRegionFlagLabel(flag);
              const chipLabel =
                regionName && regionName !== flag
                  ? `${flag} ${regionName}`
                  : flag;
              return (
                <Chip
                  key={flag}
                  label={chipLabel}
                  size="small"
                  clickable
                  color={checked ? "primary" : "default"}
                  variant={checked ? "filled" : "outlined"}
                  onClick={() => toggleRegionFlag(flag)}
                />
              );
            })}
          </Stack>
          {isGoogleGroup && (
            <Typography
              variant="caption"
              color="text.secondary"
              display="block"
              sx={{ mt: 1 }}
            >
              已内置屏蔽 Google / AI
              不支持地区（中国大陆、港澳、俄白、古巴、伊朗、朝鲜、叙利亚、委内瑞拉、阿富汗、缅甸），不可选入该组。
            </Typography>
          )}
        </Box>

        <Box
          sx={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 1,
            mb: 1,
          }}
        >
          <Typography variant="body2" color="text.secondary">
            仅对「{activeGroup}」生效；
            {activeGroup === DOWNLOAD_AUTO_GROUP_NAME &&
            !hasExplicitSubRules &&
            hasDefaultDownloadMarkSubs
              ? `当前默认仅勾选含 ${DEFAULT_DOWNLOAD_SUB_MARK} 的订阅。`
              : "未勾选的订阅不会进入该组。"}
          </Typography>
          <Stack direction="row" spacing={0.5} flexShrink={0}>
            <Button size="small" onClick={handleSelectAllForGroup}>
              全选
            </Button>
            <Button size="small" onClick={handleInvertForGroup}>
              反选
            </Button>
          </Stack>
        </Box>

        {mergeSources.length === 0 ? (
          <Typography variant="body2" color="text.secondary" sx={{ py: 3 }}>
            当前本地合并目标配置下方没有可参与合并的订阅或本地配置。
          </Typography>
        ) : (
          <List
            dense
            sx={{
              maxHeight: 280,
              overflowY: "auto",
              border: 1,
              borderColor: "divider",
              borderRadius: 1,
            }}
          >
            {mergeSources.map((sub) => {
              const checked = isSubCheckedForGroup(activeGroup, sub);
              const mergeDisabled = !isProfileIncludedInMerge(
                sub,
                mergeInclusion,
              );
              const title = sub.name || sub.desc || sub.uid;
              return (
                <ListItemButton
                  key={sub.uid}
                  dense
                  onClick={() => toggleSubscription(sub.uid)}
                >
                  <ListItemIcon sx={{ minWidth: 36 }}>
                    <Checkbox
                      edge="start"
                      size="small"
                      checked={checked}
                      tabIndex={-1}
                      disableRipple
                    />
                  </ListItemIcon>
                  <ListItemText
                    primary={title}
                    primaryTypographyProps={{ noWrap: true, variant: "body2" }}
                  />
                  <ToggleButtonGroup
                    size="small"
                    exclusive
                    value={tierDraft[sub.uid] ?? "normal"}
                    onClick={(e) => e.stopPropagation()}
                    onChange={(_, val: ProxyPriceTier | null) => {
                      if (!val) return;
                      setTierDraft((prev) => {
                        const next = { ...prev };
                        if (val === "normal") {
                          delete next[sub.uid];
                        } else {
                          next[sub.uid] = val;
                        }
                        return next;
                      });
                    }}
                    sx={{ ml: 1, flexShrink: 0 }}
                  >
                    <ToggleButton
                      value="cheap"
                      sx={{ py: 0.1, px: 0.75, fontSize: 11, lineHeight: 1.4 }}
                    >
                      便宜
                    </ToggleButton>
                    <ToggleButton
                      value="normal"
                      sx={{ py: 0.1, px: 0.75, fontSize: 11, lineHeight: 1.4 }}
                    >
                      普通
                    </ToggleButton>
                    <ToggleButton
                      value="expensive"
                      sx={{ py: 0.1, px: 0.75, fontSize: 11, lineHeight: 1.4 }}
                    >
                      贵
                    </ToggleButton>
                  </ToggleButtonGroup>
                  {sub.type === "local" && (
                    <Chip
                      size="small"
                      label="本地"
                      variant="outlined"
                      sx={{ ml: 1, height: 20, fontSize: 11 }}
                    />
                  )}
                  {mergeDisabled && (
                    <Chip
                      size="small"
                      label="未参与合并"
                      variant="outlined"
                      sx={{ ml: 1, height: 20, fontSize: 11 }}
                    />
                  )}
                </ListItemButton>
              );
            })}
          </List>
        )}
      </DialogContent>

      <DialogActions>
        <Button onClick={onClose} disabled={saving}>
          取消
        </Button>
        <LoadingButton
          variant="contained"
          loading={saving}
          onClick={() => void handleApplyAndMerge()}
        >
          保存并合并
        </LoadingButton>
      </DialogActions>
    </>
  );
};

export const GroupSubscriptionDialog = (props: Props) => {
  const { open, initialGroup, availableGroups, onClose, onApplied } = props;

  return (
    <Dialog open={open} onClose={onClose} maxWidth="sm" fullWidth>
      {open && (
        <GroupSubscriptionDialogBody
          initialGroup={initialGroup}
          availableGroups={availableGroups}
          onClose={onClose}
          onApplied={onApplied}
        />
      )}
    </Dialog>
  );
};
