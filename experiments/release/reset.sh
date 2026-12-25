#!/bin/bash
# Removes everything the experiment made in the VM. Test VM only.
systemctl stop avps-hostd avps-witness
docker ps -aq --filter label=avps.app | xargs -r docker rm -f >/dev/null
docker volume ls -q --filter label=avps.app | xargs -r docker volume rm -f >/dev/null
rm -rf /var/lib/avps /var/lib/avps-witness.jsonl
date +%s.%N > /var/lib/avps-reset-at
echo "# empty" > /etc/caddy/avps/managed.caddy
systemctl reload-or-restart caddy
systemctl start avps-witness avps-hostd
