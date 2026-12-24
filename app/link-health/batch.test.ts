import assert from "node:assert/strict";
import test from "node:test";

import {
  nextStartIntervalMs,
  runBatch,
  type BatchDeps,
  type ClaimFilter,
  type Controls,
} from "./batch";
import {
  DEFAULT_LEDGER_POLICY as P,
  MemoryLedgerStore,
  mayLoad,
  nextAllowedAt,
  type LedgerState,
} from "./ledger";
import { runAll, serve, type LoopBatchResult } from "./loop";
import { MemoryLockStore } from "./lock";
import type { ProbeOutcome } from "./probe.server";

// A fake Zoom and a fake queue; no database.

const MIN = 60_000;
const ALIVE = "https://zoom.us/j/11111111111";
const DEAD = "https://zoom.us/j/22222222222";
const controls: Controls = { alive: [ALIVE], dead: [DEAD] };

const answer = (
  status: ProbeOutcome["status"],
  extra: Partial<ProbeOutcome> = {},
): ProbeOutcome => ({
  status,
  reason:
    status === "rate_limited"
      ? "Zoom showed the generic join form instead of an answer"
      : status,
  httpStatus: 200,
  durationMs: 1,
  ...extra,
});

interface Link {
  url: string;
  /** What Zoom will say. */
  truth: ProbeOutcome;
  status?: string;
  lastAnswer?: string;
}

function harness(
  links: Link[],
  options: Partial<BatchDeps<Link>> & { gateAfter?: number } = {},
) {
  let clock = Date.parse("2026-12-23T12:00:00Z");
  const store = new MemoryLedgerStore();
  const sent: string[] = [];
  const filters: ClaimFilter[] = [];
  const released: string[] = [];
  const queue = [...links];
  // A fake Zoom with the measured rule: the 11th invalid answer within 20.65 min is hidden.
  const zoomInvalid: number[] = [];
  let gateUntil = 0;
  const zoom = async (url: string): Promise<ProbeOutcome> => {
    sent.push(url);
    const truth =
      url === ALIVE
        ? answer("valid")
        : url === DEAD
          ? answer("invalid_link")
          : links.find((l) => l.url === url)!.truth;
    if (truth.status !== "invalid_link" || truth.kind === "address_not_found")
      return truth;
    if (clock < gateUntil) return answer("rate_limited");
    const recent = zoomInvalid.filter((t) => clock - t < 20.65 * MIN);
    if (recent.length >= (options.gateAfter ?? 10)) {
      gateUntil = clock + 60 * MIN;
      return answer("rate_limited");
    }
    zoomInvalid.push(clock);
    return truth;
  };
  const deps: BatchDeps<Link> = {
    claim: async (filter) => {
      filters.push(filter);
      const i = queue.findIndex(
        (l) =>
          (filter.allowExpectedDead || l.status !== "invalid_link") &&
          (!filter.onlyLastAnsweredValid || l.lastAnswer === "valid"),
      );
      return i < 0 ? null : queue.splice(i, 1)[0];
    },
    settle: async () => ({ newlyConfirmed: false }),
    release: async (l) => {
      released.push(l.url);
      queue.unshift(l); // back in the queue, untouched
    },
    dueExpectedDead: async () =>
      queue.filter((l) => l.status === "invalid_link").length,
    probe: zoom,
    store,
    controls,
    intervalMs: 20_000,
    budgetMs: 10 * 60 * MIN,
    limit: 0,
    jitter: 0,
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
    ...options,
  };
  return {
    deps,
    store,
    sent,
    filters,
    released,
    advance: (ms: number) => (clock += ms),
    now: () => clock,
  };
}

const dead = (n: number, prefix = 3): Link[] =>
  Array.from({ length: n }, (_, i) => ({
    url: `https://zoom.us/j/${prefix}${String(i).padStart(10, "0")}`,
    truth: answer("invalid_link", { kind: "not_found" }),
  }));
const alive = (n: number): Link[] =>
  Array.from({ length: n }, (_, i) => ({
    url: `https://zoom.us/j/5${String(i).padStart(10, "0")}`,
    truth: answer("valid", { kind: "pre_join" }),
    lastAnswer: "valid",
  }));

// --- ledger rules ------------------------------------------------------------

const state = (
  invalid: number[],
  gateAt: number | null = null,
): LedgerState => ({ invalid, gateAt, loads: 0 });

test("suspects stop at 8 remembered invalid answers, any link at 9", () => {
  const t = 1_000 * MIN;
  const eight = state(Array.from({ length: 8 }, (_, i) => t - i * MIN));
  assert.equal(mayLoad(eight, "expected_dead", t), false);
  assert.equal(mayLoad(eight, "any", t), true);
  const nine = state(Array.from({ length: 9 }, (_, i) => t - i * MIN));
  assert.equal(mayLoad(nine, "any", t), false);
});

test("the resume time is when enough of the oldest have aged out (23 min each)", () => {
  const t = 1_000 * MIN;
  const nine = state(Array.from({ length: 9 }, (_, i) => t - (8 - i) * MIN)); // oldest t-8min
  assert.equal(nextAllowedAt(nine, "any", t), t - 8 * MIN + P.windowMs);
  assert.equal(
    nextAllowedAt(nine, "expected_dead", t),
    t - 7 * MIN + P.windowMs,
  );
});

test("after a bot check nothing is allowed for 62 min", () => {
  const t = 1_000 * MIN;
  const s = state([], t - 10 * MIN);
  assert.equal(mayLoad(s, "any", t), false);
  assert.equal(nextAllowedAt(s, "any", t), t - 10 * MIN + P.gateHoldMs);
});

// --- the batch ---------------------------------------------------------------

test("no control links: nothing is checked", async () => {
  const h = harness(alive(3), { controls: null });
  const r = await runBatch(h.deps);
  assert.equal(r.stopReason, "no_controls");
  assert.deepEqual(h.sent, []);
});

test("a control with the wrong answer stops the batch before any link is judged", async () => {
  const h = harness(alive(3), { probe: async () => answer("valid") }); // dead control says valid
  const r = await runBatch(h.deps);
  assert.equal(r.stopReason, "control_failed");
  assert.equal(h.filters.length, 0);
});

test("a batch of invalid links never gives Zoom a 10th invalid answer, and says when to resume", async () => {
  const h = harness(dead(20));
  const r = await runBatch(h.deps);
  const invalid = h.store.rows
    .filter((x) => x.kind === "invalid")
    .map((x) => x.at);
  assert.equal(invalid.length, 9); // dead control + 8 links; never 10
  assert.equal(
    h.store.rows.filter((x) => x.kind === "gate").length,
    0,
    "no bot check",
  );
  assert.equal(r.waitUntil, invalid[0] + P.windowMs);
  assert.equal(r.invalid, 8);
});

test("back-to-back batches resume at the calculated time with 0 bot checks", async () => {
  const links = dead(30);
  const h = harness(links);
  let gates = 0;
  let judged = 0;
  for (let run = 0; run < 20 && judged < links.length; run++) {
    const r = await runBatch(h.deps);
    judged += r.invalid;
    gates += h.store.rows.filter((x) => x.kind === "gate").length;
    if (r.waitUntil) h.advance(Math.max(0, r.waitUntil - h.now()));
  }
  assert.equal(gates, 0);
  assert.equal(judged, links.length);
});

test("with no room for an invalid answer, working links are still checked", async () => {
  const links = [
    ...dead(12).map((l) => ({ ...l, status: "invalid_link" })),
    ...alive(5),
  ];
  const h = harness(links);
  const r = await runBatch(h.deps);
  assert.equal(r.valid, 5);
  assert.equal(r.invalid, 7); // dead control + 7 = 8, then suspects wait
  assert.ok(r.waitUntil);
});

test("while the bot check is up: only links last answered valid, and no dead control", async () => {
  const links = [...dead(3), ...alive(3)];
  const h = harness(links);
  await h.store.record("gate", h.now() - 5 * MIN);
  const r = await runBatch(h.deps);
  assert.ok(!h.sent.includes(DEAD));
  assert.ok(
    h.filters.every((f) => f.onlyLastAnsweredValid && !f.allowExpectedDead),
  );
  assert.equal(r.valid, 3);
  assert.equal(r.checked, 3);
});

test("a link hidden by a bot check already up is not a refusal; a new bot check is", async () => {
  // Already up: the hidden link does not stop the run.
  const links = [{ ...dead(1)[0], lastAnswer: "valid" }, ...alive(2)];
  const h = harness(links, { gateAfter: 0 });
  await h.store.record("gate", h.now() - 5 * MIN);
  const r = await runBatch(h.deps);
  assert.equal(r.outcome, "completed");
  assert.equal(r.hidden, 1);
  assert.equal(
    nextStartIntervalMs({
      baseIntervalMs: 20_000,
      lastRun: { checked: r.checked, throttled: r.throttled, hidden: r.hidden },
    }).backedOff,
    false,
  );

  // Not up yet: the first bot check stops the run at once.
  const h2 = harness(dead(5), { gateAfter: 1 });
  const r2 = await runBatch(h2.deps);
  assert.equal(r2.stopReason, "refused");
  assert.equal(r2.gated, true);
});

test("🟠 warnings are answers, not throttles", async () => {
  const warn: Link[] = Array.from({ length: 6 }, (_, i) => ({
    url: `https://zoom.us/j/7${String(i).padStart(10, "0")}`,
    truth: answer("blocked", {
      kind: i % 2 ? "external_meeting" : "registration_open",
      reason: "maybe invalid",
    }),
  }));
  const h = harness(warn);
  const r = await runBatch(h.deps);
  assert.equal(r.outcome, "completed");
  assert.equal(r.warnings, 6);
  assert.equal(r.throttled, 0);
});

test("four unreadable pages in a row stop the run", async () => {
  const odd: Link[] = Array.from({ length: 8 }, (_, i) => ({
    url: `https://zoom.us/j/8${String(i).padStart(10, "0")}`,
    truth: answer("blocked", { reason: "no recognisable verdict" }),
  }));
  const r = await runBatch(harness(odd).deps);
  assert.equal(r.stopReason, "consecutive_throttles");
  assert.equal(r.checked, 4);
});

test("an address that does not exist is invalid but never counted against Zoom", async () => {
  const nx: Link[] = Array.from({ length: 12 }, (_, i) => ({
    url: `https://04web.zoom.us/j/9${String(i).padStart(10, "0")}`,
    truth: answer("invalid_link", { kind: "address_not_found" }),
  }));
  const h = harness(nx);
  const r = await runBatch(h.deps);
  assert.equal(r.invalid, 12);
  assert.equal(h.store.rows.filter((x) => x.kind === "invalid").length, 1); // the dead control only
});

test("the daily page-load cap stops the run and puts the link back untouched", async () => {
  const h = harness(alive(5), { policy: { ...P, dailyLoadCap: 3 } });
  const r = await runBatch(h.deps);
  assert.equal(r.stopReason, "request_cap");
  assert.equal(h.sent.length, 3); // 2 controls + 1 link
  assert.equal(h.released.length, 1);
});

test("the next run starts slower only after real refusals", () => {
  assert.deepEqual(
    nextStartIntervalMs({ baseIntervalMs: 20_000, lastRun: null }),
    { intervalMs: 20_000, backedOff: false },
  );
  assert.equal(
    nextStartIntervalMs({
      baseIntervalMs: 20_000,
      lastRun: { checked: 20, throttled: 12, hidden: 12 },
    }).backedOff,
    false,
  );
  assert.equal(
    nextStartIntervalMs({
      baseIntervalMs: 20_000,
      lastRun: { checked: 20, throttled: 12, hidden: 2 },
    }).backedOff,
    true,
  );
});

// --- --all: batches in a loop ------------------------------------------------

test("--all checks every link with 0 bot checks, and runs the controls once per window", async () => {
  // 80 invalid and 120 working links, interleaved the way a real account is.
  const links: Link[] = [];
  const d = dead(80);
  const a = alive(120);
  for (let i = 0; i < 200; i++) links.push(i % 5 < 2 ? d.shift()! : a.shift()!);
  const h = harness(links, { budgetMs: 45 * MIN });
  const controlRuns: number[] = [];
  let probed = 0;
  const total = await runAll({
    runBatch: async (controlsFresh) => {
      const before = h.sent.length;
      const r = await runBatch({ ...h.deps, controlsFresh });
      if (r.controlsPassedAt !== undefined)
        controlRuns.push(r.controlsPassedAt);
      probed += h.sent.length - before;
      return r;
    },
    controlsWindowMs: P.windowMs,
    now: h.now,
    sleepUntil: async (at) => {
      h.advance(Math.max(0, at - h.now()));
    },
  });

  assert.equal(total.done, true);
  assert.equal(total.checked, 200, "every link judged once");
  assert.equal(
    h.store.rows.filter((x) => x.kind === "gate").length,
    0,
    "no bot check",
  );
  assert.ok(total.batches > 1, "more than one batch was needed");
  assert.ok(controlRuns.length < total.batches, "controls skipped while fresh");
  for (let i = 1; i < controlRuns.length; i++) {
    assert.ok(
      controlRuns[i] - controlRuns[i - 1] >= P.windowMs,
      "never twice inside one window",
    );
  }
  assert.equal(probed, 200 + controlRuns.length * 2);
});

test("--all stops for good on a failed control and does not wait", async () => {
  const h = harness(alive(3), { probe: async () => answer("valid") });
  let waited = false;
  const total = await runAll({
    runBatch: (controlsFresh) => runBatch({ ...h.deps, controlsFresh }),
    controlsWindowMs: P.windowMs,
    now: h.now,
    sleepUntil: async () => {
      waited = true;
    },
  });
  assert.equal(total.stopReason, "control_failed");
  assert.equal(total.done, false);
  assert.equal(waited, false);
});

test("--all stops when batches keep checking nothing", async () => {
  let calls = 0;
  const total = await runAll({
    runBatch: async () => {
      calls += 1;
      return { outcome: "completed", checked: 0, waitUntil: 0 };
    },
    controlsWindowMs: P.windowMs,
    now: () => 0,
    sleepUntil: async () => {},
  });
  assert.equal(total.stopReason, "no_progress");
  assert.equal(calls, 6);
});

test("--all stops on a refusal with no known bot check, but waits out a known one", async () => {
  const refused = await runAll({
    runBatch: async () => ({
      outcome: "stopped",
      stopReason: "refused",
      checked: 1,
    }),
    controlsWindowMs: P.windowMs,
    sleepUntil: async () => {},
  });
  assert.equal(refused.stopReason, "refused_without_wait");

  const results: LoopBatchResult[] = [
    { outcome: "stopped", stopReason: "refused", checked: 3, waitUntil: 1_000 },
    { outcome: "completed", checked: 4 },
  ];
  const waits: number[] = [];
  const gated = await runAll({
    runBatch: async () => results.shift()!,
    controlsWindowMs: P.windowMs,
    marginMs: 5,
    now: () => 0,
    sleepUntil: async (at) => {
      waits.push(at);
    },
  });
  assert.equal(gated.done, true);
  assert.equal(gated.checked, 7);
  assert.deepEqual(waits, [1_005]);
});

// --- several checkers at once (lock.ts) --------------------------------------

/** Most invalid answers the ledger ever held inside one memory window. */
function peakInvalid(rows: { kind: string; at: number }[]): number {
  const times = rows.filter((r) => r.kind === "invalid").map((r) => r.at);
  return Math.max(
    0,
    ...times.map(
      (t) => times.filter((u) => u <= t && t - u < P.windowMs).length,
    ),
  );
}

async function parallelRun(withLockStore: boolean) {
  // 200 links, 80 of them known invalid, checked by three batches at once.
  const links: Link[] = [];
  const d = dead(80).map((l) => ({
    ...l,
    status: "invalid_link",
    lastStatus: "invalid_link",
  }));
  const a = alive(120);
  for (let i = 0; i < 200; i++) links.push(i % 5 < 2 ? d.shift()! : a.shift()!);
  const h = harness(links, { budgetMs: 45 * MIN, controlsFresh: true });
  // Each page takes a moment, during which the other checkers run.
  const probe = h.deps.probe;
  h.deps.probe = async (url) => {
    await new Promise((r) => setImmediate(r));
    return probe(url);
  };
  // Waiting yields to the other checkers too, as real timers do; otherwise one
  // checker's waits could run the shared fake clock past another's lock lease
  // in the middle of a single page load.
  const tick = h.deps.sleep!;
  h.deps.sleep = async (ms) => {
    await new Promise((r) => setImmediate(r));
    await tick(ms);
  };
  const locks = new MemoryLockStore();
  const checker = (holder: string) =>
    runAll({
      runBatch: (controlsFresh) =>
        runBatch({
          ...h.deps,
          controlsFresh,
          lock: withLockStore
            ? { store: locks, route: "direct", holder }
            : undefined,
        }),
      controlsWindowMs: P.windowMs,
      now: h.now,
      sleepUntil: async (at) => {
        while (h.now() < at) await h.deps.sleep!(1_000);
      },
    });
  const totals = await Promise.all([checker("a"), checker("b"), checker("c")]);
  // A checker can finish while another still holds a link it then puts back;
  // the next run picks those up, as the always-on worker would.
  totals.push(await checker("d"));
  return { h, totals };
}

test("three checkers at once, with the lock: never more than 8 invalid answers in a window, 0 bot checks", async () => {
  const { h, totals } = await parallelRun(true);
  assert.equal(
    totals.reduce((n, t) => n + t.checked, 0),
    200,
    JSON.stringify(totals),
  );
  const links = h.sent.filter((u) => u !== ALIVE && u !== DEAD);
  assert.equal(new Set(links).size, 200, "no link loaded twice");
  // Whichever checker finished the queue is done; the others ran out of work.
  assert.ok(
    totals.some((t) => t.done),
    JSON.stringify(totals),
  );
  assert.ok(
    totals.every((t) => t.done || t.stopReason === "no_progress"),
    JSON.stringify(totals),
  );
  assert.ok(
    peakInvalid(h.store.rows) <= P.expectedDeadMax,
    `peak ${peakInvalid(h.store.rows)}`,
  );
  assert.equal(
    h.store.rows.filter((x) => x.kind === "gate").length,
    0,
    "no bot check",
  );
});

test("the same three checkers without the lock overspend the allowance (the race is real)", async () => {
  const { h } = await parallelRun(false);
  assert.ok(
    peakInvalid(h.store.rows) > P.expectedDeadMax,
    `peak ${peakInvalid(h.store.rows)}`,
  );
});

// --- --serve: the always-on checker behind "Check now" -----------------------

test("--serve loads a request made while idle within one poll, and keeps the controls fresh", async () => {
  const request = alive(1)[0];
  const h = harness([request]);
  const queue: Link[] = [];
  const loadedAt: number[] = [];
  const beats: (number | undefined)[] = [];
  let stop = false;
  const deps: BatchDeps<Link> = {
    ...h.deps,
    claim: async () => queue.shift() ?? null,
    probe: async (url) => {
      if (url === request.url) loadedAt.push(h.now());
      return h.deps.probe(url);
    },
  };
  // The person clicks "Check now" 10 minutes in; stop 40 minutes later.
  const clickAt = h.now() + 10 * MIN;
  const endAt = clickAt + 40 * MIN;
  const controlRuns: number[] = [];
  const total = await serve({
    runBatch: async (controlsFresh) => {
      const r = await runBatch({ ...deps, controlsFresh });
      if (r.controlsPassedAt !== undefined)
        controlRuns.push(r.controlsPassedAt);
      return r;
    },
    nextRunAt: async () => (queue.length ? h.now() : null),
    heartbeat: async (at) => void beats.push(at),
    controlsWindowMs: P.windowMs,
    pollMs: 3_000,
    now: h.now,
    shouldStop: () => stop,
    sleepUntil: async (at) => {
      h.advance(Math.max(0, at - h.now()));
      if (h.now() >= clickAt && !queue.includes(request) && !loadedAt.length)
        queue.push(request);
      if (h.now() >= endAt) stop = true;
    },
  });
  assert.equal(total.checked, 1);
  assert.equal(loadedAt.length, 1);
  // One poll (3 s) + the controls (two paced loads) + the paced link load.
  assert.ok(
    loadedAt[0] - clickAt <= 3_000 + 3 * 20_000,
    `took ${loadedAt[0] - clickAt} ms`,
  );
  assert.equal(
    controlRuns.length,
    1,
    "controls ran once, before the first load",
  );
  assert.ok(beats.length >= 40 * 2, "heartbeat every 30 s");
});

test("--serve does not load a request before the ledger allows it", async () => {
  const h = harness([]);
  const request = dead(1)[0];
  const queue: Link[] = [request];
  const allowedAt = h.now() + 7 * MIN;
  const loadedAt: number[] = [];
  let stop = false;
  await serve({
    runBatch: async () => {
      const link = queue.shift();
      if (link) loadedAt.push(h.now());
      return { outcome: "completed", checked: link ? 1 : 0 };
    },
    nextRunAt: async () => (queue.length ? allowedAt : null),
    heartbeat: async () => {},
    controlsWindowMs: P.windowMs,
    now: h.now,
    shouldStop: () => stop,
    sleepUntil: async (at) => {
      h.advance(Math.max(0, at - h.now()));
      if (h.now() > allowedAt + MIN) stop = true;
    },
  });
  assert.equal(loadedAt.length, 1);
  assert.ok(loadedAt[0] >= allowedAt, "not before the cooldown");
  assert.ok(loadedAt[0] - allowedAt <= 3_000, "within one poll after it");
});

test("--serve stops for good on a failed control", async () => {
  const total = await serve({
    runBatch: async () => ({
      outcome: "stopped",
      stopReason: "control_failed",
      checked: 0,
    }),
    nextRunAt: async () => 0,
    heartbeat: async () => {},
    controlsWindowMs: P.windowMs,
    sleepUntil: async () => {},
  });
  assert.equal(total.stopReason, "control_failed");
});

test("the pause between pages counts from the last load anyone made, not from now", async () => {
  for (const [agoMs, expectedWait] of [
    [5_000, 15_000],
    [4 * MIN, 0],
  ] as const) {
    const link = alive(1)[0];
    const h = harness([link], { controlsFresh: true });
    await h.store.record("load", h.now() - agoMs);
    const start = h.now();
    let loadedAt = 0;
    const probe = h.deps.probe;
    await runBatch({
      ...h.deps,
      probe: async (url) => ((loadedAt = h.now()), probe(url)),
    });
    assert.equal(loadedAt - start, expectedWait, `last load ${agoMs} ms ago`);
  }
});

test("a page that fails to load is tried once more right away; the second answer is recorded", async () => {
  const flaky = alive(1)[0];
  const settled: string[] = [];
  const at: number[] = [];
  let tries = 0;
  const h = harness([flaky], { controlsFresh: true });
  const zoom = h.deps.probe;
  await runBatch({
    ...h.deps,
    probe: async (url, ...rest) => {
      if (url === flaky.url) at.push(h.now());
      return url === flaky.url && tries++ === 0
        ? answer("network_error")
        : zoom(url, ...rest);
    },
    settle: async (_l, outcome) => (
      settled.push(outcome.status),
      { newlyConfirmed: false }
    ),
  });
  assert.equal(tries, 2);
  assert.deepEqual(settled, ["valid"]);
  assert.equal(at[1] - at[0], 20_000, "the usual pause between the two tries");
});

test("two failed loads in a row: recorded as no answer, never invalid, and not tried a third time", async () => {
  const flaky = alive(1)[0];
  const settled: string[] = [];
  let tries = 0;
  const h = harness([flaky], { controlsFresh: true });
  const zoom = h.deps.probe;
  await runBatch({
    ...h.deps,
    probe: async (url, ...rest) =>
      url === flaky.url
        ? (tries++, answer("network_error"))
        : zoom(url, ...rest),
    settle: async (_l, outcome) => (
      settled.push(outcome.status),
      { newlyConfirmed: false }
    ),
  });
  assert.equal(tries, 2);
  assert.deepEqual(settled, ["network_error"]);
});
