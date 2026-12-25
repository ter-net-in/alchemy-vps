import { lstat } from "node:fs/promises";
import { AlchemyContext } from "alchemy/AlchemyContext";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Stack } from "alchemy/Stack";
import * as Effect from "effect/Effect";
import { uploadSource } from "./build.ts";
import { HostdRefused } from "./connection.ts";
import { Changed, listSite, packSource } from "./context.ts";
import type { AppRef, Comparison, OpView, SiteFile, SiteSpec } from "./protocol.ts";
import { attempt, HostdError, settle, type Server } from "./server.ts";
import { checkPages, siteHash } from "./site-files.ts";
import { StaticSite, type StaticSiteAttributes, type StaticSiteProps } from "./static-site.ts";

export const staticSiteProvider = (server: Server) => {
  const { call, checked, connected, connection, providerServers, serverId } = server;
  return Provider.effect(
    StaticSite,
    Effect.gen(function* () {
      yield* connected;
      const { dev } = yield* AlchemyContext;
      const { name: stack, stage } = yield* Stack;
      const ready = yield* checked(dev);
      providerServers.add(serverId);
      const ref = (app: string): AppRef => ({ stack, stage, app });

      const attributes = (op: OpView): StaticSiteAttributes => ({
        url: `https://${op.domain!}`,
        domain: op.domain!,
        release: op.id,
      });

      const compare = (app: string, spec?: SiteSpec, files?: SiteFile[]) =>
        ready.pipe(
          Effect.andThen(
            call<Comparison & { needed?: string[] }>("POST", "/sites/compare", { ref: ref(app), spec, files }),
          ),
          Effect.catch((e) =>
            Effect.fail(
              e.status === 404
                ? new HostdError({
                    message: "This server does not know static sites yet. Run `alchemy-vps init` for it again.",
                  })
                : e,
            ),
          ),
        );

      const planned = new Map<string, string>();
      const scan = Effect.fn(function* (app: string, props: StaticSiteProps) {
        const { hash, files, listing, hidden } = yield* attempt(() => listSite(props.dir));
        if (hidden)
          yield* Effect.logWarning(
            `${app} skipped ${hidden} hidden files or folders. Hidden names such as .env and .git are never uploaded.`,
          );
        const spec: SiteSpec = {
          domain: props.domain.toLowerCase(),
          source: hash,
          spa: props.spa,
          notFound: props.notFound?.replace(/^\//, ""),
        };
        yield* attempt(async () => checkPages(files, spec.spa, spec.notFound));
        return { spec, files, listing };
      });

      return {
        stables: [],
        list: () => Effect.succeed([]),
        read: Effect.fn(function* ({ fqn, olds, output }) {
          // A first deploy plans through read. A second read at apply time must not replace the approved hash.
          let spec: SiteSpec | undefined;
          if (!output && !planned.has(fqn)) {
            // After a failed first deploy these are its old settings. That folder may be gone, and must not block a destroy or
            // a corrected deploy, which plans with diff after this.
            const found = yield* attempt(() =>
              lstat(olds.dir).then(
                () => true,
                (e) => {
                  if (e.code === "ENOENT") return false;
                  throw e;
                },
              ),
            );
            if (found) spec = (yield* scan(fqn, olds)).spec;
            else
              yield* Effect.logWarning(
                `${fqn}: the folder ${olds.dir} does not exist. It is needed to deploy, not to destroy.`,
              );
            planned.set(fqn, spec?.source ?? "nothing was approved");
          }
          const { live } = yield* compare(fqn, spec);
          return live ? attributes(live) : undefined;
        }),
        diff: Effect.fn(function* ({ fqn, news, output }) {
          if (!isResolved(news)) return;
          const { spec } = yield* scan(fqn, news as StaticSiteProps);
          planned.set(fqn, spec.source);
          const { live, same } = yield* compare(fqn, spec);
          if (same && live?.id === output?.release) return { action: "noop" as const };
          if (same)
            yield* Effect.logInfo(`${fqn} already runs this version. Deploying only updates Alchemy's saved state.`);
          else if (live?.rollbackOf)
            yield* Effect.logWarning(
              `${fqn} was rolled back on the server by ${live.client} on ${live.at} to release ${live.rollbackOf}. This deploy replaces it with your code.`,
            );
          else if (!live && output)
            yield* Effect.logWarning(`${fqn} no longer exists on the server. This deploy puts it back.`);
          return { action: "update" as const };
        }),
        reconcile: Effect.fn(function* ({ fqn, news, session }) {
          yield* ready;
          const { spec, listing, files } = yield* scan(fqn, news);
          if (planned.has(fqn) && planned.get(fqn) !== spec.source)
            return yield* new HostdError({ message: new Changed().message });
          const { live, same, needed } = yield* compare(fqn, spec, files);
          if (same) return attributes(live!);
          const wanted = new Set(needed);
          const changed = files.filter((f) => wanted.has(f.path));
          const subset = { ...listing, entries: listing.entries.filter((e) => wanted.has(e.path)) };
          if (changed.length) yield* session.note(`sending ${changed.length} of ${files.length} files`);
          const key = crypto.randomUUID();
          const op = yield* attempt(async (signal) => {
            for (let tries = 0; ; tries++) {
              try {
                const archive = changed.length
                  ? await uploadSource(connection, ref(fqn), packSource(null, subset, siteHash(changed)), signal)
                  : undefined;
                return await connection.call<OpView>(
                  "POST",
                  "/sites/release",
                  {
                    key,
                    ref: ref(fqn),
                    spec,
                    files,
                    upload: archive?.upload,
                    sha256: archive?.sha256,
                  },
                  { signal },
                );
              } catch (e) {
                if (!(e instanceof HostdRefused && e.status === 410 && tries < 2)) throw e;
              }
            }
          });
          const done = yield* settle(server, op);
          if (done.phase !== "succeeded")
            return yield* new HostdError({ message: `release ${op.id} of ${fqn} failed: ${done.error}` });
          return attributes(done);
        }),
        delete: Effect.fn(function* ({ fqn }) {
          yield* ready;
          yield* call<OpView>("POST", "/sites/delete", { key: crypto.randomUUID(), ref: ref(fqn) }).pipe(
            Effect.flatMap((op) => settle(server, op)),
            Effect.catch((e) => (e.status === 404 ? Effect.void : Effect.fail(e))),
          );
        }),
      };
    }),
  );
};
