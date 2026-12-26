import YAML from "js-yaml";

export interface RuleTestQuery {
  host?: string;
  ip?: string;
  port?: number | string;
  dstPort?: number | string;
  srcPort?: number | string;
  network?: string;
  process?: string;
}

export interface SkippedExternalRule {
  line: number;
  rule: string;
  type: string;
}

export interface LocalRuleMatchResult {
  matched: boolean;
  line: number | null;
  rule: string | null;
  type: string | null;
  target: string | null;
  noResolve: boolean;
  skippedExternalRules: SkippedExternalRule[];
  warning: string | null;
}

type TriState = true | false | "unknown";

const EXTERNAL_RULE_TYPES = new Set(["RULE-SET", "GEOIP", "GEOSITE", "IP-ASN"]);

const MAX_LOGICAL_DEPTH = 16;

interface ParsedRule {
  type: string;
  payload: string;
  target: string;
  noResolve: boolean;
}

interface NormalizedQuery {
  host: string;
  ip: string;
  ipv4: number | null;
  ipv6: bigint | null;
  dstPort: number | null;
  srcPort: number | null;
  network: string;
  processName: string;
  processPath: string;
}

function normalizeHost(raw?: string): string {
  if (!raw) return "";
  return raw.trim().toLowerCase().replace(/\.+$/, "");
}

function parsePortValue(raw?: number | string): number | null {
  if (raw === undefined || raw === null) return null;
  const text = String(raw).trim();
  if (!/^\d+$/.test(text)) return null;
  const num = Number(text);
  if (!Number.isInteger(num) || num < 0 || num > 65535) return null;
  return num;
}

function parseIpv4(raw: string): number | null {
  const parts = raw.trim().split(".");
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet < 0 || octet > 255) return null;
    value = ((value << 8) | octet) >>> 0;
  }
  return value >>> 0;
}

function parseIpv6(raw: string): bigint | null {
  let text = raw.trim();
  if (text.startsWith("[") && text.endsWith("]")) {
    text = text.slice(1, -1);
  }
  const zoneIndex = text.indexOf("%");
  if (zoneIndex !== -1) {
    text = text.slice(0, zoneIndex);
  }
  if (!text || !text.includes(":")) return null;

  const doubleColonParts = text.split("::");
  if (doubleColonParts.length > 2) return null;

  const parseGroups = (
    segment: string,
    allowIpv4Tail: boolean,
  ): number[] | null => {
    if (!segment) return [];
    const tokens = segment.split(":");
    const groups: number[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i];
      if (!token) return null;
      if (allowIpv4Tail && i === tokens.length - 1 && token.includes(".")) {
        const ipv4 = parseIpv4(token);
        if (ipv4 === null) return null;
        groups.push((ipv4 >>> 16) & 0xffff, ipv4 & 0xffff);
      } else {
        if (!/^[0-9a-fA-F]{1,4}$/.test(token)) return null;
        groups.push(parseInt(token, 16));
      }
    }
    return groups;
  };

  let allGroups: number[];
  if (doubleColonParts.length === 2) {
    const left = parseGroups(doubleColonParts[0], false);
    const right = parseGroups(doubleColonParts[1], true);
    if (!left || !right) return null;
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    allGroups = [...left, ...Array<number>(missing).fill(0), ...right];
  } else {
    const groups = parseGroups(text, true);
    if (!groups || groups.length !== 8) return null;
    allGroups = groups;
  }

  let result = 0n;
  for (const group of allGroups) {
    result = (result << 16n) | BigInt(group);
  }
  return result;
}

function matchIpv4Cidr(ipVal: number | null, cidr: string): boolean {
  if (ipVal === null) return false;
  const slashIndex = cidr.indexOf("/");
  if (slashIndex === -1) return false;
  const netStr = cidr.slice(0, slashIndex).trim();
  const prefixStr = cidr.slice(slashIndex + 1).trim();
  if (!/^\d+$/.test(prefixStr)) return false;
  const prefix = Number(prefixStr);
  if (prefix < 0 || prefix > 32) return false;
  const netVal = parseIpv4(netStr);
  if (netVal === null) return false;
  if (prefix === 0) return true;
  const mask = (0xffffffff << (32 - prefix)) >>> 0;
  return (ipVal & mask) >>> 0 === (netVal & mask) >>> 0;
}

function matchIpv6Cidr(ipVal: bigint | null, cidr: string): boolean {
  if (ipVal === null) return false;
  const slashIndex = cidr.indexOf("/");
  if (slashIndex === -1) return false;
  const netStr = cidr.slice(0, slashIndex).trim();
  const prefixStr = cidr.slice(slashIndex + 1).trim();
  if (!/^\d+$/.test(prefixStr)) return false;
  const prefix = Number(prefixStr);
  if (prefix < 0 || prefix > 128) return false;
  const netVal = parseIpv6(netStr);
  if (netVal === null) return false;
  if (prefix === 0) return true;
  const mask = ((1n << BigInt(prefix)) - 1n) << BigInt(128 - prefix);
  return (ipVal & mask) === (netVal & mask);
}

function matchWildcard(pattern: string, value: string): boolean {
  const p = pattern.toLowerCase();
  const s = value.toLowerCase();
  if (p === "") return s === "";
  if (p === "*" || p === s) return true;

  let pIdx = 0;
  let sIdx = 0;
  let starIdx = -1;
  let lastStarMatch = 0;

  while (sIdx < s.length) {
    if (pIdx < p.length && (p[pIdx] === "?" || p[pIdx] === s[sIdx])) {
      pIdx += 1;
      sIdx += 1;
    } else if (pIdx < p.length && p[pIdx] === "*") {
      starIdx = pIdx;
      lastStarMatch = sIdx;
      pIdx += 1;
    } else if (starIdx !== -1) {
      pIdx = starIdx + 1;
      lastStarMatch += 1;
      sIdx = lastStarMatch;
    } else {
      return false;
    }
  }

  while (pIdx < p.length && p[pIdx] === "*") {
    pIdx += 1;
  }

  return pIdx === p.length;
}

function matchPortSpec(port: number | null, spec: string): boolean {
  if (port === null) return false;
  const segments = spec
    .split("/")
    .map((s) => s.trim())
    .filter(Boolean);
  if (segments.length === 0) return false;

  for (const segment of segments) {
    const dashIndex = segment.indexOf("-");
    if (dashIndex !== -1) {
      const start = parsePortValue(segment.slice(0, dashIndex));
      const end = parsePortValue(segment.slice(dashIndex + 1));
      if (start !== null && end !== null && start <= end) {
        if (port >= start && port <= end) return true;
      }
      continue;
    }
    const single = parsePortValue(segment);
    if (single !== null && port === single) return true;
  }
  return false;
}

function extractProcessName(raw?: string): string {
  if (!raw) return "";
  const cleaned = raw.trim();
  if (!cleaned) return "";
  const parts = cleaned.split(/[\\/]/).filter(Boolean);
  return (parts[parts.length - 1] ?? cleaned).toLowerCase();
}

function normalizeProcessPath(raw?: string): string {
  if (!raw) return "";
  return raw.trim().replace(/\\/g, "/").toLowerCase();
}

function normalizeQuery(query: RuleTestQuery): NormalizedQuery {
  const ip = (query.ip ?? "").trim();
  const processRaw = query.process ?? "";
  return {
    host: normalizeHost(query.host),
    ip,
    ipv4: ip ? parseIpv4(ip) : null,
    ipv6: ip ? parseIpv6(ip) : null,
    dstPort: parsePortValue(query.dstPort ?? query.port),
    srcPort: parsePortValue(query.srcPort),
    network: (query.network ?? "").trim().toLowerCase(),
    processName: extractProcessName(processRaw),
    processPath: normalizeProcessPath(processRaw),
  };
}

function splitTopLevelArgs(input: string): string[] {
  const parts: string[] = [];
  let parenDepth = 0;
  let braceDepth = 0;
  let start = 0;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (ch === "(") parenDepth += 1;
    else if (ch === ")" && parenDepth > 0) parenDepth -= 1;
    else if (ch === "{") braceDepth += 1;
    else if (ch === "}" && braceDepth > 0) braceDepth -= 1;
    else if (ch === "," && parenDepth === 0 && braceDepth === 0) {
      parts.push(input.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(input.slice(start));
  return parts;
}

function unwrapOuterParens(raw: string): string | null {
  const text = raw.trim();
  if (!text.startsWith("(") || !text.endsWith(")")) return null;
  let depth = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === "(") depth += 1;
    else if (text[i] === ")") depth -= 1;
    if (depth === 0 && i < text.length - 1) {
      return null;
    }
  }
  if (depth !== 0) return null;
  return text.slice(1, -1).trim();
}

function parseRule(rawRule: string, hasTarget: boolean): ParsedRule | null {
  const trimmed = rawRule.trim();
  if (!trimmed || trimmed.startsWith("#")) return null;

  const firstComma = trimmed.indexOf(",");
  if (firstComma === -1) return null;

  const type = trimmed.slice(0, firstComma).trim().toUpperCase();
  if (!type) return null;

  if (type === "MATCH") {
    return {
      type,
      payload: "",
      target: hasTarget ? trimmed.slice(firstComma + 1).trim() : "",
      noResolve: false,
    };
  }

  const parts = splitTopLevelArgs(trimmed).map((part) => part.trim());
  if (parts.length < 2) return null;

  if (type === "DOMAIN-REGEX") {
    if (!hasTarget) {
      const hasNoResolve =
        parts.length > 2 &&
        parts[parts.length - 1].toLowerCase() === "no-resolve";
      const rest = trimmed.slice(firstComma + 1).trim();
      return {
        type,
        payload: hasNoResolve
          ? rest.slice(0, rest.lastIndexOf(",")).trim()
          : rest,
        target: "",
        noResolve: hasNoResolve,
      };
    }
    const restParts = splitTopLevelArgs(trimmed.slice(firstComma + 1));
    let noResolve = false;
    while (
      restParts.length > 2 &&
      ["no-resolve", "src"].includes(
        restParts[restParts.length - 1].trim().toLowerCase(),
      )
    ) {
      if (
        restParts[restParts.length - 1].trim().toLowerCase() === "no-resolve"
      ) {
        noResolve = true;
      }
      restParts.pop();
    }
    if (restParts.length < 2) return null;
    const target = restParts.pop()!.trim();
    const payload = restParts.join(",").trim();
    return { type, payload, target, noResolve };
  }

  const payload = parts[1];
  if (hasTarget) {
    const target = parts[2] ?? "";
    const optionTokens = parts.slice(3).map((tok) => tok.toLowerCase());
    return {
      type,
      payload,
      target,
      noResolve: optionTokens.includes("no-resolve"),
    };
  }

  const optionTokens = parts.slice(2).map((tok) => tok.toLowerCase());
  return {
    type,
    payload,
    target: "",
    noResolve: optionTokens.includes("no-resolve"),
  };
}

function evaluateCondition(
  parsed: ParsedRule,
  query: NormalizedQuery,
  depth: number,
): { state: TriState; noResolve: boolean } {
  if (depth > MAX_LOGICAL_DEPTH) {
    return { state: false, noResolve: parsed.noResolve };
  }

  if (EXTERNAL_RULE_TYPES.has(parsed.type)) {
    return { state: "unknown", noResolve: parsed.noResolve };
  }

  switch (parsed.type) {
    case "MATCH":
      return { state: true, noResolve: false };

    case "DOMAIN": {
      const target = normalizeHost(parsed.payload);
      return {
        state: Boolean(query.host && target && query.host === target),
        noResolve: parsed.noResolve,
      };
    }

    case "DOMAIN-SUFFIX": {
      const suffix = normalizeHost(parsed.payload).replace(/^\.+/, "");
      if (!query.host || !suffix) {
        return { state: false, noResolve: parsed.noResolve };
      }
      return {
        state: query.host === suffix || query.host.endsWith(`.${suffix}`),
        noResolve: parsed.noResolve,
      };
    }

    case "DOMAIN-KEYWORD": {
      const keyword = parsed.payload.trim().toLowerCase();
      return {
        state: Boolean(query.host && keyword && query.host.includes(keyword)),
        noResolve: parsed.noResolve,
      };
    }

    case "DOMAIN-WILDCARD": {
      if (!query.host || !parsed.payload) {
        return { state: false, noResolve: parsed.noResolve };
      }
      return {
        state: matchWildcard(parsed.payload.trim(), query.host),
        noResolve: parsed.noResolve,
      };
    }

    case "DOMAIN-REGEX": {
      if (!query.host || !parsed.payload) {
        return { state: false, noResolve: parsed.noResolve };
      }
      try {
        const regex = new RegExp(parsed.payload, "i");
        return { state: regex.test(query.host), noResolve: parsed.noResolve };
      } catch {
        return { state: false, noResolve: parsed.noResolve };
      }
    }

    case "IP-CIDR":
      return {
        state: matchIpv4Cidr(query.ipv4, parsed.payload),
        noResolve: parsed.noResolve,
      };

    case "IP-CIDR6":
      return {
        state: matchIpv6Cidr(query.ipv6, parsed.payload),
        noResolve: parsed.noResolve,
      };

    case "DST-PORT":
      return {
        state: matchPortSpec(query.dstPort, parsed.payload),
        noResolve: parsed.noResolve,
      };

    case "SRC-PORT":
      return {
        state: matchPortSpec(query.srcPort, parsed.payload),
        noResolve: parsed.noResolve,
      };

    case "NETWORK": {
      const expected = parsed.payload.trim().toLowerCase();
      return {
        state: Boolean(query.network && expected && query.network === expected),
        noResolve: parsed.noResolve,
      };
    }

    case "PROCESS-NAME": {
      const expected = parsed.payload.trim().toLowerCase();
      return {
        state: Boolean(
          query.processName && expected && query.processName === expected,
        ),
        noResolve: parsed.noResolve,
      };
    }

    case "PROCESS-PATH": {
      const expected = normalizeProcessPath(parsed.payload);
      return {
        state: Boolean(
          query.processPath && expected && query.processPath === expected,
        ),
        noResolve: parsed.noResolve,
      };
    }

    case "AND":
    case "OR":
    case "NOT": {
      const inner = unwrapOuterParens(parsed.payload);
      if (!inner) {
        return { state: false, noResolve: parsed.noResolve };
      }
      const subTokens = splitTopLevelArgs(inner)
        .map((item) => unwrapOuterParens(item))
        .filter((item): item is string => item !== null && item.length > 0);

      if (subTokens.length === 0) {
        return { state: false, noResolve: parsed.noResolve };
      }

      if (parsed.type === "NOT") {
        if (subTokens.length !== 1) {
          return { state: false, noResolve: parsed.noResolve };
        }
        const subRule = parseRule(subTokens[0], false);
        if (!subRule) {
          return { state: false, noResolve: parsed.noResolve };
        }
        const subResult = evaluateCondition(subRule, query, depth + 1);
        const state: TriState =
          subResult.state === "unknown" ? "unknown" : !subResult.state;
        return { state, noResolve: parsed.noResolve || subResult.noResolve };
      }

      let hasUnknown = false;
      let anyNoResolve = parsed.noResolve;

      for (const token of subTokens) {
        const subRule = parseRule(token, false);
        if (!subRule) {
          if (parsed.type === "AND") {
            return { state: false, noResolve: anyNoResolve };
          }
          continue;
        }
        const subResult = evaluateCondition(subRule, query, depth + 1);
        if (subResult.noResolve) anyNoResolve = true;
        if (parsed.type === "AND") {
          if (subResult.state === false) {
            return { state: false, noResolve: anyNoResolve };
          }
          if (subResult.state === "unknown") {
            hasUnknown = true;
          }
        } else {
          if (subResult.state === true) {
            return { state: true, noResolve: anyNoResolve };
          }
          if (subResult.state === "unknown") {
            hasUnknown = true;
          }
        }
      }

      if (hasUnknown) {
        return { state: "unknown", noResolve: anyNoResolve };
      }
      return {
        state: parsed.type === "AND",
        noResolve: anyNoResolve,
      };
    }

    default:
      return { state: "unknown", noResolve: parsed.noResolve };
  }
}

export function extractRulesFromYaml(rawYaml: string): string[] {
  if (!rawYaml.trim()) return [];
  const parsed: unknown = YAML.load(rawYaml);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return [];
  }
  const rules = (parsed as Record<string, unknown>).rules;
  if (!Array.isArray(rules)) return [];
  return rules.filter((item): item is string => typeof item === "string");
}

function buildSkippedWarning(
  skipped: SkippedExternalRule[],
  matched: boolean,
): string | null {
  if (skipped.length === 0) return null;
  if (matched) {
    return `命中前已跳过 ${skipped.length} 条外部或未支持规则（如 RULE-SET / GEOIP / GEOSITE / IP-ASN / SRC-IP-CIDR / IN-TYPE），本地测试结果不等同于内核实时路由。`;
  }
  return `共跳过 ${skipped.length} 条外部或未支持规则（如 RULE-SET / GEOIP / GEOSITE / IP-ASN / SRC-IP-CIDR / IN-TYPE），本地测试无法判断这些规则是否命中。`;
}

export function evaluateLocalRules(
  rules: string[],
  query: RuleTestQuery,
): LocalRuleMatchResult {
  const normalized = normalizeQuery(query);
  const skippedExternalRules: SkippedExternalRule[] = [];

  for (let i = 0; i < rules.length; i += 1) {
    const raw = rules[i];
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    const parsed = parseRule(trimmed, true);
    if (!parsed) continue;

    const evaluated = evaluateCondition(parsed, normalized, 0);
    if (evaluated.state === "unknown") {
      skippedExternalRules.push({
        line: i + 1,
        rule: trimmed,
        type: parsed.type,
      });
      continue;
    }

    if (evaluated.state === true) {
      return {
        matched: true,
        line: i + 1,
        rule: trimmed,
        type: parsed.type,
        target: parsed.target || null,
        noResolve: evaluated.noResolve,
        skippedExternalRules,
        warning: buildSkippedWarning(skippedExternalRules, true),
      };
    }
  }

  return {
    matched: false,
    line: null,
    rule: null,
    type: null,
    target: null,
    noResolve: false,
    skippedExternalRules,
    warning: buildSkippedWarning(skippedExternalRules, false),
  };
}
