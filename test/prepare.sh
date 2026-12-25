#!/bin/bash
# Makes the test VM an ordinary VPS, runs the real `init` on it and adds the test extras.  prepare.sh [lease ms]
# CADDY=container (the default), own or host: see lib.ts.
set -euo pipefail
cd "$(dirname "$0")"; mkdir -p work
VM=${VM:-avps}; IP=${VM_IP:-192.168.64.2} CADDY=${CADDY:-container}
root() { limactl shell "$VM" -- sudo "$@"; }
[ -f work/key ] || ssh-keygen -q -t ed25519 -N "" -C avps-test -f work/key
[ "${KEEP:-}" ] || root bash -s -- "$(cat work/key.pub)" "$CADDY" < plain-vps.sh
root cat /etc/ssh/ssh_host_ed25519_key.pub | awk -v ip="$IP" '{print ip,$1,$2}' > work/known_hosts.$VM
cat work/known_hosts.* > work/known_hosts
tar --no-xattrs -cf - app witness.ts ws-echo.ts | root bash -c 'mkdir -p /opt/avps-test && tar -xf - -C /opt/avps-test --no-same-owner 2>/dev/null'
(cd .. && bun run --silent build >/dev/null && bun bin/alchemy-vps.ts init "deploy@$IP" -i test/work/key --known-hosts test/work/known_hosts --yes $([ "$CADDY" != host ] || echo --host-caddy))
# The owner adds sites of their own to the Caddy that init started.
[ "$CADDY" != own ] || root bash -c '{ cat /root/sites; echo; grep "^import" /etc/caddy/Caddyfile; } > /etc/caddy/new && mv /etc/caddy/new /etc/caddy/Caddyfile && /opt/avps-test/bin/caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile 2>/dev/null'
root bash -s -- "${1:-60000}" < install-extras.sh
