import {
  ExpandLessRounded,
  ExpandMoreRounded,
  TuneRounded,
} from "@mui/icons-material";
import {
  alpha,
  Box,
  Chip,
  IconButton,
  ListItemButton,
  ListItemText,
  Tooltip,
  styled,
} from "@mui/material";
import { memo, useEffect } from "react";

import { useIconCache } from "@/hooks/use-icon-cache";
import { useVerge } from "@/hooks/use-verge";
import delayManager from "@/services/delay";
import { useThemeMode } from "@/services/states";

import type { HeadState } from "./use-head-state";
import type { IRenderItem } from "./use-render-list";

interface Props {
  item: IRenderItem;
  onHeadState: (groupName: string, patch: Partial<HeadState>) => void;
  getDisplayNowForGroup?: (
    group: { name: string; now?: string | null },
    useNameAsLabel?: boolean,
  ) => string;
  onConfigureGroupSubscriptions?: (groupName: string) => void;
}

export const ProxyGroupHeader = memo(function ProxyGroupHeader({
  item,
  onHeadState,
  getDisplayNowForGroup,
  onConfigureGroupSubscriptions,
}: Props) {
  const { group, headState } = item;
  const groupTypeLower = String(group.type ?? "").toLowerCase();
  const canConfigureGroupSubscriptions =
    Boolean(onConfigureGroupSubscriptions) &&
    groupTypeLower !== "select" &&
    groupTypeLower !== "selector";
  const { verge } = useVerge();
  const enable_group_icon = verge?.enable_group_icon ?? true;
  const mode = useThemeMode();
  const isDark = mode !== "light";
  const iconCachePath = useIconCache({
    icon: group.icon,
    cacheKey: group.name.replaceAll(" ", ""),
    enabled: enable_group_icon,
  });
  const connectTimesLabel =
    typeof group.maxConnectTimes === "number" && group.maxConnectTimes > 0
      ? `${group.connectTimes ?? 0}/${group.maxConnectTimes}`
      : null;

  useEffect(() => {
    delayManager.setUrl(
      group.name,
      headState?.testUrl?.trim() || item.testUrl || "",
    );
  }, [group.name, headState?.testUrl, item.testUrl]);

  return (
    <ListItemButton
      dense
      className="proxy-group-header"
      sx={(theme) => ({
        backgroundColor: isDark ? "#1B202B" : "#FFFFFF",
        border: `1px solid ${
          isDark ? "rgba(255, 255, 255, 0.08)" : "rgba(15, 23, 42, 0.08)"
        }`,
        minHeight: 56,
        margin: "8px 8px",
        borderRadius: "12px",
        "&:hover": {
          backgroundColor: isDark ? "#242B3A" : "#F8FAFC",
        },
        color: theme.palette.text.primary,
      })}
      onClick={() => onHeadState(group.name, { open: !headState?.open })}
    >
      {enable_group_icon &&
        group.icon &&
        group.icon.trim().startsWith("http") && (
          <img
            src={iconCachePath === "" ? group.icon : iconCachePath}
            width="32px"
            style={{ marginRight: "12px", borderRadius: "6px" }}
            alt=""
          />
        )}
      {enable_group_icon &&
        group.icon &&
        group.icon.trim().startsWith("data") && (
          <img
            src={group.icon}
            width="32px"
            style={{ marginRight: "12px", borderRadius: "6px" }}
            alt=""
          />
        )}
      {enable_group_icon &&
        group.icon &&
        group.icon.trim().startsWith("<svg") && (
          <img
            src={`data:image/svg+xml;base64,${btoa(group.icon)}`}
            width="32px"
            alt=""
          />
        )}
      <ListItemText
        primary={
          <Box
            sx={{ display: "flex", alignItems: "center", gap: 1, minWidth: 0 }}
          >
            <StyledPrimary>{group.name}</StyledPrimary>
            {connectTimesLabel && (
              <Tooltip title="max-connect-times" arrow>
                <Chip
                  size="small"
                  label={connectTimesLabel}
                  sx={{
                    height: 20,
                    fontSize: 11,
                    flexShrink: 0,
                    backgroundColor: (theme) =>
                      alpha(theme.palette.info.main, 0.1),
                    color: (theme) => theme.palette.info.main,
                  }}
                />
              </Tooltip>
            )}
          </Box>
        }
        secondary={
          <Box
            sx={{
              overflow: "hidden",
              display: "flex",
              alignItems: "center",
              pt: "2px",
            }}
          >
            <Box component="span" sx={{ marginTop: "2px" }}>
              <StyledTypeBox>{group.type}</StyledTypeBox>
              <StyledSubtitle>
                {getDisplayNowForGroup
                  ? getDisplayNowForGroup(group)
                  : (group.now ?? "")}
              </StyledSubtitle>
            </Box>
          </Box>
        }
        slotProps={{
          secondary: {
            component: "div",
            sx: {
              display: "flex",
              alignItems: "center",
              color: "text.secondary",
            },
          },
        }}
      />
      <Box sx={{ display: "flex", alignItems: "center" }}>
        {canConfigureGroupSubscriptions && (
          <Tooltip title="配置该组包含的订阅" arrow>
            <IconButton
              size="small"
              sx={{ mr: 0.5 }}
              onClick={(e) => {
                e.stopPropagation();
                onConfigureGroupSubscriptions?.(group.name);
              }}
            >
              <TuneRounded fontSize="small" />
            </IconButton>
          </Tooltip>
        )}
        <Chip
          size="small"
          label={`${group.all.length}`}
          sx={{
            mr: 1,
            backgroundColor: (theme) => alpha(theme.palette.primary.main, 0.1),
            color: (theme) => theme.palette.primary.main,
          }}
        />
        {headState?.open ? <ExpandLessRounded /> : <ExpandMoreRounded />}
      </Box>
    </ListItemButton>
  );
});

const StyledPrimary = styled("span")`
  font-size: 16px;
  font-weight: 700;
  line-height: 1.5;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
`;
const StyledSubtitle = styled("span")(({ theme }) => ({
  fontSize: 13,
  overflow: "hidden",
  color: theme.palette.text.secondary,
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
}));

const StyledTypeBox = styled(Box)(({ theme }) => ({
  display: "inline-block",
  border: "1px solid #ccc",
  borderColor: alpha(theme.palette.primary.main, 0.5),
  color: alpha(theme.palette.primary.main, 0.8),
  borderRadius: 4,
  fontSize: 10,
  padding: "0 4px",
  lineHeight: 1.5,
  marginRight: "8px",
}));
