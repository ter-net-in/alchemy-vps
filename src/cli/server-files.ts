// Everything `init` puts on a server.

/** The runtime of hostd, from npm, pinned. Baseline: also works on virtual machines with an older processor. */
export const BUN = "1.4.4";

export const BUN_PACKAGES = {
  aarch64: {
    name: "bun-linux-aarch64",
    sha512: "ZTVtpf9zmHSBVPX1sBwe5agGb/rN34yPGg/Hby8e2Ax2uCUA2URZKlZH7qLntK7qaFJCMXh9v0GWNYN2zINz1w==",
  },
  x86_64: {
    name: "bun-linux-x64-baseline",
    sha512: "FBU6T21NT+i+rESbi0Z8A8G5xN51c+WZ0v6pIjI6szSzOlqVNv64nf7FPnwNIyxKD1M7Wg5cEobLC/QbzCeLtA==",
  },
} as const;

export type Machine = keyof typeof BUN_PACKAGES;

export const CHECK_PORT = 2020;

/** The Caddy that init starts on a server without one. Pinned: a tag can change. */
export const CADDY = {
  version: "2.11.9",
  image: "caddy@sha256:ba5419d52b77fc3e52d78418342ed27f009d9d36dbae790d12a5dfbbde1b4ab7",
  container: "avps-caddy",
} as const;

export const IMPORT = "import /etc/caddy/avps/*.caddy";
export const EMPTY_CADDYFILE = `# Your own sites can go here. alchemy-vps keeps its sites in the folder below.\n\n${IMPORT}\n`;

/** A server can have the Caddy package next to the container that is really used, so `Wants` must not start that one. */
export const hostdUnit = (caddyService: boolean) => `# Written by alchemy-vps init
[Unit]
Description=alchemy-vps hostd
After=docker.service${caddyService ? " caddy.service" : ""}
Wants=docker.service${caddyService ? " caddy.service" : ""}
StartLimitIntervalSec=0

[Service]
ExecStart=/opt/avps/bun-${BUN} /opt/avps/hostd.js
Group=avps
RuntimeDirectory=avps
RuntimeDirectoryMode=0750
Restart=always
RestartSec=1
# An upgrade lets a running release finish first.
TimeoutStopSec=120
KillMode=mixed
NoNewPrivileges=yes
ProtectSystem=full
ReadWritePaths=/etc/caddy/avps
ProtectHome=read-only
PrivateTmp=yes

[Install]
WantedBy=multi-user.target
`;

export const CADDY_DROP_IN = `# Written by alchemy-vps init: the Caddy package does not restart a crashed Caddy.
[Unit]
StartLimitIntervalSec=0
[Service]
Restart=always
RestartSec=1
`;

/** hostd adds a memory limit for each build. No dash in the name: that would put it inside another slice. */
export const BUILD_SLICE = `# Written by alchemy-vps init: builds give way to the running apps.
[Unit]
Description=Image builds of alchemy-vps
[Slice]
CPUWeight=10
IOWeight=10
`;

/**
 * Runs Caddy on the server itself with the variables of its service: a Caddyfile can use them ({$NAME}), and without them
 * Caddy would silently load something else.  Usage: withVariables <caddy arguments>
 */
const WITH_VARIABLES = `cd /etc/caddy; while IFS= read -r -d "" v; do case "$v" in NOTIFY_SOCKET=*) ;; *) export "$v";; esac; done 2>/dev/null < "/proc/$(systemctl show caddy -p MainPID --value)/environ"; exec caddy "$@"`;

/** Looks, and changes nothing. */
export const PROBE = `
set -u
if [ "$(id -u)" = 0 ]; then SUDO=; else SUDO="sudo -n"; fi
$SUDO true 2>/dev/null || { echo "root=no"; exit 0; }
echo "root=yes"
echo "user=$(id -un)"
echo "groups=$(id -Gn)"
echo "machine=$(uname -m)"
echo "os=$(. /etc/os-release; echo "$PRETTY_NAME")"
echo "systemd=$([ -d /run/systemd/system ] && echo yes || echo no)"
echo "missing=$(for c in curl tar sha512sum base64 install; do command -v $c >/dev/null || printf '%s ' $c; done)"
echo "docker=$($SUDO docker version --format '{{.Server.Version}}' 2>/dev/null)"
echo "buildx=$($SUDO docker buildx version 2>/dev/null | cut -d' ' -f2)"
echo "slice=$($SUDO sha256sum /etc/systemd/system/avpsbuild.slice 2>/dev/null | cut -d' ' -f1)"
echo "dockerRoot=$($SUDO docker info --format '{{.DockerRootDir}}' 2>/dev/null)"
# The program that answers for Caddy: on the server itself, or in a container?
CID=; for port in 2019 443 80; do
  PID=$($SUDO ss -Hltnp "sport = :$port" 2>/dev/null | grep -o '"caddy",pid=[0-9]*' | head -1 | cut -d= -f2)
  [ -n "$PID" ] && { CID=$($SUDO cat /proc/$PID/cgroup | grep -oE '[0-9a-f]{64}' | head -1); break; }
done
FILE=/etc/caddy/Caddyfile
if [ -n "$CID" ]; then
  look() { $SUDO docker inspect -f "$1" "$CID" 2>/dev/null; }
  NAME=$(look '{{.Name}}' | cut -c2-)
  caddy() { $SUDO docker exec "$CID" caddy "$@"; }
  mounted() { look '{{range .Mounts}}{{.Destination}}|{{.Source}}{{"\\n"}}{{end}}' | grep -E "^$1\\|" | cut -d'|' -f2; }
  FILE=$(mounted /etc/caddy/Caddyfile); [ -n "$FILE" ] || { FILE=$(mounted /etc/caddy); FILE=\${FILE:+$FILE/Caddyfile}; }
  echo "caddyContainer=$NAME"
  echo "caddyFile=$FILE"
  FOLDER=$(mounted /etc/caddy/avps); [ -n "$FOLDER" ] || { FOLDER=$(mounted /etc/caddy); FOLDER=\${FOLDER:+$FOLDER/avps}; }
  echo "caddyFolder=$FOLDER"
  echo "caddyOurs=$(look '{{index .Config.Labels "avps.caddy"}}')"
  SAME=no; for _ in 1 2 3 4 5; do [ -n "$FILE" ] || break; [ "$($SUDO cat "$FILE" | sha256sum)" = "$($SUDO docker exec "$CID" cat /etc/caddy/Caddyfile | sha256sum)" ] && { SAME=yes; break; }; sleep 0.2; done
  echo "caddySame=$SAME"
  echo "compose=$(look '{{index .Config.Labels "com.docker.compose.project.config_files"}}')"
  echo "composeService=$(look '{{index .Config.Labels "com.docker.compose.service"}}')"
else
  caddy() { $SUDO bash -c '${WITH_VARIABLES}' - "$@"; }
fi
echo "webUsers=$($SUDO ss -Hltnp 'sport = :80 or sport = :443 or sport = :2019' 2>/dev/null | grep -o 'users:(("[^"]*' | cut -d'"' -f2 | sort -u | tr '\\n' ' ')"
echo "stopped=$($SUDO docker ps -a --format '{{.State}} {{.Names}} {{.Image}}' 2>/dev/null | grep -v -e '^running ' -e ' avps-keep:' | grep -i caddy | cut -d' ' -f2 | tr '\\n' ' ')"
echo "caddyfileThere=$($SUDO test -e /etc/caddy/Caddyfile && echo yes || echo no)"
echo "caddyContainers=$($SUDO docker ps --format '{{.Names}} {{.Image}}' 2>/dev/null | grep -i caddy | cut -d' ' -f1 | tr '\\n' ' ')"
if [ -n "$CID" ]; then
  echo "caddy=$(caddy version | cut -d' ' -f1)"
  echo "caddyActive=active"
  echo "caddyStart=$(look '{{.Path}} {{join .Args " "}}')"
  echo "caddyRestart=$(look '{{.HostConfig.RestartPolicy.Name}}')"
else
  echo "caddy=$(command -v caddy >/dev/null 2>&1 && [ -n "$(type -P caddy)" ] && caddy version | cut -d' ' -f1)"
  echo "caddyActive=$(systemctl is-active caddy 2>/dev/null)"
  echo "caddyStart=$(systemctl show caddy -p ExecStart --value 2>/dev/null | tr '\\n' ' ')"
  echo "caddyRestart=$(systemctl show caddy -p Restart --value 2>/dev/null)"
fi
echo "forwarding=$($SUDO sshd -T 2>/dev/null | grep -E '^(allowstreamlocalforwarding|disableforwarding) ' | tr '\\n' ' ')"
echo "imported=$($SUDO grep -cxF '${IMPORT}' "$FILE" 2>/dev/null)"
echo "config=$($SUDO cat /etc/avps/config.json 2>/dev/null | tr -d '\\n')"
echo "hostd=$($SUDO sha256sum /opt/avps/hostd.js 2>/dev/null | cut -d' ' -f1)"
echo "unit=$($SUDO sha256sum /etc/systemd/system/avps-hostd.service 2>/dev/null | cut -d' ' -f1)"
echo "hostdActive=$(systemctl is-active avps-hostd 2>/dev/null)"
echo "bun=$([ -x /opt/avps/bun-${BUN} ] && echo yes || echo no)"
echo "portUsers=$($SUDO ss -Hltnp 'sport = :${CHECK_PORT}' 2>/dev/null | grep -o 'users:(("[^"]*' | cut -d'"' -f2 | sort -u | tr '\\n' ' ')"
echo "adaptError=$(said=$(caddy adapt --config /etc/caddy/Caddyfile --adapter caddyfile 2>&1 >/dev/null) || echo "$said" | tail -1)"
echo "adapted=$(caddy adapt --config /etc/caddy/Caddyfile --adapter caddyfile 2>/dev/null | tr -d '\\n')"
echo "running=$(curl -s --max-time 5 http://localhost:2019/config/ | tr -d '\\n')"
`;

const file = (path: string, text: string, mode = "0644") =>
  `install -m ${mode} /dev/stdin ${path}.new <<'AVPS_END'\n${text}AVPS_END\nmv -T ${path}.new ${path}\n`;

export interface Install {
  readonly machine: Machine;
  readonly serverId: string;
  readonly bundle: string;
  readonly user: string;
  /** Only when Caddy runs in a container. `file` is its Caddyfile on the server. */
  readonly caddy?: { readonly container: string; readonly file: string };
  /** Start our own Caddy container, or replace it by the version of this init. */
  readonly startCaddy?: boolean;
}

/**
 * Caddy for a server that has none. It uses the server's network, like every Caddy that hostd works with, and it sees the
 * whole folder, so it also notices a Caddyfile that was replaced. Of what root may do, it only
 * keeps opening ports below 1024 and reading files of other users: a site file can be private to its owner.
 */
const START_CADDY = `
docker pull -q '${CADDY.image}' >/dev/null
install -d -m 0755 /etc/caddy /etc/caddy/avps
[ -f /etc/caddy/avps/managed.caddy ] || echo "# Written by hostd" | install -m 0644 /dev/stdin /etc/caddy/avps/managed.caddy
[ -f /etc/caddy/Caddyfile ] && made= || made=yes
if [ "$made" ]; then
  ${file("/etc/caddy/Caddyfile", EMPTY_CADDYFILE)}
fi
docker rm -f ${CADDY.container} >/dev/null 2>&1 || true
docker run -d --name ${CADDY.container} --label 'avps.caddy=${CADDY.version}' --restart always --network host \\
  --cap-drop ALL --cap-add NET_BIND_SERVICE --cap-add DAC_OVERRIDE --security-opt no-new-privileges \\
  --log-driver json-file --log-opt max-size=10m --log-opt max-file=3 \\
  -v /etc/caddy:/etc/caddy:ro -v avps-caddy-data:/data -v avps-caddy-config:/config '${CADDY.image}' >/dev/null
for i in $(seq 100); do curl -fs --max-time 1 http://localhost:2019/config/ >/dev/null && break; sleep 0.2; done
curl -fs --max-time 1 http://localhost:2019/config/ >/dev/null || {
  said=$(docker logs --tail 1 ${CADDY.container} 2>&1)
  docker rm -f ${CADDY.container} >/dev/null; [ -z "$made" ] || rm -f /etc/caddy/Caddyfile
  echo "Caddy did not start: $said" >&2; exit 1
}
`;

/** Can be run again: it brings the server to the same state each time. Runs as root. */
export const installScript = ({ machine, serverId, bundle, user, caddy, startCaddy }: Install) => {
  const bun = BUN_PACKAGES[machine];
  return `
set -euo pipefail
${startCaddy ? START_CADDY : ""}
# First the only thing that can be refused. "adapt" reads the file; "validate" could also create log files as root.
new=
file='${caddy?.file ?? "/etc/caddy/Caddyfile"}'
caddy() { ${caddy ? `docker exec -i -w /etc/caddy '${caddy.container}' caddy "$@"` : `bash -c '${WITH_VARIABLES}' - "$@"`}; }
work=$(mktemp -d); trap 'rm -rf "$work" /etc/caddy/avps/.sample' EXIT
if ! grep -qxF '${IMPORT}' "$file"; then
  # With a real site behind the import: an empty folder would hide that our sites do not fit in this file.
  printf 'http://127.0.0.1:${CHECK_PORT} {\\n\\trespond 404\\n}\\n' > "${caddy ? "/etc/caddy/avps/.sample" : "$work/sample"}"
  { cat "$file"; printf '\\nimport %s\\n' "${caddy ? "/etc/caddy/avps/.sample" : "$work/sample"}"; } > "$work/Caddyfile"
  said=$(caddy adapt --config - --adapter caddyfile < "$work/Caddyfile" 2>&1 >/dev/null) || { echo "the import line does not fit" >&2; exit 1; }
  new=yes
fi

install -d -m 0755 /opt/avps /etc/caddy/avps
install -d -m 0700 /etc/avps /var/lib/avps
getent group avps >/dev/null || groupadd --system avps
${user === "root" ? "" : `usermod -aG avps '${user}'`}

if [ ! -x /opt/avps/bun-${BUN} ]; then
  curl -fsSL --retry 3 -o "$work/bun.tgz" https://registry.npmjs.org/@oven/${bun.name}/-/${bun.name}-${BUN}.tgz
  [ "$(sha512sum "$work/bun.tgz" | cut -d' ' -f1)" = "$(echo '${bun.sha512}' | base64 -d | od -An -vtx1 | tr -d ' \\n')" ] || { echo "the downloaded Bun does not have the expected checksum" >&2; exit 1; }
  tar -xzf "$work/bun.tgz" -C "$work" --no-same-owner package/bin/bun
  install -m 0755 "$work/package/bin/bun" /opt/avps/bun-${BUN}.new
  mv -T /opt/avps/bun-${BUN}.new /opt/avps/bun-${BUN}
fi
base64 -d > /opt/avps/hostd.js.new <<'AVPS_END'
${Buffer.from(bundle)
  .toString("base64")
  .replace(/.{100}/g, "$&\n")}
AVPS_END
chmod 0644 /opt/avps/hostd.js.new
mv /opt/avps/hostd.js.new /opt/avps/hostd.js
${file("/etc/avps/config.json", `${JSON.stringify({ serverId, checkPort: CHECK_PORT, caddy })}\n`, "0600")}
${file("/etc/systemd/system/avps-hostd.service", hostdUnit(!caddy))}
${file("/etc/systemd/system/avpsbuild.slice", BUILD_SLICE)}
${caddy ? "" : `mkdir -p /etc/systemd/system/caddy.service.d\n${file("/etc/systemd/system/caddy.service.d/avps.conf", CADDY_DROP_IN)}`}
systemctl daemon-reload

[ -f /etc/caddy/avps/managed.caddy ] || echo "# Written by hostd" | install -m 0644 /dev/stdin /etc/caddy/avps/managed.caddy
if [ "$new" ]; then
  cp -a --remove-destination "$file" "$file.before-avps"
  sync -f "$file"
  # Added to the same file: a container does not notice when a new file takes its place.
  # Nothing on its input below: that is this script, and \`docker exec -i\` would read the rest of it.
  printf '\\n%s\\n' '${IMPORT}' >> "$file"
  said=$(caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile 2>&1 < /dev/null) || {
    # Another program may have edited the file since then. In that case only our line goes.
    if [ "$(cat "$file")" = "$(cat "$file.before-avps"; printf '\\n%s\\n' '${IMPORT}')" ]; then cat "$file.before-avps" > "$file"
    else grep -vxF '${IMPORT}' "$file" > "$work/without"; cat "$work/without" > "$file"; fi
    echo "$said" | tail -1 >&2; exit 1
  }
fi
systemctl enable -q avps-hostd
systemctl restart avps-hostd
sync
`;
};
