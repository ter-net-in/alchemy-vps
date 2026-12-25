import { AlchemyContext } from "alchemy/AlchemyContext";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Stack } from "alchemy/Stack";
import * as Effect from "effect/Effect";
import { Database, type DatabaseProps } from "./database.ts";
import type { DatabaseChange, DatabaseComparison, DatabaseRef } from "./protocol.ts";
import { HostdError, type Server } from "./server.ts";

export const databaseProvider = ({ call, checked, connected, providerServers, serverId }: Server) =>
  Provider.effect(
    Database,
    Effect.gen(function* () {
      yield* connected;
      const { dev } = yield* AlchemyContext;
      const { name: stack, stage } = yield* Stack;
      const ready = yield* checked(dev);
      providerServers.add(serverId);
      const ref = (name: string): DatabaseRef => ({ stack, stage, name });
      const compare = Effect.fn(function* (name: string, spec: DatabaseProps, known: boolean) {
        yield* ready;
        const result = yield* call<DatabaseComparison>("POST", "/databases/compare", { ref: ref(name), spec, known });
        if (result.warning) yield* Effect.logWarning(`Database ${name}: ${result.warning}`);
        return result;
      });

      const change = Effect.fn(function* (name: string, spec?: DatabaseProps, known?: boolean) {
        yield* ready;
        const body = { key: crypto.randomUUID(), ref: ref(name), spec, known };
        for (;;) {
          const { done, error } = yield* call<DatabaseChange>(
            "POST",
            spec ? "/databases/apply" : "/databases/keep",
            body,
          );
          if (error) return yield* new HostdError({ message: error });
          if (done) return;
          yield* Effect.sleep(200);
        }
      });
      return {
        stables: ["name"],
        list: () => Effect.succeed([]),
        read: Effect.fn(function* ({ fqn, olds, output }) {
          const { active, others } = yield* compare(fqn, olds, !!output);
          if (others)
            yield* Effect.logWarning(
              `Database ${fqn} is new and starts empty. This stage already has ${others.join(", ")}. Renaming a database in your code does not take its data along.`,
            );
          return active ? { name: fqn } : undefined;
        }),
        diff: Effect.fn(function* ({ fqn, news, output }) {
          if (!output) return;
          if (!isResolved(news)) {
            yield* Effect.logWarning(`${fqn} may restart when its database settings are known.`);
            return;
          }
          const { same, restart } = yield* compare(fqn, news, true);
          if (same) return { action: "noop" as const };
          if (restart)
            yield* Effect.logWarning(`Database ${fqn} will restart on ${news.version}. Apps must reconnect.`);
          return { action: "update" as const };
        }),
        reconcile: Effect.fn(function* ({ fqn, news, output }) {
          yield* change(fqn, news, !!output);
          return { name: fqn };
        }),
        delete: ({ fqn }) => change(fqn),
      };
    }),
  );
