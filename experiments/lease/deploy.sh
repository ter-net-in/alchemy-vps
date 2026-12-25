#!/bin/bash
# Installs experiment 1b's server in its VM: one instance, plus a second "server" for the mix-up test.
set -euo pipefail
cd "$(dirname "$0")"
tar --no-xattrs -cf - leased.ts | limactl shell avps2 -- sudo bash -c '
set -e; mkdir -p /opt/leased /var/lib/leased-other; tar -xf - -C /opt/leased --no-same-owner 2>/dev/null
echo vps_other > /var/lib/leased-other/server-id
for n in leased leased-other; do
port=8791; [ $n = leased-other ] && port=8792
cat > /etc/systemd/system/$n.service <<U
[Unit]
StartLimitIntervalSec=0
[Service]
Environment=ROOT=/var/lib/$n PORT=$port
ExecStart=/usr/local/bin/bun /opt/leased/leased.ts
Restart=always
RestartSec=300ms
[Install]
WantedBy=multi-user.target
U
done
systemctl daemon-reload; systemctl enable -q leased leased-other; systemctl restart leased leased-other'
