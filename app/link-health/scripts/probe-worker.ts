/**
 * The link checker as its own process: deployable as a separate service on its
 * own egress, so Zoom's throttling never touches the app volunteers use.
 *
 *   node --require esbuild-register app/link-health/scripts/probe-worker.ts --accountID=<id> [--all | --serve]
 *
 * One batch by default; `--all` until every due link is checked; `--serve` is
 * the always-on checker behind "Check now". Options and environment: README.md.
 * SIGTERM/SIGINT end the run at the next link boundary; nothing is half-written.
 */
import { sendLinkHealthNotices } from "../notices.server";
import { DEFAULT_LEDGER_POLICY, lookback, pickRoute } from "../ledger";
import { runAll, serve } from "../loop";
import { closeRenderSession, configuredRoutes } from "../render.server";
import {
  heartbeatWorker,
  MongoLedgerStore,
  nextServeRunAt,
  runProbeBatch,
  stopWorker,
  syncQueue,
} from "../db.server";
import { db } from "../../utils/db.server";
import { arg, flag } from "./args";

async function main() {
  const accountID = arg("accountID") ?? process.env.PROBE_ACCOUNT_ID;
  if (!accountID) {
    console.error(
      "probe-worker: --accountID is required (every query is account-scoped)",
    );
    process.exit(2);
  }

  const budgetMinutes = Number(
    arg("budget-minutes") ?? process.env.PROBE_BUDGET_MINUTES ?? 45,
  );
  // 20 s between pages, as measured safe against Zoom (jittered ±30%).
  const intervalMs = Number(
    arg("interval-ms") ?? process.env.PROBE_INTERVAL_MS ?? 20000,
  );
  const limit = Number(arg("limit") ?? process.env.PROBE_LIMIT ?? 0);

  let stopping = false;
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.on(signal, () => {
      console.info(JSON.stringify({ kind: "probe_signal", signal }));
      stopping = true;
    });
  }

  const synced = !flag("no-sync") ? await syncQueue(accountID) : null;
  const log = (message: string) => console.info(`probe: ${message}`);
  const keepBrowser = flag("keep-browser") || flag("serve");
  const batch = async (controlsFresh: boolean, route?: string) => {
    const result = await runProbeBatch({
      accountID,
      budgetMs: budgetMinutes * 60 * 1000,
      intervalMs,
      limit,
      controlsFresh,
      route,
      keepBrowser,
      shouldStop: () => stopping,
      log,
    });
    console.info(
      JSON.stringify(
        { kind: "probe_run_complete", synced, route, ...result },
        null,
        1,
      ),
    );
    return result;
  };

  // Every configured way out (PROBE_PROXY may list several). Each has its own
  // ledger, so a bot check on one sends the next batch out another.
  const routes = configuredRoutes().map((r) => r.name);
  const readyRoute = async () => {
    const now = Date.now();
    const states = await Promise.all(
      routes.map(async (name) => ({
        name,
        state: await new MongoLedgerStore(name).load(lookback(now)),
      })),
    );
    return pickRoute(states, now) ?? { name: routes[0], at: now };
  };
  let route: string | undefined;
  /** One batch out the route that may load soonest. */
  const routedBatch = async (controlsFresh: boolean) => {
    const pick = await readyRoute();
    if (route && pick.name !== route) log(`route: ${route} -> ${pick.name}`);
    // The controls prove Zoom's page on this address; a new address needs its own.
    const fresh = controlsFresh && pick.name === route;
    route = pick.name;
    const result = await batch(fresh, route);
    // Another route may be ready sooner than this one.
    if (result.waitUntil !== undefined && routes.length > 1) {
      return {
        ...result,
        waitUntil: Math.min(result.waitUntil, (await readyRoute()).at),
      };
    }
    return result;
  };

  if (flag("serve")) {
    log("serve: checking for requests every 3 s; Ctrl-C to stop");
    route = (await readyRoute()).name;
    // A batch can run for many minutes; the website must still see a live checker.
    const beat = setInterval(() => {
      heartbeatWorker(accountID, route!).catch((error) =>
        log(
          `heartbeat failed: ${error instanceof Error ? error.message : error}`,
        ),
      );
    }, 30_000);
    const total = await serve({
      runBatch: routedBatch,
      nextRunAt: (controlsFresh) =>
        nextServeRunAt(
          accountID,
          async () => (await readyRoute()).name,
          controlsFresh,
        ),
      heartbeat: (controlsPassedAt) =>
        heartbeatWorker(accountID, route!, controlsPassedAt),
      controlsWindowMs: DEFAULT_LEDGER_POLICY.windowMs,
      shouldStop: () => stopping,
      log,
    });
    clearInterval(beat);
    await stopWorker(accountID);
    await closeRenderSession();
    console.info(
      JSON.stringify({ kind: "probe_serve_complete", ...total }, null, 1),
    );
  } else if (flag("all")) {
    const total = await runAll({
      runBatch: routedBatch,
      controlsWindowMs: DEFAULT_LEDGER_POLICY.windowMs,
      shouldStop: () => stopping,
      log,
    });
    console.info(
      JSON.stringify({ kind: "probe_all_complete", ...total }, null, 1),
    );
  } else {
    await batch(false, (await readyRoute()).name);
  }

  // Telling a group is a separate concern from probing, and a failure to email
  // must never fail the run: the queue has already been written.
  if (!flag("no-notices")) {
    try {
      const notices = await sendLinkHealthNotices({
        accountID,
        baseUrl: arg("base-url") ?? process.env.CENTRAL_BASE_URL,
      });
      console.info(JSON.stringify({ kind: "notices", ...notices }, null, 1));
    } catch (error) {
      console.error(
        JSON.stringify({
          kind: "notices_failed",
          message: error instanceof Error ? error.message : String(error),
        }),
      );
    }
  }
  await db.$disconnect();
}

main().catch(async (error: unknown) => {
  console.error(
    JSON.stringify({
      kind: "probe_run_failed",
      message: error instanceof Error ? error.message : String(error),
    }),
  );
  await db.$disconnect();
  process.exitCode = 1;
});
