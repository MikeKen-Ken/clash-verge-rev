import ClearRounded from "@mui/icons-material/ClearRounded";
import SearchRounded from "@mui/icons-material/SearchRounded";
import { IconButton, InputAdornment, TextField } from "@mui/material";
import { useRef } from "react";
import { useTranslation } from "react-i18next";

interface Props {
  value: string;
  onChange: (value: string) => void;
}

/** Compact node filter box in the Proxy header, focusable via Ctrl+F. */
export const ProxySearchInput = ({ value, onChange }: Props) => {
  const { t } = useTranslation();
  const inputRef = useRef<HTMLInputElement>(null);

  return (
    <TextField
      size="small"
      value={value}
      inputRef={inputRef}
      data-shortcut-search="true"
      placeholder={t("proxies.page.placeholders.searchNodes")}
      onChange={(e) => onChange(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          if (value) {
            onChange("");
          } else {
            inputRef.current?.blur();
          }
        }
      }}
      sx={{
        width: { xs: 140, md: 184 },
        "& .MuiOutlinedInput-root": {
          height: 32,
          borderRadius: "8px",
          fontSize: 13,
          pr: 0.5,
        },
        "& input": {
          py: 0,
        },
      }}
      slotProps={{
        input: {
          startAdornment: (
            <InputAdornment position="start" sx={{ mr: 0.5 }}>
              <SearchRounded sx={{ fontSize: 17, color: "text.secondary" }} />
            </InputAdornment>
          ),
          endAdornment: value ? (
            <InputAdornment position="end" sx={{ ml: 0 }}>
              <IconButton
                size="small"
                aria-label={t("shared.actions.clear")}
                onClick={() => onChange("")}
                sx={{ p: 0.25 }}
              >
                <ClearRounded sx={{ fontSize: 16 }} />
              </IconButton>
            </InputAdornment>
          ) : null,
        },
      }}
    />
  );
};
