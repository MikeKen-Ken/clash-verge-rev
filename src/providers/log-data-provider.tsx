import type { ReactNode } from "react";
import { useLocation } from "react-router";

import { useLogData } from "@/hooks/use-log-data";
import { useVisibility } from "@/hooks/use-visibility";

import { LogDataContext } from "./log-data-context";

/**
 * 在主导航布局内常驻挂载日志状态，避免切换路由后丢失已缓冲条目。
 * 窗口可见但不在「日志」页时仅在内存中缓冲；窗口隐藏时暂停日志 WebSocket，恢复可见后再重连并通过 getClashLogs() 回填。
 */
export const LogDataProvider = ({ children }: { children: ReactNode }) => {
  const { pathname } = useLocation();
  const visible = useVisibility();
  const isActive = visible && pathname === "/logs";
  const value = useLogData(isActive, visible);
  return <LogDataContext value={value}>{children}</LogDataContext>;
};
