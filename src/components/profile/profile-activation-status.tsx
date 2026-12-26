import { Alert, Button } from "@mui/material";
import { useState } from "react";
import useSWR from "swr";

import { useProfiles } from "@/hooks/use-profiles";
import { useVisibility } from "@/hooks/use-visibility";
import { showNotice } from "@/services/notice-service";
import {
  getProfileActivation,
  retryProfileActivation,
} from "@/services/profile-activation";

export function ProfileActivationStatus() {
  const visible = useVisibility();
  const { current } = useProfiles();
  const [busy, setBusy] = useState(false);
  const { data, error } = useSWR(
    visible ? "profileActivation" : null,
    getProfileActivation,
    {
      refreshInterval: visible ? 5000 : 0,
    },
  );
  if (error) return <Alert severity="warning">无法获取订阅激活状态。</Alert>;
  if (!data || data.uid !== current?.uid) return null;
  const pending =
    data.outcome === "activationFailed" || data.outcome === "downloadSucceeded";
  return (
    <Alert
      severity={pending ? "warning" : "info"}
      sx={{ mb: 1 }}
      action={
        pending ? (
          <Button
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              try {
                await retryProfileActivation(data.uid);
              } catch (err) {
                const raw = String(err);
                if (raw.includes("activation failed")) {
                  showNotice.error(
                    "订阅已下载，但激活失败，请在订阅页重试激活。",
                  );
                } else if (raw.includes("download failed")) {
                  showNotice.error("订阅下载失败。");
                } else {
                  showNotice.error(raw);
                }
              } finally {
                setBusy(false);
              }
            }}
          >
            重试激活
          </Button>
        ) : undefined
      }
    >
      {current.name || "当前订阅"}：
      {pending
        ? "当前订阅已下载，但尚未确认激活生效。"
        : "当前订阅最近一次激活成功。"}
      {data.lastAppliedAt != null &&
        ` 最近确认激活时间：${new Date(data.lastAppliedAt).toLocaleString("zh-CN")}。`}
    </Alert>
  );
}
