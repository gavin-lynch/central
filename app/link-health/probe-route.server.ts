import { timingSafeEqual } from "crypto";

import { json, type LoaderArgs } from "@remix-run/node";

import { runProbeBatch, syncQueue } from "~/link-health/db.server";
import { db } from "~/utils";

/**
 * Bounded, token-guarded probe run — the cron entry point for link health.
 *
 * Designed for a scheduler that calls a URL (Cloud Scheduler, a systemd timer
 * with curl, a k8s CronJob) rather than for a browser. It is a GET with a side
 * effect on purpose: schedulers speak URLs, and this endpoint must never accept
 * a form post from the public web.
 *
 * Deliberately does NOT live behind the session cookie. A cron job has no user,
 * and everything it may touch is derived from meetings the account already owns.
 *
 *   GET /probe                       all accounts, 5-minute budget
 *   GET /probe?accountID=…           one account
 *   GET /probe?budgetMinutes=2&limit=50
 *   Authorization: Bearer $PROBE_TOKEN      (or ?token=… for schedulers that
 *                                            cannot set headers)
 *
 * Refuses to run at all when PROBE_TOKEN is unset: fail closed, not open.
 */

const DEFAULT_BUDGET_MINUTES = 5;
const MAX_BUDGET_MINUTES = 30;
const DEFAULT_INTERVAL_MS = 3000;

function tokenMatches(provided: string | null, expected: string): boolean {
  if (!provided) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function numberParam(
  raw: string | null,
  fallback: number,
  min: number,
  max: number,
): number {
  const value = raw === null ? NaN : Number(raw);
  if (!Number.isFinite(value) || value < min || value > max) return fallback;
  return value;
}

export async function loader({ request }: LoaderArgs) {
  const expected = process.env.PROBE_TOKEN;
  if (!expected) {
    return json(
      { error: "probe endpoint disabled: PROBE_TOKEN is not set" },
      { status: 503 },
    );
  }

  const url = new URL(request.url);
  const provided =
    request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ??
    url.searchParams.get("token");

  if (!tokenMatches(provided, expected)) {
    return json({ error: "unauthorized" }, { status: 401 });
  }

  const accountID = url.searchParams.get("accountID");
  const budgetMinutes = numberParam(
    url.searchParams.get("budgetMinutes"),
    DEFAULT_BUDGET_MINUTES,
    1,
    MAX_BUDGET_MINUTES,
  );
  const limit = numberParam(url.searchParams.get("limit"), 0, 0, 5000);
  const intervalMs = numberParam(
    url.searchParams.get("intervalMs"),
    DEFAULT_INTERVAL_MS,
    0,
    60000,
  );
  const skipSync = url.searchParams.get("sync") === "0";

  const accounts = accountID
    ? await db.account.findMany({
        where: { id: accountID },
        select: { id: true },
      })
    : await db.account.findMany({ select: { id: true } });

  if (accounts.length === 0) {
    return json({ error: "no matching account" }, { status: 404 });
  }

  const results = [];
  for (const account of accounts) {
    const synced = skipSync ? null : await syncQueue(account.id);
    const run = await runProbeBatch({
      accountID: account.id,
      budgetMs: budgetMinutes * 60 * 1000,
      intervalMs,
      limit,
      shouldStop: () => request.signal.aborted,
    });
    results.push({ accountID: account.id, synced, run });
  }

  return json({ ok: true, results });
}
