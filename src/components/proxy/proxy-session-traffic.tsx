import ArrowDownwardRounded from "@mui/icons-material/ArrowDownwardRounded";
import ArrowUpwardRounded from "@mui/icons-material/ArrowUpwardRounded";
import { alpha, Box, Tooltip, Typography } from "@mui/material";
import { memo, useMemo } from "react";
import { useTranslation } from "react-i18next";

import {
  computeNonDirectSessionTraffic,
  useConnectionData,
} from "@/hooks/use-connection-data";
import parseTraffic from "@/utils/parse-traffic";

export const ProxySessionTraffic = memo(function ProxySessionTraffic() {
  const { t } = useTranslation();
  const {
    response: { data: connections },
    sessionStartMs,
  } = useConnectionData();

  const nonDirectTraffic = useMemo(
    () => computeNonDirectSessionTraffic(connections, sessionStartMs),
    [connections, sessionStartMs],
  );

  const [downloadText, downloadUnit] = useMemo(
    () => parseTraffic(nonDirectTraffic.download),
    [nonDirectTraffic.download],
  );
  const [uploadText, uploadUnit] = useMemo(
    () => parseTraffic(nonDirectTraffic.upload),
    [nonDirectTraffic.upload],
  );

  return (
    <Tooltip title={t("proxies.page.tooltips.tunnelTraffic")}>
      <Box
        sx={{
          display: "flex",
          flexDirection: "column",
          gap: 0.25,
          ml: 0.5,
          px: 1,
          py: 0.5,
          borderRadius: 1,
          bgcolor: (theme) => alpha(theme.palette.divider, 0.08),
          border: (theme) =>
            `1px solid ${alpha(theme.palette.divider, 0.2)}`,
        }}
      >
        <Box
          sx={{
            display: "flex",
            alignItems: "center",
            gap: 0.5,
            minWidth: 0,
          }}
        >
          <ArrowDownwardRounded
            sx={{ fontSize: 16, color: "primary.main", flexShrink: 0 }}
          />
          <Typography
            variant="body2"
            color="text.primary"
            sx={{
              fontVariantNumeric: "tabular-nums",
              fontWeight: 600,
              whiteSpace: "nowrap",
            }}
          >
            {downloadText} {downloadUnit}
          </Typography>
        </Box>
        <Box
          sx={{
            display: "flex",
            alignItems: "center",
            gap: 0.5,
            minWidth: 0,
          }}
        >
          <ArrowUpwardRounded
            sx={{
              fontSize: 16,
              color: "secondary.main",
              flexShrink: 0,
            }}
          />
          <Typography
            variant="body2"
            color="text.primary"
            sx={{
              fontVariantNumeric: "tabular-nums",
              fontWeight: 600,
              whiteSpace: "nowrap",
            }}
          >
            {uploadText} {uploadUnit}
          </Typography>
        </Box>
      </Box>
    </Tooltip>
  );
});
