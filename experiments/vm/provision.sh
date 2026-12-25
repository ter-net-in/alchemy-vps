#!/bin/bash
# Turns a fresh Ubuntu 24.04 VM into the experiments' "VPS": Docker, Caddy on the host, Bun.
set -euxo pipefail
export DEBIAN_FRONTEND=noninteractive
apt-get update -q
apt-get install -yq ca-certificates curl gnupg unzip debian-keyring debian-archive-keyring apt-transport-https sqlite3
install -m 0755 -d /etc/apt/keyrings
curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu noble stable" > /etc/apt/sources.list.d/docker.list
curl -1sLf https://dl.cloudsmith.io/public/caddy/stable/gpg.key | gpg --batch --yes --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
curl -1sLf https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt > /etc/apt/sources.list.d/caddy-stable.list
chmod o+r /usr/share/keyrings/caddy-stable-archive-keyring.gpg /etc/apt/sources.list.d/caddy-stable.list
apt-get update -q
apt-get install -yq docker-ce docker-ce-cli containerd.io docker-buildx-plugin caddy
BUN=1.4.4
curl -fsSL -o /tmp/bun.zip "https://github.com/oven-sh/bun/releases/download/bun-v$BUN/bun-linux-aarch64.zip"
curl -fsSL "https://github.com/oven-sh/bun/releases/download/bun-v$BUN/SHASUMS256.txt" | grep ' bun-linux-aarch64.zip$' | sed 's# .*#  /tmp/bun.zip#' | sha256sum -c -
unzip -oq /tmp/bun.zip -d /tmp && install -m 0755 /tmp/bun-linux-aarch64/bun /usr/local/bin/bun
sync
docker version --format '{{.Server.Version}}'; caddy version; bun --version; docker info --format '{{.Driver}} {{.CgroupVersion}}'
