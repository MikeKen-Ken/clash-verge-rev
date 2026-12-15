import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";

import { fillFromAsset, makePlatforms } from "./autobuild-update-json.mjs";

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
});

test("resolvePlatformKeysForTarget uses compiled arch on macOS and refuses cross-arch fallback", () => {
  const { resolvePlatformKeysForTarget } = createLoader({
    "@tauri-apps/api/app": { getVersion: async () => "2.4.6" },
    "@tauri-apps/plugin-http": { fetch: async () => ({ ok: false, status: 500 }) },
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
      resolvePlatformKeysForTarget("darwin", "arm64", frozenAppleSiliconWkWebViewUa),
    ),
    ["darwin-aarch64", "darwin-arm64", "darwin"],
  );
  assert.deepEqual(
    Array.from(
      resolvePlatformKeysForTarget("darwin", "x64", frozenAppleSiliconWkWebViewUa),
    ),
    ["darwin-x86_64", "darwin-intel"],
  );
  assert.deepEqual(
    Array.from(resolvePlatformKeysForTarget("win32", "x64", "")),
    ["windows-x86_64", "win64", "windows-x86", "windows-i686"],
  );
});
