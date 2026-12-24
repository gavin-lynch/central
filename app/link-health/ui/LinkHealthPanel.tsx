import { ChevronDownIcon } from "@heroicons/react/20/solid";
import { useRevalidator } from "@remix-run/react";
import { useEffect, useState } from "react";

import { formatClasses as cx, formatDate, formatString } from "~/helpers";
import { useTranslation } from "~/hooks";
import {
  isWarning,
  type CheckerView,
  type LinkHealthEventView,
  type LinkHealthView,
} from "~/link-health/types";

import { LinkHealthCheckButton } from "./LinkHealthCheckButton";
import {
  getTone,
  kindLabel,
  LinkHealthChip,
  statusLabel,
} from "./LinkHealthChip";

/**
 * The check of one meeting's Zoom link, on the edit screen, in two parts:
 *   - `LinkHealthToggle` sits at the end of the Conference URL label: a chip
 *     when the link needs attention, otherwise just when it was last checked;
 *   - `LinkHealthDetails` is the full-width row it opens under the URL fields.
 *
 * Deliberately advisory: nothing here hides a meeting or edits `conference_url`.
 * The volunteer keeps the pen; this only tells them what the last checks saw,
 * and offers one button to ask again.
 */

/** How long the page keeps asking for an answer after the time it was due. */
const POLL_GRACE_MS = 3 * 60_000;

/** Whether a "Check now" is waiting for an always-on checker, and until when. */
export function linkHealthWaiting(
  check: LinkHealthView | null,
  checker?: CheckerView,
) {
  const waiting = !!check?.requestedAt && !!checker?.running;
  const dueAt = checker?.expectedAt ?? check?.requestedAt ?? null;
  const later = waiting && !!dueAt && Date.parse(dueAt) > Date.now() + 5_000;
  return { waiting, dueAt, later };
}

export function LinkHealthToggle({
  check,
  checker,
  onToggle,
  open,
}: {
  check: LinkHealthView | null;
  checker?: CheckerView;
  onToggle: () => void;
  open: boolean;
}) {
  const strings = useTranslation();
  const revalidator = useRevalidator();
  const { waiting, dueAt } = linkHealthWaiting(check, checker);
  // A "Check now" is waiting and an always-on checker will answer it: refresh
  // every 3 s until the answer lands (the request clears) or is well overdue.
  useEffect(() => {
    if (!waiting || !dueAt) return;
    const until = Math.max(Date.parse(dueAt), Date.now()) + POLL_GRACE_MS;
    const timer: ReturnType<typeof setInterval> = setInterval(() => {
      if (Date.now() > until) return clearInterval(timer);
      if (revalidator.state === "idle") revalidator.revalidate();
    }, 3_000);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [waiting, dueAt]);

  const confirmed = !!check?.confirmedInvalidAt;
  // A link that has never been probed has a default status but no observation.
  const status = check?.lastCheckedAt ? check.status : null;
  const working = getTone(status, confirmed, check?.kind) === "good";

  return (
    <button
      aria-expanded={open}
      className="mb-1.5 inline-flex items-center gap-1.5 rounded text-xs text-neutral-600 hover:text-neutral-900 focus-visible:outline focus-visible:outline-2 dark:text-neutral-400 dark:hover:text-neutral-100"
      onClick={onToggle}
      title={strings.link_health.title}
      type="button"
    >
      {waiting ? (
        <span>{strings.link_health.checking}</span>
      ) : working && check?.lastCheckedAt ? (
        <span>
          {strings.link_health.last_checked} {formatDate(check.lastCheckedAt)}
        </span>
      ) : (
        <LinkHealthChip
          confirmed={confirmed}
          kind={check?.kind}
          status={status}
        />
      )}
      <ChevronDownIcon
        aria-hidden="true"
        className={cx("h-4 w-4 transition-transform", { "rotate-180": open })}
      />
    </button>
  );
}

export function LinkHealthDetails({
  check,
  checker,
  events,
  hasLink,
  meetingID,
}: {
  check: LinkHealthView | null;
  checker?: CheckerView;
  events: LinkHealthEventView[];
  hasLink: boolean;
  meetingID: string;
}) {
  const strings = useTranslation();
  const { waiting, dueAt, later } = linkHealthWaiting(check, checker);
  const confirmed = !!check?.confirmedInvalidAt;

  return (
    <div className="rounded-md border border-neutral-200 text-sm dark:border-neutral-800">
      <h3 className="border-b border-neutral-200 bg-neutral-50 px-4 py-2 text-sm font-semibold dark:border-neutral-800 dark:bg-neutral-900">
        {strings.link_health.details_title}
      </h3>
      {!hasLink ? (
        <p className="px-4 py-6 text-sm text-neutral-600 dark:text-neutral-400">
          {strings.link_health.no_link}
        </p>
      ) : (
        <>
          <div className="space-y-3 px-4 py-4 text-sm">
            <details>
              <summary className="cursor-pointer text-neutral-600 dark:text-neutral-400">
                {strings.link_health.checked_url}
              </summary>
              <p className="mt-1 break-all font-mono text-xs">{check?.url}</p>
            </details>

            {check?.reason && (
              <p className="text-neutral-700 dark:text-neutral-300">
                {check.reason}
              </p>
            )}

            <dl className="grid grid-cols-[max-content_1fr] gap-x-6 gap-y-2">
              <dt className="text-neutral-600 dark:text-neutral-400">
                {strings.link_health.last_checked}
              </dt>
              <dd>
                {check?.lastCheckedAt
                  ? formatDate(check.lastCheckedAt)
                  : strings.link_health.never_checked}
              </dd>

              <dt className="text-neutral-600 dark:text-neutral-400">
                {strings.link_health.next_check}
              </dt>
              <dd>
                {!check?.nextCheckAt
                  ? strings.link_health.not_scheduled
                  : Date.parse(check.nextCheckAt) < Date.parse("2000-01-01")
                    ? strings.link_health.next_asap // "Check now" queues at the epoch
                    : formatDate(check.nextCheckAt)}
              </dd>

              {!!check?.consecutiveFailures && (
                <>
                  <dt className="text-neutral-600 dark:text-neutral-400">
                    {strings.link_health.failures}
                  </dt>
                  <dd>{check.consecutiveFailures}</dd>
                </>
              )}
            </dl>

            {confirmed && check?.confirmedInvalidAt && (
              <p className="rounded bg-red-50 px-3 py-2 text-red-800 dark:bg-red-950 dark:text-red-300">
                {formatString(strings.link_health.confirmed_since, {
                  date: formatDate(check.confirmedInvalidAt),
                })}
              </p>
            )}

            {waiting && dueAt && (
              <p
                aria-live="polite"
                className="rounded bg-blue-50 px-3 py-2 text-blue-900 dark:bg-blue-950 dark:text-blue-200"
              >
                {later
                  ? formatString(strings.link_health.check_at, {
                      time: formatDate(dueAt),
                    })
                  : strings.link_health.waiting_answer}
              </p>
            )}

            <div className="pt-1">
              <LinkHealthCheckButton meetingID={meetingID} />
            </div>
          </div>

          {!!events.length && (
            <div>
              <h4 className="bg-neutral-50 px-4 py-2 text-xs font-semibold uppercase tracking-wide text-neutral-600 dark:bg-neutral-900 dark:text-neutral-400">
                {strings.link_health.history}
              </h4>
              <ul className="divide-y divide-neutral-200 dark:divide-neutral-800">
                {events.map((event) => (
                  <li
                    className="flex items-start justify-between gap-3 px-4 py-2 text-sm"
                    key={event.id}
                  >
                    <span className="min-w-0">
                      <span
                        className={cx({ "font-semibold": event.confirmed })}
                      >
                        {statusLabel(
                          strings,
                          isWarning(event.kind)
                            ? "maybe_invalid"
                            : event.status,
                        )}
                      </span>
                      {event.kind && (
                        <span className="block text-xs font-medium text-neutral-700 dark:text-neutral-300">
                          {kindLabel(strings, event.kind)}
                        </span>
                      )}
                      {event.reason && (
                        <span className="block truncate text-xs text-neutral-600 dark:text-neutral-400">
                          {event.reason}
                        </span>
                      )}
                    </span>
                    <span className="whitespace-nowrap text-xs text-neutral-600 dark:text-neutral-400">
                      {formatDate(event.checkedAt)}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </>
      )}
    </div>
  );
}

/**
 * The meeting form's link-health parts, for `Form`'s `labelExtras` and `after`:
 * a toggle on the Conference URL label (so the Zoom link is never confused with
 * the meeting's public page) and the details as a full-width row under the URL
 * fields. Closed by default; opens by itself while a "Check now" waits.
 */
export function useLinkHealthField(
  health: {
    check: LinkHealthView | null;
    checker: CheckerView;
    events: LinkHealthEventView[];
  },
  meetingID: string,
  hasLink: boolean,
) {
  const { waiting } = linkHealthWaiting(health.check, health.checker);
  const [open, setOpen] = useState(waiting);
  useEffect(() => {
    if (waiting) setOpen(true);
  }, [waiting]);
  const toggle = (
    <LinkHealthToggle
      check={health.check}
      checker={health.checker}
      onToggle={() => setOpen(!open)}
      open={open}
    />
  );
  return {
    labelExtras: hasLink ? { conference_url: toggle } : undefined,
    after: open
      ? {
          conference_url_notes: (
            <LinkHealthDetails
              {...health}
              hasLink={hasLink}
              meetingID={meetingID}
            />
          ),
        }
      : undefined,
  };
}

/** A meeting's name with its link-health chip (nothing for a working link). */
export function LinkHealthName({
  check,
  name,
}: {
  check?: GroupCheck;
  name: string;
}) {
  return (
    <>
      {name}
      {/* An inline-block, so the row's link underline stays off it. */}
      <span className="ml-2 inline-block align-middle">
        <LinkHealthChip
          confirmed={!!check?.confirmedInvalidAt}
          kind={check?.kind}
          status={check?.lastCheckedAt ? check.status : null}
        />
      </span>
    </>
  );
}

type GroupCheck = {
  meetingID: string;
  status: string;
  kind: string | null;
  lastCheckedAt: string | Date | null;
  confirmedInvalidAt: string | Date | null;
};
