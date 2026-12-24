# Link health

The verdict logic for checking whether an OIAA meeting link actually works,
living inside Central, next to the data it judges.

Two halves: `app/link-health/` decides what a probe means (pure, tested, no I/O),
and `db.server.ts` owns the durable queue that records it.
The rules landed first, under test, before anything was allowed to write a
verdict — that order is still the rule for changes here.

## Files

Everything lives in this folder. Outside it, Central only gets the schema
(`prisma/schema.prisma`), one-line route re-exports (`app/routes/link-health._index.tsx`,
`app/routes/probe.tsx`), the chip and panel on the meeting and group screens,
the menu item, the i18n hook-up and `Dockerfile.worker`.

| File                             | What it is                                                                                  |
| -------------------------------- | ------------------------------------------------------------------------------------------- |
| `types.ts`                       | The status vocabulary: `CheckStatus`, `ProbeStatus`, answer kinds, `isVerdict()`.           |
| `render.server.ts`               | The probe: a headless Chromium loads the join page (one browser per route).                 |
| `renderClassifier.ts`            | Judges the rendered page. Pure: the same page always gets the same answer.                  |
| `zoomClassifier.ts`              | URL parsing, plus the code → status mapping for the opt-in join-API probe.                  |
| `probe.server.ts`                | Picks the probe method; the opt-in `apiProbe`.                                              |
| `ledger.ts`                      | What Zoom has seen from an address, and whether the next load is safe.                      |
| `lock.ts`                        | One page load at a time per address, across processes.                                      |
| `batch.ts`                       | One batch of checks, with every bot-check rule. Pure orchestration over injected functions. |
| `loop.ts`                        | `--all` (batch after batch) and `--serve` (the always-on checker).                          |
| `verdict.ts`                     | The two-run rule as a pure function.                                                        |
| `review.ts`                      | A person's answer to a 🟠 page.                                                             |
| `notice.ts`, `notices.server.ts` | The words sent to a group, and sending them.                                                |
| `loadLog.ts`                     | Optional JSON line per page load, to explain a bot check afterwards.                        |
| `db.server.ts`                   | Prisma: the queue, the ledger and lock stores, the screens' queries.                        |
| `probe-route.server.ts`          | `GET /probe`, the same batch behind a token.                                                |
| `i18n.ts`                        | English and Spanish strings.                                                                |
| `ui/`                            | `/link-health` (`QueuePage.tsx`), the chip, the meeting panel, the Check now button.        |
| `scripts/`                       | `probe-worker.ts`, `link-health-notify.ts`, `seed-link-health-dev.ts`.                      |
| `*.test.ts`                      | `npm test`: no database, no browser, no network.                                            |

## How a probe works

A headless Chromium (Playwright) loads Zoom's web-client join page,
`https://{host}/wc/{meetingId}/join`, waits for Zoom to decide, and the visible
text is judged by `renderClassifier.ts`. It reads the screen and stops; it
never clicks Join. It was measured against Zoom on 2026-12-20..24, and the
classifier was checked against 638 stored pages.

The old direct `POST /wc/{id}/join` (`apiProbe`) is kept only as an explicit
opt-in (`PROBE_METHOD=api`): Zoom answered `9503`/`9505` to it for links that
were alive.

### Answer types (`LinkCheck.kind`, `LinkCheckEvent.kind`)

| Verdict          | Kind                                                | What Zoom showed                                                  |
| ---------------- | --------------------------------------------------- | ----------------------------------------------------------------- |
| Working          | `pre_join` / `host_disclaimer` / `sign_in_required` | The pre-join screen, the host's disclaimer, or "sign in to join"  |
| Invalid          | `not_found`                                         | "This meeting link is invalid (3,001)"                            |
| Invalid          | `host_inactive`                                     | "Meeting host is inactive (1,001)"                                |
| Invalid          | `meeting_ended`                                     | Registration page: "You cannot register … This meeting has ended" |
| Invalid          | `address_not_found`                                 | The link's host does not resolve while zoom.us does               |
| 🟠 Maybe invalid | `external_meeting`                                  | "Join external meeting … does not belong to"                      |
| 🟠 Maybe invalid | `registration_open`                                 | Sent to a registration form instead of the meeting                |

🟠 is stored as status `blocked` with a kind in `WARNING_KINDS`, shown in its
own section of `/link-health`, rechecked on the normal cycle, and never counted
as a throttle. The two-run rule applies to every invalid kind.

### Zoom's bot check, and how the worker stays clear of it

Measured: after **10 invalid answers within ~20.65 min** (a sliding
window), Zoom hides the 11th behind a name form + CAPTCHA for **58–60 min**.
Working links do not count and are still answered while it is up.

`ledger.ts` + `batch.ts`, with every load recorded in `LinkCheckLedger`:

- A link last answered invalid is only loaded while fewer than **8** invalid
  answers are remembered (23 min window); any link while fewer than **9**.
- For **62 min** after a bot check, only links whose last real answer
  (`LinkCheck.lastAnswer`) was valid are loaded, and the dead control is skipped.
- A known-working and a known-invalid control link run before each batch. If
  either answer is wrong, the batch stops before any link is judged.
- Stops: Zoom refusing once, 4 unreadable pages in a row, or more than 20% of
  loads refused. Links hidden by a bot check already up are not refusals.
- 20 s between pages (±30%), and a daily cap of page loads.
- When the batch ends to wait, it logs and returns `waitUntil`, the earliest
  time the next batch can do useful work.

"Check now" puts the link first in the worker's queue (the web app has no
browser, and a click must not be the 11th invalid answer).

## The invariants (do not weaken these)

Rules 1–4 are for the opt-in join-API probe; the rendered page follows the
same idea (only a page that says the meeting cannot be joined is invalid).

1. **Only `3001` and `3610` may mark a link invalid.** Both mean "this meeting
   does not exist".
2. **`3004` is valid.** It means wrong/absent passcode — the meeting exists.
   Treating it as invalid is the bug this test file exists to prevent: it
   falsely accused representatives of dead links.
3. **Throttles are never verdicts.** `9505` (pod throttling), `9503`, `1003`,
   HTTP 5xx, 429 and 403 are `rate_limited` and retryable.
4. **Unknown codes are `blocked`, not invalid.** An unrecognised response is not
   evidence of a dead link, so it never touches an invalidation streak.
5. **A single failure is never enough.** Confirmation requires two consecutive
   failing runs; the counter lives with the queue, not here.
6. **A URL change resets the history.** Identity is host + path
   (`probeKey()`), so a new passcode keeps the history and a new room does not
   inherit an old verdict.
7. **Probing never shares egress with the web app.** A throttled probe must not
   affect the app volunteers use, which is why the worker is a separate service
   with its own image (`Dockerfile.worker`, the official Playwright image). The
   web image has no browser; there a probe answers `network_error` and the batch
   stops at its control check, so nothing is ever judged without a browser.
8. **A non-Zoom link is parked, not judged.** There is no future observation
   that would change the answer, so it stops occupying the queue.
9. **The group is told twice, then left alone.** Silence after the second notice
   is a decision, not a bug: a link nobody fixes is a job for a person.
10. **No email goes out by accident.** The default is a dry run, and a real send
    needs both an explicit flag and a base URL — a wrong host in an email is a
    broken login link.
11. **`nextCheckAt: null` means parked, and parked is not due.** Mongo sorts
    null below every date, so `nextCheckAt: { lte: now }` silently matches
    parked links; the claim filter must say `not: null` as well. Getting this
    wrong probes every parked link on every run, forever.

## Running the tests

```bash
npm ci        # esbuild-register is already a devDependency
npm test      # node:test, no jest, no vitest, no extra install
```

This is the first `test` script the repository has had.

## The admin surface

`/link-health` answers one question — "what needs me?" — and splits the answer by
certainty instead of severity:

| Section               | Means                                                                            | What a volunteer should do                                |
| --------------------- | -------------------------------------------------------------------------------- | --------------------------------------------------------- |
| Confirmed not working | two consecutive failures                                                         | fix the URL, or ask the group to                          |
| Failed once           | one failure, second check pending                                                | nothing yet                                               |
| Maybe invalid 🟠      | Zoom showed a page only a person can judge (external meeting, registration form) | open the link, then press **It works** or **It's broken** |
| Couldn't be checked   | Zoom throttled/blocked the probe                                                 | nothing — it is not evidence                              |
| _not checked yet_     | a count only, not a row                                                          | nothing — it is progress                                  |

The split is the UI's job: a flat list sorted by "badness" would put a throttle
next to a dead link and invite exactly the mistake the rule set forbids.

A person's answer to a 🟠 page (`app/link-health/review.ts`, `reviewWarning`)
stands while Zoom keeps showing that same page, so nobody is asked twice; any
other answer from Zoom clears it. "It's broken" is a person's verdict, so the
link is confirmed at once and the group is told like any confirmed link.
Either way the meeting stays listed.

The meeting edit screen carries the same information as a sidecar panel, with
the last eight probes and a **Check now** button. That button puts the link at
the front of the worker's queue (debounced to one per 20 s, refused while the
worker holds the link's lease, at most 5 waiting per person).

With the always-on checker running (`probe-worker --serve`, below) the answer
appears on the page by itself, usually in under a minute: the panel refreshes
every 3 s while the request waits. When Zoom's cooldown is on, the panel says
when the link will be checked instead. Without that checker it says the link is
queued for the next run.

### A page that fails to load

A timeout or a network change on our side is not an answer from Zoom. The
checker tries that link once more after the usual pause and records the second
try. Two failures in a row are recorded as "couldn't be checked" (never
invalid) and retried after an hour.

### One load at a time (`lock.ts`)

Every page load, from any process, holds the address's lock (`LinkCheckLock`)
from reading the ledger to recording the answer, and re-checks the ledger once
it holds it. So a scheduled run and the always-on checker (or two workers) can
run side by side without spending the same room twice. `batch.test.ts` runs
three checkers at once against a fake Zoom and checks both ways: with the lock
the ledger never holds more than 8 invalid answers in a window; without it, it
does.

The group screen (`/groups/:id`) shows the same chip in its meetings table, so a
representative sees the problem where they are already working.

## Telling the group

`app/link-health/notice.ts` holds the words; `notices.server.ts`
sends them. Two notices at most per link, three days apart, to the group's
representatives only. **One email per person per run**, however many of their
links are confirmed broken: one meeting names it and links straight to it;
several are listed in one email (`buildDigest`) that links to the group page.
One email also means one working sign-in link: each email replaces the
person's login token, so a second email used to break the first one's button.

Sending is gated:

```
LINK_HEALTH_EMAIL=off   # default: compose, report, send nothing, write nothing
LINK_HEALTH_EMAIL=on    # send, then record that we did
```

Review what would go out before turning it on:

```bash
node --require esbuild-register app/link-health/scripts/link-health-notify.ts --accountID=<id>
```

To test the whole path without anybody receiving anything, set
`EMAIL_OUTBOX_DIR=<dir>`: every "sent" email is written there as JSON
instead. `--now=<ISO>` pretends it is later (the reminder gap, the cap):

```bash
LINK_HEALTH_EMAIL=on EMAIL_OUTBOX_DIR=/tmp/outbox node --require dotenv/config --require esbuild-register \
  app/link-health/scripts/link-health-notify.ts --accountID=<id> --base-url=http://localhost:5300 --send
```

A confirmed link whose group has **no representative** cannot be told, so the
queue says so in words. That is the one failure mode that leaves a dead link up
forever, and only a person can fix it.

## Why there is no `Activity` record

Confirming a dead link is not an edit by a person, and `Activity` is exactly
that: it requires a `userID` and every screen renders the actor's avatar and
name. Recording a machine verdict there would mean inventing an actor. The audit
trail is `LinkCheckEvent` — every probe, with `confirmed` marking the one that
tipped the link over — and the words that reach the group live in the email.

## What is not here yet

- the public report loop (`Couldn't get in?` → `LinkReport`)
- the `$lookup` in central-query that exposes health to OIAA-Direct

Both come only after the public side has been proven against real reports: an
empty `LinkReport` collection is not evidence that nothing is wrong, and a
`$lookup` exposed before anything writes to it would be a field that is always
empty.

---

## Configuration

Everything is off unless it is turned on. Nothing here is required for the app
to run; the probe entry point refuses to work without its token rather than
work unauthenticated.

| Variable                        | Default              | What it does                                                                                         |
| ------------------------------- | -------------------- | ---------------------------------------------------------------------------------------------------- |
| `PROBE_TOKEN`                   | unset                | Shared secret for `GET /probe`. Unset means the endpoint answers 503 — fail closed.                  |
| `PROBE_ACCOUNT_ID`              | unset                | Which account the standalone worker serves. Required: every query is account-scoped.                 |
| `PROBE_BUDGET_MINUTES`          | `45`                 | Wall-clock budget for one worker run.                                                                |
| `PROBE_INTERVAL_MS`             | `20000`              | Pause between page loads (±30% jitter). 20 s is the pace measured safe.                              |
| `PROBE_CONTROLS_ALIVE`          | unset                | Comma-separated links a person has vouched for. **Required**: without one the worker checks nothing. |
| `PROBE_CONTROLS_DEAD`           | two fixed 3001 links | Links that must come back invalid.                                                                   |
| `PROBE_METHOD`                  | `render`             | `api` switches back to the old direct POST (not recommended).                                        |
| `PROBE_CHROME_PATH`             | Playwright's         | A different Chromium binary.                                                                         |
| `PROBE_PROXY`                   | unset                | `http://[user:pass@]host:port`. The login is never logged.                                           |
| `PROBE_ROUTE`                   | `direct`             | Name of the outgoing address in `LinkCheckLedger`; give each proxy its own.                          |
| `PROBE_DAILY_LOAD_CAP`          | `2400`               | Most page loads per rolling 24 h.                                                                    |
| `PROBE_LIMIT`                   | `0`                  | Cap on probes per run; `0` means "until the budget ends".                                            |
| `PROBE_CONFIRMATION_RECHECK_MS` | 30 minutes           | How soon an unconfirmed failure is retried. Lower it only to watch the two-run rule by hand.         |
| `CENTRAL_BASE_URL`              | unset                | Absolute URL used to build magic links in outreach mail. Required for a real send.                   |
| `LINK_HEALTH_EMAIL`             | `off`                | Sending is a dry run unless this is `on`.                                                            |
| `EMAIL_OUTBOX_DIR`              | unset                | Write every email to this folder instead of sending it (development and tests).                      |

---

## Deploying

1. **Schema:** `npx prisma db push` adds the link-health collections
   (`LinkCheck`, `LinkCheckEvent`, `LinkCheckRun`, `LinkCheckLedger`,
   `LinkCheckLock`, `LinkCheckWorker`, and the not-yet-used `LinkReport`) and the new indexes. Existing collections are untouched.
2. **Web app:** nothing new. It has no browser and never loads a Zoom page;
   "Check now" only queues the link. `/link-health` and the chips read the
   collections above (empty until the worker runs).
3. **Worker:** a separate service from `Dockerfile.worker` (the official
   Playwright image, so Chromium is included), with its own outgoing address.
   It needs `DATABASE_URL`, `SESSION_SECRET`, `PROBE_ACCOUNT_ID`,
   `PROBE_CONTROLS_ALIVE` and, for emails, `CENTRAL_BASE_URL` and
   `LINK_HEALTH_EMAIL=on`. Run it as `--serve` (always on, answers "Check now"),
   or `--all` on a schedule.
4. **Emails** stay a dry run until `LINK_HEALTH_EMAIL=on`. Run
   `link-health-notify.ts` once without `--send` to see who would be told.

A full pass over about 1,800 links takes about 12 hours at the safe pace. A
link is only called broken after two failing runs.

---

## Running it locally

Prisma's MongoDB connector needs a **replica set** — a standalone `mongod`
fails every nested write with `P2031`. Locally:

```bash
mongod --dbpath ~/.local/share/central-mongo/data --port 27017 --replSet rs0
# once, against the admin db:
#   db.adminCommand({ replSetInitiate: { _id: "rs0", members: [{ _id: 0, host: "127.0.0.1:27017" }] } })
```

`.env` then needs `DATABASE_URL="mongodb://127.0.0.1:27017/central?replicaSet=rs0&directConnection=true"`
and a `PROBE_TOKEN`.

```bash
npx prisma db push                       # creates the link-health collections

npm test                                 # no database needed

node --require esbuild-register app/link-health/scripts/seed-link-health-dev.ts --with-history
# → prints the accountID and userID, plus eight meetings covering every branch:
#   live room, non-existent id, passcode-protected, non-Zoom, phone-only, and
#   the three that only exist so --with-history has somewhere to put states a
#   probe cannot be made to produce on demand.
# --with-history writes the probe results the queue is built to display —
# confirmed, failed once, throttled, parked, valid and never checked — onto the
# meeting whose name says the same thing, so the screens are readable at once
# and no fixture reads as a verdict about a different link.
#
# Set SEED_VALID_URL and SEED_PASSCODE_URL to real meetings of your own (a live
# room, a passcode-protected one); otherwise every probe answers invalid and
# proves nothing. The script refuses any
# DATABASE_URL that is not a local mongod, unless you pass --force.
# BASE_URL (default http://localhost:3000) is used as the seeded account's url.
#
# To sign in without the magic-link email, mint a session cookie for the seeded
# user with createCookieSessionStorage from @remix-run/node (same cookie name and
# SESSION_SECRET) and set it in the browser.

PROBE_ACCOUNT_ID=<id> PROBE_CONFIRMATION_RECHECK_MS=3000 \
  node --require esbuild-register app/link-health/scripts/probe-worker.ts --interval-ms=2500
```

To check every due link in one go, add `--all`. The worker then runs batch
after batch, and between them waits exactly as long as the ledger says Zoom
needs before it may load the next invalid link. The control links run once per
memory window (23 min), not once per batch. It stops for good, without waiting,
on anything waiting cannot fix: a control with the wrong answer, a refusal with
no known bot check, the daily cap, or a signal (`app/link-health/loop.ts`).

```bash
node --require esbuild-register app/link-health/scripts/probe-worker.ts --accountID=<id> --all
```

`--serve` is the always-on checker behind "Check now": one browser kept open,
requests looked for every 3 s and loaded as soon as the ledger allows, then
whatever else is due; it writes a heartbeat (`LinkCheckWorker`) so the meeting
screen knows an answer is coming. It only stops on SIGINT/SIGTERM or a stop that
needs a person (a failed control, a refusal). `--keep-browser` reuses one browser across batches (always on with `--serve`).

```bash
node --require esbuild-register app/link-health/scripts/probe-worker.ts --accountID=<id> --serve --no-notices
```

**Check the screenshot before believing a bot check.** The first full run of
1,801 links (2026-12-23/24) recorded four "bot checks" that no "N invalid
answers in M minutes" rule explained. None was one: the screenshots showed
Zoom's "Join from Zoom Workplace app" page (end-to-end encrypted meetings,
now `app_only`) and its passcode form (now `passcode_required`), and a
control loaded during the supposed hold was answered normally. With those
removed, the ledger's rule fits every load. Tools for the next surprise:

- `PROBE_LOAD_LOG=<file>` writes one JSON line per page load (`loadLog.ts`):
  pace, loads in the last 5/10/30 min, invalid answers in the last 21/40/60 min,
  browser age and page count, route, page title. `PROBE_CAPTURE_DIR=<dir>`
  saves a screenshot and the HTML of every page without an answer.
- `PROBE_PROXY` may list several proxies, comma separated. Each is its own
  route with its own ledger (Zoom's bot check is per address), and each batch
  goes out the route that may load soonest (`pickRoute`), with fresh controls
  when the route changes. A bot check then costs one route an hour, not the run.

Run that worker twice with a short recheck window and the invalid meeting
transitions from `consecutiveFailures: 1` to `confirmedInvalidAt` set — the
whole point of the two-run rule, visible in one minute instead of two days.

The HTTP entry point is the same batch behind a token:

```bash
curl -H "Authorization: Bearer $PROBE_TOKEN" \
  "http://localhost:3000/probe?accountID=<id>&budgetMinutes=1&limit=5"
```

It answers 503 (not 401) when `PROBE_TOKEN` is unset: fail closed, and say why.

### One trap worth knowing

Prisma does not match _missing_ fields with `where: { field: null }` in this
version. The lease therefore uses an explicit epoch (`new Date(0)`) as its
"free" sentinel, and every nullable field (`lastCheckedAt`, `firstFailedAt`,
`confirmedInvalidAt`) is written explicitly at create time. One of these was
found the hard way: `lastCheckedAt: null` undercounted "never checked" as zero
because the field had never been written.

Where a null filter is avoidable, avoid it. "Failed once" is expressed as
`consecutiveFailures: { lt: CONFIRMATION_THRESHOLD }` instead of
`confirmedInvalidAt: null`, because the streak is the actual rule.
