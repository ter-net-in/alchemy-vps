#!/bin/bash
# A site as people run it by hand: a container with a volume behind their own Caddy block.  Usage: old-site.sh
set -euo pipefail
[ -f /etc/avps-test-vm ] || { echo "this is not the test VM" >&2; exit 1; }
docker ps -aq --filter label=old-site | xargs -r docker rm -f >/dev/null
docker volume ls -q --filter label=old-site | xargs -r docker volume rm >/dev/null
rm -f /etc/caddy/avps/*.old /etc/caddy/Caddyfile.before-take-over /etc/caddy/sites/*
cat > /etc/caddy/Caddyfile <<'C'
{
	local_certs
}
# The owner's own, handwritten sites
(common) {
	header X-Owner yes
}
http://ws.test {
	reverse_proxy 127.0.0.1:24000
}

# my shop
shop.test {
	import common
	encode gzip
	reverse_proxy localhost:8888 # the shop
}

plain.test {
	respond "handwritten { site"
}
multi.test, www.multi.test {
	reverse_proxy 127.0.0.1:8887
}
http://*.wild.test {
	respond "handwritten wildcard"
}
files.test {
	root * /srv
	file_server
}

import /etc/caddy/avps/*.caddy
C
caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile 2>/dev/null
docker volume create --label old-site old-shop-data >/dev/null
# The labels let the witness see that old and new never run together.
docker run -d --name old-shop --restart unless-stopped --stop-timeout 5 --label old-site --label avps.app=T/shop/shop -p 127.0.0.1:8888:3000 -v old-shop-data:/data \
  -e APP=shop -e VERSION=old -e BEHAVIOR=good -e SCHEMA=1 -e TOKEN=planted-secret-4242 avps-test:one >/dev/null
for i in $(seq 100); do curl -fs http://127.0.0.1:8888/health >/dev/null && exit 0; sleep 0.1; done
exit 1
