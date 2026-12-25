#!/bin/bash
# Copies experiment 1a into the VM and installs it.
set -euo pipefail
cd "$(dirname "$0")"
tar --no-xattrs -cf - app hostd.ts witness.ts ws-echo.ts install.sh reset.sh | limactl shell avps -- sudo bash -c 'mkdir -p /opt/avps && tar -xf - -C /opt/avps --no-same-owner 2>/dev/null && bash /opt/avps/install.sh'
