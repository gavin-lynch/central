/**
 * Compose (and, only if asked, send) the "your link looks broken" emails.
 *
 * Default is a dry run: it prints exactly what would be sent and who would get
 * it, and writes nothing. That is the review step before a real group's inbox is
 * touched.
 *
 *   node --require esbuild-register app/link-health/scripts/link-health-notify.ts --accountID=<id>
 *   node --require esbuild-register app/link-health/scripts/link-health-notify.ts --accountID=<id> --send
 *
 * Sending also requires LINK_HEALTH_EMAIL=on and a real base URL.
 */
import { sendLinkHealthNotices } from "../notices.server";
import { db } from "../../utils/db.server";
import { arg } from "./args";

async function main() {
  const accountID = arg("accountID") ?? process.env.PROBE_ACCOUNT_ID;
  if (!accountID) {
    console.error("link-health-notify: --accountID is required");
    process.exit(2);
  }

  const send = process.argv.includes("--send");
  const result = await sendLinkHealthNotices({
    accountID,
    baseUrl: arg("base-url") ?? process.env.CENTRAL_BASE_URL,
    dryRun: !send,
    // --now=<ISO> pretends it is later: tests the reminder gap and the two-notice cap.
    now: arg("now") ? new Date(arg("now") as string) : undefined,
  });

  console.log(
    JSON.stringify(
      {
        ...result,
        previews: result.previews.map((preview) => ({
          ...preview,
          notice: {
            ...preview.notice,
            instructions: `${preview.notice.instructions.slice(0, 60)}…`,
          },
        })),
      },
      null,
      1,
    ),
  );

  await db.$disconnect();
}

main().catch(async (error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  await db.$disconnect();
  process.exitCode = 1;
});
