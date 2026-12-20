import { styled, Box, useTheme } from "@mui/material";
import { memo, type ReactNode } from "react";

import type { SearchState } from "@/components/base";
import { buildRegex, escapeRegex } from "@/utils/search-matcher";
import { LogProcessIcon } from "./log-process-icon";

const Item = styled(Box)(({ theme: { palette, typography } }) => ({
  padding: "8px 0",
  margin: "0 12px",
  lineHeight: 1.35,
  borderBottom: `1px solid ${palette.divider}`,
  fontSize: "0.875rem",
  fontFamily: typography.fontFamily,
  userSelect: "text",
  "& .time, & .first-line-muted": {
    color: palette.text.secondary,
  },
  "& .type": {
    display: "inline-block",
    marginLeft: 0,
    marginRight: 8,
    textAlign: "center",
    borderRadius: 2,
    textTransform: "uppercase",
    fontWeight: "600",
  },
  '& .type[data-type="error"], & .type[data-type="err"]': {
    color: palette.error.main,
  },
  '& .type[data-type="warning"], & .type[data-type="warn"]': {
    color: palette.warning.main,
  },
  '& .type[data-type="info"], & .type[data-type="inf"]': {
    color: palette.info.main,
  },
  "& .data": {
    color: palette.text.primary,
    overflowWrap: "anywhere",
  },
  "& .highlight": {
    backgroundColor: palette.mode === "dark" ? "#ffeb3b40" : "#ffeb3b90",
    borderRadius: 2,
    padding: "0 2px",
  },
  "& .destination, & .rule-detail-value": {
    fontWeight: "bold",
    color: palette.primary.main,
  },
  "& .log-warning": {
    fontWeight: "bold",
    color: palette.warning.main,
  },
}));

interface Props {
  value: ILogItem;
  searchState?: SearchState;
  searchRegex?: RegExp | null;
}

const WARNING_LINE_REGEX = /because.*failed|active\s+health\s+check/i;
// 第二行：首个真实目标 host:port 之后为链式 -->；兼容旧内核中文「匹配」「使用」及英文 match RuleSet
const DESTINATION_REGEX = /\s-->\s+([^\s]+)(?=\s+(?:-->|match\s|匹配|使用))/i;
// 匹配 error: 至行尾、整词 error、i/o timeout，使用警告色加粗
const ERROR_TO_EOL_REGEX = /\berror\s*:.*$/gim;
const ERROR_WORD_REGEX = /\berror\b/gi;
const TIMEOUT_REGEX = /i\/o timeout/gi;
// RuleSet(名称) / RULE-SET(名称) 内的规则集名（与方括号内规则载荷区分）
const RULESET_NAME_REGEX = /(?:RULE-SET|RuleSet)\s*\(([^)]+)\)/gi;
// 与内核 RuleType.String()（如 ProcessNameWildcard）及配置写法（如 DOMAIN-SUFFIX、PROCESS-NAME-WILDCARD）对齐；缺省通配类型则方括号内载荷不会加粗
const RULE_TYPE_ALTERNATION =
  "DOMAIN-SUFFIX|DOMAIN|DOMAIN-KEYWORD|GEOIP|IP-CIDR|IP-CIDR6|GEOSITE|PROCESS-NAME-REGEX|PROCESS-PATH-REGEX|PROCESS-NAME-WILDCARD|PROCESS-PATH-WILDCARD|PROCESS-NAME|PROCESS-PATH|ProcessNameRegex|ProcessPathRegex|ProcessNameWildcard|ProcessPathWildcard|ProcessName|ProcessPath|DST-PORT|SRC-PORT|IN-TYPE|IN-PORT|MATCH|DomainSuffix|DomainKeyword";
// 匹配 (RuleType,value) 中的 value
const PAREN_RULE_REGEX = new RegExp(
  `\\((${RULE_TYPE_ALTERNATION}),([^)]+)\\)`,
  "gi",
);
// 匹配 [RuleType,value] 中的 value
const BRACKET_RULE_REGEX = new RegExp(
  `\\[(${RULE_TYPE_ALTERNATION}),([^\\]]+)\\]`,
  "gi",
);
const PROTOCOL_PREFIX_REGEX = /^\[(TCP|UDP)\]\s*/i;
const MATCH_RULESET_DETAIL_REGEX =
  /\s+match\s+(?:RULE-SET|RuleSet)\s*\(([^)]+)\)\s*\[([^\]]*)\]\s*/gi;
const MATCH_RULESET_REGEX = /\s+match\s+(?:RULE-SET|RuleSet)\s*\(([^)]+)\)/gi;
const MATCH_OTHER_RULE_REGEX =
  /\s+match\s+(DOMAIN-SUFFIX|DOMAIN|DOMAIN-KEYWORD|GEOIP|IP-CIDR|IP-CIDR6|GEOSITE|PROCESS-NAME|DST-PORT|SRC-PORT|IN-TYPE|IN-PORT|MATCH)\s*\(([^)]*)\)\s*(?:\[([^\]]*)\])?\s*/gi;
const USING_ARROW_REGEX = /\s*using\s+/;
const DIAL_MATCH_RULESET_REGEX =
  /\s*\(?\s*match\s+(?:RULE-SET|RuleSet)\s*[\/\s]\s*([^\s)]+)\s*\)?\s*/gi;
const WHITESPACE_SPLIT_REGEX = /\s+/;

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

const highlightSearchInString = (
  text: string,
  regex: RegExp | null,
  keyPrefix = "highlight",
): ReactNode => {
  if (!regex || !text) {
    return text;
  }

  regex.lastIndex = 0;
  const textElements: ReactNode[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = regex.exec(text)) !== null) {
    const start = match.index;
    const matchText = match[0];

    if (matchText === "") {
      regex.lastIndex += 1;
      continue;
    }

    if (start > lastIndex) {
      textElements.push(text.slice(lastIndex, start));
    }

    textElements.push(
      <span key={`${keyPrefix}-${start}`} className="highlight">
        {matchText}
      </span>,
    );

    lastIndex = start + matchText.length;
  }

  if (textElements.length === 0) {
    return text;
  }
  if (lastIndex < text.length) {
    textElements.push(text.slice(lastIndex));
  }
  return textElements;
};

const formatMaxConnectTimesLog = (raw: string): string | null => {
  if (!raw.startsWith("[APP] max-connect-times ")) return null;

  const parts = raw.split("\t").map((item) => item.trim()).filter(Boolean);
  if (parts.length === 0) return null;

  const head = parts[0];
  if (head === "[APP] max-connect-times test triggered") {
    const group = parts[1] ?? "-";
    const proxy = parts[2] ?? "-";
    return `max-connect-times | test triggered | group: ${group} | proxy: ${proxy}`;
  }

  if (head === "[APP] max-connect-times test result") {
    const group = parts[1] ?? "-";
    const proxy = parts[2] ?? "-";
    const status = (parts[3] ?? "unknown").toLowerCase();
    const detail = parts[4] ?? "";
    if (status === "success") {
      return `max-connect-times | result: success | group: ${group} | proxy: ${proxy} | delay: ${detail} ms`;
    }
    return `max-connect-times | result: fail | group: ${group} | proxy: ${proxy} | reason: ${detail || "unknown"}`;
  }

  if (head === "[APP] max-connect-times health-check triggered") {
    const group = parts[1] ?? "-";
    const proxy = parts[2] ?? "-";
    const detail = parts[3] ?? "";
    return `max-connect-times | health-check triggered | group: ${group} | proxy: ${proxy}${detail ? ` | ${detail}` : ""}`;
  }

  return null;
};

const LogItem = memo(({ value, searchState, searchRegex }: Props) => {
  const theme = useTheme();
  const primaryColor = theme.palette.primary.main;
  const warningColor = theme.palette.warning.main;
  const activeSearchRegex =
    searchRegex !== undefined
      ? searchRegex
      : compileLogHighlightRegex(searchState);

  // 解析日志文本，标记目标地址、规则名、代理标签、以及 error / i/o timeout 等警告信息
  const parseLogText = (text: string): ReactNode[] => {
    // because ... failed ... active health check 整行用警告色
    if (WARNING_LINE_REGEX.test(text)) {
      return [
        <span key="warning-line" className="log-warning">
          {text}
        </span>,
      ];
    }

    const elements: ReactNode[] = [];
    let lastIndex = 0;

    const destExec = DESTINATION_REGEX.exec(text);
    const firstDest = destExec ? destExec[1] : null;
    const firstDestStart =
      destExec !== null
        ? destExec.index + destExec[0].indexOf(destExec[1])
        : -1;

    let errToEolMatch: RegExpExecArray | null;
    let errWordMatch: RegExpExecArray | null;
    let timeoutMatch: RegExpExecArray | null;

    const matches: Array<{
      start: number;
      end: number;
      text: string;
      type: "destination" | "warning" | "rule-detail-value" | "ruleset-name";
    }> = [];

    // 只标记第一个目标地址（host:port），不标记规则名（如 proxy）
    if (firstDestStart >= 0 && firstDest) {
      matches.push({
        start: firstDestStart,
        end: firstDestStart + firstDest.length,
        text: firstDest,
        type: "destination",
      });
    }

    // RuleSet(名称) / RULE-SET(名称) 内的规则集名（与方括号内规则载荷区分）
    {
      RULESET_NAME_REGEX.lastIndex = 0;
      let rm: RegExpExecArray | null;
      while ((rm = RULESET_NAME_REGEX.exec(text)) !== null) {
        const rawInner = rm[1];
        const trimmed = rawInner.trim();
        if (!trimmed) continue;
        const openParen = rm.index + rm[0].indexOf("(");
        const lead = rawInner.length - rawInner.trimStart().length;
        const valueStart = openParen + 1 + lead;
        const valueEnd = valueStart + trimmed.length;
        matches.push({
          start: valueStart,
          end: valueEnd,
          text: trimmed,
          type: "ruleset-name",
        });
      }
    }

    // 规则详情段：高亮所有 (RuleType,value) 或 [RuleType,value] 中的 value，仅 value 部分
    // 扫描整行文本，匹配所有规则类型,值模式
    {
      PAREN_RULE_REGEX.lastIndex = 0;
      BRACKET_RULE_REGEX.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = PAREN_RULE_REGEX.exec(text)) !== null) {
        const ruleType = m[1];
        const valueText = m[2];
        if (valueText.length > 0) {
          // value 在匹配中的位置：( + ruleType + , 之后
          const valueStart = m.index + 1 + ruleType.length + 1;
          matches.push({
            start: valueStart,
            end: valueStart + valueText.length,
            text: valueText,
            type: "rule-detail-value",
          });
        }
      }
      while ((m = BRACKET_RULE_REGEX.exec(text)) !== null) {
        const ruleType = m[1];
        const valueText = m[2];
        if (valueText.length > 0) {
          // value 在匹配中的位置：[ + ruleType + , 之后
          const valueStart = m.index + 1 + ruleType.length + 1;
          matches.push({
            start: valueStart,
            end: valueStart + valueText.length,
            text: valueText,
            type: "rule-detail-value",
          });
        }
      }
    }

    // 查找 error: 至行尾（优先）、整词 error、i/o timeout
    ERROR_TO_EOL_REGEX.lastIndex = 0;
    while ((errToEolMatch = ERROR_TO_EOL_REGEX.exec(text)) !== null) {
      matches.push({
        start: errToEolMatch.index,
        end: errToEolMatch.index + errToEolMatch[0].length,
        text: errToEolMatch[0],
        type: "warning",
      });
    }
    ERROR_WORD_REGEX.lastIndex = 0;
    while ((errWordMatch = ERROR_WORD_REGEX.exec(text)) !== null) {
      // 若该 error 已包含在某个 error:... 段内则跳过，避免重复
      const contained = matches.some(
        (m) =>
          m.type === "warning" &&
          m.start <= errWordMatch!.index &&
          m.end >= errWordMatch!.index + errWordMatch![0].length,
      );
      if (!contained) {
        matches.push({
          start: errWordMatch.index,
          end: errWordMatch.index + errWordMatch[0].length,
          text: errWordMatch[0],
          type: "warning",
        });
      }
    }
    TIMEOUT_REGEX.lastIndex = 0;
    while ((timeoutMatch = TIMEOUT_REGEX.exec(text)) !== null) {
      matches.push({
        start: timeoutMatch.index,
        end: timeoutMatch.index + timeoutMatch[0].length,
        text: timeoutMatch[0],
        type: "warning",
      });
    }

    // 按位置排序
    matches.sort((a, b) => a.start - b.start);

    // 构建元素数组
    for (const match of matches) {
      // 添加匹配前的文本
      if (match.start > lastIndex) {
        elements.push(text.slice(lastIndex, match.start));
      }

      // 添加标记的匹配文本
      const className =
        match.type === "destination"
          ? "destination"
          : match.type === "rule-detail-value" ||
            match.type === "ruleset-name"
            ? "rule-detail-value"
            : "log-warning";
      const color = match.type === "warning" ? warningColor : primaryColor;
      elements.push(
        <span
          key={`${match.type}-${match.start}`}
          className={className}
          style={{ color }}
        >
          {match.text}
        </span>,
      );

      lastIndex = match.end;
    }

    // 添加剩余的文本
    if (lastIndex < text.length) {
      elements.push(text.slice(lastIndex));
    }

    return elements.length > 0 ? elements : [text];
  };

  const renderPayloadText = (text: string) => {
    // 先解析目标地址和规则名
    const parsedElements = parseLogText(text);

    // 如果没有搜索条件，直接返回解析后的元素
    if (!activeSearchRegex) {
      return parsedElements;
    }

    // 如果有搜索条件，需要对每个文本节点进行高亮处理
    try {
      const result: ReactNode[] = [];

      // 对每个解析后的元素进行处理
      for (let i = 0; i < parsedElements.length; i += 1) {
        const element = parsedElements[i];
        if (typeof element === "string") {
          const highlighted = highlightSearchInString(
            element,
            activeSearchRegex,
            `highlight-${i}`,
          );
          if (Array.isArray(highlighted)) {
            result.push(...highlighted);
          } else {
            result.push(highlighted);
          }
        } else {
          // 保留已标记的元素（程序名和规则）
          result.push(element);
        }
      }

      return result.length ? result : parsedElements;
    } catch {
      return parsedElements;
    }
  };

  // 从 payload 提取协议 [TCP]/[UDP]，并生成第二行：去掉协议、去掉进程名括号、match RuleSet(x) 改为 --> x
  const payloadLine = (() => {
    const raw = value.payload || "";
    const maxConnectTimesFormatted = formatMaxConnectTimesLog(raw);
    if (maxConnectTimesFormatted) {
      return { protocol: null, secondLine: maxConnectTimesFormatted };
    }
    const protocolMatch = raw.match(PROTOCOL_PREFIX_REGEX);
    const protocol = protocolMatch
      ? `[${protocolMatch[1].toUpperCase()}]`
      : null;
    const withoutProtocol = protocol
      ? raw.slice(protocolMatch![0].length)
      : raw;
    let secondLine = withoutProtocol;
    if (value.processName) {
      const esc = escapeRegex(value.processName);
      secondLine = secondLine.replace(new RegExp(`\\(${esc}\\)`, "gi"), "");
    }
    // RULE-SET/RuleSet 带 ruleDetail：match RuleSet(name)[detail] 改为 --> name --> [detail]
    secondLine = secondLine.replace(
      MATCH_RULESET_DETAIL_REGEX,
      " --> $1 --> [$2]",
    );
    // match RULE-SET(x)/RuleSet(x) 改为 --> x，但若前面已有 --> x 则只删 match，避免规则名重复
    secondLine = secondLine.replace(
      MATCH_RULESET_REGEX,
      (_match, ruleName, offset) => {
        const name = ruleName.trim();
        const before = secondLine.slice(0, offset);
        const lastArrow = before.lastIndexOf(" --> ");
        const afterLast = before.slice(lastArrow + " --> ".length).trim();
        const token = afterLast.split(WHITESPACE_SPLIT_REGEX)[0] ?? "";
        if (token === name) return ""; // 已有规则名，只删 match RuleSet(x)
        return " --> " + name;
      },
    );
    // match 其他规则类型(payload)[detail]：如 match DOMAIN-SUFFIX(+.cursor.sh) 改为 --> DOMAIN-SUFFIX,+.cursor.sh
    secondLine = secondLine.replace(
      MATCH_OTHER_RULE_REGEX,
      (_, ruleType, payload, detail) => {
        if (detail) {
          return ` --> ${ruleType},${payload} --> ${detail}`;
        }
        return ` --> ${ruleType},${payload}`;
      },
    );
    // applications using ⬆️[DIRECT] 改为 applications --> ⬆️[DIRECT]（using 前可能没有空格）
    secondLine = secondLine.replace(USING_ARROW_REGEX, " --> ");
    // dial ⬆️ (match RULE-SET/games-cn) 改为 dial ⬆️ --> games-cn -->
    secondLine = secondLine.replace(DIAL_MATCH_RULESET_REGEX, " --> $1 --> ");
    return { protocol, secondLine };
  })();

  return (
    <Item>
      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
        <span className="type" data-type={value.type.toLowerCase()}>
          {highlightSearchInString(value.type, activeSearchRegex, "type-hl")}
        </span>
        {value.processName && (
          <>
            <LogProcessIcon processName={value.processName} size={16} />
            <span className="first-line-muted">{value.processName}</span>
          </>
        )}
        {payloadLine.protocol && (
          <span className="first-line-muted">{payloadLine.protocol}</span>
        )}
        <span className="time">
          {highlightSearchInString(
            value.time || "",
            activeSearchRegex,
            "time-hl",
          )}
        </span>
      </div>
      <div>
        <span className="data">
          {renderPayloadText(payloadLine.secondLine)}
        </span>
      </div>
    </Item>
  );
});

export default LogItem;
