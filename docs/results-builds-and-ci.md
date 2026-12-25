# Test results: Dockerfile apps and CI

Written on 23 December 2026. **The laptop and CI take turns deploying the same app, and the fake-secret check passes.**

Everything ran in two local VMs with made-up data, set up as for [the release tests](results-releases.md). The second VM played GitHub's runner. It ran the real workflow file of [the example](../examples/github-actions) with [act](https://github.com/nektos/act), including the real `checkout` and `setup-bun` actions. The real GitHub was not used.

## Builds (`test/source.ts`)

| # | Test | Result |
|---|---|---|
| 1 | Deploy from a Dockerfile, change, go back, build arguments, rollback | Pass. A fresh checkout of the same commit gives an empty plan. Going back to a recent version does not build again |
| 2 | Which files are sent, with a `.dockerignore` full of odd rules | The same files as Docker itself |
| 3 | Files change while the plan waits for approval | Stops, on a first deploy and on an update |
| 4 | Builds that fail in seven ways | The old version stays, and the reason is shown. A second try is a real one |
| 5 | `hostd` killed while building and while sending, power loss, client killed, Docker killed | After the first three, the same deploy goes on by itself within 9 to 16 s. A killed client leaves nothing behind. If Docker is killed, that build fails and the next try works |
| 6 | Builds that use all processors, memory or disk, next to another app | No errors in the other app. Its slowest answer took 22 ms, or 484 ms while a build was filling the disk (730 ms in an earlier run) |
| 7 | Several at once | The same source is built once. Two apps in one stack both arrive |
| 8 | Requests without a lock, with odd names, places and parts | All refused |
| 9 | Planted secret | Not in the output, image, logs, state or files of the build |

`test/context.test.ts` checks the file rules without a server.

## Laptop and CI (`test/ci.ts`)

| # | Test | Result |
|---|---|---|
| 1 | What the CI key can do | It reaches `hostd` and nothing else: no commands, files, ports (both directions), Docker or other keys. `ci remove` also cuts open connections |
| 2 | CI, laptop and CI deploy in turns | Pass. The other side's plan is empty, and the app keeps its data |
| 2 | Both at the same moment | One wins. The other stops and says which workflow run is deploying |
| 2 | Planted app secret, state passphrase and CI key | Found only where they belong: the app's secret in `hostd`'s root-only database. Searched: the output with masking turned off, process lists on all three machines, all system logs, saved state, the image, and `hostd`'s files |
| 3 | The workflow is killed during a build | The build stops, nothing goes live, the next deploy works |

The limit on the key was also checked on OpenSSH 8.9, 9.2, 9.6, 10.0 and 10.2 (`test/sshd-versions.sh`).

## Mistakes these tests found

1. **The CI key could not reach `hostd` at all.** The option that closes the server's ports also closes sockets, which sshd's manual does not say. The key now names `hostd`'s socket as the only thing it may open. That is stricter than planned. `ci add` tries every new key, so an SSH server that behaves differently is noticed at once.
2. The limits for builds did nothing at first, because systemd reads a dash in the name as a nested group.
3. A build step can hide that a program ran out of memory and still "succeed". Such images are now thrown away, together with the cache that a second try would have used.
4. A fresh checkout in another folder showed "1 to update" for the same commit.
5. Two simultaneous deploys of the same source built it twice.
6. Docker ignores `.dockerignore` in files that are sent to it as an archive. We follow the rules ourselves, and test 2 compares the outcome with Docker's.

**And four in the tests.** The first search for secrets in the image could not have found any, because the layers are compressed. Every search now also looks for a word that must be there. And "a cancelled deploy went live" was a deploy that the test had not cancelled.

The other two are about the proof that two versions of an app never run together. It comes from systemd's log.

- A test that changes the clock confused the check, which compared clock times. It now counts from when the machine started.
- One full run reported that releases 128 and 136 ran together. They had not: containerd and Docker both recorded that one ended 0.3 s before the other started. Ubuntu had just updated systemd by itself, and that restarted its log, so the message about the end went elsewhere. A lost message about a *start* could have hidden a real overlap. An interrupted log now fails the test, and the test VMs no longer update themselves. All tests were run again after this.

All release tests were run again on the final code: all passed, with 220 of 220 planned crashes (slowest recovery 4.4 s) and 110 random ones. `init` also ran on a fresh, empty VM.

## Do the tests notice mistakes?

We broke the code on purpose, 13 times. All were caught: a secret printed in CI, a secret written into the image, a CI key that may open any port, one that may run commands, a removed key that stays connected, builds without the lock, no memory limit, a hidden memory failure ignored, a disk that may fill up, changed files sent anyway, secret build arguments allowed, `.env` files sent, and a lost build not sent again.

Three of these were caught by `test/context.test.ts` only.

## Limits

- **The package is not published.** Each project keeps a packed copy in its repository.
- No secrets during a build (for example for private npm packages), and no private registries, also not for base images.
- Docker writes the text of `RUN` steps to the system log, so a secret typed into a Dockerfile ends up there as well as in the image.
- Every build asks the registry for the newest base image. If Docker Hub is unreachable, a changed app cannot be built. Running apps and rollbacks do not need it.
- Images are built on the server, for the server's own processor type.
- A `Dockerfile` that `.dockerignore` leaves out still ends up in `COPY . .`. Docker itself would leave it out.
- Whoever has the CI key can manage every app on the server.

## Not tested

- The real GitHub: its runners, environments, approvals and `gh` commands that `ci add` prints.
- Real certificates. x86-64 was tested later.
- Podman, or a Docker without its default builder.
