export const AUTO_CHECK_COOLDOWN_MS = 6 * 60 * 60 * 1000;
export const AUTO_CHECK_PERIODIC_MS = 12 * 60 * 60 * 1000;
export const AUTO_CHECK_FAILURE_BACKOFF_MS = 15 * 60 * 1000;
export const AUTO_CHECK_POLL_INTERVAL_MS = 30 * 60 * 1000;
export const AUTO_CHECK_STARTUP_DELAY_MS = 5000;

export const LAST_CHECK_UPDATE_KEY = "last_check_update";
export const IGNORED_UPDATE_VERSION_KEY = "ignored_update_version";
export const AUTO_CHECK_MIGRATED_KEY = "auto_check_update_migrated_v1";
export const OPEN_UPDATE_DIALOG_EVENT = "rocketx:open-update-dialog";

export function dispatchOpenUpdateDialog<T>(detail: T): void {
  window.dispatchEvent(
    new CustomEvent<T>(OPEN_UPDATE_DIALOG_EVENT, { detail }),
  );
}

export interface DesktopAutoCheckInput {
  enabled: boolean;
  lastSuccessAtMs: number;
  lastFailureAtMs: number;
  nowMs: number;
  cooldownMs?: number;
  failureBackoffMs?: number;
}

export function shouldRunDesktopAutoCheck({
  enabled,
  lastSuccessAtMs,
  lastFailureAtMs,
  nowMs,
  cooldownMs = AUTO_CHECK_COOLDOWN_MS,
  failureBackoffMs = AUTO_CHECK_FAILURE_BACKOFF_MS,
}: DesktopAutoCheckInput): boolean {
  if (!enabled) return false;
  if (
    lastFailureAtMs > 0 &&
    nowMs >= lastFailureAtMs &&
    nowMs - lastFailureAtMs < failureBackoffMs
  ) {
    return false;
  }
  return (
    lastSuccessAtMs <= 0 ||
    nowMs < lastSuccessAtMs ||
    nowMs - lastSuccessAtMs >= cooldownMs
  );
}

export function isVersionIgnored(
  ignoredVersion: string | null | undefined,
  remoteVersion: string | null | undefined,
): boolean {
  if (!ignoredVersion || !remoteVersion) return false;
  return ignoredVersion.trim() === remoteVersion.trim();
}

export function shouldAutoPromptDesktopUpdate({
  ignoredVersion,
  promptedVersion,
  remoteVersion,
  autoInstallEnabled = false,
}: {
  ignoredVersion: string | null | undefined;
  promptedVersion: string | null | undefined;
  remoteVersion: string | null | undefined;
  autoInstallEnabled?: boolean;
}): boolean {
  if (autoInstallEnabled) return false;
  if (!remoteVersion) return false;
  if (isVersionIgnored(ignoredVersion, remoteVersion)) return false;
  return promptedVersion !== remoteVersion;
}
