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
  Typography,
} from "@mui/material";
import { useMemo, useState } from "react";

import { useProfiles } from "@/hooks/use-profiles";
import { useAppData } from "@/providers/app-data-context";
import { showNotice } from "@/services/notice-service";
import {
  filterMergeProfileItems,
  generateMergedProfile,
  type GroupSubscriptionInclusionMap,
  isMergeSourceCandidate,
  isPrimaryMergeTarget,
  isProfileIncludedInMerge,
  loadGroupSubscriptionInclusionMap,
  loadMergeInclusionMap,
  saveGroupSubscriptionInclusionMap,
} from "@/services/profile-merge";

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

const DEFAULT_DYNAMIC_GROUPS = ["Auto", "Google"] as const;
const EXCLUDED_RUNTIME_GROUPS = new Set([
  "DIRECT",
  "GLOBAL",
  "Direct",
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
    pushGroup(initialGroup);
    return ordered;
  }, [availableGroups, draft, initialGroup, proxiesData?.groups]);

  const [selectedGroup, setSelectedGroup] = useState<string>(() => {
    const normalized = initialGroup
      ? normalizeGroupDisplayKey(initialGroup.trim())
      : "";
    return normalized || "Google";
  });

  const activeGroup = groupNames.includes(selectedGroup)
    ? selectedGroup
    : (groupNames[0] ?? "Google");

  const activeRules = draft[activeGroup] ?? {};

  const getExcludedCount = (groupName: string) => {
    const rules = draft[groupName];
    if (!rules) return 0;
    return mergeSources.filter((sub) => rules[sub.uid] === false).length;
  };

  const toggleSubscription = (uid: string) => {
    const currentlyIncluded = activeRules[uid] !== false;
    setDraft((prev) => {
      const prevGroup = prev[activeGroup] ?? {};
      const nextGroup: Record<string, boolean> = { ...prevGroup };
      if (currentlyIncluded) {
        nextGroup[uid] = false;
      } else {
        delete nextGroup[uid];
      }
      const next = { ...prev };
      if (Object.keys(nextGroup).length > 0) {
        next[activeGroup] = nextGroup;
      } else {
        delete next[activeGroup];
      }
      return next;
    });
  };

  const handleSelectAllForGroup = () => {
    setDraft((prev) => {
      const next = { ...prev };
      delete next[activeGroup];
      return next;
    });
  };

  const handleInvertForGroup = () => {
    setDraft((prev) => {
      const prevGroup = prev[activeGroup] ?? {};
      const nextGroup: Record<string, boolean> = {};
      for (const sub of mergeSources) {
        const wasIncluded = prevGroup[sub.uid] !== false;
        if (wasIncluded) {
          nextGroup[sub.uid] = false;
        }
      }
      const next = { ...prev };
      if (Object.keys(nextGroup).length > 0) {
        next[activeGroup] = nextGroup;
      } else {
        delete next[activeGroup];
      }
      return next;
    });
  };

  const handleApplyAndMerge = async () => {
    const mergedSubs = mergeSources.filter((sub) =>
      isProfileIncludedInMerge(sub, mergeInclusion),
    );
    if (mergedSubs.length > 0) {
      for (const [groupName, rules] of Object.entries(draft)) {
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

    setSaving(true);
    try {
      await saveGroupSubscriptionInclusionMap(draft);
      await generateMergedProfile();
      onApplied?.();
      onClose();
    } catch (err: any) {
      showNotice.error(`保存分组订阅设置失败：${String(err?.message || err)}`);
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <DialogTitle sx={{ display: "flex", alignItems: "center", gap: 1 }}>
        <TuneRounded color="primary" fontSize="small" />
        <span>按策略组配置订阅来源</span>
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
              const excludedCount = getExcludedCount(groupName);
              const label =
                excludedCount > 0
                  ? `${groupName} · 已排除 ${excludedCount}`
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
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 1,
            mb: 1,
          }}
        >
          <Typography variant="body2" color="text.secondary">
            仅对「{activeGroup}」生效；未勾选的订阅不会进入该组。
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
              maxHeight: 340,
              overflowY: "auto",
              border: 1,
              borderColor: "divider",
              borderRadius: 1,
            }}
          >
            {mergeSources.map((sub) => {
              const checked = activeRules[sub.uid] !== false;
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
