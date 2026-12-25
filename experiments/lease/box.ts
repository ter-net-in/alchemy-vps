// The client half of experiment 1b: a leased Alchemy state store and a test provider that share one lease.
import { Resource } from "alchemy";
import { AlchemyContext } from "alchemy/AlchemyContext";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Stack } from "alchemy/Stack";
import { makeHttpStateStore, State, StateStoreError, type StateService } from "alchemy/State";
import * as StateModule from "alchemy/State/State";
import { passphraseEncryption } from "alchemy/State/PassphraseEncryption";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Layer from "effect/Layer";
import type * as Redacted from "effect/Redacted";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

export interface TestAppProps { version: string; secret?: Redacted.Redacted<string> }
export type TestApp = Resource<"Vps.TestApp", TestAppProps, { version: string; release: number }, never, Providers>;
export const TestApp = Resource<TestApp>("Vps.TestApp");
export class Providers extends Provider.ProviderCollection<Providers>()("VpsTest") {}

/**
 * Is this run read-only? Alchemy's main branch says so through `StateAccess`. The published 2.0.0-beta.88 does
 * not have it yet, so there we recognise the command. A wrong guess is safe: it takes a lease that was not
 * needed, or refuses a write.
 */
const readOnlyRun = Effect.gen(function* () {
  const access = (StateModule as { StateAccess?: Context.Reference<"read-write" | "read-only"> }).StateAccess;
  if (access) return (yield* access) === "read-only";
  const args = process.argv.slice(2);
  const command = args.filter((a) => !a.startsWith("-")).join(" ");
  return args.includes("--dry-run") || /^(plan|state (list|ls|read|cat))\b/.test(command);
});

const fail = (message: string) => new StateStoreError({ message });
type Held = { number: number; token: string; lost?: string };

/** Which servers this process has providers for. A stack that mixes two servers is refused before its first write. */
const providerServers = new Set<string>();

export const host = (options: { url: string; serverId: string; token: string }) => {
  const { url, serverId, token } = options;
  const client = process.env.CLIENT_NAME ?? `${process.env.USER}`;
  const leases = new Map<string, Held>();
  const header = () => JSON.stringify([...leases.values()].map(({ number, token }) => ({ number, token })));

  const call = <A>(method: string, path: string, body?: unknown, retry = true): Effect.Effect<A, StateStoreError> =>
    Effect.tryPromise({
      try: async (signal) => {
        for (let attempt = 0; ; attempt++) {
          try {
            const r = await fetch(url + path, {
              method, signal, body: body === undefined ? undefined : JSON.stringify(body),
              headers: { authorization: `Bearer ${token}`, "x-avps-client": client, "x-avps-leases": header(), "content-type": "application/json" },
            });
            if (r.status === 423 && attempt < 60) { await new Promise((ok) => setTimeout(ok, 500)); continue; } // the server is finishing a release
            if (!r.ok) throw fail(((await r.json().catch(() => ({}))) as { error?: string }).error ?? `HTTP ${r.status}`);
            return (r.status === 204 ? undefined : await r.json()) as A;
          } catch (e) {
            // The answer was lost, not refused. Every request here is safe to repeat.
            if (e instanceof StateStoreError || signal.aborted || !retry || attempt >= 20) throw e;
            await new Promise((ok) => setTimeout(ok, 250));
          }
        }
      },
      catch: (e) => (e instanceof StateStoreError ? e : fail(`cannot reach the server: ${(e as Error).message}`)),
    });

  /** Runs before the first contact in a process: never from `alchemy dev`, never with the wrong server. */
  const checked = (dev: boolean) =>
    Effect.cached(
      Effect.gen(function* () {
        if (dev) return yield* fail("alchemy dev does not touch your server. Use `alchemy deploy`.");
        const { serverId: actual } = yield* call<{ serverId: string }>("GET", "/identity");
        if (actual !== serverId) return yield* fail(`this is server ${actual}, but the code expects ${serverId}. Nothing was changed.`);
      }),
    );

  const acquire = (scope: Scope.Scope, stack: string, stage: string) =>
    Effect.gen(function* () {
      const lease = yield* call<Held & { ttl: number }>("POST", "/lease", { stack, stage });
      const held: Held = { number: lease.number, token: lease.token };
      leases.set(`${stack}/${stage}`, held);
      yield* Scope.addFinalizer(scope, Effect.suspend(() => {
        held.lost ??= "released";
        return call("POST", "/lease/release", { number: held.number, token: held.token }, false).pipe(Effect.ignore);
      }));
      yield* call("POST", "/lease/renew", { number: held.number, token: held.token }).pipe(
        Effect.catch((e) => Effect.sync(() => { held.lost ??= e.message; })),
        Effect.delay(lease.ttl / 3),
        Effect.repeat({ while: () => !held.lost }),
        Effect.forkIn(scope),
      );
      return held;
    });

  const makeState = Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const { dev } = yield* AlchemyContext;
    const readOnly = yield* readOnlyRun;
    const ready = yield* checked(dev);
    const http = yield* makeHttpStateStore({
      url, authToken: token, id: "vps",
      transformClient: (request) => HttpClientRequest.setHeaders(request, { "x-avps-leases": header(), "x-avps-client": client }),
    });
    const mutex = Semaphore.makeUnsafe(1);
    const lease = (stack: string, stage: string) =>
      Semaphore.withPermits(mutex, 1)(Effect.suspend(() => {
        const held = leases.get(`${stack}/${stage}`);
        return held ? Effect.succeed(held) : acquire(scope, stack, stage);
      })).pipe(Effect.flatMap((held) => held.lost ? Effect.fail(fail(`the lock on ${stack}/${stage} was lost (${held.lost}); stopping`)) : Effect.void));

    const read = <A>(r: { stack: string; stage: string }, op: Effect.Effect<A, StateStoreError>) =>
      ready.pipe(Effect.andThen(readOnly ? Effect.void : lease(r.stack, r.stage)), Effect.andThen(op));
    const write = <A>(r: { stack: string; stage: string }, op: Effect.Effect<A, StateStoreError>) =>
      readOnly
        ? Effect.fail(fail(`this run is read-only; refusing to write ${r.stack}/${r.stage}`))
        : ready.pipe(
            Effect.andThen(Effect.suspend(() => [...providerServers].every((s) => s === serverId) ? Effect.void
              : Effect.fail(fail("providers and state belong to different servers. Nothing was changed.")))),
            Effect.andThen(lease(r.stack, r.stage)), Effect.andThen(op),
            // The server has the last word. Alchemy's client reports its refusal only as "HTTP 409".
            Effect.mapError((e) => (e.http?.status === 409 ? fail(`the lock on ${r.stack}/${r.stage} was lost; stopping`) : e)));

    const state: StateService = {
      ...http,
      listStacks: () => ready.pipe(Effect.andThen(http.listStacks())),
      listStages: (stack) => ready.pipe(Effect.andThen(http.listStages(stack))),
      list: (r) => read(r, http.list(r)),
      get: (r) => read(r, http.get(r)),
      getReplacedResources: (r) => read(r, http.getReplacedResources(r)),
      getOutput: (r) => read(r, http.getOutput(r)),
      set: (r) => write(r, http.set(r)),
      setOutput: (r) => write(r, http.setOutput(r)),
      delete: (r) => write(r, http.delete(r)),
      deleteStack: (r) =>
        r.stage !== undefined ? write({ stack: r.stack, stage: r.stage }, http.deleteStack(r))
          : state.listStages(r.stack).pipe(
              Effect.flatMap((stages) => Effect.forEach(stages, (stage) => write({ stack: r.stack, stage }, Effect.void), { discard: true })),
              Effect.andThen(http.deleteStack(r))),
    };
    return state;
  });

  const appProvider = Provider.effect(
    TestApp,
    Effect.gen(function* () {
      const { dev } = yield* AlchemyContext;
      const { name: stack, stage } = yield* Stack;
      const ready = yield* checked(dev);
      providerServers.add(serverId);
      const live = (app: string) =>
        ready.pipe(Effect.andThen(call<{ version: string | null; release?: number }>("GET", `/live?${new URLSearchParams({ stack, stage, app })}`)));
      return {
        list: () => Effect.succeed([]),
        // Alchemy trusts its saved state for settled resources, so ask the server what is really live.
        diff: Effect.fn(function* ({ fqn, news, output }) {
          if (!output || !isResolved(news)) return;
          return (yield* live(fqn)).version === news.version ? undefined : { action: "update" as const };
        }),
        read: Effect.fn(function* ({ fqn }) {
          const now = yield* live(fqn);
          return now.version ? { version: now.version, release: now.release! } : undefined;
        }),
        reconcile: Effect.fn(function* ({ fqn, instanceId, news }) {
          yield* ready;
          const lease = leases.get(`${stack}/${stage}`);
          return yield* call<{ version: string; release: number }>("POST", "/releases", {
            key: `${lease?.number}/${instanceId}/${news.version}`, stack, stage, app: fqn, version: news.version,
          });
        }),
        delete: Effect.fn(function* ({ fqn }) {
          yield* ready;
          yield* call("POST", "/live/delete", { stack, stage, app: fqn });
        }),
      };
    }),
  );

  return {
    providers: () => Layer.effect(Providers, Provider.collection([TestApp])).pipe(Layer.provide(appProvider)),
    state: () => Layer.effect(State, Effect.gen(function* () {
      const context = yield* Effect.context<Effect.Services<typeof makeState>>();
      return yield* Effect.cached(makeState.pipe(Effect.provideContext(context), Effect.orDie));
    })).pipe(Layer.provide(passphraseEncryption()), Layer.orDie),
  };
};
