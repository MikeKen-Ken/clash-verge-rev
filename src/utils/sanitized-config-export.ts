import YAML from "js-yaml";

export const SUBSCRIPTION_URL_PLACEHOLDER =
  "REPLACE_WITH_YOUR_SUBSCRIPTION_URL";

const SENSITIVE_TOP_LEVEL_KEYS = new Set([
  "secret",
  "authentication",
  "external-controller-tls",
  "tls",
  "auth-key",
  "private-key",
  "password",
  "token",
]);

const SENSITIVE_PROVIDER_KEYS = new Set([
  "path",
  "header",
  "headers",
  "authorization",
  "cookie",
  "token",
  "password",
  "secret",
  "auth",
  "auth-key",
  "private-key",
  "api-key",
  "apikey",
  "username",
  "uuid",
  "psk",
]);

const SENSITIVE_LISTENER_KEYS = new Set([
  "users",
  "password",
  "private-key",
  "certificate",
  "ech-key",
  "auth-key",
  "token",
  "secret",
  "psk",
]);

const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const SENSITIVE_QUERY_PARAM_RE =
  /^(?:token|key|auth|pass|passwd|password|secret|apikey|api[_-]?key|access[_-]?token|auth[_-]?key|client[_-]?secret|x[_-]?auth[_-]?token|authorization|sig|signature|credential|cookie|jwt)$|(?:^|[_-])(?:token|key|auth|pass|passwd|password|secret|apikey|credential|cookie|jwt)(?:$|[_-])|(?:access|api|auth|client|private|bearer)(?:Token|Key|Secret|Pass|Password)$/;

export interface SanitizeConfigOptions {
  /** 为 true 时彻底移除 proxies 节点列表；默认仅保留每个节点的 name 与 type 槽位。 */
  stripProxies?: boolean;
}

export interface SanitizeConfigSummary {
  redactedProxyCount: number;
  redactedProviderCount: number;
  redactedTopLevelKeys: string[];
  redactedRuleProviderUrls: number;
}

export interface SanitizedConfigResult {
  yaml: string;
  summary: SanitizeConfigSummary;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function cloneSafeValue<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => cloneSafeValue(item)) as unknown as T;
  }
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (UNSAFE_KEYS.has(key)) continue;
      out[key] = cloneSafeValue(entry);
    }
    return out as T;
  }
  return value;
}

function sanitizeProxyEntry(entry: unknown): {
  value: Record<string, unknown>;
  redacted: boolean;
} {
  if (!isPlainObject(entry)) {
    return { value: {}, redacted: entry !== null && entry !== undefined };
  }
  const kept: Record<string, unknown> = {};
  let redacted = false;
  for (const [key, value] of Object.entries(entry)) {
    if (UNSAFE_KEYS.has(key)) {
      redacted = true;
      continue;
    }
    if (key === "name" || key === "type") {
      if (typeof value === "string" || typeof value === "number") {
        kept[key] = value;
      } else {
        redacted = true;
      }
      continue;
    }
    redacted = true;
  }
  return { value: kept, redacted };
}

function stripSensitiveKeysDeep(
  value: unknown,
  sensitiveKeys: Set<string>,
): { value: unknown; changed: boolean } {
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((item) => {
      const result = stripSensitiveKeysDeep(item, sensitiveKeys);
      if (result.changed) changed = true;
      return result.value;
    });
    return { value: next, changed };
  }
  if (isPlainObject(value)) {
    let changed = false;
    const next: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (UNSAFE_KEYS.has(key)) {
        changed = true;
        continue;
      }
      if (sensitiveKeys.has(key.toLowerCase())) {
        changed = true;
        continue;
      }
      const result = stripSensitiveKeysDeep(entry, sensitiveKeys);
      if (result.changed) changed = true;
      next[key] = result.value;
    }
    return { value: next, changed };
  }
  return { value, changed: false };
}

function isSensitiveQueryParam(paramName: string): boolean {
  if (SENSITIVE_QUERY_PARAM_RE.test(paramName)) return true;
  return SENSITIVE_QUERY_PARAM_RE.test(paramName.toLowerCase());
}

function redactUrlCredentialsFallback(rawUrl: string): {
  url: string;
  changed: boolean;
} {
  let changed = false;
  let next = rawUrl.replace(
    /^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/?#@]+@)/,
    (_full, scheme: string, userInfo: string) => {
      changed = true;
      return userInfo.includes(":")
        ? `${scheme}REDACTED:REDACTED@`
        : `${scheme}REDACTED@`;
    },
  );
  next = next.replace(
    /([?&])([^=&#]+)=([^&#]*)/g,
    (full, sep: string, rawKey: string) => {
      let decodedKey = rawKey;
      try {
        decodedKey = decodeURIComponent(rawKey);
      } catch {
        // Keep raw key if percent-encoding is malformed.
      }
      if (!isSensitiveQueryParam(decodedKey)) {
        return full;
      }
      changed = true;
      return `${sep}${rawKey}=REDACTED`;
    },
  );
  return { url: next, changed };
}

export function redactRuleProviderUrl(rawUrl: string): {
  url: string;
  changed: boolean;
} {
  if (!rawUrl) return { url: rawUrl, changed: false };
  try {
    const parsed = new URL(rawUrl);
    let changed = false;
    if (parsed.username) {
      parsed.username = "REDACTED";
      changed = true;
    }
    if (parsed.password) {
      parsed.password = "REDACTED";
      changed = true;
    }
    const keys = Array.from(new Set(parsed.searchParams.keys()));
    for (const key of keys) {
      if (isSensitiveQueryParam(key)) {
        const count = parsed.searchParams.getAll(key).length;
        parsed.searchParams.delete(key);
        for (let i = 0; i < count; i += 1) {
          parsed.searchParams.append(key, "REDACTED");
        }
        changed = true;
      }
    }
    return { url: changed ? parsed.toString() : rawUrl, changed };
  } catch {
    return redactUrlCredentialsFallback(rawUrl);
  }
}

function redactDnsValue(
  value: unknown,
  onRedacted: () => void,
): unknown {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
      const redacted = redactRuleProviderUrl(value);
      if (redacted.changed) onRedacted();
      return redacted.url;
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactDnsValue(item, onRedacted));
  }
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (UNSAFE_KEYS.has(k)) continue;
      out[k] = redactDnsValue(v, onRedacted);
    }
    return out;
  }
  return value;
}

export function sanitizeConfigForShare(
  rawYamlOrObject: string | Record<string, unknown>,
  options: SanitizeConfigOptions = {},
): SanitizedConfigResult {
  const parsed: unknown =
    typeof rawYamlOrObject === "string"
      ? YAML.load(rawYamlOrObject)
      : rawYamlOrObject;

  if (!isPlainObject(parsed)) {
    throw new Error("配置内容必须是有效的 YAML 对象");
  }

  const stripProxies = Boolean(options.stripProxies);
  const redactedTopLevelKeys: string[] = [];
  let redactedProxyCount = 0;
  let redactedProviderCount = 0;
  let redactedRuleProviderUrls = 0;

  const output: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(parsed)) {
    if (UNSAFE_KEYS.has(key)) continue;

    if (SENSITIVE_TOP_LEVEL_KEYS.has(key.toLowerCase())) {
      redactedTopLevelKeys.push(key);
      continue;
    }

    if (key === "proxies") {
      if (Array.isArray(value)) {
        if (stripProxies) {
          redactedProxyCount += value.length;
          continue;
        }
        output.proxies = value.map((entry) => {
          const sanitized = sanitizeProxyEntry(entry);
          if (sanitized.redacted) {
            redactedProxyCount += 1;
          }
          return sanitized.value;
        });
      } else if (value !== null && value !== undefined) {
        if (!stripProxies) {
          output.proxies = [];
        }
      }
      continue;
    }

    if (key === "proxy-providers" && isPlainObject(value)) {
      const nextProviders: Record<string, unknown> = {};
      for (const [providerName, providerRaw] of Object.entries(value)) {
        if (UNSAFE_KEYS.has(providerName)) continue;
        if (!isPlainObject(providerRaw)) {
          nextProviders[providerName] = cloneSafeValue(providerRaw);
          continue;
        }
        let providerRedacted = false;
        const nextProvider: Record<string, unknown> = {};
        for (const [field, fieldVal] of Object.entries(providerRaw)) {
          if (UNSAFE_KEYS.has(field)) {
            providerRedacted = true;
            continue;
          }
          if (SENSITIVE_PROVIDER_KEYS.has(field.toLowerCase())) {
            providerRedacted = true;
            continue;
          }
          if (
            field === "url" &&
            typeof fieldVal === "string" &&
            fieldVal.trim()
          ) {
            nextProvider.url = SUBSCRIPTION_URL_PLACEHOLDER;
            providerRedacted = true;
            continue;
          }
          if (field === "payload" && Array.isArray(fieldVal)) {
            if (stripProxies) {
              redactedProxyCount += fieldVal.length;
              providerRedacted = true;
              continue;
            }
            nextProvider.payload = fieldVal.map((item) => {
              const sanitized = sanitizeProxyEntry(item);
              if (sanitized.redacted) {
                redactedProxyCount += 1;
                providerRedacted = true;
              }
              return sanitized.value;
            });
            continue;
          }
          const stripped = stripSensitiveKeysDeep(
            fieldVal,
            SENSITIVE_PROVIDER_KEYS,
          );
          if (stripped.changed) {
            providerRedacted = true;
          }
          nextProvider[field] = stripped.value;
        }
        if (providerRedacted) {
          redactedProviderCount += 1;
        }
        nextProviders[providerName] = nextProvider;
      }
      output["proxy-providers"] = nextProviders;
      continue;
    }

    if (key === "rule-providers" && isPlainObject(value)) {
      const nextRuleProviders: Record<string, unknown> = {};
      for (const [providerName, providerRaw] of Object.entries(value)) {
        if (UNSAFE_KEYS.has(providerName)) continue;
        if (!isPlainObject(providerRaw)) {
          nextRuleProviders[providerName] = cloneSafeValue(providerRaw);
          continue;
        }
        const nextProvider: Record<string, unknown> = {};
        for (const [field, fieldVal] of Object.entries(providerRaw)) {
          if (UNSAFE_KEYS.has(field)) continue;
          if (SENSITIVE_PROVIDER_KEYS.has(field.toLowerCase())) {
            continue;
          }
          if (field === "url" && typeof fieldVal === "string") {
            const redacted = redactRuleProviderUrl(fieldVal);
            if (redacted.changed) {
              redactedRuleProviderUrls += 1;
            }
            nextProvider.url = redacted.url;
            continue;
          }
          const stripped = stripSensitiveKeysDeep(
            fieldVal,
            SENSITIVE_PROVIDER_KEYS,
          );
          nextProvider[field] = stripped.value;
        }
        nextRuleProviders[providerName] = nextProvider;
      }
      output["rule-providers"] = nextRuleProviders;
      continue;
    }

    if (key === "dns" && isPlainObject(value)) {
      output.dns = redactDnsValue(value, () => {
        redactedRuleProviderUrls += 1;
      });
      continue;
    }

    if (key === "listeners" && Array.isArray(value)) {
      output.listeners = value.map(
        (listener) =>
          stripSensitiveKeysDeep(listener, SENSITIVE_LISTENER_KEYS).value,
      );
      continue;
    }

    output[key] = cloneSafeValue(value);
  }

  const yaml = YAML.dump(output, {
    noRefs: true,
    lineWidth: -1,
    sortKeys: false,
  });

  return {
    yaml,
    summary: {
      redactedProxyCount,
      redactedProviderCount,
      redactedTopLevelKeys,
      redactedRuleProviderUrls,
    },
  };
}
