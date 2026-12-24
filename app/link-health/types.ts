/**
 * Status vocabulary for link health.
 *
 * Deliberately small. Every value below is a statement about *the link*, and
 * only `invalid_link` is ever allowed to become a public verdict — and only
 * after two consecutive failing runs.
 */
export type CheckStatus =
  | "valid"
  | "invalid_link"
  | "invalid_format"
  | "rate_limited"
  | "blocked"
  | "network_error";

/** What a probe can conclude. `non_zoom` is never a health verdict. */
export type ProbeStatus = CheckStatus | "non_zoom" | "invalid_format";

/** Zoom gave no answer this time (refused, unreadable, unreachable): retried, never a verdict. */
export const NO_ANSWER: ReadonlySet<string> = new Set([
  "rate_limited",
  "blocked",
  "network_error",
]);

/**
 * Why a link got the answer it got (measured against Zoom 2026-12-20..23).
 * invalid_link: not_found (Zoom 3001), meeting_ended (registration closed, every
 *   session over), host_inactive (Zoom 1001), address_not_found (the link's own
 *   web address does not exist while zoom.us does).
 * valid: pre_join, host_disclaimer, sign_in_required, app_only.
 * warning, "maybe invalid", for a person to look at; never valid or invalid:
 *   external_meeting, registration_open.
 */
export type OutcomeKind =
  | "not_found"
  | "meeting_ended"
  | "host_inactive"
  | "address_not_found"
  | "pre_join"
  | "host_disclaimer"
  | "sign_in_required"
  | "app_only"
  | "host_busy"
  | "passcode_required"
  | "registration_open"
  | "external_meeting";

/** Answers shown as an orange "maybe invalid" warning. Stored as status `blocked`. */
export const WARNING_KINDS: ReadonlySet<string> = new Set([
  "external_meeting",
  "registration_open",
]);

export function isWarning(kind: string | null | undefined): boolean {
  return !!kind && WARNING_KINDS.has(kind);
}

/** No answer this time, and not a 🟠 page a person should look at. */
export function noAnswer(outcome: {
  status: string;
  kind?: string | null;
}): boolean {
  return NO_ANSWER.has(outcome.status) && !isWarning(outcome.kind);
}

export function isVerdict(status: ProbeStatus | null | undefined): boolean {
  return status === "valid" || status === "invalid_link";
}

/**
 * JSON-safe projections for the admin surface. Dates cross the Remix loader
 * boundary as ISO strings, so components never have to guess whether they hold
 * a Date or a string.
 */
export interface LinkHealthView {
  id: string;
  meetingID: string;
  url: string;
  status: string;
  reason: string | null;
  kind: string | null;
  lastCheckedAt: string | null;
  confirmedInvalidAt: string | null;
  consecutiveFailures: number;
  nextCheckAt: string | null;
  /** Set while a "Check now" request waits for its answer. */
  requestedAt: string | null;
}

/** Whether a "Check now" answer is coming, for the meeting screen. */
export interface CheckerView {
  /** An always-on checker (`probe-worker --serve`) is running. */
  running: boolean;
  /** When Zoom's cooldown allows the waiting request (ISO), if one is waiting. */
  expectedAt: string | null;
}

export interface LinkHealthEventView {
  id: string;
  checkedAt: string;
  status: string;
  reason: string | null;
  kind: string | null;
  confirmed: boolean;
}

/** Server-side row: the check plus enough meeting context to act on it. */
export interface LinkHealthQueueRow extends LinkHealthView {
  category: "confirmed" | "pending" | "warning" | "trouble";
  meeting: {
    id: string;
    name: string;
    archived: boolean;
    group: { id: string; name: string } | null;
  } | null;
}
