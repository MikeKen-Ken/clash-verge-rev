import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  buildRequestHeaders,
  computeRetryDelayMs,
  downloadFileWithFallback,
  isRepoScopedGitHubUrl,
} from "./prebuild-download.mjs";

function makeResponse({ ok = true, status = 200, body = Buffer.alloc(0) }) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
  return {
    ok,
    status,
    async arrayBuffer() {
      return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    },
  };
}

test("isRepoScopedGitHubUrl and buildRequestHeaders scope Authorization strictly to target repo", () => {
  const repo = "MikeKen-Ken/mihomo";
  const token = "secret-token";

  assert.equal(
    isRepoScopedGitHubUrl(
      "https://github.com/MikeKen-Ken/mihomo/releases/download/Prerelease-Alpha/version.txt",
      repo,
    ),
    true,
  );
  assert.equal(
    isRepoScopedGitHubUrl(
      "https://api.github.com/repos/MikeKen-Ken/mihomo/releases/tags/Prerelease-Alpha",
      repo,
    ),
    true,
  );

  for (const thirdPartyUrl of [
    "https://github.com/Speed7811/nsis-simple-service-plugin/releases/download/1.30/NSIS_Simple_Service_Plugin_1.30_Unicode.zip",
    "https://github.com/MetaCubeX/meta-rules-dat/releases/download/latest/country.mmdb",
    "https://nsis.sourceforge.io/mediawiki/images/e/ef/NSIS_Simple_Service_Plugin_Unicode_1.30.zip",
    "https://web.archive.org/web/20250510131505if_/https://nsis.sourceforge.io/mediawiki/images/e/ef/NSIS_Simple_Service_Plugin_Unicode_1.30.zip",
  ]) {
    assert.equal(isRepoScopedGitHubUrl(thirdPartyUrl, repo), false);
    const headers = buildRequestHeaders(thirdPartyUrl, { token, repo });
    assert.equal(headers.Authorization, undefined);
    assert.equal(headers["Content-Type"], undefined);
    assert.equal(headers["User-Agent"], "clash-verge-rev-prebuild");
  }

  const repoHeaders = buildRequestHeaders(
    "https://github.com/MikeKen-Ken/mihomo/releases/download/Prerelease-Alpha/a.zip",
    { token, repo },
  );
  assert.equal(repoHeaders.Authorization, "Bearer secret-token");
  assert.equal(repoHeaders["Content-Type"], undefined);
  assert.equal(repoHeaders["User-Agent"], "clash-verge-rev-prebuild");
});

test("downloadFileWithFallback falls back on 403, network error, and HTML challenge page", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "prebuild-dl-"));
  const outPath = path.join(tempDir, "plugin.zip");
  const validZip = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]);
  const expectedSha256 = createHash("sha256").update(validZip).digest("hex");

  try {
    const calls = [];
    const fetchImpl = async (url) => {
      calls.push(url);
      if (url.includes("403")) {
        return makeResponse({
          ok: false,
          status: 403,
          body: "Forbidden by Cloudflare",
        });
      }
      if (url.includes("network-err")) {
        throw new Error("ECONNRESET");
      }
      if (url.includes("html-challenge")) {
        return makeResponse({
          ok: true,
          status: 200,
          body: "<!DOCTYPE html><html><title>Just a moment...</title></html>",
        });
      }
      return makeResponse({ ok: true, status: 200, body: validZip });
    };

    await downloadFileWithFallback({
      urlCandidates: [
        "https://example.com/403.zip",
        "https://example.com/network-err.zip",
        "https://example.com/html-challenge.zip",
        "https://example.com/good.zip",
      ],
      outPath,
      fetchImpl,
      expectedSha256,
    });

    assert.equal(calls.length, 4);
    assert.deepEqual(await readFile(outPath), validZip);
    assert.deepEqual(await readdir(tempDir), ["plugin.zip"]);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("downloadFileWithFallback preserves existing outPath on validation failure and respects onNotFoundFallback", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "prebuild-fail-"));
  const outPath = path.join(tempDir, "app.exe");
  const originalContent = Buffer.from([0x4d, 0x5a, 0x90, 0x00]);

  try {
    await writeFile(outPath, originalContent);

    await assert.rejects(
      downloadFileWithFallback({
        urlCandidates: [
          "https://example.com/bad-empty.exe",
          "https://example.com/bad-magic.exe",
          "https://example.com/bad-404.exe",
        ],
        outPath,
        fetchImpl: async (url) => {
          if (url.includes("bad-empty")) {
            return makeResponse({ ok: true, status: 200, body: Buffer.alloc(0) });
          }
          if (url.includes("bad-magic")) {
            return makeResponse({
              ok: true,
              status: 200,
              body: Buffer.from("NOT_PE_BINARY"),
            });
          }
          return makeResponse({ ok: false, status: 404, body: "Not Found" });
        },
      }),
      /Failed to download .*404/,
    );

    assert.deepEqual(await readFile(outPath), originalContent);
    assert.deepEqual(await readdir(tempDir), ["app.exe"]);

    let fallbackCalledWith = "";
    await downloadFileWithFallback({
      urlCandidates: ["https://example.com/missing.gz"],
      outPath: path.join(tempDir, "missing.gz"),
      fetchImpl: async () =>
        makeResponse({ ok: false, status: 404, body: "Not Found" }),
      onNotFoundFallback: async (url) => {
        fallbackCalledWith = url;
      },
    });
    assert.equal(fallbackCalledWith, "https://example.com/missing.gz");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("downloadFileWithFallback rejects invalid .gz magic and sha256 mismatch without creating outPath", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "prebuild-magic-"));
  const gzPath = path.join(tempDir, "core.gz");
  const zipPath = path.join(tempDir, "plugin.zip");

  try {
    await assert.rejects(
      downloadFileWithFallback({
        urlCandidates: ["https://example.com/core.gz"],
        outPath: gzPath,
        fetchImpl: async () =>
          makeResponse({
            ok: true,
            status: 200,
            body: Buffer.from("plain-text"),
          }),
      }),
      /not a valid gzip/,
    );

    await assert.rejects(
      downloadFileWithFallback({
        urlCandidates: ["https://example.com/plugin.zip"],
        outPath: zipPath,
        expectedSha256: "0".repeat(64),
        fetchImpl: async () =>
          makeResponse({
            ok: true,
            status: 200,
            body: Buffer.from([0x50, 0x4b, 0x03, 0x04]),
          }),
      }),
      /SHA-256 mismatch/,
    );

    assert.deepEqual(await readdir(tempDir), []);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("computeRetryDelayMs handles fixed and linear backoff schedules", () => {
  assert.equal(computeRetryDelayMs({ retryDelayMs: 15000 }, 0), 15000);
  assert.equal(computeRetryDelayMs({ retryDelayMs: 15000 }, 3), 15000);
  assert.equal(
    computeRetryDelayMs({ retryDelayMs: 3000, retryBackoff: "linear" }, 0),
    3000,
  );
  assert.equal(
    computeRetryDelayMs({ retryDelayMs: 3000, retryBackoff: "linear" }, 1),
    6000,
  );
  assert.equal(
    computeRetryDelayMs({ retryDelayMs: 3000, retryBackoff: "linear" }, 2),
    9000,
  );
  assert.equal(
    computeRetryDelayMs({ retryDelayMs: 3000, retryBackoff: "linear" }, 3),
    12000,
  );
  assert.equal(computeRetryDelayMs({}, 0), 0);
});
