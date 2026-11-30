import { writeText } from "@tauri-apps/plugin-clipboard-manager";

/** Writes text to the system clipboard using Tauri's native plugin with a browser fallback. */
export const copyTextToClipboard = async (value: string): Promise<void> => {
  try {
    await writeText(value);
    return;
  } catch (nativeErr) {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(value);
      return;
    }
    throw nativeErr;
  }
};
