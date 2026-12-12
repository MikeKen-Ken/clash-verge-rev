import { Box } from "@mui/material";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import {
  effectiveDelayMsFor,
  effectiveScoreFor,
  subscribeConnectivityStats,
} from "@/services/proxy-connectivity-stats";
import {
  getProxyBadgeMode,
  subscribeProxyBadgeMode,
  subscribeProxyPricing,
  type ProxyBadgeDisplayMode,
} from "@/services/proxy-pricing";

interface Props {
  proxyName: string;
  groupName?: string;
  selected: boolean;
}

function formatCostFactorText(costFactor: number): string {
  const rounded = Math.round(costFactor * 100) / 100;
  return `${rounded}x`;
}

export function EffectiveDelayLabel({ proxyName, groupName, selected }: Props) {
  const { t } = useTranslation();
  const [badgeMode, setBadgeMode] = useState<ProxyBadgeDisplayMode>(() =>
    getProxyBadgeMode(),
  );
  const [ms, setMs] = useState<number | null>(() =>
    effectiveDelayMsFor(proxyName, groupName),
  );
  const [scoreInfo, setScoreInfo] = useState(() =>
    effectiveScoreFor(proxyName, groupName),
  );

  useEffect(() => {
    const refreshStats = () => {
      setMs(effectiveDelayMsFor(proxyName, groupName));
      setScoreInfo(effectiveScoreFor(proxyName, groupName));
    };
    const refreshMode = () => setBadgeMode(getProxyBadgeMode());
    refreshStats();
    refreshMode();
    const unsubStats = subscribeConnectivityStats(refreshStats);
    const unsubPricing = subscribeProxyPricing(refreshStats);
    const unsubMode = subscribeProxyBadgeMode(refreshMode);
    return () => {
      unsubStats();
      unsubPricing();
      unsubMode();
    };
  }, [proxyName, groupName]);

  if (badgeMode === "delay") {
    if (ms == null) return null;
    const title = scoreInfo
      ? t("proxies.page.labels.badgeTooltip", {
          defaultValue:
            "综合分 {{score}} · 质量分 {{qualityScore}} · 有效延迟 {{delay}}ms",
          score: scoreInfo.score,
          qualityScore: scoreInfo.qualityScore,
          delay: scoreInfo.effectiveDelayMs,
        })
      : undefined;
    return (
      <Box
        component="span"
        title={title}
        sx={{
          display: "block",
          fontSize: 10,
          lineHeight: 1.1,
          textAlign: "right",
          fontWeight: 600,
          color: selected ? "rgba(255, 255, 255, 0.72)" : "text.secondary",
        }}
      >
        {ms}
      </Box>
    );
  }

  if (!scoreInfo) return null;
  const costSuffix =
    Math.abs(scoreInfo.costFactor - 1) >= 0.01
      ? ` · ${t("proxies.page.labels.costTag", {
          defaultValue: "成本 {{cost}}",
          cost: formatCostFactorText(scoreInfo.costFactor),
        })}`
      : "";
  const title = `${t("proxies.page.labels.badgeTooltip", {
    defaultValue:
      "综合分 {{score}} · 质量分 {{qualityScore}} · 有效延迟 {{delay}}ms",
    score: scoreInfo.score,
    qualityScore: scoreInfo.qualityScore,
    delay: scoreInfo.effectiveDelayMs,
  })}${costSuffix}`;

  return (
    <Box
      component="span"
      title={title}
      sx={{
        display: "block",
        fontSize: 10,
        lineHeight: 1.1,
        textAlign: "right",
        fontWeight: 600,
        color: selected ? "rgba(255, 255, 255, 0.72)" : "text.secondary",
      }}
    >
      {t("proxies.page.labels.scoreBadge", {
        defaultValue: "{{score}}分",
        score: scoreInfo.score,
      })}
    </Box>
  );
}
