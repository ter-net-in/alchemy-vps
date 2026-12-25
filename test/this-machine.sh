#!/bin/bash
# Lets the tests use the machine they run on as the VPS. Only for a machine that is thrown away: GitHub's runner.
# It cannot be switched off in the middle, so tests with a power loss are not possible here.
set -euo pipefail
[ "${GITHUB_ACTIONS:-}" = true ] || { echo "this deletes all containers; it only runs on GitHub" >&2; exit 1; }
sudo touch /etc/avps-test-vm
# Some of GitHub's machines run a program of their own on this port, which leaves no room for Caddy.
if sudo ss -Hltnp 'sport = :443' | grep .; then echo "::error::port 443 is in use on this machine; run this job again"; exit 1; fi
curl -1sLf https://dl.cloudsmith.io/public/caddy/stable/gpg.key | sudo gpg --batch --yes --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
curl -1sLf https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt | sudo tee /etc/apt/sources.list.d/caddy-stable.list >/dev/null
sudo chmod o+r /usr/share/keyrings/caddy-stable-archive-keyring.gpg /etc/apt/sources.list.d/caddy-stable.list
sudo apt-get update -q >/dev/null; sudo apt-get install -yq caddy >/dev/null
sudo systemctl start ssh

# The tests reach a VM through Lima. Here "the VM" is this machine.
mkdir -p ~/.lima/avps ~/.ssh; chmod 700 ~/.ssh
ssh-keygen -q -t ed25519 -N "" -f ~/.lima/key; cat ~/.lima/key.pub >> ~/.ssh/authorized_keys; chmod 600 ~/.ssh/authorized_keys
printf 'Host lima-avps\n  HostName 127.0.0.1\n  User %s\n  IdentityFile ~/.lima/key\n  StrictHostKeyChecking no\n  UserKnownHostsFile /dev/null\n  LogLevel ERROR\n' "$USER" > ~/.lima/avps/ssh.config
sudo tee /usr/local/bin/limactl >/dev/null <<'L'
#!/bin/bash
[ "$1" = shell ] || { echo 22; exit; }
while [ "$1" != -- ]; do shift; done; shift; exec "$@"
L
sudo chmod +x /usr/local/bin/limactl
ssh -F ~/.lima/avps/ssh.config lima-avps 'sudo uname -a'; docker version --format '{{.Server.Version}}'; caddy version
