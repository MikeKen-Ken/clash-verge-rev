import { getVersion } from "@tauri-apps/api/app";
import { fetch as tauriFetch } from "@tauri-apps/plugin-http";

import {
  type AppUpdateSnapshot,
  fetchAppUpdateManifest,
  openWebUrl,
  startAppUpdate,
} from "@/services/cmds";
import {
  ensureSemver,
  extractSemver,
  shouldOfferForkUpdate,
} from "@/services/update";
import { version as packageVersion } from "@root/package.json";

const OFFICIAL_RELEASE_DOWNLOAD_PREFIX =
  "https://github.com/MikeKen-Ken/clash-verge-rev/releases/download/";
const GH_PROXY_PREFIX = "https://gh-proxy.com/";
const LEGACY_PROXY_PREFIX = "https://download.clashverge.dev/";

/** 自用 fork 更新清单（autobuild 频道，静态 Release CDN 无匿名 API 限流） */
const FORK_UPDATE_ENDPOINTS = [
  {
    url: "https://github.com/MikeKen-Ken/clash-verge-rev/releases/download/autobuild/update.json",
    trusted: true,
  },
  {
    url: "https://gh-proxy.com/https://github.com/MikeKen-Ken/clash-verge-rev/releases/download/autobuild/update.json",
    trusted: false,
  },
] as const;

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

export type ForkPlatformEntry = {
  url?: string;
  signature?: string;
  sha256?: string;
  size?: number;
};

type ForkUpdateManifest = {
  name?: string;
  version?: string;
  notes?: string;
  pub_date?: string;
  platforms?: Record<string, ForkPlatformEntry>;
};

export type ResolvedForkAsset = {
  downloadUrl: string;
  candidateUrls: string[];
  expectedSha256?: string;
  expectedSize?: number;
};

export type ForkUpdateInfo = {
  version: string;
  currentVersion: string;
  body: string;
  date: string;
  available: true;
  downloadUrl: string;
  candidateUrls: string[];
  expectedSha256?: string;
  expectedSize?: number;
  downloadAndInstall: () => Promise<AppUpdateSnapshot>;
  openInBrowser: () => Promise<void>;
  close: () => Promise<void>;
};

export const normalizeSha256 = (raw?: string | null): string | undefined => {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim().toLowerCase();
  const stripped = trimmed.startsWith("sha256:")
    ? trimmed.slice("sha256:".length)
    : trimmed;
  return SHA256_HEX_RE.test(stripped) ? stripped : undefined;
};

const unwrapOfficialReleaseUrl = (rawUrl: string): string => {
  const trimmed = rawUrl.trim();
  for (const prefix of [GH_PROXY_PREFIX, LEGACY_PROXY_PREFIX]) {
    if (trimmed.startsWith(prefix)) {
      return trimmed.slice(prefix.length);
    }
  }
  return trimmed;
};

export const isScopedOfficialReleaseUrl = (url: string): boolean => {
  return (
    url.length > OFFICIAL_RELEASE_DOWNLOAD_PREFIX.length &&
    url.slice(0, OFFICIAL_RELEASE_DOWNLOAD_PREFIX.length).toLowerCase() ===
      OFFICIAL_RELEASE_DOWNLOAD_PREFIX.toLowerCase() &&
    !url.includes("..")
  );
};

export const buildCandidateDownloadUrls = (
  rawUrl: string,
  expectedSha256?: string,
): { primaryUrl: string; candidateUrls: string[] } => {
  const unwrapped = unwrapOfficialReleaseUrl(rawUrl);
  if (!isScopedOfficialReleaseUrl(unwrapped)) {
    throw new Error(
      `Rejected untrusted update download URL outside official repository release scope: ${rawUrl}`,
    );
  }

  const candidates: string[] = [unwrapped];
  // Only allow mirror fallback when SHA-256 integrity comes from an official GitHub TLS manifest.
  if (expectedSha256) {
    const proxied = `${GH_PROXY_PREFIX}${unwrapped}`;
    if (!candidates.includes(proxied)) {
      candidates.push(proxied);
    }
  }

  return {
    primaryUrl: unwrapped,
    candidateUrls: candidates,
  };
};

export const resolvePlatformKeysForTarget = (
  platform: string,
  arch: string,
  userAgent = "",
): string[] => {
  const p = platform.toLowerCase();
  const a = arch.toLowerCase();
  const ua = userAgent.toLowerCase();

  const isWin =
    p === "win32" || p === "windows" || (!p && ua.includes("windows"));
  if (isWin) {
    if (a === "arm64" || a === "aarch64") {
      return ["windows-aarch64", "windows-x86_64", "win64"];
    }
    if (a === "ia32" || a === "x86" || a === "i686") {
      return ["windows-x86", "windows-i686"];
    }
    return ["windows-x86_64", "win64", "windows-x86", "windows-i686"];
  }

  const isMac = p === "darwin" || p === "macos" || (!p && ua.includes("mac"));
  if (isMac) {
    // WKWebView on Apple Silicon freezes navigator.userAgent as "Intel Mac OS X 10_15_7".
    // Always trust the compiled target architecture (`OS_ARCH`) over User-Agent, and never
    // fall back across incompatible CPU architectures on macOS.
    const isArm =
      a === "arm64" ||
      a === "aarch64" ||
      (!a && (ua.includes("arm") || ua.includes("aarch64")));
    return isArm
      ? ["darwin-aarch64", "darwin-arm64", "darwin"]
      : ["darwin-x86_64", "darwin-intel"];
  }

  const isLinux = p === "linux" || (!p && ua.includes("linux"));
  if (isLinux) {
    return a === "arm64" || a === "aarch64"
      ? ["linux-aarch64"]
      : ["linux-x86_64", "linux"];
  }

  return [];
};

const resolvePlatformKeys = (): string[] => {
  const buildPlatform = typeof OS_PLATFORM === "string" ? OS_PLATFORM : "";
  const buildArch = typeof OS_ARCH === "string" ? OS_ARCH : "";
  const ua = typeof navigator !== "undefined" ? navigator.userAgent : "";
  return resolvePlatformKeysForTarget(buildPlatform, buildArch, ua);
};

export const resolvePlatformAssetForKeys = (
  platforms: Record<string, ForkPlatformEntry> | undefined,
  keys: string[],
  trustedManifest = true,
): ResolvedForkAsset | null => {
  if (!platforms) return null;

  let matched: ForkPlatformEntry | undefined;
  if (keys.length > 0) {
    for (const key of keys) {
      if (platforms[key]?.url?.trim()) {
        matched = platforms[key];
        break;
      }
    }
  } else {
    // 仅当无法识别当前平台时才兜底取任意带 url 的平台，避免跨操作系统下错安装包
    for (const entry of Object.values(platforms)) {
      if (entry?.url?.trim()) {
        matched = entry;
        break;
      }
    }
  }

  const rawUrl = matched?.url?.trim();
  if (!rawUrl) return null;

  // An unauthenticated third-party proxy manifest cannot self-certify SHA-256 hashes.
  const expectedSha256 = trustedManifest
    ? normalizeSha256(matched?.sha256)
    : undefined;
  const expectedSize =
    trustedManifest &&
    typeof matched?.size === "number" &&
    Number.isFinite(matched.size) &&
    matched.size > 0
      ? Math.trunc(matched.size)
      : undefined;

  const { primaryUrl, candidateUrls } = buildCandidateDownloadUrls(
    rawUrl,
    expectedSha256,
  );

  return {
    downloadUrl: primaryUrl,
    candidateUrls,
    expectedSha256,
    expectedSize,
  };
};

/**
 * 走 Tauri HTTP 插件（Rust 侧请求），绕过 WebView CORS。
 * 浏览器原生 fetch 访问 GitHub / 代理会因无 Access-Control-Allow-Origin 失败。
 */
const withCacheBust = (endpoint: string): string => {
  const sep = endpoint.includes("?") ? "&" : "?";
  return `${endpoint}${sep}t=${Date.now()}`;
};

const fetchManifest = async (endpoint: string): Promise<ForkUpdateManifest> => {
  const response = await tauriFetch(withCacheBust(endpoint), {
    method: "GET",
    headers: {
      Accept: "application/json",
      "Cache-Control": "no-store",
      Pragma: "no-cache",
    },
  });
  if (!response.ok) {
    const hint =
      response.status === 403
        ? " (the GitHub rate limit may have been reached)"
        : "";
    throw new Error(
      `Update manifest request failed: HTTP ${response.status}${hint}`,
    );
  }
  return (await response.json()) as ForkUpdateManifest;
};

/** 优先运行时 getVersion，失败再回退 package.json */
const resolveLocalVersion = async (): Promise<string> => {
  try {
    const runtime = await getVersion();
    const normalized = extractSemver(runtime) ?? ensureSemver(runtime);
    if (normalized) {
      console.log("[fork-updater] Local version source=getVersion()", runtime);
      return normalized;
    }
  } catch (err) {
    console.log(
      "[fork-updater] getVersion() failed; falling back to package.json",
      err,
    );
  }
  const fallback =
    extractSemver(packageVersion) ?? ensureSemver(packageVersion);
  if (!fallback) {
    throw new Error(
      `Unable to parse local version: package.json=${packageVersion}`,
    );
  }
  console.log(
    "[fork-updater] Local version source=package.json",
    packageVersion,
  );
  return fallback;
};

/**
 * 检查自用 fork 的 autobuild 更新。
 * 有新版本时返回支持应用内流式下载+SHA-256 校验+自动覆盖安装及浏览器兜底的更新对象；已是最新则返回 null。
 * 版本解析失败或清单拉取失败时抛错，禁止误报「已是最新」。
 */
export const checkForkUpdate = async (): Promise<ForkUpdateInfo | null> => {
  let lastError: unknown = null;
  let manifest: ForkUpdateManifest | null = null;
  let trustedManifest = false;

  // Prefer Rust NetworkManager so local Clash proxy / TUN can reach official GitHub TLS directly.
  if (typeof fetchAppUpdateManifest === "function") {
    try {
      const rawJson = await fetchAppUpdateManifest();
      manifest = JSON.parse(rawJson) as ForkUpdateManifest;
      trustedManifest = true;
      console.log(
        "[fork-updater] Official manifest fetched via Rust NetworkManager",
      );
    } catch (err) {
      lastError = err;
      console.log(
        "[fork-updater] Rust official manifest fetch failed; falling back to tauriFetch",
        err,
      );
    }
  }

  if (!manifest) {
    for (const endpoint of FORK_UPDATE_ENDPOINTS) {
      try {
        manifest = await fetchManifest(endpoint.url);
        trustedManifest = endpoint.trusted;
        console.log(
          "[fork-updater] Manifest fetched successfully",
          endpoint.url,
          { trusted: trustedManifest },
        );
        break;
      } catch (err) {
        lastError = err;
        console.log(
          "[fork-updater] Manifest fetch failed; trying next source",
          endpoint.url,
          err,
        );
      }
    }
  }

  if (!manifest) {
    throw lastError instanceof Error
      ? lastError
      : new Error("Unable to fetch the update manifest");
  }

  const localVersion = await resolveLocalVersion();
  const remoteRaw = manifest.version || manifest.name;
  const remoteVersion = extractSemver(remoteRaw) ?? ensureSemver(remoteRaw);
  if (!remoteVersion) {
    throw new Error(
      `Unable to parse remote version: name=${remoteRaw == null ? "empty" : String(remoteRaw)}`,
    );
  }

  const offer = shouldOfferForkUpdate(
    remoteVersion,
    localVersion,
    manifest.pub_date,
  );
  console.log("[fork-updater] Version comparison", {
    local: localVersion,
    remote: remoteVersion,
    pub_date: manifest.pub_date,
    offer,
  });

  // Parse failures must not be reported as already up to date.
  if (offer === null) {
    throw new Error(
      `Version comparison failed: local=${localVersion} remote=${remoteVersion}`,
    );
  }

  if (!offer) {
    return null;
  }

  const resolvedAsset = resolvePlatformAssetForKeys(
    manifest.platforms,
    resolvePlatformKeys(),
    trustedManifest,
  );
  if (!resolvedAsset) {
    throw new Error(
      "The update manifest has no installer URL for this platform",
    );
  }

  const { downloadUrl, candidateUrls, expectedSha256, expectedSize } =
    resolvedAsset;

  return {
    version: remoteVersion,
    currentVersion: localVersion,
    body: manifest.notes ?? "",
    date: manifest.pub_date ?? "",
    available: true,
    downloadUrl,
    candidateUrls,
    expectedSha256,
    expectedSize,
    downloadAndInstall: async () => {
      console.log("[fork-updater] Starting in-app verified update", {
        version: remoteVersion,
        candidateUrls,
        expectedSha256,
        expectedSize,
      });
      return startAppUpdate({
        version: remoteVersion,
        urls: candidateUrls,
        expectedSha256,
        expectedSize,
      });
    },
    openInBrowser: async () => {
      console.log("[fork-updater] Opening fallback installer URL", downloadUrl);
      await openWebUrl(downloadUrl);
    },
    close: async () => {},
  };
};
