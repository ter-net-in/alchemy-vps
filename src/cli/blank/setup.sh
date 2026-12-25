# Each marker records intent before a change. The directory is private to root.
mark() { touch "$state/$1"; sync -f "$state"; }
write() {
  local temp
  temp=$(mktemp "$1.XXXXXXXX")
  cat > "$temp"
  chmod "${2:-0644}" "$temp"
  mv -T "$temp" "$1"
}

account() {
  if [ ! -e "$state/identity" ]; then
    start=$(mktemp -d /etc/.avps-blank.XXXXXXXX)
    echo "$identity" > "$start/identity"
    mv -T "$start" "$state"
  fi
  mark user
  if ! id deploy >/dev/null 2>&1; then
    getent group deploy >/dev/null || groupadd deploy
    useradd -g deploy -m -c 'alchemy-vps deploy' -s /bin/bash deploy
  fi
  [ "$(getent passwd deploy | cut -d: -f5-7)" = 'alchemy-vps deploy:/home/deploy:/bin/bash' ] || busy "another deploy account"
  [ "$(id -gn deploy)" = deploy ] && [ "$(id -u deploy)" != 0 ] || busy "an unexpected deploy user"
  for g in $(id -Gn deploy); do case "$g" in deploy|avps) ;; *) busy "deploy belongs to another group" ;; esac; done
  if command -v sudo >/dev/null && sudo -n -l -U deploy 2>&1 | grep "may run the following" >/dev/null; then busy "deploy has sudo access"; fi
  if [ ! -d /home/deploy ]; then install -d -m 0750 -o deploy -g deploy /home/deploy; fi
  # The home belongs to deploy. Even a link put there between two runs cannot make root write through it.
  runuser -u deploy -- bash -ec '
    cd /home/deploy
    umask 077
    mkdir -p .ssh
    file=.ssh/authorized_keys
    if [ -e "$file" ]; then
      cmp -s - "$file" || { echo "The deploy key changed. Check the account before resuming." >&2; exit 1; }
    else
      cat > .ssh/.avps-key && mv -T .ssh/.avps-key "$file"
    fi
  ' <<< "$key"
}

export DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=l
apt() { apt-get --no-remove -o DPkg::Lock::Timeout=120 -o Acquire::Retries=3 -o APT::Update::Error-Mode=any -qy "$@"; }
# A cut can leave a package unpacked before its dependencies have been unpacked.
resumeApt() { dpkg --configure -a || apt --fix-broken install; }
packages() {
  [ ! -e "$state/packages" ] || return 0
  if [ -e "$state/apt" ]; then resumeApt; fi
  mark apt
  apt update
  apt install --no-install-recommends ca-certificates curl iptables unattended-upgrades
  mark packages
}

dockerPackages() {
  [ ! -e "$state/installed" ] || return 0
  if [ -e "$state/docker" ]; then resumeApt; fi
  mark docker
  url="https://download.docker.com/linux/$ID"
  curl -fsSL --retry 3 "$url/gpg" -o "$state/docker.asc"
  # Pin the complete keyring, not just its first key: 9DC8 5822 9FC7 DD38 854A E2D8 8D81 803C 0EBF CD88.
  echo "1500c1f56fa9e26b9b8f42452a553675796ade0807cdce11975eb98170b3a570  $state/docker.asc" |
    sha256sum --status -c - || die "Docker's signing key did not match. No repository was added."
  mkdir -p /etc/apt/keyrings
  write /etc/apt/keyrings/docker.asc < "$state/docker.asc"
  write /etc/apt/sources.list.d/docker.sources <<EOF
Types: deb
URIs: $url
Suites: $VERSION_CODENAME
Components: stable
Architectures: $arch
Signed-By: /etc/apt/keyrings/docker.asc
EOF
  apt update
  apt install --no-install-recommends docker-ce docker-ce-cli containerd.io docker-buildx-plugin
  systemctl enable --now docker
  docker version --format '{{.Server.Version}}'
  mark installed
}

updates() {
  [ ! -e "$state/updates" ] || return 0
  write /etc/apt/apt.conf.d/52avps <<'EOF'
APT::Periodic::Enable "1";
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
Unattended-Upgrade::Automatic-Reboot "false";
EOF
  systemctl enable --now apt-daily.timer apt-daily-upgrade.timer
  mkdir -p /etc/systemd/journald.conf.d
  write /etc/systemd/journald.conf.d/60-avps.conf <<'EOF'
[Journal]
SystemMaxUse=128M
RuntimeMaxUse=32M
EOF
  systemctl restart systemd-journald
  mark updates
}

swap() {
  if [ ! -e "$state/swap" ]; then
    if [ "$(awk '/^MemTotal:/{print $2}' /proc/meminfo)" -ge 2097152 ] || [ "$(wc -l < /proc/swaps)" -gt 1 ] || grep -Eq '^[^#]+[[:space:]]swap[[:space:]]' /etc/fstab; then return; fi
    absent /swap.avps
    mark swap
  fi
  if [ ! -f /swap.avps ]; then
    (umask 077; dd if=/dev/zero of="$state/swap.new" bs=1M count=512 status=none)
    mkswap "$state/swap.new"
    mv -T "$state/swap.new" /swap.avps
  fi
  grep -q '^/swap.avps[[:space:]]' /proc/swaps || swapon /swap.avps
  if ! grep -q '^/swap.avps[[:space:]]' /etc/fstab; then
    { cat /etc/fstab; printf '\n/swap.avps none swap sw,nofail 0 0\n'; } | write /etc/fstab "$(stat -c %a /etc/fstab)"
    systemctl daemon-reload
  fi
}
