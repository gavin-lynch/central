import assert from "node:assert/strict";
import test from "node:test";

import { runBatch, type ClaimFilter } from "./batch";
import {
  DEFAULT_LEDGER_POLICY as P,
  MemoryLedgerStore,
  pickRoute,
  type LedgerState,
} from "./ledger";
import { LoadHistory, type LoadEvent } from "./loadLog";
import type { ProbeOutcome } from "./probe.server";
import {
  configuredRoutes,
  renderProbe,
  type RenderSession,
} from "./render.server";

const MIN = 60_000;
const valid: ProbeOutcome = {
  status: "valid",
  kind: "pre_join",
  reason: "ok",
  httpStatus: 200,
  durationMs: 5,
};

const event = (at: number, outcome: ProbeOutcome = valid): LoadEvent => ({
  at,
  url: "https://zoom.us/j/11111111111",
  role: "link",
  outcome,
  invalidBefore: { "21m": 0 },
  gateUp: false,
  intervalMs: 20_000,
});

test("load history: pace and recent load counts span the whole process", () => {
  const h = new LoadHistory();
  const t0 = Date.parse("2026-12-24T00:00:00Z");
  assert.equal(h.line(event(t0)).sincePrevS, null);
  const second = h.line(event(t0 + 20_000));
  assert.equal(second.sincePrevS, 20);
  assert.deepEqual(second.loadsBefore, { "5m": 1, "10m": 1, "30m": 1 });
  const later = h.line(event(t0 + 8 * MIN));
  assert.deepEqual(later.loadsBefore, { "5m": 0, "10m": 2, "30m": 2 });
  const muchLater = h.line(event(t0 + 40 * MIN));
  assert.deepEqual(muchLater.loadsBefore, { "5m": 0, "10m": 0, "30m": 0 });
});

test("load history: session facts and captures come from the outcome's diag", () => {
  const h = new LoadHistory();
  const at = Date.parse("2026-12-24T00:10:00Z");
  const line = h.line(
    event(at, {
      ...valid,
      status: "rate_limited",
      kind: undefined,
      diag: {
        title: "Zoom",
        sessionId: "direct@x",
        sessionStartedAt: at - 90_000,
        sessionLoads: 7,
        route: "direct",
        capture: { png: "a.png", html: "a.html" },
      },
    }),
  );
  assert.equal(line.sessionAgeS, 90);
  assert.equal(line.sessionLoads, 7);
  assert.equal(line.title, "Zoom");
  assert.equal(line.kind, null);
  assert.deepEqual(line.capture, { png: "a.png", html: "a.html" });
});

test("routes: no proxy is the direct route; several proxies each get their own ledger key, never the login", () => {
  assert.deepEqual(
    configuredRoutes({}).map((r) => r.name),
    ["direct"],
  );
  const routes = configuredRoutes({
    PROBE_PROXY:
      "http://u-1:secret@gate.example.com:7000, http://u-2:secret@gate.example.com:7000,socks5://other.example.net:1080",
  });
  assert.deepEqual(
    routes.map((r) => r.name),
    [
      "http://gate.example.com:7000",
      "http://gate.example.com:7000#2",
      "socks5://other.example.net:1080",
    ],
  );
  assert.equal(routes[1].proxy?.username, "u-2");
  assert.ok(routes.every((r) => !r.name.includes("secret")));
  assert.deepEqual(
    configuredRoutes({
      PROBE_PROXY: "http://gate.example.com:7000",
      PROBE_DIRECT: "1",
    }).map((r) => r.name),
    ["direct", "http://gate.example.com:7000"],
  );
});

test("pickRoute: a route with a bot check up drops out; the one ready soonest wins; ties keep order", () => {
  const now = Date.parse("2026-12-24T03:00:00Z");
  const clear: LedgerState = { invalid: [], gateAt: null, loads: 0 };
  const gated: LedgerState = { invalid: [], gateAt: now - 5 * MIN, loads: 10 };
  const full: LedgerState = {
    invalid: Array.from(
      { length: P.expectedDeadMax },
      (_, i) => now - (10 - i) * MIN,
    ),
    gateAt: null,
    loads: 8,
  };

  assert.deepEqual(
    pickRoute(
      [
        { name: "a", state: clear },
        { name: "b", state: clear },
      ],
      now,
    ),
    { name: "a", at: now },
  );
  assert.deepEqual(
    pickRoute(
      [
        { name: "a", state: gated },
        { name: "b", state: clear },
      ],
      now,
    ),
    { name: "b", at: now },
  );
  // Both waiting: the invalid answers age out (23 min) before the bot check clears (62 min).
  const pick = pickRoute(
    [
      { name: "a", state: gated },
      { name: "b", state: full },
    ],
    now,
  )!;
  assert.equal(pick.name, "b");
  assert.ok(pick.at > now && pick.at < now + 20 * MIN);
  const capped: LedgerState = { ...clear, loads: 5 };
  assert.equal(
    pickRoute([{ name: "a", state: capped }], now, { ...P, dailyLoadCap: 5 }),
    null,
  );
});

test("runBatch reports every load that reached Zoom, with its role and the invalid answers remembered before it", async () => {
  let t = Date.parse("2026-12-24T04:00:00Z");
  const store = new MemoryLedgerStore();
  await store.record("invalid", t - 30 * MIN);
  await store.record("invalid", t - 10 * MIN);
  const events: LoadEvent[] = [];
  const links = [
    "https://zoom.us/j/33333333333",
    "https://zoom.us/j/44444444444",
  ];
  const dead = "https://zoom.us/j/22222222222";
  await runBatch<{ url: string }>({
    claim: async (_f: ClaimFilter) =>
      links.length ? { url: links.shift()! } : null,
    settle: async () => ({ newlyConfirmed: false }),
    release: async () => {},
    dueExpectedDead: async () => 0,
    probe: async (url) =>
      url === dead
        ? {
            status: "invalid_link",
            kind: "not_found",
            reason: "invalid",
            httpStatus: 200,
            durationMs: 1,
          }
        : valid,
    store,
    controls: { alive: ["https://zoom.us/j/11111111111"], dead: [dead] },
    intervalMs: 1000,
    budgetMs: 60 * MIN,
    limit: 0,
    onLoad: (e) => events.push(e),
    now: () => t,
    sleep: async (ms) => {
      t += ms;
    },
    random: () => 0.5,
  });
  assert.deepEqual(
    events.map((e) => e.role),
    ["control:dead", "control:alive", "link", "link"],
  );
  assert.deepEqual(events[0].invalidBefore, { "21m": 1, "40m": 2, "60m": 2 });
  // The dead control's own answer counts for the next load.
  assert.deepEqual(events[1].invalidBefore, { "21m": 2, "40m": 3, "60m": 3 });
  assert.ok(events.every((e) => e.gateUp === false && e.intervalMs >= 1000));
});

test("renderProbe: a page without an answer is captured; an answer is not; diag carries the session", async () => {
  const captured: string[] = [];
  const fake = (title: string, text: string): RenderSession => ({
    render: async () => ({
      ok: true,
      title,
      text,
      httpStatus: 200,
      finalUrl: "https://zoom.us/wc/1/join",
    }),
    close: async () => {},
    info: () => ({ id: "direct@t", startedAt: Date.now() - 1000, loads: 3 }),
    capture: async (base) => {
      captured.push(base);
      return { png: `${base}.png`, html: `${base}.html` };
    },
  });
  const unclear = await renderProbe("https://zoom.us/j/84567890123", {
    session: fake("538 582 785 Some meeting - Zoom", "loading"),
    captureDir: "/tmp/captures",
  });
  assert.notEqual(unclear.status, "valid");
  assert.equal(captured.length, 1);
  assert.match(captured[0], /^\/tmp\/captures\/.*-84567890123-/);
  assert.equal(unclear.diag?.sessionLoads, 3);
  assert.equal(unclear.diag?.title, "538 582 785 Some meeting - Zoom");
  assert.equal(unclear.diag?.loadedUrl, "https://zoom.us/wc/84567890123/join");

  const answered = await renderProbe("https://zoom.us/j/84567890123", {
    session: fake("Zoom", "This meeting link is invalid (3,001)"),
    captureDir: "/tmp/captures",
  });
  assert.equal(answered.status, "invalid_link");
  assert.equal(captured.length, 1);
  assert.equal(answered.diag?.capture, undefined);
});
