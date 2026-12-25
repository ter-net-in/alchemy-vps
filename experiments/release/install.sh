#!/bin/bash
# Installs experiment 1a in the VM. Expects this folder's files in /opt/avps.
set -euo pipefail
cd /opt/avps
mkdir -p /etc/caddy/avps /var/lib/avps
[ -f /etc/caddy/avps/managed.caddy ] || echo "# empty" > /etc/caddy/avps/managed.caddy
cat > /etc/caddy/Caddyfile <<'C'
# The owner's own, handwritten sites
http://ws.test {
	reverse_proxy 127.0.0.1:24000
}
http://plain.test {
	respond "handwritten site"
}
import /etc/caddy/avps/*.caddy
C
unit() { cat > "/etc/systemd/system/$1.service"; }
unit avps-hostd <<'U'
[Unit]
After=docker.service caddy.service
Wants=docker.service caddy.service
StartLimitIntervalSec=0
[Service]
ExecStart=/usr/local/bin/bun /opt/avps/hostd.ts
Restart=always
RestartSec=200ms
[Install]
WantedBy=multi-user.target
U
unit avps-witness <<'U'
[Unit]
After=docker.service
StartLimitIntervalSec=0
[Service]
ExecStart=/usr/local/bin/bun /opt/avps/witness.ts
Restart=always
RestartSec=200ms
[Install]
WantedBy=multi-user.target
U
unit ws-echo <<'U'
[Service]
ExecStart=/usr/local/bin/bun /opt/avps/ws-echo.ts
Restart=always
[Install]
WantedBy=multi-user.target
U
# Ubuntu's Caddy package does not restart a crashed Caddy. `init` will have to add this.
mkdir -p /etc/systemd/system/caddy.service.d /etc/systemd/system/docker.service.d
printf '[Unit]\nStartLimitIntervalSec=0\n[Service]\nRestart=always\nRestartSec=500ms\n' > /etc/systemd/system/caddy.service.d/avps.conf
printf '[Unit]\nStartLimitIntervalSec=0\n' > /etc/systemd/system/docker.service.d/avps.conf
systemctl daemon-reload
systemctl enable -q avps-hostd avps-witness ws-echo caddy docker
systemctl restart caddy ws-echo avps-witness avps-hostd
sync
