/**
 * The `render` probe: a headless Chromium loads Zoom's web-client join page and
 * the page's visible text is judged by `classifyRenderedPage`. It reads the
 * screen and stops; it never clicks Join.
 *
 * Uses plain Playwright, loaded lazily, so the web app (which
 * has no browser) still starts; there a probe answers `network_error`, never a
 * verdict, and the batch stops at its control check.
 */
import { lookup } from "dns/promises";
import { mkdir, writeFile } from "fs/promises";
import { dirname } from "path";

import { classifyRenderedPage } from "./renderClassifier";
import { noAnswer } from "./types";
import { parseAndValidateZoomUrl } from "./zoomClassifier";
import type { LoadDiag, ProbeOutcome } from "./probe.server";

export interface RenderedPage {
  ok: boolean;
  title: string;
  text: string;
  httpStatus: number | null;
  finalUrl: string | null;
  error?: string;
}

export interface RenderSession {
  render(url: string, options?: { timeoutMs?: number }): Promise<RenderedPage>;
  close(): Promise<void>;
  /** Which browser this is, when it opened, how many pages it has loaded. */
  info?(): { id: string; startedAt: number; loads: number };
  /** Save the current page (screenshot + HTML) as `<base>.png` / `<base>.html`. */
  capture?(base: string): Promise<{ png: string; html: string } | null>;
}

export const DEFAULT_UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const LAUNCH_ARGS = [
  "--no-sandbox",
  "--disable-setuid-sandbox",
  "--disable-dev-shm-usage",
  "--disable-gpu",
  "--no-first-run",
  "--no-default-browser-check",
  "--disable-background-networking",
  "--disable-sync",
  "--disable-extensions",
  "--use-mock-keychain",
  "--disable-blink-features=AutomationControlled",
];

/** Text that means Zoom has finished deciding about the meeting. */
const SETTLE_MARKER =
  /Stop Video|Start Video|\bMute\b|This meeting link is invalid|Enter Meeting Info|Your Name|Passcode|host is inactive|cannot register|external meeting/i;

export interface ProxySetting {
  server: string;
  username?: string;
  password?: string;
}

/**
 * `PROBE_PROXY`, e.g. `http://user:pass@gate.example.com:7000`. The login is
 * split out so it never appears in the server address or in any log line.
 */
export function proxySetting(
  raw = process.env.PROBE_PROXY,
): ProxySetting | null {
  if (!raw || raw.trim() === "") return null;
  const url = new URL(raw.trim());
  if (!/^(https?|socks5):$/.test(url.protocol) || !url.hostname || !url.port) {
    throw new Error(
      "PROBE_PROXY must look like http://[user:pass@]host:port (or https://, socks5://)",
    );
  }
  const username = url.username ? decodeURIComponent(url.username) : undefined;
  const password = url.password ? decodeURIComponent(url.password) : undefined;
  return {
    server: `${url.protocol}//${url.hostname}:${url.port}`,
    ...(username ? { username } : {}),
    ...(password ? { password } : {}),
  };
}

/** One way out to Zoom: no proxy, or one proxy. Zoom's bot check is per address. */
export interface Route {
  /** The ledger key: `direct`, or the proxy server (never its login). */
  name: string;
  proxy: ProxySetting | null;
}

/**
 * Every configured route. `PROBE_PROXY` may list several proxies, comma
 * separated; a rotating gateway with sticky sessions is several entries with
 * different session logins on one server (they get `#2`, `#3`… so each keeps
 * its own ledger). `PROBE_DIRECT=1` adds the machine's own address as well.
 */
export function configuredRoutes(
  env: Record<string, string | undefined> = process.env,
): Route[] {
  const raw = (env.PROBE_PROXY ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const routes: Route[] = [];
  const seen = new Map<string, number>();
  for (const entry of raw) {
    const proxy = proxySetting(entry)!;
    const count = (seen.get(proxy.server) ?? 0) + 1;
    seen.set(proxy.server, count);
    routes.push({
      name: count === 1 ? proxy.server : `${proxy.server}#${count}`,
      proxy,
    });
  }
  if (!routes.length || env.PROBE_DIRECT === "1")
    routes.unshift({ name: env.PROBE_ROUTE ?? "direct", proxy: null });
  return routes;
}

async function openSession(route: Route): Promise<RenderSession | null> {
  let pw: any;
  try {
    // Through a variable, so the web build never tries to bundle it.
    const spec = "playwright";
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    pw = require(spec);
  } catch {
    return null;
  }
  try {
    const browser = await pw.chromium.launch({
      headless: true,
      executablePath: process.env.PROBE_CHROME_PATH || undefined,
      args: LAUNCH_ARGS,
    });
    const proxy = route.proxy;
    if (proxy)
      console.info(
        JSON.stringify({
          kind: "proxy",
          route: route.name,
          login: Boolean(proxy.username),
        }),
      );
    const id = `${route.name}@${Date.now().toString(36)}`;
    const startedAt = Date.now();
    let loads = 0;
    const context = await browser.newContext({
      ...(proxy ? { proxy } : {}),
      userAgent: DEFAULT_UA,
      viewport: { width: 1440, height: 900 },
      locale: "en-US",
      timezoneId: "America/New_York",
      extraHTTPHeaders: { "Accept-Language": "en-US,en;q=0.9" },
    });
    const page = await context.newPage();

    return {
      async render(url, options = {}) {
        const timeoutMs = options.timeoutMs ?? 30_000;
        loads += 1;
        try {
          await page.goto(url, {
            waitUntil: "domcontentloaded",
            timeout: timeoutMs,
          });
        } catch (error) {
          return {
            ok: false,
            title: "",
            text: "",
            httpStatus: null,
            finalUrl: page.url(),
            error: error instanceof Error ? error.message : String(error),
          };
        }
        await page
          .waitForFunction(
            (marker: string) =>
              new RegExp(marker, "i").test(document.body?.innerText ?? ""),
            SETTLE_MARKER.source,
            { timeout: 12_000, polling: 250 },
          )
          .catch(() => {
            /* no marker: report the page as it stands; the classifier decides */
          });
        // Give the decided page a moment to paint, or innerText can still be the spinner.
        await page.waitForTimeout(600).catch(() => {});
        const [title, text, httpStatus] = await Promise.all([
          page.title().catch(() => ""),
          page.evaluate(() => document.body?.innerText ?? "").catch(() => ""),
          page
            .evaluate(
              () =>
                (performance.getEntriesByType("navigation")[0] as any)
                  ?.responseStatus ?? null,
            )
            .catch(() => null),
        ]);
        return {
          ok: true,
          title: String(title),
          text: String(text).slice(0, 40_000),
          httpStatus:
            typeof httpStatus === "number" && httpStatus > 0
              ? httpStatus
              : null,
          finalUrl: page.url(),
        };
      },
      async close() {
        await context.close().catch(() => {});
        await browser.close().catch(() => {});
      },
      info: () => ({ id, startedAt, loads }),
      async capture(base) {
        try {
          await mkdir(dirname(base), { recursive: true });
          const png = `${base}.png`;
          const html = `${base}.html`;
          await page.screenshot({ path: png, fullPage: true, timeout: 10_000 });
          await writeFile(html, await page.content());
          return { png, html };
        } catch {
          return null;
        }
      },
    };
  } catch (error) {
    console.error(
      JSON.stringify({
        kind: "browser_failed",
        message: error instanceof Error ? error.message : String(error),
      }),
    );
    return null;
  }
}

const sessions = new Map<string, Promise<RenderSession | null>>();

/** One browser per route per process, opened on first use. */
export function getRenderSession(
  route: Route = configuredRoutes()[0],
): Promise<RenderSession | null> {
  let session = sessions.get(route.name);
  if (!session) {
    session = openSession(route);
    sessions.set(route.name, session);
  }
  return session;
}

/** A batch must not leave a browser behind. */
export async function closeRenderSession(): Promise<void> {
  const open = [...sessions.values()];
  sessions.clear();
  for (const session of open) {
    const active = await session.catch(() => null);
    await active?.close();
  }
}

async function hostResolves(host: string): Promise<boolean> {
  try {
    await lookup(host);
    return true;
  } catch {
    return false;
  }
}

export interface RenderOptions {
  timeoutMs?: number;
  /** Test seam: does this host name resolve? */
  resolves?: (host: string) => Promise<boolean>;
  /** Test seam: a stand-in browser. `null` = no browser. */
  session?: RenderSession | null;
  /** Which way out (`configuredRoutes`); the first one if not given. */
  route?: string;
  /** Where to save pages without an answer; default `PROBE_CAPTURE_DIR`, unset = none. */
  captureDir?: string;
}

export async function renderProbe(
  url: string,
  options: RenderOptions = {},
): Promise<ProbeOutcome> {
  const started = Date.now();
  const finish = (outcome: Omit<ProbeOutcome, "durationMs">): ProbeOutcome => ({
    ...outcome,
    durationMs: Date.now() - started,
  });

  const parsed = parseAndValidateZoomUrl(url);
  if (!parsed.isZoomUrl) {
    return finish({
      status: "non_zoom",
      reason: parsed.parseReason,
      httpStatus: null,
    });
  }
  if (
    !parsed.hasValidZoomFormatOrId ||
    !parsed.extractedMeetingId ||
    !parsed.hostname
  ) {
    return finish({
      status: "invalid_format",
      reason: parsed.parseReason,
      httpStatus: null,
    });
  }
  const joinPageUrl = `https://${parsed.hostname}/wc/${parsed.extractedMeetingId}/join`;

  const routes = configuredRoutes();
  const route = routes.find((r) => r.name === options.route) ?? routes[0];
  const browser =
    options.session !== undefined
      ? options.session
      : await getRenderSession(route);
  if (!browser) {
    return finish({
      status: "network_error",
      reason:
        "Render failed: no browser (is Playwright's Chromium installed, or PROBE_CHROME_PATH set?)",
      httpStatus: null,
    });
  }

  const page = await browser.render(joinPageUrl, {
    timeoutMs: options.timeoutMs,
  });
  const info = browser.info?.();
  const diag: LoadDiag = {
    loadedUrl: joinPageUrl,
    title: page.title,
    finalUrl: page.finalUrl,
    route: route.name,
    ...(info
      ? {
          sessionId: info.id,
          sessionStartedAt: info.startedAt,
          sessionLoads: info.loads,
        }
      : {}),
  };
  const withDiag = async (
    outcome: Omit<ProbeOutcome, "durationMs">,
  ): Promise<ProbeOutcome> => {
    const dir = options.captureDir ?? process.env.PROBE_CAPTURE_DIR;
    if (dir && noAnswer(outcome) && browser.capture) {
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const saved = await browser.capture(
        `${dir}/${stamp}-${parsed.extractedMeetingId}-${outcome.status}`,
      );
      if (saved) diag.capture = saved;
    }
    return finish({ ...outcome, diag });
  };

  // The link's own web address does not exist (NXDOMAIN), e.g. "04web.zoom.us".
  // Only a verdict when zoom.us itself resolves at that moment; otherwise it is
  // our own connection. No request reached Zoom.
  if (
    !page.ok &&
    /ERR_NAME_NOT_RESOLVED/.test(page.error ?? "") &&
    parsed.hostname !== "zoom.us"
  ) {
    const resolves = options.resolves ?? hostResolves;
    if ((await resolves("zoom.us")) && !(await resolves(parsed.hostname))) {
      return withDiag({
        status: "invalid_link",
        reason: `The link's web address ${parsed.hostname} does not exist (DNS: no such host), while zoom.us does`,
        httpStatus: null,
        kind: "address_not_found",
      });
    }
  }

  // A browser that cannot navigate is our problem, not a dead link.
  if (!page.ok) {
    return withDiag({
      status: "network_error",
      reason: `Render failed: ${page.error ?? "unknown error"}`,
      httpStatus: page.httpStatus,
    });
  }

  return withDiag({
    ...classifyRenderedPage({
      title: page.title,
      text: page.text,
      httpStatus: page.httpStatus,
      finalUrl: page.finalUrl,
    }),
    httpStatus: page.httpStatus,
  });
}
