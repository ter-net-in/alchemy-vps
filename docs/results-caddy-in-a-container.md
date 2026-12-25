# Test results: Caddy in a container, and x86-64

Written on 24 December 2026. `alchemy-vps` can use a Caddy that already runs in a Docker container. Everything here ran in test machines with made-up data.

## What is supported

| | |
|---|---|
| Network | The container uses the server's network (`network_mode: host`). One with its own network is still refused |
| Caddyfile | A file on the server, mounted at `/etc/caddy/Caddyfile`, by itself or as part of a folder |
| Our routes | The folder `/etc/caddy/avps`, mounted at the same place |
| Restart | `restart: always` is advised. With `unless-stopped`, a crash of Docker itself leaves Caddy down |

`init` does not edit a Compose file. When the folder is missing, it stops and prints the lines to add:

```yaml
    restart: always   # comes back after a crash of Docker, too
    volumes:
      - /etc/caddy/avps:/etc/caddy/avps:ro   # next to the ones that are there
```

After `docker compose up -d caddy`, run `init` again. That restart is the only moment that all sites of this Caddy notice. In the rehearsal it took 0.2 to 0.3 seconds.

## What is different in a container

- **The Caddyfile is changed in place.** A container does not notice when a new file takes the place of a file that is mounted by itself: it keeps the old one. So we write into the same file. A crash in the middle could leave it half written. A note next to the file says what it was and what it becomes, and running `take-over` again finishes the change. If somebody edited the file in between, it stops instead.
- **Other programs can make that mistake too.** `init` and `take-over` compare the file on the server with the one Caddy sees, and stop when they differ.
- **Docker waits longer after each crash** of a container, up to a minute. A release that needs Caddy at that moment fails, and the old version stays.

## The rehearsal with this setup

[The same move](results-take-over.md#the-rehearsal), with Caddy from a Compose file with a single mounted Caddyfile, `encode` in the site's block, and another program that leaves 1.3 GB of memory. The images were built without Docker's cache.

| Step | Result |
|---|---|
| `init`, first time | Refused, with the lines to add |
| Caddy starts again with the new folder | 0.2 to 0.3 s without an answer |
| `init` again | No failed request |
| The move | 1.2 s of maintenance page. All rows are the same, everybody stays signed in |
| A failed move, a failed release, CI, rollback, a reboot, the way back | Pass, as [before](results-take-over.md) |

## The other tests, with Caddy in a container

| Test | Result |
|---|---|
| Setups that `init` refuses | 13, and nothing changed |
| `take-over`: refusals, handing over and back, moving, failing, going back | Pass, including a Caddyfile that was cut off at 8 places |
| Crashes during a move or the way back | 168 of 168 planned ones, and 50 rounds with 94 random ones |
| Releases, and crashes during a release | 220 of 220 planned ones, and 60 rounds with 106 random ones |

## x86-64

The test VMs are arm64. The same tests also run on GitHub's x86-64 machines (`.github/workflows/x86-64.yml`), for both kinds of Caddy. They only run by hand or for the branch `x86-64`, because one run uses about 50 minutes of Actions time. Tests with a power loss are left out there, since they would switch off the machine that runs them.

All of them pass, including 176 of 176 planned crashes for each kind of Caddy. One earlier run failed on a machine where GitHub runs a program of its own on port 443, so Caddy could not start. The job now says that at once; run it again to get another machine.

## Mistakes these tests found

1. `init` stopped halfway without an error: a command inside the container read the rest of our own script as its input. The check at the end noticed.
2. `take-over --undo` could not go on after a crash in the middle of its change to the Caddyfile.
3. A release failed when Caddy's container was just starting again. It now waits up to 15 seconds.
4. `hostd` would have started a second Caddy on a server that has the Caddy package installed but does not use it.

We broke the new code on purpose, 13 times. One was missed at first: `init` that puts the Caddyfile back in a way that the container does not see. After adding a test for that, all 13 are caught.

## Limits

- Everything from [taking over a site](results-take-over.md#limits), such as `encode`, which does not move along.
- **Another program that writes the whole Caddyfile** can remove our import line. New releases then stop and say so. But as soon as Caddy reloads that file, every app that we run is unreachable until the line is back.
- `take-over` keeps its safety copies next to the Caddyfile, in the owner's folder.
