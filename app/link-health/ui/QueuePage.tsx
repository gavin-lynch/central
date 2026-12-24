import { ArrowPathIcon } from "@heroicons/react/24/outline";
import type {
  ActionFunction,
  LoaderFunction,
  MetaFunction,
} from "@remix-run/node";
import { json } from "@remix-run/node";
import {
  Form,
  Link,
  useActionData,
  useLoaderData,
  useNavigation,
} from "@remix-run/react";
import { withZod } from "@remix-validated-form/with-zod";
import { validationError } from "remix-validated-form";
import { z } from "zod";

import {
  Alert,
  Alerts,
  Button,
  kindLabel,
  LinkHealthCheckButton,
  LinkHealthChip,
  Template,
} from "~/components";
import { formatClasses as cx, formatDate, formatString } from "~/helpers";
import { useTranslation } from "~/hooks";
import { en } from "~/i18n";
import type { LinkHealthQueueRow } from "~/link-health/types";
import {
  getLinkHealthQueue,
  manualProbeMessage,
  probeMeetingNow,
  reviewWarning,
} from "~/link-health/db.server";
import { getIDs, getStrings, jsonWith } from "~/utils";

/**
 * The review queue: the only screen that asks a volunteer to *do* something
 * about link health.
 *
 * Organised as three states of certainty rather than one flat list, because the
 * rule this whole system exists to protect is "a failed check is not a verdict".
 * A person looking at this page must be able to tell those apart at a glance.
 */

const validator = withZod(
  z.object({
    meetingID: z.string().min(1),
    // Absent: "Check now". Otherwise a person's answer to a 🟠 page.
    review: z.enum(["valid", "invalid_link"]).optional(),
  }),
);

export const action: ActionFunction = async ({ request }) => {
  // Validating first keeps a malformed post from reaching the prober at all.
  const { data, error } = await validator.validate(await request.formData());
  if (error) return validationError(error);

  const { accountID, userID } = await getIDs(request);
  const strings = await getStrings(request);

  if (data.review) {
    const reviewed = await reviewWarning({
      accountID,
      meetingID: data.meetingID,
      userID,
      verdict: data.review,
    });
    return json(
      reviewed.kind === "reviewed"
        ? {
            success:
              reviewed.verdict === "valid"
                ? strings.link_health.reviewed_valid
                : strings.link_health.reviewed_invalid,
          }
        : {
            info:
              reviewed.kind === "no_link"
                ? strings.link_health.no_link
                : strings.link_health.review_not_warning,
          },
    );
  }

  const result = await probeMeetingNow({
    accountID,
    meetingID: data.meetingID,
    userID,
  });
  return json(manualProbeMessage(result, strings.link_health));
};

export const loader: LoaderFunction = async ({ request }) => {
  const { accountID } = await getIDs(request);
  return jsonWith(request, await getLinkHealthQueue(accountID));
};

export const meta: MetaFunction = () => ({
  title: en.link_health.title,
});

export default function LinkHealthScreen() {
  const { rows, counts, lastRun, nobodyToTell, runHealth, alert } =
    useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const strings = useTranslation();

  // "Nothing needs your attention" is only true once everything has been looked
  // at. With links still unprobed the honest statement is different.
  const stillChecking = counts.neverChecked > 0;
  const everythingFine = counts.total > 0 && !rows.length && !stillChecking;
  const throttledPercent = Math.round(runHealth.throttledShare * 100);
  // A refusal rate this high, or a run that gave up early, means the absence of
  // rows above is partly the absence of evidence.
  const sweepImpaired =
    runHealth.runsConsidered > 0 &&
    (throttledPercent >= 20 || runHealth.stoppedRuns > 0);

  return (
    <Template
      title={strings.link_health.title}
      description={strings.link_health.description}
    >
      <Alerts data={{ ...alert, ...actionData }} />

      <section className="grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-5">
        {(
          [
            ["total", "plain"],
            ["confirmed", "bad"],
            ["pending", "warn"],
            ["warning", "maybe"],
            ["trouble", "plain"],
          ] as const
        ).map(([key, tone]) => (
          <Stat
            key={key}
            label={strings.link_health.summary[key]}
            tone={tone}
            value={counts[key]}
          />
        ))}
      </section>

      <p className="flex flex-wrap items-center gap-2 text-sm text-neutral-600 dark:text-neutral-400">
        <ArrowPathIcon className="h-4 w-4" />
        {lastRun
          ? `${formatString(strings.link_health.last_run, {
              date: formatDate(lastRun.startedAt),
            })} · ${formatString(strings.link_health.links_checked, {
              count: lastRun.checkedCount,
            })}`
          : strings.link_health.never_run}
        {" · "}
        {formatString(strings.link_health.not_checked_count, {
          count: counts.neverChecked,
        })}
      </p>

      {sweepImpaired && (
        <Alert
          message={formatString(strings.link_health.sweep_impaired, {
            percent: throttledPercent,
            runs: runHealth.runsConsidered,
            stopped: runHealth.stoppedRuns,
          })}
          type="warning"
        />
      )}

      {stillChecking && (
        <Alert
          message={formatString(strings.link_health.still_checking, {
            count: counts.neverChecked,
          })}
          type="info"
        />
      )}

      {everythingFine && (
        <Alert message={strings.link_health.empty} type="success" />
      )}

      {!counts.total && (
        <Alert message={strings.link_health.never_run} type="info" />
      )}

      {(["confirmed", "pending", "warning", "trouble"] as const).map(
        (category) => (
          <QueueSection
            description={strings.link_health[`${category}_description`]}
            footnote={
              category === "confirmed" && nobodyToTell
                ? formatString(strings.link_health.nobody_to_tell, {
                    count: nobodyToTell,
                  })
                : undefined
            }
            key={category}
            rows={rows.filter(
              (row: LinkHealthQueueRow) => row.category === category,
            )}
            title={strings.link_health[`${category}_title`]}
          />
        ),
      )}
    </Template>
  );
}

function Stat({
  label,
  tone,
  value,
}: {
  label: string;
  tone: "bad" | "warn" | "maybe" | "plain";
  value: number;
}) {
  return (
    <div className="rounded-md bg-white p-4 shadow dark:bg-black">
      <p className="text-sm text-neutral-600 dark:text-neutral-400">{label}</p>
      <p
        className={cx("mt-1 text-3xl font-semibold tabular-nums", {
          "text-red-700 dark:text-red-400": tone === "bad" && value > 0,
          "text-amber-700 dark:text-amber-400": tone === "warn" && value > 0,
          "text-orange-700 dark:text-orange-400": tone === "maybe" && value > 0,
        })}
      >
        {value}
      </p>
    </div>
  );
}

function QueueSection({
  description,
  footnote,
  rows,
  title,
}: {
  description: string;
  footnote?: string;
  rows: LinkHealthQueueRow[];
  title: string;
}) {
  if (!rows.length) return null;

  return (
    <section className="overflow-hidden rounded-md bg-white shadow dark:bg-black">
      <h2 className="border-b border-neutral-200 px-4 py-3 dark:border-neutral-800">
        <span className="font-semibold">
          {title}{" "}
          <span className="font-normal text-neutral-600 dark:text-neutral-400">
            ({rows.length})
          </span>
        </span>
        <span className="mt-1 block text-sm font-normal text-neutral-600 dark:text-neutral-400">
          {description}
        </span>
      </h2>
      <ul className="divide-y divide-neutral-200 dark:divide-neutral-800">
        {rows.map((row) => (
          <QueueRow key={row.id} row={row} />
        ))}
      </ul>
      {footnote && (
        <p className="border-t border-neutral-200 px-4 py-3 text-sm text-amber-800 dark:border-neutral-800 dark:text-amber-300">
          {footnote}
        </p>
      )}
    </section>
  );
}

function QueueRow({ row }: { row: LinkHealthQueueRow }) {
  const strings = useTranslation();

  return (
    <li className="flex flex-col gap-3 px-4 py-3 sm:flex-row sm:items-center">
      <div className="min-w-0 grow">
        {row.meeting ? (
          <Link
            className="font-medium underline decoration-neutral-400 underline-offset-2 hover:decoration-inherit"
            to={`/meetings/${row.meeting.id}`}
          >
            {row.meeting.name}
          </Link>
        ) : (
          <span className="font-medium">{strings.meetings.notFound}</span>
        )}
        <p className="truncate text-xs text-neutral-600 dark:text-neutral-400">
          {row.meeting?.group?.name}
          {row.meeting?.archived ? ` · ${strings.meetings.archived}` : ""}
          {" · "}
          <span className="font-mono">{row.url}</span>
        </p>
        {row.kind && (
          <p className="mt-1 text-sm font-medium text-neutral-800 dark:text-neutral-200">
            {kindLabel(strings, row.kind)}
          </p>
        )}
        {row.reason && (
          <p className="mt-1 text-sm text-neutral-700 dark:text-neutral-300">
            {row.reason}
          </p>
        )}
        <p className="mt-1 text-xs text-neutral-600 dark:text-neutral-400">
          {strings.link_health.last_checked}:{" "}
          {row.lastCheckedAt
            ? formatDate(row.lastCheckedAt)
            : strings.link_health.never_checked}
          {!!row.consecutiveFailures && (
            <>
              {" "}
              · {strings.link_health.failures}: {row.consecutiveFailures}
            </>
          )}
        </p>
      </div>
      <LinkHealthChip
        confirmed={!!row.confirmedInvalidAt}
        kind={row.kind}
        status={row.status}
      />
      {row.category === "warning" && (
        <ReviewButtons meetingID={row.meetingID} />
      )}
      <LinkHealthCheckButton meetingID={row.meetingID} />
    </li>
  );
}

/**
 * A person opens the link and says what it does. Only for 🟠 pages, which the
 * checker cannot judge; the answer stands while Zoom keeps showing that page.
 */
function ReviewButtons({ meetingID }: { meetingID: string }) {
  const strings = useTranslation();
  const navigation = useNavigation();
  const busy =
    navigation.state !== "idle" &&
    navigation.formData?.get("meetingID") === meetingID;
  return (
    <div className="flex flex-shrink-0 gap-2">
      {(["valid", "invalid_link"] as const).map((verdict) => (
        <Form key={verdict} method="post">
          <input name="meetingID" type="hidden" value={meetingID} />
          <input name="review" type="hidden" value={verdict} />
          <Button
            icon={
              busy && navigation.formData?.get("review") === verdict
                ? "spinner"
                : undefined
            }
            theme="secondary"
          >
            {verdict === "valid"
              ? strings.link_health.review_valid
              : strings.link_health.review_invalid}
          </Button>
        </Form>
      ))}
    </div>
  );
}
