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

export type ProxyDelayTone = "fast" | "medium" | "slow" | "error";

/** Classify a measured latency into a 4-tier semantic tone against the group timeout. */
export function getProxyDelayTone(
  delay: number,
  timeout: number,
): ProxyDelayTone {
  if (delay === 0 || delay >= timeout || delay > 1e5) return "error";
  if (delay < 150) return "fast";
  if (delay < 350) return "medium";
  return "slow";
}

/** Resolve accessible foreground color for each delay tone across card states. */
export function proxyDelayToneColor(
  mode: string,
  selected: boolean,
  tone: ProxyDelayTone,
): string {
  switch (tone) {
    case "fast":
      if (selected) return "#BBF7D0";
      return mode === "dark" ? "#4ADE80" : "#15803D";
    case "medium":
      if (selected) return "#FDE68A";
      return mode === "dark" ? "#FBBF24" : "#B45309";
    case "slow":
      if (selected) return "#FED7AA";
      return mode === "dark" ? "#FB923C" : "#C2410C";
    case "error":
      if (selected) return "#FCA5A5";
      return mode === "dark" ? "#F87171" : "#DC2626";
  }
}
