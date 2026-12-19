import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";

import {
  fillFromAsset,
  isSupportedInstallerAsset,
  makePlatforms,
  normalizeSha256Digest,
} from "./autobuild-update-json.mjs";

const require = createRequire(import.meta.url);
const createLoader = require("./helpers/load-typescript.cjs");
const {
  AUTO_CHECK_COOLDOWN_MS,
  AUTO_CHECK_FAILURE_BACKOFF_MS,
  isVersionIgnored,
  shouldAutoPromptDesktopUpdate,
  shouldRunDesktopAutoCheck,
} = createLoader({})("src/services/auto-update-policy.ts");

test("fillFromAsset maps Windows exe and macOS arm64/intel dmg assets", () => {
  const platforms = makePlatforms();
  fillFromAsset(
    platforms,
    "RocketX-Windows-x64-setup.exe",
    "https://example.com/RocketX-Windows-x64-setup.exe",
  );
  fillFromAsset(
    platforms,
    "RocketX-macOS-arm64.dmg",
    "https://example.com/RocketX-macOS-arm64.dmg",
  );
  fillFromAsset(
    platforms,
    "RocketX-macOS-x64.dmg",
    "https://example.com/RocketX-macOS-x64.dmg",
  );

  assert.equal(
    platforms["windows-x86_64"].url,
    "https://example.com/RocketX-Windows-x64-setup.exe",
  );
  assert.equal(
    platforms.win64.url,
    "https://example.com/RocketX-Windows-x64-setup.exe",
  );
  assert.equal(
    platforms["darwin-aarch64"].url,
    "https://example.com/RocketX-macOS-arm64.dmg",
  );
  assert.equal(
    platforms.darwin.url,
    "https://example.com/RocketX-macOS-arm64.dmg",
  );
  assert.equal(
    platforms["darwin-x86_64"].url,
    "https://example.com/RocketX-macOS-x64.dmg",
  );
  assert.equal(
    platforms["darwin-intel"].url,
    "https://example.com/RocketX-macOS-x64.dmg",
  );
});

test("shouldRunDesktopAutoCheck enforces enabled, cooldown, failure backoff, and clock rollback", () => {
  const t0 = 20_000_000;
  assert.equal(
    shouldRunDesktopAutoCheck({
      enabled: false,
      lastSuccessAtMs: 0,
      lastFailureAtMs: 0,
      nowMs: t0,
    }),
    false,
  );
  assert.equal(
    shouldRunDesktopAutoCheck({
      enabled: true,
      lastSuccessAtMs: 0,
      lastFailureAtMs: 0,
      nowMs: t0,
    }),
    true,
  );
  assert.equal(
    shouldRunDesktopAutoCheck({
      enabled: true,
      lastSuccessAtMs: t0,
      lastFailureAtMs: 0,
      nowMs: t0 + AUTO_CHECK_COOLDOWN_MS - 1,
    }),
    false,
  );
  assert.equal(
    shouldRunDesktopAutoCheck({
      enabled: true,
      lastSuccessAtMs: t0,
      lastFailureAtMs: 0,
      nowMs: t0 + AUTO_CHECK_COOLDOWN_MS,
    }),
    true,
  );
  assert.equal(
    shouldRunDesktopAutoCheck({
      enabled: true,
      lastSuccessAtMs: 0,
      lastFailureAtMs: t0,
      nowMs: t0 + AUTO_CHECK_FAILURE_BACKOFF_MS - 1,
    }),
    false,
  );
  assert.equal(
    shouldRunDesktopAutoCheck({
      enabled: true,
      lastSuccessAtMs: 0,
      lastFailureAtMs: t0,
      nowMs: t0 + AUTO_CHECK_FAILURE_BACKOFF_MS,
    }),
    true,
  );
});

test("ignored versions and session-prompt deduplication work as expected", () => {
  const v1 = "2.4.6+ab.1201.abc1234";
  const v2 = "2.4.6+ab.1202.def5678";

  assert.equal(isVersionIgnored(v1, v1), true);
  assert.equal(isVersionIgnored(v1, v2), false);

  assert.equal(
    shouldAutoPromptDesktopUpdate({
      ignoredVersion: v1,
      promptedVersion: null,
      remoteVersion: v1,
    }),
    false,
  );
  assert.equal(
    shouldAutoPromptDesktopUpdate({
      ignoredVersion: "",
      promptedVersion: v1,
      remoteVersion: v1,
    }),
    false,
  );
  assert.equal(
    shouldAutoPromptDesktopUpdate({
      ignoredVersion: v1,
      promptedVersion: v1,
      remoteVersion: v2,
    }),
    true,
  );
  assert.equal(
    shouldAutoPromptDesktopUpdate({
      ignoredVersion: "",
      promptedVersion: null,
      remoteVersion: v2,
      autoInstallEnabled: true,
    }),
    false,
  );
});

test("resolvePlatformKeysForTarget uses compiled arch on macOS and refuses cross-arch fallback", () => {
  const { resolvePlatformKeysForTarget } = createLoader({
    "@tauri-apps/api/app": { getVersion: async () => "2.4.6" },
    "@tauri-apps/plugin-http": {
      fetch: async () => ({ ok: false, status: 500 }),
    },
    "@/services/cmds": { openWebUrl: async () => {} },
    "@/services/update": {
      ensureSemver: (v) => v,
      extractSemver: (v) => v,
      shouldOfferForkUpdate: () => false,
    },
    "@root/package.json": { version: "2.4.6" },
  })("src/services/fork-update.ts");

  const frozenAppleSiliconWkWebViewUa =
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)";

  assert.deepEqual(
    Array.from(
      resolvePlatformKeysForTarget(
        "darwin",
        "arm64",
        frozenAppleSiliconWkWebViewUa,
      ),
    ),
    ["darwin-aarch64", "darwin-arm64", "darwin"],
  );
  assert.deepEqual(
    Array.from(
      resolvePlatformKeysForTarget(
        "darwin",
        "x64",
        frozenAppleSiliconWkWebViewUa,
      ),
    ),
    ["darwin-x86_64", "darwin-intel"],
  );
  assert.deepEqual(
    Array.from(resolvePlatformKeysForTarget("win32", "x64", "")),
    ["windows-x86_64", "win64", "windows-x86", "windows-i686"],
  );
});

test("autobuild manifest embeds normalized sha256 and size metadata", () => {
  const sampleSha =
    "BA7816BF8F01CFEA414140DE5DAE2223B00361A396177A9CB410FF61F20015AD";
  assert.equal(
    normalizeSha256Digest(`sha256:${sampleSha}`),
    sampleSha.toLowerCase(),
  );
  assert.equal(normalizeSha256Digest("invalid-digest"), "");

  assert.equal(
    isSupportedInstallerAsset("RocketX-Windows-x64-setup.exe"),
    true,
  );
  assert.equal(isSupportedInstallerAsset("RocketX-macOS-arm64.dmg"), true);
  assert.equal(isSupportedInstallerAsset("update.json"), false);

  const platforms = makePlatforms();
  fillFromAsset(
    platforms,
    "RocketX-Windows-x64-setup.exe",
    "https://github.com/MikeKen-Ken/clash-verge-rev/releases/download/autobuild/RocketX-Windows-x64-setup.exe",
    { sha256: `SHA256:${sampleSha}`, size: 45_678_901 },
  );

  assert.equal(platforms["windows-x86_64"].sha256, sampleSha.toLowerCase());
  assert.equal(platforms["windows-x86_64"].size, 45_678_901);
  assert.equal(platforms.win64.sha256, sampleSha.toLowerCase());
  assert.equal(platforms.win64.size, 45_678_901);
});

test("fork-update gates mirror fallback on SHA-256 and invokes startAppUpdate", async () => {
  const startCalls = [];
  const browserCalls = [];
  const validSha =
    "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1";
  const officialWinUrl =
    "https://github.com/MikeKen-Ken/clash-verge-rev/releases/download/autobuild/RocketX-Windows-x64-setup.exe";
  const proxiedWinUrl = `https://gh-proxy.com/${officialWinUrl}`;

  const prevPlatform = globalThis.OS_PLATFORM;
  const prevArch = globalThis.OS_ARCH;
  globalThis.OS_PLATFORM = "win32";
  globalThis.OS_ARCH = "x64";

  try {
    const forkUpdate = createLoader({
      "@tauri-apps/api/app": {
        getVersion: async () => "2.4.6+ab.1215.ef82560",
      },
      "@tauri-apps/plugin-http": {
        fetch: async () => ({
          ok: true,
          status: 200,
          json: async () => ({
            version: "2.4.6+ab.1216.1122334",
            notes: "In-app update test",
            pub_date: "2026-12-16T02:00:00Z",
            platforms: {
              "windows-x86_64": {
                url: proxiedWinUrl,
                sha256: validSha,
                size: 52_428_800,
              },
            },
          }),
        }),
      },
      "@/services/cmds": {
        openWebUrl: async (url) => {
          browserCalls.push(url);
        },
        startAppUpdate: async (req) => {
          startCalls.push(req);
          return {
            taskId: 7,
            version: req.version,
            stage: "connecting",
            downloadedBytes: 0,
            totalBytes: req.expectedSize ?? null,
            percent: 0,
            error: null,
          };
        },
      },
      "@/services/update": {
        ensureSemver: (v) => v,
        extractSemver: (v) => v,
        shouldOfferForkUpdate: () => true,
      },
      "@root/package.json": { version: "2.4.6" },
    })("src/services/fork-update.ts");

    // Without SHA-256: mirror fallback must NOT be injected
    const unverified = forkUpdate.buildCandidateDownloadUrls(officialWinUrl);
    assert.deepEqual(Array.from(unverified.candidateUrls), [officialWinUrl]);

    // With SHA-256: unwraps official GitHub URL first, keeps mirror second
    const info = await forkUpdate.checkForkUpdate();
    assert.ok(info);
    assert.equal(info.downloadUrl, officialWinUrl);
    assert.equal(info.expectedSha256, validSha);
    assert.equal(info.expectedSize, 52_428_800);
    assert.deepEqual(Array.from(info.candidateUrls), [
      officialWinUrl,
      proxiedWinUrl,
    ]);

    const snap = await info.downloadAndInstall();
    assert.equal(snap.taskId, 7);
    assert.equal(startCalls.length, 1);
    assert.equal(browserCalls.length, 0);
    assert.deepEqual(JSON.parse(JSON.stringify(startCalls[0])), {
      version: "2.4.6+ab.1216.1122334",
      urls: [officialWinUrl, proxiedWinUrl],
      expectedSha256: validSha,
      expectedSize: 52_428_800,
    });

    await info.openInBrowser();
    assert.deepEqual(browserCalls, [officialWinUrl]);

    // Adversarial supply-chain checks:
    // 1. Foreign / attacker domain URLs must be rejected outright even with a valid SHA-256
    assert.throws(() =>
      forkUpdate.buildCandidateDownloadUrls(
        "https://evil.example.com/RocketX-Windows-x64-setup.exe",
        validSha,
      ),
    );
    assert.throws(() =>
      forkUpdate.buildCandidateDownloadUrls(
        "https://gh-proxy.com/https://github.com/attacker/repo/releases/download/v1/payload.exe",
        validSha,
      ),
    );

    // 2. Untrusted proxy manifest (trustedManifest=false) must NOT self-certify SHA-256 or unlock mirror execution
    const untrustedAsset = forkUpdate.resolvePlatformAssetForKeys(
      {
        "windows-x86_64": {
          url: proxiedWinUrl,
          sha256: validSha,
          size: 52_428_800,
        },
      },
      ["windows-x86_64"],
      false,
    );
    assert.ok(untrustedAsset);
    assert.equal(untrustedAsset.expectedSha256, undefined);
    assert.equal(untrustedAsset.expectedSize, undefined);
    assert.deepEqual(Array.from(untrustedAsset.candidateUrls), [
      officialWinUrl,
    ]);
  } finally {
    globalThis.OS_PLATFORM = prevPlatform;
    globalThis.OS_ARCH = prevArch;
  }
});

test("release-version appends CI run number and retry attempt for autobuild uniqueness", async () => {
  const { getAutobuildRunSuffix, formatAutobuildVersion } = await import(
    "./release-version.mjs"
  );

  assert.equal(getAutobuildRunSuffix({}), "");
  assert.equal(getAutobuildRunSuffix({ GITHUB_RUN_NUMBER: "abc" }), "");
  assert.equal(getAutobuildRunSuffix({ GITHUB_RUN_NUMBER: "412" }), ".412");
  assert.equal(
    getAutobuildRunSuffix({
      GITHUB_RUN_NUMBER: "412",
      GITHUB_RUN_ATTEMPT: "1",
    }),
    ".412",
  );
  assert.equal(
    getAutobuildRunSuffix({
      GITHUB_RUN_NUMBER: "412",
      GITHUB_RUN_ATTEMPT: "2",
    }),
    ".412.2",
  );
  assert.equal(
    formatAutobuildVersion("2.4.6", "1219", "7d12121", {}),
    "2.4.6+ab.1219.7d12121",
  );
  assert.equal(
    formatAutobuildVersion("2.4.6", "1219", "7d12121", {
      GITHUB_RUN_NUMBER: "412",
      GITHUB_RUN_ATTEMPT: "1",
    }),
    "2.4.6+ab.1219.7d12121.412",
  );
  assert.equal(
    formatAutobuildVersion("2.4.6", "1219", "7d12121", {
      GITHUB_RUN_NUMBER: "412",
      GITHUB_RUN_ATTEMPT: "2",
    }),
    "2.4.6+ab.1219.7d12121.412.2",
  );
});
