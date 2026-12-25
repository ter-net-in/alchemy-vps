#!/bin/bash
# Needs a new OS. Never adopt an existing VM, even one with the same name.
set -euo pipefail
cd "$(dirname "$0")/.."
bun run --silent build
mkdir -p test/work
blank() (
  export VM=$1
  limactl create -y --name="$VM" --plain --cpus=1 --memory=1 --disk=6 --vm-type=vz --network vzNAT "template:$2"
  trap 'limactl delete -f "$VM"' EXIT
  limactl start -y "$VM"
  VM_IP=$(limactl shell "$VM" -- ip -o -4 addr show dev lima0 | awk '{print $4}' | cut -d/ -f1)
  [ -n "$VM_IP" ]
  export VM_IP
  limactl shell "$VM" -- sudo touch /etc/avps-test-blank
  bun test/blank.ts
)
case "${1:-both}" in
  ubuntu) blank avps-blank ubuntu-24.04 ;;
  debian) blank avps-blank-debian debian-13 ;;
  both) blank avps-blank ubuntu-24.04; blank avps-blank-debian debian-13 ;;
  *) exit 2 ;;
esac
