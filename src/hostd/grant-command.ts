import { db, digest } from "./db.ts";
import { debug, step } from "./failpoints.ts";
import { entry, parsePolicy, type Stage } from "./grant-policy.ts";
import { enabled, remember } from "./grants.ts";
import { GRANTS, ownerFile } from "./owner-files.ts";
import { Refused, writeDurably } from "./util.ts";

/** Root only, over SSH. No grant-management route on the deploy socket. */
export async function grantCommand(): Promise<never> {
  try {
    if (process.getuid!() !== 0) throw new Refused(403, "Only root can manage grants.");
    if (process.env.AVPS_FAIL_AT) debug("/debug/failpoint", { at: process.env.AVPS_FAIL_AT, action: "kill-hostd" });
    const { text, expected } = JSON.parse(await Bun.stdin.text());

    const read = () => {
      const data = ownerFile(GRANTS, GRANTS, true);
      return data === undefined ? undefined : parsePolicy(data);
    };

    const before = read();
    const next = text === undefined ? undefined : parsePolicy(text);
    const version = digest(["grant-file", before]);
    if (next && expected !== undefined) {
      // Remember the restrictions first. An interruption may deny a deploy but cannot open access.
      await step("reserve-grants", () =>
        db
          .transaction(() => {
            if (expected !== version || digest(["grant-file", read()]) !== version)
              throw new Refused(409, "Grants changed. Review them again.");
            remember();
          })
          .immediate(),
      );
      await step("write-grants", () => writeDurably(GRANTS, JSON.stringify(next), 0o600));
    }
    const omitted =
      next &&
      (db.query("SELECT stack,stage FROM stack_owners ORDER BY stack,stage").all() as Stage[]).filter(
        (s) => !entry(next, s),
      );
    console.log(JSON.stringify({ before, next, version, omitted, missing: !before && enabled() }));
  } catch (e) {
    console.log(
      JSON.stringify({
        error: e instanceof Refused ? e.message : "Could not read or write grants.json. Check the file as root.",
      }),
    );
  }
  process.exit(0);
}
