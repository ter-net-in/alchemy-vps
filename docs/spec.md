# alchemy-vps: deploy to a VPS with Alchemy

This describes how `alchemy-vps` works, why, and what was tested. Last updated on 25 December 2026.

Sections marked *(later)* describe things that do not exist yet.

**Still missing:** backups, database migrations and an independent review of the security. See [what does not work yet](#what-does-not-work-yet).

## 1. Summary

`alchemy-vps` is a provider package for Alchemy v2. It deploys container apps, scheduled jobs, static sites and databases to one plain Linux server, with HTTPS and safe releases.

A small service on the server, `hostd`, stores Alchemy's state, stops deploys from colliding, runs releases and controls one shared Caddy. Running apps do not depend on it. If `hostd` is down, new deploys wait, and an interrupted release waits to be recovered.

## 2. Scope

| Topic | Decision |
|---|---|
| Form | Alchemy v2 provider package, written with Effect |
| Home | `ter-net-in/alchemy-vps`; offer it to Alchemy once it works |
| Servers | An existing VPS or a blank one |
| Apps and jobs | Dockerfile or prebuilt image. Static sites use a folder |
| Persistent files | Volumes owned by one app or one job |
| Deploy from | Laptop and CI |
| Database | The provider runs Postgres, MySQL or MariaDB |
| State | Kept by `hostd` on the server |
| Web entry | One Caddy per server, shared by every stack |
| Backups | Optional, set up in the stack. Cloudflare R2 first |

**Not in the first version:** several servers per stack, volumes shared between apps, Swarm or Kubernetes, a web dashboard, preview environments, autoscaling, or teams that do not trust each other on one server.

## 3. Overview

```
laptop / CI                              VPS
┌───────────────────┐   SSH tunnel   ┌───────────────────────────────────┐
│ alchemy deploy    │ ─────────────► │ hostd (Unix socket, no open port) │
│  + alchemy-vps    │                │ state · leases · releases · routes│
└───────────────────┘                │        │             │            │
                                     │     Docker         Caddy ◄── 443  │
                                     │   apps, volumes,    routes, TLS   │
                                     │   Postgres, MySQL or MariaDB      │
                                     └───────────────────────────────────┘
```

## 4. What it looks like

Install `@ternetin/alchemy-vps` in the project first. Then, once per server: `init` prints the server ID used below.

```sh
bunx alchemy-vps init deploy@example.com           # existing VPS
bunx alchemy-vps init root@203.0.113.10 --blank    # blank server, including Docker and Caddy
```

In the project. Today `Vps.Database`, `Vps.Job`, `Vps.StaticSite` and `Vps.App` with `replace` work. `overlap` comes later.

```ts
import * as Alchemy from "alchemy";
import * as Vps from "@ternetin/alchemy-vps";
import * as Effect from "effect/Effect";

const box = Vps.host({ ssh: "deploy@example.com", serverId: "vps_7f3k" });

export default Alchemy.Stack(
  "Notes",
  { providers: box.providers(), state: box.state() },
  Effect.gen(function* () {
    const db = yield* Vps.Database("notes-db", { version: "18.7" });

    const api = yield* Vps.App("api", {
      source: { context: "./apps/api" },     // or { image: "ghcr.io/acme/api@sha256:..." }
      domain: "api.example.com",
      port: 3000,
      health: "/health",
      strategy: "replace",
      databases: { DATABASE_URL: db.name },  // joins the database's private network
    });

    const web = yield* Vps.StaticSite("web", {
      dir: "./apps/web/dist",
      domain: "example.com",
      spa: true,
    });

    return { api: api.url, web: web.url };
  }),
);
```

An app with files uses `replace` and declares its volume. See section 13 for a full example.

```sh
alchemy deploy --stage prod          # laptop
alchemy deploy --stage prod --yes    # CI, after approval there

bunx alchemy-vps status deploy@example.com
bunx alchemy-vps rollback deploy@example.com --stack Notes --stage prod api
```

**Always name the stage.** Otherwise Alchemy uses `ALCHEMY_STAGE`, then `live_<username>`. Laptop and CI could deploy two copies that compete for one domain.

**One stack targets one known server.** The server is configuration, not a resource. If you point `ssh` at another machine, that machine has no saved state, so Alchemy would install everything again and forget the first copy. The `serverId` in your code prevents this: a mismatch stops before planning. Moving to a new server is an explicit command.

**`alchemy dev` must not touch the server.** Alchemy can run providers like ours live in dev mode. Ours refuses, for both resources and state.

## 5. hostd

One process and one SQLite database, with four separate modules: state, leases, releases (sections 7 and 8) and routes (section 9). It is about 2,000 lines of TypeScript and runs on its own pinned copy of Bun.

### State
It implements Alchemy's HTTP state API, and we reuse Alchemy's client.

### Stack names

One project owns each `(stack, stage)` on a server. `alchemy-vps stacks <server>` lists the registrations and their dates in UTC. The guard prevents accidents between trusted projects. A project ID is public and anyone with a deploy key can supply it.

- **By default** the client hashes the host, nonstandard port and repository path of Git's `origin` together with the directory where you run Alchemy, relative to the checkout. It sends only `git-` and 32 hexadecimal digits. User names, passwords, query strings, the transport and a trailing `.git` do not count, and neither does upper or lower case. A shallow checkout works. A fork with its own remote gets a different ID. Renaming the checkout makes no difference.
- **Local Git** with no origin or a local path uses the single root commit and relative directory. Local copies with a shared history share the ID. A shallow local clone cannot identify its root reliably.
- **Override** with `Vps.host({ project: "acme/notes", ... })`. Commit that setting when there is no usable Git identity, when colleagues use different remotes or when several projects run from the same directory. Use 1–96 ASCII letters, digits, dots, underscores, slashes or hyphens, starting with a letter or digit. Choose a new name in any fork that copies this setting. A generated file would need committing before CI could agree and would be copied by forks too.

After `init` upgrades hostd, deploy each old stack from its intended project first. Old clients can still use unregistered names. A new client refuses a server without this check. The client asks hostd about its own stage before the first read, so even a plan stops. hostd checks the project again before it grants a lease or changes anything. Another project may read the state, for a reference to its outputs, without a lock; a client that does not say who it is may not. A lease is tied to that project. The first write records the owner in the same SQLite transaction. For an unchanged deploy with no output, the tested Alchemy version still asks for replacements during apply, so the client also claims the name then. Planning and reading state never claim a name.

To move a repository or change its ID, run a plan from the new project to see its ID. Run `alchemy-vps stacks <server> --stack Notes --stage prod --to NEW-ID` and confirm. hostd checks that the registration has not changed and takes the ordinary lease. The new project inherits the state, apps and data and needs the same state passphrase. Check its plan before deploying. Rollback and returning a handwritten site use the registration of the named app and work outside its checkout.

Destroy drops the registration together with the stage's state if nothing remains. A live app, unfinished release, kept volume or pending site handover holds the name. Finished release history alone does not. New resource types add one query to `contents` in `src/hostd/stack-names.ts` and call `freeIfEmpty` in the transaction that removes the last retained data.

### Leases
A lease is a lock that expires unless it is renewed. Alchemy's HTTP API has none, so we add them the way Alchemy's bucket store does.

- **When it starts.** The first state operation of a deploy takes the lease, before planning.
- **How long it lasts.** Until the run ends, including while it waits for your approval.
- **What it protects.** Every change is checked against the current lease: state, outputs, deletes, releases, migrations and rollbacks. The check and the change happen in one SQLite transaction.
- **How time is counted.** From when the machine started, not from its clock. A corrected clock could otherwise end a lock early or keep it for hours.
- **When it expires.** The old client cannot renew it, take a new one silently or continue its old plan. Lease numbers are never reused, even after a restore.
- **If the client disappears during a release.** `hostd` finishes or undoes that release **before** giving anyone else the lease for that stage. Otherwise the next deploy would plan from outdated state.
- **Read-only commands.** `plan`, dry runs, `logs`, `state list` and `state read` take no lease and cannot write. Their answer can become outdated during a deploy.

`alchemy state` commands do not know the deploy stage when they start. We therefore lock the stage named in each request, and refuse to delete a whole stack unless every stage can be locked.

A lease protects this server only. It cannot stop a disconnected client from changing Cloudflare DNS, for example.

### Access and trust
- `hostd` listens on a Unix socket, reached through SSH. There is no new public port.
- Laptop and CI use separate SSH keys. The CI key can only reach `hostd`. Without server grants it can deploy, roll back and delete every app, and give a moved site back to its old container.
- Only members of the group `avps` can reach the socket. That group gives no root or Docker access.
- `hostd` needs Docker access; the deploy user does not. On a blank server we never grant it. On an existing server, `init` warns if the user already has it.
- `hostd` accepts a fixed set of settings: no shell, extra Docker flags, host folders or privileged containers. Volumes are created by `hostd`, never chosen as a path on the server.
- **Each app has its own network.** It reaches the internet and its own visitors. Only apps sharing a private network can reach each other's private ports. Each app may run at most 4,096 programs at once.
- Only administrators and `hostd` can reach Caddy's admin interface.
- Without grants, all repositories on one server must trust each other. Grants control access through hostd. Workloads still share a kernel, disk, CPU and the public internet.

### Server grants

The [owner's commands and file format](../README.md#server-grants) use SSH with root or passwordless sudo. Nothing on the deploy socket can edit grants. The owner reviews the whole replacement. The dry run checks its syntax and shows both files. Both forms of `grants set` list registered stages left out of the replacement. They keep running but cannot deploy. Use a valid token for `status`. hostd reads the file again for each request. The first installation also records enforcement in SQLite. A missing file after that, bad permissions or bad JSON refuse access and leave running apps and hostd startup alone.

- Use a random 32-byte token, encoded in lower-case hex, and hash that text with SHA-256. Anyone with the token and socket access can control **all** listed stages with that hash, including their state, logs, jobs, builds, databases, data and stack transfers. Use different tokens for unrelated projects. Cross-stack outputs require the same access. A stage can run arbitrary code with everything granted to it. Only grant it secrets and network access that its deployers may use.
- Grant files, env files and Docker configs are regular root-owned UTF-8 files of at most 128 KiB each, mode 0600. The whole path must be free of links, with root-owned parents writable only by root. Use atomic replacement. Keep login files outside build contexts and Docker's builder settings.
- `externalNetworks` names up to 16 existing Docker bridges, excluding built-ins and `avps-` names. hostd attaches without a service alias. It never creates or removes these bridges. A missing one, or another kind of network with that name, stops the release before maintenance. The bridge can also have no address left. If that prevents the end of a release or its undo, the operation still ends and releases the lock. hostd keeps trying to start the committed app until the bridge exists and has a free address, or a new release replaces it. It also starts such an app again within about 15 seconds after `docker stop`. To stop it for maintenance, stop `avps-hostd` first, and start that again when you are done.
- `envFrom` names up to 16 files. Use `NAME=value` with shell variable names and one assignment per line. Blank lines and lines beginning with `#` are ignored. Spaces and tabs around unquoted values are removed. Other white space there needs quotes. A space before `#` starts a comment. A tab before `#` is refused. Single quotes are literal except `\'`. Double quotes support `\n`, `\r`, `\t`, `\\` and `\"`. Use a plain apostrophe inside double quotes. No interpolation, multiline quotes, `export` or bare names. Later assignments win, then explicit env and database bindings.
- A keyed hash of the files lets a plan detect even a comment edit without disclosing the contents. The key stays with hostd. The server checks again at release and keeps the merged secrets with the release. They never enter a build, state or outputs. Logs mask values of six characters or more, like other secrets. A program that encodes or splits a value can still print it, so only the stage's own token opens its logs.
- Rollback and manual job runs require the stage token and the release's network and env grant names. They use the saved values even when the owner changes a file path. Committed apps restart and scheduled jobs run with their saved releases after a reboot, revocation or a missing or broken grants file. To withdraw access immediately, stop or replace the workload and rotate the credentials.

### Private networks and limits

`networks: ["backend"]` joins an extra internal Docker bridge for that stack, stage and network name. Peers can use `http://api:3000` for an app named `api`. They can reach [all ports on the bridge](https://docs.docker.com/engine/network/drivers/bridge/). Only the existing loopback port for Caddy is published.

- List up to 16 different networks. Use 1–63 lower-case ASCII letters, digits and interior hyphens. The DNS name follows the same rules after taking the last part of the app name and folding case. Avoid `localhost`, numeric addresses, Docker's 12-digit hexadecimal IDs and names beginning with `avps-`.
- The release record in SQLite reserves that name in each network, including while deploying and for every release kept for rollback. The first member creates the bridge. Removing the last reference drops it after checking its labels. A bridge occupied by an outside container stays. If Docker prunes an idle network, hostd recreates it when needed.
- During `replace`, the old name goes away when the old container stops. The candidate can reach peers during startup. After commit, hostd reconnects its shared interfaces with the DNS name. If that gives the app another address, hostd restarts it, because connections that it opened at startup would hang. Clients must retry connections across a release and resolve the name again. Docker can reuse IPs. The name controls discovery only, so a peer with a container address can bypass it.
- Docker's [default address pools](https://docs.docker.com/engine/network/#automatic-subnet-allocation) usually fit about 30 large bridges. On Docker 29 or later, hostd asks Docker for a free `/24` per new bridge, unless you set `default-address-pools` yourself. Then your sizes count. Existing bridges stay as they are. Docker 28 allocates its usual sizes. If Docker runs out of ranges the release fails before stopping the old app. hostd never edits `daemon.json`. Downgrading Docker below 29 can make the new networks unusable.

`memory: "512m"` sets the [memory and combined memory-plus-swap limits](https://docs.docker.com/engine/containers/resource_constraints/#--memory-swap-details) to the same byte count. Use whole MiB (`m`) or GiB (`g`), at least 6 MiB and at most physical RAM. `cpus: 0.5` caps CPU time at half a core. Use at most three decimal places, from 0.01 to the number of CPUs. Omit either for no application limit of that kind. The server checks each release separately. Limits do not guarantee free memory for the OS or other apps.

A deploy that fails because the new version ran out of memory says so, with the limit. `status` remembers out-of-memory kills for the live release, including after Docker restarts it. hostd reads these from the kernel's log, because Docker can miss them on a small server. On a server where that log cannot be read, such as some container-based VPSs, only Docker's own report is left, and a past kill can be missed.

### Keys for CI
`bunx alchemy-vps ci add deploy@example.com <name>` creates a key for a separate user, `avps-ci`, that has no rights on the server except reaching `hostd`. It tries the key, then prints the commands that store it in GitHub. `ci list` shows the keys. `ci remove` ends one, and also cuts its open connections.

The GitHub Actions example is in `examples/github-actions`. It deploys on every push to `main`, one deploy at a time.

### Upgrades
Client and server negotiate a shared protocol version, so upgrading one repository does not block the others. An upgrade is running `init` again: it waits up to two minutes for running releases, copies the database if its format changes, then switches. Apps keep running.

Ordinary requests still use protocol 1. Old clients work on upgraded servers until the owner enables grants. Token requests use protocol 2 so an old server refuses them. New settings are omitted unless supplied. An old hostd refuses unknown settings before replacing an app. Grants need no schema change. The previous hostd can still open the database. It cannot enforce grants or restore the new settings, so do not downgrade a server that uses them.

## 6. Setting up a server

`hostd` holds the state, so it must exist before the first deploy. That is why setup is a command. To have Alchemy buy the server too, use a separate stack with another state store.

**A server with Docker.** `init` needs an account that is root, or may use `sudo` without a password. It checks the Docker and Caddy versions, how Caddy starts and where its config lives. Then it shows every change and waits for approval. If something is unsupported, it stops, explains why and changes nothing.

What it changes:
- installs `hostd` and its runtime in `/opt/avps`, as a system service
- creates the group `avps` and adds the deploy user
- starts Caddy in a container, if there is none
- otherwise adds one `import` line to your Caddyfile and keeps a copy of the old file
- with `--host-caddy`: lets systemd restart Caddy after a crash, which the Ubuntu package does not do

Your sites, containers and firewall stay as they are. Running it again repairs what is missing and keeps the same server ID.

The server's SSH host key is confirmed during `init` and checked on every later connection.

### An empty server

Use `alchemy-vps init root@host --blank` once on a fresh Ubuntu 24.04 or Debian 13 cloud image, arm64 or x86-64. The server needs systemd, a working distribution package source and ordinary OpenSSH logging to the journal. Sign in with an unrestricted public key listed in `/root/.ssh/authorized_keys`. Certificates, keys with options and custom `Match` rules are unsupported.

Before asking, the command looks for existing containers and runtimes, web servers, TCP and UDP listeners (such as a VPN), firewall settings, a deploy account, files in home directories and common data locations. Stock shell files and SSH login keys may already exist. These checks cannot identify all user data. Never use this to convert a machine that has been in use.

| What changes | How it works |
|---|---|
| Account | The fingerprint in the SSH login record identifies the one public key copied to `deploy`. Root keeps its keys. Deploy joins `avps` and gets neither sudo nor Docker access. |
| Docker | Engine, CLI, containerd and Buildx come from Docker's APT repository for [Ubuntu](https://docs.docker.com/engine/install/ubuntu/) or [Debian](https://docs.docker.com/engine/install/debian/). We check the SHA-256 of the entire key file and scope it with `Signed-By`. A key change requires a new pin. |
| Updates | Daily unattended upgrades use the security sources of [Ubuntu](https://ubuntu.com/server/docs/how-to/software/automatic-updates/) or [Debian](https://wiki.debian.org/UnattendedUpgrades). Services can restart. Docker, Caddy and Bun need separate updates. |
| Journal and swap | The system journal gets 128 MiB on disk and 32 MiB at runtime. Below 2 GiB reported RAM, a machine without active or configured swap gets a 512 MiB swap file. |

**Reboots are manual.** To automate them, set `Unattended-Upgrade::Automatic-Reboot "true";` and optionally `Unattended-Upgrade::Automatic-Reboot-Time "03:00";` in `/etc/apt/apt.conf.d/99local-reboot`.

**Keeping access.** The installer tests fresh public-key logins as root and deploy with connection sharing disabled. It tries the firewall and an [early OpenSSH drop-in](https://manpages.debian.org/trixie/openssh-server/sshd_config.5.en.html) disabling password and keyboard-interactive authentication. It checks the effective settings, reloads SSH and repeats both logins before saving the changes. A failed trial is undone. If the client disappears, a server timer undoes the trial after about one minute. Trial settings also expire on reboot.

**From outside**, IPv4 and IPv6 admit SSH on the server-side TCP port from `SSH_CONNECTION`, HTTP on TCP 80 and HTTPS on TCP and UDP 443. Loopback, replies, ICMP and DHCP still work. [Docker can bypass UFW](https://docs.docker.com/engine/network/packet-filtering-firewalls/#docker-and-ufw) by forwarding a published port before the host's input filter. We use `iptables` and `ip6tables` on both `INPUT` and [`DOCKER-USER`](https://docs.docker.com/engine/network/firewall-iptables/). This blocks external forwarding to containers even for published ports. Caddy uses the host network. Keep Docker's default firewall backend and bridge names. Avoid other firewall managers. `avps-firewall.service` restores the rules at boot. A container cannot reach services on the server itself, only the internet and its own networks.

**Opening a port, or moving SSH.** Only the SSH port of the first run is open. Write other ports in `/etc/avps-blank/ports`, one per line, such as `2222` or `51820/udp`, then run `systemctl restart avps-firewall`. **Before you move SSH to another port, open the new one here first**, or only the provider's console gets you back in. This opens ports of programs on the server itself, not ports that Docker publishes.

**Resuming.** Normal `init` runs as root and checks hostd as `deploy`. Keep root for administration. If interrupted, rerun with the original root key and port. The root-only directory `/etc/avps-blank` records progress before hostd exists. A retry keeps installed packages and the server ID. Once complete, `--blank` checks both logins, puts missing firewall rules back and runs normal `init` again. It leaves the other machine settings alone.

## 7. Releases

### What we promise
> During a successful `overlap` release of an app that is already running, ordinary HTTP requests accepted before the switch get 30 seconds to finish.

This does not cover server or app crashes, `replace` releases, or long connections such as WebSockets. A bad version can also pass its health check and still fail real requests.

### Which version wins after a crash
Docker, Caddy and SQLite cannot change together, so one of them has to decide. **`hostd`'s SQLite database decides.**

1. Record the current version and the proposed one.
2. Start the new version and check it, including through Caddy for a public app.
3. **Commit:** one SQLite transaction makes the new version official.
4. Save the matching Caddy startup config.
5. Retire the old version.

A crash **before** step 3 brings back the old version. A crash **after** step 3 finishes the new one. `hostd` compares Docker, the running Caddy and its startup files before accepting new work.

### `overlap`: old and new run together *(later)*
1. Reserve the domain, before any slow build.
2. Get the image and record its exact digest.
3. Start the new container beside the old one.
4. Require three healthy answers in a row, within a deadline. If that fails, remove it. It never received traffic.
5. Switch, check through Caddy that the **new** version is the one answering, then commit.
6. Give the old version 30 seconds to finish its requests, then stop it.

If the check in step 5 fails, switch back. The rejected version also gets time to finish its requests. If the old version cannot be confirmed, keep both and report it.

### `replace`: never two at once
For apps with a volume, and for background workers. In our tests the site was away for about **1.1 seconds**, plus the app's own start time and any request that was still running.

1. Reserve all the requested names, then get and check the new image **before** stopping anything.
2. Create the new container with automatic restart off.
3. Show a short maintenance page on every current name. Let open requests finish.
4. Turn off the old container's automatic restart, stop it, and confirm it stopped.
5. Snapshot the app's volume, if it has one.
6. Start the new version and check it privately, including through Caddy if it has a domain.
7. Commit, then open it to visitors.
8. Turn automatic restart on for the winner only. The policy is `always`: with `unless-stopped`, Docker 29 left containers down after Docker itself crashed.

**Visitors never reach the new version before the commit**, so undoing it cannot lose their changes. To undo, confirm the new one is stopped (hostd also asks Linux, because Docker can forget a container if it crashes while starting it), put the snapshot back, then start the old one.

You must choose a `strategy`. We cannot reliably detect a background worker. An app with a volume can only use `replace`.

### Private apps and workers
Omit `domain` for a private app. Docker publishes no port and Caddy gets no route, even for health checks. The `url` and `domain` attributes are absent. A release or rollback can change an app from public to private and back.

- With `port`, hostd checks the HTTP path `health` (default `/`) on the container's own bridge address. It requires three consecutive 2xx or 3xx answers.
- Without `port`, a worker must stay running for ten uninterrupted seconds. A restart resets the ten seconds. A stuck process can still pass this check.

Both use `healthSeconds` (default 60). A worker needs at least ten.

### First release and deletion
- **A failed first release** leaves no route, container or reserved domain.
- **Deleting an app** removes its routes, lets requests finish, removes the container, then frees all its names. It is safe to repeat. Its volume is kept (section 8).

### Repeats and rollback
- Repeating an interrupted request returns the original result. If the wanted version is already live, nothing is deployed again.
- `rollback` returns to the version that was live before, or to a named one. The server keeps the three other versions that were live last. Doing it twice goes back two, never forward. It takes the same lock as a deploy.
- A kept release includes its image, settings, route and references to secret versions. A rollback runs the usual checks and stops before switching if something is missing.
- Many servers run `docker image prune --all` every night, which removes images that no container uses. So hostd gives each kept release a stopped container named `avps-…-image`. It never starts and holds the image. If somebody removes these containers, hostd makes them again after the next release or when it starts, as long as the images are still there. `docker system prune --all` removes both: a rollback then stops with a message, and the live version stays up. Deploy the older code instead.
- Alchemy would not notice this rollback, because it trusts saved state. `App` therefore asks `hostd` for the live version while planning and prints who rolled back, and when. After that, either deploy a fixed version, or put the code back to the live version. Both end in an empty plan, and the second one restarts nothing.
- Rolling back an app does not undo a Postgres migration, and by default does not change its volume.

### Scheduled jobs

`Vps.Job(id, { source, schedule, timeZone?, command?, timeoutMinutes?, ... })` exposes its live `release`. It shares the app settings for builds, pinned images, `env`, `databases`, `volumes`, `networks`, `memory` and `cpus`. A job has no public address, port or health check. `command` is an optional list of strings replacing Docker's CMD. The image's entrypoint stays. The list is public. Use the environment for secrets.

- Use five fields such as `0 3 * * MON-FRI`. The client and hostd check the expression with [Effect Cron](https://effect.website/docs/v4/api/effect/Cron/). Times use the named zone, UTC by default. Local times that the clock skips have no run. A repeated local time counts once, at its first occurrence.
- A deploy prepares the image and changes the live release and next due time together in SQLite. The first run is strictly after commit. Rollback uses the same rules as for apps. A queued or running job keeps its original image, settings, database bindings and networks. A job never rolls back its volume data, even on a failed run.
- hostd records a due time and advances straight to the next future time in one transaction. Downtime or a clock jump forward yields at most one catch-up per job. After a small step back of the clock a job waits for the recorded time, so nothing runs twice. If the time was recorded more than an hour in what is now the future, it is computed again. Otherwise a clock that was wrong at boot could stop a job for years. Busy jobs record a skip, but only if hostd saw the run at work. A time that passed while the server was off is made up, also when it was off because of that run. Up to three runs are admitted at once, including manual runs. The rest wait in order. Workers wait for the first ten seconds of system uptime and give a database up to 30 seconds to become ready.
- Runs have no Docker restart policy. hostd records the container ID, boot, Docker process and monotonic start before sending the one start request. It identifies Docker through its standard Linux PID file at `/run/docker.pid`. If hostd alone dies it resumes watching the same container. After a reboot, a Docker restart or a lost container, an uncertain run is interrupted. This includes a crash after recording intent but before sending the request. **There is no automatic retry.** Check any partial effects first.
- `timeoutMinutes` accepts whole minutes from 1 to 10,080 and defaults to 60. The limit uses time since boot and applies while hostd can reach Docker. Removal disables the schedule, cancels queued work and waits up to 30 seconds before stopping a busy run. Docker gets three seconds for a graceful stop. A stuck removal reports failure and can be retried.
- `status` shows the next time in UTC and the last ten runs, and the last skip. It says why a run could not start. `run` takes the lease only to queue a run, refuses overlap, then follows the log. It returns the program's exit code, 124 on timeout or 125 for a run hostd could not start or finish. After a lost connection it follows the same run again. After two minutes without an answer it returns 255, like `ssh`, and never suggests to start the job again. Ctrl-C disconnects the reader. A job keeps running without that reader.
- Use `logs` with the job name and optionally `--run N`. Without a number it starts at the latest actual run. A follow continues into future runs unless pinned. The server keeps up to 256 KiB for each of the last three runs with output per job, up to 50 logs across all jobs. Destroy removes the history and logs. A separate bounded list of manual results lets the CLI collect its exit code during removal. Pruning a stopped container before hostd sees it can lose its log and result.

Docker can [prune unused images and volumes](https://docs.docker.com/engine/manage-resources/pruning/) while a job is idle. hostd keeps a root-only [copy of the image](https://docs.docker.com/reference/cli/docker/image/save/) of the live version in `/var/lib/avps/job-images` and restores it on demand. Versions with the same image share one file, and 1 GB of disk must stay free. Earlier versions of a job have no copy: after a prune you cannot roll back to them. Job volumes are folders under `/var/lib/avps/job-data`, and hostd creates pruned Docker entries for them again. You can put a copy of such a folder back. Only the same job in the same stack and stage can reuse its data. A missing data directory stops the run. There are no snapshots or backups of job volumes.

### Reading a release's log

`alchemy-vps logs deploy@example.com --stack Notes --stage prod api` reads Docker's timestamped stdout and stderr over SSH. It shows the last 200 records. Use `--lines 0` to skip history, `--since 1h` for the last hour, and `--follow` to keep reading. Up to eight clients can follow at once per server. A follow switches only after the next release commits. Pin a release with `--release N` to stop there. Start the command again if the SSH connection or hostd restarts.

In the project, `alchemy logs --stage prod` queries deployed resources. Its `--limit` defaults to 100 per resource. `--tail` follows new output. This Alchemy version passes `--since` and `--limit` to historical queries only.

- Docker rotates the live log. A very long line can use several records. Docker may hold a partial line until a newline or the end of the process. Invalid UTF-8 is replaced, and terminal controls are stripped.
- On failure, hostd stops the new container and saves the end of its log before removing it. The error includes a command when output was saved. Missing or unreadable logs do not prevent undo.
- The root-only SQLite database keeps up to 256 KiB including timestamps and formatting for each of the last three failures with output per app, and for at most 50 on the whole server. Removing the app clears those logs. Retired successful releases keep their settings for rollback, without their logs.
- hostd masks literal secret environment values before saving or sending logs. **This is a safety net, not a promise.** It misses encoded values, values and lines shorter than 6 characters, and a secret in a line of more than 16 KB that is cut exactly there. Docker's own copy can contain the original output.

### Building from a Dockerfile
1. While planning, we hash every file that would be sent, plus the Dockerfile, target and build arguments. File dates do not count, so laptop and CI get the same hash for the same commit. An unchanged source means an empty plan.
2. When applying, we send the files to `hostd`, which builds the image. If files changed while the plan waited for approval, the deploy stops.
3. The release starts only once the image is ready. A failed build shows its last lines and changes nothing.

**Which files are sent.** With a `.dockerignore`, its rules decide. Without one, git decides: ignored files stay out. `.git` and `.alchemy` are never sent. Untracked files such as `.env` or `.env.local` stop the deploy instead of ending up in an image.

**What a build may use**
- One build runs at a time on Docker's default builder in `avpsbuild.slice`, with at most 80 % of the memory that is free when it starts.
- With grants, hostd scopes upload IDs, build tags, cache mounts and the cached result of every `RUN` to each stack and stage. For the last two it sets `BUILDKIT_CACHE_MOUNT_NS` and the build's host name to values made from its own key. Build arguments starting with `BUILDKIT_` are reserved. Registry logins are never given to builds.
- With grants, Docker's built-in Dockerfile reader is always used. hostd turns a first line such as `# syntax=` into a plain comment, because another reader could open every image on the server by name. `# escape=` and `# check=` at the top stop working too. The Dockerfile must be a file of at most 4 MiB, not a link or inside a linked folder. `FROM`, `COPY --from` and `RUN --mount=from` always ask the registry, so they cannot name an image that only this server has.
- hostd checks the stage and lease before reading an upload and again before writing it. Each request carries its length. With grants, nothing else is read without a valid token either, and each token has these limits to itself: 8 MiB for a part of an upload, 32 MiB for state, 4 MiB for the file list of a static site and 2 MiB for other bodies, with at most 64 bodies and 32 MiB arriving at once. State has another such share to itself. The client waits and tries again, and sends at most four parts at the same time. Without grants, a request can have 64 MiB.
- It needs 1 GB of free disk to start, and stops if less than 0.5 GB is left. It may take 30 minutes and receive 2 GB of files.
- If the server runs out of memory for the build, the build fails. Running apps are not affected.

**Secrets.** Build arguments stay readable in an image, so secret ones are refused. Use `env`.

### Prebuilt images
Prebuilt images need a digest because tags can move. A tag before `@sha256:…` is optional. With grants, use a lower-case repository name. Bare local image IDs and hostd's own tags are refused. Only the longest matching prefix for that stage supplies a login for a pull. Use `auths[registry].auth` in a Docker config, without credential helpers. Docker Hub aliases are unsupported for private pulls.

A registry grant protects the login alone. Anyone who knows a cached image's digest can use it, so keep secrets out of images.

### Static sites

`Vps.StaticSite("docs", { dir: "./docs/dist", domain: "docs.example.com" })` serves an already built folder. The domain must point to the server and has one owner across all stacks and stages. An app and a site also need different resource names within a stack and stage. To move a domain, free it in one deploy and assign it in the next.

- `dir` is relative to where Alchemy runs. Git and Docker ignore files have no effect. Every file is public except names starting with a dot, at any depth. Those are skipped with a warning, including `.well-known`. Use ordinary files and folders only, without symbolic links. Each relative path can have up to 240 characters, using ASCII letters, digits, `_`, `-`, `.`, `+`, `~`, `@` and folder separators.
- At most 10,000 files and 10,000 folders, 64 MiB per file and 256 MiB unpacked. The server checks free space for the new files with 1 GiB to spare. The compressed upload also takes temporary space.
- The plan hashes names and contents. A change after approval stops the deploy. Only changed files are uploaded. The server checks every name, size and hash and hard-links unchanged files from the live release. A change to the domain or options alone sends no files.
- The new folder under `/etc/caddy/avps` reaches disk before the SQLite commit. Only then does the shared Caddy reload. A crash before commit discards the new files. A crash after commit finishes the switch. `status` lists the live version and the three others that were live last. Deploying again puts back files that disappeared from the live folder. `rollback` checks the saved files before switching. Removing the site drops its route and files.
- Caddy serves existing files and directory indexes first. With `spa: true`, a missing GET or HEAD path without a dot receives `index.html`. A missing asset still gets HTTP 404. Set `notFound: "404.html"` to send a file from the folder with that status. Without it the 404 has no body.
- An open page can still load scripts, styles, fonts, images, audio and video from the kept releases on the same domain. Use unique names when assets change. The live file wins when a name is reused. The same goes for a new page during the switch: for the milliseconds that Caddy's old and new settings both answer, the old ones find the new scripts through a link named `live-…` beside the site folders. Old HTML and arbitrary files such as JSON do not fall back. **So an asset that you remove on purpose stays public** until its release is cleaned up, three versions later. To remove it at once, destroy the site and deploy it again.
- Caddy offers gzip and Zstandard. HTML and ordinary files are revalidated. A hash of at least eight hexadecimal digits just before the asset extension gets a year of immutable caching. The hash can be the whole base name or follow `.`, `-` or `_`, as in `app.1234abcd.js`. Digits only do not count, because `photo-20261224.jpg` has a date. The names that Vite makes by default, such as `index-DiwrgTda.js`, are not recognised: they work, but browsers check them on every visit. For a hash in hexadecimal, set `output.hashCharacters` to `"hex"` in `build.rolldownOptions` (`build.rollupOptions` before Vite 8).

## 8. App volumes

A volume is a folder that survives releases. It is meant for small apps that keep a SQLite file or uploads.

```ts
volumes: [{ name: "data", path: "/data", sqlite: ["app.sqlite"] }]
```

**Rules**
- One app or job owns a volume, and only one container uses it at a time. [Job volumes](#scheduled-jobs) have their own retention rules.
- `hostd` creates it as a named Docker volume and records it in its own inventory.
- Removing the app or the volume from the code keeps the data. Deleting it for good is a separate command.
- `hostd` never silently creates an empty volume where a known one should be. A volume with a new name is a new volume, so renaming one starts the app with an empty volume.
- Only a new volume gets the files that an image has in that folder. A version that fails cannot leave files in an older one.

**Snapshots during a release: always on.** The snapshot is taken while the app is stopped, so it is complete. This matters for apps that change their database when they start: the old version may not understand the new format. We keep the last three on the server, and remove them when the app is deleted. `hostd` checks for enough free space before stopping the app.

**A snapshot is not a backup.** It lives on the same server and undoes a bad release. It does not help if the server is lost.

**During a later rollback.** The volume stays as it is, because it holds newer data. If the old version cannot read that data, its check fails and the newer version comes back. *(Later)* `--restore-snapshot` goes back to the older data. It shows how old it is, asks for confirmation, and first saves the current data.

The `sqlite` list tells optional backups which files need a safe copy while the app runs.

## 9. One shared Caddy

Every public app from every stack goes through one Caddy, and `hostd` is the only writer of our routes.

A public app has a `domain` and a `port`. Names in `alsoAt` serve the same release. Names in `redirectFrom` return a permanent redirect (301) to HTTPS on the primary domain with the original path and query. Browsers can remember this redirect even after a rollback. Use up to 100 distinct names in total. `status` reports certificate readiness for each.

- **One writer.** Every route change, including undo and cleanup, goes through one queue that uses the complete current list. Undoing app A cannot undo app B.
- **Domains are reserved in the database.** A release reserves its entire set at once and keeps the previous set until the commit. The commit frees names the new release dropped. If the release fails, the transaction that finishes the undo frees only the new names. Kept releases hold no extra names. A rollback must reserve them again. To move a name between owners, remove it in one deploy and claim it in the next.
- **`--adopt` cannot take a domain** from another managed stack.
- **One startup config.** Caddy always starts from our saved files, never from its own autosaved copy.

### Two ways to switch versions

| | A. Reload Caddy | B. Two fixed slots |
|---|---|---|
| How | Change the route and reload | Each app has two permanent slots; a small file says which is active |
| Other sites | Their WebSockets drop twice per release, and can reconnect within about 10 ms. Under heavy traffic a few new connections can fail too | Should not be affected |
| Cost | Simple | A file check per request, two slots per app, more cleanup rules |

**We use A.** It is the simplest. Adding `stream_close_delay 5m` to your own sites stopped all WebSocket drops in our test; `init` suggests it but does not edit your sites.

Failed connections were rare: none in 570 requests at 20 per second, but about 2 to 4 per reload at 1,000 to 3,000 per second. So the promise for other sites is "almost no errors", not "none". **Test B together with `overlap`**, where this matters most.

### Where Caddy runs
**In a container, unless you ask for something else.**

| On the server | What `init` does |
|---|---|
| No Caddy | Starts one in the container `avps-caddy` |
| Caddy in a container with the server's network | Uses it |
| Caddy installed on the server itself | Stops. With `--host-caddy` it uses that one. You only need the flag the first time |
| Caddy in a container that is stopped, or another program on port 80 or 443 | Stops and says which one |

**The Caddy that `init` starts** has a pinned version, uses the server's network, and comes back after a crash or reboot. It can read `/etc/caddy` but not change it, and keeps only two of root's special rights: opening ports 80 and 443, and reading files that belong to other users. Your own sites can go in `/etc/caddy/Caddyfile`. When a later version of `alchemy-vps` has a newer Caddy, `init` offers to replace it. Certificates stay, and all sites are away for a moment.

Docker and `hostd` themselves run on the server, because they start the containers.

### Using a Caddy you already have
We add one `import` line and leave your sites alone. It needs a normal Caddyfile with the admin interface on. It refuses `--resume`, and a moved or disabled admin interface. A release stops before it touches anything if its domain is already served by one of your own sites, also through a wildcard.

`init` also refuses if Caddy runs with other settings than its Caddyfile gives, for example after an edit that was not loaded yet. Otherwise it would load that edit without asking.

You can still edit your own sites. If your Caddyfile contains a mistake, new releases stop before they touch anything.

| Caddy runs | How it reaches apps |
|---|---|
| On the host, with `--host-caddy` | Private ports on `127.0.0.1` |
| In a container that uses the host's network | The same private ports; our config **folder** must be mounted |
| In a container with its own network | A Docker network with stable names; our config **folder** must be mounted |

The first two rows work today.

**In a container**, `init` does not edit your Compose file. It prints the lines to add: the folder with our routes, and `restart: always`, so that Caddy also comes back after a crash of Docker. Starting Caddy again with them is the only moment that all sites notice.

**Other programs that write your Caddyfile** can remove our `import` line. New releases then stop and say so. But when Caddy loads that file, the apps that we run are unreachable until the line is back.

### Moving a handwritten site
`bunx alchemy-vps take-over deploy@example.com <domain>` hands over a site that you run by hand. It needs the same rights as `init`, so a CI key can never take a site or its data.

1. **Hand over.** It shows the container, its data, the names of its settings and the Caddy block. After your approval, one import line with the same content replaces the block. The site does not notice.
2. **The first deploy is the move.** Use only the original domain. Add other names in a later release. During maintenance, hostd stops the old container, copies and compares its data, then starts and checks the app before opening it. If anything fails, the old container comes back.
3. **`--undo` goes back**, before or after the move. The new data goes with it, unless you add `--old-data`. If the old container does not start, the app stays. Afterwards your Caddyfile is exactly as it was.
4. **`--finish`** removes the last line about the old site, and prints the commands that delete the old container and its data. It never deletes them itself.

On a protected server the owner must also list the domain in the stage's `takeOver` array. For one plain `reverse_proxy` with `request_body`, `encode zstd gzip` or literal response headers, the first deploy checks `maxBody`, `compress` and `headers` before moving data. Simplify fractional limits and headers with JSON or placeholders before take-over. More complex blocks such as imports still get the existing warning. The owner must review those by hand.

The move only reads the old volume. Only `--undo` writes to it, and first keeps its previous content on the server.

It refuses what it cannot move safely, for example several names in one block, data in ordinary folders, a volume that another container uses, or a container that another site uses too. If another program edits the Caddyfile at the same moment, it changes nothing and asks you to run it again.

`--undo` needs the original name back. If another app has claimed it, free it there first. A successful return releases the app's other names.

`--undo` gives the old container the data of the volume that the app uses today. If the volumes have changed so much that this is unclear, it stops and says so.

### HTTPS
A new domain needs working DNS and a certificate. We report "app ready", "route active" and "certificate ready" separately, so a slow certificate does not mark a healthy app as broken. Reloads can interrupt certificate requests, so we group them.

## 10. Databases

- Each `Vps.Database` runs one server. Choose `postgres` (the default), `mysql` or `mariadb` and give its full version in quotes.
- A named volume mounts at `/var/lib/postgresql/data` through Postgres 17, `/var/lib/postgresql` from 18, or `/var/lib/mysql`. A missing volume or missing data stops the deploy. Only isolated first setup initializes data. The normal container runs the server directly.
- Only apps and jobs that list a database in `databases` join its private network. They must be in the same stack and stage. The server creates a login scoped to that database and supplies the URL directly to Docker. MySQL and MariaDB use `mysql://`, `utf8mb4`, a local root socket and a final app password before accepting network connections.
- A change to `memory` needs a restart, shown in the plan. The defaults are also the minimums: 256 MiB for Postgres, 512 for MySQL and 384 for MariaDB. A smaller Postgres or MySQL limit from a numeric project can stay until the first change.
- A database has its own lifetime. App releases, failed releases and rollbacks leave its contents alone. Design schema changes accordingly. There are no backups yet.

### An exact version

Use `version: "17.12"`, `"8.4.13"` for MySQL or `"11.4.14"` for MariaDB. Any published minor in a [tested series](databases.md#choosing-a-version) can be requested, including later releases. Plans check the version locally on the server. On deploy hostd checks the official image for the server’s processor and records its multi-platform index digest with the accepted request before touching Docker. A retry or reboot keeps that choice. Unchanged versions never follow a rebuilt tag.

**You choose when to install security updates.** Back up first. A newer minor restarts the server. The plan reports that restart. If the old version did not close its files properly, it first starts once more, without a network, to repair them. If that fails, a change across MySQL 8.0.30 is refused, and others go on. Until the new version gets the files you can deploy the old version again. After that, recovery continues with the new image, even after a failed start. Never assume older binaries can open the same files. We refuse older versions, other series and other engines. Use a separate database and a dump to migrate.

After `init`, the three old numeric settings identify their original images by digest. Switching the project to the corresponding strings leaves the running containers alone. `status` and `db list` show the recorded version and digest.

### Migrations *(later)*
We reuse Alchemy's migration engine through SSH, one run at a time per database. A migration counts as part of the deploy: if the client disappears, it must settle before anyone else can deploy.

Migrations finish before the new app starts. With `overlap`, the old app must keep working with the new schema, because it still serves traffic during the switch.

### Keeping data
Removing a database from the code stops it once no app, job or pending run needs it. Alchemy forgets it. `hostd` keeps its name, login and volume so deploying the same name brings it back. A helper with no network keeps the volume mounted read-only while stopped or between containers so successive Docker prunes cannot erase it.

`alchemy-vps db list` shows active and kept databases with sizes. `db delete` needs the name typed again and refuses to erase data needed for rollback. See [Databases](databases.md) for the commands and recovery rules.

## 11. Optional backups *(later)*

Backups are off unless you add them to your stack. They are a normal Alchemy resource, so the bucket can be created in the same place:

```ts
// needs Cloudflare.providers() next to box.providers()
const bucket = yield* Cloudflare.R2.Bucket("backups");

yield* Vps.Backup("nightly", {
  include: [app],                    // apps with volumes, and databases
  to: Vps.r2({
    accountId: bucket.accountId,
    bucket: bucket.bucketName,
    accessKeyId: yield* Config.Redacted("R2_ACCESS_KEY_ID"),
    secretAccessKey: yield* Config.Redacted("R2_SECRET_ACCESS_KEY"),
  }),
  every: "1 day",
  keep: "14 days",
});
```

- R2 is the first destination. Others can be added later as new `to:` options, without changing the rest.
- A backup covers what you list, plus this stack's saved state and what is needed to start its apps again.
- SQLite files and Postgres databases are copied safely while running. Other files are copied as they are.
- Backups are encrypted with a key that is not kept on the server. They run separately from `hostd` and report when the last good one was made.
- `bunx alchemy-vps restore` brings a stack back on the same or an empty server.

### Without backups
If the server or its disk is lost, **the data, the saved state and the release history are lost with it.** You can deploy the code again, but the apps start empty. `alchemy plan` prints one line when an app with a volume or a database has no backup. It never blocks a deploy.

**Keep the state passphrase** in a password manager as well as in CI, with or without backups. Without it, encrypted state cannot be read.

## 12. Security rules

- Confirm that a resource is ours immediately before changing or deleting it, using its stack, stage, full name and unique ID.
- Adopting something unmanaged requires confirming that exact object.
- **State encryption is always on.** Alchemy's HTTP client stores secrets as plain text unless encryption is added explicitly. A missing passphrase stops the deploy.
- Use Effect's `Redacted` type for app secrets. Plain strings are treated as public. Managed database URLs never reach Alchemy.
- Clean Docker output before logging it. Alchemy's Docker helper sends all output to debug logs.
- **Do not use Alchemy's interactive state explorer with real secrets yet.** From reading the source of this beta, it appears to show them unmasked. `state read` does mask them. We have not run it to confirm.
- We planted fake secrets. They did not appear in saved state, plans, command output, error messages, `hostd`'s or Caddy's logs, or the process list. The same holds for CI and builds: we searched the workflow's output with GitHub's masking turned off, the image, and the process lists of the laptop, CI and the server.
- `hostd` keeps the secrets of the live release and the last three in its database, which only root can read. Older ones are erased.
- Snapshots, the copies made by `--undo`, and backups can contain personal data. Only root can read the first two. The last three snapshots of an app are kept. A copy made by `--undo` stays until you delete it; the command prints where it is. Backups need a schedule for deleting them.
- A CI key can access data through any app it may replace. Without grants that means every app on the server.
- `init` and `take-over` run as root in a folder that another user may own. They never write through a link that somebody put there.
- Anyone with root on the server can read the secrets of running apps.
- Anyone who can push to a branch that CI deploys can run code on the server, inside a container. Protect that branch.

## 13. Example: moving an existing site

A small website runs in one container and keeps a SQLite file on a Docker volume. A Caddy that also serves other sites sends the domain to it. This is how it moves to `alchemy-vps`.

| | Today | After the move |
|---|---|---|
| App | One container from a Compose file | `App` with a Dockerfile |
| Data | SQLite file on a Docker volume | A volume, so `replace` |
| Schema | Updated by the app when it starts | The same, with a snapshot before each release |
| Secrets | In a file on the server | In CI, and in encrypted state |
| Web | A block in the Caddyfile | A route that `hostd` writes for the same Caddy, so the certificate stays |

```ts
const app = yield* Vps.App("web", {
  source: { context: ".." }, // the stack has its own folder, infra
  domain: "shop.example.com",
  port: 3000,
  health: "/",
  strategy: "replace",
  volumes: [{ name: "data", path: "/data", sqlite: ["shop.sqlite"] }],
  env: {
    APP_ORIGIN: "https://shop.example.com",
    DATABASE_PATH: "/data/shop.sqlite",
    SMTP_PASS: yield* Config.Redacted("SMTP_PASS"),
  },
});
```

1. **Try it on a test machine** with made-up data, and with email turned off.
2. **Check what else writes your Caddyfile.** Another deploy tool could remove our `import` line.
3. **If Caddy runs in a container,** give it the new folder and `restart: always`. All its sites are away while it starts again.
4. **Run `init`.** Caddy reloads once, which can close open WebSockets.
5. **Compare the settings** in your stack with those of the running container. `take-over` shows their names, not their values.
6. **Turn off the old automatic deploy,** if there is one.
7. **Hand over** with `take-over`. Visitors do not notice.
8. **Move** with the first `alchemy deploy`, as described in [section 9](#moving-a-handwritten-site). Visitors see a maintenance page while the data is copied. Pick a quiet hour, and download a copy of the data first.
9. **Keep** the old container and volume, stopped, until you are sure. Then delete them: they hold a copy of all data.

`take-over --undo` goes back with one command, and takes the new data along.

## 14. Build order

| Step | Build | Done when |
|---|---|---|
| **1a. Release experiment** ✅ | `replace` with a volume, two apps, Caddy reloads, a minimal release runner | All 1a tests pass |
| **1b. Lease experiment** ✅ | Minimal state store with leases, real Alchemy CLI, a test provider | All 1b tests pass |
| **2. `hostd`** ✅ | Combine both, add `init` for an existing VPS and rollback | An outside rollback appears in the next plan, and the plan after the fix is empty |
| **3. Dockerfile apps and CI** ✅ | Remote builds, GitHub Actions example | Laptop and CI take turns deploying a **test** app; the fake-secret check passes |
| **4. Take-over and rehearsal** ✅ | `take-over`, the move steps | A complete move passes on a test machine |
| **5. First site in production** ✅ | The steps in section 13 | All rows match, sign-in and email work |
| **6. `overlap`** | Fixed slots compared with reloads. Static sites already use reloads | The `overlap` tests pass |
| **7a. Databases** ✅ | Postgres, MySQL and MariaDB with exact versions | Crashes, upgrades, dumps and load pass on every supported series |
| **7b. Migrations** | Alchemy's migrations through SSH | A failed migration leaves the old app and its data working |
| **8. Optional backups** | `Vps.Backup` to R2, `restore` | An empty server is restored with its data, logins and apps, and the next plan is as expected |
| **9. Blank server** ✅ | `init --blank`: Docker, a deploy user, the firewall and updates | A fresh VM serves a live HTTPS app |
| **10. New versions of Alchemy** ✅ | A weekly check, an upgrade test and a clear stop | The checks pass. Its pull requests need one setting on GitHub |

Scheduled jobs, static sites, logs, several domains, private apps, shared networks, limits and protected stack names were built next to these steps. The open steps do not depend on each other, so their order can change.

### What the release tests proved
Tested in local VMs through the real path: `init`, SSH, HTTPS and the Alchemy CLI.

| Promise | Result |
|---|---|
| An outside rollback shows in the next plan, and the plan after the fix is empty | Pass, for both ways of fixing it |
| The commit rule decides which version is live after a crash | 220 of 220 planned crashes and 309 random ones. Slowest recovery 4.3 s |
| Never two versions at once, and no confirmed write lost | Pass, checked with systemd's own log |
| One lock per deploy | All seven tests from 1b pass again |
| `init` changes nothing without approval | Pass, including seven setups it refuses |

We also broke the code on purpose, 15 times. The tests noticed every time.

### What the build and CI tests proved
The laptop and a stand-in for GitHub's runner deployed the example app in turns.

| Promise | Result |
|---|---|
| Laptop and CI take turns | Pass. The other side's plan is empty for the same commit, and the app keeps its data |
| Both deploy at the same moment | One wins. The other stops before changing anything and names who is deploying |
| The fake-secret check | Pass, in all the places listed in section 12 |
| A workflow is cancelled or killed | Nothing goes live, and the next deploy works |
| `hostd` or the server crashes during a build | The deploy continues by itself, within about 16 seconds |
| A greedy build next to a running app | No errors in the other app. Its slowest answer took 0.02 s next to normal, processor-heavy and memory-heavy builds, and up to 0.7 s while a build filled the disk |
| What the CI key can do | Only reach `hostd`. Checked on five versions of OpenSSH |

All release tests passed again on this code, with another 220 planned and 110 random crashes. We broke the new code on purpose 13 times, and each time a test noticed.

### What the take-over tests proved
The rehearsal moved a small website with a SQLite database, sign-in and email, filled with made-up data. Its code is private, so this test is not in the repository. `test/takeover.ts` covers the same steps with a test app.

| Promise | Result |
|---|---|
| The move | 1.2 s of maintenance page. All rows are the same, everybody stays signed in, and old links work |
| A move that fails | The old container is back after 1.2 s, with the same data |
| After the move | A failed release, a release from CI, a rollback and a reboot all pass |
| The way back | One command. The old container is live again, with the new data |
| Mail and secrets | No attempt to send mail. No secret or private link in the system logs |
| Crashes during a move or the way back | 168 of 168 planned ones, and 427 random ones. Slowest recovery 4.0 s |

The same rehearsal passed again on another setup: Caddy in a container, 1.3 GB of free memory, and builds without a cache. The move showed 1.3 s of maintenance page. All crash tests passed there too: 388 planned and 200 random ones. Details: [Caddy in a container](results-caddy-in-a-container.md).

The tests also found an older mistake: a deploy could wait forever after certain connection problems. That is fixed. We broke the new code on purpose 16 times. Two of those went unnoticed at first, so the tests were improved, and now all are caught. All earlier tests passed again.

### What the database tests proved

| Promise | Result |
|---|---|
| A crash at any step of a change keeps the data | 48 of 48 planned crashes for each engine, and 30 of 30 during a version upgrade |
| Power loss while the old server still writes | The old version closes its files first, then the upgrade finishes. Tested on all three engines, also from MySQL 8.0.29 to 8.0.46 |
| Never two servers on the same files | Pass. An independent review found a way to break this, and that is now a test |
| Twenty connections doing heavy work at once | All 14 supported versions pass at the smallest memory we allow, on x86-64 too |
| A new version that cannot be downloaded | The old server keeps running, apps can be released, and the change can be cancelled |

### New versions of Alchemy

**Before SSH.** [The package](../package.json) names the tested pair in `peerDependencies`. We check the modules in Bun's cache when the stack constructs a host and again when it opens the provider or state store. The CLI, the stack and a linked provider can load different copies. Every loaded copy of Alchemy and Effect must match. A second copy of the same version passes. An installed package that was never loaded does not count. Use Bun to run the stack. A runtime that cannot show us the loaded versions fails this check. If another version misses a module that we import, nothing works, and the error names the versions too.

On a mismatch we print the versions found, what to install and the override, `ALCHEMY_VPS_ALLOW_UNTESTED=1`. A plan, logs, state list or read (including aliases), a dry run or a noninteractive drift check without repair gets one warning. Deploy, destroy, dev, interactive state, delete, migration, repair and unknown commands stop. Alchemy's dev watcher can keep waiting for a file change after it refuses the stack. The standalone `alchemy-vps` commands and hostd do not load these packages. Running apps keep serving.

**What an upgrade must preserve.** [The test](../test/upgrade.ts) deploys a database, an app with a volume and an encrypted secret, a scheduled job and a static site. It switches installations against the same server. It reads state and recovers the exact secret, then checks that the unchanged plan is empty. It also proves that an incompatible encryption header and a provider asking for an update fail those checks. Reading must take no lease and claim no name. An unchanged deploy without outputs must claim an unregistered stage through `getReplacedResources`. Finally the test changes the app, deploys again and destroys the stack. The volume and database data must remain.

**Every Tuesday and by hand.** Run [Alchemy update](../.github/workflows/alchemy-update.yml) on the default branch. The resolver compares npm's `latest`, `next`, `beta` and `rc` tags for v2. The v2 release has moved from `next` to `latest` before. A stale tag never sends us backwards. Only a newer Alchemy release triggers a proposal. We choose the newest compatible version shared by Effect and its Bun and Node platform packages. If npm has no matching set or changes the format of its versions or peer ranges, resolution stops for a manual check. Rehearsal also tests the current release and skips the writer.

1. A read-only job prepares a lockfile with scripts disabled, records its digest and finishes before the candidate runs.
2. A fresh read-only runner installs that lockfile, checks types and runs the guard, upgrade, CLI and Dockerfile tests with local test certificates. No deployment secrets, shared caches or saved checkout credentials. It skips power loss, clock changes and filling the disk. A new version only gets the blame if it fails a test twice and the pinned version then passes that test on the same machine. Otherwise the machine is the problem, such as a busy port 443, a failed download or Docker Hub's limit. Then the run fails and nothing opens. Read its log and run it again.
3. On a fresh machine, the writer installs nothing. It checks the resolver's digest and accepts one word from the tests, either success or the name of a failed check. It uses only the default branch's code and fixed paths. Success opens or updates the pull request from `automation/alchemy-v2`, including both example manifests and the lockfile. Failure opens or updates one issue with the versions, the failed check and the run log. No automatic merge or close. What you write around our text stays. If you close one, the same versions do not come back. A pull request does not start the tests for x86-64: push its branch to `x86-64` for those. Leave the automation branch to the workflow.

Enable issues and [allow GitHub Actions to create pull requests](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/enabling-features-for-your-repository/managing-github-actions-settings-for-a-repository). Rehearse once on the default branch, then check the first real update and rerun it to verify that it creates no duplicates. Review the changes and the release before merging. A compromised candidate could lie about a test result. It cannot supply the writer with a patch or a command.

### What does not work yet
- **Cloudflare in front of a site** has no test. One site in production runs that way.
- **If Docker itself crashes**, your handwritten containers stay down, with or without us. Apps that we run come back by themselves.
- **Caddy in a container with its own network.**
- **Deploying from GitHub** has no test of its own. The tests run the deploy workflow with `act`, a program that runs GitHub workflows locally. One site in production deploys from GitHub.
- **Backups and database migrations.** Losing the server still means losing its data.
- **Secrets during a build**, including logins for private base images.
- **`sudo` with a password.** `init` needs root or passwordless `sudo`.
- **Renaming an app** while keeping its domain takes two deploys, and its volume stays with the old name.
- **New certificates from Let's Encrypt** have no test. The test machines use test certificates.

### Results of the first experiments, and their tests
Both experiments passed, first with throwaway code and then again on the real `hostd`. Details: [experiments](experiments.md).

### 1a tests: replacing an app
Each app's answers name the app and its version. An answer from the wrong version counts as a failure. Caddy runs on the server itself.

| # | Test | Pass |
|---|---|---|
| 1 | Ten good releases of app A while app B gets 20 requests per second | Every new version goes live with all its data. App B has no errors. Downtime of A is measured |
| 2 | A version that never becomes healthy, including as a first release | No public requests reach it. The old version returns, or nothing is left behind |
| 3 | The new version changes the SQLite schema, then fails. Repeat with reboots in both directions | Never two writers. The old version returns with exactly the data it had, and no visitor request reached the failed version |
| 4 | App A is undone while app B releases, in both orders | A's old version and B's new version answer, also after a reboot |
| 5 | Kill the client, `hostd`, Caddy or the whole VM before and after each step, including undo and cleanup | Within 60 seconds of restart, the version chosen by the commit rule answers |
| 6 | Delete an app and repeat the same requests | One result per request, and only its kept volume is left after a reboot |
| 7 | Keep WebSockets open on an unmanaged site during A's releases | Record how many drop and how fast they can reconnect |

### 1b tests: leases
Use a 6-second lease, renewed every 2 seconds, and two separate clients.

| # | Test | Pass |
|---|---|---|
| 1 | Client A waits 18 seconds for approval while B deploys the same stage | B stops before planning. A different stage can deploy |
| 2 | Run `plan`, a dry run, `state list` and `state read` during that wait | No lease, no changes |
| 3 | Decline, cancel, fail, succeed; then kill A abruptly | The lease is released each time, or expires after the kill |
| 4 | Freeze A until its lease expires, let B deploy, then wake A | Every change from A is rejected, also after `hostd` restarts |
| 5 | A disappears during an accepted release, or its final answer is lost | Nobody plans until it settles. One release exists, and after a retry the next plan is empty |
| 6 | Run `destroy` and state deletion while another client holds the lease | The right stage is protected |
| 7 | Run `alchemy dev`; use a wrong `serverId`; mix two servers | No server is contacted in dev. Mismatches stop before any change |

### `overlap` tests, for step 6
Run with both switching methods. Continue with the one that passes; if both do, compare their cost.

| # | Test | Pass |
|---|---|---|
| 1 | Ten good releases with 20 requests per second to each app, reused connections, HTTP/2, uniquely numbered POSTs and a 25-second request | No errors, cut-off answers, duplicate POSTs or wrong-app answers. Every new version goes live |
| 2 | A version that fails right after its switch while app B releases | A's old version and B's new version answer, also after a reboot |
| 3 | Open WebSockets on app B and an unmanaged site during A's releases | Method A: record drops. Method B: no unrelated drops |
| 4 | Method B with a missing or damaged slot file, reused connections and slot reuse | The committed version answers, or a clear error. Never the wrong version |

Tests 2, 5 and 6 from 1a are repeated for `overlap`.

## 15. Risks

- **Alchemy v2 is in beta.** Pin exact versions and run our tests against each update. Section 14 describes the checks.
- **`hostd` is a permanent, powerful service.** It controls Docker and Caddy as root. Its tests must stay part of every change.
- **There are no backups yet.** Losing the server means losing the data.
- **The shared Caddy affects every site.** Pin its version and upgrade it deliberately.
- **One server is one point of failure.** Optional backups limit data loss, not downtime.
