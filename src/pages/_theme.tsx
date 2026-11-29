import getSystem from "@/utils/get-system";
const OS = getSystem();

// default theme setting
export const defaultTheme = {
  primary_color: "#1E4E8C",
  secondary_color: "#0EA5E9",
  primary_text: "#0F172A",
  secondary_text: "#475569",
  info_color: "#1E4E8C",
  error_color: "#DC2626",
  warning_color: "#D97706",
  success_color: "#16A34A",
  background_color: "#F4F6F9",
  font_family: `-apple-system, BlinkMacSystemFont,"Microsoft YaHei UI", "Microsoft YaHei", Roboto, "Helvetica Neue", Arial, sans-serif, "Apple Color Emoji"${
    OS === "windows" ? ", twemoji mozilla" : ""
  }`,
};

// dark mode
export const defaultDarkTheme = {
  ...defaultTheme,
  primary_color: "#3B82F6",
  secondary_color: "#38BDF8",
  primary_text: "#F1F5F9",
  background_color: "#12151C",
  secondary_text: "#94A3B8",
  info_color: "#3B82F6",
  error_color: "#F87171",
  warning_color: "#FBBF24",
  success_color: "#4ADE80",
};
