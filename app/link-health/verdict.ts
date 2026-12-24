import type { ProbeOutcome as Probed } from "./probe.server";
import { isVerdict, type ProbeStatus } from "./types";

/**
 * The invalidation streak, as a pure function.
 *
 * This is the rule that decides when a link may be called dead in public, so it
 * lives apart from Prisma, the queue and the clock, and is covered by tests.
 * `db.server.ts` does nothing but read this state out of
 * Mongo, call `applyProbeOutcome`, and write it back.
 *
 * The guardrails it enforces:
 *   - a single failure never confirms anything;
 *   - a non-verdict (throttle, block, network error) changes nothing at all,
 *     not even the streak, so a throttle can never accumulate toward a verdict;
 *   - a success clears the streak and any confirmation;
 *   - a different URL is a different link, so a group that fixed its room
 *     inherits none of the old history.
 */

export const CONFIRMATION_THRESHOLD = 2;

export interface StreakState {
  status: ProbeStatus | null;
  consecutiveFailures: number;
  firstFailedAt: Date | null;
  confirmedInvalidAt: Date | null;
}

export const EMPTY_STREAK: StreakState = {
  status: null,
  consecutiveFailures: 0,
  firstFailedAt: null,
  confirmedInvalidAt: null,
};

/** A probe answer and when it came; `kind` does not change the streak rules. */
export type ProbeOutcome = Probed & { checkedAt: Date };

export interface StreakUpdate extends StreakState {
  /** True only on the transition from "not confirmed" to "confirmed". */
  newlyConfirmed: boolean;
  /** True when this outcome was a real verdict and may be published. */
  published: boolean;
}

export function applyProbeOutcome(
  previous: StreakState,
  outcome: ProbeOutcome,
): StreakUpdate {
  // Not a verdict: record the attempt, change no state. Returning `previous`
  // untouched is the whole point — throttles must not creep toward invalidation.
  if (!isVerdict(outcome.status)) {
    return { ...previous, newlyConfirmed: false, published: false };
  }

  if (outcome.status === "valid") {
    return {
      status: "valid",
      consecutiveFailures: 0,
      firstFailedAt: null,
      confirmedInvalidAt: null,
      newlyConfirmed: false,
      published: true,
    };
  }

  // invalid_link
  const consecutiveFailures = previous.consecutiveFailures + 1;
  const firstFailedAt = previous.firstFailedAt ?? outcome.checkedAt;
  const wasConfirmed = previous.confirmedInvalidAt !== null;
  const confirmedInvalidAt =
    consecutiveFailures >= CONFIRMATION_THRESHOLD
      ? (previous.confirmedInvalidAt ?? outcome.checkedAt)
      : null;

  return {
    status: "invalid_link",
    consecutiveFailures,
    firstFailedAt,
    confirmedInvalidAt,
    newlyConfirmed: !wasConfirmed && confirmedInvalidAt !== null,
    published: true,
  };
}

/** A URL change is a new link: no inherited streak, no inherited verdict. */
export function resetForNewUrl(previous: StreakState): StreakState {
  return {
    ...EMPTY_STREAK,
    status: previous.status === "valid" ? null : previous.status,
  };
}

/** Public projection. Only a confirmed failure is allowed to reach a stranger. */
export function publicStatus(state: Pick<StreakState, "confirmedInvalidAt">) {
  return state.confirmedInvalidAt ? "invalid" : null;
}
