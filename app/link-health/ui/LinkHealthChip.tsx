import { formatClasses as cx } from "~/helpers";
import { useTranslation } from "~/hooks";
import { isWarning } from "~/link-health/types";

/**
 * The one place a link's health is turned into words and colour.
 *
 * Rules it enforces, so no route has to remember them:
 *   - red belongs to a *confirmed* failure only;
 *   - a single failure is amber, and says "failed once";
 *   - a throttle/block/network error is neutral grey and says we could not
 *     check — being unable to reach Zoom is never evidence about the link;
 *   - an answer only a person can judge (an external meeting, a registration
 *     form) is orange and says "maybe invalid";
 *   - a link known to work shows nothing: only what needs attention is marked.
 */
export function LinkHealthChip({
  confirmed,
  kind,
  status,
}: {
  confirmed: boolean;
  kind?: string | null;
  status: string | null | undefined;
}) {
  const strings = useTranslation();
  const tone = getTone(status, confirmed, kind);
  if (tone === "good") return null;
  const key =
    tone === "maybe"
      ? "maybe_invalid"
      : confirmed && status === "invalid_link"
        ? "confirmed"
        : (status ?? "unknown");
  const label = statusLabel(strings, key);

  return (
    <span
      className={cx(
        "inline-flex w-fit flex-shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-0.5 text-xs font-semibold",
        {
          "bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-300":
            tone === "bad",
          "bg-amber-100 text-amber-900 dark:bg-amber-950 dark:text-amber-200":
            tone === "warn",
          "bg-orange-100 text-orange-900 dark:bg-orange-950 dark:text-orange-200":
            tone === "maybe",
          "border border-neutral-300 text-neutral-600 dark:border-neutral-700 dark:text-neutral-400":
            tone === "neutral",
        },
      )}
    >
      <span
        aria-hidden="true"
        className={cx("h-1.5 w-1.5 rounded-full", {
          "bg-red-500": tone === "bad",
          "bg-amber-500": tone === "warn",
          "bg-orange-500": tone === "maybe",
          "bg-neutral-400": tone === "neutral",
        })}
      />
      {label}
    </span>
  );
}

type Strings = ReturnType<typeof useTranslation>;

/** The words for a stored status (or `maybe_invalid` / `confirmed`). */
export function statusLabel(strings: Strings, status: string): string {
  return (
    strings.link_health.status[
      status as keyof Strings["link_health"]["status"]
    ] ?? strings.link_health.status.unknown
  );
}

/** The words for why a link got its answer. */
export function kindLabel(strings: Strings, kind: string): string {
  return (
    strings.link_health.kind[kind as keyof Strings["link_health"]["kind"]] ??
    kind
  );
}

export function getTone(
  status: string | null | undefined,
  confirmed: boolean,
  kind?: string | null,
): "bad" | "warn" | "maybe" | "good" | "neutral" {
  if (confirmed) return "bad";
  if (status === "blocked" && isWarning(kind)) return "maybe";
  switch (status) {
    case "valid":
      return "good";
    case "invalid_link":
      return "warn";
    default:
      return "neutral";
  }
}
