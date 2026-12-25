# Runs as root over a new, public-key-only connection, before asking and again under the lock.
set -euo pipefail
export LC_ALL=C
die() { echo "$*" >&2; exit 1; }
busy() { die "This server is not empty ($*). Use a fresh server for --blank."; }
state=/etc/avps-blank
drop=/etc/ssh/sshd_config.d/00-avps.conf
unit=/etc/systemd/system/avps-firewall.service
[ "$(id -u)" = 0 ] || die "Sign in as root with a public key."
. /etc/os-release
case "$ID:$VERSION_ID:$VERSION_CODENAME" in
  ubuntu:24.04:noble|debian:13:trixie) ;;
  *) die "Use Ubuntu 24.04 or Debian 13 for --blank." ;;
esac
arch=$(dpkg --print-architecture)
case "$arch:$(uname -m)" in
  arm64:aarch64|amd64:x86_64) ;;
  *) die "Use an arm64 or x86-64 server." ;;
esac
[ -d /run/systemd/system ] && systemctl is-active --quiet ssh.service || die "This needs OpenSSH running as ssh.service on systemd."
read -r client source localIP port <<< "$SSH_CONNECTION"
[[ "$port" =~ ^[1-9][0-9]{0,4}$ ]] && (( port <= 65535 )) || die "Could not tell which port SSH uses."
case "$port" in 80|443|2019|2020) die "SSH uses a port that Caddy needs." ;; esac

# Match the login, not just a public key found on the laptop, or the first key on the server.
fingerprint=$(journalctl -b _UID=0 -t sshd -t sshd-session -n 100 --no-pager -o cat |
  awk -v ip="$client" -v port="$source" '$1=="Accepted" && $2=="publickey" && $4=="root" && $6==ip && $8==port && $9=="ssh2:" {key=$11} END {print key}')
[[ "$fingerprint" =~ ^SHA256:[A-Za-z0-9+/]{43}$ ]] || die "OpenSSH did not record the root login key in the system journal. Use a public key and the usual SSH logging."
key=
while read -r kind data rest || [ -n "$kind" ]; do
  case "$kind" in ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp*|sk-ssh-ed25519@openssh.com|sk-ecdsa-sha2-nistp256@openssh.com) ;; *) continue ;; esac
  actual=$(ssh-keygen -E sha256 -lf - <<< "$kind $data" 2>/dev/null | awk '{print $2}') || continue
  if [ "$actual" = "$fingerprint" ]; then key="$kind $data"; break; fi
done < /root/.ssh/authorized_keys
[ -n "$key" ] || die "The login key needs a plain line without options in /root/.ssh/authorized_keys. No restrictions will be stripped."
identity="$ID $VERSION_ID $arch $port $fingerprint"
absent() { local f; for f; do [ ! -e "$f" ] && [ ! -L "$f" ] || busy "$f"; done; }
empty() {
  local f
  for f; do
    [ ! -L "$f" ] || busy "$f"
    [ ! -e "$f" ] || { [ -d "$f" ] && [ -z "$(find "$f" -mindepth 1 -print -quit)" ]; } || busy "$f"
  done
}
if [ -e "$state" ] || [ -L "$state" ]; then
  [ "$(stat -c %u:%a "$state")" = 0:700 ] && [ -f "$state/identity" ] || busy "$state"
  # Once everything is done, the owner may move SSH to another port or use another key.
  [ -e "$state/done" ] || [ "$(cat "$state/identity")" = "$identity" ] || die "Resume --blank with the original root key, system and SSH port."
fi

check() {
  [ ! -e "$state/done" ] || return 0
  [ ! -L /home ] || busy /home
  shopt -s nullglob dotglob
  local h f
  for h in /root /home/*; do
    [ -d "$h" ] && [ ! -L "$h" ] || busy "$h"
    if [ "$h" = /home/deploy ]; then [ -e "$state/user" ] || busy "$h"; fi
    # Whoever looks around after a break leaves a history of commands. That must not stop the retry.
    [ ! -e "$state/identity" ] || continue
    for f in "$h"/* "$h"/.ssh/* "$h"/.cache/*; do
      [ ! -L "$f" ] || busy "$h"
      case "${f#"$h"/}" in
        .bash_logout|.bashrc|.profile|.ssh/authorized_keys|.cache/motd.legal-displayed|\
        .bash_history|.lesshst|.viminfo|.sudo_as_admin_successful|.ssh/known_hosts|.ssh/known_hosts.old) [ -f "$f" ] || busy "$h" ;;
        .ssh|.cache) [ -d "$f" ] || busy "$h" ;;
        *) busy "data in $h" ;;
      esac
    done
  done
  empty /srv /var/www /data /var/mail /media /var/lib/mysql /var/lib/postgresql /var/lib/redis /var/lib/containers /var/lib/lxc /var/lib/kubelet
  # A cloud image may still have its read-only provisioning disk mounted.
  for f in /mnt/*; do findmnt -rn --mountpoint "$f" -t iso9660 -O ro >/dev/null || busy "data in /mnt"; done
  for f in nginx apache2 httpd caddy lighttpd haproxy traefik podman; do
    if command -v "$f" >/dev/null || { [ -e "/etc/$f" ] && [ "$f" != caddy ]; }; then busy "$f"; fi
  done
  for f in /opt/*; do
    [ "$f" != /opt/digitalocean ] || continue # the monitoring that this provider installs on every server
    if [ "$f" = /opt/containerd ] && [ -e "$state/docker" ]; then continue; fi
    if [ "$f" = /opt/avps ] && [ -e "$state/init" ]; then continue; fi
    busy "data in /opt"
  done
  if [ ! -e "$state/init" ]; then
    absent /etc/caddy /etc/avps /var/lib/avps /etc/systemd/system/avps-hostd.service
    getent group avps >/dev/null && busy "the avps group"
    sockets=$(ss -H -ltnp)
    if grep -Ev '"sshd"|"systemd-resolve"|^[[:space:]]*$' <<< "$sockets" >/dev/null; then busy "a listening TCP service"; fi
    # A VPN inside the kernel has a socket without a program. Our firewall would cut it off.
    sockets=$(ss -H -lunp)
    if grep -Ev '\(\("(systemd-(resolve|network|timesyn).*|chronyd|ntpd|dhclient|dhcpcd)"|^[[:space:]]*$' <<< "$sockets" >/dev/null; then busy "a listening UDP service, such as a VPN"; fi
  fi
  if [ ! -e "$state/user" ]; then
    if id deploy >/dev/null 2>&1 || getent group deploy >/dev/null; then busy "a deploy account"; fi
  fi
  if [ ! -e "$state/docker" ]; then
    if command -v docker >/dev/null || command -v containerd >/dev/null; then busy "Docker or containerd"; fi
    absent /var/lib/docker /var/lib/containerd /etc/docker /etc/containerd /run/docker.sock /etc/apt/sources.list.d/docker.{list,sources} /etc/apt/keyrings/docker.asc
  elif command -v docker >/dev/null && systemctl is-active -q docker; then
    local names
    names=$(docker ps -a --format '{{.Names}}')
    if [ -n "$names" ]; then
      [ -e "$state/init" ] && [ "$names" = avps-caddy ] && [ -n "$(docker inspect -f '{{index .Config.Labels "avps.caddy"}}' avps-caddy)" ] || busy "other containers"
    fi
  fi
  if [ ! -e "$state/identity" ]; then
    absent "$drop" "$unit" /etc/apt/apt.conf.d/52avps /etc/systemd/journald.conf.d/60-avps.conf /swap.avps
    [ -z "$(dpkg --audit)" ] || busy "unfinished package changes"
    # The forwarding rules recognise Docker's bridges by these names.
    if ip -o link show | grep -E '^[0-9]+: (docker0:|br-)' >/dev/null; then busy "an existing bridge"; fi
    if grep -qs '^ENABLED=yes' /etc/ufw/ufw.conf || systemctl is-enabled -q nftables 2>/dev/null; then busy "an existing firewall"; fi
    for f in nft iptables-save ip6tables-save; do
      command -v "$f" >/dev/null || continue
      if [ "$f" = nft ]; then rules=$(nft list ruleset); else rules=$("$f"); fi
      [ -z "$rules" ] || busy "existing firewall rules"
    done
    if grep -Eiq '^[[:space:]]*Match[[:space:]]' /etc/ssh/sshd_config /etc/ssh/sshd_config.d/*.conf; then busy "custom SSH Match rules"; fi
    sshd -t
  fi
}
check
