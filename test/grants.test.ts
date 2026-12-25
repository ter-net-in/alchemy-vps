import { expect, test } from "bun:test";
import { assertOptions, security } from "../src/hostd/container-options.ts";
import { masked, pullReason } from "../src/hostd/docker-errors.ts";
import { parseEnv } from "../src/hostd/env-file.ts";
import { allows, checkResources, parsePolicy, registryFor, tokenHash } from "../src/hostd/grant-policy.ts";
import { assertRoute, checkRoute, proxy } from "../src/hostd/route-options.ts";
import type { ContainerSpec } from "../src/protocol.ts";

test("env files use Compose quoting, comments and escapes, without interpolation", () => {
  const values = parseEnv(
    " # comment\r\nA = plain#text   # tail\r\nB='x $foo # y' # yes\nC=\"a\\tb\\nc\\r\\\"\\\\\"\nD='can\\'t'\nE=\nF=1\nF=2\nG=one two",
  );
  expect({ ...values }).toEqual({
    A: "plain#text",
    B: "x $foo # y",
    C: 'a\tb\nc\r"\\',
    D: "can't",
    E: "",
    F: "2",
    G: "one two",
  });
  for (const bad of [
    'K="can\\\'t"',
    "K=x\t# y",
    "K='x'\t# y",
    "NO",
    "K: x",
    "export A=1",
    "K=$USER",
    'K="$USER"',
    "K='unclosed",
    'K="x" tail',
    "K='multi\nline'",
    'K="\\q"',
    "K=\0",
    "A=x\rK=",
    "K=\u00a0x",
    "K=x\ufeff",
    "K=a\u2003b",
    "\ufeffK=x",
    "K='x'\u00a0",
    "K=\vx",
  ]) {
    expect(() => parseEnv(bad)).toThrow(/line 1/);
  }
  expect({ ...parseEnv("#\u00a0comment\nK='a\u00a0b' # c\u00a0d") }).toEqual({ K: "a\u00a0b" });
  expect(() => parseEnv('X=abc\nA="private-string')).toThrow(/^Invalid envFrom file at line 2\.(?!.*private)/);
});

test("registry logins have a repository boundary and an exact server", () => {
  const token = "b".repeat(64),
    ref = { stack: "notes", stage: "prod" };
  const registry = { prefix: "ghcr.io/acme/app/", config: "/etc/avps/docker.json" };
  const a = {
    ...ref,
    tokenHash: tokenHash(token)!,
    registries: [registry],
    envFrom: { notes: "/etc/notes" },
    externalNetworks: ["pg"],
  };
  const b = {
    ...a,
    stack: "b",
    tokenHash: tokenHash("c".repeat(64))!,
    registries: [],
    envFrom: {},
    externalNetworks: [],
  };
  const p = parsePolicy(JSON.stringify({ stages: [a, b] }));
  expect(allows(p, ref, tokenHash(token))).toBe(true);
  for (const other of [b, { ...ref, stage: "test" }]) expect(allows(p, other, tokenHash(token))).toBe(false);
  expect(allows(p, ref, tokenHash(a.tokenHash))).toBe(false);
  expect(allows(p, ref, null)).toBe(false);
  const image = (name: string) => name + "@sha256:" + "3".repeat(64);
  expect(registryFor(a, image("ghcr.io/acme/app/web"))).toEqual(registry);
  expect(registryFor(a, image("ghcr.io/acme/app/web:prod"))).toEqual(registry);
  const exact = { ...registry, prefix: "ghcr.io/acme/app/web", config: "/etc/exact" };
  expect(registryFor({ ...a, registries: [registry, exact] }, image(exact.prefix + ":v1"))).toEqual(exact);
  for (const repo of ["ghcr.io/acme/apps", "ghcr.io.example.com/acme/app/web", "ghcr.io:443/acme/app/web"])
    expect(registryFor(a, image(repo))).toBeUndefined();
  expect(registryFor(b, image("ghcr.io/acme/app/web"))).toBeUndefined();
  for (const other of ["ghcr.io/acme/app//web", "ghcr.io/acme/app/../web", "GHCR.io/acme/app/web"])
    expect(() => registryFor(a, image(other))).toThrow();
  for (const local of [image("x").split("@")[1]!, "ghcr.io/acme/app/web", "avps-build:tag"])
    expect(() => registryFor(b, local)).toThrow();
  for (const local of ["avps-build", "docker.io/avps-job:saved", "index.docker.io/library/avps-keep:r1"])
    expect(() => registryFor(b, image(local))).toThrow(/reserved/);
  expect(checkResources(a, { envFrom: ["notes"], externalNetworks: ["pg"] })).toEqual(["/etc/notes"]);
  for (const bad of [{ envFrom: ["notes"] }, { envFrom: ["constructor"] }, { externalNetworks: ["pg"] }])
    expect(() => checkResources(b, bad)).toThrow(/not granted/);
  for (const bad of [
    { ...a, tokenHash: "abc" },
    { ...a, envFrom: { x: "/a/../b" } },
    { ...a, registries: [{ ...registry, prefix: "ghcr.io/" }] },
    { ...a, externalNetworks: ["avps-db-123"] },
    { ...a, envFrom: null },
    { ...a, networks: [] },
    { ...a, stage: "" },
  ])
    expect(() => parsePolicy(JSON.stringify({ stages: [bad] }))).toThrow();
  expect(() => parsePolicy(JSON.stringify({ stages: [a, a] }))).toThrow();
  expect(() => parsePolicy("{")).toThrow(/Invalid JSON/);
});

test("tmpfs and command cannot smuggle mount options", () => {
  const base = { image: "", env: {}, secrets: {}, volumes: [{ name: "data", path: "/data" }] };
  expect(security(base)).toEqual({ CapDrop: ["NET_RAW"] });
  expect(
    security({
      ...base,
      dropCapabilities: true,
      readOnly: true,
      tmpfs: { "/tmp": { size: "16m" }, "/exec": { size: "1g", exec: true } },
    }),
  ).toEqual({
    ReadonlyRootfs: true,
    CapDrop: ["ALL"],
    Tmpfs: { "/tmp": "rw,nosuid,nodev,noexec,size=16m", "/exec": "rw,nosuid,nodev,exec,size=1g" },
  });
  for (const bad of [
    { command: "true" },
    { command: [] },
    { command: ["x\0"] },
    { readOnly: 1 },
    { dropCapabilities: null },
    ...["/", "relative", "/a/../b", "/tmp ", "/data", "/data/tmp", "/proc/self"].map((p) => ({
      tmpfs: { [p]: { size: "8m" } },
    })),
    ...[{ size: "16m,dev" }, { size: "0g" }, { size: "1g", mode: 777 }, { exec: 1 }].map((o) => ({
      tmpfs: { "/tmp": o },
    })),
  ])
    expect(() => assertOptions({ ...base, ...bad } as ContainerSpec)).toThrow();
});

test("route literals and simple handovers", () => {
  const headers = { "Strict-Transport-Security": "max-age=123; includeSubDomains", Server: null };
  const options = { maxBody: "17MB", compress: true, headers };
  const domain = "notes.test";
  assertRoute({ ...options, domain });
  expect(proxy(options, 2222)).toContain("header -Server");
  for (const value of ["\nrespond 200", "\r", "\\", '"', "`", "{path}", "{$HOME}", "\u2028", "\0", "x\u007f"]) {
    expect(() => assertRoute({ domain, headers: { X: value } })).toThrow();
  }
  for (const key of ["-Server", "*", "Foo\n", "a: b", ">Server", "X Y"])
    expect(() => assertRoute({ domain, headers: { [key]: null } })).toThrow();
  for (const bad of [{ headers: { x: "abc", X: null } }, { compress: 1 }, { maxBody: "1MB\n}" }, { maxBody: "0MB" }])
    expect(() => assertRoute({ domain, ...bad } as never)).toThrow();
  expect(() => assertRoute({ compress: true })).toThrow();
  const block = `notes.test {\nrequest_body {\n max_size 17MB\n}\nencode zstd gzip\nheader {\n Strict-Transport-Security "max-age=123; includeSubDomains"\n -Server\n}\nreverse_proxy localhost:8888\n}`;
  checkRoute(block, options);
  checkRoute(block.replace("17MB", "17000000").replace("zstd gzip", "gzip zstd"), options);
  expect(() => checkRoute(block.replace("17MB", "17MiB"), options)).toThrow("maxBody");
  for (const bad of [
    block.replace("17MB", "1.5MB"),
    block.replace("-Server", "X {host}"),
    block.replace("-Server", 'X `{"x":true}`'),
  ])
    expect(() => checkRoute(bad, options)).toThrow(/Unsupported.*Simplify/);
  for (const k of Object.keys(options)) expect(() => checkRoute(block, { ...options, [k]: undefined })).toThrow(k);
});

test("Docker errors keep useful causes and mask credentials", () => {
  const values = ["fakers", "fakers/password", "several\r\nseparate\nlines", "robots", "1", "to"];
  const error =
    "network failed for robots:fakers/password, fakers%2Fpassword, several\\r\\nseparate\\nlines, 127.0.0.1 to separate";
  expect(masked(error, values)).toBe("network failed for ***:***, ***, ***, 127.0.0.1 to ***");
  const image = "tls.test/denied/network@sha256:" + "1".repeat(64);
  const why = (s: string) => pullReason(s, image);
  expect(why("unauthorized: fake")).toContain("refused the login");
  expect(why("404 Not Found")).toContain("digest");
  expect(why("x509 certificate error")).toContain("TLS");
  expect(why("no space left on device")).toContain("disk space");
  expect(why("dial tcp: timeout")).toContain("network");
  expect(why(`GET https://tls.test/v2/denied/network/manifests/x of ${image}: not found`)).toContain("digest");
});
