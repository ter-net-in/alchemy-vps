# Results of experiments 1a and 1b

22 December 2026. Both passed, so `hostd` could be built. They also changed parts of it, listed below.

Tested with Docker 29.10.2, Caddy 2.11.9 (on the host, from its Ubuntu package), Ubuntu 24.04 on arm64, Bun 1.4.4 and `alchemy@2.0.0-beta.88`. Made-up data, local VMs.

## 1a: replacing an app that has a volume

| # | Test | Result |
|---|---|---|
| 1 | Ten good releases of A, 20 requests per second to B | Pass. Every version live, no confirmed write lost, 701 requests to B without an error. A was away for about 1.1 s |
| 2 | Versions that never become healthy | Pass. No visitor reached one. First releases left nothing behind |
| 3 | Schema change, then failure, with power cuts | Pass. The old version returned with its exact data |
| 4 | A undone while B releases, both orders | Pass, also after a power cut |
| 5 | Client, `hostd`, Caddy, Docker or the VM killed before and after each step | Pass, 210 of 210 cases. Slowest recovery 4.4 s |
| 5b | Extra: 106 crashes at random moments in 60 releases | Pass |
| 6 | Deletion, repeated requests, lost volume | Pass |
| 7 | WebSockets on another site | Measured: each one drops **twice per release** and can reconnect within 11 ms |
| 8 | Extra: the clock jumps by hours during a release | Pass, after a fix |

Docker's own event log showed no moment with two versions of one app running (406 container starts in test 5, 146 in 5b).

For a power cut, recovery time counts from when the VM answers SSH again. Booting took about 6 s more.

## 1b: one lock for a whole Alchemy deploy

All 7 planned tests pass, plus two extra ones (five deploys starting together; clock jumps). They were run with the real CLI, on the published beta and on Alchemy's source at `27d03dc`.

## What must change in the design

1. **Restart policy `always`, not `unless-stopped`.** When `dockerd` was killed, Docker 29 left `unless-stopped` containers down. `always` is safe here because the old version is set to `no` before it is stopped.
2. **`init` must make Caddy restart after a crash.** The Ubuntu package's service has `Restart=no`.
3. **A Caddy reload can reset new connections, on every site.** 60 reloads at 1,000 to 3,000 requests per second caused 103 to 227 resets; no reloads caused none. At 20 requests per second that is far below one per release, and 701 requests in test 1 saw none. The Linux setting `net.ipv4.tcp_migrate_req=1` lowered it to about 30. The promise "no errors on other apps" is therefore "almost none" with method A. This is a second reason to test fixed slots with `overlap`. Measure it with `experiments/release/reload-resets.ts`.
4. **`stream_close_delay` stops the WebSocket drops** (0 of 100). It is one setting in the owner's own site, so `init` can suggest it but not add it.
5. **Never use the wall clock for deadlines or leases.** A corrected clock failed a healthy release, and could end a lock early or keep it for hours.
6. **Flush Docker's files to disk** (`sync -f`) after changing a container, before relying on the change. The runner does this. We did not test leaving it out.
7. **Alchemy's read-only mode is not published yet.** The spec said commit `27d03dc` was `beta.88`; it is 18 days newer. With `beta.88` we recognise `plan`, `--dry-run`, `state list` and `state read` from the command line. A wrong guess takes an unneeded lock or refuses a write.
8. **Translate lock errors ourselves.** Alchemy's HTTP client shows only "HTTP 409".

## Do the tests notice mistakes?

We broke the code on purpose. Caught: snapshot not restored, old version not stopped, health not checked, routes from an old list, lease not checked on writes, accepted releases not awaited, lease given to everyone, wall clock used.

## Not tested

- HTTPS and certificates, and Caddy inside a container.
- Pulling images from a registry, builds, and the check for free disk space.
- SSH and the Unix socket. The experiments used a private VM network.
- A disk that loses writes it had confirmed. A VM reset loses memory, not the Mac's disk cache.
- Real Postgres.

Test runs that were wrong and repeated: the first full run could not prove "never two versions" because power cuts damaged the witness log, and one run was invalid because the Mac was overloaded and went to sleep. The table shows the last complete run on the final code.
