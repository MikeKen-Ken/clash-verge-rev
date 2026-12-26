import { Close, CropSquare, FilterNone, Minimize } from "@mui/icons-material";
import { Box, IconButton, Tooltip } from "@mui/material";
import { forwardRef, useImperativeHandle } from "react";
import { useTranslation } from "react-i18next";

import { useWindowControls } from "@/hooks/use-window";
import getSystem from "@/utils/get-system";

export const WindowControls = forwardRef(function WindowControls(props, ref) {
  const OS = getSystem();
  const { t } = useTranslation();
  const {
    currentWindow,
    maximized,
    minimize,
    close,
    toggleFullscreen,
    toggleMaximize,
  } = useWindowControls();

  useImperativeHandle(
    ref,
    () => ({
      currentWindow,
      maximized,
      minimize,
      close,
      toggleFullscreen,
      toggleMaximize,
    }),
    [
      currentWindow,
      maximized,
      minimize,
      close,
      toggleFullscreen,
      toggleMaximize,
    ],
  );

  // 通过前端对 tauri 窗口进行翻转全屏时会短暂地与系统图标重叠渲染。
  // 这可能是上游缺陷，保险起见跨平台以窗口的最大化翻转为准。

  return (
    <Box
      sx={{
        display: "flex",
        gap: 1,
        alignItems: "center",
        "> button": {
          cursor: "default",
        },
      }}
    >
      {OS === "macos" && (
        <>
          {/* macOS 风格：关闭 → 最小化 → 全屏 */}
          <Tooltip title={t("shared.actions.close", "Close")}>
            <IconButton
              size="small"
              aria-label={t("shared.actions.close", "Close")}
              sx={{ fontSize: 14 }}
              onClick={close}
            >
              <Close fontSize="inherit" color="inherit" />
            </IconButton>
          </Tooltip>
          <Tooltip title={t("layout.components.window.minimize", "Minimize")}>
            <IconButton
              size="small"
              aria-label={t("layout.components.window.minimize", "Minimize")}
              sx={{ fontSize: 14 }}
              onClick={minimize}
            >
              <Minimize fontSize="inherit" color="inherit" />
            </IconButton>
          </Tooltip>
          <Tooltip
            title={
              maximized
                ? t("layout.components.window.unmaximize", "Restore")
                : t("layout.components.window.maximize", "Maximize")
            }
          >
            <IconButton
              size="small"
              aria-label={
                maximized
                  ? t("layout.components.window.unmaximize", "Restore")
                  : t("layout.components.window.maximize", "Maximize")
              }
              sx={{ fontSize: 14 }}
              onClick={toggleMaximize}
            >
              {maximized ? (
                <FilterNone fontSize="inherit" color="inherit" />
              ) : (
                <CropSquare fontSize="inherit" color="inherit" />
              )}
            </IconButton>
          </Tooltip>
        </>
      )}

      {(OS === "windows" || OS === "linux") && (
        <>
          {/* Windows / Linux 风格：最小化 → 最大化 → 关闭 */}
          <Tooltip title={t("layout.components.window.minimize", "Minimize")}>
            <IconButton
              size="small"
              aria-label={t("layout.components.window.minimize", "Minimize")}
              sx={{ fontSize: 16 }}
              onClick={minimize}
            >
              <Minimize fontSize="inherit" color="inherit" />
            </IconButton>
          </Tooltip>
          <Tooltip
            title={
              maximized
                ? t("layout.components.window.unmaximize", "Restore")
                : t("layout.components.window.maximize", "Maximize")
            }
          >
            <IconButton
              size="small"
              aria-label={
                maximized
                  ? t("layout.components.window.unmaximize", "Restore")
                  : t("layout.components.window.maximize", "Maximize")
              }
              sx={{ fontSize: 16 }}
              onClick={toggleMaximize}
            >
              {maximized ? (
                <FilterNone fontSize="inherit" color="inherit" />
              ) : (
                <CropSquare fontSize="inherit" color="inherit" />
              )}
            </IconButton>
          </Tooltip>
          <Tooltip title={t("shared.actions.close", "Close")}>
            <IconButton
              size="small"
              aria-label={t("shared.actions.close", "Close")}
              sx={{
                fontSize: 16,
                ":hover": { bgcolor: "red", color: "white" },
              }}
              onClick={close}
            >
              <Close fontSize="inherit" color="inherit" />
            </IconButton>
          </Tooltip>
        </>
      )}
    </Box>
  );
});
