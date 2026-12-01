/**
 * 将 autobuild release 上的最新安装包重命名为短平台名，并在构建完成后清理多余旧资产。
 *
 * 保留的目标资产：
 *   RocketX-Windows-x64-setup.exe
 *   RocketX-macOS-arm64.dmg
 *   update.json
 *   update-proxy.json
 */
const tag = "autobuild";
const token = process.env.GITHUB_TOKEN;
const repo = process.env.GITHUB_REPOSITORY || "clash-verge-rev/clash-verge-rev";

if (!token) {
  console.error("GITHUB_TOKEN is required");
  process.exit(1);
}

const [owner, repoName] = repo.split("/");
const base = `https://api.github.com/repos/${owner}/${repoName}`;
const headers = {
  Accept: "application/vnd.github+json",
  Authorization: `Bearer ${token}`,
  "X-GitHub-Api-Version": "2022-11-28",
};

const MANAGED_KEEP_NAMES = new Set([
  "RocketX-Windows-x64-setup.exe",
  "RocketX-macOS-arm64.dmg",
  "update.json",
  "update-proxy.json",
]);

/** @type {Array<{ match: (name: string) => boolean; target: string }>} */
const renameRules = [
  {
    match: (name) =>
      /x64-setup\.exe$/i.test(name) &&
      name !== "RocketX-Windows-x64-setup.exe",
    target: "RocketX-Windows-x64-setup.exe",
  },
  {
    match: (name) =>
      /aarch64\.dmg$/i.test(name) && name !== "RocketX-macOS-arm64.dmg",
    target: "RocketX-macOS-arm64.dmg",
  },
];

async function api(url, init = {}) {
  const res = await fetch(url, {
    ...init,
    headers: { ...headers, ...(init.headers || {}) },
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`${init.method || "GET"} ${url} -> ${res.status}: ${text}`);
  }
  if (res.status === 204) return null;
  const accept = init.headers?.Accept || "";
  if (String(accept).includes("application/octet-stream")) {
    return res.arrayBuffer();
  }
  const contentType = res.headers.get("content-type") || "";
  if (contentType.includes("application/json")) return res.json();
  return res.arrayBuffer();
}

async function deleteAsset(asset) {
  console.log("删除资源:", asset.name);
  await api(`${base}/releases/assets/${asset.id}`, { method: "DELETE" });
}

async function uploadAsset(releaseId, fileName, body) {
  console.log("上传资源:", fileName);
  const uploadUrl = `https://uploads.github.com/repos/${owner}/${repoName}/releases/${releaseId}/assets?name=${encodeURIComponent(fileName)}`;
  await api(uploadUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/octet-stream",
    },
    body,
  });
}

async function main() {
  const release = await api(`${base}/releases/tags/${tag}`);
  const releaseId = release.id;
  const assets = release.assets || [];

  for (const rule of renameRules) {
    const matches = assets.filter((asset) => rule.match(asset.name));
    if (matches.length === 0) continue;

    matches.sort(
      (a, b) =>
        (Date.parse(b.updated_at || b.created_at || "") || 0) -
          (Date.parse(a.updated_at || a.created_at || "") || 0) ||
        (Number(b.id) - Number(a.id)),
    );
    const winner = matches[0];

    // 目标名已存在则先删旧的短名，再上传最新产物
    const existing = assets.find((a) => a.name === rule.target);
    if (existing) {
      await deleteAsset(existing);
    }

    console.log(`重命名: ${winner.name} -> ${rule.target}`);
    const body = await api(`${base}/releases/assets/${winner.id}`, {
      headers: {
        Accept: "application/octet-stream",
      },
    });
    await uploadAsset(releaseId, rule.target, body);

    for (const stale of matches) {
      await deleteAsset(stale);
    }
  }

  // 构建并重命名完成后，统一清理白名单之外的遗留资产（保留 update*.json 与短名安装包）
  const refreshedRelease = await api(`${base}/releases/tags/${tag}`);
  for (const asset of refreshedRelease.assets || []) {
    if (!MANAGED_KEEP_NAMES.has(asset.name)) {
      await deleteAsset(asset);
    }
  }

  console.log("autobuild 资源重命名与清理完成");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
