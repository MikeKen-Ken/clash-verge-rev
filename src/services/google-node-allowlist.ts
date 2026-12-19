export const GOOGLE_NODE_ALLOWLIST_STORAGE_KEY = "profiles.googleNodeAllowlist";

export interface GoogleNodeAllowlist {
  enabled: boolean;
  updatedAt: number;
  fingerprints: string[];
  names: string[];
}

export function buildGoogleNodeFingerprint(
  proxy: Record<string, any> | null | undefined,
): string {
  if (!proxy || typeof proxy !== "object") return "";
  const type = String(proxy.type ?? "")
    .trim()
    .toLowerCase();
  const server = String(proxy.server ?? "")
    .trim()
    .toLowerCase();
  const port = proxy.port != null ? String(proxy.port).trim() : "";
  if (!type || !server || !port) return "";

  const sniRaw =
    proxy.servername ?? proxy.sni ?? proxy["ws-opts"]?.headers?.Host ?? "";
  const pathRaw =
    proxy["ws-opts"]?.path ??
    proxy["grpc-opts"]?.["grpc-service-name"] ??
    proxy["h2-opts"]?.path ??
    proxy["http-opts"]?.path ??
    "";
  const authRaw = proxy.uuid ?? proxy.password ?? proxy.username ?? "";
  const cipherRaw = proxy.cipher ?? "";
  const realityRaw =
    proxy["reality-opts"]?.["public-key"] ??
    proxy["reality-opts"]?.["short-id"] ??
    "";
  const pluginRaw = proxy.plugin ?? "";
  const pluginHostRaw = proxy["plugin-opts"]?.host ?? "";

  const extraParts = [
    sniRaw,
    pathRaw,
    authRaw,
    cipherRaw,
    realityRaw,
    pluginRaw,
    pluginHostRaw,
  ]
    .map((val) => String(val).trim().toLowerCase())
    .filter((part) => part.length > 0);

  if (extraParts.length > 0) {
    return `${type}|${server}:${port}|${extraParts.join("|")}`;
  }
  return `${type}|${server}:${port}`;
}

function dedupeStringList(values: unknown): string[] {
  if (!Array.isArray(values)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of values) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function normalizeGoogleNodeAllowlist(
  raw: unknown,
): GoogleNodeAllowlist | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  if (obj.enabled !== true) {
    return null;
  }
  const updatedAt =
    typeof obj.updatedAt === "number" && Number.isFinite(obj.updatedAt)
      ? obj.updatedAt
      : Date.now();
  return {
    enabled: true,
    updatedAt,
    fingerprints: dedupeStringList(obj.fingerprints),
    names: dedupeStringList(obj.names),
  };
}

export function loadGoogleNodeAllowlist(): GoogleNodeAllowlist | null {
  if (typeof localStorage === "undefined") {
    return null;
  }
  try {
    const raw = localStorage.getItem(GOOGLE_NODE_ALLOWLIST_STORAGE_KEY);
    if (!raw) return null;
    return normalizeGoogleNodeAllowlist(JSON.parse(raw));
  } catch {
    return null;
  }
}

let allowlistChangeListener:
  | ((allowlist: GoogleNodeAllowlist | null) => void)
  | null = null;

export function setGoogleNodeAllowlistChangeListener(
  listener: ((allowlist: GoogleNodeAllowlist | null) => void) | null,
): void {
  allowlistChangeListener = listener;
}

export function saveGoogleNodeAllowlist(
  allowlist: GoogleNodeAllowlist | null,
  options?: { skipListener?: boolean },
): void {
  const normalized = normalizeGoogleNodeAllowlist(allowlist);
  if (typeof localStorage !== "undefined") {
    try {
      if (!normalized) {
        localStorage.removeItem(GOOGLE_NODE_ALLOWLIST_STORAGE_KEY);
      } else {
        localStorage.setItem(
          GOOGLE_NODE_ALLOWLIST_STORAGE_KEY,
          JSON.stringify(normalized),
        );
      }
    } catch {
      // ignore storage errors
    }
  }
  if (!options?.skipListener) {
    allowlistChangeListener?.(normalized);
  }
}

export function buildGoogleNodeAllowlistFromNodes(
  nodes: Array<{ proxyName: string; fingerprint?: string }>,
): GoogleNodeAllowlist {
  const fingerprints: string[] = [];
  const names: string[] = [];
  const seenFp = new Set<string>();
  const seenName = new Set<string>();

  for (const node of nodes) {
    const fp =
      typeof node.fingerprint === "string" ? node.fingerprint.trim() : "";
    if (fp && !seenFp.has(fp)) {
      seenFp.add(fp);
      fingerprints.push(fp);
    }
    const name =
      typeof node.proxyName === "string" ? node.proxyName.trim() : "";
    if (name && !seenName.has(name)) {
      seenName.add(name);
      names.push(name);
    }
  }

  return {
    enabled: true,
    updatedAt: Date.now(),
    fingerprints,
    names,
  };
}

export function isProxyAllowedByGoogleAllowlist(
  proxy: Record<string, any>,
  allowlist: GoogleNodeAllowlist | null,
): boolean {
  if (!allowlist || !allowlist.enabled) {
    return true;
  }

  const fp = buildGoogleNodeFingerprint(proxy);
  if (fp && allowlist.fingerprints.length > 0) {
    return allowlist.fingerprints.includes(fp);
  }

  const name = String(proxy?.name ?? "").trim();
  return name.length > 0 && allowlist.names.includes(name);
}
