import { createContext, use } from "react";

import type { useConnectionDataController } from "@/hooks/use-connection-data";

type ControllerResult = ReturnType<typeof useConnectionDataController>;

export type ConnectionSummaryContextValue = ControllerResult["summaryValue"];
export type ConnectionFullDataContextValue = ControllerResult["fullValue"];

export const ConnectionSummaryContext =
  createContext<ConnectionSummaryContextValue | null>(null);

export const ConnectionFullDataContext =
  createContext<ConnectionFullDataContextValue | null>(null);

export const useConnectionSummary = (): ConnectionSummaryContextValue => {
  const context = use(ConnectionSummaryContext);
  if (!context) {
    throw new Error(
      "useConnectionSummary must be used within ConnectionDataProvider",
    );
  }
  return context;
};

export const useConnectionDataContext = (): ConnectionFullDataContextValue => {
  const context = use(ConnectionFullDataContext);
  if (!context) {
    throw new Error(
      "useConnectionDataContext must be used within ConnectionDataProvider",
    );
  }
  return context;
};
