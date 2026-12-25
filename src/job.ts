import { Resource } from "alchemy";
import { isResolved } from "alchemy/Diff";
import * as Effect from "effect/Effect";
import { containerSpec, type ContainerProps } from "./app.ts";
import { hashSource } from "./context.ts";
import type { JobSpec } from "./protocol.ts";
import { nextRun } from "./schedule.ts";
import type { Providers } from "./server.ts";

export interface JobProps extends ContainerProps {
  /** Five cron fields, from minute to day of week. */
  schedule: string;
  /** A time zone such as Europe/Brussels. @default "UTC" */
  timeZone?: string;
  /** Replaces the image's CMD. The first element is the program, the others its arguments. */
  command?: readonly string[];
  /** Stop a run after this many minutes. @default 60 */
  timeoutMinutes?: number;
}

export interface JobAttributes { release: number }
export type Job = Resource<"Vps.Job", JobProps, JobAttributes, never, Providers>;

// Alchemy skips the planning read on a first deploy with unresolved properties such as db.name.
// Check the schedule and remember a known source even then. The resource belongs to this stack evaluation only.
export const plannedSources = new WeakMap<object, string>();
export const Job = new Proxy(Resource<Job>("Vps.Job"), {
  apply(target, self, args) {
    const result = Reflect.apply(target, self, args);
    if (typeof args[0] !== "string") return result;
    return Effect.tap(result as Effect.Effect<Job>, (job) => Effect.gen(function* () {
      const props = job.Props;
      if (isResolved(props.schedule) && isResolved(props.timeZone)) nextRun(props, Date.now());
      if (!isResolved(props as unknown) && isResolved(props.source) && "context" in props.source) {
        const source = props.source;
        const hash = yield* Effect.promise(() => hashSource(source).catch(() => undefined));
        plannedSources.set(job, hash ? `source:${hash}` : "nothing was approved");
      }
    }));
  },
});

export function jobSpec(props: JobProps, image: string): JobSpec {
  const { schedule, timeZone, command, timeoutMinutes } = props;
  return { ...containerSpec(props, image), schedule,
    ...(timeZone !== undefined && { timeZone }),
    ...(command !== undefined && { command }),
    ...(timeoutMinutes !== undefined && { timeoutMinutes }),
  };
}
