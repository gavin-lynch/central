import type { CheckStatus } from "./types";

export interface ZoomParseResult {
  isZoomUrl: boolean;
  hostname: string | null;
  extractedMeetingId: string | null;
  hasValidZoomFormatOrId: boolean;
  normalizedUrl: string;
  parseReason: string;
}

const ZOOM_HOST_REGEX = /(^|\.)zoom\.us$/i;
const MEETING_ID_REGEX = /^\d{9,11}$/;

export function parseAndValidateZoomUrl(rawInput: string): ZoomParseResult {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    return {
      isZoomUrl: false,
      hostname: null,
      extractedMeetingId: null,
      hasValidZoomFormatOrId: false,
      normalizedUrl: trimmed,
      parseReason: "Empty URL",
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      isZoomUrl: false,
      hostname: null,
      extractedMeetingId: null,
      hasValidZoomFormatOrId: false,
      normalizedUrl: trimmed,
      parseReason: "Malformed URL syntax",
    };
  }

  const hostname = parsed.hostname.toLowerCase();
  const isZoomHost = ZOOM_HOST_REGEX.test(hostname);

  if (!isZoomHost) {
    return {
      isZoomUrl: false,
      hostname,
      extractedMeetingId: null,
      hasValidZoomFormatOrId: false,
      normalizedUrl: parsed.toString(),
      parseReason: `Non-Zoom domain (${hostname})`,
    };
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return {
      isZoomUrl: true,
      hostname,
      extractedMeetingId: null,
      hasValidZoomFormatOrId: false,
      normalizedUrl: parsed.toString(),
      parseReason: `Unsupported protocol (${parsed.protocol})`,
    };
  }

  const pathSegments = parsed.pathname.split("/").filter(Boolean);
  // Zoom accepts `/J/` as readily as `/j/`, and groups paste both.
  const firstSegment = (pathSegments[0] ?? "").toLowerCase();
  let extractedMeetingId: string | null = null;

  if (
    pathSegments.length >= 2 &&
    ["j", "s", "w", "wc", "meeting"].includes(firstSegment)
  ) {
    // Copy-paste is messy: ids arrive as "851 2960 3303" or "851-2960-3303".
    // Decode first — `pathname` keeps `%20` literally, and stripping every
    // non-digit would splice its "20" into the meeting id — then drop only the
    // separators a human might have used.
    const candidate = decodeURIComponent(pathSegments[1]).replace(
      /[\s_\-.]/g,
      "",
    );
    if (MEETING_ID_REGEX.test(candidate)) {
      extractedMeetingId = candidate;
    }
  } else if (
    pathSegments.length >= 1 &&
    MEETING_ID_REGEX.test(pathSegments[0])
  ) {
    extractedMeetingId = pathSegments[0];
  }

  if (!extractedMeetingId) {
    const queryId = (
      parsed.searchParams.get("confno") ||
      parsed.searchParams.get("id") ||
      ""
    ).replace(/[^\d]/g, "");
    if (MEETING_ID_REGEX.test(queryId)) {
      extractedMeetingId = queryId;
    }
  }

  const normalizedUrl = parsed.toString();

  if (!extractedMeetingId) {
    return {
      isZoomUrl: true,
      hostname,
      extractedMeetingId: null,
      hasValidZoomFormatOrId: false,
      normalizedUrl,
      parseReason: "Zoom URL missing valid 9-11 digit meeting ID",
    };
  }

  return {
    isZoomUrl: true,
    hostname,
    extractedMeetingId,
    hasValidZoomFormatOrId: true,
    normalizedUrl,
    parseReason: "Valid Zoom URL & meeting ID format",
  };
}

export interface ZoomJoinApiResponse {
  status: boolean;
  errorCode?: number;
  errorMessage?: string;
  result?: unknown;
}

/**
 * Classify the JSON response from Zoom's web-client join API:
 *   POST {origin}/wc/{meetingId}/join  (Content-Type: application/json, body {"action":"join"})
 *
 * This endpoint is what Zoom's own web join page calls; it returns a clean
 * verdict without loading the SPA, joining the meeting, or launching any
 * client. Empirically verified 2026-12-17 against links reported invalid by a
 * meeting directory: invalid links return
 *   {"status":false,"errorCode":3001,"errorMessage":"This meeting link is invalid"}
 *
 * Code meanings follow Zoom's official Meeting SDK error reference. The single
 * most important rule: ONLY 3001 / 3610 ("meeting does not exist") may mark a
 * link invalid. 3004 in particular means WRONG MEETING PASSWORD — the meeting
 * exists — and unknown codes are treated as unverified, never as invalid.
 */
export function classifyZoomJoinApiResponse(params: {
  httpStatus: number;
  payload: string;
}): { status: CheckStatus; reason: string } {
  const { httpStatus, payload } = params;

  let json: ZoomJoinApiResponse | null = null;
  try {
    json = JSON.parse(payload) as ZoomJoinApiResponse;
  } catch {
    // Non-JSON (e.g. throttle page or HTML error) — fall back to HTTP signals.
    const lower = payload.toLowerCase();
    if (
      lower.includes("you are being rate limited") ||
      lower.includes("too many requests")
    ) {
      return {
        status: "rate_limited",
        reason: "Join API returned HTML rate-limit page",
      };
    }
    if (httpStatus === 429) {
      return { status: "rate_limited", reason: "Join API HTTP 429" };
    }
    if (httpStatus === 403) {
      return {
        status: "rate_limited",
        reason: "Join API HTTP 403 (throttle/WAF)",
      };
    }
    return {
      status: "network_error",
      reason: `Join API non-JSON response (HTTP ${httpStatus})`,
    };
  }

  if (json && json.status === true) {
    return { status: "valid", reason: "Meeting exists (join API status=true)" };
  }

  const code = json?.errorCode;
  const msg = json?.errorMessage || "Join API reported failure";

  // --- Transient / throttle-ish: never a verdict, retry later. -------------
  // 9503 and 9505 are undocumented codes from the same web-client endpoint, and
  // both answer with an empty `errorMessage: "error"` that says nothing about
  // the meeting. Observed 2026-12-20: 9505 was returned for *every* id at once,
  // including one that cannot exist, so it is a session/client-level refusal
  // (throttle or anti-abuse), not a property of the link. 1003 = generic hiccup.
  if (code === 9505 || code === 9503 || code === 1003 || httpStatus >= 500) {
    return {
      status: "rate_limited",
      reason: `Join API transient error (code ${code ?? "?"})`,
    };
  }

  // --- Genuinely absent meeting: the ONLY codes that justify "invalid". ----
  // Per Zoom's Meeting SDK error reference:
  //   3001 ERROR_NOT_EXIST, 3610 MEETING_NOT_EXIST_ALT.
  if (code === 3001 || code === 3610) {
    return {
      status: "invalid_link",
      reason: json?.errorMessage || "This meeting link is invalid",
    };
  }

  // --- Meeting exists, we simply couldn't complete the join. ---------------
  // Every code below requires a live meeting to be returned, so the link is
  // healthy even though *we* didn't get in:
  //   3003 not host · 3004 wrong/absent passcode · 3005 already in a meeting
  //   3008 not started · 3009 removed · 3603/3608/3611 web-join restricted
  //   3620 email blocked · 1010/1011/2011/2032 passcode / waiting-room
  if (
    code === 3003 ||
    code === 3004 ||
    code === 3005 ||
    code === 3008 ||
    code === 3009 ||
    code === 3051 || // "Sign in to join" — meeting exists, auth required
    code === 1010 ||
    code === 1011 ||
    code === 2011 ||
    code === 2032 ||
    code === 3603 ||
    code === 3608 ||
    code === 3611 ||
    code === 3620 ||
    /passcode|password|waiting|register|host has not|not started|not host|web.?client|browser|sign in/i.test(
      msg,
    )
  ) {
    return { status: "valid", reason: `Meeting exists (code ${code}: ${msg})` };
  }

  // --- Anything unrecognised is NOT evidence of a dead link. ---------------
  // We must never accuse a representative on an unknown code. Treat it like a
  // throttle: record it, defer, and leave the invalidation streak untouched so
  // a two-run confirmation can never be reached from unrecognised responses.
  return {
    status: "blocked",
    reason: `Join API unrecognised code ${code ?? "?"}: ${msg} (treated as unverified)`,
  };
}
