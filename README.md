# alchemy-vps

Deploy container apps, scheduled jobs, static sites and databases to a plain VPS with [Alchemy](https://alchemy.run) v2 and one shared Caddy.

**Status: early release, in production since 25 December 2026.** Backups are missing and nobody independent has reviewed the security. Read [the limits](#limits) first.

- One command prepares the server. Everything else is in your Alchemy stack.
- Apps come from a Dockerfile, built on the server, or from a prebuilt image. A release that fails puts the old version back.
- Deploy from your laptop and from GitHub Actions. Only one of them can deploy at a time.
- Sites that you already run on the server stay as they are. You can move them one by one, and back.

This is an independent project, not an official Alchemy product.

## Limits

- **There are no backups yet.** If the server is lost, its data is lost. Make your own.
- **No independent security review.** [What our own audit found](docs/audit.md).
- An app with `strategy: "replace"`, the only one so far, is away for about a second during a release. Visitors see a maintenance page.
- One server per stack. No Swarm, Kubernetes or autoscaling.
- Everyone who can deploy to a server can reach the data of every app on it. Only share a server with people you trust.
- Alchemy v2 is a beta, so this package works with [exact versions](#alchemy-and-effect-versions) of it.

More in [what does not work yet](docs/spec.md#what-does-not-work-yet).

## Install

You need [Bun](https://bun.sh), and a server with Docker or a [new Ubuntu or Debian server](#an-empty-server). The package is not on npm yet. Pack it once and keep the copy in your project:

```sh
git clone https://github.com/ter-net-in/alchemy-vps && cd alchemy-vps
bun install && bun pm pack --filename /path/to/your/project/vendor/alchemy-vps.tgz
```

Add the versions from [the example's `package.json`](examples/github-actions/package.json) to your project and run `bun install` there. Commit `vendor` and `bun.lock`.

## Use

```sh
bunx alchemy-vps init deploy@example.com     # shows every change and asks first
```

Caddy runs in a container: `init` starts one, or uses yours if it has `network_mode: host`. For a Caddy that is installed on the server itself, add `--host-caddy`.

```ts
// alchemy.run.ts
import * as Alchemy from "alchemy";
import * as Vps from "alchemy-vps";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";

const box = Vps.host({ ssh: "deploy@example.com", serverId: "vps_..." });   // printed by init

export default Alchemy.Stack(
  "Notes",
  { providers: box.providers(), state: box.state() },
  Effect.gen(function* () {
    const db = yield* Vps.Database("notes", { version: "18.7" });
    const app = yield* Vps.App("api", {
      source: { context: "." },          // built on the server; or { image: "ghcr.io/acme/api@sha256:..." }
      domain: "api.example.com",
      port: 3000,
      health: "/health",
      strategy: "replace",
      networks: ["backend"],
      memory: "512m",
      cpus: 0.5,
      volumes: [{ name: "data", path: "/data" }],
      env: { LOG: "info", TOKEN: yield* Config.Redacted("TOKEN") },
      databases: { DATABASE_URL: db.name },
    });
    return { url: app.url };
  }),
);
```

Set `ALCHEMY_STATE_PASSPHRASE` to a long random text that you keep, and always pass `--stage`:

```sh
bunx alchemy deploy --stage prod
```

Afterwards:

```sh
bunx alchemy-vps status deploy@example.com
bunx alchemy-vps rollback deploy@example.com --stack Notes --stage prod api
bunx alchemy-vps take-over deploy@example.com shop.example.com   # hand over a site that you run by hand; also: --undo, --finish
bunx alchemy-vps ci add deploy@example.com notes      # a key for CI; also: ci list, ci remove
```

To deploy from GitHub Actions, see [examples/github-actions](examples/github-actions).

### Alchemy and Effect versions

Use Bun and the exact `alchemy` and `effect` versions in [`peerDependencies`](package.json). The [example](examples/github-actions/package.json) includes the matching Effect platform packages. Commit your lockfile.

When the stack calls `Vps.host`, we check the packages Bun has loaded, including copies used by the CLI and the project. Two copies of Effect pass if **both** have the tested version. If any version differs or cannot be verified, a command that can change something stops before SSH. The error gives the versions and the fix. Plans, logs, state reads and dry runs continue with one warning, unless that version cannot be loaded at all. A bare `alchemy state` can delete data, and an interactive `drift` can repair it.

A library with another Effect of its own, such as Effect 3, stops a deploy too if your stack file imports it. Keep it out of the stack file, or use the override below.

To accept the risk for one command, prefix it with `ALCHEMY_VPS_ALLOW_UNTESTED=1`. An incompatible update can misread your saved state. Review the plan first. The override leaves the other checks in place, including the refusal to deploy from `dev`.

The [weekly check](.github/workflows/alchemy-update.yml) proposes updates for review. It never merges them. [What it tests and what to do if it fails](docs/spec.md#new-versions-of-alchemy).

### Public apps, private apps and workers

Point every public name at the server. `status` shows each name and whether Caddy has its certificate.

```ts
yield* Vps.App("web", {
  source: { context: "./web" }, strategy: "replace", port: 3000,
  domain: "example.com",
  alsoAt: ["example.net"],             // serves the same app
  redirectFrom: ["www.example.com"],   // 301 to https://example.com, keeping path and query
});
yield* Vps.App("api", { source: { context: "./api" }, strategy: "replace", port: 3000, health: "/health" });
yield* Vps.App("mailer", { source: { context: "./mailer" }, strategy: "replace" });
```

Without `domain`, the app has no public route, certificate, published port, `url` or `domain` attribute. With a port, hostd checks HTTP directly on the container. A worker without a port must keep running for ten seconds within `healthSeconds` (default 60).

To give the address of one app to another, use `env: { WEB_URL: web.url.pipe(Output.map((url) => url!)) }`. A private app has no `url`.

A public app needs a port and can have up to 100 distinct names in total. Move a name between apps in two deploys. Remove it from the old app first, then add it to the new one. For `take-over`, move just the original name and add the others in the next deploy.

### Private connections and resource limits

Give two apps `networks: ["backend"]` in the same stack and stage. The second can call the example above at `http://api:3000`. **All listening ports are shared** with peers. Joining a network adds no public port. Apps have separate networks by default.

Use names like `backend` or `worker-2`. The app's last name in Alchemy becomes its lower-case DNS name, so `team/API` and `api` cannot share a network. A release kept for rollback still reserves the name. During replacement the name can be unavailable briefly. Clients should reconnect and look it up again.

Both limits are optional. `memory` accepts whole MiB or GiB (`6m` minimum, up to the server's RAM) with no extra swap. `cpus` limits CPU time in cores, from `0.01` to the server's CPU count. These limits reserve no capacity. If Linux kills a process for running out of memory, `status` reports it for that release, even after an automatic restart.

Docker 29 or newer is recommended for many apps. It can allocate small subnets without changing the server's Docker configuration. See the [network and limit rules](docs/spec.md#private-networks-and-limits).

### Scheduled jobs

```ts
yield* Vps.Job("cleanup", {
  source: { context: "./cleanup" },
  schedule: "0 3 * * *",
  timeZone: "Europe/Brussels",         // UTC by default
  command: ["bun", "cleanup.ts"],      // optional replacement for the image's CMD
  timeoutMinutes: 20,                 // 60 by default
  databases: { DATABASE_URL: db.name },
  memory: "128m",
});
```

The five cron fields are minute, hour, day of month, month and day of week. A time that the clock skips in spring has no run. In autumn, a repeated hour counts once: a job for every five minutes pauses during the second one. With `UTC` neither happens. Jobs accept the same sources, environment, volumes, databases, networks and resource limits as apps. Each run gets a fresh container with no public port.

A deploy changes the schedule without starting a run. A busy run finishes on its original version. If the next run comes due too soon, `status` shows it as skipped. After downtime, hostd catches up once at most. **At most three runs are busy at once on a server**, manual ones included. The others wait, so give long jobs a `timeoutMinutes`. Check an interrupted run's effects before starting it again.

```sh
bunx alchemy-vps status deploy@example.com
bunx alchemy-vps run deploy@example.com --stack Notes --stage prod cleanup
bunx alchemy-vps logs deploy@example.com --stack Notes --stage prod cleanup --run 42
bunx alchemy-vps rollback deploy@example.com --stack Notes --stage prod cleanup
```

`run` follows output and returns the program's exit code. If it loses the server for two minutes it returns 255 and prints how to look. The run itself goes on. Ctrl-C stops watching. Omit `--run` for the latest run. Keep secrets in redacted environment variables and out of the command. Removing a job stops its schedule, gives a busy run 30 seconds to finish, then stops it and keeps its volumes. Allow disk space for [saved job images and logs](docs/spec.md#scheduled-jobs).

### Databases

```ts
const notes = yield* Vps.Database("notes", { version: "18.7" }); // Postgres
const store = yield* Vps.Database("store", { engine: "mysql", version: "9.7.4.1" });
const events = yield* Vps.Database("events", { engine: "mariadb", version: "12.3.4" });
```

Give an app or job `databases: { DATABASE_URL: store.name }`. The server joins it to the private network and supplies a `mysql://` URL for either MySQL or MariaDB, or `postgresql://` for Postgres. Leave that variable out of `env`. Apps must retry connections after a restart.

Postgres defaults to `256m`. MySQL and MariaDB default to their minimums of `512m` and `384m` respectively. See [connection limits, client settings and recovery](docs/databases.md). Choose an exact version in quotes. The server pins the official image on the first deploy. Check `status` or `db list` for the version and digest. **You choose when to get security fixes.** Back up first and increase the minor version to update. The plan shows the restart. Changing the engine or major version needs a migration. Downgrades are refused.

Already using a number? Run `init` again, then copy the quoted version from [the upgrade instructions](docs/databases.md#choosing-a-version). The current container stays up.

Removing a database from your stack stops it and keeps its data. Remove its app and job bindings first. Deploy the same name again in the same stack and stage to use the data again. There are **no backups** yet. Rolling back an app keeps the latest database contents.

```sh
bunx alchemy-vps db list deploy@example.com
bunx alchemy-vps db delete deploy@example.com --stack Notes --stage prod notes  # permanent, asks for the name
```

### Static sites

Build the site first. Add its output folder inside the stack. Caddy serves it directly.

```ts
const web = yield* Vps.StaticSite("docs", {
  dir: "./docs/dist",
  domain: "docs.example.com",
  spa: true,                  // optional, serve index.html for missing page paths without a dot
  notFound: "404.html",       // optional, inside dir, sent with status 404
});
```

**Every non-hidden file in that folder is public**, even files ignored by git. Hidden names such as `.env` and `.git` are skipped with a warning. Symbolic links and special files stop the deploy. Use at most 10,000 files, 64 MiB per file and 256 MiB in total. See [file names, caching and old assets](docs/spec.md#static-sites).

To let Alchemy build it too, pass the output of the build and not a fixed path. Otherwise the site stays one build behind: `const build = yield* Command.Build(…)`, then `dir: build.outdir`.

Use `web.url`, `web.domain` and `web.release` as for an app. Both `status` and `rollback` work for sites. Moving a domain between an app and a site takes two deploys. Free it first, then assign it to the other resource.

## When an app misbehaves

Check which release is live with `status`, then read its standard output and errors. Neither command needs the deploy lock.

```sh
bunx alchemy-vps logs deploy@example.com --stack Notes --stage prod api --since 1h --lines 200 --follow
bunx alchemy-vps logs deploy@example.com --stack Notes --stage prod api --release 42

# From the Alchemy project, for deployed resources
alchemy logs --stage prod --resource api --since 1h --limit 200
alchemy logs --stage prod --resource api --tail
```

`logs` shows the last 200 lines by default. Use `--since` with seconds, minutes, hours or days, and `--lines` from 0 to 10,000. `--follow` continues across releases unless you pin one with `--release`. Press Ctrl-C to stop. Alchemy's `--tail` starts with new output.

If a deploy fails, use the command in its error to read that release's log. The server keeps up to 256 KiB for each of the last three failures with output. Earlier successful containers go away with their logs. Never print secrets in an app. Anyone who can deploy can read its logs.

### Stack names

The first deploy reserves the stack and stage together on that server. A different project can use another stage. With the same stage, even `plan` and `destroy` stop and say who has it. After an upgrade, run `init` again, then deploy each existing stack from the right project first. Reading claims nothing, and one project may refer to the outputs of another with `Output.stackRef`.

Run Alchemy from the same directory inside the repository in CI and locally. The default project ID is a hash of the Git origin and that relative directory. SSH and HTTPS agree, and you can rename the checkout. For a project without Git, different remote aliases, or an ID you choose yourself, set a **public** name such as `project: "acme/notes"` in `Vps.host` and commit it. **Also do that when you start from a template:** two copies can share their Git history or remote, and would count as the same project. [How the ID is chosen](docs/spec.md#stack-names).

```sh
bunx alchemy-vps stacks deploy@example.com
bunx alchemy-vps stacks deploy@example.com --stack Notes --stage prod --to acme/notes
```

The second command asks before handing over the existing state, apps and data. For an automatic ID, copy the new project's ID from its refused plan. The new project needs the same state passphrase. Destroy frees the name when nothing remains. A kept volume still belongs to the project. Anyone with deploy access can hand over a name, so only share a server with people you trust.

## An empty server

On a **new** Ubuntu 24.04 or Debian 13 machine (arm64 or x86-64), sign in with a root SSH key. Have the provider's console handy. For a different SSH port, add `-p 2222` or use an SSH alias.

```sh
bunx alchemy-vps init root@203.0.113.10 --blank
```

Check the changes before saying yes. The command installs Docker, sets up security updates, limits the journal and adds swap on small machines. It tests fresh root and deploy logins before disabling SSH passwords. Only the current SSH port, HTTP and HTTPS are open, including when Docker publishes another port. Allow these ports at your VPS provider too.

Use the printed `deploy@…` settings from now on. Keep the root key for administration. If interrupted, repeat the same command with the same key. On an existing server, omit `--blank`. [Checks, recovery, firewall and update settings](docs/spec.md#an-empty-server).

## Documentation

- **For coding agents:** [llms.txt](llms.txt) explains how to start a project, move an existing site, or continue in a project that uses this. It is also in the package, at `node_modules/alchemy-vps/llms.txt`
- [How it works, and why](docs/spec.md)
- [Databases](docs/databases.md): supported Postgres, MySQL and MariaDB versions, and how to load a dump
- What was tested, and the limits: [releases, rollback and `init`](docs/results-releases.md), [builds and CI](docs/results-builds-and-ci.md), [taking over a site](docs/results-take-over.md), [Caddy in a container and x86-64](docs/results-caddy-in-a-container.md), [the audit](docs/audit.md), [the first experiments](docs/experiments.md)
- [Working on the code, and running the tests](CONTRIBUTING.md)
- [Reporting a security problem](SECURITY.md)

## Licence

[Apache 2.0](LICENSE)
