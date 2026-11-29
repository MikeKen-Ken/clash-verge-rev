export const PROXY_CARD_SELECTED_TEXT = "#FFFFFF";

export function proxyCardBg(mode: string): string {
  return mode === "dark" ? "#1B202B" : "#FFFFFF";
}

export function proxyCardHoverBg(mode: string): string {
  return mode === "dark" ? "#242B3A" : "#F1F5F9";
}

export function proxyCardBorder(mode: string): string {
  return mode === "dark"
    ? "rgba(255, 255, 255, 0.08)"
    : "rgba(15, 23, 42, 0.08)";
}

export function proxyCardText(mode: string): string {
  return mode === "dark" ? "#F1F5F9" : "#0F172A";
}

export function proxyCardSelectedBg(mode: string): string {
  return mode === "dark" ? "#2563EB" : "#1E4E8C";
}

export function proxyCardSelectedHoverBg(mode: string): string {
  return mode === "dark" ? "#3B82F6" : "#1D4ED8";
}

export function proxyDelayTimeoutColor(
  mode: string,
  selected: boolean,
): string {
  if (selected) return "#FCA5A5";
  return mode === "dark" ? "#F87171" : "#DC2626";
}
