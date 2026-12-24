/**
 * Telling a group that their meeting link looks broken.
 *
 * Deliberately the narrowest possible path: a confirmed link, its group's
 * representatives, at most two emails. Nothing here can change a meeting, hide
 * it, or email anybody who is not already responsible for the listing.
 *
 * Sending is behind `LINK_HEALTH_EMAIL`:
 *   unset / "off" (default) — compose and report; send nothing, write nothing
 *   "on"                    — send, then record that we did
 *
 * That default matters. This code emails real recovery groups about the meeting
 * they run, so the day it first fires should be a decision, not a deploy.
 */
import { formatString, formatToken } from "~/helpers";
import {
  buildDigest,
  buildNotice,
  MAX_NOTICES,
  noticeStage,
  type NoticeStrings,
} from "~/link-health/notice";
import { db } from "~/utils/db.server";
import { getStrings } from "~/utils/session.server";
import { sendMail } from "~/utils/email.server";
import { mkdir, writeFile } from "fs/promises";
import { join } from "path";

/**
 * `EMAIL_OUTBOX_DIR` (development, tests): write each email to a folder instead
 * of sending it, so recipients, sign-in link and wording can be checked with
 * nobody receiving anything.
 */
async function deliver(mail: Parameters<typeof sendMail>[0]) {
  const dir = process.env.EMAIL_OUTBOX_DIR;
  if (!dir) return sendMail(mail);
  const { request, ...email } = mail;
  await mkdir(dir, { recursive: true });
  const id = `${new Date().toISOString().replace(/[:.]/g, "-")}-${formatToken().slice(0, 6)}`;
  await writeFile(
    join(dir, `${id}.json`),
    JSON.stringify({ ...email, host: new URL(request.url).host }, null, 1),
  );
}

/** A second notice waits this long before it is sent. */
export const REMINDER_INTERVAL_MS = 3 * 24 * 60 * 60 * 1000;

export interface NoticePreview {
  meetingID: string;
  meetingName: string;
  groupName: string;
  recipients: string[];
  stage: 1 | 2;
  /** Every meeting in this email (one person may have several). */
  meetingIDs: string[];
  notice: NoticeStrings;
  footer: string;
}

export interface NoticeResult {
  dryRun: boolean;
  /** Links recorded as told. */
  sent: number;
  /** Emails sent: one per person per run, however many of their links. */
  emails: number;
  previews: NoticePreview[];
  /** Confirmed links whose group has nobody to tell. These need a person. */
  withNoRepresentative: {
    meetingID: string;
    meetingName: string;
    groupName: string;
  }[];
  failures: { meetingID: string; message: string }[];
}

export function noticesEnabled(): boolean {
  return (process.env.LINK_HEALTH_EMAIL ?? "off").toLowerCase() === "on";
}

/**
 * `sendMail` needs a request for the click-through host and the language. A cron
 * job has neither, so the worker passes `baseUrl` explicitly — a wrong host in
 * an email is a broken login link, so it is never guessed.
 */
function fallbackRequest({ baseUrl }: { baseUrl?: string }): Request {
  return new Request(baseUrl ?? "http://localhost/", {
    headers: { "accept-language": process.env.CENTRAL_LOCALE ?? "en" },
  });
}

export async function sendLinkHealthNotices({
  accountID,
  baseUrl,
  dryRun = !noticesEnabled(),
  now = new Date(),
  request,
}: {
  accountID: string;
  baseUrl?: string;
  dryRun?: boolean;
  now?: Date;
  request?: Request;
}): Promise<NoticeResult> {
  if (!dryRun && !request && !baseUrl && !process.env.CENTRAL_BASE_URL) {
    throw new Error(
      "Refusing to email groups without a base URL: pass baseUrl or set CENTRAL_BASE_URL",
    );
  }

  const origin =
    request ??
    fallbackRequest({
      baseUrl: baseUrl ?? process.env.CENTRAL_BASE_URL,
    });
  const strings = await getStrings(origin);
  const copy = strings.email.link_health;

  const checks = await db.linkCheck.findMany({
    where: {
      accountID,
      confirmedInvalidAt: { not: null },
      paused: false,
      remindersSent: { lt: MAX_NOTICES },
    },
    orderBy: { confirmedInvalidAt: "asc" },
  });

  const result: NoticeResult = {
    dryRun,
    sent: 0,
    emails: 0,
    previews: [],
    withNoRepresentative: [],
    failures: [],
  };

  // First decide which links are due a notice and who is responsible for each.
  type Due = {
    checkID: string;
    meetingID: string;
    meetingName: string;
    groupID: string;
    groupName: string;
    stage: 1 | 2;
    representativeIDs: string[];
  };
  const due: Due[] = [];
  const people = new Map<string, { email: string; emailHash: string }>();

  for (const check of checks) {
    const stage = noticeStage(check.remindersSent);

    // Defensive: the query already excludes anyone we have written to twice.
    // Silence after the second notice is the point, not an oversight.
    if (!stage) continue;

    if (
      stage === 2 &&
      check.lastNotifiedAt &&
      now.getTime() - check.lastNotifiedAt.getTime() < REMINDER_INTERVAL_MS
    ) {
      continue;
    }

    const meeting = await db.meeting.findUnique({
      select: {
        groupID: true,
        id: true,
        name: true,
        group: { select: { name: true } },
      },
      where: { id: check.meetingID },
    });
    if (!meeting) continue;
    const groupName = meeting.group?.name ?? "";

    const representatives = await db.user.findMany({
      select: { email: true, emailHash: true, id: true },
      where: { email: { not: "" }, groupIDs: { has: meeting.groupID } },
    });

    if (!representatives.length) {
      // Nobody to tell is the failure mode that actually leaves a dead link up.
      // It is reported, not retried: only a person can fix it.
      result.withNoRepresentative.push({
        groupName,
        meetingID: meeting.id,
        meetingName: meeting.name,
      });
      continue;
    }

    for (const r of representatives)
      people.set(r.id, { email: r.email, emailHash: r.emailHash });
    due.push({
      checkID: check.id,
      meetingID: meeting.id,
      meetingName: meeting.name,
      groupID: meeting.groupID,
      groupName,
      stage,
      representativeIDs: representatives.map((r) => r.id),
    });
  }

  // Then one email per person, however many of their meetings are due: one
  // message to read, and one sign-in link (each email replaces the person's
  // login token, so a second email used to break the first one's button).
  const failedPeople = new Set<string>();
  for (const [personID, person] of people) {
    const items = due.filter((d) => d.representativeIDs.includes(personID));
    const groupIDs = [...new Set(items.map((d) => d.groupID))];
    const groupNames = [...new Set(items.map((d) => d.groupName))];

    const notice =
      items.length === 1
        ? buildNotice({
            groupName: items[0].groupName,
            meetingName: items[0].meetingName,
            stage: items[0].stage,
            strings: copy,
          })
        : buildDigest({
            meetings: items.map((d) => ({
              name: d.meetingName,
              stage: d.stage,
            })),
            groupNames,
            strings: copy.digest,
          });
    const footer = formatString(
      items.length === 1 ? copy.footer : copy.footer_many,
      { group: groupNames.join(", ") },
    );
    // Straight to the meeting when there is one; else the group's page, which
    // lists every meeting with its link-health mark.
    const go =
      items.length === 1
        ? `/meetings/${items[0].meetingID}`
        : groupIDs.length === 1
          ? `/groups/${groupIDs[0]}`
          : "/groups";

    result.previews.push({
      footer,
      groupName: groupNames.join(", "),
      meetingID: items[0].meetingID,
      meetingIDs: items.map((d) => d.meetingID),
      meetingName: items.map((d) => d.meetingName).join(", "),
      notice,
      recipients: [person.email],
      stage: items.some((d) => d.stage === 2) ? 2 : 1,
    });

    if (dryRun) continue;

    try {
      // Same magic-link pattern the rest of Central emails: prove the address,
      // then land on the thing being talked about.
      const loginToken = formatToken();
      await db.user.update({ data: { loginToken }, where: { id: personID } });
      await deliver({
        ...notice,
        accountID,
        buttonLink: `/auth/${person.emailHash}/${loginToken}?go=${go}`,
        footer,
        request: origin,
        to: person.email,
      });
      result.emails += 1;
    } catch (error) {
      failedPeople.add(personID);
      for (const d of items) {
        result.failures.push({
          meetingID: d.meetingID,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  if (dryRun) return result;

  // A link is recorded as told only when every one of its people got the email.
  // A rare duplicate is a far smaller harm than a group that is never told.
  for (const d of due) {
    if (d.representativeIDs.some((id) => failedPeople.has(id))) continue;
    await db.linkCheck.update({
      data: { lastNotifiedAt: now, remindersSent: { increment: 1 } },
      where: { id: d.checkID },
    });
    result.sent += 1;
  }

  return result;
}
