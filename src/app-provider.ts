import { lstat } from "node:fs/promises";
import { AlchemyContext } from "alchemy/AlchemyContext";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Stack } from "alchemy/Stack";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { App, toSpec, type AppAttributes, type AppProps } from "./app.ts";
import { ensureBuilt } from "./build.ts";
import { Changed, hashSource } from "./context.ts";
import { jobSpec, type Job, type JobProps } from "./job.ts";
import { logHint, readLogs } from "./logs.ts";
import type { AppRef, AppSpec, JobSpec, Comparison, OpView } from "./protocol.ts";
import { attempt, HostdError, inWords, settle, type Server } from "./server.ts";

/** Public names, for a check before the image is known. */
const namesOf = ({ domain, alsoAt = [], redirectFrom = [] }: AppProps) => [...(domain ? [domain] : []), ...alsoAt, ...redirectFrom].map((d) => d.toLowerCase());

/** `Vps.App` on one server. */
export const appProvider = (server: Server) => Provider.effect(App, containerProvider(server, "apps"));

export const containerProvider = (server: Server, path: "apps" | "jobs", early?: WeakMap<object, string>) => {
  const { call, checked, connected, connection, providerServers, serverId } = server;
  return Effect.gen(function* () {
    yield* connected;
    const { dev } = yield* AlchemyContext;
    const { name: stack, stage, resources } = yield* Stack;
    const ready = yield* checked(dev);
    providerServers.add(serverId);
    const ref = (fqn: string): AppRef => ({ stack, stage, app: fqn });
    const attributes = (op: OpView): AppAttributes =>
      op.domain ? { url: `https://${op.domain}`, domain: op.domain, release: op.id } : { release: op.id };
    const compare = (fqn: string, spec?: AppSpec | JobSpec, domains?: string[]) => ready.pipe(Effect.andThen(call<Comparison>("POST", `/${path}/compare`, { ref: ref(fqn), spec, domains })));
    const specOf = (props: AppProps | JobProps) => {
      const { source } = props;
      const spec = (image: string) => "schedule" in props ? jobSpec(props, image) : toSpec(props, image);
      return "image" in source ? Effect.succeed(spec(source.image))
        : attempt(() => hashSource(source)).pipe(Effect.map((hash) => spec(`source:${hash}`)));
    };
    /** The images that were planned. What is deployed must be what was approved. */
    const planned = new Map<string, string>();
    const logs = (fqn: string, options: Provider.LogsInput, follow = false) => Stream.unwrap(Effect.gen(function* () {
      yield* ready;
      const signal = yield* Effect.abortSignal;
      return Stream.fromAsyncIterable(
        readLogs(connection, ref(fqn), { since: options.since, lines: options.limit, follow }, signal),
        (e) => new HostdError({ message: inWords(e) }),
      );
    }));

    return {
      stables: [],
      list: () => Effect.succeed([]),
      logs: ({ fqn, options }) => Stream.runCollect(logs(fqn, options)),
      tail: ({ fqn }) => logs(fqn, { limit: 0 }, true),
      // Alchemy trusts its saved state, so it would miss a rollback. Ask the server what is really live.
      diff: Effect.fn(function* ({ fqn, news, output }) {
        if (!isResolved(news)) return;
        const spec = yield* specOf(news as AppProps | JobProps);
        planned.set(fqn, spec.image); // also after a failed first deploy, when read had only its old settings
        if (!output) return;
        const { live, same } = yield* compare(fqn, spec);
        if (same) {
          // Said outright: Alchemy would otherwise compare the settings as written, and a folder can have another path in CI.
          if (live!.id === output.release) return { action: "noop" as const };
          yield* Effect.logInfo(`${fqn} already runs this version on the server. Deploying only updates Alchemy's saved state.`);
          return { action: "update" as const };
        }
        if (!live) yield* Effect.logWarning(`${fqn} no longer exists on the server. This deploy puts it back.`);
        else if (live.rollbackOf)
          yield* Effect.logWarning(`${fqn} was rolled back on the server by ${live.client} on ${live.at.slice(0, 16).replace("T", " ")} UTC: release ${live.rollbackOf} is live again. This deploy replaces it with your code.`);
        else if (live.id !== output.release) yield* Effect.logWarning(`${fqn} was changed on the server since the last deploy: release ${live.id} is live.`);
        return { action: "update" as const };
      }),
      read: Effect.fn(function* ({ fqn, olds, output }) {
        // For an app that is not deployed yet, Alchemy plans with this. It can ask again while deploying: the first answer counts.
        if (!output && !planned.has(fqn)) {
          // After a failed first deploy these are its old settings. That folder may be gone, and must not block a destroy or a
          // corrected deploy, which plans with diff after this.
          const context = "context" in olds.source ? olds.source.context : undefined;
          const found = context === undefined || (yield* attempt(() => lstat(context).then(() => true, (e) => { if (e.code === "ENOENT") return false; throw e; })));
          if (!found) yield* Effect.logWarning(`${fqn}: the folder ${context} does not exist. It is needed to deploy, not to destroy.`);
          planned.set(fqn, found ? (yield* specOf(olds)).image : "nothing was approved");
        }
        const { live } = yield* compare(fqn, undefined, output || "schedule" in olds ? undefined : namesOf(olds));
        return live ? attributes(live) : undefined;
      }),
      reconcile: Effect.fn(function* ({ fqn, news, session }) {
        yield* ready;
        const spec = yield* specOf(news);
        if (spec.image !== (early?.get(resources[fqn]!) ?? planned.get(fqn) ?? spec.image)) return yield* new HostdError({ message: new Changed().message });
        const { source } = news;
        if ("context" in source) {
          const say = yield* Effect.context<never>();
          const listener = { note: (text: string) => void Effect.runForkWith(say)(session.note(text)), warn: (text: string) => void Effect.runForkWith(say)(Effect.logWarning(`${fqn}: ${text}`)) };
          yield* attempt((signal) => ensureBuilt(connection, ref(fqn), source, spec.image.slice(7), listener, signal));
        }
        // With the key, asking again after a lost answer returns the first result.
        const op = yield* call<OpView>("POST", `/${path}/release`, { key: crypto.randomUUID(), ref: ref(fqn), spec });
        if (!op.settled) yield* session.note(path === "jobs" ? `preparing job release ${op.id}` : `release ${op.id} is running on the server`);
        const done = yield* settle(server, op);
        if (done.phase !== "succeeded") return yield* new HostdError({ message: `release ${op.id} of ${fqn} failed and was undone: ${done.error}${logHint(connection.target, done)}` });
        return attributes(done);
      }),
      delete: Effect.fn(function* ({ fqn, session }) {
        yield* ready;
        if (path === "jobs") yield* session.note("stopping the schedule and waiting up to 30 seconds for a busy run");
        const done = yield* call<OpView>("POST", `/${path}/delete`, { key: crypto.randomUUID(), ref: ref(fqn) }).pipe(
          Effect.flatMap((op) => settle(server, op)),
          Effect.catch((e) => (e.status === 404 ? Effect.void : Effect.fail(e))), // it is gone already
        );
        if (done && done.phase === "failed") return yield* new HostdError({ message: done.error ?? "Deletion failed. Try again." });
      }),
    } satisfies Provider.ProviderServiceInput<App | Job>;
  });
};
