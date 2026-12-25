import * as Cron from "effect/Cron";
import type { JobSpec } from "./protocol.ts";

/** The same check while planning and on the server. Cron also accepts seconds and numeric offsets. */
export function nextRun({ schedule, timeZone = "UTC" }: Pick<JobSpec, "schedule" | "timeZone">, after: number) {
  if (typeof timeZone !== "string" || timeZone.length > 100 || !/^[a-zA-Z][a-zA-Z0-9_+/-]*$/.test(timeZone))
    throw new Error("Use a named timeZone such as Europe/Brussels.");
  try {
    new Intl.DateTimeFormat("en", { timeZone });
  } catch {
    throw new Error("Unknown timeZone. Use a name such as Europe/Brussels.");
  }
  const invalid = "Use a five-field cron schedule that can run, such as 0 3 * * *.";
  if (
    typeof schedule !== "string" ||
    schedule.length > 256 ||
    !/^[a-zA-Z0-9*,/ -]+$/.test(schedule) ||
    schedule.trim().split(/ +/).length !== 5
  )
    throw new Error(invalid);
  try {
    const cron = Cron.parseUnsafe(schedule, timeZone, { onDstOverlap: "earlier" });
    // Effect can move a nonexistent time into the hour after a spring clock change.
    for (let i = 0; i < 10; i++) {
      const next = Cron.next(cron, after);
      if (Cron.match(cron, next)) return next.getTime();
      after = next.getTime();
    }
  } catch {
    /* give the same message for parse errors and impossible dates */
  }
  throw new Error(invalid);
}
