#!/bin/bash
# Test VM only, after `alchemy-vps init`: a witness, a WebSocket site, and crash injection in hostd.
set -euo pipefail
[ -f /etc/avps-test-vm ] || { echo "this is not the test VM" >&2; exit 1; }
unit() { cat > "/etc/systemd/system/$1.service"; }
BUN=$(ls /opt/avps/bun-*)
unit avps-witness <<U
[Unit]
Before=docker.service
StartLimitIntervalSec=0
[Service]
ExecStart=$BUN /opt/avps-test/witness.ts
Restart=always
RestartSec=200ms
[Install]
WantedBy=multi-user.target
U
unit ws-echo <<U
[Service]
ExecStart=$BUN /opt/avps-test/ws-echo.ts
Restart=always
[Install]
WantedBy=multi-user.target
U
mkdir -p /etc/systemd/system/avps-hostd.service.d
printf '[Service]\nEnvironment=AVPS_TESTING=1 AVPS_LEASE_MS=%s\n' "${1:-60000}" > /etc/systemd/system/avps-hostd.service.d/testing.conf
# The tests kill Docker far more often than systemd's limit of three restarts a minute.
mkdir -p /etc/systemd/system/docker.service.d
printf '[Unit]\nStartLimitIntervalSec=0\n' > /etc/systemd/system/docker.service.d/testing.conf
systemctl daemon-reload
systemctl enable -q avps-witness ws-echo
systemctl restart ws-echo avps-witness avps-hostd
sync
