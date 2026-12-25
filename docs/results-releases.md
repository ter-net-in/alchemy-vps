# Test results: releases, `init` and rollback

Written on 23 December 2026, when only Caddy on the server itself and prebuilt images existed. Later results: [builds and CI](results-builds-and-ci.md), [taking over a site](results-take-over.md), [Caddy in a container](results-caddy-in-a-container.md), [the audit](audit.md).

**An outside rollback appears in the next plan, and the plan after the fix is empty.** Both ways of fixing it were tested: deploying a new version, and putting the code back to the live version.

Everything ran in two local VMs with made-up data: Docker 29.10.2, Caddy 2.11.9 on the host, Ubuntu 24.04 on arm64, `alchemy@2.0.0-beta.88`. Unlike the experiments, this used the real way in: `init`, a separate deploy user, SSH, HTTPS with Caddy's own test certificates, and the real Alchemy CLI.

## Releases (`test/releases.ts`)

| # | Test | Result |
|---|---|---|
| 1 | Ten good releases of A, 20 requests per second to B | Pass. A was away for about 1.1 s. 570 requests to B without an error |
| 2, 3 | Versions that fail, schema changes, power cuts | Pass. The old version returned with its exact data |
| 4 | A undone while B releases, both orders | Pass |
| 5 | Client, `hostd`, Caddy, Docker or the VM killed before and after each step | Pass, 220 of 220 cases. Slowest recovery 4.3 s |
| 5b | Crashes at random moments in 60 releases, three rounds with 98, 107 and 104 crashes | Pass |
| 6 | Deletion, repeated requests, lost volume | Pass |
| 7 | WebSockets on another site | Each drops twice per release; none with `stream_close_delay` |
| 8 | Clock jumps | Pass |
| 9, 9b | Rollback, twice in a row, to a named release, to one that cannot read the data; 18 crashes during a rollback | Pass |
| 10 | Images from Docker Hub by digest, a wrong digest, an unknown registry | Pass |
| 11 | Domains of handwritten sites and wildcards, moving to another domain, a broken Caddyfile | Pass |
| 12 | 15 unsafe or wrong settings | All refused |
| 13 | One app that cannot start at all | The others keep working, and a new release repairs it |
| 14 | Planted secret on the server | Only in root-only files and in the app itself |
| 15 to 17 | A 20-second start, an upgrade of `hostd` during a release, a full disk | Pass |

## Alchemy (`test/alchemy.ts`)

All lock tests from experiment 1b pass on the real `hostd`, including two servers in one stack. New: rollback (above), secrets in plans, output and state, two apps in one stack, and a server that restarts in the middle of a deploy.

## `init` (`test/init.ts`)

It refuses a server without Docker or Caddy (tested on a fresh, empty VM), unknown and changed host keys, and seven unsupported setups, each time without changing a file. A second run changes nothing. It repairs missing parts and keeps the server ID.

## Mistakes these tests found

1. Bun ignores longer time limits on Unix sockets, so waiting more than 10 seconds for a release failed.
2. With a broken Caddyfile, a refused release stayed "undoing" until the file was repaired.
3. `init` accepted a Caddyfile with one site without braces. Our routes would have failed at the first release.
4. `init` checked the Caddyfile only after installing the rest.

**And one mistake in the tests themselves.** A run of random crashes ended with "two versions ran together". They had not. The record of starts and stops came from Docker's own events, and Docker was killed 20 ms after a container ended, before it reported that. systemd's log for the same run shows 105 starts and no overlap. But Docker could forget a *start* in the same way, and that would have hidden a real overlap. The tests now read systemd's log, which does not depend on Docker, and all release tests were run again, without a failure.

One more was found by reading the code: the routes file would have been unreadable for a restarted Caddy.

## Do the tests notice mistakes?

We broke the code on purpose, 15 times. All were caught:

- **Releases:** old version not stopped, snapshot not restored, health not checked, commit ignored after a crash, routes file unreadable for Caddy, handwritten sites not checked, disk space not checked, old secrets kept, downloaded images never removed, an upgrade that does not wait.
- **Alchemy:** plan trusts saved state, lock not checked on changes, unfinished release not awaited, state not encrypted, wall clock used for locks.

Two of these first gave a meaningless result (one mistake crashed the program, another was never installed) and were repeated.

## Limits

- `init` needs root, or `sudo` without a password.
- Renaming an app in the code while keeping its domain fails, because the old one still holds the domain. Remove it in one deploy, add it in the next. Its volume does not move along.

## Not tested

- Real certificates from Let's Encrypt. x86-64 was tested later.
- Newer Alchemy source with this provider. Experiment 1b covered the same lock code there.
- A disk that loses writes it had confirmed.
- Hours or weeks of continuous running.
