export const recoveryLabels: Record<string, string> = {
  "dns-reset": "已尝试重置 DNS",
  "route-reset": "已尝试恢复路由",
  "backup-unavailable": "未找到可用备用节点",
  "backup-verified": "备用节点探测成功",
  switch: "恢复流程已选择替代节点",
  "traffic-veto": "因观测到流量而取消切换",
  coalesced: "重复恢复请求已合并",
  ignored: "恢复请求已忽略",
};
export interface NetworkHealth {
  observedAt?: string;
  lastTrafficAt?: string;
  switches: number;
  failedSearches: number;
  trafficVetoes: number;
  events: { at: string; action: string; durationMs: number }[];
}
const timestamp = (value: unknown): string | undefined =>
  typeof value === "string" &&
  /^\d{4}-\d\d-\d\dT[\d:.+Z-]{8,30}$/.test(value) &&
  Number.isFinite(Date.parse(value))
    ? value
    : undefined;
const count = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value)
    ? Math.max(0, Math.trunc(value))
    : 0;

/** Export only known evidence fields. Never spread controller payloads into reports. */
export function sanitizeNetworkHealth(raw: unknown): NetworkHealth {
  const data = (raw && typeof raw === "object" ? raw : {}) as Record<
    string,
    unknown
  >;
  const events = Array.isArray(data.events) ? data.events.slice(-64) : [];
  return {
    observedAt: timestamp(data.observedAt),
    lastTrafficAt: timestamp(data.lastTrafficAt),
    switches: count(data.switches),
    failedSearches: count(data.failedSearches),
    trafficVetoes: count(data.trafficVetoes),
    events: events.flatMap((event) => {
      if (!event || typeof event !== "object") return [];
      const at = timestamp(event.at);
      if (!at || !Object.hasOwn(recoveryLabels, event.action)) return [];
      return [
        {
          at,
          action: String(event.action),
          durationMs: count(event.durationMs),
        },
      ];
    }),
  };
}
