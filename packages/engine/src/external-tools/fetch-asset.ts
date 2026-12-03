import { createHash } from "node:crypto";
import { open, rm } from "node:fs/promises";
import { ALLOWED_DOWNLOAD_HOSTS } from "./manifest.js";

export type DownloadFailure = "downloadFailed" | "checksum";

export type DownloadResult =
  | { ok: true; bytes: number }
  | { ok: false; reason: DownloadFailure; message: string };

export interface DownloadOpts {
  fetch?: typeof fetch;
  /** The manager's own signal: never a `ward` call signal. */
  signal?: AbortSignal;
  onBytes?: (bytes: number, total: number) => void;
  now?: () => number;
  /** Stall timeout in ms (default 60_000). */
  stallTimeoutMs?: number;
  /** Total ceiling in ms (default 30 minutes). */
  totalTimeoutMs?: number;
}

const MAX_HOPS = 5;
const STALL_TIMEOUT_MS = 60_000;
const TOTAL_TIMEOUT_MS = 30 * 60_000;
const OVERHEAD_BYTES = 1024 * 1024;

function hostOf(url: string): string {
  return new URL(url).hostname.toLowerCase();
}

/**
 * Download `url` into `partPath`, checking size and SHA-256 against
 * `asset`. HTTPS only, GET only, no token, cookie or `HADES_*` value; only
 * the `user-agent: hades` and `accept: application/octet-stream` headers.
 * Redirects (301, 302, 303, 307, 308) are followed manually, at most 5 hops,
 * only to hosts in `ALLOWED_DOWNLOAD_HOSTS` (or the mirror's origin only
 * when `mirrorOrigin` is set). The `.part` file is deleted on any failure.
 */
export async function downloadAsset(
  url: string,
  asset: { size: number; sha256: string },
  partPath: string,
  opts: DownloadOpts & { allowedHosts?: readonly string[]; mirrorOrigin?: string } = {},
): Promise<DownloadResult> {
  const doFetch = opts.fetch ?? globalThis.fetch;
  const now = opts.now ?? Date.now;
  const stallTimeoutMs = opts.stallTimeoutMs ?? STALL_TIMEOUT_MS;
  const totalTimeoutMs = opts.totalTimeoutMs ?? TOTAL_TIMEOUT_MS;
  const allowed = opts.mirrorOrigin !== undefined ? [opts.mirrorOrigin.toLowerCase()] : (opts.allowedHosts ?? ALLOWED_DOWNLOAD_HOSTS);

  // The total deadline starts before the first request and covers redirects
  // plus the body. Its abort is combined with the caller's signal so neither
  // cancellation source is dropped; the timer is cleared when done.
  const startMs = now();
  const deadlineMs = startMs + totalTimeoutMs;
  const totalController = new AbortController();
  const totalTimer = setTimeout(() => totalController.abort(), totalTimeoutMs);
  const fetchSignal = (): AbortSignal => {
    if (opts.signal === undefined) return totalController.signal;
    if (typeof AbortSignal.any === "function") {
      return AbortSignal.any([opts.signal, totalController.signal]);
    }
    const combined = new AbortController();
    if (opts.signal.aborted || totalController.signal.aborted) combined.abort();
    else {
      opts.signal.addEventListener("abort", () => combined.abort(), { once: true });
      totalController.signal.addEventListener("abort", () => combined.abort(), { once: true });
    }
    return combined.signal;
  };

  const fail = async (reason: DownloadFailure, message: string): Promise<DownloadResult> => {
    clearTimeout(totalTimer);
    await rm(partPath, { force: true }).catch(() => undefined);
    return { ok: false, reason, message };
  };

  let current = url;
  // The initial URL must be https: too (mirror validation guarantees it, but check anyway).
  try {
    if (new URL(current).protocol !== "https:") {
      return fail("downloadFailed", `refused download from ${new URL(current).protocol}//${hostOf(current)}`);
    }
  } catch {
    return fail("downloadFailed", "refused download from an invalid URL");
  }

  let response: Response | undefined;
  for (let hop = 0; ; hop++) {
    let res: Response;
    try {
      res = await doFetch(current, {
        redirect: "manual",
        signal: fetchSignal(),
        headers: { "user-agent": "hades", accept: "application/octet-stream" },
      });
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") {
        if (opts.signal?.aborted) return fail("downloadFailed", "the download was aborted");
        if (totalController.signal.aborted || now() >= deadlineMs) {
          return fail("downloadFailed", "the download took too long");
        }
        return fail("downloadFailed", "the download was aborted");
      }
      return fail("downloadFailed", `could not download the Scanner: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (res.status === 301 || res.status === 302 || res.status === 303 || res.status === 307 || res.status === 308) {
      if (hop >= MAX_HOPS) {
        try {
          await res.body?.cancel().catch(() => undefined);
        } catch {
          // ignore
        }
        return fail("downloadFailed", "too many redirects while downloading the Scanner");
      }
      const location = res.headers.get("location");
      try {
        await res.body?.cancel().catch(() => undefined);
      } catch {
        // ignore
      }
      if (location === null) return fail("downloadFailed", "the download redirected without a location");
      let next: URL;
      try {
        next = new URL(location, current);
      } catch {
        return fail("downloadFailed", "the download redirected to an invalid URL");
      }
      if (next.protocol !== "https:") {
        return fail("downloadFailed", `redirect to a host that is not allowed: ${next.hostname}`);
      }
      if (!allowed.includes(next.hostname.toLowerCase())) {
        return fail("downloadFailed", `redirect to a host that is not allowed: ${next.hostname}`);
      }
      current = next.toString();
      continue;
    }
    response = res;
    break;
  }

  const res = response!;
  if (res.status !== 200) {
    try {
      await res.body?.cancel().catch(() => undefined);
    } catch {
      // ignore
    }
    return fail("downloadFailed", `the download failed with status ${res.status}`);
  }
  const contentLength = res.headers.get("content-length");
  if (contentLength !== null && contentLength.trim() !== "") {
    const claimed = Number(contentLength);
    if (!Number.isSafeInteger(claimed) || claimed !== asset.size) {
      try {
        await res.body?.cancel().catch(() => undefined);
      } catch {
        // ignore
      }
      return fail("downloadFailed", `the download size ${contentLength} does not match the expected ${asset.size}`);
    }
  }

  const hash = createHash("sha256");
  let handle;
  try {
    handle = await open(partPath, "w");
  } catch (error) {
    return fail("downloadFailed", `could not write the download: ${error instanceof Error ? error.message : String(error)}`);
  }

  const deadline = deadlineMs;
  let lastProgress = 0;
  let bytes = 0;
  try {
    if (res.body === null) {
      await handle.close().catch(() => undefined);
      return fail("downloadFailed", "the download had no body");
    }
    const reader = res.body.getReader();
    try {
      for (;;) {
        if (opts.signal?.aborted || totalController.signal.aborted) {
          await reader.cancel().catch(() => undefined);
          await handle.close().catch(() => undefined);
          if (!opts.signal?.aborted && (totalController.signal.aborted || now() >= deadlineMs)) {
            return fail("downloadFailed", "the download took too long");
          }
          return fail("downloadFailed", "the download was aborted");
        }
        const remaining = deadline - now();
        if (remaining <= 0) {
          await reader.cancel().catch(() => undefined);
          await handle.close().catch(() => undefined);
          return fail("downloadFailed", "the download took too long");
        }
        let next: ReadableStreamReadResult<Uint8Array>;
        try {
          next = await Promise.race([
            reader.read(),
            new Promise<never>((_, reject) =>
              setTimeout(() => reject(new Error("stall")), Math.min(stallTimeoutMs, remaining)),
            ),
          ]);
        } catch (error) {
          await reader.cancel().catch(() => undefined);
          await handle.close().catch(() => undefined);
          if (error instanceof Error && error.message === "stall") {
            return fail("downloadFailed", "the download stalled");
          }
          throw error;
        }
        if (next.done) break;
        const chunk = next.value;
        if (bytes + chunk.length > asset.size + OVERHEAD_BYTES) {
          await reader.cancel().catch(() => undefined);
          await handle.close().catch(() => undefined);
          return fail("downloadFailed", `the download is larger than the expected ${asset.size} bytes`);
        }
        hash.update(chunk);
        let offset = 0;
        while (offset < chunk.length) {
          const { bytesWritten } = await handle.write(chunk, offset, chunk.length - offset);
          if (bytesWritten === 0) {
            await reader.cancel().catch(() => undefined);
            await handle.close().catch(() => undefined);
            return fail("downloadFailed", "could not write the download");
          }
          offset += bytesWritten;
        }
        bytes += chunk.length;
        const t = now();
        if (opts.onBytes !== undefined && t - lastProgress >= 1000) {
          lastProgress = t;
          try {
            opts.onBytes(bytes, asset.size);
          } catch {
            // progress listeners never fail the download
          }
        }
      }
    } finally {
      reader.releaseLock();
    }
  } catch (error) {
    await handle.close().catch(() => undefined);
    if (error instanceof Error && error.name === "AbortError") {
      return fail("downloadFailed", "the download was aborted");
    }
    return fail("downloadFailed", `could not download the Scanner: ${error instanceof Error ? error.message : String(error)}`);
  }
  await handle.close().catch(() => undefined);

  if (bytes !== asset.size) {
    return fail("downloadFailed", `the download size ${bytes} does not match the expected ${asset.size}`);
  }
  const digest = hash.digest("hex");
  if (digest !== asset.sha256.toLowerCase()) {
    return fail("checksum", "the checksum did not match and nothing was kept");
  }
  // Final progress report.
  try {
    opts.onBytes?.(bytes, asset.size);
  } catch {
    // ignore
  }
  clearTimeout(totalTimer);
  return { ok: true, bytes };
}
