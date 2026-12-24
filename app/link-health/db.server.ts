import type { LinkCheck, LinkCheckRun } from "@prisma/client";

import { db } from "../utils/db.server";
import { validObjectId } from "~/helpers";
import {
  controlsFromEnv,
  nextStartIntervalMs,
  runBatch,
  type BatchResult,
  type ClaimFilter,
} from "~/link-health/batch";
import { hostname } from "os";

import {
  DEFAULT_LEDGER_POLICY,
  gateActive,
  lookback,
  nextAllowedAt,
  toLedgerState,
  type LedgerState,
  type LedgerStore,
} from "~/link-health/ledger";
import type { LockStore } from "~/link-health/lock";
import { applyReview, type ReviewVerdict } from "~/link-health/review";
import { loadLogFromEnv } from "~/link-health/loadLog";
import {
  closeRenderSession,
  configuredRoutes,
} from "~/link-health/render.server";
import { probeLink, probeKey } from "~/link-health/probe.server";
import {
  applyProbeOutcome,
  CONFIRMATION_THRESHOLD,
  resetForNewUrl,
  type ProbeOutcome,
  type StreakState,
} from "~/link-health/verdict";
import {
  isVerdict,
  isWarning,
  NO_ANSWER,
  noAnswer,
  WARNING_KINDS,
  type LinkHealthEventView,
  type LinkHealthQueueRow,
  type CheckerView,
  type LinkHealthView,
} from "~/link-health/types";

/**
 * The durable link-health queue, on Mongo, keyed by meeting.
 *
 * Shape of the thing: one `LinkCheck` document per meeting (a sidecar, never
 * fields on Meeting), one `LinkCheckEvent` per settled probe, one
 * `LinkCheckRun` per invocation. `nextCheckAt` is the queue; the lease fields
 * make a crashed worker's claim recoverable rather than lost.
 *
 * Every query is account-scoped. (`app/models/activity.server.ts` still carries
 * a `todo restrict to account` — that bug is not to be inherited here.)
 */

/** How long a settled verdict stays trusted before it is probed again. */
const RECHECK_INTERVAL_MS = 30 * 24 * 60 * 60 * 1000;
/**
 * Re-probe interval for a link that failed but is not yet confirmed. Two
 * consecutive failures are required, so this must be short enough to actually
 * produce the second observation while the failure is still worth reporting.
 */
const CONFIRMATION_RECHECK_MS = Number(
  process.env.PROBE_CONFIRMATION_RECHECK_MS ?? 30 * 60 * 1000,
);
/** After a throttle, leave the link alone for an hour. */
const THROTTLE_COOLDOWN_MS = 60 * 60 * 1000;
/** After this many failed attempts in a row, park it and wait for a human. */
const MAX_ATTEMPTS_BEFORE_PARK = 5;
/** Lease length; a crashed worker's claim returns after this. Must outlast the
 * longest jittered wait (26 s at the 20 s pace) plus one page load (≤ 45 s). */
const DEFAULT_LEASE_MS = 3 * 60 * 1000;

/**
 * A new check, due now. Every nullable field is written explicitly: Prisma's
 * Mongo connector does not match *missing* fields with `where: { f: null }`, so
 * an omitted field silently falls out of "never checked" counts and claim
 * filters. "Free lease" is the epoch, not null.
 */
function newCheck(accountID: string, meetingID: string, url: string) {
  return db.linkCheck.create({
    data: {
      accountID,
      meetingID,
      url,
      urlHash: probeKey(url),
      status: "network_error",
      nextCheckAt: new Date(),
      lastCheckedAt: null,
      firstFailedAt: null,
      confirmedInvalidAt: null,
      leaseExpiresAt: new Date(0),
    },
  });
}

/**
 * Links due now and not leased. `not: null` is load-bearing: Mongo orders null
 * below every date, so a bare `lte now` matches parked links too, and a parked
 * link would be claimed (and probed) forever.
 */
function dueWhere(accountID: string, now: Date) {
  return {
    accountID,
    paused: false,
    nextCheckAt: { not: null, lte: now },
    leaseExpiresAt: { lt: now },
  };
}

/**
 * Bring the queue in line with the meetings themselves: one check per meeting
 * with a conference URL, none for archived/phone-only meetings, and an
 * immediate re-probe when the URL changed or the meeting was edited since we
 * last looked.
 */
export async function syncQueue(accountID: string): Promise<{
  created: number;
  requeued: number;
  parked: number;
}> {
  const meetings = await db.meeting.findMany({
    where: { accountID, archived: false },
    select: { id: true, conference_url: true, updatedAt: true },
  });

  const existing = await db.linkCheck.findMany({ where: { accountID } });
  const byMeeting = new Map(existing.map((check) => [check.meetingID, check]));

  let created = 0;
  let requeued = 0;
  let parked = 0;

  for (const meeting of meetings) {
    const url = meeting.conference_url?.trim();
    const check = byMeeting.get(meeting.id);

    if (!url) {
      if (check && check.nextCheckAt !== null) {
        await db.linkCheck.update({
          where: { id: check.id },
          data: { nextCheckAt: null },
        });
        parked += 1;
      }
      continue;
    }

    if (!check) {
      await newCheck(accountID, meeting.id, url);
      created += 1;
      continue;
    }

    const urlChanged = check.urlHash !== probeKey(url);
    const editedSinceCheck =
      check.lastCheckedAt === null || meeting.updatedAt > check.lastCheckedAt;

    // Deliberately NOT `check.nextCheckAt === null`: null is how a link is
    // parked for good (non-Zoom today), and treating it as "due" revived every
    // parked link on every sync — which then looked due to the claim filter as
    // well, and got probed again and again in the same run.
    if (urlChanged || editedSinceCheck) {
      // A different URL is a different link: it inherits no streak and no verdict.
      const reset = urlChanged ? resetForNewUrl(check as StreakState) : null;
      await db.linkCheck.update({
        where: { id: check.id },
        data: {
          url,
          urlHash: probeKey(url),
          nextCheckAt: new Date(),
          ...(reset
            ? {
                consecutiveFailures: reset.consecutiveFailures,
                firstFailedAt: reset.firstFailedAt,
                confirmedInvalidAt: reset.confirmedInvalidAt,
              }
            : {}),
        },
      });
      requeued += 1;
    }
  }

  return { created, requeued, parked };
}

export interface ClaimedProbe {
  id: string;
  accountID: string;
  meetingID: string;
  url: string;
  leaseToken: string;
  /** Stored status and latest real answer: what the load needs from the ledger. */
  lastStatus?: string | null;
  lastAnswer?: string | null;
}

/**
 * Claim one due probe. Mongo updates a single document atomically, so the
 * conditional `updateMany` below is the lock: only the caller whose filter
 * matched gets `count === 1`.
 */
export async function claimNextProbe(
  accountID: string,
  leaseMs = DEFAULT_LEASE_MS,
  filter: ClaimFilter = {
    allowExpectedDead: true,
    onlyLastAnsweredValid: false,
  },
): Promise<ClaimedProbe | null> {
  const now = new Date();
  const leaseToken = `lease-${now.getTime()}-${Math.random().toString(36).slice(2, 10)}`;

  const candidates = await db.linkCheck.findMany({
    where: {
      ...dueWhere(accountID, now),
      // No room for another invalid answer: leave links last answered invalid.
      ...(filter.allowExpectedDead ? {} : { status: { not: "invalid_link" } }),
      // Zoom's bot check is up: only links whose latest real answer was valid.
      // A link never answered is excluded too (the field is absent).
      ...(filter.onlyLastAnsweredValid ? { lastAnswer: "valid" } : {}),
    },
    orderBy: { nextCheckAt: "asc" },
    take: 5,
    select: {
      id: true,
      accountID: true,
      meetingID: true,
      url: true,
      status: true,
      lastAnswer: true,
    },
  });

  for (const { status, lastAnswer, ...candidate } of candidates) {
    const claimed = await db.linkCheck.updateMany({
      where: {
        id: candidate.id,
        leaseExpiresAt: { lt: now },
      },
      data: {
        leaseToken,
        leaseExpiresAt: new Date(now.getTime() + leaseMs),
      },
    });
    if (claimed.count === 1)
      return {
        ...candidate,
        leaseToken,
        lastStatus: status,
        lastAnswer: lastAnswer ?? null,
      };
  }

  return null;
}

/** Put a claimed link back exactly as it was: nothing was sent. */
export async function releaseProbe(claim: ClaimedProbe): Promise<void> {
  await db.linkCheck.updateMany({
    where: { id: claim.id, leaseToken: claim.leaseToken },
    data: { leaseToken: null, leaseExpiresAt: new Date(0) },
  });
}

/** Due links last answered invalid: the ones left waiting when there is no room. */
export async function countDueExpectedDead(accountID: string): Promise<number> {
  return db.linkCheck.count({
    where: { ...dueWhere(accountID, new Date()), status: "invalid_link" },
  });
}

/**
 * Settle one probe: update the streak, append history, and schedule the next
 * attempt. `applyProbeOutcome` owns every rule about what may be confirmed; this
 * function only persists its answer.
 */
export async function recordProbeOutcome(params: {
  claim: ClaimedProbe;
  outcome: ProbeOutcome;
  runID?: string | null;
}): Promise<{ newlyConfirmed: boolean }> {
  const { claim, runID } = params;

  const current = await db.linkCheck.findUniqueOrThrow({
    where: { id: claim.id },
  });
  // A person's answer to a 🟠 page stands while Zoom keeps showing that page.
  const reviewed = applyReview(params.outcome, current, REVIEW_TEXT);
  const outcome = reviewed.outcome;
  const clearReview = !!current.reviewedAs && !reviewed.keepReview;
  const next = applyProbeOutcome(current as StreakState, outcome);

  const attempts = outcome.status === "valid" ? 0 : current.attempts + 1;

  // Scheduling is the other half of the correctness rule. A single failure is
  // NOT a verdict, so an unconfirmed failure must be re-probed soon — waiting a
  // month would let a dead link sit there looking fine. Only a settled verdict
  // earns the long interval.
  // A non-Zoom link is not something this system can judge, so it is parked
  // rather than retried: there is no future observation that would change the
  // answer. (An edit to the meeting requeues it once, in case the URL changed.)
  const parked = outcome.status === "non_zoom";

  // A 🟠 warning is an answer a person should look at, rechecked on the normal
  // cycle. Any other check without a verdict (refused, unreadable, network) is
  // retried after the cooldown, not left for a month.
  const noVerdict = noAnswer(outcome);
  const retryInMs = noVerdict
    ? attempts >= MAX_ATTEMPTS_BEFORE_PARK
      ? 24 * 60 * 60 * 1000
      : THROTTLE_COOLDOWN_MS
    : next.status === "invalid_link" && next.confirmedInvalidAt === null
      ? CONFIRMATION_RECHECK_MS
      : RECHECK_INTERVAL_MS;

  await db.linkCheck.update({
    where: { id: claim.id },
    data: {
      status: outcome.status,
      reason: outcome.reason,
      kind: outcome.kind ?? null,
      ...(isVerdict(outcome.status) ? { lastAnswer: outcome.status } : {}),
      httpStatus: outcome.httpStatus,
      lastCheckedAt: outcome.checkedAt,
      consecutiveFailures: next.consecutiveFailures,
      attempts,
      firstFailedAt: next.firstFailedAt,
      confirmedInvalidAt: next.confirmedInvalidAt,
      nextCheckAt: parked
        ? null
        : new Date(outcome.checkedAt.getTime() + retryInMs),
      leaseToken: null,
      leaseExpiresAt: new Date(0),
      // The person who asked has their answer.
      requestedBy: null,
      requestedAt: null,
      ...(clearReview
        ? {
            reviewedAs: null,
            reviewedKind: null,
            reviewedBy: null,
            reviewedAt: null,
          }
        : {}),
    },
  });

  await db.linkCheckEvent.create({
    data: {
      meetingID: claim.meetingID,
      runID: runID ?? null,
      checkedAt: outcome.checkedAt,
      status: outcome.status,
      reason: outcome.reason,
      kind: outcome.kind ?? null,
      httpStatus: outcome.httpStatus,
      durationMs: outcome.durationMs,
      confirmed: next.newlyConfirmed,
    },
  });

  return { newlyConfirmed: next.newlyConfirmed };
}

/** The reason shown while a person's answer to a 🟠 page stands. */
const REVIEW_TEXT = {
  valid:
    "A person opened this link and marked it working; Zoom still shows the same page",
  invalid_link:
    "A person opened this link and marked it broken; Zoom still shows the same page",
};

export type ReviewResult =
  | { kind: "reviewed"; verdict: ReviewVerdict }
  | { kind: "not_warning" }
  | { kind: "no_link" };

/**
 * A person settles a 🟠 "maybe invalid" link. "Broken" is a person's verdict,
 * so it is confirmed at once (and the group is told like any confirmed link);
 * "working" clears it. Either way the meeting stays listed: labels only.
 */
export async function reviewWarning(params: {
  accountID: string;
  meetingID: string;
  userID?: string;
  verdict: ReviewVerdict;
  now?: Date;
}): Promise<ReviewResult> {
  const { accountID, meetingID, userID, verdict } = params;
  const now = params.now ?? new Date();
  if (!validObjectId(meetingID)) return { kind: "no_link" };
  const check = await db.linkCheck.findFirst({
    where: { accountID, meetingID },
  });
  if (!check) return { kind: "no_link" };
  // Only a 🟠 page can be reviewed (or a review changed): Zoom's own answers stand.
  const kind = check.reviewedKind ?? check.kind;
  if (!isWarning(kind)) return { kind: "not_warning" };
  const broken = verdict === "invalid_link";
  await db.linkCheck.update({
    where: { id: check.id },
    data: {
      status: verdict,
      lastAnswer: verdict,
      reason: REVIEW_TEXT[verdict],
      consecutiveFailures: broken ? CONFIRMATION_THRESHOLD : 0,
      firstFailedAt: broken ? (check.firstFailedAt ?? now) : null,
      confirmedInvalidAt: broken ? (check.confirmedInvalidAt ?? now) : null,
      reviewedAs: verdict,
      reviewedKind: kind,
      reviewedBy: userID && validObjectId(userID) ? userID : null,
      reviewedAt: now,
    },
  });
  await db.linkCheckEvent.create({
    data: {
      meetingID,
      runID: null,
      checkedAt: now,
      status: verdict,
      reason: REVIEW_TEXT[verdict],
      kind,
      httpStatus: null,
      durationMs: 0,
      confirmed: broken && !check.confirmedInvalidAt,
    },
  });
  return { kind: "reviewed", verdict };
}

export async function startRun(accountID: string): Promise<string> {
  const run = await db.linkCheckRun.create({
    data: { accountID, startedAt: new Date() },
  });
  return run.id;
}

export async function finishRun(
  runID: string,
  result: Partial<Omit<BatchResult, "outcome">> & {
    outcome: string;
    errorMessage?: string;
  },
): Promise<void> {
  await db.linkCheckRun.update({
    where: { id: runID },
    data: {
      finishedAt: new Date(),
      outcome: result.outcome,
      checkedCount: result.checked ?? 0,
      validCount: result.valid ?? 0,
      invalidCount: result.invalid ?? 0,
      throttledCount: result.throttled ?? 0,
      errorCount: result.errors ?? 0,
      warningCount: result.warnings ?? 0,
      hiddenCount: result.hidden ?? 0,
      stopReason: result.stopReason ?? null,
      errorMessage: result.errorMessage ?? null,
    },
  });
}

/**
 * Zoom's memory of this address, on Mongo, so every worker process (and a
 * restart after a crash) sees the same count. `route` is the outgoing address.
 */
export class MongoLedgerStore implements LedgerStore {
  constructor(readonly route = process.env.PROBE_ROUTE ?? "direct") {}

  async load(since: number): Promise<LedgerState> {
    const rows = await db.linkCheckLedger.findMany({
      where: { route: this.route, at: { gte: new Date(since) } },
      select: { kind: true, at: true },
    });
    return toLedgerState(
      rows.map((r) => ({ kind: r.kind, at: r.at.getTime() })),
    );
  }

  async record(kind: "load" | "invalid" | "gate", at: number): Promise<void> {
    await db.linkCheckLedger.create({
      data: { route: this.route, kind, at: new Date(at) },
    });
  }
}

/**
 * The cross-process lock of `lock.ts`, on Mongo. The row is created once per
 * route; taking it is a conditional update that only matches while it is free
 * or its lease ran out, so exactly one caller gets `count === 1`.
 */
export class MongoLockStore implements LockStore {
  async acquire(
    route: string,
    holder: string,
    leaseMs: number,
    now: number,
  ): Promise<boolean> {
    await db.linkCheckLock.upsert({
      where: { route },
      create: { route, holder: null, expiresAt: new Date(0) },
      update: {},
    });
    const taken = await db.linkCheckLock.updateMany({
      where: { route, OR: [{ expiresAt: { lte: new Date(now) } }, { holder }] },
      data: { holder, expiresAt: new Date(now + leaseMs) },
    });
    return taken.count === 1;
  }

  async release(route: string, holder: string): Promise<void> {
    await db.linkCheckLock.updateMany({
      where: { route, holder },
      data: { holder: null, expiresAt: new Date(0) },
    });
  }
}

/** This process, as a lock holder. */
export const LOCK_HOLDER = `${hostname()}:${process.pid}`;

/** A heartbeat older than this means no always-on checker is running. */
export const WORKER_STALE_MS = 60_000;

/** `probe-worker --serve` says it is alive (every 30 s) and when its controls last passed. */
export async function heartbeatWorker(
  accountID: string,
  route: string,
  controlsPassedAt?: number,
): Promise<void> {
  const data = {
    route,
    lastSeenAt: new Date(),
    ...(controlsPassedAt !== undefined
      ? { controlsPassedAt: new Date(controlsPassedAt) }
      : {}),
  };
  await db.linkCheckWorker.upsert({
    where: { accountID },
    create: { accountID, ...data },
    update: data,
  });
}

/** Mark the always-on checker stopped (it exits cleanly). */
export async function stopWorker(accountID: string): Promise<void> {
  await db.linkCheckWorker.updateMany({
    where: { accountID },
    data: { lastSeenAt: new Date(0) },
  });
}

export interface CheckerStatus {
  running: boolean;
  route: string | null;
  controlsPassedAt: number | null;
}

export async function getCheckerStatus(
  accountID: string,
  now = Date.now(),
): Promise<CheckerStatus> {
  const worker = await db.linkCheckWorker.findUnique({ where: { accountID } });
  return {
    running: !!worker && now - worker.lastSeenAt.getTime() < WORKER_STALE_MS,
    route: worker?.route ?? null,
    controlsPassedAt: worker?.controlsPassedAt?.getTime() ?? null,
  };
}

/**
 * For `probe-worker --serve`: when the next batch may load something (epoch
 * ms), or null when nothing is due. The same rules as the batch: links last
 * answered invalid, and stale controls (the dead control), need room for an
 * invalid answer; while a bot check is up, only links last answered valid.
 */
export async function nextServeRunAt(
  accountID: string,
  /** Asked only when something is due: it reads every route's ledger. */
  route: () => Promise<string>,
  controlsFresh: boolean,
  now = Date.now(),
): Promise<number | null> {
  const due = dueWhere(accountID, new Date(now));
  const [dueInvalid, dueOther] = await Promise.all([
    db.linkCheck.count({ where: { ...due, status: "invalid_link" } }),
    db.linkCheck.count({ where: { ...due, status: { not: "invalid_link" } } }),
  ]);
  if (!dueInvalid && !dueOther) return null;
  const state = await new MongoLedgerStore(await route()).load(lookback(now));
  if (gateActive(state, now)) {
    const dueValid = await db.linkCheck.count({
      where: { ...due, lastAnswer: "valid" },
    });
    return dueValid ? now : nextAllowedAt(state, "expected_dead", now);
  }
  const times: number[] = [];
  if (dueOther)
    times.push(
      nextAllowedAt(state, controlsFresh ? "any" : "expected_dead", now),
    );
  if (dueInvalid) times.push(nextAllowedAt(state, "expected_dead", now));
  return Math.min(...times);
}

export type ProbeBatchResult = BatchResult & { runID: string };

/**
 * Run a bounded batch under every rule in `app/link-health/batch.ts`.
 * `shouldStop` lets a scheduler's SIGTERM end the run cleanly at a document
 * boundary; nothing is ever half-written. The browser is closed at the end.
 */
export async function runProbeBatch(params: {
  accountID: string;
  budgetMs: number;
  intervalMs?: number;
  limit?: number;
  /** The control links passed within Zoom's memory window: skip them this batch. */
  controlsFresh?: boolean;
  /** Which way out (`configuredRoutes`). Its ledger is the one consulted. */
  route?: string;
  /** Leave the browser open for the next batch (default: close it). */
  keepBrowser?: boolean;
  shouldStop?: () => boolean;
  log?: (message: string) => void;
}): Promise<ProbeBatchResult> {
  const { accountID, budgetMs, shouldStop } = params;
  const log = params.log ?? (() => {});
  const route = params.route ?? configuredRoutes()[0].name;

  // The pace carries over: if Zoom refused much of the last run, start slower.
  const lastRun = await db.linkCheckRun.findFirst({
    where: { accountID, finishedAt: { not: null }, checkedCount: { gt: 0 } },
    orderBy: { startedAt: "desc" },
  });
  const baseIntervalMs = params.intervalMs ?? 20_000;
  const pacing = nextStartIntervalMs({
    baseIntervalMs,
    lastRun: lastRun
      ? {
          checked: lastRun.checkedCount,
          throttled: lastRun.throttledCount,
          hidden: lastRun.hiddenCount ?? 0,
        }
      : null,
  });
  if (pacing.backedOff)
    log(
      `pacing: last run was refused often; starting at ${pacing.intervalMs}ms`,
    );

  const runID = await startRun(accountID);

  try {
    const batch = await runBatch<ClaimedProbe>({
      claim: (filter) => claimNextProbe(accountID, DEFAULT_LEASE_MS, filter),
      release: releaseProbe,
      settle: (claim, raw, checkedAt) =>
        recordProbeOutcome({ claim, outcome: { ...raw, checkedAt }, runID }),
      dueExpectedDead: () => countDueExpectedDead(accountID),
      probe: (url) => probeLink(url, { route }),
      store: new MongoLedgerStore(route),
      // Every batch, scheduled or on demand, takes turns on the address.
      lock: { store: new MongoLockStore(), route, holder: LOCK_HOLDER },
      onLoad: loadLogFromEnv() ?? undefined,
      controls: controlsFromEnv(),
      controlsFresh: params.controlsFresh ?? false,
      intervalMs: pacing.intervalMs,
      budgetMs,
      limit: params.limit ?? 0,
      shouldStop,
      log,
    });

    await finishRun(runID, batch);
    return { runID, ...batch };
  } catch (error) {
    await finishRun(runID, {
      outcome: "failed",
      errors: 1,
      errorMessage: error instanceof Error ? error.message : String(error),
    });
    throw error;
  } finally {
    if (!params.keepBrowser) await closeRenderSession();
  }
}

/**
 * The view model the UI consumes. Exported so `probeMeetingNow` and the page
 * loader describe dates the same way.
 */
export function toLinkHealthView(check: LinkCheck): LinkHealthView {
  return {
    id: check.id,
    meetingID: check.meetingID,
    url: check.url,
    status: check.status,
    reason: check.reason,
    kind: check.kind ?? null,
    lastCheckedAt: check.lastCheckedAt?.toISOString() ?? null,
    confirmedInvalidAt: check.confirmedInvalidAt?.toISOString() ?? null,
    consecutiveFailures: check.consecutiveFailures,
    nextCheckAt: check.nextCheckAt?.toISOString() ?? null,
    requestedAt: check.requestedAt?.toISOString() ?? null,
  };
}

/** The checks for a group's meetings, for the chips on the group page. Read-only. */
export async function getLinkChecks(meetingIDs: string[]) {
  if (!meetingIDs.length) return [];
  return db.linkCheck.findMany({
    select: {
      confirmedInvalidAt: true,
      kind: true,
      lastCheckedAt: true,
      meetingID: true,
      status: true,
    },
    where: { meetingID: { in: meetingIDs } },
  });
}

/** One meeting's sidecar plus its recent history, for the edit screen. */
export async function getMeetingLinkHealth(
  accountID: string,
  meetingID: string,
): Promise<{
  check: LinkHealthView | null;
  events: LinkHealthEventView[];
  checker: CheckerView;
}> {
  const idle: CheckerView = { running: false, expectedAt: null };
  if (!validObjectId(meetingID))
    return { check: null, events: [], checker: idle };

  // Account-scoped, like every other query here, even though meetingID is a
  // unique ObjectId: the loader must not become a cross-account read.
  const [check, events] = await Promise.all([
    db.linkCheck.findFirst({ where: { accountID, meetingID } }),
    db.linkCheckEvent.findMany({
      where: { meetingID },
      orderBy: { checkedAt: "desc" },
      take: 8,
    }),
  ]);
  if (!check) return { check: null, events: [], checker: idle };

  // Only a waiting "Check now" needs to know whether an answer is coming.
  let checker = idle;
  if (check.requestedAt) {
    const status = await getCheckerStatus(accountID);
    checker = {
      running: status.running,
      expectedAt: status.running
        ? new Date(await expectedCheckAt(check.status, status)).toISOString()
        : null,
    };
  }

  return {
    check: toLinkHealthView(check),
    checker,
    events: events.map((event) => ({
      id: event.id,
      checkedAt: event.checkedAt.toISOString(),
      status: event.status,
      reason: event.reason,
      kind: event.kind ?? null,
      confirmed: event.confirmed,
    })),
  };
}

/**
 * Create the sidecar for a meeting that has never been through a scheduled
 * sync. Idempotent enough: if a check already exists it is returned untouched.
 */
export async function ensureCheck(accountID: string, meetingID: string) {
  const existing = await db.linkCheck.findFirst({
    where: { accountID, meetingID },
  });
  if (existing) return existing;

  const meeting = await db.meeting.findFirst({
    where: { id: meetingID, accountID },
    select: { conference_url: true },
  });
  const url = meeting?.conference_url?.trim();
  if (!url) return null;

  return newCheck(accountID, meetingID, url);
}

/** Manual checks are debounced: a double-click must not queue twice. */
const MANUAL_CHECK_FLOOR_MS = 20 * 1000;

/** At most this many "Check now" requests waiting per person. */
export const MAX_REQUESTS_PER_USER = 5;

export type ManualProbeResult =
  | {
      kind: "queued";
      /** An always-on checker is running, so the answer is coming now. */
      checkerRunning: boolean;
      /** Earliest time Zoom's cooldown allows this load (epoch ms); now if no wait. */
      expectedAt: number;
    }
  | { kind: "skipped"; reason: "recent" | "busy" | "too_many" }
  | { kind: "no_link" };

/**
 * "Check now" puts the link at the front of the checker's queue.
 *
 * It never probes inline: the check needs a browser, which only the worker
 * has, and every load must go through the worker's bot-check rules (a click
 * must not be the 11th invalid answer). The epoch is the earliest due time
 * there is, so the next batch takes this link first. With `probe-worker
 * --serve` running that is within seconds; `expectedAt` says when Zoom's
 * cooldown allows it.
 */
export async function probeMeetingNow(params: {
  accountID: string;
  meetingID: string;
  userID?: string;
  now?: number;
}): Promise<ManualProbeResult> {
  const { accountID, meetingID, userID } = params;
  const nowMs = params.now ?? Date.now();

  const check = await ensureCheck(accountID, meetingID);
  if (!check) return { kind: "no_link" };

  if (
    check.lastCheckedAt &&
    nowMs - check.lastCheckedAt.getTime() < MANUAL_CHECK_FLOOR_MS
  ) {
    return { kind: "skipped", reason: "recent" };
  }

  if (userID && validObjectId(userID) && check.requestedBy !== userID) {
    const waiting = await db.linkCheck.count({
      where: { accountID, requestedBy: userID, requestedAt: { not: null } },
    });
    if (waiting >= MAX_REQUESTS_PER_USER)
      return { kind: "skipped", reason: "too_many" };
  }

  const now = new Date(nowMs);
  const queued = await db.linkCheck.updateMany({
    where: { id: check.id, accountID, leaseExpiresAt: { lt: now } },
    data: {
      nextCheckAt: new Date(0),
      paused: false,
      requestedAt: now,
      ...(userID && validObjectId(userID) ? { requestedBy: userID } : {}),
    },
  });
  if (queued.count !== 1) return { kind: "skipped", reason: "busy" };

  const checker = await getCheckerStatus(accountID, nowMs);
  return {
    kind: "queued",
    checkerRunning: checker.running,
    expectedAt: await expectedCheckAt(check.status, checker, nowMs),
  };
}

/** The one-line answer to a "Check now" click, for both screens that have the button. */
export function manualProbeMessage(
  result: ManualProbeResult,
  strings: {
    queued: string;
    checking_now: string;
    check_after_pause: string;
    no_link: string;
    check_skipped_recent: string;
    check_skipped_busy: string;
    check_skipped_too_many: string;
  },
  now = Date.now(),
): { success: string } | { info: string } {
  switch (result.kind) {
    case "queued":
      if (!result.checkerRunning) return { success: strings.queued };
      return {
        success:
          result.expectedAt <= now + 5_000
            ? strings.checking_now
            : strings.check_after_pause,
      };
    case "no_link":
      return { info: strings.no_link };
    case "skipped":
      return {
        info:
          result.reason === "recent"
            ? strings.check_skipped_recent
            : result.reason === "too_many"
              ? strings.check_skipped_too_many
              : strings.check_skipped_busy,
      };
  }
}

/**
 * When the checker may load this link, by the same ledger rules it follows: a
 * link last answered invalid needs room for an invalid answer, and so do stale
 * controls (the dead control is one).
 */
export async function expectedCheckAt(
  status: string,
  checker: CheckerStatus,
  now = Date.now(),
): Promise<number> {
  const route = checker.route ?? configuredRoutes()[0].name;
  const state = await new MongoLedgerStore(route).load(lookback(now));
  const controlsFresh =
    checker.controlsPassedAt !== null &&
    now - checker.controlsPassedAt < DEFAULT_LEDGER_POLICY.windowMs;
  const kind =
    status === "invalid_link" || !controlsFresh ? "expected_dead" : "any";
  // Stale controls run first: two more paced pages before this one.
  return (
    nextAllowedAt(state, kind, now) + (controlsFresh ? 0 : CONTROLS_RUN_MS)
  );
}

/** About how long the two control links take before a batch (two paced page loads). */
const CONTROLS_RUN_MS = 50_000;

/**
 * Rows for the review queue, worst first.
 *
 * Three questions, in the order a person should ask them: what is confirmed
 * broken, what failed once (and is therefore *not* a verdict yet), and what
 * Zoom refused to answer. `neverChecked` is a count only — it is progress, not
 * a problem, so it earns a tile rather than a row.
 */
export async function getLinkHealthQueue(accountID: string): Promise<{
  rows: LinkHealthQueueRow[];
  counts: {
    total: number;
    confirmed: number;
    pending: number;
    warning: number;
    trouble: number;
    neverChecked: number;
  };
  lastRun: LinkCheckRun | null;
  /**
   * How the last few runs ended. "No broken links" and "the checker has been
   * silenced by Zoom" look identical on this screen otherwise, and mistaking the
   * second for the first is how a dead link stays up for months.
   */
  runHealth: {
    throttledShare: number;
    stoppedRuns: number;
    runsConsidered: number;
  };
  /**
   * Confirmed-broken links whose group has no representative to email. These are
   * the ones that will never be fixed by the notice loop, so they are the
   * admin's job, not the cron job's.
   */
  nobodyToTell: number;
}> {
  const warningKinds = [...WARNING_KINDS];
  // 🟠 Zoom answered, but with a page only a person can judge (an external
  // meeting, a registration form). Not a failure and not "couldn't check".
  const warningWhere = {
    accountID,
    lastCheckedAt: { not: null },
    status: "blocked",
    kind: { in: warningKinds },
  };
  // Each condition sits in its own AND entry. A top-level `NOT` beside a
  // top-level `OR` made Prisma's MongoDB query match working links too (seen
  // live: 17 working links listed as "couldn't be checked"). The kind test
  // names all three shapes a non-warning row can have: no `kind` field, a
  // null `kind`, or another kind (see the README's Prisma trap).
  // "Failed once" is defined by the streak, not by a null check: a document can
  // only be unconfirmed while it is below the threshold.
  const pendingWhere = {
    accountID,
    status: "invalid_link",
    consecutiveFailures: { lt: CONFIRMATION_THRESHOLD },
    lastCheckedAt: { not: null },
  };
  const troubleWhere = {
    AND: [
      {
        accountID,
        lastCheckedAt: { not: null },
        consecutiveFailures: { lt: CONFIRMATION_THRESHOLD },
        status: { notIn: ["non_zoom"] },
      },
      {
        OR: [
          { attempts: { gte: MAX_ATTEMPTS_BEFORE_PARK } },
          { status: { in: [...NO_ANSWER] } },
        ],
      },
      {
        OR: [
          { kind: { isSet: false } },
          { kind: null },
          { kind: { notIn: warningKinds } },
        ],
      },
    ],
  };

  const [
    confirmed,
    pending,
    warning,
    warningCount,
    trouble,
    troubleCount,
    total,
    confirmedCount,
    pendingCount,
    neverChecked,
    recent,
  ] = await Promise.all([
    db.linkCheck.findMany({
      where: { accountID, confirmedInvalidAt: { not: null } },
      orderBy: { confirmedInvalidAt: "desc" },
      take: 50,
    }),
    db.linkCheck.findMany({
      where: pendingWhere,
      orderBy: { lastCheckedAt: "desc" },
      take: 50,
    }),
    db.linkCheck.findMany({
      where: warningWhere,
      orderBy: { lastCheckedAt: "desc" },
      take: 50,
    }),
    db.linkCheck.count({ where: warningWhere }),
    db.linkCheck.findMany({
      where: troubleWhere,
      orderBy: { lastCheckedAt: "desc" },
      take: 50,
    }),
    // Counted with the same filter as the rows, so the tile and the section can
    // never disagree.
    db.linkCheck.count({ where: troubleWhere }),
    db.linkCheck.count({ where: { accountID } }),
    db.linkCheck.count({
      where: { accountID, confirmedInvalidAt: { not: null } },
    }),
    db.linkCheck.count({ where: pendingWhere }),
    db.linkCheck.count({ where: { accountID, lastCheckedAt: null } }),
    db.linkCheckRun.findMany({
      where: { accountID },
      orderBy: { startedAt: "desc" },
      take: 5,
    }),
  ]);

  const checks = [
    ...confirmed.map((check) => ({ check, category: "confirmed" as const })),
    ...pending.map((check) => ({ check, category: "pending" as const })),
    ...warning.map((check) => ({ check, category: "warning" as const })),
    ...trouble.map((check) => ({ check, category: "trouble" as const })),
  ];
  const meetings = await db.meeting.findMany({
    where: { id: { in: checks.map(({ check }) => check.meetingID) } },
    select: {
      id: true,
      name: true,
      archived: true,
      group: { select: { id: true, name: true } },
    },
  });
  const byID = new Map(meetings.map((meeting) => [meeting.id, meeting]));

  // Asked exactly the way the notice sender asks it (User.groupIDs), so this
  // number cannot promise an email that would never be sent.
  const confirmedGroupIDs = confirmed
    .map(({ meetingID }) => byID.get(meetingID)?.group?.id)
    .filter((id): id is string => !!id);
  const told = confirmedGroupIDs.length
    ? await db.user.findMany({
        select: { groupIDs: true },
        where: { groupIDs: { hasSome: confirmedGroupIDs } },
      })
    : [];
  const reachable = new Set(told.flatMap(({ groupIDs }) => groupIDs));
  const nobodyToTell = confirmedGroupIDs.filter(
    (id) => !reachable.has(id),
  ).length;

  const checkedInRecent = recent.reduce(
    (sum, run) => sum + run.checkedCount,
    0,
  );
  const throttledInRecent = recent.reduce(
    (sum, run) => sum + run.throttledCount,
    0,
  );

  return {
    rows: checks.map(({ check, category }) => ({
      ...toLinkHealthView(check),
      category,
      meeting: byID.get(check.meetingID) ?? null,
    })),
    counts: {
      total,
      confirmed: confirmedCount,
      pending: pendingCount,
      warning: warningCount,
      trouble: troubleCount,
      neverChecked,
    },
    lastRun: recent[0] ?? null,
    nobodyToTell,
    runHealth: {
      runsConsidered: recent.length,
      stoppedRuns: recent.filter((run) => run.outcome === "stopped").length,
      throttledShare: checkedInRecent ? throttledInRecent / checkedInRecent : 0,
    },
  };
}
