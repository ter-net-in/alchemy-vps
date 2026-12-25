#!/bin/bash
# Runs a command while it has a test VM for itself. Waits until one is free.
#   test/with-vm.sh bash -c 'bash test/prepare.sh 3600000 && bun test/releases.ts 1 2'
#   ONLY=avps2 test/with-vm.sh ...     waits for that one
#   AVPS_VMS="avps=<address> avps2=<address>" test/with-vm.sh ...     your own VMs
# The command gets VM and VM_IP. Every run of the tests on a shared machine must go through this.
set -uo pipefail
cd "$(dirname "$0")/.."
LOCKS=${AVPS_VM_LOCKS:-$HOME/.cache/alchemy-vps-vms}; mkdir -p "$LOCKS"
read -ra VMS <<< "${AVPS_VMS:-avps=192.168.64.2 avps2=192.168.64.3 avps3=192.168.64.4}"
mine=
trap '[ -z "$mine" ] || rm -rf "$mine"' EXIT
trap 'exit 130' INT TERM
told=
while [ -z "$mine" ]; do
  for entry in "${VMS[@]}"; do
    vm=${entry%%=*}; lock=$LOCKS/$vm
    [ -z "${ONLY:-}" ] || [ "$ONLY" = "$vm" ] || continue
    # Its owner is gone. Moved away first, so that two that notice this do not remove each other's new lock.
    if [ -s "$lock/pid" ] && ! kill -0 "$(cat "$lock/pid")" 2>/dev/null; then mv "$lock" "$lock.gone.$$" 2>/dev/null && rm -rf "$lock.gone.$$"; fi
    if mkdir "$lock" 2>/dev/null; then
      echo $$ > "$lock/pid"; echo "$PWD: $*" | cut -c1-200 > "$lock/what"
      mine=$lock; export VM=$vm VM_IP=${entry#*=}; break
    fi
  done
  [ -n "$mine" ] && break
  [ "$told" ] || { echo "waiting for a test VM:" >&2; cat "$LOCKS"/*/what >&2 2>/dev/null; told=yes; }
  sleep 5
done
echo "using $VM" >&2
"$@"
