import { useCallback, useEffect, useReducer } from "react";

import { useProfiles } from "@/hooks/use-profiles";
import { resolvePrimaryProfileUid } from "@/services/profile-merge";

import { ProxySortType } from "./use-filter-sort";

export interface HeadState {
  open?: boolean;
  showType: boolean;
  sortType: ProxySortType;
  filterText: string;
  filterMatchCase?: boolean;
  filterMatchWholeWord?: boolean;
  filterUseRegularExpression?: boolean;
  textState: "url" | "filter" | null;
  testUrl: string;
}

type HeadStateMap = Record<string, HeadState>;
type HeadStateStorage = Record<string, HeadStateMap>;

interface HeadStateStore {
  profileUid: string;
  data: HeadStateMap;
}

const HEAD_STATE_KEY = "proxy-head-state";
export const DEFAULT_STATE: HeadState = {
  open: false,
  showType: true,
  sortType: 0,
  filterText: "",
  filterMatchCase: false,
  filterMatchWholeWord: false,
  filterUseRegularExpression: false,
  textState: null,
  testUrl: "",
};

type HeadStateAction =
  | { type: "reset"; profileUid: string }
  | { type: "replace"; profileUid: string; payload: HeadStateMap }
  | {
      type: "update";
      profileUid: string;
      groupName: string;
      patch: Partial<HeadState>;
    };

function headStateReducer(
  state: HeadStateStore,
  action: HeadStateAction,
): HeadStateStore {
  switch (action.type) {
    case "reset":
      return { profileUid: action.profileUid, data: {} };
    case "replace":
      return { profileUid: action.profileUid, data: action.payload };
    case "update": {
      if (!action.profileUid || state.profileUid !== action.profileUid) {
        return state;
      }
      const prev = state.data[action.groupName] || DEFAULT_STATE;
      return {
        ...state,
        data: {
          ...state.data,
          [action.groupName]: { ...prev, ...action.patch },
        },
      };
    }
    default:
      return state;
  }
}

export function useHeadStateNew() {
  const { profiles } = useProfiles();
  const current = resolvePrimaryProfileUid(profiles?.current, profiles?.items);

  const [state, dispatch] = useReducer(headStateReducer, {
    profileUid: "",
    data: {},
  });

  useEffect(() => {
    if (!current) return;
    try {
      const raw = localStorage.getItem(HEAD_STATE_KEY);
      const data = (raw ? JSON.parse(raw) : {}) as HeadStateStorage;

      const value = data?.[current] || {};

      if (value && typeof value === "object" && !Array.isArray(value)) {
        dispatch({ type: "replace", profileUid: current, payload: value });
      } else {
        dispatch({ type: "reset", profileUid: current });
      }
    } catch {
      dispatch({ type: "reset", profileUid: current });
    }
  }, [current]);

  useEffect(() => {
    // Skip persisting when profileUid isn't ready or state still belongs to a previous profile.
    if (!current || state.profileUid !== current) return;
    const timer = setTimeout(() => {
      try {
        const item = localStorage.getItem(HEAD_STATE_KEY);

        let data = (item ? JSON.parse(item) : {}) as HeadStateStorage;

        if (!data || typeof data !== "object") data = {};

        data[current] = state.data;

        localStorage.setItem(HEAD_STATE_KEY, JSON.stringify(data));
      } catch {}
    });

    return () => clearTimeout(timer);
  }, [state, current]);

  const setHeadState = useCallback(
    (groupName: string, obj: Partial<HeadState>) => {
      if (!current) return;
      dispatch({ type: "update", profileUid: current, groupName, patch: obj });
    },
    [current],
  );

  return [state.data, setHeadState] as const;
}
