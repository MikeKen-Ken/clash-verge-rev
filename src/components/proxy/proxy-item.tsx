import {
  CheckCircleOutlineRounded,
  LabelOutlined,
  PushPinRounded,
} from "@mui/icons-material";
import {
  alpha,
  Box,
  ListItem,
  ListItemButton,
  ListItemIcon,
  ListItemText,
  styled,
  SxProps,
  Theme,
  useTheme,
} from "@mui/material";
import { useLockFn } from "ahooks";
import { memo, useCallback, useEffect, useReducer } from "react";

import { BaseLoading } from "@/components/base";
import { EffectiveDelayLabel } from "@/components/proxy/effective-delay-label";
import {
  getProxyDelayTone,
  PROXY_CARD_SELECTED_TEXT,
  proxyCardBg,
  proxyCardBorder,
  proxyCardHoverBg,
  proxyCardSelectedBg,
  proxyCardSelectedHoverBg,
  proxyCardText,
  proxyDelayToneColor,
} from "@/components/proxy/proxy-card-colors";
import delayManager, {
  getGroupDelayTimeout,
  DelayUpdate,
} from "@/services/delay";

interface Props {
  group: IProxyGroupItem;
  proxy: IProxyItem;
  selected: boolean;
  /** 仅当为 true 时显示「手动选择」图标（Selector/URLTest/Fallback 组且 profile 与 core 一致时） */
  showManualIcon?: boolean;
  showType?: boolean;
  /** 当该项是子分组时，展示「分组名 (该分组当前使用的节点)」 */
  itemDisplayName?: string;
  sx?: SxProps<Theme>;
  onClick?: (name: string) => void;
}

const Widget = styled(Box)(() => ({
  padding: "3px 6px",
  fontSize: 14,
  borderRadius: "4px",
}));

const TypeBox = styled("span")(() => ({
  display: "inline-block",
  border: "1px solid currentColor",
  opacity: 0.55,
  borderRadius: 4,
  fontSize: 10,
  marginRight: "4px",
  padding: "0 2px",
  lineHeight: 1.25,
}));

export const ProxyItem = memo(function ProxyItem(props: Props) {
  const {
    group,
    proxy,
    selected,
    showManualIcon = false,
    showType = true,
    itemDisplayName,
    sx,
    onClick,
  } = props;

  const presetList = ["DIRECT", "REJECT", "REJECT-DROP", "PASS", "COMPATIBLE"];
  const isPreset = presetList.includes(proxy.name);
  // -1/<=0 为不显示，-2 为 loading
  const [delayState, setDelayState] = useReducer(
    (_: DelayUpdate, next: DelayUpdate) => next,
    { delay: -1, updatedAt: 0 },
  );
  const timeout = getGroupDelayTimeout(group, showManualIcon);

  useEffect(() => {
    if (isPreset) return;
    delayManager.setListener(proxy.name, group.name, setDelayState);

    return () => {
      delayManager.removeListener(proxy.name, group.name);
    };
  }, [proxy.name, group.name, isPreset]);

  const updateDelay = useCallback(() => {
    if (!proxy) return;
    const cachedUpdate = delayManager.getProxyDelayUpdate(proxy, group.name);
    if (cachedUpdate) {
      setDelayState({ ...cachedUpdate });
      return;
    }

    const fallbackDelay = delayManager.getDelayFix(proxy, group.name);
    if (fallbackDelay === -1) {
      setDelayState({ delay: -1, updatedAt: 0 });
      return;
    }

    let updatedAt = 0;
    const history = proxy.history;
    if (history && history.length > 0) {
      const lastRecord = history[history.length - 1];
      const parsed = Date.parse(lastRecord.time);
      if (!Number.isNaN(parsed)) {
        updatedAt = parsed;
      }
    }

    setDelayState({
      delay: fallbackDelay,
      updatedAt,
    });
  }, [proxy, group.name]);

  useEffect(() => {
    updateDelay();
  }, [updateDelay]);

  const onDelay = useLockFn(async () => {
    setDelayState({ delay: -2, updatedAt: Date.now() });
    setDelayState(
      await delayManager.checkDelay(proxy.name, group.name, timeout),
    );
  });

  const muiTheme = useTheme();
  const delayValue = delayState.delay;
  const delayText =
    delayValue > 0 ? delayManager.formatDelay(delayValue, timeout) : "";
  const isSuccess =
    delayText !== "" &&
    delayText !== "T" &&
    delayText !== "E" &&
    delayText !== "-" &&
    delayText !== "testing";

  return (
    <ListItem sx={sx}>
      <ListItemButton
        dense
        className="proxy-card"
        selected={selected}
        data-selected={selected ? "1" : "0"}
        data-success={isSuccess ? "1" : "0"}
        onClick={() => onClick?.(proxy.name)}
        sx={[
          { borderRadius: "12px", position: "relative" },
          (theme) => {
            const showDelay = delayValue > 0;
            const mode = theme.palette.mode;
            const cardBg = proxyCardBg(mode);
            const cardHoverBg = proxyCardHoverBg(mode);
            const cardBorder = proxyCardBorder(mode);
            const cardText = proxyCardText(mode);
            const selectedBg = proxyCardSelectedBg(mode);
            const selectedHoverBg = proxyCardSelectedHoverBg(mode);

            return {
              "&:hover .the-check": { display: !showDelay ? "block" : "none" },
              "&:hover .the-delay": { display: showDelay ? "block" : "none" },
              "&:hover .the-icon": { display: "none" },
              "& .the-pin": {
                position: "absolute",
                top: 4,
                right: 4,
                opacity: 0.85,
              },
              "& .MuiListItemText-primary": {
                color: "inherit",
                fontWeight: 600,
                fontSize: "14px",
                lineHeight: 1.3,
              },
              "& .MuiListItemText-secondary": {
                color: "inherit",
                opacity: 0.78,
                mt: 0.25,
              },
              backgroundColor: cardBg,
              border: `1px solid ${cardBorder}`,
              color: cardText,
              transition:
                "background-color 140ms ease, border-color 140ms ease",
              "&:hover": { backgroundColor: cardHoverBg },
              "&.Mui-selected, &.Mui-selected:hover": {
                backgroundColor: selectedBg,
                borderColor: selectedBg,
                color: PROXY_CARD_SELECTED_TEXT,
              },
              "&.Mui-selected:hover": {
                backgroundColor: selectedHoverBg,
                borderColor: selectedHoverBg,
              },
              marginBottom: "8px",
              minHeight: "52px",
            };
          },
        ]}
      >
        <ListItemText
          title={itemDisplayName ?? proxy.name}
          primary={
            <Box
              sx={{
                display: "flex",
                alignItems: "center",
                minWidth: 0,
                overflow: "hidden",
              }}
            >
              {showManualIcon && group.type?.toLowerCase() !== "fallback" && (
                <LabelOutlined
                  sx={{
                    fontSize: 14,
                    mr: 0.5,
                    flexShrink: 0,
                    color: "inherit",
                  }}
                  titleAccess="manual"
                />
              )}
              <Box
                component="span"
                sx={{
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                }}
              >
                {itemDisplayName ?? proxy.name}
                {showType && proxy.now && !itemDisplayName && ` - ${proxy.now}`}
              </Box>
            </Box>
          }
          secondary={
            showType ? (
              <Box
                component="span"
                sx={{
                  display: "inline-flex",
                  flexWrap: "wrap",
                  alignItems: "center",
                }}
              >
                {!!proxy.provider && <TypeBox>{proxy.provider}</TypeBox>}
                <TypeBox>{proxy.type}</TypeBox>
                {proxy.udp && <TypeBox>UDP</TypeBox>}
                {proxy.xudp && <TypeBox>XUDP</TypeBox>}
                {proxy.tfo && <TypeBox>TFO</TypeBox>}
                {proxy.mptcp && <TypeBox>MPTCP</TypeBox>}
                {proxy.smux && <TypeBox>SMUX</TypeBox>}
              </Box>
            ) : undefined
          }
          slotProps={{
            secondary: { component: "div" },
          }}
        />

        <ListItemIcon
          sx={{
            justifyContent: "flex-end",
            color: "inherit",
            display: isPreset ? "none" : "",
          }}
        >
          <Box
            sx={{
              display: "flex",
              flexDirection: "column",
              alignItems: "flex-end",
            }}
          >
            {delayValue === -2 && (
              <Widget>
                <BaseLoading />
              </Widget>
            )}

            {delayValue !== -2 && (
              <Widget
                className="the-check"
                onClick={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  onDelay();
                }}
                sx={({ palette }) => ({
                  display: "none", // hover 时显示
                  ":hover": { bgcolor: alpha(palette.primary.main, 0.15) },
                })}
              >
                Check
              </Widget>
            )}

            {delayValue > 0 && (
              // 显示延迟
              <Widget
                className="the-delay"
                onClick={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  onDelay();
                }}
                color={proxyDelayToneColor(
                  muiTheme.palette.mode,
                  selected,
                  getProxyDelayTone(delayValue, timeout),
                )}
                sx={({ palette }) => ({
                  fontWeight: 600,
                  fontVariantNumeric: "tabular-nums",
                  ":hover": { bgcolor: alpha(palette.primary.main, 0.15) },
                })}
              >
                {delayManager.formatDelay(delayValue, timeout)}
              </Widget>
            )}

            {delayValue !== -2 && delayValue <= 0 && selected && (
              // 展示已选择的 icon
              <CheckCircleOutlineRounded
                className="the-icon"
                sx={{ fontSize: 16 }}
              />
            )}
            <EffectiveDelayLabel
              proxyName={proxy.name}
              groupName={group.name}
              selected={selected}
            />
          </Box>
        </ListItemIcon>
        {showManualIcon && group.type?.toLowerCase()?.includes("fallback") && (
          <PushPinRounded
            className="the-pin"
            sx={{ fontSize: 13, color: "inherit" }}
            titleAccess="manual"
          />
        )}
      </ListItemButton>
    </ListItem>
  );
});
