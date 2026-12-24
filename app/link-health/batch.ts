/**
 * One batch of link checks, with every rule that keeps Zoom from showing its
 * bot check. Pure orchestration over injected functions, so it is tested
 * without a database or a browser (`batch.test.ts`); `link-health.server.ts`
 * wires it to Prisma and `render.server.ts`.
 *
 * Run against Zoom with 0 bot checks on 2026-12-22..25.
 */
import {
  capReached,
  DEFAULT_LEDGER_POLICY,
  explainWait,
  gateActive,
  isGateOutcome,
  lookback,
  mayLoad,
  nextAllowedAt,
  type LedgerPolicy,
  type LedgerState,
  type LedgerStore,
  type LoadKind,
} from "./ledger";
import { withLock, type LockOptions } from "./lock";
import { INVALID_WINDOWS_MIN, type LoadEvent, type LoadRole } from "./loadLog";
import type { ProbeOutcome } from "./probe.server";
import { isWarning } from "./types";

export interface Controls {
  /** Meetings a person has vouched for: must come back valid. */
  alive: string[];
  /** Links that must come back invalid. */
  dead: string[];
}

/**
 * Real ids that both the join API (3001) and the rendered page called invalid
 * on 2026-12-20. Fixed, so every batch asks the same question.
 */
export const DEFAULT_DEAD_CONTROLS = [
  "https://us02web.zoom.us/j/8586174777",
  "https://zoom.us/j/469489051",
];

/** `PROBE_CONTROLS_ALIVE` / `PROBE_CONTROLS_DEAD`: comma-separated links. */
export function controlsFromEnv(
  env: Record<string, string | undefined> = process.env,
): Controls | null {
  const list = (raw?: string) =>
    (raw ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  const alive = list(env.PROBE_CONTROLS_ALIVE);
  const dead = list(env.PROBE_CONTROLS_DEAD);
  if (!alive.length) return null;
  return { alive, dead: dead.length ? dead : DEFAULT_DEAD_CONTROLS };
}

export interface ClaimFilter {
  /** False when there is no room for another invalid answer: skip links last answered invalid. */
  allowExpectedDead: boolean;
  /** True while the bot check is up: only links whose latest real answer was valid. */
  onlyLastAnsweredValid: boolean;
}

export interface BatchClaim {
  url: string;
  /** The link's stored status: "invalid_link" means the load is expected to be invalid. */
  lastStatus?: string | null;
  /** Its latest real answer; only "valid" may load while a bot check is up. */
  lastAnswer?: string | null;
}

/** What a load needs from the ledger, re-checked once the lock is held. */
interface LoadNeed {
  kind: LoadKind;
  /** May load while a bot check is up (a link last answered valid, the alive control). */
  duringGate: boolean;
}

export interface BatchDeps<C extends BatchClaim> {
  claim(filter: ClaimFilter): Promise<C | null>;
  settle(
    claim: C,
    outcome: ProbeOutcome,
    checkedAt: Date,
  ): Promise<{ newlyConfirmed: boolean }>;
  /** Put a claimed link back untouched (nothing was sent). */
  release(claim: C): Promise<void>;
  /** Due links last answered invalid (left waiting when there is no room). */
  dueExpectedDead(): Promise<number>;
  probe(url: string): Promise<ProbeOutcome>;
  store: LedgerStore;
  /**
   * Hold this lock from reading the ledger to recording the answer, so other
   * processes on the same address cannot spend the same room (`lock.ts`).
   */
  lock?: LockOptions;
  controls: Controls | null;
  /** Skip controls (they passed recently). */
  controlsFresh?: boolean;
  policy?: LedgerPolicy;
  intervalMs: number;
  budgetMs: number;
  limit: number;
  maxConsecutiveThrottles?: number;
  /** Stop when more than this share of loads were refused (after `minProbesForRatio`). */
  maxThrottleRatio?: number;
  minProbesForRatio?: number;
  jitter?: number;
  /** Every load that reached Zoom, with what might explain a bot check (`loadLog.ts`). */
  onLoad?: (event: LoadEvent) => void;
  shouldStop?: () => boolean;
  log?: (message: string) => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

export type StopReason =
  | "signal"
  | "consecutive_throttles"
  | "throttle_ratio"
  | "refused"
  | "control_failed"
  | "no_controls"
  | "request_cap";

export interface BatchResult {
  outcome: "completed" | "budget_exhausted" | "stopped";
  stopReason?: StopReason;
  checked: number;
  valid: number;
  invalid: number;
  /** Answers a person should look at (🟠 maybe invalid). */
  warnings: number;
  throttled: number;
  /** Of `throttled`: links that only showed a bot check already up. Not refusals. */
  hidden: number;
  errors: number;
  newlyConfirmed: number;
  /** Set when the batch ended to wait for Zoom: the earliest useful restart. */
  waitUntil?: number;
  gated?: boolean;
  controlsPassedAt?: number;
}

const MAX_INTERVAL_MS = 60_000;

/**
 * The next run should not start at full speed if the last one was refused.
 * Links hidden by a bot check that was already up are not refusals.
 */
export function nextStartIntervalMs(params: {
  baseIntervalMs: number;
  lastRun: { checked: number; throttled: number; hidden?: number } | null;
  maxMultiplier?: number;
}): { intervalMs: number; backedOff: boolean } {
  const base = Math.max(1, params.baseIntervalMs);
  const last = params.lastRun;
  if (!last || last.checked <= 0) return { intervalMs: base, backedOff: false };
  const refusals = Math.max(0, last.throttled - (last.hidden ?? 0));
  const ratio = refusals / last.checked;
  if (ratio < 0.1) return { intervalMs: base, backedOff: false };
  const multiplier = Math.min(
    params.maxMultiplier ?? 4,
    1 + Math.ceil(ratio * 10) / 2,
  );
  return {
    backedOff: true,
    intervalMs: Math.min(MAX_INTERVAL_MS, Math.round(base * multiplier)),
  };
}

export async function runBatch<C extends BatchClaim>(
  deps: BatchDeps<C>,
): Promise<BatchResult> {
  const policy = deps.policy ?? DEFAULT_LEDGER_POLICY;
  const now = deps.now ?? Date.now;
  const sleep =
    deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const random = deps.random ?? Math.random;
  const log = deps.log ?? (() => {});
  const maxConsecutive = deps.maxConsecutiveThrottles ?? 4;
  const maxRatio = deps.maxThrottleRatio ?? 0.2;
  const minForRatio = deps.minProbesForRatio ?? 20;
  const startedAt = now();

  const result: BatchResult = {
    outcome: "completed",
    checked: 0,
    valid: 0,
    invalid: 0,
    warnings: 0,
    throttled: 0,
    hidden: 0,
    errors: 0,
    newlyConfirmed: 0,
  };

  const state = async (): Promise<LedgerState> =>
    deps.store.load(lookback(now(), policy));
  const stop = (reason: StopReason) => {
    result.outcome = "stopped";
    result.stopReason = reason;
  };
  /** Another checker spent the room or held the address: try again shortly. */
  const retryShortly = async (kind: LoadKind) => {
    result.waitUntil = Math.max(
      now() + 5_000,
      nextAllowedAt(await state(), kind, now(), policy),
    );
  };
  /** Zoom's bot check is up: the batch may resume when it clears. */
  const waitOutGate = async () => {
    result.gated = true;
    result.waitUntil = nextAllowedAt(await state(), "any", now(), policy);
  };

  // Every load is written down the moment it is answered, controls included, so
  // the next run (or another process) counts it even after a crash.
  const notSent = (
    why: "cap" | "no_room" | "lock_busy",
    reason: string,
  ): ProbeOutcome => ({
    status: "blocked",
    reason,
    httpStatus: null,
    durationMs: 0,
    notSentWhy: why,
  });

  const probe = async (
    url: string,
    role: LoadRole,
    need: LoadNeed,
  ): Promise<ProbeOutcome> => {
    if (!deps.lock) return probeHeld(url, role, need);
    const held = await withLock(deps.lock, () => probeHeld(url, role, need), {
      now,
      sleep,
    });
    return held.ran
      ? held.value
      : notSent(
          "lock_busy",
          "Another checker kept the address busy; nothing sent",
        );
  };

  const probeHeld = async (
    url: string,
    role: LoadRole,
    need: LoadNeed,
  ): Promise<ProbeOutcome> => {
    const s = await state();
    if (capReached(s, policy)) {
      return notSent(
        "cap",
        `Daily page-load cap reached (${policy.dailyLoadCap}); nothing sent`,
      );
    }
    // Checked again here, not only before the claim: another process may have
    // spent the room in between. With the lock held, nobody else can now.
    const t0 = now();
    if (
      gateActive(s, t0, policy)
        ? !need.duringGate
        : !mayLoad(s, need.kind, t0, policy)
    ) {
      return notSent(
        "no_room",
        `No room left for this load: ${explainWait(s, need.kind, t0, policy)}; nothing sent`,
      );
    }
    const before = now();
    const outcome = await deps.probe(url);
    const at = now();
    const reachedZoom =
      outcome.status !== "non_zoom" && outcome.status !== "invalid_format";
    if (reachedZoom && deps.onLoad) {
      const invalidBefore: Record<string, number> = {};
      for (const m of INVALID_WINDOWS_MIN)
        invalidBefore[`${m}m`] = s.invalid.filter(
          (t) => before - t < m * 60_000,
        ).length;
      try {
        deps.onLoad({
          at,
          url,
          role,
          outcome,
          invalidBefore,
          gateUp: gateActive(s, before, policy),
          intervalMs: interval,
        });
      } catch (error) {
        log(
          `load log failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    if (reachedZoom) await deps.store.record("load", at);
    // A web address that does not exist never reached Zoom, so Zoom cannot count it.
    if (
      outcome.status === "invalid_link" &&
      outcome.kind !== "address_not_found"
    )
      await deps.store.record("invalid", at);
    else if (isGateOutcome(outcome)) await deps.store.record("gate", at);
    return outcome;
  };

  let interval = Math.max(1, deps.intervalMs);
  const base = interval;
  const jittered = () => {
    const spread = Math.max(0, deps.jitter ?? 0.3);
    return Math.max(
      1,
      Math.round(interval * (1 + (random() * 2 - 1) * spread)),
    );
  };
  /** The rest of a jittered gap since `lastLoadAt` (the whole gap if unknown). */
  const gapLeft = (lastLoadAt?: number | null) => {
    const gap = jittered();
    return lastLoadAt ? Math.max(0, gap - (now() - lastLoadAt)) : gap;
  };

  // --- Controls: links whose answers are known. If either is wrong, Zoom has
  // changed its page (or shows one page to everyone), and nothing is judged.
  if (!deps.controlsFresh) {
    if (!deps.controls) {
      log(
        "not starting: no control links (PROBE_CONTROLS_ALIVE); nothing was checked",
      );
      return { ...result, outcome: "stopped", stopReason: "no_controls" };
    }
    const s = await state();
    const up = gateActive(s, now(), policy);
    if (!up && !mayLoad(s, "expected_dead", now(), policy)) {
      result.waitUntil = nextAllowedAt(s, "expected_dead", now(), policy);
      log(`not starting: ${explainWait(s, "expected_dead", now(), policy)}`);
      return result;
    }
    const pick = (urls: string[]) => urls[Math.floor(random() * urls.length)];
    const checks = [
      {
        role: "control:dead",
        url: pick(deps.controls.dead),
        expected: "invalid_link",
      },
      {
        role: "control:alive",
        url: pick(deps.controls.alive),
        expected: "valid",
      },
    ].filter((c) => !up || c.role === "control:alive"); // the bot check would hide the dead one
    for (const [index, check] of checks.entries()) {
      if (index > 0) await sleep(jittered());
      const need: LoadNeed =
        check.role === "control:dead"
          ? { kind: "expected_dead", duringGate: false }
          : { kind: "any", duringGate: true };
      const outcome = await probe(check.url, check.role as LoadRole, need);
      log(`${check.role}: ${outcome.status} (${outcome.reason})`);
      if (outcome.status === check.expected) continue;
      if (
        outcome.notSentWhy === "no_room" ||
        outcome.notSentWhy === "lock_busy"
      ) {
        // Another checker got there first. Nothing was judged; try again shortly.
        await retryShortly(need.kind);
        log(`not starting: ${outcome.reason}`);
        return result;
      }
      stop(
        outcome.notSentWhy
          ? "request_cap"
          : outcome.status === "rate_limited"
            ? "refused"
            : "control_failed",
      );
      log(
        `stopping before the batch: ${check.role} should be ${check.expected} but came back ${outcome.status}; no link was judged`,
      );
      if (gateActive(await state(), now(), policy)) await waitOutGate();
      return result;
    }
    result.controlsPassedAt = now();
  }

  let consecutive = 0;
  while (true) {
    if (deps.shouldStop?.()) {
      stop("signal");
      break;
    }
    if (now() - startedAt >= deps.budgetMs) {
      result.outcome = "budget_exhausted";
      break;
    }
    if (deps.limit > 0 && result.checked >= deps.limit) break;

    const s = await state();
    const t = now();
    const up = gateActive(s, t, policy);
    if (!up && !mayLoad(s, "any", t, policy)) {
      result.waitUntil = nextAllowedAt(s, "any", t, policy);
      log(`ending the batch: ${explainWait(s, "any", t, policy)}`);
      break;
    }
    const allowExpectedDead = !up && mayLoad(s, "expected_dead", t, policy);
    const claim = await deps.claim({
      allowExpectedDead,
      onlyLastAnsweredValid: up,
    });
    if (!claim) {
      if (!allowExpectedDead && (await deps.dueExpectedDead()) > 0) {
        result.waitUntil = nextAllowedAt(s, "expected_dead", t, policy);
        log(
          `ending the batch: only links last answered invalid are left; ${explainWait(s, "expected_dead", t, policy)}`,
        );
      }
      break;
    }

    // The pause between pages counts from the last page anyone loaded on this
    // address (the ledger), not from now: after a long wait, or with another
    // checker in between, the gap is kept without waiting twice.
    await sleep(gapLeft(s.lastLoadAt));
    // A claim that does not say what it is was picked under this filter.
    const need: LoadNeed = {
      kind: claim.lastStatus === "invalid_link" ? "expected_dead" : "any",
      duringGate:
        claim.lastAnswer === undefined ? up : claim.lastAnswer === "valid",
    };
    let outcome = await probe(claim.url, "link", need);

    // Our own connection failed (a timeout, the network changing): Zoom gave no
    // answer, so ask once more after the usual pause instead of leaving the
    // link at the back of the queue. The second try is what gets recorded.
    if (outcome.status === "network_error" && !outcome.notSentWhy) {
      log(
        `no answer (${outcome.reason.split("\n")[0]}) on ${claim.url}; trying once more`,
      );
      await sleep(gapLeft((await state()).lastLoadAt));
      const again = await probe(claim.url, "link", need);
      if (!again.notSentWhy) outcome = again;
    }

    // Another checker spent the room or held the address: put the link back and
    // end the batch with a short wait. Nothing was sent.
    if (
      outcome.notSentWhy === "no_room" ||
      outcome.notSentWhy === "lock_busy"
    ) {
      await deps.release(claim);
      await retryShortly(need.kind);
      log(`ending the batch: ${outcome.reason}`);
      break;
    }

    // Our own cap, not Zoom: the link was never asked about, so it goes back as it was.
    if (outcome.notSentWhy) {
      log(`stopping: ${outcome.reason}`);
      stop("request_cap");
      await deps.release(claim);
      break;
    }

    const settled = await deps.settle(claim, outcome, new Date(now()));
    if (settled.newlyConfirmed) result.newlyConfirmed += 1;

    const warning = isWarning(outcome.kind);
    const throttled =
      (outcome.status === "rate_limited" || outcome.status === "blocked") &&
      !warning;
    // The bot check already up, shown again: that link is probably invalid. Not a refusal.
    const hiddenByGate = up && isGateOutcome(outcome);

    result.checked += 1;
    if (outcome.status === "valid") result.valid += 1;
    else if (outcome.status === "invalid_link") result.invalid += 1;
    else if (warning) result.warnings += 1;
    else if (throttled) result.throttled += 1;
    else if (outcome.status === "network_error") result.errors += 1;
    if (hiddenByGate) result.hidden += 1;

    if (throttled) {
      consecutive += 1;
      if (!hiddenByGate)
        interval = Math.min(MAX_INTERVAL_MS, Math.max(base, interval * 2));
      log(
        `throttled (${outcome.reason}) on ${claim.url}; interval ${interval}ms`,
      );
      // Asking again after a "no" is how a throttle becomes a block.
      if (outcome.status === "rate_limited" && !hiddenByGate) {
        log("stopping: Zoom refused to answer; remaining links stay due");
        stop("refused");
        if (isGateOutcome(outcome)) await waitOutGate();
        break;
      }
      if (consecutive >= maxConsecutive) {
        log(`stopping after ${consecutive} pages in a row without a verdict`);
        stop("consecutive_throttles");
        break;
      }
    } else {
      consecutive = 0;
      interval = Math.max(base, Math.round(interval * 0.75));
      log(
        `${outcome.status}${outcome.kind ? `/${outcome.kind}` : ""}: ${claim.url} (${outcome.reason})`,
      );
    }

    const refusals = result.throttled - result.hidden;
    const ratio = result.checked ? refusals / result.checked : 0;
    if (
      (result.checked >= 10 && ratio >= 0.5) ||
      (result.checked >= minForRatio && ratio > maxRatio)
    ) {
      log(
        `stopping: ${refusals} of ${result.checked} loads were refused (${Math.round(ratio * 100)}%)`,
      );
      stop("throttle_ratio");
      break;
    }
  }

  return result;
}
