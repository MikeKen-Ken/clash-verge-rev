const BASE_TARGETS = ["DIRECT", "REJECT"] as const;

export function buildPolicyTargets(
  groups: IConfigData["proxy-groups"] | undefined,
): string[] {
  const targets: string[] = [...BASE_TARGETS];
  const seen = new Set<string>(targets);

  if (!Array.isArray(groups)) return targets;

  for (const group of groups) {
    const name = group?.name?.trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    targets.push(name);
  }

  return targets;
}

export function formatPolicyLabel(target: string): string {
  const builtInLabels: Record<string, string> = {
    DIRECT: "直连",
    REJECT: "拒绝",
    "REJECT-DROP": "静默丢弃",
    PASS: "放行",
  };
  return builtInLabels[target] ?? target;
}
