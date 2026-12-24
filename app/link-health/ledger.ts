/**
 * What Zoom has seen from this address recently, and therefore whether the
 * next page load is safe. Pure rules over a small state; where the state lives
 * (Mongo `LinkCheckLedger` in production, memory in tests) is a `LedgerStore`.
 *
 * What Zoom does (measured 2026-12-21..22):
 *   - After 10 invalid-link answers inside a sliding window of about 20.65 min,
 *     the 11th is hidden behind a name form + CAPTCHA ("the bot check").
 *   - The bot check lasts 58–60 min. Working links do not count and are still
 *     answered while it is up.
 *
 * So, before each load:
 *   - a link expected to be invalid needs fewer than `expectedDeadMax` (8)
 *     invalid answers in the window; any other link fewer than `anyMax` (9);
 *   - for `gateHoldMs` after a bot check, only links last answered valid.
 */

export interface LedgerPolicy {
  /** How long Zoom remembers an invalid answer: 20.85 min (upper bound) + 2. */
  windowMs: number;
  expectedDeadMax: number;
  anyMax: number;
  /** 58–60 min measured, plus 2. */
  gateHoldMs: number;
  /** Most page loads per rolling 24 h, whatever else allows. 0 = no cap. */
  dailyLoadCap: number;
}

export const DEFAULT_LEDGER_POLICY: LedgerPolicy = {
  windowMs: 23 * 60_000,
  expectedDeadMax: 8,
  anyMax: 9,
  gateHoldMs: 62 * 60_000,
  dailyLoadCap: Number(process.env.PROBE_DAILY_LOAD_CAP ?? 2400),
};

/** Recent history, as epoch milliseconds. */
export interface LedgerState {
  /** Invalid answers that reached Zoom. */
  invalid: number[];
  /** Latest bot check, if any. */
  gateAt: number | null;
  /** Page loads in the last 24 h. */
  loads: number;
  /** When the latest page load (by any process) was answered. */
  lastLoadAt?: number | null;
}

export interface LedgerStore {
  /** Everything since `since` that the rules need. */
  load(since: number): Promise<LedgerState>;
  record(kind: "load" | "invalid" | "gate", at: number): Promise<void>;
}

export type LoadKind = "expected_dead" | "any";

export function invalidInWindow(
  state: LedgerState,
  now: number,
  policy = DEFAULT_LEDGER_POLICY,
): number {
  return state.invalid.filter((t) => now - t < policy.windowMs).length;
}

export function gateActive(
  state: LedgerState,
  now: number,
  policy = DEFAULT_LEDGER_POLICY,
): boolean {
  return state.gateAt !== null && now - state.gateAt < policy.gateHoldMs;
}

export function capReached(
  state: LedgerState,
  policy = DEFAULT_LEDGER_POLICY,
): boolean {
  return policy.dailyLoadCap > 0 && state.loads >= policy.dailyLoadCap;
}

export function mayLoad(
  state: LedgerState,
  kind: LoadKind,
  now: number,
  policy = DEFAULT_LEDGER_POLICY,
): boolean {
  if (gateActive(state, now, policy)) return false;
  const max = kind === "expected_dead" ? policy.expectedDeadMax : policy.anyMax;
  return invalidInWindow(state, now, policy) < max;
}

/** The earliest time a link of this kind may be loaded (now, if it may). */
export function nextAllowedAt(
  state: LedgerState,
  kind: LoadKind,
  now: number,
  policy = DEFAULT_LEDGER_POLICY,
): number {
  let t = now;
  if (gateActive(state, t, policy) && state.gateAt !== null)
    t = state.gateAt + policy.gateHoldMs;
  const max = kind === "expected_dead" ? policy.expectedDeadMax : policy.anyMax;
  const remembered = state.invalid
    .filter((d) => t - d < policy.windowMs)
    .sort((a, b) => a - b);
  // Enough of the oldest must age out to leave room for one more.
  const excess = remembered.length - max + 1;
  if (excess > 0) t = Math.max(t, remembered[excess - 1] + policy.windowMs);
  return t;
}

/**
 * Zoom's bot check is per outgoing address, so with several routes (proxies)
 * the next batch takes the one that may load soonest; ties keep the configured
 * order. A route with a bot check up therefore drops out until it clears,
 * instead of the whole run waiting an hour. `at` is when that route is ready.
 */
export function pickRoute(
  routes: { name: string; state: LedgerState }[],
  now: number,
  policy = DEFAULT_LEDGER_POLICY,
): { name: string; at: number } | null {
  let best: { name: string; at: number } | null = null;
  for (const route of routes) {
    if (capReached(route.state, policy)) continue;
    const at = nextAllowedAt(route.state, "expected_dead", now, policy);
    if (!best || at < best.at) best = { name: route.name, at };
  }
  return best;
}

/** How far back `LedgerStore.load` must look for these rules. */
export function lookback(now: number, policy = DEFAULT_LEDGER_POLICY): number {
  return now - Math.max(policy.windowMs, policy.gateHoldMs, 24 * 60 * 60_000);
}

/** One line for the log: why the batch is waiting, and until when. */
export function explainWait(
  state: LedgerState,
  kind: LoadKind,
  now: number,
  policy = DEFAULT_LEDGER_POLICY,
): string {
  const at = new Date(nextAllowedAt(state, kind, now, policy)).toISOString();
  if (gateActive(state, now, policy) && state.gateAt !== null) {
    return `bot check seen at ${new Date(state.gateAt).toISOString()}; resume ${at}`;
  }
  return `${invalidInWindow(state, now, policy)} invalid answers remembered; resume ${at}`;
}

/** Zoom's bot check, as `classifyRenderedPage` reports it. */
export function isGateOutcome(outcome: {
  status: string;
  reason: string;
}): boolean {
  return (
    outcome.status === "rate_limited" &&
    /generic join form/i.test(outcome.reason)
  );
}

export type LedgerRow = { kind: string; at: number };

/** The state the rules need, from every row since `lookback` (24 h, so `loads` is the rolling day). */
export function toLedgerState(rows: LedgerRow[]): LedgerState {
  const at = (kind: string) =>
    rows.filter((r) => r.kind === kind).map((r) => r.at);
  const loads = at("load");
  const gates = at("gate");
  return {
    invalid: at("invalid"),
    gateAt: gates.length ? Math.max(...gates) : null,
    loads: loads.length,
    lastLoadAt: Math.max(0, ...loads) || null,
  };
}

/** In-memory store, for tests and one-off scripts. */
export class MemoryLedgerStore implements LedgerStore {
  rows: { kind: "load" | "invalid" | "gate"; at: number }[] = [];

  async load(since: number): Promise<LedgerState> {
    return toLedgerState(this.rows.filter((r) => r.at >= since));
  }

  async record(kind: "load" | "invalid" | "gate", at: number): Promise<void> {
    this.rows.push({ kind, at });
  }
}
