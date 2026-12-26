import {
  Alert,
  Box,
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Typography,
} from "@mui/material";
import { invoke } from "@tauri-apps/api/core";
import { useState } from "react";
import useSWR from "swr";

import { useVisibility } from "@/hooks/use-visibility";
import { recoveryLabels, sanitizeNetworkHealth } from "@/utils/network-health";

export function NetworkHealthPanel() {
  const [open, setOpen] = useState(false);
  const visible = useVisibility();
  const { data, error, isValidating, mutate } = useSWR(
    open && visible ? "networkHealth" : null,
    async () => {
      const raw = await invoke<unknown>("get_network_diagnostics");
      return raw == null ? null : sanitizeNetworkHealth(raw);
    },
    { refreshInterval: 0, shouldRetryOnError: false },
  );
  const report = error ? undefined : data;
  const displayTime = (value?: string) =>
    value ? new Date(value).toLocaleString("zh-CN") : "暂无记录";
  return (
    <>
      <Button onClick={() => setOpen(true)}>连接健康</Button>
      <Dialog
        open={open}
        onClose={() => setOpen(false)}
        fullWidth
        maxWidth="sm"
      >
        <DialogTitle>连接健康</DialogTitle>
        <DialogContent>
          <Alert severity="info">
            恢复事件仅代表尝试，不代表连接已经恢复。流量记录表示收到过应用回复，不保证所有目标均可访问。内核重启后计数归零。
          </Alert>
          {error ? (
            <Alert severity="warning">
              无法读取连接状态，请启动核心后刷新重试。
            </Alert>
          ) : data === null ? (
            <Alert severity="warning">当前核心不支持恢复诊断。</Alert>
          ) : !data ? (
            <Typography>正在读取连接状态…</Typography>
          ) : (
            <Box sx={{ mt: 2 }}>
              <Typography>采集时间：{displayTime(data.observedAt)}</Typography>
              <Typography>
                最近收到应用回复：{displayTime(data.lastTrafficAt)}
              </Typography>
              <Typography>
                切换：{data.switches} · 备用搜索失败：{data.failedSearches} ·
                流量否决切换：{data.trafficVetoes}
              </Typography>
              {[...data.events].reverse().map((event) => (
                <Typography
                  key={`${event.at ?? ""}-${event.action}`}
                  sx={{ mt: 1 }}
                >
                  {displayTime(event.at)} · {recoveryLabels[event.action]}
                </Typography>
              ))}
            </Box>
          )}
        </DialogContent>
        <DialogActions>
          <Button
            disabled={!report || isValidating}
            onClick={() => {
              if (!report) return;
              const url = URL.createObjectURL(
                new Blob([JSON.stringify(report, null, 2)], {
                  type: "application/json",
                }),
              );
              const link = document.createElement("a");
              link.href = url;
              link.download = "connection-health.json";
              link.click();
              setTimeout(() => URL.revokeObjectURL(url), 1000);
            }}
          >
            导出报告
          </Button>
          <Button disabled={isValidating} onClick={() => void mutate()}>
            刷新
          </Button>
          <Button onClick={() => setOpen(false)}>关闭</Button>
        </DialogActions>
      </Dialog>
    </>
  );
}
