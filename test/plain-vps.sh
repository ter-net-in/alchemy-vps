#!/bin/bash
# Turns the test VM back into an ordinary VPS: Docker, Caddy with the owner's own sites, and a deploy user.
# Usage: plain-vps.sh "<public key>" container|own|host
#   container: Caddy runs from a Compose file.   own: there is no Caddy.   host: the Caddy package.
# DELETES all containers, volumes and hostd data. For the test VM only.
set -euo pipefail
[ -f /etc/avps-test-vm ] || { echo "this is not the test VM" >&2; exit 1; }
PATH=${PATH#/opt/avps-test/bin:} # the stand-ins of an earlier run
for u in avps-hostd avps-witness ws-echo avps-hog; do
  systemctl disable -q --now $u 2>/dev/null || true
  rm -rf /etc/systemd/system/$u.service /etc/systemd/system/$u.service.d
done
rm -rf /etc/systemd/system/caddy.service.d /etc/systemd/system/docker.service.d
systemctl reset-failed docker docker.socket caddy 2>/dev/null || true
systemctl start docker
journalctl -q --vacuum-size=100M 2>/dev/null || true # months of test logs fill a small disk
docker ps -aq | xargs -r docker rm -f >/dev/null
docker volume ls -q | xargs -r docker volume rm >/dev/null
docker network ls -q --filter label=avps.app | xargs -r docker network rm >/dev/null
docker network ls -q --filter label=avps.database | xargs -r docker network rm >/dev/null
docker network ls -q --filter label=avps.network | xargs -r docker network rm >/dev/null
docker images --format '{{.Repository}} {{.ID}}' | awk '$1 != "caddy" { print $2 }' | sort -u | xargs -r docker rmi -f >/dev/null
# The witness starts after this: the containers from before are gone, so it could not tell what they were.
rm -f /var/lib/avps-witness.jsonl /var/lib/avps-no-apps
echo "$(cat /proc/sys/kernel/random/boot_id) $(python3 -c 'import time; print(time.monotonic())')" > /var/lib/avps-reset-uptime
rm -rf /opt/avps /etc/avps /var/lib/avps /etc/caddy/avps /etc/caddy/Caddyfile* /etc/caddy/sites /home/owner /opt/avps-test/bin
[ ! -f /usr/bin/caddy.off ] || mv /usr/bin/caddy.off /usr/bin/caddy
[ "$2" = host ] || { systemctl disable -q --now caddy; mv /usr/bin/caddy /usr/bin/caddy.off; }
if [ "$2" = container ]; then
  # The tests find the Caddyfile in the usual place, but on this server it is only a link. init and hostd must not use it.
  mkdir -p /home/owner/caddy-proxy/sites; chmod 750 /home/owner
  ln -s /home/owner/caddy-proxy/Caddyfile /home/owner/caddy-proxy/sites /etc/caddy/
fi
# An update of systemd interrupts its log, and with it the record of which containers ran.
systemctl disable --now apt-daily.timer apt-daily-upgrade.timer unattended-upgrades 2>/dev/null || true
systemctl stop apt-daily.service apt-daily-upgrade.service 2>/dev/null || true
id avps-ci >/dev/null 2>&1 && { pkill -KILL -u avps-ci || true; userdel avps-ci; rm -rf /var/lib/avps-ci; }
getent group avps >/dev/null && groupdel avps
cat > /etc/caddy/Caddyfile <<'C'
{
	local_certs
}
# The owner's own, handwritten sites
http://ws.test {
	reverse_proxy 127.0.0.1:24000
}
plain.test {
	respond "handwritten site"
}
http://*.wild.test {
	respond "handwritten wildcard"
}
C
chown root:root /etc/caddy/Caddyfile
[ "$2" != own ] || mv /etc/caddy/Caddyfile /root/sites
id deploy >/dev/null 2>&1 || useradd -m -s /bin/bash deploy
echo 'deploy ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/deploy
install -d -m 0700 -o deploy -g deploy /home/deploy/.ssh
echo "$1" | install -m 0600 -o deploy -g deploy /dev/stdin /home/deploy/.ssh/authorized_keys
systemctl daemon-reload
systemctl restart docker
if [ "$2" = host ]; then systemctl enable -q caddy; systemctl restart caddy; sync; exit; fi
ct=avps-caddy; [ "$2" = own ] || ct=caddy-proxy-caddy-1

if [ "$2" = container ]; then
docker compose version >/dev/null 2>&1 || apt-get install -qy docker-compose-v2 >/dev/null
cat > /home/owner/caddy-proxy/docker-compose.yml <<'C'
services:
  caddy:
    image: caddy:2.11.4
    network_mode: host
    restart: always
    command: caddy run --config /etc/caddy/Caddyfile --adapter caddyfile
    logging: { driver: journald }
    volumes:
      - ./Caddyfile:/etc/caddy/Caddyfile:ro
      - ./sites:/etc/caddy/sites:ro
      - /etc/caddy/avps:/etc/caddy/avps:ro
      - data:/data
      - config:/config
volumes: { data: , config: }
C
fi
mkdir -p /opt/avps-test/bin; cd /opt/avps-test/bin
cat > caddy <<C
#!/bin/bash
exec docker exec -i -w /etc/caddy $ct caddy "\$@"
C
{ echo '#!/bin/bash'; echo ct=$ct; cat <<'C'; } > systemctl
up() { for i in $(seq 50); do ss -Hltnp 'sport = :80 or sport = :443' | grep -q '"caddy"' && return; sleep 0.1; done; echo "Caddy does not answer" >&2; return 1; }
case "$*" in
  "reset-failed caddy") ;;
  "kill -s KILL caddy") pid=$(docker inspect -f '{{.State.Pid}}' $ct); [ "$pid" = 0 ] || kill -9 "$pid" ;;
  "restart caddy") docker restart -t 2 $ct >/dev/null; up ;;
  "reload caddy" | "reload-or-restart caddy") up; caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile ;;
  "is-active caddy") [ "$(docker inspect -f '{{.State.Running}}' $ct)" = true ] && echo active ;;
  *) exec /usr/bin/systemctl "$@" ;;
esac
C
cat > journalctl <<'C'
#!/bin/bash
args=(); for a in "$@"; do [ "$a" = caddy ] && a=docker; args+=("$a"); done # the container logs through Docker
exec /usr/bin/journalctl "${args[@]}"
C
if [ "$2" = own ]; then
  cat > journalctl <<'C'
#!/bin/bash
[[ " $* " == *" caddy "* ]] && docker logs avps-caddy 2>&1
exec /usr/bin/journalctl "$@"
C
  chmod +x *; sync; exit # a Caddyfile that is replaced is no problem here: the container sees the whole folder
fi
cat > sed <<'C'
#!/bin/bash
[ "$1" = -i ] || exec /usr/bin/sed "$@"
shift; new=$(/usr/bin/sed "$@" && echo x) || exit 1 # into the same file, because the container does not notice a new one
printf %s "${new%x}" > "${@: -1}"
C
chmod +x *
cd /home/owner/caddy-proxy && docker compose up -d --quiet-pull 2>/dev/null
PATH=/opt/avps-test/bin:$PATH systemctl reload caddy # not "restart": in its first second Caddy makes its certificates
sync
