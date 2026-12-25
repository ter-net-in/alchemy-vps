// The Alchemy side: a state store and a provider that share one lock and one connection.
import { AlchemyContext } from "alchemy/AlchemyContext";
import * as Provider from "alchemy/Provider";
import { makeHttpStateStore, State, StateStoreError, type StateService } from "alchemy/State";
import { passphraseEncryption } from "alchemy/State/PassphraseEncryption";
import { Stack } from "alchemy/Stack";
import * as StateModule from "alchemy/State/State";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import { App } from "./app.ts";
import { appProvider } from "./app-provider.ts";
import { Database } from "./database.ts";
import { databaseProvider } from "./database-provider.ts";
import { Connection, HostdRefused, type SshTarget } from "./connection.ts";
import { Job } from "./job.ts";
import { jobProvider } from "./job-provider.ts";
import { projectId } from "./project.ts";
import type { HeldLease, Identity } from "./protocol.ts";
import { HostdError, inWords, Providers, type Server } from "./server.ts";
import { StaticSite } from "./static-site.ts";
import { staticSiteProvider } from "./static-site-provider.ts";
import { checkVersions } from "./versions.ts";

// Until Alchemy supplies StateAccess, only recognise commands that cannot apply a change.
// In particular, bare "state" has a delete key, and "drift" can offer a repair.
export function readsOnly(argv: string[]) {
  const args = argv.slice(0, argv.includes("--") ? argv.indexOf("--") : argv.length);
  const yes = /^(true|yes|on|1|y)$/;
  const no = /^(false|no|off|0|n)$/;
  // Global flags can occur before a command or between its words.
  const words: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (/^--log-(level|format)$/.test(arg)) i++;
    else if (/^--(no-input|fast-distilled)$/.test(arg)) {
      if (yes.test(args[i + 1]!) || no.test(args[i + 1]!)) i++;
    } else if (!/^--(no-input|fast-distilled|log-level|log-format)=/.test(arg)) words.push(arg);
  }
  const [command, sub] = words;
  if (command === "plan" || command === "logs") return true;
  if (command === "state") return ["list", "ls", "read", "cat", "logs"].includes(sub!);
  if (command === "drift") {
    const plain = args.includes("--no-input") || (!process.stdin.isTTY && process.env.ALCHEMY_TUI !== "1");
    return plain && !words.some((w) => /^--(yes|repair)(=|$)|^-y/.test(w));
  }
  if (command !== "deploy" && command !== "destroy" && !(command === "unsafe" && sub === "nuke")) return false;
  const flags = words.filter((w) => /^--(no-)?dry-run(=|$)/.test(w));
  if (flags.length !== 1) return false;
  if (flags[0] === "--dry-run") return !no.test(words[words.indexOf("--dry-run") + 1]!);
  return /^--dry-run=(true|yes|on|1|y)$/.test(flags[0]!);
}

const readOnlyRun = Effect.gen(function* () {
  const access = (StateModule as { StateAccess?: Context.Reference<"read-write" | "read-only"> }).StateAccess;
  if (access) return (yield* access) === "read-only";
  return readsOnly(process.argv.slice(2));
});

interface Held extends HeldLease {
  lost?: string;
}

const stateError = (message: string) => new StateStoreError({ message });

/** The servers that this process has providers for. A stack that mixes two servers is refused before its first write. */
const providerServers = new Set<string>();

export interface HostOptions {
  /** `deploy@example.com`, or the full settings. */
  ssh: string | SshTarget;
  /** Printed by `alchemy-vps init`. Protects you from deploying to the wrong machine. */
  serverId: string;
  /** Public identity shared by everyone who deploys this project. By default, derived from Git. */
  project?: string;
}

/** One server. Use its `providers()` and its `state()` together in a stack. */
export const host = ({ ssh, serverId, project }: HostOptions) => {
  const verify = () => checkVersions(readsOnly(process.argv.slice(2)));
  verify();
  const connection = new Connection(typeof ssh === "string" ? { destination: ssh } : ssh);
  const leases = connection.leases as Map<string, Held>;

  const call = <A>(method: "GET" | "POST", path: string, body?: unknown, retry = true): Effect.Effect<A, HostdError> =>
    Effect.tryPromise({
      try: (signal) => connection.call<A>(method, path, body, { signal, retry }),
      catch: (e) => new HostdError({ message: inWords(e), status: e instanceof HostdRefused ? e.status : undefined }),
    });

  const connected = Effect.acquireRelease(
    Effect.sync(() => {
      // The entrypoint may have loaded more modules after a helper constructed this host.
      verify();
      connection.retain();
    }),
    () => Effect.sync(() => connection.letGo()),
  );

  /** Runs before the first contact: never from `alchemy dev`, never with the wrong server. */
  const checked = (dev: boolean) =>
    Effect.cached(
      Effect.gen(function* () {
        if (dev)
          return yield* new HostdError({ message: "alchemy dev does not touch your server. Use `alchemy deploy`." });
        const { serverId: actual, stackNames, serverGrants } = yield* call<Identity>("GET", "/identity");
        if (actual !== serverId)
          return yield* new HostdError({
            message: `this is server ${actual}, but your code expects ${serverId}. Nothing was changed.`,
          });
        if (!stackNames)
          return yield* new HostdError({
            message: "This server cannot reserve stack names yet. Run `alchemy-vps init` again.",
          });
        if (process.env.ALCHEMY_VPS_TOKEN && !serverGrants)
          return yield* new HostdError({
            message: "This server cannot check grants yet. Run `alchemy-vps init` again.",
          });
        connection.project ??= yield* Effect.try({
          try: () => projectId(project),
          catch: (e) => new HostdError({ message: inWords(e) }),
        });
      }),
    );

  const acquire = (scope: Scope.Scope, stack: string, stage: string) =>
    Effect.gen(function* () {
      const { ttl, ...lease } = yield* call<HeldLease & { ttl: number }>("POST", "/lease", { stack, stage });
      const held: Held = { ...lease };
      leases.set(JSON.stringify([stack, stage]), held);
      yield* Scope.addFinalizer(
        scope,
        Effect.suspend(() => {
          held.lost ??= "it was given back";
          return call("POST", "/lease/release", lease, false).pipe(Effect.ignore);
        }),
      );
      yield* call("POST", "/lease/renew", lease).pipe(
        Effect.catch((e) =>
          Effect.sync(() => {
            held.lost ??= e.message;
          }),
        ),
        Effect.delay(ttl / 3),
        Effect.repeat({ while: () => !held.lost }),
        Effect.forkIn(scope),
      );
      return held;
    });

  const makeState = Effect.gen(function* () {
    const scope = yield* Effect.scope;
    yield* connected;
    const { dev } = yield* AlchemyContext;
    const readOnly = yield* readOnlyRun;
    const ready = (yield* checked(dev)).pipe(Effect.mapError((e) => stateError(e.message)));
    // Alchemy's own client, with its requests sent through our tunnel.
    const client = HttpClient.transform(yield* HttpClient.HttpClient, (send) =>
      Effect.provideService(send, FetchHttpClient.Fetch, connection.fetch as typeof globalThis.fetch),
    );
    const http = yield* makeHttpStateStore({ url: "http://hostd", authToken: "not-used-over-ssh", id: "vps" }).pipe(
      Effect.provideService(HttpClient.HttpClient, client),
    );

    const mutex = Semaphore.makeUnsafe(1);
    const lost = (stack: string, stage: string, why: string) =>
      stateError(`the lock on ${stack}/${stage} was lost: ${why}. Stopping. Run the deploy again.`);

    const lease = (stack: string, stage: string) =>
      Semaphore.withPermits(
        mutex,
        1,
      )(
        Effect.suspend(() => {
          const held = leases.get(JSON.stringify([stack, stage]));
          return held
            ? Effect.succeed(held)
            : acquire(scope, stack, stage).pipe(Effect.mapError((e) => stateError(e.message)));
        }),
      ).pipe(Effect.flatMap((held) => (held.lost ? Effect.fail(lost(stack, stage, held.lost)) : Effect.void)));

    // Alchemy plans with reads alone, so ask before the first one whether this name is ours.
    const own = yield* Stack;
    const ours = yield* Effect.cached(
      call("GET", `/stacks/check?${new URLSearchParams({ stack: own.name, stage: own.stage })}`).pipe(
        Effect.mapError((e) => stateError(e.message)),
      ),
    );
    interface Where {
      stack: string;
      stage: string;
    }

    const read = <A>(r: Where, op: Effect.Effect<A, StateStoreError>) =>
      ready.pipe(
        // A reference to another stack only looks at it. It needs no lock, and may belong to another project.
        Effect.andThen(
          r.stack !== own.name || r.stage !== own.stage ? Effect.void : readOnly ? ours : lease(r.stack, r.stage),
        ),
        Effect.andThen(op),
      );

    const write = <A>(r: Where, op: Effect.Effect<A, StateStoreError>) =>
      readOnly
        ? Effect.fail(stateError(`this command only reads; refusing to change ${r.stack}/${r.stage}`))
        : ready.pipe(
            Effect.andThen(
              Effect.suspend(() =>
                [...providerServers].every((s) => s === serverId)
                  ? Effect.void
                  : Effect.fail(stateError("providers and state belong to different servers. Nothing was changed.")),
              ),
            ),
            Effect.andThen(lease(r.stack, r.stage)),
            Effect.andThen(op),
            // The server has the last word. Alchemy's client reports its refusal only as "HTTP 409".
            Effect.mapError((e) => (e.http?.status === 409 ? lost(r.stack, r.stage, "another deploy took over") : e)),
          );

    const state: StateService = {
      ...http,
      listStacks: () => ready.pipe(Effect.andThen(http.listStacks())),
      listStages: (stack) => ready.pipe(Effect.andThen(http.listStages(stack))),
      list: (r) => read(r, http.list(r)),
      get: (r) => read(r, http.get(r)),

      // Alchemy drains replacements on every apply, even a no-op upgrade with no outputs and no other writes.
      getReplacedResources: (r) =>
        readOnly
          ? read(r, http.getReplacedResources(r))
          : write(
              r,
              call("POST", "/stacks/claim", r).pipe(
                Effect.mapError((e) => stateError(e.message)),
                Effect.andThen(http.getReplacedResources(r)),
              ),
            ),

      getOutput: (r) => read(r, http.getOutput(r)),
      set: (r) => write(r, http.set(r)),
      setOutput: (r) => write(r, http.setOutput(r)),
      delete: (r) => write(r, http.delete(r)),

      deleteStack: (r) =>
        r.stage !== undefined
          ? write({ stack: r.stack, stage: r.stage }, http.deleteStack(r))
          : state.listStages(r.stack).pipe(
              Effect.flatMap((stages) =>
                Effect.forEach(stages, (stage) => write({ stack: r.stack, stage }, Effect.void), { discard: true }),
              ),
              Effect.andThen(http.deleteStack(r)),
            ),
    };
    return state;
  });

  const server: Server = { serverId, connection, call, connected, checked, providerServers };

  return {
    providers: () =>
      Layer.effect(Providers, Provider.collection([App, Database, StaticSite, Job])).pipe(
        Layer.provide(
          Layer.mergeAll(
            appProvider(server),
            databaseProvider(server),
            staticSiteProvider(server),
            jobProvider(server),
          ),
        ),
      ),

    /** Secrets in the saved state are encrypted with `ALCHEMY_STATE_PASSPHRASE`. Keep it in a password manager. */
    state: () =>
      Layer.effect(
        State,
        Effect.gen(function* () {
          const context = yield* Effect.context<Effect.Services<typeof makeState>>();
          return yield* Effect.cached(makeState.pipe(Effect.provideContext(context), Effect.orDie));
        }),
      ).pipe(Layer.provide(passphraseEncryption()), Layer.orDie),
  };
};
