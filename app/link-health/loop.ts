/**
 * `--all`: keep running batches until every due link has been checked.
 *
 * Each batch already stops itself before Zoom's bot check (the ledger) and says
 * when it may resume (`waitUntil`). This loop only waits for that time and
 * starts the next batch. It never retries faster than the batch allows, and it
 * gives up on anything that is not "wait and try again".
 *
 * Control links run once per memory window, not once per batch: each dead
 * control is one more invalid link Zoom remembers.
 */
import type { StopReason } from "./batch";

export interface LoopBatchResult {
  /** "failed": the batch threw; its run is marked failed and the loop stops. */
  outcome: "completed" | "budget_exhausted" | "stopped" | "failed";
  stopReason?: StopReason | string;
  checked: number;
  waitUntil?: number;
  controlsPassedAt?: number;
}

export interface LoopDeps {
  /** Runs one batch. `controlsFresh` true means skip the control links. */
  runBatch: (controlsFresh: boolean) => Promise<LoopBatchResult>;
  /** How long a control pass stays good: Zoom's memory window. */
  controlsWindowMs: number;
  /** Slack added after `waitUntil`, so the restart is never early. */
  marginMs?: number;
  shouldStop?: () => boolean;
  log?: (message: string) => void;
  now?: () => number;
  /** Sleeps until the time, or returns early when `shouldStop` turns true. */
  sleepUntil?: (at: number, shouldStop: () => boolean) => Promise<void>;
}

export interface LoopResult {
  batches: number;
  checked: number;
  /** True when the queue ran out: every due link was checked. */
  done: boolean;
  stopReason?: StopReason | "refused_without_wait" | "no_progress" | "failed";
}

/**
 * Waiting out the ledger can take a batch with nothing checked (the wait was
 * already due when it started). Many in a row means the loop is not moving.
 */
const MAX_IDLE_BATCHES = 6;

/** Stops that waiting cannot fix: a person has to look first. */
const FINAL: ReadonlySet<StopReason> = new Set<StopReason>([
  "signal",
  "control_failed",
  "no_controls",
  "request_cap",
  "consecutive_throttles",
  "throttle_ratio",
]);

async function defaultSleepUntil(at: number, shouldStop: () => boolean) {
  while (Date.now() < at && !shouldStop()) {
    await new Promise<void>((resolve) =>
      setTimeout(resolve, Math.min(1000, Math.max(0, at - Date.now()))),
    );
  }
}

function withDefaults(
  deps: Pick<LoopDeps, "now" | "log" | "shouldStop" | "sleepUntil">,
) {
  return {
    now: deps.now ?? Date.now,
    log: deps.log ?? (() => {}),
    shouldStop: deps.shouldStop ?? (() => false),
    sleepUntil: deps.sleepUntil ?? defaultSleepUntil,
  };
}

/** The stops both loops share: a failed batch, a stop that needs a person, or a refusal with no known end. */
function finalStop(
  batch: LoopBatchResult,
  label: string,
  total: LoopResult,
  log: (m: string) => void,
) {
  const after = `after ${total.batches} batches, ${total.checked} links checked`;
  if (batch.outcome === "failed") {
    log(`${label}: a batch failed; stopping ${after}`);
    return "failed";
  }
  if (batch.stopReason && FINAL.has(batch.stopReason as StopReason)) {
    log(`${label}: stopping for good (${batch.stopReason}) ${after}`);
    return batch.stopReason as StopReason;
  }
  if (batch.stopReason === "refused" && batch.waitUntil === undefined) {
    log(
      `${label}: Zoom refused without a known bot check; stopping so a person can look`,
    );
    return "refused_without_wait";
  }
  return undefined;
}

export async function runAll(deps: LoopDeps): Promise<LoopResult> {
  const { now, log, shouldStop, sleepUntil } = withDefaults(deps);
  const margin = deps.marginMs ?? 5_000;

  const total: LoopResult = { batches: 0, checked: 0, done: false };
  let controlsAt: number | undefined;
  let idle = 0;

  while (!shouldStop()) {
    const fresh =
      controlsAt !== undefined && now() - controlsAt < deps.controlsWindowMs;
    const batch = await deps.runBatch(fresh);
    total.batches += 1;
    total.checked += batch.checked;
    if (batch.controlsPassedAt !== undefined)
      controlsAt = batch.controlsPassedAt;

    total.stopReason = finalStop(batch, "all", total, log);
    if (total.stopReason) return total;
    idle = batch.checked === 0 ? idle + 1 : 0;
    if (idle >= MAX_IDLE_BATCHES) {
      total.stopReason = "no_progress";
      log(
        `all: ${idle} batches in a row checked nothing; stopping so a person can look`,
      );
      return total;
    }
    if (batch.waitUntil !== undefined) {
      const at = batch.waitUntil + margin;
      log(
        `all: waiting until ${new Date(at).toISOString()} (${Math.round((at - now()) / 1000)} s)`,
      );
      await sleepUntil(at, shouldStop);
      continue;
    }
    if (batch.outcome === "budget_exhausted") continue;

    total.done = true;
    log(
      `all: done; ${total.checked} links checked in ${total.batches} batches`,
    );
    return total;
  }

  total.stopReason = "signal";
  return total;
}

export interface ServeDeps {
  /** Runs one batch. `controlsFresh` true means skip the control links. */
  runBatch: (controlsFresh: boolean) => Promise<LoopBatchResult>;
  /**
   * When there is due work the ledger allows (epoch ms; now or earlier means
   * go), or null when nothing is due. "Check now" requests are due at once.
   */
  nextRunAt: (controlsFresh: boolean) => Promise<number | null>;
  /** Tell the website a checker is alive, and when its controls last passed. */
  heartbeat: (controlsPassedAt?: number) => Promise<void>;
  controlsWindowMs: number;
  /** How often to look for new requests while idle. */
  pollMs?: number;
  heartbeatMs?: number;
  shouldStop?: () => boolean;
  log?: (message: string) => void;
  now?: () => number;
  sleepUntil?: (at: number, shouldStop: () => boolean) => Promise<void>;
}

/**
 * `--serve`: the always-on checker behind "Check now". Like `runAll`, but it
 * never finishes: while nothing is due, or while Zoom's cooldown runs, it looks
 * again every `pollMs` instead of sleeping for the whole wait, so a request
 * that may load now is loaded now. Every load still goes through `runBatch`,
 * the ledger and the lock; the stops that need a person end it the same way.
 */
export async function serve(deps: ServeDeps): Promise<LoopResult> {
  const { now, log, shouldStop, sleepUntil } = withDefaults(deps);
  const pollMs = deps.pollMs ?? 3_000;
  const heartbeatMs = deps.heartbeatMs ?? 30_000;

  const total: LoopResult = { batches: 0, checked: 0, done: false };
  let controlsAt: number | undefined;
  let lastBeat = -Infinity;
  // After a batch that checked nothing, do not start another before this.
  let holdUntil = 0;

  while (!shouldStop()) {
    if (now() - lastBeat >= heartbeatMs) {
      await deps.heartbeat(controlsAt);
      lastBeat = now();
    }
    const fresh =
      controlsAt !== undefined && now() - controlsAt < deps.controlsWindowMs;
    const at = now() >= holdUntil ? await deps.nextRunAt(fresh) : null;
    if (at === null || at > now()) {
      await sleepUntil(now() + pollMs, shouldStop);
      continue;
    }

    const batch = await deps.runBatch(fresh);
    total.batches += 1;
    total.checked += batch.checked;
    if (batch.controlsPassedAt !== undefined)
      controlsAt = batch.controlsPassedAt;
    await deps.heartbeat(controlsAt);
    lastBeat = now();

    total.stopReason = finalStop(batch, "serve", total, log);
    if (total.stopReason) return total;
    // A batch that loaded nothing would only be repeated: wait as it says.
    if (batch.checked === 0) holdUntil = batch.waitUntil ?? now() + 60_000;
  }

  total.stopReason = "signal";
  return total;
}
