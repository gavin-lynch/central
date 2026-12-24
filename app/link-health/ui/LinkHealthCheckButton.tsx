import { useFetcher } from "@remix-run/react";

import { useTranslation } from "~/hooks";
import { Button } from "~/components/Button";

/**
 * "Check now": one person asking about one link.
 *
 * Posts `subaction=recheck` plus the meeting id to the route that renders it,
 * without a <form> of its own, so it can sit inside the meeting's edit form
 * (next to the Conference URL field) without submitting it. The answer to the
 * click is shown under the button. The probe itself is debounced and
 * lease-guarded server-side; clicking twice is harmless.
 */
export function LinkHealthCheckButton({
  meetingID,
  theme = "secondary",
}: {
  meetingID: string;
  theme?: "primary" | "secondary";
}) {
  const strings = useTranslation();
  const fetcher = useFetcher<{ success?: string; info?: string }>();
  const submitting = fetcher.state !== "idle";
  const message = fetcher.data?.success ?? fetcher.data?.info;
  return (
    <div className="flex flex-col items-start gap-2">
      <Button
        icon={submitting ? "spinner" : undefined}
        onClick={() =>
          fetcher.submit(
            { subaction: "recheck", meetingID },
            { method: "post" },
          )
        }
        theme={theme}
      >
        {submitting
          ? strings.link_health.checking
          : strings.link_health.check_now}
      </Button>
      {message && !submitting && (
        <p
          aria-live="polite"
          className="text-sm text-neutral-700 dark:text-neutral-300"
        >
          {message}
        </p>
      )}
    </div>
  );
}
