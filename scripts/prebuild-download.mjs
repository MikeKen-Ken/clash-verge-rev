import { createHash } from "crypto";
import fsp from "fs/promises";
import path from "path";

const HTML_SNIFF_RE = /^(?:<!doctype\s+html\b|<html\b|<head\b|<title\b)/i;

/**
 * Checks whether a URL targets the specified GitHub repository (`owner/repo`)
 * via github.com or api.github.com so repo-scoped tokens are not leaked elsewhere.
 */
export function isRepoScopedGitHubUrl(url, repo) {
  if (!url || !repo) return false;
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    const pathname = parsed.pathname.toLowerCase();
    const repoLower = repo.toLowerCase();
    if (host === "github.com") {
      return pathname.startsWith(`/${repoLower}/`);
    }
    if (host === "api.github.com") {
      return pathname.startsWith(`/repos/${repoLower}/`);
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Builds GET request headers without bogus Content-Type and attaches Authorization
 * only when the URL belongs to the configured GitHub repository.
 */
export function buildRequestHeaders(
  url,
  {
    token = "",
    repo = "",
    accept = "*/*",
    userAgent = "clash-verge-rev-prebuild",
  } = {},
) {
  const headers = {
    Accept: accept,
    "User-Agent": userAgent,
  };
  if (token && repo && isRepoScopedGitHubUrl(url, repo)) {
    headers.Authorization = `Bearer ${token}`;
  }
  return headers;
}

function getEffectiveLowerExtension(url, fileName) {
  let target = (fileName || "").trim();
  if (!target && url) {
    try {
      target = new URL(url).pathname;
    } catch {
      target = url.split("?")[0].split("#")[0];
    }
  }
  return path.extname(target.toLowerCase());
}

/**
 * Validates downloaded binary content (non-empty, non-HTML error/challenge pages,
 * format magic bytes, and optional SHA-256 digest) before touching target files.
 */
export function validateDownloadedBuffer(
  buf,
  { url = "", fileName = "", expectedSha256 = "" } = {},
) {
  if (!buf || buf.length === 0) {
    throw new Error(`Downloaded content for ${url || fileName} is empty.`);
  }

  const ext = getEffectiveLowerExtension(url, fileName);
  if (ext !== ".html" && ext !== ".htm") {
    const headSnippet = buf
      .subarray(0, 256)
      .toString("utf-8")
      .replace(/^\uFEFF/, "")
      .trimStart();
    if (HTML_SNIFF_RE.test(headSnippet)) {
      throw new Error(
        `Downloaded content looks like an HTML error/challenge page for ${url || fileName}.`,
      );
    }
  }

  if (ext === ".gz" || ext === ".tgz") {
    if (!(buf[0] === 0x1f && buf[1] === 0x8b)) {
      throw new Error(
        `Downloaded file for ${url || fileName} is not a valid gzip (magic mismatch).`,
      );
    }
  } else if (ext === ".zip") {
    if (!(buf[0] === 0x50 && buf[1] === 0x4b)) {
      throw new Error(
        `Downloaded file for ${url || fileName} is not a valid zip (magic mismatch).`,
      );
    }
  } else if (ext === ".exe" || ext === ".dll") {
    if (!(buf[0] === 0x4d && buf[1] === 0x5a)) {
      throw new Error(
        `Downloaded file for ${url || fileName} is not a valid PE binary (magic mismatch).`,
      );
    }
  }

  if (expectedSha256) {
    const actualSha256 = createHash("sha256").update(buf).digest("hex");
    const expectedLower = expectedSha256.toLowerCase();
    if (actualSha256 !== expectedLower) {
      throw new Error(
        `SHA-256 mismatch for ${url || fileName}: expected ${expectedLower}, got ${actualSha256}`,
      );
    }
  }
}

/**
 * Computes retry delay in milliseconds for a task attempt.
 */
export function computeRetryDelayMs(task, attemptIndex) {
  const base = Number(task?.retryDelayMs) || 0;
  if (base <= 0) return 0;
  if (task?.retryBackoff === "linear") {
    return base * (attemptIndex + 1);
  }
  return base;
}

/**
 * Downloads a file by trying candidate URLs in order, validating content, and
 * writing atomically via a temporary file so failed attempts never corrupt outPath.
 */
export async function downloadFileWithFallback({
  urlCandidates,
  outPath,
  fetchImpl,
  createOptions,
  onNotFoundFallback,
  expectedSha256 = "",
  fileName = "",
  timeoutMs = 60_000,
  logSuccess,
  logDebug,
}) {
  const candidates = (urlCandidates || []).filter(Boolean);
  if (candidates.length === 0) {
    throw new Error("No download URL candidates provided.");
  }

  let lastError;
  for (const candidateUrl of candidates) {
    try {
      const baseOptions = createOptions ? createOptions(candidateUrl) : {};
      const response = await fetchImpl(candidateUrl, {
        ...baseOptions,
        method: "GET",
        signal: timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined,
      });

      if (!response.ok) {
        await response.arrayBuffer().catch(() => undefined);
        if (
          response.status === 404 &&
          typeof onNotFoundFallback === "function"
        ) {
          await onNotFoundFallback(candidateUrl);
          return;
        }
        throw new Error(
          `Failed to download ${candidateUrl}: status ${response.status}`,
        );
      }

      const buf = Buffer.from(await response.arrayBuffer());
      validateDownloadedBuffer(buf, {
        url: candidateUrl,
        fileName,
        expectedSha256,
      });

      const dir = path.dirname(outPath);
      await fsp.mkdir(dir, { recursive: true });
      const tmpPath = `${outPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
      try {
        await fsp.writeFile(tmpPath, buf);
        await fsp.rename(tmpPath, outPath);
      } catch (writeErr) {
        await fsp.rm(tmpPath, { force: true }).catch(() => {});
        throw writeErr;
      }

      logSuccess?.(`download finished: ${candidateUrl}`);
      return;
    } catch (err) {
      lastError = err;
      logDebug?.(`download candidate failed (${candidateUrl}): ${err.message}`);
    }
  }

  throw lastError || new Error(`Failed to download ${candidates[0]}`);
}
