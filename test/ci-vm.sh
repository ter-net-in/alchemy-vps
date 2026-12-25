#!/bin/bash
# Turns the second test VM into a stand-in for GitHub's runner: Node and act, which runs workflows locally.
set -euo pipefail
[ -f /etc/avps-test-vm ] || { echo "this is not the test VM" >&2; exit 1; }
get() { # url sha256
  local dir; dir=$(mktemp -d)
  curl -fsSL --retry 3 -o "$dir/file" "$1"
  echo "$2  $dir/file" | sha256sum -c --quiet
  echo "$dir/file"
}
command -v xz >/dev/null || apt-get install -qy xz-utils >/dev/null
[ -x /usr/local/bin/node ] || tar -xJf "$(get https://nodejs.org/dist/v24.24.0/node-v24.24.0-linux-arm64.tar.xz 1d72b6c0f94bed300f455af7a57c373b1b899cf6768c51176b336a200db5de31)" -C /usr/local --strip-components=1 --no-same-owner node-v24.24.0-linux-arm64/bin/node
[ -x /usr/local/bin/act ] || tar -xzf "$(get https://github.com/nektos/act/releases/download/v0.2.99/act_Linux_arm64.tar.gz e7544abd0d74a06fd63a158a45c0f935c54a3f8759bf4c615034b1eb66d3a950)" -C /usr/local/bin --no-same-owner act
id runner >/dev/null 2>&1 || useradd -m -s /bin/bash runner
node --version; act --version
