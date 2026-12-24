/**
 * The words we send to a group when their meeting link stops working.
 *
 * Pure on purpose: no database, no mail client, no request. The copy is the
 * part most likely to be got wrong (it lands in a stranger's inbox, about a
 * meeting that may be the only one they have), so it is written where it can be
 * read and tested, not inline in a cron script.
 *
 * Two rules the copy must never break:
 *   - never imply the meeting was removed, hidden, or judged fake;
 *   - never blame the group. A link can rot because Zoom rotated a room.
 */
import { formatString } from "../helpers/format-string";

export type NoticeStage = 1 | 2;

/** At most two notices, then silence. */
export const MAX_NOTICES = 2;

export function noticeStage(remindersSent: number): NoticeStage | null {
  if (remindersSent <= 0) return 1;
  if (remindersSent === 1) return 2;
  return null;
}

export interface NoticeStrings {
  subject: string;
  headline: string;
  instructions: string;
  buttonText: string;
}

export function buildNotice({
  groupName,
  meetingName,
  stage,
  strings,
}: {
  groupName: string;
  meetingName: string;
  stage: NoticeStage;
  strings: Record<"first" | "last", NoticeStrings>;
}): NoticeStrings {
  const source = stage === 1 ? strings.first : strings.last;
  const values = { group: groupName, meeting: meetingName };
  const fill = (text: string) => formatString(text, values);
  return {
    buttonText: fill(source.buttonText),
    headline: fill(source.headline),
    instructions: fill(source.instructions),
    subject: fill(source.subject),
  };
}
export interface DigestStrings extends NoticeStrings {
  /** Appended when some of the meetings are on their last reminder. */
  lastNote: string;
  /** Appended instead when all of them are. */
  lastAll: string;
  /** The subject when all of them are on their last reminder. */
  subjectLast: string;
  /** "{list} and {count} more" when the list is cut. */
  more: string;
}

/** Meetings named in one email; the rest are counted. */
export const DIGEST_LIST_MAX = 10;

/**
 * One email for one person about several meetings. A representative of a group
 * with many broken links gets one message per run, not one per meeting (and one
 * sign-in link that works: each email used to replace the last one's).
 */
export function buildDigest({
  meetings,
  groupNames,
  strings,
}: {
  meetings: { name: string; stage: NoticeStage }[];
  groupNames: string[];
  strings: DigestStrings;
}): NoticeStrings {
  const named = meetings.slice(0, DIGEST_LIST_MAX).map((m) => m.name);
  const rest = meetings.length - named.length;
  const list =
    rest > 0
      ? formatString(strings.more, {
          list: named.join(", "),
          count: String(rest),
        })
      : named.join(", ");
  const values = {
    count: String(meetings.length),
    list,
    group: groupNames.join(", "),
  };
  const last = meetings.filter((m) => m.stage === 2).length;
  const allLast = last === meetings.length;
  const lastNote = allLast
    ? ` ${strings.lastAll}`
    : last
      ? ` ${strings.lastNote}`
      : "";
  return {
    buttonText: formatString(strings.buttonText, values),
    headline: formatString(strings.headline, values),
    instructions: formatString(strings.instructions, values) + lastNote,
    subject: formatString(
      allLast ? strings.subjectLast : strings.subject,
      values,
    ),
  };
}
