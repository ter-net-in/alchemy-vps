// What every resource needs to talk to one server.
import * as Provider from "alchemy/Provider";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import type { Connection } from "./connection.ts";
import type { OpView } from "./protocol.ts";

export class Providers extends Provider.ProviderCollection<Providers>()("Vps") {}

export class HostdError extends Data.TaggedError("HostdError")<{
  readonly message: string;
  readonly status?: number;
}> {}

export const inWords = (e: unknown) => (e instanceof Error ? e.message : String(e));

export interface Server {
  readonly serverId: string;
  readonly connection: Connection;
  /** One request to hostd, under the leases that this process holds. A request that is not safe to repeat needs a key. */
  readonly call: <A>(
    method: "GET" | "POST",
    path: string,
    body?: unknown,
    retry?: boolean,
  ) => Effect.Effect<A, HostdError>;
  /** Keeps the SSH connection open for as long as the provider is in use. */
  readonly connected: Effect.Effect<void, never, Scope.Scope>;
  /** Runs before the first contact: never from `alchemy dev`, never with the wrong server. */
  readonly checked: (dev: boolean) => Effect.Effect<Effect.Effect<void, HostdError>>;
  /** Every provider adds its server here. A stack that mixes two servers is refused before its first write. */
  readonly providerServers: Set<string>;
}

/** Waits for an operation that hostd accepted. */
export const settle = (server: Server, first: OpView): Effect.Effect<OpView, HostdError> =>
  first.settled
    ? Effect.succeed(first)
    : server
        .call<OpView>("GET", `/ops/${first.id}`)
        .pipe(
          Effect.flatMap((op) =>
            op.settled ? Effect.succeed(op) : Effect.sleep(200).pipe(Effect.andThen(settle(server, op))),
          ),
        );

/** For code that works with promises. */
export const attempt = <A>(run: (signal: AbortSignal) => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: (e) => new HostdError({ message: inWords(e) }) });
