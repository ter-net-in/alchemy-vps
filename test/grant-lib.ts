import { readFileSync } from "node:fs";
import { tokenHash, type Policy } from "../src/hostd/grant-policy.ts";
import { api, assert, image, reset, run, sleep, target, vm, WORK } from "./lib.ts";

export const a = "a".repeat(64),
  b = "b".repeat(64);

export const file = "/etc/avps/notes.conf",
  grants = "/etc/avps/grants.json",
  folder = "/opt/avps-test/registry";

export const secret = "made-up-file-secret-1548",
  login = "fake-login-7931";

export const prefix = "127.0.0.1:5001/acme/app/";

export const owner = {
  stack: "T",
  stage: "a",
  tokenHash: tokenHash(a)!,
  envFrom: { notes: file },
  externalNetworks: ["owner-db"],
  registries: [{ prefix, config: `${folder}/config.json` }],
};

export const other = { stack: "Other", stage: "prod", tokenHash: tokenHash(b)! };
export const policy = { stages: [owner, other, { ...owner, stack: "Notes", stage: "prod" }] };

export function clean(text: string) {
  assert(
    ![a, b, login, secret, Buffer.from("robot:" + login).toString("base64")].some((s) => text.includes(s)),
    "a credential appeared outside the server",
  );
}

export async function refused(p: Promise<unknown>, reason: RegExp) {
  const error = await p.then(
    () => "",
    (e: Error) => e.message,
  );
  clean(error);
  assert(reason.test(error), `expected ${reason}, got ${error || "success"}`);
}

export async function until(fn: () => Promise<boolean>, why: string, ms = 60_000) {
  const end = Date.now() + ms;
  while (!(await fn().catch(() => false))) {
    assert(Date.now() < end, why);
    await sleep(250);
  }
}

export const set = async (value: Policy, dry = false) => {
  const input = `${WORK}/grants.json`;
  await Bun.write(input, JSON.stringify(value));
  const result = await run([
    "bun",
    "bin/alchemy-vps.ts",
    "grants",
    "set",
    target.destination,
    "-i",
    target.identityFile,
    "--known-hosts",
    target.knownHostsFile,
    input,
    dry ? "--dry-run" : "--yes",
  ]);
  clean(result.text);
  assert(result.code === 0 && result.text.includes("tokenHash"), result.text);
  return result.text;
};

export async function env(version: number) {
  await vm(
    `umask 077; cat > ${file}`,
    `SECRET='${secret}-${version}'\nAPP=fromfile\nBEHAVIOR=good\nVERSION=fromfile\nHIDDEN=guess\n` +
      `ONE=word#suffix # comment\nTWO='x $HOME # y'\nTHREE="a\\tb\\nc"\nFOUR='can\\'t'\nEMPTY=\n`,
  );
}

async function setup() {
  await vm(`rm -f ${grants} ${file}; systemctl stop avps-test-registry 2>/dev/null || true`);
  delete process.env.ALCHEMY_VPS_TOKEN;
  api.project = undefined;
  await reset();
  await image();
  await env(1);
  await vm(
    `set -e
docker network rm owner-db >/dev/null 2>&1 || true
docker network create --label test-grants=true owner-db >/dev/null
rm -rf ${folder}; mkdir -m 700 ${folder}
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=localhost -addext subjectAltName=IP:127.0.0.1 -keyout ${folder}/key.pem -out ${folder}/cert.pem 2>/dev/null
install -D ${folder}/cert.pem /etc/docker/certs.d/127.0.0.1:5001/ca.crt
docker save -o ${folder}/image.tar avps-test:one
cat > ${folder}/registry.py
systemd-run --collect --unit avps-test-registry python3 ${folder}/registry.py
for i in $(seq 100); do [ ! -s ${folder}/digest ] || exit 0; sleep .1; done
journalctl -u avps-test-registry -n 8 -o cat >&2; exit 1`,
    readFileSync(`${import.meta.dir}/registry.py`, "utf8"),
  );
  await set(policy, true);
  assert((await vm(`test ! -f ${grants} && echo yes`)) === "yes", "dry run changed grants");
  await set(policy);
  const shown = await run([
    "bun",
    "bin/alchemy-vps.ts",
    "grants",
    "show",
    target.destination,
    "-i",
    target.identityFile,
    "--known-hosts",
    target.knownHostsFile,
  ]);
  clean(shown.text);
  assert(shown.code === 0 && shown.text.includes(owner.tokenHash), "the owner cannot see the policy");
  process.env.ALCHEMY_VPS_TOKEN = a;
  const img = `${prefix}web@${await vm(`cat ${folder}/digest`)}`;
  // A test that preloaded this digest may have left its repository name behind.
  await vm(`docker image rm ${img} >/dev/null 2>&1 || true`);
  return img;
}

export const granted = (test: (image: string) => Promise<unknown>) => async () => {
  try {
    return await test(await setup());
  } finally {
    delete process.env.ALCHEMY_VPS_TOKEN;
    api.project = undefined;
    await vm(
      `rm -f ${grants} ${file} /etc/docker/certs.d/127.0.0.1:5001/ca.crt; systemctl stop avps-test-registry 2>/dev/null || true; rm -rf ${folder}`,
    );
    await reset();
    await vm("docker network rm owner-db >/dev/null 2>&1 || true");
  }
};
