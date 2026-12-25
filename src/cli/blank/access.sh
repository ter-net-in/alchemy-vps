# Runs from /etc/avps-blank, also at boot. Never flush a chain we do not own.
set -euo pipefail
state=/etc/avps-blank
read -r _ _ _ port _ < "$state/identity"
drop=/etc/ssh/sshd_config.d/00-avps.conf
trial=/run/avps-blank.conf
pending=/run/avps-blank-pending
unit=avps-firewall.service

# Empty and first in line, whatever was there before: this also runs to repair the rules.
chain() {
  "$1" -w -N "$3" 2>/dev/null || "$1" -w -F "$3"
  while "$1" -w -D "$2" -j "$3" 2>/dev/null; do :; done
}

# Ports that the owner opened: one per line, such as 2222 or 51820/udp. A mistake must not take the other rules down.
opened() {
  local line
  [ -f "$state/ports" ] || return 0
  while read -r line || [ -n "$line" ]; do
    if [[ "$line" =~ ^([1-9][0-9]{0,4})(/(tcp|udp))?$ ]] && (( BASH_REMATCH[1] <= 65535 )); then echo "${BASH_REMATCH[1]} ${BASH_REMATCH[3]:-tcp}"
    elif [ -n "$line" ]; then echo "$state/ports: skipping \"$line\". Write a port such as 2222 or 51820/udp." >&2; fi
  done < "$state/ports"
}

firewall() {
  local ip number protocol
  for ip in iptables ip6tables; do
    chain "$ip" INPUT AVPS-INPUT
    "$ip" -w -A AVPS-INPUT -i lo -j ACCEPT
    "$ip" -w -A AVPS-INPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
    if [ "$ip" = iptables ]; then
      "$ip" -w -A AVPS-INPUT -p icmp -j ACCEPT
      "$ip" -w -A AVPS-INPUT -p udp --sport 67 --dport 68 -j ACCEPT
    else
      "$ip" -w -A AVPS-INPUT -p ipv6-icmp -j ACCEPT
      "$ip" -w -A AVPS-INPUT -p udp --sport 547 --dport 546 -j ACCEPT
    fi
    "$ip" -w -A AVPS-INPUT -p tcp -m multiport --dports "$port,80,443" -j ACCEPT
    "$ip" -w -A AVPS-INPUT -p udp --dport 443 -j ACCEPT
    while read -r number protocol; do "$ip" -w -A AVPS-INPUT -p "$protocol" --dport "$number" -j ACCEPT; done < <(opened)
    "$ip" -w -A AVPS-INPUT -j DROP
    "$ip" -w -I INPUT -j AVPS-INPUT

    # A Docker publish can skip INPUT altogether. Allow replies and traffic from Docker's bridges only.
    if ! "$ip" -w -S DOCKER-USER >/dev/null 2>&1; then
      [ ! -f "$pending" ] || touch "$pending.$ip.chain"
      "$ip" -w -N DOCKER-USER
    fi
    chain "$ip" DOCKER-USER AVPS-FORWARD
    "$ip" -w -A AVPS-FORWARD -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN
    "$ip" -w -A AVPS-FORWARD -i docker0 -j RETURN
    "$ip" -w -A AVPS-FORWARD -i br-+ -j RETURN
    "$ip" -w -A AVPS-FORWARD -j DROP
    "$ip" -w -I DOCKER-USER -j AVPS-FORWARD
    if ! "$ip" -w -C FORWARD -j DOCKER-USER 2>/dev/null; then
      [ ! -f "$pending" ] || touch "$pending.$ip.jump"
      "$ip" -w -I FORWARD -j DOCKER-USER
    fi
  done
}

intact() {
  local ip
  for ip in iptables ip6tables; do
    "$ip" -w -C INPUT -j AVPS-INPUT && "$ip" -w -C AVPS-INPUT -j DROP && "$ip" -w -C FORWARD -j DOCKER-USER &&
      "$ip" -w -C DOCKER-USER -j AVPS-FORWARD && "$ip" -w -C AVPS-FORWARD -j DROP || return 1
  done 2>/dev/null
}

undo() {
  [ ! -e "$state/secured" ] || return 0
  [ -f "$pending" ] || return 0
  rm -f "$drop" "$trial"
  systemctl reload ssh || true
  for ip in iptables ip6tables; do
    "$ip" -w -D INPUT -j AVPS-INPUT 2>/dev/null || true
    "$ip" -w -D DOCKER-USER -j AVPS-FORWARD 2>/dev/null || true
    if [ -f "$pending.$ip.jump" ]; then "$ip" -w -D FORWARD -j DOCKER-USER 2>/dev/null || true; fi
    if [ -f "$pending.$ip.chain" ]; then "$ip" -w -X DOCKER-USER 2>/dev/null || true; fi
    for chain in AVPS-INPUT AVPS-FORWARD; do
      "$ip" -w -F "$chain" 2>/dev/null || true
      "$ip" -w -X "$chain" 2>/dev/null || true
    done
  done
  rm -f "$pending" "$pending".*
}

case "$1" in
  boot)
    if [ -e "$state/secured" ]; then firewall; fi
    ;;
  repair)
    intact || { systemctl restart "$unit"; echo repaired; }
    ;;
  undo)
    # A watchdog from an older attempt must not undo the next one.
    if [ -f "$pending" ] && [ "$(cat "$pending")" = "$2" ]; then undo; fi
    ;;
  try)
    [ ! -e "$state/secured" ] || exit 0
    undo
    for ip in iptables ip6tables; do
      if "$ip" -w -S AVPS-INPUT >/dev/null 2>&1 || "$ip" -w -S AVPS-FORWARD >/dev/null 2>&1; then
        echo "There are already alchemy-vps firewall chains." >&2; exit 1
      fi
    done
    # The timer survives a dead client, a lost connection and even a killed remote shell.
    systemd-run -q --on-active=60s --timer-property=AccuracySec=1s flock /run/avps-blank.lock bash "$state/access" undo "$2"
    echo "$2" > "$pending"
    trap undo EXIT
    firewall
    # A power failure before commit loses the rules AND this include's target.
    printf 'PasswordAuthentication no\nKbdInteractiveAuthentication no\n' > "$trial"
    echo "Include $trial" > "$drop.new"
    mv -T "$drop.new" "$drop"
    sshd -t
    settings=$(sshd -T)
    grep -qx 'passwordauthentication no' <<< "$settings" && grep -qx 'kbdinteractiveauthentication no' <<< "$settings" ||
      { echo "An earlier SSH setting still allows passwords." >&2; exit 1; }
    systemctl reload ssh
    trap - EXIT
    ;;
  commit)
    [ ! -e "$state/secured" ] || exit 0
    [ -f "$pending" ] && [ "$(cat "$pending")" = "$2" ] || { echo "The login checks took too long. Run --blank again." >&2; exit 1; }
    trap undo EXIT
    systemctl enable "$unit"
    install -m 0644 "$trial" "$drop.new"
    mv -T "$drop.new" "$drop"
    sshd -t
    sync
    touch "$state/secured"
    sync -f "$state"
    trap - EXIT
    rm -f "$pending" "$pending".* "$trial"
    systemctl restart "$unit" # the same way as at boot
    ;;
esac
