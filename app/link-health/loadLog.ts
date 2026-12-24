/**
 * One JSON line per page load, so a bot check can be explained afterwards.
 *
 * On 2026-12-24 two bot checks came that no "N invalid answers in M minutes"
 * rule explains (checked for every M from 5 to 120 min, whatever was counted).
 * The ledger only keeps times and kinds; this keeps everything else that might
 * matter: pace, browser session, route, page title, recent counts, and the
 * screenshot of any page without an answer. Analyse it with any JSON-lines tool.
 */
import { appendFileSync, mkdirSync } from "fs";
import { dirname } from "path";

import type { ProbeOutcome } from "./probe.server";

export type LoadRole = "control:dead" | "control:alive" | "link";

/** What `runBatch` knows about one load. */
export interface LoadEvent {
  at: number;
  url: string;
  role: LoadRole;
  outcome: ProbeOutcome;
  /** Invalid answers the ledger remembered just before this load, by window (minutes). */
  invalidBefore: Record<string, number>;
  gateUp: boolean;
  intervalMs: number;
}

/** One line of the log: the event plus what only a running history can know. */
export interface LoadLine {
  at: string;
  url: string;
  role: LoadRole;
  status: string;
  kind: string | null;
  reason: string;
  httpStatus: number | null;
  durationMs: number;
  title: string | null;
  finalUrl: string | null;
  route: string | null;
  sessionId: string | null;
  sessionAgeS: number | null;
  sessionLoads: number | null;
  /** Seconds since the previous load in this process, null for the first. */
  sincePrevS: number | null;
  /** Loads in this process in the last 5 / 10 / 30 min, this one excluded. */
  loadsBefore: Record<string, number>;
  invalidBefore: Record<string, number>;
  gateUp: boolean;
  intervalMs: number;
  capture: { png: string; html: string } | null;
}

export const LOAD_WINDOWS_MIN = [5, 10, 30];
export const INVALID_WINDOWS_MIN = [21, 40, 60];

/** Pure: turn events into lines, keeping the history the counts need. */
export class LoadHistory {
  private times: number[] = [];

  line(event: LoadEvent): LoadLine {
    const { at, outcome } = event;
    const prev = this.times.length ? this.times[this.times.length - 1] : null;
    const loadsBefore: Record<string, number> = {};
    for (const m of LOAD_WINDOWS_MIN)
      loadsBefore[`${m}m`] = this.times.filter(
        (t) => at - t < m * 60_000,
      ).length;
    this.times.push(at);
    // Only the last 30 min matter.
    this.times = this.times.filter((t) => at - t < 30 * 60_000);
    const d = outcome.diag ?? {};
    return {
      at: new Date(at).toISOString(),
      url: event.url,
      role: event.role,
      status: outcome.status,
      kind: outcome.kind ?? null,
      reason: outcome.reason,
      httpStatus: outcome.httpStatus,
      durationMs: outcome.durationMs,
      title: d.title ?? null,
      finalUrl: d.finalUrl ?? null,
      route: d.route ?? null,
      sessionId: d.sessionId ?? null,
      sessionAgeS: d.sessionStartedAt
        ? Math.round((at - d.sessionStartedAt) / 1000)
        : null,
      sessionLoads: d.sessionLoads ?? null,
      sincePrevS: prev === null ? null : Math.round((at - prev) / 1000),
      loadsBefore,
      invalidBefore: event.invalidBefore,
      gateUp: event.gateUp,
      intervalMs: event.intervalMs,
      capture: d.capture ?? null,
    };
  }
}

/** Appends to `path` (JSONL). One per process, so the history spans batches. */
export function fileLoadLog(path: string): (event: LoadEvent) => void {
  mkdirSync(dirname(path), { recursive: true });
  const history = new LoadHistory();
  return (event) => {
    appendFileSync(path, JSON.stringify(history.line(event)) + "\n");
  };
}

let shared: ((event: LoadEvent) => void) | null | undefined;

/** `PROBE_LOAD_LOG=<file>` turns the log on for this process. */
export function loadLogFromEnv(
  env: Record<string, string | undefined> = process.env,
): ((event: LoadEvent) => void) | null {
  if (shared === undefined)
    shared = env.PROBE_LOAD_LOG ? fileLoadLog(env.PROBE_LOAD_LOG) : null;
  return shared;
}
