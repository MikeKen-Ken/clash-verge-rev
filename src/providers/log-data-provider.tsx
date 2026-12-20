import type { ReactNode } from "react";
import { useLocation } from "react-router";

import { useLogData } from "@/hooks/use-log-data";
import { useVisibility } from "@/hooks/use-visibility";

import { LogDataContext } from "./log-data-context";

/**
 * 在主导航布局内常驻挂载日志状态，避免切换路由后丢失已缓冲条目。
 * 仅在窗口可见且处于「日志」页时连接 /logs WebSocket；离开日志页或隐藏窗口时断开连接，重新进入时通过 getClashLogs() 回填。
 */
export const LogDataProvider = ({ children }: { children: ReactNode }) => {
  const { pathname } = useLocation();
  const visible = useVisibility();
  const isActive = visible && pathname === "/logs";
  const value = useLogData(isActive, visible);
  return <LogDataContext value={value}>{children}</LogDataContext>;
};
