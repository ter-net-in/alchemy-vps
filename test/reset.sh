#!/bin/bash
# Removes all apps and hostd data from the test VM. hostd itself stays installed.
set -euo pipefail
[ -f /etc/avps-test-vm ] || { echo "this is not the test VM" >&2; exit 1; }
systemctl kill -s KILL avps-hostd 2>/dev/null || true
systemctl stop avps-hostd avps-witness
docker ps -aq --filter label=avps.app | xargs -r docker rm -f >/dev/null
docker ps -aq --filter label=avps.database | xargs -r docker rm -f >/dev/null
docker ps -aq --filter label=avps.image | xargs -r docker rm -f >/dev/null
docker volume ls -q --filter label=avps.database | xargs -r docker volume rm -f >/dev/null
docker network ls -q --filter label=avps.database | xargs -r docker network rm >/dev/null
docker volume ls -q --filter label=avps.app | xargs -r docker volume rm -f >/dev/null
docker network ls -q --filter label=avps.app | xargs -r docker network rm >/dev/null
docker network ls -q --filter label=avps.network | xargs -r docker network rm >/dev/null
docker images --filter reference=avps-keep --filter reference=avps-build --format '{{.Repository}}:{{.Tag}}' | xargs -r docker rmi >/dev/null
rm -rf /var/lib/avps /var/lib/avps-witness.jsonl
install -d -m 0700 /var/lib/avps
date +%s.%N > /var/lib/avps-reset-at
# For the witness: since the machine started, because tests change the clock.
echo "$(cat /proc/sys/kernel/random/boot_id) $(python3 -c 'import time; print(time.monotonic())')" > /var/lib/avps-reset-uptime
rm -rf /etc/caddy/avps/site-*
rm -f /etc/caddy/avps/*
echo "# empty" | install -m 0644 /dev/stdin /etc/caddy/avps/managed.caddy
systemctl reset-failed caddy 2>/dev/null || true
systemctl reload-or-restart caddy
systemctl start avps-witness avps-hostd
