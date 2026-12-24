/**
 * Local development seed for the link-health sidecar.
 *
 * Creates one account, one group and a handful of meetings whose conference
 * URLs exercise every branch the probe can take:
 *   - a live Zoom room            → valid
 *   - a Zoom meeting id that never existed → invalid_link (3001)
 *   - a Zoom room behind a passcode → valid (3004 is "wrong passcode", not dead)
 *   - a non-Zoom link             → non_zoom, parked forever
 *   - a meeting with no link      → nothing to probe
 *
 * `--with-history` also writes the states the admin screens show (confirmed,
 * failed once, blocked, never checked), named after the state, so they can be
 * reviewed without waiting on Zoom. It makes the user the group's
 * representative, so the outreach email has an address. Safe to re-run: it
 * deletes only the dev account it created.
 *
 *   node --require esbuild-register app/link-health/scripts/seed-link-health-dev.ts
 *
 * Two of those meetings point at real Zoom rooms, on purpose: a fake meeting id
 * would make every probe answer the same way and demonstrate nothing. That also
 * means this script must never touch a database that isn't yours, so it refuses
 * any DATABASE_URL that is not a local mongod unless you pass `--force`.
 */
// Read `.env` before the guard below, because that is where DATABASE_URL is in
// every normal local run — checking only the exported environment would let a
// checkout whose `.env` points at production walk straight past the guard.
import "dotenv/config";

import { db } from "../../utils/db.server";
import { probeKey } from "../probe.server";

const DEV_ACCOUNT_NAME = "Link Health Dev";
const DEV_USER_EMAIL = "link-health-dev@example.invalid";

/** Where a locally running Central is reachable, for the seeded account. */
const BASE_URL = (() => {
  const raw = process.env.BASE_URL ?? "http://localhost:3000";
  return raw.endsWith("/") ? raw : `${raw}/`;
})();

function assertLocalDatabase() {
  const host = (() => {
    try {
      return new URL(process.env.DATABASE_URL ?? "").hostname;
    } catch {
      return "";
    }
  })();

  const isLocal =
    host === "localhost" || host === "127.0.0.1" || host === "::1";
  if (isLocal || process.argv.includes("--force")) return;

  console.error(
    [
      `seed-link-health-dev: refusing to seed DATABASE_URL host "${host || "(unset)"}".`,
      "This creates meetings with real Zoom links and a signed-in dev user.",
      "Point DATABASE_URL at a local mongod, or pass --force if you really mean it.",
    ].join("\n"),
  );
  process.exit(2);
}

// Real meetings of your own, so a live run has something valid to find.
const VALID_URL = process.env.SEED_VALID_URL ?? "https://zoom.us/j/0000000000";
const PASSCODE_URL =
  process.env.SEED_PASSCODE_URL ?? "https://zoom.us/j/0000000001";

const MEETINGS = [
  {
    slug: "dev-valid",
    name: "Dev — live Zoom room",
    conference_url: VALID_URL,
  },
  {
    slug: "dev-invalid",
    name: "Dev — meeting id that never existed",
    conference_url: "https://zoom.us/j/554496632",
  },
  {
    slug: "dev-passcode",
    name: "Dev — passcode-protected room (3004 is not dead)",
    conference_url: PASSCODE_URL,
  },
  {
    slug: "dev-nonzoom",
    name: "Dev — Google Meet (parked, never judged)",
    conference_url: "https://meet.google.com/abc-defg-hij",
  },
  // These three exist to give `--with-history` somewhere honest to put states a
  // live probe cannot be made to produce on demand. Their ids are near-certainly
  // non-existent, so a real run against them fails the same way any dead link
  // does — which is the point of a fixture, not a problem with one.
  {
    slug: "dev-failing",
    name: "Dev — failed once, not confirmed",
    conference_url: "https://zoom.us/j/554496633",
  },
  {
    slug: "dev-blocked",
    name: "Dev — Zoom throttled the check",
    conference_url: "https://zoom.us/j/554496634",
  },
  {
    slug: "dev-never",
    name: "Dev — never checked yet",
    conference_url: "https://zoom.us/j/554496635",
  },
  { slug: "dev-nolink", name: "Dev — phone only", conference_url: null },
];

async function main() {
  assertLocalDatabase();

  await db.user.deleteMany({ where: { email: DEV_USER_EMAIL } });
  await db.account.deleteMany({ where: { name: DEV_ACCOUNT_NAME } });

  const account = await db.account.create({
    data: {
      name: DEV_ACCOUNT_NAME,
      url: BASE_URL,
      theme: "indigo",
      language: "en",
    },
  });

  const group = await db.group.create({
    data: {
      name: "Dev Group",
      accountID: account.id,
      recordID: "0",
      email: "dev@example.invalid",
    },
  });

  const created: Record<string, { id: string; url: string | null }> = {};

  for (const [index, meeting] of MEETINGS.entries()) {
    const record = await db.meeting.create({
      data: {
        slug: meeting.slug,
        name: meeting.name,
        accountID: account.id,
        groupID: group.id,
        conference_url: meeting.conference_url,
        day: index,
        time: "19:00",
        timezone: "America/New_York",
      },
      select: { id: true, conference_url: true },
    });
    created[meeting.slug] = { id: record.id, url: record.conference_url };
  }

  if (process.argv.includes("--with-history")) {
    const now = Date.now();
    const hour = 60 * 60 * 1000;

    // Written by hand on purpose: these are the presentation states, not probe
    // outcomes, and faking them is faster than waiting for Zoom to agree. Each
    // one is written onto the meeting whose name says the same thing — a fixture
    // that labels a live room "broken" teaches the screen wrong.
    const history = [
      {
        slug: "dev-valid",
        status: "valid",
        reason: "Meeting exists (code 3004: error)",
        lastCheckedAt: new Date(now - 2 * hour),
        firstFailedAt: null,
        consecutiveFailures: 0,
        attempts: 0,
        confirmedInvalidAt: null,
        nextCheckAt: new Date(now + 30 * 24 * hour),
      },
      {
        slug: "dev-invalid",
        status: "invalid_link",
        reason: "This meeting link is invalid",
        lastCheckedAt: new Date(now - 2 * hour),
        firstFailedAt: new Date(now - 3 * hour),
        consecutiveFailures: 2,
        attempts: 2,
        confirmedInvalidAt: new Date(now - 2 * hour),
        nextCheckAt: new Date(now + 30 * 24 * hour),
      },
      {
        slug: "dev-failing",
        status: "invalid_link",
        reason: "This meeting link is invalid",
        lastCheckedAt: new Date(now - hour),
        firstFailedAt: new Date(now - hour),
        consecutiveFailures: 1,
        attempts: 1,
        confirmedInvalidAt: null,
        nextCheckAt: new Date(now + 20 * 60 * 1000),
      },
      {
        slug: "dev-passcode",
        // The whole point of the classifier: 3004 is a passcode problem, so the
        // room exists. If this ever renders as broken, something is wrong.
        status: "valid",
        reason: "Meeting exists (code 3004: error)",
        lastCheckedAt: new Date(now - hour),
        firstFailedAt: null,
        consecutiveFailures: 0,
        attempts: 0,
        confirmedInvalidAt: null,
        nextCheckAt: new Date(now + 30 * 24 * hour),
      },
      {
        slug: "dev-blocked",
        status: "blocked",
        reason: "Join API transient error (code 9505)",
        lastCheckedAt: new Date(now - 2 * hour),
        firstFailedAt: null,
        consecutiveFailures: 0,
        attempts: 3,
        confirmedInvalidAt: null,
        nextCheckAt: new Date(now + hour),
      },
      {
        slug: "dev-never",
        status: "network_error",
        reason: null,
        lastCheckedAt: null,
        firstFailedAt: null,
        consecutiveFailures: 0,
        attempts: 0,
        confirmedInvalidAt: null,
        nextCheckAt: new Date(now + hour),
      },
      {
        slug: "dev-nonzoom",
        // Parked by the probe itself: no future observation would change the
        // answer, so the queue stops asking. Null, not a date.
        status: "non_zoom",
        reason: "Non-Zoom domain (meet.google.com)",
        lastCheckedAt: new Date(now - 2 * hour),
        firstFailedAt: null,
        consecutiveFailures: 0,
        attempts: 1,
        confirmedInvalidAt: null,
        nextCheckAt: null,
      },
    ];

    // "dev-never" gets a row with no timestamp at all: never checked is its own
    // state, not the same thing as "couldn't check". It is what makes the queue
    // say "not yet checked" instead of an empty screen that reads as good news.

    // A run row, so /link-health can show what the last sweep did. Deliberately a
    // throttled one: that banner is the reason the screen has one.
    await db.linkCheckRun.create({
      data: {
        accountID: account.id,
        startedAt: new Date(now - 3 * hour),
        finishedAt: new Date(now - 2 * hour),
        outcome: "stopped",
        checkedCount: 30,
        validCount: 15,
        invalidCount: 3,
        throttledCount: 12,
        errorCount: 0,
      },
    });

    for (const state of history) {
      const meeting = created[state.slug];
      if (!meeting?.url) continue;
      await db.linkCheck.create({
        data: {
          accountID: account.id,
          meetingID: meeting.id,
          url: meeting.url,
          urlHash: probeKey(meeting.url),
          status: state.status,
          reason: state.reason,
          lastCheckedAt: state.lastCheckedAt,
          firstFailedAt: state.firstFailedAt,
          consecutiveFailures: state.consecutiveFailures,
          attempts: state.attempts,
          confirmedInvalidAt: state.confirmedInvalidAt,
          nextCheckAt: state.nextCheckAt,
          leaseExpiresAt: new Date(0),
          paused: false,
        },
      });
    }
  }

  // A signed-in volunteer, so the admin screens can be opened in a browser
  // without going through the magic-link email flow.
  // Representative of the group, so the outreach path has somebody to address.
  // The address is deliberately non-routable.
  const user = await db.user.create({
    data: {
      name: "Dev Volunteer",
      email: DEV_USER_EMAIL,
      emailHash: "0123456789abcdef0123456789abcdef",
      currentAccountID: account.id,
      accountIDs: [account.id],
      adminAccountIDs: [account.id],
      groupIDs: [group.id],
    },
  });
  await db.account.update({
    where: { id: account.id },
    data: { userIDs: [user.id], adminIDs: [user.id] },
  });

  console.info(
    JSON.stringify(
      {
        kind: "seeded",
        accountID: account.id,
        userID: user.id,
        meetings: MEETINGS.length,
      },
      null,
      1,
    ),
  );
  await db.$disconnect();
}

main().catch(async (error: unknown) => {
  console.error(error);
  await db.$disconnect();
  process.exitCode = 1;
});
