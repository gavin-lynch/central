/**
 * One Zoom page load at a time per outgoing address, across every process.
 *
 * `runBatch` reads the ledger, loads a page, then records the answer. Two
 * checkers doing that at once (the scheduled run and a "Check now" worker, say)
 * could each see room for one more invalid answer and both spend it. Holding
 * this lock from "read the ledger" to "record the answer" makes that atomic.
 *
 * A lease, not a mutex: a holder that crashes frees the address when its lease
 * runs out. Where the lock lives (Mongo `LinkCheckLock` in production, memory
 * in tests) is a `LockStore`.
 */

export interface LockStore {
  /** Take the lock for `route` if it is free or its lease ran out. True if taken. */
  acquire(
    route: string,
    holder: string,
    leaseMs: number,
    now: number,
  ): Promise<boolean>;
  /** Free it, only if `holder` still holds it. */
  release(route: string, holder: string): Promise<void>;
}

export interface LockOptions {
  store: LockStore;
  route: string;
  holder: string;
  /** How long one hold may last before another process may take over. */
  leaseMs?: number;
  /** Give up after waiting this long; nothing is sent. */
  waitMs?: number;
  pollMs?: number;
}

export const DEFAULT_LOCK_LEASE_MS = 90_000;

/**
 * Run `fn` holding the lock. Returns `{ ran: false }` if the lock stayed taken
 * for `waitMs`: the caller must not load anything then.
 */
export async function withLock<T>(
  options: LockOptions,
  fn: () => Promise<T>,
  clock: { now?: () => number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<{ ran: true; value: T } | { ran: false }> {
  const now = clock.now ?? Date.now;
  const sleep =
    clock.sleep ??
    ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const leaseMs = options.leaseMs ?? DEFAULT_LOCK_LEASE_MS;
  const waitMs = options.waitMs ?? 60_000;
  const pollMs = options.pollMs ?? 500;
  const start = now();
  while (
    !(await options.store.acquire(
      options.route,
      options.holder,
      leaseMs,
      now(),
    ))
  ) {
    if (now() - start >= waitMs) return { ran: false };
    await sleep(pollMs);
  }
  try {
    return { ran: true, value: await fn() };
  } finally {
    await options.store.release(options.route, options.holder);
  }
}

/** In-memory store, for tests and one-process scripts. */
export class MemoryLockStore implements LockStore {
  held = new Map<string, { holder: string; expiresAt: number }>();

  async acquire(
    route: string,
    holder: string,
    leaseMs: number,
    now: number,
  ): Promise<boolean> {
    const current = this.held.get(route);
    if (current && current.expiresAt > now && current.holder !== holder)
      return false;
    this.held.set(route, { holder, expiresAt: now + leaseMs });
    return true;
  }

  async release(route: string, holder: string): Promise<void> {
    if (this.held.get(route)?.holder === holder) this.held.delete(route);
  }
}
