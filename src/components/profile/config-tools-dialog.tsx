import {
  ContentCopyRounded,
  DownloadRounded,
  RefreshRounded,
} from "@mui/icons-material";
import {
  Alert,
  Box,
  Button,
  Chip,
  CircularProgress,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  FormControl,
  FormControlLabel,
  InputLabel,
  MenuItem,
  Select,
  Stack,
  Switch,
  Tab,
  Tabs,
  TextField,
  Typography,
} from "@mui/material";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { getRuntimeYaml } from "@/services/cmds";
import { showNotice } from "@/services/notice-service";
import { copyTextToClipboard } from "@/utils/clipboard";
import {
  evaluateLocalRules,
  extractRulesFromYaml,
  type RuleTestQuery,
} from "@/utils/local-rule-tester";
import { sanitizeConfigForShare } from "@/utils/sanitized-config-export";

interface ConfigToolsDialogProps {
  open: boolean;
  onClose: () => void;
}

type ActiveTab = "tester" | "export";

const NETWORK_OPTIONS = [
  { value: "", label: "不限" },
  { value: "tcp", label: "TCP" },
  { value: "udp", label: "UDP" },
] as const;

export const ConfigToolsDialog = ({
  open,
  onClose,
}: ConfigToolsDialogProps) => {
  const [activeTab, setActiveTab] = useState<ActiveTab>("tester");
  const [runtimeYaml, setRuntimeYaml] = useState("");
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [stripProxies, setStripProxies] = useState(false);

  const [host, setHost] = useState("");
  const [ip, setIp] = useState("");
  const [dstPort, setDstPort] = useState("");
  const [srcPort, setSrcPort] = useState("");
  const [network, setNetwork] = useState("");
  const [processInput, setProcessInput] = useState("");

  const pendingDownloadRevokeRef = useRef<{
    timer: ReturnType<typeof setTimeout>;
    url: string;
  } | null>(null);

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (pendingDownloadRevokeRef.current) {
        clearTimeout(pendingDownloadRevokeRef.current.timer);
        URL.revokeObjectURL(pendingDownloadRevokeRef.current.url);
        pendingDownloadRevokeRef.current = null;
      }
    };
  }, []);

  const loadRuntime = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const yaml = await getRuntimeYaml();
      if (!mountedRef.current) return;
      if (!yaml) {
        setRuntimeYaml("");
        setLoadError("未能读取运行时配置 YAML，请确认内核已生成运行时配置。");
        return;
      }
      setRuntimeYaml(yaml);
    } catch (error) {
      if (!mountedRef.current) return;
      setRuntimeYaml("");
      setLoadError(`读取运行时配置失败：${String(error)}`);
    } finally {
      if (mountedRef.current) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    void loadRuntime();
  }, [open, loadRuntime]);

  const parsedRulesState = useMemo(() => {
    if (!runtimeYaml) {
      return { rules: [] as string[], error: null as string | null };
    }
    try {
      return { rules: extractRulesFromYaml(runtimeYaml), error: null };
    } catch (error) {
      return {
        rules: [] as string[],
        error: `解析规则失败：${String(error)}`,
      };
    }
  }, [runtimeYaml]);

  const testQuery: RuleTestQuery = useMemo(
    () => ({
      host,
      ip,
      dstPort,
      srcPort,
      network,
      process: processInput,
    }),
    [host, ip, dstPort, srcPort, network, processInput],
  );

  const ruleResult = useMemo(
    () => evaluateLocalRules(parsedRulesState.rules, testQuery),
    [parsedRulesState.rules, testQuery],
  );

  const sanitizedResult = useMemo(() => {
    if (!runtimeYaml) {
      return { data: null, error: null as string | null };
    }
    try {
      return {
        data: sanitizeConfigForShare(runtimeYaml, { stripProxies }),
        error: null,
      };
    } catch (error) {
      return {
        data: null,
        error: `脱敏导出失败：${String(error)}`,
      };
    }
  }, [runtimeYaml, stripProxies]);

  const handleCopyYaml = async () => {
    const content = sanitizedResult.data?.yaml;
    if (!content) return;
    try {
      await copyTextToClipboard(content);
      showNotice.success("已复制脱敏 YAML 到剪贴板");
    } catch (error) {
      showNotice.error(`复制失败，请手动选中文本复制：${String(error)}`);
    }
  };

  const handleDownloadYaml = () => {
    const content = sanitizedResult.data?.yaml;
    if (!content) return;

    if (pendingDownloadRevokeRef.current) {
      clearTimeout(pendingDownloadRevokeRef.current.timer);
      URL.revokeObjectURL(pendingDownloadRevokeRef.current.url);
      pendingDownloadRevokeRef.current = null;
    }

    const blob = new Blob([content], { type: "text/yaml;charset=utf-8" });
    const objectUrl = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = objectUrl;
    link.download = "clash-config-sanitized.yaml";
    document.body.appendChild(link);
    link.click();
    link.remove();

    const timer = setTimeout(() => {
      URL.revokeObjectURL(objectUrl);
      if (pendingDownloadRevokeRef.current?.url === objectUrl) {
        pendingDownloadRevokeRef.current = null;
      }
    }, 1000);
    pendingDownloadRevokeRef.current = { timer, url: objectUrl };
    showNotice.success("已开始下载脱敏 YAML 文件");
  };

  const summary = sanitizedResult.data?.summary;

  return (
    <Dialog
      open={open}
      onClose={onClose}
      fullWidth
      maxWidth="md"
      aria-labelledby="config-tools-dialog-title"
    >
      <DialogTitle
        id="config-tools-dialog-title"
        sx={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 1,
          pb: 1,
        }}
      >
        <Typography component="span" variant="h6">
          规则测试 / 脱敏导出
        </Typography>
        <Button
          size="small"
          startIcon={<RefreshRounded />}
          disabled={loading}
          onClick={() => void loadRuntime()}
        >
          刷新配置
        </Button>
      </DialogTitle>

      <Box sx={{ borderBottom: 1, borderColor: "divider", px: 3 }}>
        <Tabs
          value={activeTab}
          onChange={(_, next: ActiveTab) => setActiveTab(next)}
        >
          <Tab value="tester" label="本地规则测试" />
          <Tab value="export" label="脱敏配置导出" />
        </Tabs>
      </Box>

      <DialogContent sx={{ pt: 2 }}>
        {loading ? (
          <Box sx={{ display: "flex", justifyContent: "center", py: 6 }}>
            <CircularProgress size={28} />
          </Box>
        ) : loadError ? (
          <Alert severity="error">{loadError}</Alert>
        ) : activeTab === "tester" ? (
          <Stack spacing={2}>
            <Alert severity="info">
              基于当前运行时 YAML 内的{" "}
              <strong>{parsedRulesState.rules.length}</strong>{" "}
              条规则做静态顺序求值；不会发起 DNS 解析，也不会展开外部规则集 /
              GeoIP / GeoSite / IP-ASN，结果不等同于内核实时路由。
            </Alert>

            {parsedRulesState.error && (
              <Alert severity="error">{parsedRulesState.error}</Alert>
            )}

            <Box
              sx={{
                display: "grid",
                gridTemplateColumns: { xs: "1fr", sm: "repeat(3, 1fr)" },
                gap: 1.5,
              }}
            >
              <TextField
                size="small"
                label="域名 (host)"
                placeholder="例如：api.openai.com"
                value={host}
                onChange={(e) => setHost(e.target.value)}
              />
              <TextField
                size="small"
                label="IP 地址"
                placeholder="例如：192.168.1.10"
                value={ip}
                onChange={(e) => setIp(e.target.value)}
              />
              <FormControl size="small">
                <InputLabel id="config-tools-network-label">协议</InputLabel>
                <Select
                  labelId="config-tools-network-label"
                  label="协议"
                  value={network}
                  onChange={(e) => setNetwork(e.target.value)}
                >
                  {NETWORK_OPTIONS.map((opt) => (
                    <MenuItem key={opt.value || "any"} value={opt.value}>
                      {opt.label}
                    </MenuItem>
                  ))}
                </Select>
              </FormControl>
              <TextField
                size="small"
                label="目标端口 (dstPort)"
                placeholder="例如：443"
                value={dstPort}
                onChange={(e) => setDstPort(e.target.value)}
              />
              <TextField
                size="small"
                label="源端口 (srcPort)"
                placeholder="例如：51234"
                value={srcPort}
                onChange={(e) => setSrcPort(e.target.value)}
              />
              <TextField
                size="small"
                label="进程名或路径"
                placeholder="例如：chrome.exe"
                value={processInput}
                onChange={(e) => setProcessInput(e.target.value)}
              />
            </Box>

            <Box
              sx={{
                p: 2,
                border: 1,
                borderColor: "divider",
                borderRadius: 1,
              }}
            >
              {ruleResult.matched ? (
                <Stack spacing={1}>
                  <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap>
                    <Chip
                      size="small"
                      color="success"
                      label={`命中第 ${ruleResult.line} 行`}
                    />
                    {ruleResult.type && (
                      <Chip
                        size="small"
                        variant="outlined"
                        label={ruleResult.type}
                      />
                    )}
                    {ruleResult.target && (
                      <Chip
                        size="small"
                        color="primary"
                        label={`策略：${ruleResult.target}`}
                      />
                    )}
                    {ruleResult.noResolve && (
                      <Chip
                        size="small"
                        variant="outlined"
                        label="no-resolve"
                      />
                    )}
                  </Stack>
                  <Box
                    component="pre"
                    sx={{
                      m: 0,
                      p: 1.5,
                      bgcolor: "action.hover",
                      borderRadius: 1,
                      fontFamily: "monospace",
                      fontSize: 12,
                      overflowX: "auto",
                    }}
                  >
                    {ruleResult.rule}
                  </Box>
                </Stack>
              ) : (
                <Typography variant="body2" color="text.secondary">
                  未命中任何本地可求值规则（请填写域名、IP、端口、协议或进程后查看结果）。
                </Typography>
              )}
            </Box>

            {ruleResult.warning && (
              <Alert severity="warning">
                <Stack spacing={1}>
                  <Typography variant="body2">{ruleResult.warning}</Typography>
                  <Box
                    component="ul"
                    sx={{
                      m: 0,
                      pl: 2,
                      maxHeight: 160,
                      overflowY: "auto",
                      fontFamily: "monospace",
                      fontSize: 12,
                    }}
                  >
                    {ruleResult.skippedExternalRules.map((item) => (
                      <li key={`${item.line}-${item.type}`}>
                        第 {item.line} 行：{item.rule}
                      </li>
                    ))}
                  </Box>
                </Stack>
              </Alert>
            )}
          </Stack>
        ) : (
          <Stack spacing={2}>
            {sanitizedResult.error ? (
              <Alert severity="error">{sanitizedResult.error}</Alert>
            ) : (
              <>
                <Alert severity="info">
                  导出前已自动剥离顶层密钥/鉴权、节点连接凭据与订阅鉴权字段，保留
                  dns、tun、sniffer、proxy-groups 拓扑与 rules 便于排查或分享。
                </Alert>

                <Stack
                  direction="row"
                  spacing={1}
                  alignItems="center"
                  justifyContent="space-between"
                  flexWrap="wrap"
                  useFlexGap
                >
                  <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap>
                    <Chip
                      size="small"
                      label={`已脱敏节点 ${summary?.redactedProxyCount ?? 0}`}
                    />
                    <Chip
                      size="small"
                      label={`已脱敏订阅源 ${summary?.redactedProviderCount ?? 0}`}
                    />
                    <Chip
                      size="small"
                      label={
                        summary?.redactedTopLevelKeys.length
                          ? `已移除顶层键 ${summary.redactedTopLevelKeys.join(", ")}`
                          : "已移除顶层键 0"
                      }
                    />
                    <Chip
                      size="small"
                      label={`已打码规则源 URL ${summary?.redactedRuleProviderUrls ?? 0}`}
                    />
                  </Stack>

                  <FormControlLabel
                    control={
                      <Switch
                        size="small"
                        checked={stripProxies}
                        onChange={(_, checked) => setStripProxies(checked)}
                      />
                    }
                    label="彻底移除 proxies 列表"
                  />
                </Stack>

                <Stack direction="row" spacing={1}>
                  <Button
                    size="small"
                    variant="contained"
                    startIcon={<ContentCopyRounded />}
                    disabled={!sanitizedResult.data?.yaml}
                    onClick={() => void handleCopyYaml()}
                  >
                    复制脱敏 YAML
                  </Button>
                  <Button
                    size="small"
                    variant="outlined"
                    startIcon={<DownloadRounded />}
                    disabled={!sanitizedResult.data?.yaml}
                    onClick={handleDownloadYaml}
                  >
                    下载 .yaml
                  </Button>
                </Stack>

                <Box
                  component="pre"
                  sx={{
                    m: 0,
                    p: 1.5,
                    maxHeight: 360,
                    overflow: "auto",
                    bgcolor: "action.hover",
                    border: 1,
                    borderColor: "divider",
                    borderRadius: 1,
                    fontFamily: "monospace",
                    fontSize: 12,
                    whiteSpace: "pre",
                  }}
                >
                  {sanitizedResult.data?.yaml ?? ""}
                </Box>
              </>
            )}
          </Stack>
        )}
      </DialogContent>

      <DialogActions>
        <Button onClick={onClose}>关闭</Button>
      </DialogActions>
    </Dialog>
  );
};
