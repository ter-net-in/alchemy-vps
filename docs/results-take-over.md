# Test results: taking over a site

Written on 24 December 2026. **A complete move of an existing website passes, and so does the way back.**

Everything ran in two local VMs with made-up data, set up as for [the release tests](results-releases.md).

## The rehearsal

A small website with SQLite, sign-in and email, first deployed the way many sites are: a deploy script behind an SSH key, Docker Compose, and a handwritten Caddy block. It was filled with made-up people and had two database files. Mail went to a folder, and outgoing mail ports were blocked and counted. The code of that website is private, so this test is not in the repository. `test/takeover.ts` below covers the same steps with a test app.

| Step | Result |
|---|---|
| `init` next to the running site | No failed request, and no answer took longer than usual |
| `take-over` | Shows the container, its data, the **names** of its settings and the Caddy block. The site stays up. A deploy before this step is refused |
| A first try that fails | The old container is back after 1.2 s of maintenance page. All rows are the same |
| **The move** | 1.2 s of maintenance page. All rows of all tables in both database files are the same. Everybody stays signed in, sees the same page, and old links work |
| A failed release after the move | Undone. All rows are the same |
| Second release, from CI | Pass, including the website's own checks. The laptop's plan is empty afterwards |
| Rollback, and forward again | Pass |
| The server restarts | The site comes back by itself. The old container does not, and its data is unchanged |
| All the way back with `--undo` | The old container is live with the new data, and the Caddyfile is as it was |
| The move once more, then `--finish` | Pass |
| Mail and secrets | No attempt to send mail. No secret or private link in the system logs |

## Take-over (`test/takeover.ts`)

| # | Test | Result |
|---|---|---|
| 1 | 23 sites and situations that it must refuse | All refused, and nothing changed |
| 2 | Hand over and undo, with visitors | Nobody noticed. The Caddyfile comes back exactly, in all ways of writing a block that we tried. Killed at 25 moments, it can simply be run again |
| 3 | The move, a reboot, a new release, a failed one, a rollback, `--finish` | No confirmed write lost. The copy is compared file by file. The old volume does not change |
| 4 | Moves that fail in four ways | The old container comes back every time |
| 5 | Going back, with the new data or with the old | Pass. If the old version does not start, ours stays |
| 6 | A crash before and after every step, in both directions: `hostd`, Caddy, Docker, power | 168 of 168. Slowest recovery 4.0 s. In 6 of them the old container had to be started by hand, see the limits below |
| 7 | Crashes at random moments, up to three per move | 250 rounds with 427 crashes. No confirmed write lost, and always the right version live. In 14 rounds the old container had to be started by hand, see the limits below |

## Mistakes these tests found

1. **A deploy could wait forever.** When the connection to the server ended in certain ways, Bun did not report it as an error, and there was no time limit. Every request now ends, and is repeated where that is safe. `test/connection.ts` tries 20 ways a request can end, on Bun and on Node.
2. An interrupted `take-over` could not be repeated.
3. If Docker crashed just after a failed move, the old container stayed down.
4. Our containers did not always receive the signal to stop, so some were killed after a delay. They now start through Docker's small `init` program.
5. The list of settings also showed some that belong to the image.

**And in the tests.** The first run of test 7 failed: the old site was down. The log was too thin to prove why. The likely cause is the limit about Docker below, which test 6 already took into account. The test now records what `hostd` was doing when Docker crashed, and only accepts an old site that is down when we were not moving it. All 250 rounds above ran after that. Several other checks proved less than they seemed to, and were repaired: one watched the site while it was itself standing still, one counted blocked mail after a restart had removed the counter, and one did not notice files missing from the copy.

## Do the tests notice mistakes?

We broke the new code on purpose, 16 times. The first time, 14 were caught or turned out to be harmless, and 2 were missed: an incomplete copy, and a Caddy block cut off in the wrong place. After improving the tests, all 16 are caught.

All earlier tests were run again on the final code, and all passed, with another 220 planned and 100 random crashes.

## Limits

- **If Docker itself crashes**, version 29 leaves containers with `unless-stopped` down. That is how your handwritten sites behave today, with or without us. If Docker crashes while we are moving a site, we start the old container again. At other moments we leave it alone, and the owner has to start it. Apps that we run come back by themselves.
- After a failed deploy, Alchemy plans "1 to update", even for the code that is live. Deploying that changes nothing on the server.
- `take-over` handles a site that passes everything to one container. Others are refused, for example with several names in one block, or folders of the server inside the container.
- Other things in the Caddy block, such as `encode`, do not move along. `take-over` lists them.
- The old container and its data are never deleted for you. `--finish` prints the commands.

## Not tested

- Cloudflare in front of the site, and real certificates.
- The real GitHub. x86-64 was tested later.
