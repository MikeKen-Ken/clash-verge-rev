import { useCallback, useMemo, useState } from "react";

import type { SearchState } from "@/components/base";
import { compileStringMatcher } from "@/utils/search-matcher";

export type SearchablePage = "connections" | "logs";

const INITIAL_SEARCH_STATE: SearchState = {
  text: "",
  matchCase: false,
  matchWholeWord: false,
  useRegularExpression: false,
};

const savedPageSearches: Record<SearchablePage, SearchState> = {
  connections: INITIAL_SEARCH_STATE,
  logs: INITIAL_SEARCH_STATE,
};

const setPageSearch = (page: SearchablePage, state: SearchState): void => {
  savedPageSearches[page] = state;
};

export const getSavedPageSearch = (page: SearchablePage): SearchState =>
  savedPageSearches[page];

export const resetSavedPageSearches = (): void => {
  savedPageSearches.connections = INITIAL_SEARCH_STATE;
  savedPageSearches.logs = INITIAL_SEARCH_STATE;
};

export const usePageSearch = (page: SearchablePage) => {
  const [searchState, setSearchState] = useState<SearchState>(
    () => savedPageSearches[page],
  );

  const match = useMemo(
    () => compileStringMatcher(searchState.text, searchState).matcher,
    [searchState],
  );

  const onSearch = useCallback(
    (_matcher: (content: string) => boolean, nextState: SearchState) => {
      setPageSearch(page, nextState);
      setSearchState(nextState);
    },
    [page],
  );

  return {
    searchState,
    hasSearchQuery: searchState.text.length > 0,
    match,
    onSearch,
  };
};
