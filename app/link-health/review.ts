/**
 * A person's answer to a 🟠 "maybe invalid" page (an external meeting, a
 * registration form). The checker cannot judge those pages, so a person does,
 * once, on the link-health screen.
 *
 * The answer is about that page, not the link forever: while Zoom keeps showing
 * the same kind of page, the person's answer stands (and is not asked again);
 * when Zoom shows anything else, the answer no longer applies and is cleared.
 */
import { isWarning } from "./types";

export type ReviewVerdict = "valid" | "invalid_link";

export interface Review {
  reviewedAs: string | null;
  reviewedKind: string | null;
}

export interface ReviewedOutcome<O> {
  /** The outcome to record: the person's answer when it still applies. */
  outcome: O;
  /** Whether the stored review stays (false: clear it). */
  keepReview: boolean;
}

/**
 * Apply a stored review to a new check. A check without an answer (refused,
 * unreadable) says nothing about the page, so the review simply stays.
 */
export function applyReview<
  O extends { status: string; kind?: string | null; reason: string },
>(
  outcome: O,
  review: Review,
  personText: { valid: string; invalid_link: string },
): ReviewedOutcome<O> {
  const verdict = review.reviewedAs as ReviewVerdict | null;
  if (!verdict || !review.reviewedKind) return { outcome, keepReview: false };
  if (isWarning(outcome.kind) && outcome.kind === review.reviewedKind) {
    return {
      outcome: { ...outcome, status: verdict, reason: personText[verdict] },
      keepReview: true,
    };
  }
  const answered =
    outcome.status === "valid" ||
    outcome.status === "invalid_link" ||
    isWarning(outcome.kind);
  return { outcome, keepReview: !answered };
}
