import {
  DndContext,
  KeyboardSensor,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import {
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { Box, List, Menu, MenuItem, Paper, ThemeProvider } from "@mui/material";
import dayjs from "dayjs";
import relativeTime from "dayjs/plugin/relativeTime";
import type { CSSProperties } from "react";
import { useCallback, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Outlet, useNavigate } from "react-router";
import { SWRConfig } from "swr";

import { BaseErrorBoundary } from "@/components/base";
import { AutoUpdateBridge } from "@/components/layout/auto-update-bridge";
import { GoogleCheckSchedulerBridge } from "@/components/layout/google-check-scheduler-bridge";
import { LayoutItem } from "@/components/layout/layout-item";
import { NoticeManager } from "@/components/layout/notice-manager";
import { SidebarBrand } from "@/components/layout/sidebar-brand";
import { SidebarStatusCard } from "@/components/layout/sidebar-status-card";
import { WindowControls } from "@/components/layout/window-controller";
import { useCloseAllWithDelayCheck } from "@/hooks/use-close-all-with-delay-check";
import { useFallbackSwitchNotify } from "@/hooks/use-fallback-switch-notify";
import { useVerge } from "@/hooks/use-verge";
import { useWindowDecorations } from "@/hooks/use-window";
import { ConnectionDataProvider } from "@/providers/connection-data-provider";
import { LogDataProvider } from "@/providers/log-data-provider";
import { useThemeMode } from "@/services/states";
import getSystem from "@/utils/get-system";

import {
  useAppInitialization,
  useCustomTheme,
  useGlobalShortcuts,
  useLayoutEvents,
  useLoadingOverlay,
  useNavMenuOrder,
  useWindowHeartbeat,
} from "./_layout/hooks";
import { handleNoticeMessage } from "./_layout/utils";
import { navItems } from "./_routers";

import "dayjs/locale/zh-cn";

export const portableFlag = false;

const SWR_CONFIG = {
  errorRetryCount: 3,
  // TODO remove the 5000ms
  errorRetryInterval: 5000,
  onError: (error: unknown, key: string) => {
    // 启动阶段核心管道可能尚未就绪，这些 key 会重试成功，不刷控制台
    const silentKeys = ["getVersion", "getClashConfig", "getAutotemProxy"];
    if (silentKeys.includes(key)) return;

    console.error(`SWR Error for ${key}:`, error);
  },
  dedupingInterval: 2000,
};

const CloseAllDelayCheckBridge = () => {
  useCloseAllWithDelayCheck();
  return null;
};

const FallbackSwitchNotifyBridge = () => {
  useFallbackSwitchNotify();
  return null;
};

type NavItem = (typeof navItems)[number];

type MenuContextPosition = { top: number; left: number };

interface SortableNavMenuItemProps {
  item: NavItem;
  label: string;
}

const SortableNavMenuItem = ({ item, label }: SortableNavMenuItemProps) => {
  const {
    attributes,
    listeners,
    setNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({
    id: item.path,
  });

  const style: CSSProperties = {
    transform: CSS.Transform.toString(transform),
    transition,
  };

  if (isDragging) {
    style.zIndex = 100;
  }

  return (
    <LayoutItem
      to={item.path}
      icon={item.icon}
      sortable={{
        setNodeRef,
        attributes,
        listeners,
        style,
        isDragging,
      }}
    >
      {label}
    </LayoutItem>
  );
};

dayjs.extend(relativeTime);
dayjs.locale("zh-cn");

const OS = getSystem();

const Layout = () => {
  const mode = useThemeMode();
  const { t } = useTranslation();
  const { theme } = useCustomTheme();
  const { verge, mutateVerge, patchVerge } = useVerge();
  const navCollapsed = verge?.collapse_navbar ?? false;
  const navigate = useNavigate();
  const themeReady = useMemo(() => Boolean(theme), [theme]);

  const [menuUnlocked, setMenuUnlocked] = useState(false);
  const [menuContextPosition, setMenuContextPosition] =
    useState<MenuContextPosition | null>(null);

  const windowControlsRef = useRef<any>(null);
  const { decorated } = useWindowDecorations();

  const sensors = useSensors(
    useSensor(PointerSensor, {
      activationConstraint: {
        distance: 6,
      },
    }),
    useSensor(KeyboardSensor, {
      coordinateGetter: sortableKeyboardCoordinates,
    }),
  );

  const handleMenuOrderOptimisticUpdate = useCallback(
    (order: string[]) => {
      mutateVerge(
        (prev) => (prev ? { ...prev, menu_order: order } : prev),
        false,
      );
    },
    [mutateVerge],
  );

  const handleMenuOrderPersist = useCallback(
    (order: string[]) => patchVerge({ menu_order: order }),
    [patchVerge],
  );

  const {
    menuOrder,
    navItemMap,
    handleMenuDragEnd,
    isDefaultOrder,
    resetMenuOrder,
  } = useNavMenuOrder({
    enabled: menuUnlocked,
    items: navItems,
    storedOrder: verge?.menu_order,
    onOptimisticUpdate: handleMenuOrderOptimisticUpdate,
    onPersist: handleMenuOrderPersist,
  });

  const handleMenuContextMenu = useCallback(
    (event: React.MouseEvent<HTMLElement>) => {
      event.preventDefault();
      event.stopPropagation();
      setMenuContextPosition({ top: event.clientY, left: event.clientX });
    },
    [],
  );

  const handleMenuContextClose = useCallback(() => {
    setMenuContextPosition(null);
  }, []);

  const handleResetMenuOrder = useCallback(() => {
    setMenuContextPosition(null);
    void resetMenuOrder();
  }, [resetMenuOrder]);

  const handleUnlockMenu = useCallback(() => {
    setMenuUnlocked(true);
    setMenuContextPosition(null);
  }, []);

  const handleLockMenu = useCallback(() => {
    setMenuUnlocked(false);
    setMenuContextPosition(null);
  }, []);

  const handleToggleNavCollapsed = useCallback(() => {
    setMenuContextPosition(null);
    void patchVerge({ collapse_navbar: !navCollapsed });
  }, [navCollapsed, patchVerge]);

  const customTitlebar = useMemo(
    () =>
      !decorated ? (
        <div className="the_titlebar" data-tauri-drag-region="true">
          <WindowControls ref={windowControlsRef} />
        </div>
      ) : null,
    [decorated],
  );

  useLoadingOverlay(themeReady);
  useAppInitialization();
  useWindowHeartbeat();
  useGlobalShortcuts({ menuOrder, navigate });

  const handleNotice = useCallback(
    (payload: [string, string]) => {
      const [status, msg] = payload;
      try {
        handleNoticeMessage(status, msg, t, navigate);
      } catch (error) {
        console.error("[NotificationHandler] Failed:", error);
      }
    },
    [t, navigate],
  );

  useLayoutEvents(handleNotice);

  if (!themeReady) {
    return (
      <div
        style={{
          width: "100vw",
          height: "100vh",
          background: mode === "light" ? "#fff" : "#181a1b",
          transition: "background 0.2s",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          color: mode === "light" ? "#333" : "#fff",
        }}
      ></div>
    );
  }

  return (
    <SWRConfig value={SWR_CONFIG}>
      <ThemeProvider theme={theme}>
        <CloseAllDelayCheckBridge />
        <FallbackSwitchNotifyBridge />
        <AutoUpdateBridge />
        <GoogleCheckSchedulerBridge />
        {/* 左侧底部窗口控制按钮 */}
        <NoticeManager position={verge?.notice_position} />
        <div
          style={{
            animation: "fadeIn 0.5s",
            WebkitAnimation: "fadeIn 0.5s",
          }}
        />
        <style>
          {`
            @keyframes fadeIn {
              from { opacity: 0; }
              to { opacity: 1; }
            }
          `}
        </style>
        <Paper
          square
          elevation={0}
          className={`${OS} layout${navCollapsed ? " layout--nav-collapsed" : ""}`}
          style={{
            borderTopLeftRadius: "0px",
            borderTopRightRadius: "0px",
          }}
          onContextMenu={(e) => {
            if (
              OS === "windows" &&
              !["input", "textarea"].includes(
                e.currentTarget.tagName.toLowerCase(),
              ) &&
              !e.currentTarget.isContentEditable
            ) {
              e.preventDefault();
            }
          }}
          sx={[
            ({ palette }) => ({
              bgcolor: palette.background.paper,
            }),
            OS === "linux"
              ? {
                  borderRadius: "8px",
                  width: "100vw",
                  height: "100vh",
                }
              : {},
          ]}
        >
          {/* Custom titlebar - rendered only when decorated is false, memoized for performance */}
          {customTitlebar}

          <ConnectionDataProvider>
            <div className="layout-content">
              <div className="layout-content__left">
                <SidebarBrand />

                {menuUnlocked && (
                  <Box
                    sx={(theme) => ({
                      px: 1.5,
                      py: 0.75,
                      mx: "auto",
                      mb: 1,
                      maxWidth: 250,
                      borderRadius: 1.5,
                      fontSize: 12,
                      fontWeight: 600,
                      textAlign: "center",
                      color: theme.palette.warning.contrastText,
                      bgcolor:
                        theme.palette.mode === "light"
                          ? theme.palette.warning.main
                          : theme.palette.warning.dark,
                    })}
                  >
                    {t("layout.components.navigation.menu.reorderMode")}
                  </Box>
                )}

                {menuUnlocked ? (
                  <DndContext
                    sensors={sensors}
                    collisionDetection={closestCenter}
                    onDragEnd={handleMenuDragEnd}
                  >
                    <SortableContext items={menuOrder}>
                      <List
                        className="the-menu"
                        onContextMenu={handleMenuContextMenu}
                      >
                        {menuOrder.map((path) => {
                          const item = navItemMap.get(path);
                          if (!item) {
                            return null;
                          }
                          return (
                            <SortableNavMenuItem
                              key={item.path}
                              item={item}
                              label={t(item.label)}
                            />
                          );
                        })}
                      </List>
                    </SortableContext>
                  </DndContext>
                ) : (
                  <List
                    className="the-menu"
                    onContextMenu={handleMenuContextMenu}
                  >
                    {menuOrder.map((path) => {
                      const item = navItemMap.get(path);
                      if (!item) {
                        return null;
                      }
                      return (
                        <LayoutItem
                          key={item.path}
                          to={item.path}
                          icon={item.icon}
                        >
                          {t(item.label)}
                        </LayoutItem>
                      );
                    })}
                  </List>
                )}

                <SidebarStatusCard />

                <Menu
                  open={Boolean(menuContextPosition)}
                  onClose={handleMenuContextClose}
                  anchorReference="anchorPosition"
                  anchorPosition={
                    menuContextPosition
                      ? {
                          top: menuContextPosition.top,
                          left: menuContextPosition.left,
                        }
                      : undefined
                  }
                  transitionDuration={200}
                  slotProps={{
                    list: {
                      sx: { py: 0.5 },
                    },
                  }}
                >
                  <MenuItem onClick={handleToggleNavCollapsed} dense>
                    {navCollapsed
                      ? t("layout.components.navigation.menu.expandNavBar")
                      : t("layout.components.navigation.menu.collapseNavBar")}
                  </MenuItem>
                  <MenuItem
                    onClick={menuUnlocked ? handleLockMenu : handleUnlockMenu}
                    dense
                  >
                    {menuUnlocked
                      ? t("layout.components.navigation.menu.lock")
                      : t("layout.components.navigation.menu.unlock")}
                  </MenuItem>
                  <MenuItem
                    onClick={handleResetMenuOrder}
                    dense
                    disabled={isDefaultOrder}
                  >
                    {t("layout.components.navigation.menu.restoreDefaultOrder")}
                  </MenuItem>
                </Menu>
              </div>

              <div className="layout-content__right">
                <div className="the-bar"></div>
                <div className="the-content">
                  <LogDataProvider>
                    <BaseErrorBoundary>
                      <Outlet />
                    </BaseErrorBoundary>
                  </LogDataProvider>
                </div>
              </div>
            </div>
          </ConnectionDataProvider>
        </Paper>
      </ThemeProvider>
    </SWRConfig>
  );
};

export default Layout;
