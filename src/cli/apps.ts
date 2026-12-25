import { Connection, HostdRefused, type SshTarget } from "../connection.ts";
import { showDatabases } from "./databases.ts";
import { logHint } from "../logs.ts";
import type { AppRef, AppStatus, HeldLease, OpView, StackOwner } from "../protocol.ts";
import { confirm, Stop } from "./terminal.ts";

const when = (op: OpView) => `${op.at.slice(0, 16).replace("T", " ")} UTC by ${op.client}`;

export const name = ({ stack, stage, app }: AppRef) => `${stack}/${stage}/${app}`;

const short = (image: string) =>
  image.replace(/^source:(.{12}).*/, "built from source $1").replace(/(sha256:.{12}).*/, "$1");

const line = (op: OpView) =>
  `release ${op.id}, ${when(op)}, ${op.source ? `static site ${op.source.slice(0, 12)}` : short(op.image)}${op.rollbackOf ? ` (rolled back to release ${op.rollbackOf})` : ""}`;

export async function status(target: SshTarget) {
  const connection = new Connection(target);
  try {
    const apps = await connection.call<AppStatus[]>("POST", "/apps/status", {});
    const databases = await showDatabases(connection);
    if (!apps.length && !databases) console.log("No apps, jobs, static sites or databases yet.");
    for (const { live, running, certificate, certificates, kept, oomKilled, job } of apps) {
      console.log(`${name(live.app)}  ${job ? "job" : live.domain ? `https://${live.domain}` : "private"}`);
      console.log(`  live         ${line(live)}`);
      if (job) {
        console.log(`  schedule     ${job.schedule} (${job.timeZone})`);
        console.log(`  next         ${job.next ?? "stopped"}`);
        for (const r of job.runs)
          console.log(
            `  run ${r.id}  ${r.start}  ${(r.durationMs / 1000).toFixed(1)}s  ${r.result}  release ${r.release}${r.manual ? " (manual)" : ""}`,
          );
      } else if (live.kind === "site") console.log(`  folder       ${running ? "present" : "MISSING"}`);
      else console.log(`  app          ${running ? "running" : "NOT RUNNING"}`);
      if (oomKilled) console.log("  memory       A process in this release was killed because it ran out of memory.");

      const show = (state: AppStatus["certificate"]) =>
        console.log(
          `  certificate  ${state === "ready" ? "ready" : "not there yet. Does the domain point to this server?"}`,
        );

      if (live.domain) show(certificate);
      for (const domain of live.alsoAt ?? []) {
        console.log(`  also at      https://${domain}`);
        show(certificates?.[domain]);
      }
      for (const domain of live.redirectFrom ?? []) {
        console.log(`  redirects    https://${domain} → https://${live.domain}`);
        show(certificates?.[domain]);
      }
      for (const op of kept) console.log(`  kept         ${line(op)}`);
    }
  } finally {
    connection.close();
  }
}

export async function rollback(target: SshTarget, ref: AppRef, to: number | undefined, yes: boolean) {
  const connection = new Connection(target);
  try {
    const [app] = await connection.call<AppStatus[]>("POST", "/apps/status", { ref });
    if (!app) throw new Stop(`${name(ref)} does not exist on this server.`);
    console.log(
      `${name(ref)}\n  live now  ${line(app.live)}\n  go to     ${to === undefined ? "the release before it" : `release ${to}`}`,
    );
    if (app.kept.length) console.log(app.kept.map((op) => `  kept      ${line(op)}`).join("\n"));
    const site = app.live.kind === "site";
    if (!site && !app.job) console.log("\nThe site is down for a moment. Volumes keep their current data.\n");
    if (!yes && !(await confirm("Roll back?"))) throw new Stop("Nothing was changed.");

    const op = await operate(
      connection,
      ref,
      app.job ? "/jobs/rollback" : site ? "/sites/rollback" : "/apps/rollback",
      { to },
    );
    if (op.phase !== "succeeded")
      throw new Stop(
        `The rollback failed, and release ${app.live.id} is live again: ${op.error}${logHint(target, op)}`,
      );
    console.log(
      `Done: release ${op.rollbackOf} is live again, as release ${op.id}.\nYour code still describes the other version. The next \`alchemy deploy\` replaces this one, so fix the code first.`,
    );
  } finally {
    connection.close();
  }
}

/** Runs with the lock that a deploy of this stage would take, also outside the checkout of the project that owns it. */
export async function locked<A>(
  connection: Connection,
  { stack, stage }: { stack: string; stage: string },
  run: () => Promise<A>,
): Promise<A> {
  const owners = await stackOwners(connection);
  connection.project = owners?.find((o) => o.stack === stack && o.stage === stage)?.project;
  const { ttl, ...lease } = await connection.call<HeldLease & { ttl: number }>("POST", "/lease", { stack, stage });
  const key = JSON.stringify([stack, stage]);
  connection.leases.set(key, lease);
  const renewing = setInterval(() => void connection.call("POST", "/lease/renew", lease).catch(() => {}), ttl / 3);
  try {
    return await run();
  } finally {
    clearInterval(renewing);
    await connection.call("POST", "/lease/release", lease, { retry: false }).catch(() => {});
    connection.leases.delete(key);
  }
}

/** Undefined for a server that does not know owners yet. */
export const stackOwners = (connection: Connection) =>
  connection.call<StackOwner[]>("GET", "/stacks").catch((e) => {
    if (e instanceof HostdRefused && e.status === 404) return undefined;
    throw e;
  });

/** One operation on an app, with the lock that a deploy would take. */
export const operate = (connection: Connection, ref: AppRef, path: string, body: object) =>
  locked(connection, ref, async () => {
    let op = await connection.call<OpView>("POST", path, { key: crypto.randomUUID(), ref, ...body });
    while (!op.settled) op = await connection.call<OpView>("GET", `/ops/${op.id}`);
    return op;
  });
