import type { SearchState } from "@/components/base";
import { buildRegex, escapeRegex } from "@/utils/search-matcher";

export const compileLogHighlightRegex = (
  searchState?: SearchState,
): RegExp | null => {
  if (!searchState?.text.trim()) {
    return null;
  }

  const searchText = searchState.text;
  let pattern: string;
  if (searchState.useRegularExpression) {
    pattern = buildRegex(searchText) ? searchText : escapeRegex(searchText);
  } else {
    const escaped = escapeRegex(searchText);
    pattern = searchState.matchWholeWord ? `\\b${escaped}\\b` : escaped;
  }

  const flags = searchState.matchCase ? "g" : "gi";
  return buildRegex(pattern, flags);
};
