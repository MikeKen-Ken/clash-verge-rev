import { alpha, Box, styled } from "@mui/material";

export const ProfileBox = styled(Box)(({
  theme,
  "aria-selected": selected,
}) => {
  const { mode, primary, text } = theme.palette;
  const key = `${mode}-${!!selected}`;

  const backgroundColor = mode === "light" ? "#FFFFFF" : "#1B202B";
  const borderColor =
    mode === "light"
      ? "rgba(15, 23, 42, 0.08)"
      : "rgba(255, 255, 255, 0.08)";

  const color = {
    "light-true": text.secondary,
    "light-false": text.secondary,
    "dark-true": alpha(text.secondary, 0.78),
    "dark-false": alpha(text.secondary, 0.78),
  }[key]!;

  const h2color = {
    "light-true": primary.main,
    "light-false": text.primary,
    "dark-true": primary.main,
    "dark-false": text.primary,
  }[key]!;

  const borderSelect = {
    "light-true": {
      borderLeft: `3px solid ${primary.main}`,
      width: "100%",
    },
    "light-false": {
      width: "100%",
    },
    "dark-true": {
      borderLeft: `3px solid ${primary.main}`,
      width: "100%",
    },
    "dark-false": {
      width: "100%",
    },
  }[key];

  return {
    position: "relative",
    display: "block",
    cursor: "pointer",
    textAlign: "left",
    padding: "10px 16px",
    boxSizing: "border-box",
    backgroundColor,
    border: `1px solid ${borderColor}`,
    ...borderSelect,
    borderRadius: "12px",
    color,
    "& h2": { color: h2color },
  };
});
