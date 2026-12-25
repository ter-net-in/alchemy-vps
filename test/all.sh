#!/bin/bash
# Everything, on freshly reset test VMs.  all.sh <second VM's address>  (about two hours)
# CADDY=own or CADDY=host: the same with Caddy in another place; see lib.ts.
# On x86-64: .github/workflows/x86-64.yml.
set -uo pipefail
cd "$(dirname "$0")/.."; mkdir -p test/results
first() { # a failure in one group does not skip the next
  local r=0
  bash test/prepare.sh 3600000 >/dev/null && bun test/releases.ts || r=1
  bash test/prepare.sh 3600000 >/dev/null && bun test/logs.ts || r=1
  bash test/database-series.sh || r=1
  bash test/prepare.sh 3600000 >/dev/null && bun test/jobs.ts || r=1
  bash test/prepare.sh 3600000 >/dev/null && bun test/networks.ts || r=1
  bash test/prepare.sh 60000 >/dev/null && bun test/source.ts || r=1
  bash test/prepare.sh 3600000 >/dev/null && bun test/domains.ts || r=1
  bash test/prepare.sh 3600000 >/dev/null && bun test/static-sites.ts || r=1
  bash test/prepare.sh 3600000 >/dev/null && bun test/takeover.ts || r=1
  bash test/prepare.sh 3600000 >/dev/null && bun test/grants.ts || r=1
  return $r
}
second() {
  export VM=avps2 VM_IP=$1; local r=0
  bash test/prepare.sh 6000 >/dev/null && bun test/init.ts || r=1
  bash test/prepare.sh 6000 >/dev/null && bun test/alchemy.ts || r=1
  bash test/prepare.sh 60000 >/dev/null && bun test/upgrade.ts || r=1
  bash test/prepare.sh 60000 >/dev/null && bun test/stack-names.ts || r=1
  return $r
}
both() { # tests that need both VMs: one is GitHub's runner, or the second server
  local r=0
  limactl shell avps2 -- sudo bash -s < test/ci-vm.sh >/dev/null && bash test/prepare.sh 60000 >/dev/null && bun test/ci.ts || r=1
  bash test/prepare.sh 6000 >/dev/null
  local id; id=$(limactl shell avps -- sudo cat /etc/avps/config.json | grep -o 'vps_[0-9a-f]*')
  VM=avps2 VM_IP=$1 bash test/prepare.sh 6000 >/dev/null && VM=avps2 VM_IP=$1 OTHER_VM=avps OTHER_IP=192.168.64.2 OTHER_SERVER_ID=$id bun test/alchemy.ts 7 || r=1
  return $r
}
bun test test/context.test.ts test/database-versions.test.ts test/static-context.test.ts test/project.test.ts test/schedule.test.ts test/versions.test.ts test/updates.test.ts test/grants.test.ts test/build-source.test.ts || exit 1
# Fresh OS images, one at a time, before the ordinary VMs.
if [ "${CADDY:-container}" = container ]; then bash test/blank.sh || exit 1; fi
bun ./test/connection.ts || exit 1
bun build ./test/connection.ts --target=node --outfile=./test/work/connection.mjs >/dev/null && node test/work/connection.mjs || exit 1
first > test/results/releases.log 2>&1 & a=$!
second "$1" > test/results/alchemy.log 2>&1 & b=$!
wait $a; ra=$?; wait $b; rb=$?
both "$1" > test/results/both.log 2>&1; rc=$?
grep -hE "^(PASS|FAIL)" test/results/{releases,alchemy,both}.log | cut -c1-160
exit $((ra + rb + rc))
