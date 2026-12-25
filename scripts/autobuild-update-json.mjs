import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";

/**
 * Generate update.json and update-proxy.json for the autobuild release,
 * including per-asset SHA-256 and byte size for verified in-app updates,
 * then upload them to that release. Uses GitHub API (no @actions/github).
 * Run in CI with: AUTOBUILD_VERSION=x.y.z node scripts/autobuild-update-json.mjs
 * or: node scripts/autobuild-update-json.mjs x.y.z
 */
const tag = "autobuild";
const token = process.env.GITHUB_TOKEN;
const version =
  process.env.AUTOBUILD_VERSION ||
  process.argv[2] ||
  process.argv[3]; /* via ${{ env.VERSION }} */

const repo = process.env.GITHUB_REPOSITORY || "clash-verge-rev/clash-verge-rev";
const [owner, repoName] = repo.split("/");
const base = `https://api.github.com/repos/${owner}/${repoName}`;
const headers = {
  Accept: "application/vnd.github+json",
  Authorization: `Bearer ${token}`,
  "X-GitHub-Api-Version": "2022-11-28",
};

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

export function normalizeSha256Digest(raw) {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim().toLowerCase();
  const stripped = trimmed.startsWith("sha256:")
    ? trimmed.slice("sha256:".length)
    : trimmed;
  return SHA256_HEX_RE.test(stripped) ? stripped : "";
}

export function makePlatforms() {
  return {
    win64: { signature: "", url: "" },
    linux: { signature: "", url: "" },
    darwin: { signature: "", url: "" },
    "darwin-aarch64": { signature: "", url: "" },
    "darwin-intel": { signature: "", url: "" },
    "darwin-x86_64": { signature: "", url: "" },
    "linux-x86_64": { signature: "", url: "" },
    "linux-x86": { signature: "", url: "" },
    "linux-i686": { signature: "", url: "" },
    "linux-aarch64": { signature: "", url: "" },
    "linux-armv7": { signature: "", url: "" },
    "windows-x86_64": { signature: "", url: "" },
    "windows-aarch64": { signature: "", url: "" },
    "windows-x86": { signature: "", url: "" },
    "windows-i686": { signature: "", url: "" },
  };
}

function assignPlatformEntry(platforms, key, url, meta = {}) {
  const entry = platforms[key];
  if (!entry) return;
  entry.url = url;
  const sha256 = normalizeSha256Digest(meta.sha256);
  if (sha256) {
    entry.sha256 = sha256;
  }
  if (
    typeof meta.size === "number" &&
    Number.isFinite(meta.size) &&
    meta.size > 0
  ) {
    entry.size = Math.trunc(meta.size);
  }
}

export function isSupportedInstallerAsset(name) {
  if (typeof name !== "string") return false;
  const n = name.toLowerCase();
  return (
    n === "rocketx-windows-x64-setup.exe" ||
    n === "clashverge-windows-x64-setup.exe" ||
    ((n.includes("x64-setup") ||
      n.endsWith("x64-setup.exe") ||
      n.includes("x86-setup") ||
      n.endsWith("x86-setup.exe") ||
      n.includes("arm64-setup") ||
      n.endsWith("arm64-setup.exe")) &&
      n.endsWith(".exe")) ||
    n === "rocketx-macos-arm64.dmg" ||
    (n.endsWith(".dmg") &&
      (n.includes("arm64") ||
        n.includes("aarch64") ||
        n.includes("x64") ||
        n.includes("x86_64") ||
        n.includes("intel")))
  );
}

export function fillFromAsset(platforms, name, url, meta = {}) {
  const n = name.toLowerCase();
  // 短名优先：RocketX-Windows-x64-setup.exe
  if (
    n === "rocketx-windows-x64-setup.exe" ||
    n === "clashverge-windows-x64-setup.exe" ||
    ((n.includes("x64-setup") || n.endsWith("x64-setup.exe")) &&
      n.endsWith(".exe"))
  ) {
    assignPlatformEntry(platforms, "win64", url, meta);
    assignPlatformEntry(platforms, "windows-x86_64", url, meta);
  }
  if (
    (n.includes("x86-setup") || n.endsWith("x86-setup.exe")) &&
    n.endsWith(".exe")
  ) {
    assignPlatformEntry(platforms, "windows-x86", url, meta);
    assignPlatformEntry(platforms, "windows-i686", url, meta);
  }
  if (
    (n.includes("arm64-setup") || n.endsWith("arm64-setup.exe")) &&
    n.endsWith(".exe")
  ) {
    assignPlatformEntry(platforms, "windows-aarch64", url, meta);
  }
  if (
    n === "rocketx-macos-arm64.dmg" ||
    (n.endsWith(".dmg") && (n.includes("arm64") || n.includes("aarch64")))
  ) {
    assignPlatformEntry(platforms, "darwin-aarch64", url, meta);
    assignPlatformEntry(platforms, "darwin", url, meta);
  }
  if (
    n.endsWith(".dmg") &&
    (n.includes("x64") || n.includes("x86_64") || n.includes("intel"))
  ) {
    assignPlatformEntry(platforms, "darwin-x86_64", url, meta);
    assignPlatformEntry(platforms, "darwin-intel", url, meta);
  }
}

async function resolveAssetIntegrity(asset) {
  const digestFromApi = normalizeSha256Digest(asset.digest);
  const sizeFromApi =
    typeof asset.size === "number" && asset.size > 0 ? asset.size : 0;
  if (digestFromApi && sizeFromApi > 0) {
    return { sha256: digestFromApi, size: sizeFromApi };
  }

  const downloadEndpoint = asset.url || asset.browser_download_url;
  if (!downloadEndpoint) {
    throw new Error(
      `Asset ${asset.name} has no download URL for SHA-256 calculation`,
    );
  }

  const res = await fetch(downloadEndpoint, {
    headers: {
      ...headers,
      Accept: "application/octet-stream",
    },
  });
  if (!res.ok || !res.body) {
    throw new Error(
      `Failed to stream asset ${asset.name} for SHA-256: HTTP ${res.status}`,
    );
  }

  const hash = createHash("sha256");
  let bytesRead = 0;
  for await (const chunk of res.body) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    hash.update(buf);
    bytesRead += buf.length;
  }

  return {
    sha256: hash.digest("hex").toLowerCase(),
    size: bytesRead > 0 ? bytesRead : sizeFromApi,
  };
}

async function main() {
  if (!token) {
    console.error("GITHUB_TOKEN is required");
    process.exit(1);
  }
  if (!version) {
    console.error("AUTOBUILD_VERSION or version argument is required");
    process.exit(1);
  }
  const r = await fetch(`${base}/releases/tags/${tag}`, { headers });
  if (!r.ok) {
    console.error("Get release failed:", r.status, await r.text());
    process.exit(1);
  }
  const release = await r.json();
  const releaseId = release.id;

  const windowsOnly = process.env.AUTOBUILD_WINDOWS_ONLY === "1";
  const platforms = makePlatforms();
  for (const asset of release.assets || []) {
    if (asset.name === "update.json" || asset.name === "update-proxy.json")
      continue;
    if (windowsOnly && asset.name.toLowerCase().endsWith(".dmg")) {
      console.log(`Skipping macOS asset in windows_only mode: ${asset.name}`);
      continue;
    }
    if (!isSupportedInstallerAsset(asset.name)) continue;
    const integrity = await resolveAssetIntegrity(asset);
    console.log(
      `Resolved integrity for ${asset.name}: size=${integrity.size} sha256=${integrity.sha256}`,
    );
    fillFromAsset(platforms, asset.name, asset.browser_download_url, integrity);
  }

  Object.keys(platforms).forEach((key) => {
    if (!platforms[key].url) delete platforms[key];
  });

  const updateData = {
    version,
    name: version,
    notes: "AutoBuild release. See GitHub Actions for details.",
    pub_date: new Date().toISOString(),
    platforms,
  };

  for (const asset of release.assets || []) {
    if (asset.name !== "update.json" && asset.name !== "update-proxy.json")
      continue;
    const delRes = await fetch(`${base}/releases/assets/${asset.id}`, {
      method: "DELETE",
      headers,
    });
    if (!delRes.ok)
      console.warn("Delete asset", asset.name, "failed:", delRes.status);
  }

  const proxyData = JSON.parse(JSON.stringify(updateData));
  const proxyPrefix = "https://download.clashverge.dev/";
  Object.values(proxyData.platforms).forEach((p) => {
    if (p.url) p.url = proxyPrefix + p.url;
  });

  const upload = async (fileName, body) => {
    const res = await fetch(
      `https://uploads.github.com/repos/${owner}/${repoName}/releases/${releaseId}/assets?name=${fileName}`,
      {
        method: "POST",
        headers: {
          ...headers,
          "Content-Type": "application/octet-stream",
        },
        body,
      },
    );
    if (!res.ok) {
      console.error(
        "Upload",
        fileName,
        "failed:",
        res.status,
        await res.text(),
      );
      process.exit(1);
    }
    console.log("Uploaded", fileName);
  };

  await upload("update.json", JSON.stringify(updateData, null, 2));
  await upload("update-proxy.json", JSON.stringify(proxyData, null, 2));
}

if (
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url
) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
