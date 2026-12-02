const REJECT_CHAINS = new Set(["REJECT", "REJECT-DROP", "PASS"]);

export const isRejectOutbound = (conn: IConnectionsItem): boolean => {
  const chains = conn.chains ?? [];
  if (Array.isArray(chains)) {
    return chains.some((name) => REJECT_CHAINS.has(name));
  }
  const text = String(chains);
  const leaf = text.split("[")[0]?.trim() ?? "";
  return REJECT_CHAINS.has(leaf);
};

/** 相同目标（host → IP → 进程名）+ 相同规则原因；三者皆无时不 dedupe */
export const rejectDedupeKey = (conn: IConnectionsItem): string | null => {
  if (!isRejectOutbound(conn)) return null;
  const target =
    conn.metadata?.host ||
    conn.metadata?.destinationIP ||
    conn.metadata?.remoteDestination ||
    conn.metadata?.process ||
    "";
  if (!target) return null;
  return `${target}|${conn.rule ?? ""}|${conn.rulePayload ?? ""}|${conn.ruleDetail ?? ""}`;
};

const closedItemTime = (conn: IConnectionsItem): number =>
  conn.closedAt ?? new Date(conn.start || 0).getTime();

export const upsertRejectClosed = (
  list: IConnectionsItem[],
  incoming: IConnectionsItem,
): IConnectionsItem[] => upsertRejectClosedBatch(list, [incoming]);

/** Batch upsert into an existing closed list in O(N + K) with at most one copy. */
export const upsertRejectClosedBatch = (
  list: IConnectionsItem[],
  incoming: IConnectionsItem[],
): IConnectionsItem[] => {
  if (incoming.length === 0) return list;
  const keyIndex = new Map<string, number>();
  for (let i = 0; i < list.length; i++) {
    const key = rejectDedupeKey(list[i]!);
    if (key && !keyIndex.has(key)) {
      keyIndex.set(key, i);
    }
  }

  let next: IConnectionsItem[] | null = null;
  const ensureNext = () => {
    if (!next) next = list.slice();
    return next;
  };

  for (const item of incoming) {
    const key = rejectDedupeKey(item);
    if (!key) {
      ensureNext().push(item);
      continue;
    }
    const idx = keyIndex.get(key);
    if (idx === undefined) {
      const out = ensureNext();
      keyIndex.set(key, out.length);
      out.push(item);
      continue;
    }
    const current = next ?? list;
    if (closedItemTime(item) >= closedItemTime(current[idx]!)) {
      ensureNext()[idx] = item;
    }
  }

  return next ?? list;
};

export const compactRejectClosed = (
  list: IConnectionsItem[],
): IConnectionsItem[] => {
  const out: IConnectionsItem[] = [];
  const keyIndex = new Map<string, number>();
  for (const item of list) {
    const key = rejectDedupeKey(item);
    if (!key) {
      out.push(item);
      continue;
    }
    const idx = keyIndex.get(key);
    if (idx === undefined) {
      keyIndex.set(key, out.length);
      out.push(item);
      continue;
    }
    if (closedItemTime(item) >= closedItemTime(out[idx]!)) {
      out[idx] = item;
    }
  }
  return out;
};
