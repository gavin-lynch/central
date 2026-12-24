import { DEFAULT_UA, renderProbe } from "./render.server";
import {
  classifyZoomJoinApiResponse,
  parseAndValidateZoomUrl,
} from "./zoomClassifier";
import type { OutcomeKind, ProbeStatus } from "./types";

export interface ProbeOutcome {
  status: ProbeStatus;
  reason: string;
  httpStatus: number | null;
  durationMs: number;
  /** Which kind of valid / invalid / maybe-invalid answer (see OutcomeKind). */
  kind?: OutcomeKind;
  /**
   * Set when nothing was sent (Zoom was never asked): our daily cap; no room left in the ledger once the
   * lock was held (another checker spent it); or another checker held the lock.
   */
  notSentWhy?: "cap" | "no_room" | "lock_busy";
  /** What the browser saw, for the load log (`loadLog.ts`). Never shown to users. */
  diag?: LoadDiag;
}

/** Facts about one page load that may explain a bot check. */
export interface LoadDiag {
  /** The page actually loaded (the web-client join page, not the link itself). */
  loadedUrl?: string;
  title?: string;
  finalUrl?: string | null;
  /** Which browser (one per batch unless kept open), when it opened, and how many pages it had loaded, this one included. */
  sessionId?: string;
  sessionStartedAt?: number;
  sessionLoads?: number;
  /** Outgoing route (`direct` or the proxy server; never its login). */
  route?: string;
  /** Screenshot and HTML saved for a page without an answer (`PROBE_CAPTURE_DIR`). */
  capture?: { png: string; html: string };
}

export type ProbeMethod = "render" | "api";

/**
 * How links are checked. `render` (the default) loads the page in a browser and
 * reads it, which is what was measured against Zoom. `api` is
 * the old direct POST, kept only as an explicit opt-in (`PROBE_METHOD=api`):
 * It was turned off on 2026-12-20 after Zoom answered 9503/9505 for links that
 * were alive.
 */
export function probeMethod(raw = process.env.PROBE_METHOD): ProbeMethod {
  return raw === "api" ? "api" : "render";
}

/** One probe with the configured method. */
export function probeLink(
  url: string,
  options: {
    timeoutMs?: number;
    userAgent?: string;
    method?: ProbeMethod;
    route?: string;
  } = {},
): Promise<ProbeOutcome> {
  return (options.method ?? probeMethod()) === "api"
    ? apiProbe(url, options)
    : renderProbe(url, { timeoutMs: options.timeoutMs, route: options.route });
}

const DEFAULT_TIMEOUT_MS = 15000;

/**
 * The direct join-API POST (opt-in only, see `probeMethod`). Exactly one
 * request, no retries; other links are not probed and return `non_zoom`.
 */
export async function apiProbe(
  url: string,
  options: { timeoutMs?: number; userAgent?: string } = {},
): Promise<ProbeOutcome> {
  const started = Date.now();
  const finish = (o: Omit<ProbeOutcome, "durationMs">): ProbeOutcome => ({
    ...o,
    durationMs: Date.now() - started,
  });
  const parsed = parseAndValidateZoomUrl(url);
  if (!parsed.isZoomUrl)
    return finish({
      status: "non_zoom",
      reason: parsed.parseReason,
      httpStatus: null,
    });
  if (
    !parsed.hasValidZoomFormatOrId ||
    !parsed.extractedMeetingId ||
    !parsed.hostname
  ) {
    return finish({
      status: "invalid_format",
      reason: parsed.parseReason,
      httpStatus: null,
    });
  }

  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  );

  try {
    const origin = `https://${parsed.hostname}`;
    const joinUrl = `${origin}/wc/${parsed.extractedMeetingId}/join`;

    // NOTE: deliberately do NOT forward the meeting passcode (`pwd`).
    // Zoom's join API returns errorCode 9503 whenever an encoded passcode is
    // supplied, which masks the real verdict. Without it we get a clean
    // 3001 (meeting does not exist) vs 3004 (wrong/absent passcode => exists),
    // which is all the health check needs. See zoomClassifier for the mapping.
    const response = await fetch(joinUrl, {
      method: "POST",
      redirect: "follow",
      signal: controller.signal,
      headers: {
        "User-Agent": options.userAgent ?? DEFAULT_UA,
        "Content-Type": "application/json",
        Accept: "application/json",
        "Accept-Language": "en-US,en;q=0.9",
        Origin: origin,
        Referer: parsed.normalizedUrl,
      },
      body: JSON.stringify({ action: "join" }),
    });

    const payload = (await response.text()).slice(0, 100_000);
    const { status, reason } = classifyZoomJoinApiResponse({
      httpStatus: response.status,
      payload,
    });
    return finish({ status, reason, httpStatus: response.status });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return finish({
      status: "network_error",
      reason: `Request error: ${message}`,
      httpStatus: null,
    });
  } finally {
    clearTimeout(timer);
  }
}

/** Probe identity used for deduplication: origin + path, ignoring query/fragment. */
export function probeKey(url: string): string {
  const parsed = parseAndValidateZoomUrl(url);
  if (!parsed.isZoomUrl) return `nonzoom:${url.trim()}`;
  try {
    const u = new URL(parsed.normalizedUrl);
    return `zoom:${u.host.toLowerCase()}${u.pathname.replace(/\/+$/, "")}`;
  } catch {
    return `invalid:${url.trim()}`;
  }
}
