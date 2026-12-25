import { expect, test } from "bun:test";
import { nextRun } from "../src/schedule.ts";

const next = (schedule: string, from: string, timeZone?: string) =>
  new Date(nextRun({ schedule, timeZone }, Date.parse(from))).toISOString();

test("cron uses five fields, UTC and the next strictly future time", () => {
  expect(next("*/5 1-3 * * MON-FRI", "2026-03-30T01:00Z")).toBe("2026-03-30T01:05:00.000Z");
  expect(next("30 0 29 2 *", "2026-03-30T01:00Z")).toBe("2028-02-29T00:30:00.000Z");
  for (const schedule of [
    "* * * * * *",
    "1 2 3",
    "0 0 30 2 *",
    "*/0 3 * * *",
    "60 * * * *",
    "-1 * * * *",
    "0 3 * * *\n",
  ])
    expect(() => next(schedule, "2026-03-30T01:00Z")).toThrow(/five-field/);
  for (const tz of ["UTC+1", "unknown", "+02:00", ""])
    expect(() => next("* * * * *", "2026-03-30T01:00Z", tz)).toThrow(/timeZone/);
});

test("Brussels skips nonexistent times and runs only once when an hour repeats", () => {
  const brussels = (s: string) => next("30 2 * * *", s, "Europe/Brussels");
  expect(brussels("2026-03-28T12:00Z")).toBe("2026-03-30T00:30:00.000Z");
  expect(brussels("2026-10-24T12:00Z")).toBe("2026-10-25T00:30:00.000Z");
  expect(brussels("2026-10-25T00:30Z")).toBe("2026-10-26T01:30:00.000Z");
});
