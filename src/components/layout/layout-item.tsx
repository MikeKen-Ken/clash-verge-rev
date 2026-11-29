import type {
  DraggableAttributes,
  DraggableSyntheticListeners,
} from "@dnd-kit/core";
import {
  alpha,
  ListItem,
  ListItemButton,
  ListItemIcon,
  ListItemText,
} from "@mui/material";
import type { CSSProperties, ReactNode } from "react";
import { useMatch, useNavigate, useResolvedPath } from "react-router";

import { useVerge } from "@/hooks/use-verge";

interface SortableProps {
  setNodeRef?: (element: HTMLElement | null) => void;
  attributes?: DraggableAttributes;
  listeners?: DraggableSyntheticListeners;
  style?: CSSProperties;
  isDragging?: boolean;
  disabled?: boolean;
}

interface Props {
  to: string;
  children: string;
  icon: ReactNode[];
  sortable?: SortableProps;
}
export const LayoutItem = (props: Props) => {
  const { to, children, icon, sortable } = props;
  const { verge } = useVerge();
  const { menu_icon } = verge ?? {};
  const navCollapsed = verge?.collapse_navbar ?? false;
  const resolved = useResolvedPath(to);
  const match = useMatch({ path: resolved.pathname, end: true });
  const navigate = useNavigate();

  const effectiveMenuIcon =
    navCollapsed && menu_icon === "disable" ? "monochrome" : menu_icon;

  const { setNodeRef, attributes, listeners, style, isDragging, disabled } =
    sortable ?? {};

  const draggable = Boolean(sortable) && !disabled;
  const dragHandleProps = draggable
    ? { ...(attributes ?? {}), ...(listeners ?? {}) }
    : undefined;

  const showMonochromeIcon =
    effectiveMenuIcon === "monochrome" || !effectiveMenuIcon;
  const showColorfulIcon = effectiveMenuIcon === "colorful";
  const navIcon = icon[1] ?? icon[0];
  const iconSx = {
    color: "text.primary",
    minWidth: 24,
    width: 24,
    m: 0,
    justifyContent: "center",
    cursor: draggable ? "grab" : "inherit",
  };

  return (
    <ListItem
      ref={setNodeRef}
      style={style}
      sx={[
        {
          display: "block",
          width: "100%",
          maxWidth: 250,
          mx: "auto",
          py: 0.375,
          px: navCollapsed ? 0 : 1.5,
        },
        isDragging ? { opacity: 0.78 } : {},
      ]}
    >
      <ListItemButton
        selected={!!match}
        {...(dragHandleProps ?? {})}
        sx={[
          {
            borderRadius: "10px",
            position: "relative",
            display: "flex",
            width: "100%",
            minHeight: 42,
            boxSizing: "border-box",
            justifyContent: navCollapsed ? "center" : "flex-start",
            alignItems: "center",
            gap: 1.5,
            m: 0,
            px: navCollapsed ? 0 : 1.5,
            py: 0.875,
            cursor: draggable ? "grab" : "pointer",
            transition: "background-color 160ms ease",
            "&:active": draggable ? { cursor: "grabbing" } : {},
            "& .MuiListItemText-root": {
              m: 0,
              flex: "1 1 auto",
              textAlign: "left",
            },
            "& .MuiListItemText-primary": {
              color: "text.primary",
              fontWeight: 600,
              fontSize: "14px",
            },
          },
          ({ palette: { mode, primary } }) => {
            const bgcolor =
              mode === "light"
                ? alpha(primary.main, 0.12)
                : alpha(primary.main, 0.24);
            const color = mode === "light" ? primary.main : "#FFFFFF";
            return {
              "&.Mui-selected": {
                bgcolor,
                ...(navCollapsed
                  ? {}
                  : {
                      "&::before": {
                        content: '""',
                        position: "absolute",
                        left: 0,
                        top: "50%",
                        transform: "translateY(-50%)",
                        width: 3,
                        height: 20,
                        borderRadius: "0 3px 3px 0",
                        backgroundColor: primary.main,
                      },
                    }),
              },
              "&.Mui-selected:hover": { bgcolor },
              "&.Mui-selected .MuiListItemIcon-root": { color },
              "&.Mui-selected .MuiListItemText-primary": {
                color,
                fontWeight: 700,
              },
            };
          },
        ]}
        title={navCollapsed ? children : undefined}
        aria-label={navCollapsed ? children : undefined}
        onClick={() => navigate(to)}
      >
        {showMonochromeIcon && (
          <ListItemIcon sx={iconSx}>{navIcon}</ListItemIcon>
        )}
        {showColorfulIcon && <ListItemIcon sx={iconSx}>{navIcon}</ListItemIcon>}
        {!navCollapsed && <ListItemText primary={children} />}
      </ListItemButton>
    </ListItem>
  );
};
