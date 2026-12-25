# Contributing

Issues and pull requests are welcome. For anything bigger than a small fix, open an issue first. Report security problems [in private](SECURITY.md).

[AGENTS.md](AGENTS.md) has the rules for the code, for people and coding agents alike. The most important one: a crash at any moment must be harmless.

Before you open a pull request:

```sh
bun install
bunx tsc --noEmit
bun test ./test/*.test.ts     # no VM needed
```

If you changed something that runs on the server, also run the matching tests below on a VM, and say which ones you ran.

## Code

| Folder | What |
|---|---|
| `src/hostd` | The service on the server |
| `src/host.ts`, `src/app.ts`, `src/job.ts`, `src/static-site.ts` | The Alchemy side, including state, locks, `App`, `Job` and `StaticSite` |
| `src/database.ts`, `src/hostd/engines` | `Database` and the supported engines |
| `src/connection.ts` | SSH tunnel to `hostd` |
| `src/context.ts`, `src/build.ts` | Which files are sent for a build, their hash, and sending them |
| `src/cli`, `bin` | `init`, `status`, `logs`, `run`, `rollback`, `ci`, `grants` |
| `examples/github-actions` | A complete project with its workflow |
| `test` | Tests against the VMs below |

## Tests

They need macOS with [Lima](https://lima-vm.io) and Bun. Make the VMs as described under [Experiments](#experiments), and mark each one with `limactl shell <vm> -- sudo touch /etc/avps-test-vm`. **The scripts delete every container and volume in them**, and refuse to run on a machine without the file `/etc/avps-test-vm`. If your VMs have other addresses than those in `test/with-vm.sh`, set `AVPS_VMS`.

```sh
bash test/all.sh <address of avps2>                            # everything, about two hours

bun test test/context.test.ts                                  # no VM needed
bun test test/versions.test.ts test/updates.test.ts             # local CLI, fake npm and GitHub
test/with-vm.sh bash -c 'bash test/prepare.sh 6000 && bun test/upgrade.ts'
bash test/blank.sh                                            # creates and deletes avps-blank, then avps-blank-debian
test/with-vm.sh bash -c 'bash test/prepare.sh 3600000 && bun test/domains.ts'
ONLY=avps test/with-vm.sh bash -c 'bash test/prepare.sh 3600000 && DB_ENGINE=mysql bun test/databases.ts 1 5 14'
bun test test/schedule.test.ts
test/with-vm.sh bash -c 'bash test/prepare.sh 3600000 && bun test/jobs.ts'
bun test ./test/grants.test.ts ./test/build-source.test.ts     # no VM needed
test/with-vm.sh bash -c 'bash test/prepare.sh 3600000 && bun test/grants.ts'
bun test test/static-context.test.ts                           # no VM needed
test/with-vm.sh bash -c 'bash test/prepare.sh 3600000 && bun test/static-sites.ts'
test/with-vm.sh bash -c 'bash test/prepare.sh 3600000 && bun test/networks.ts'
bash test/prepare.sh 3600000 && bun test/releases.ts          # about 30 minutes; add numbers to run a few
bash test/prepare.sh 3600000 && bun test/takeover.ts          # taking over a site, about 25 minutes
bash test/prepare.sh && bun test/source.ts                     # builds, about 5 minutes
limactl shell avps2 -- sudo bash -s < test/ci-vm.sh            # makes avps2 a stand-in for GitHub's runner
KEEP=1 bash test/prepare.sh && bun test/ci.ts                  # laptop and CI, about 2 minutes

export VM=avps2 VM_IP=<address>
bun test/init.ts
KEEP=1 bash test/prepare.sh 6000 && bun test/alchemy.ts        # about 5 minutes
```

`CADDY` says which kind of server every script sets up and tests: `container` (the default, a Caddy from a Compose file), `own` (the Caddy that `init` starts) or `host` (installed on the server itself). The workflow `x86-64` runs most tests on GitHub's machines; start it by hand.

By default `test/upgrade.ts` runs the pinned version twice as a control. Set `UPGRADE_TO` to another installed checkout of this provider with the proposed versions in its manifest and lockfile. Each checkout supplies its own CLI, stack, provider and dependencies. Only run code you trust locally. On GitHub, the **Alchemy update** workflow has a **Rehearse** option to test even the current release without opening anything.

The empty-server tests run separately from the shared VMs. `bash test/blank.sh ubuntu` runs the interruption tests on port 2222. `bash test/blank.sh debian` uses port 22 and a machine with swap already set up. Each creates its own plain Lima VM with one CPU, 1 GiB RAM and 6 GiB disk, needs IPv4 and IPv6 on `lima0`, and deletes the VM on exit. The default `test/all.sh` includes both.

## Releases

1. Raise `version` in `package.json` and in the dependencies of `examples/github-actions/package.json`, and push to `main`. The quick tests check that the two agree.
2. Create a GitHub release with the tag `v` and that version, such as `v0.1.1`. The **Release** workflow checks and packs it, and sends it to npm without a stored token.
3. Look at it under **Staged Packages** on npmjs.com and approve it. Until then nobody can install it. A published version number can never be used again.

npm must know the workflow first: in the package's settings, add a trusted publisher for GitHub Actions with the organization `ter-net-in`, the repository `alchemy-vps` and the workflow `release.yml`. Do not allow direct publishing. npm forgets a new trusted publisher that does not publish within 2 days, so add it just before a release.

Start the workflow by hand to rehearse: it checks and packs, and sends nothing.

## Experiments

Throwaway code that tested the two riskiest ideas before `hostd` was built.

| Folder | Question |
|---|---|
| `experiments/release` | Can an app with a volume be replaced safely, whatever crashes? |
| `experiments/lease` | Can a whole Alchemy deploy hold a lock, from plan to the last write? |

They need macOS with [Lima](https://lima-vm.io) and Bun. Both VMs are local, hold made-up data, and accept unauthenticated debug requests, so never run this code on a real server.

```sh
bun install

# 1a: releases
limactl create --name=avps --plain --cpus=2 --memory=3 --disk=12 --vm-type=vz --network vzNAT template:ubuntu-24.04
limactl start avps
limactl shell avps -- sudo bash -s < experiments/vm/provision.sh
experiments/release/deploy.sh
VM_IP=<address of lima0> bun experiments/release/test.ts        # about an hour; add a test name to run one

# 1b: leases (only needs Bun in the VM)
limactl create --name=avps2 --plain --cpus=1 --memory=1 --disk=6 --vm-type=vz --network vzNAT template:ubuntu-24.04
limactl start avps2
experiments/lease/deploy.sh
VM_IP=<address of lima0> bun experiments/lease/test.ts          # about 3 minutes
```

Remove everything with `limactl delete -f avps avps2`.
