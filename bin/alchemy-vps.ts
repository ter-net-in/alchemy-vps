#!/usr/bin/env bun
import { parseArgs } from "node:util";
import { rollback, status } from "../src/cli/apps.ts";
import * as ci from "../src/cli/ci.ts";
import * as db from "../src/cli/databases.ts";
import { init } from "../src/cli/init.ts";
import { grants } from "../src/cli/grants.ts";
import { logs, run } from "../src/cli/logs.ts";
import { stacks } from "../src/cli/stacks.ts";
import { takeOver } from "../src/cli/take-over.ts";
import { Stop } from "../src/cli/terminal.ts";

const HELP = `alchemy-vps: deploy to a plain server with Alchemy

  alchemy-vps init root@<server> --blank                          prepare an empty Ubuntu 24.04 or Debian 13 server
  alchemy-vps init <server> [--host-caddy]                         prepare a server that has Docker
  alchemy-vps status <server>                                      what is live, and what can be rolled back to
  alchemy-vps stacks <server>                                      which project owns each stack and stage
  alchemy-vps stacks <server> --stack S --stage T --to PROJECT     hand a name and its data to another project
  alchemy-vps logs <server> --stack S --stage T <name> [--follow] [--since 1h] [--lines 200] [--release N | --run N]
  alchemy-vps run <server> --stack S --stage T <job>               start a job and follow its output
  alchemy-vps rollback <server> --stack S --stage T <name> [--to N] go back to an earlier release of an app, job or static site
  alchemy-vps take-over <server> <domain> [--leave /path]          hand over a site that you run by hand
  alchemy-vps take-over <server> <domain> --undo [--old-data]      give it back to its old container
  alchemy-vps take-over <server> <domain> --finish                 remove what is left of the old site
  alchemy-vps ci add|remove <server> <name>                        a key for CI that can only deploy
  alchemy-vps ci list <server>
  alchemy-vps grants show <server>                                see the owner's grants
  alchemy-vps grants set <server> <grants.json> [--dry-run]       replace the file as root
  alchemy-vps db list <server>                                    active and kept databases, with sizes
  alchemy-vps db delete <server> --stack S --stage T <name>       permanently delete a kept database

  <server> is user@host, or a name from your SSH config.
  --host-caddy: use a Caddy that is installed on the server itself, instead of one in a container.
  -p, --port N   -i, --identity FILE   --known-hosts FILE   -y, --yes
`;

try {
  const { values: o, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      blank: { type: "boolean" },
      "dry-run": { type: "boolean" },
      port: { type: "string", short: "p" },
      identity: { type: "string", short: "i" },
      "known-hosts": { type: "string" },
      yes: { type: "boolean", short: "y", default: false },
      help: { type: "boolean", short: "h" },
      stack: { type: "string" },
      stage: { type: "string" },
      to: { type: "string" },
      follow: { type: "boolean" },
      since: { type: "string" },
      lines: { type: "string" },
      release: { type: "string" },
      run: { type: "string" },
      leave: { type: "string", multiple: true },
      undo: { type: "boolean" },
      "old-data": { type: "boolean" },
      finish: { type: "boolean" },
      "host-caddy": { type: "boolean", default: false },
    },
  });
  const action = ["ci", "db", "grants"].includes(positionals[0]!) ? positionals.splice(1, 1)[0] : undefined;
  const [command, destination, app] = positionals;
  if (o.help || !command) {
    console.log(HELP);
    process.exit(0);
  }
  if (!["init", "status", "stacks", "logs", "run", "rollback", "take-over", "ci", "db", "grants"].includes(command))
    throw new Stop(`There is no command "${command}".\n\n${HELP}`);
  if (o["dry-run"] && !(command === "grants" && action === "set"))
    throw new Stop("--dry-run only goes with grants set.");
  if (command === "db" && action !== "list" && action !== "delete")
    throw new Stop("Use alchemy-vps db list or db delete.");
  if (command === "ci" && !["add", "list", "remove"].includes(action ?? ""))
    throw new Stop("Use: alchemy-vps ci add, ci list or ci remove.");
  if (!destination)
    throw new Stop(`Which server? For example: alchemy-vps ${command}${action ? ` ${action}` : ""} deploy@example.com`);
  const target = {
    destination,
    port: o.port ? Number(o.port) : undefined,
    identityFile: o.identity,
    knownHostsFile: o["known-hosts"],
  };
  if (o.blank && command !== "init") throw new Stop("--blank only goes with init.");
  if (command === "init") await init(target, { blank: o.blank, yes: o.yes, hostCaddy: o["host-caddy"] });
  else if (command === "grants") {
    if (!((action === "show" && positionals.length === 2) || (action === "set" && app && positionals.length === 3)))
      throw new Stop("Use grants show <server> or grants set <server> <grants.json>.");
    await grants(target, app, !!o["dry-run"], o.yes);
  } else if (command === "status") await status(target);
  else if (command === "stacks") await stacks(target, o);
  else if (command === "run") {
    if (!o.stack || !o.stage || !app || positionals.length !== 3)
      throw new Stop("run needs --stack, --stage and the name of one job.");
    process.exit(await run(target, { stack: o.stack, stage: o.stage, app }));
  } else if (command === "logs") {
    if (!o.stack || !o.stage || !app || positionals.length !== 3)
      throw new Stop("logs needs --stack, --stage and the name of one app or job.");
    await logs(target, { stack: o.stack, stage: o.stage, app }, o);
  } else if (command === "db") {
    if (action === "list") await db.list(target);
    else {
      if (!o.stack || !o.stage || !app || positionals.length !== 3)
        throw new Stop("db delete needs --stack, --stage and the database name.");
      await db.erase(target, { stack: o.stack, stage: o.stage, name: app });
    }
  } else if (command === "take-over") {
    if (!app) throw new Stop("Which site? For example: alchemy-vps take-over deploy@example.com shop.example.com");
    if (o.undo && o.finish) throw new Stop("Use --undo or --finish, not both.");
    if (o["old-data"] && !o.undo) throw new Stop("--old-data only goes with --undo.");
    await takeOver(target, app.toLowerCase(), {
      leave: o.leave ?? [],
      action: o.undo ? "undo" : o.finish ? "finish" : "start",
      oldData: !!o["old-data"],
      yes: o.yes,
    });
  } else if (command === "ci")
    await (action === "list"
      ? ci.list(target)
      : action === "add"
        ? ci.add(target, app, o.yes)
        : ci.remove(target, app, o.yes));
  else {
    if (!o.stack || !o.stage || !app)
      throw new Stop("rollback needs --stack, --stage and the name of the app, job or static site.");
    if (o.to !== undefined && !/^\d+$/.test(o.to)) throw new Stop("--to needs the number of a release.");
    await rollback(target, { stack: o.stack, stage: o.stage, app }, o.to ? Number(o.to) : undefined, o.yes);
  }
  process.exit(0);
} catch (e) {
  console.error((e as Error).message);
  process.exit(1);
}
