import type { ReactNode } from "react";
import { useLocation } from "react-router";

import { useConnectionDataController } from "@/hooks/use-connection-data";

import {
  ConnectionFullDataContext,
  ConnectionSummaryContext,
} from "./connection-data-context";

/**
 * Single app-wide /connections WebSocket owner mounted inside Layout.
 * - On `/connections`: full snapshot mode (500ms flush, history merge, IndexedDB persistence).
 * - On all other routes: lightweight summary mode (2000ms flush, scalar traffic totals only, no IndexedDB writes).
 */
export const ConnectionDataProvider = ({
  children,
}: {
  children: ReactNode;
}) => {
  const { pathname } = useLocation();
  const fullMode = pathname === "/connections";
  const { summaryValue, fullValue } = useConnectionDataController(fullMode);

  return (
    <ConnectionFullDataContext value={fullValue}>
      <ConnectionSummaryContext value={summaryValue}>
        {children}
      </ConnectionSummaryContext>
    </ConnectionFullDataContext>
  );
};
