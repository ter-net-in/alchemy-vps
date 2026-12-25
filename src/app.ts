import { Resource } from "alchemy";
import * as Redacted from "effect/Redacted";
import type { DockerfileSource } from "./context.ts";
import type { AppSpec, ContainerSpec, VolumeSpec } from "./protocol.ts";
import type { Providers } from "./server.ts";

export interface ContainerProps {
  /** Mount the root filesystem read-only. Volumes and tmpfs stay writable. */
  readOnly?: boolean;
  /** In-memory folders. Programs cannot run there unless you set exec. */
  tmpfs?: ContainerSpec["tmpfs"];
  /** Drop all Linux capabilities. */
  dropCapabilities?: boolean;
  /** Replace the image's CMD, keeping its entrypoint. Arguments are public. */
  command?: readonly string[];
  /** Docker networks the owner already runs on the server. */
  externalNetworks?: readonly string[];
  /** Names granted by the owner. Later files win, then explicit env. */
  envFrom?: readonly string[];
  /**
   * `{ context: "." }` builds a Dockerfile on the server. Or a prebuilt image, pinned to its digest because tags can
   * move: `{ image: "ghcr.io/acme/api@sha256:..." }`.
   */
  source: DockerfileSource | { image: string };
  /** Folders that survive releases. They are kept when you remove the app from your code. */
  volumes?: VolumeSpec[];
  /** Private networks shared with other apps in this stack and stage. */
  networks?: readonly string[];
  /** Hard limit without swap, e.g. "512m" or "1g". */
  memory?: string;
  /** CPU time in cores, e.g. 0.5 for half a core. */
  cpus?: number;
  /** Plain values are treated as public. Wrap secrets in Effect's `Redacted`. */
  env?: Record<string, string | Redacted.Redacted<string>>;
  /** Map environment variables to database names. Only the server sees their connection strings. */
  databases?: Record<string, string>;
}

interface AppSettings extends ContainerProps {
  /** A path that answers with a 2xx or 3xx status once the app is ready. @default "/" */
  health?: string;
  /** How long a new version may take to become healthy. @default 60 */
  healthSeconds?: number;
  /** `replace` never runs two versions at once, so the site is down for a moment during a release. */
  strategy: "replace";
}

export type AppProps = AppSettings &
  (
    | {
        /** Limit the request body, for example "17MB". */
        maxBody?: string;
        /** Offer zstd and gzip. */
        compress?: boolean;
        /** Set a response header, or remove it with null. */
        headers?: Record<string, string | null>;
        /** Must already point to the server. Caddy gets the certificate. */
        domain: string;
        /** Other domains that serve this app. */
        alsoAt?: readonly string[];
        /** Permanent redirects to the primary domain, keeping the path and query. */
        redirectFrom?: readonly string[];
        /** The port the app listens on inside its container. */
        port: number;
      }
    | {
        /** Without a domain the app is private. */
        domain?: never;
        maxBody?: never;
        compress?: never;
        headers?: never;
        alsoAt?: never;
        redirectFrom?: never;
        /** Checked directly. Omit for a worker that must stay running for ten seconds. */
        port?: number;
      }
  );

export interface AppAttributes {
  url?: string;
  domain?: string;
  /** The release that is live, for `alchemy-vps rollback --to`. */
  release: number;
}

export type App = Resource<"Vps.App", AppProps, AppAttributes, never, Providers>;
/** A public or private container app on your server. */
export const App = Resource<App>("Vps.App");

/** `image` is what `source` comes down to: a pinned image, or the hash of all files. */
export function toSpec(props: AppProps, image: string): AppSpec {
  return {
    ...(props.maxBody !== undefined && { maxBody: props.maxBody }),
    ...(props.compress !== undefined && { compress: props.compress }),
    ...(props.headers !== undefined && { headers: props.headers }),
    ...(props.domain === undefined ? {} : { domain: props.domain.toLowerCase() }),
    ...(props.alsoAt === undefined ? {} : { alsoAt: props.alsoAt.map((d) => d.toLowerCase()).sort() }),
    ...(props.redirectFrom === undefined
      ? {}
      : { redirectFrom: props.redirectFrom.map((d) => d.toLowerCase()).sort() }),
    ...(props.port === undefined ? {} : { port: props.port }),
    health: props.health ?? "/",
    healthSeconds: props.healthSeconds ?? 60,
    strategy: props.strategy,
    ...containerSpec(props, image),
  };
}

export function containerSpec(props: ContainerProps, image: string): ContainerSpec {
  const all = Object.entries(props.env ?? {});
  return {
    image,
    volumes: props.volumes ?? [],
    ...(props.readOnly !== undefined && { readOnly: props.readOnly }),
    ...(props.dropCapabilities !== undefined && { dropCapabilities: props.dropCapabilities }),
    ...(props.tmpfs !== undefined && { tmpfs: props.tmpfs }),
    ...(props.command !== undefined && { command: props.command }),
    ...(props.envFrom !== undefined && { envFrom: props.envFrom }),
    ...(props.externalNetworks !== undefined && { externalNetworks: props.externalNetworks }),
    ...(props.networks !== undefined && { networks: props.networks }),
    ...(props.memory !== undefined && { memory: props.memory }),
    ...(props.cpus !== undefined && { cpus: props.cpus }),
    env: Object.fromEntries(all.filter((e): e is [string, string] => !Redacted.isRedacted(e[1]))),
    secrets: Object.fromEntries(all.flatMap(([k, v]) => (Redacted.isRedacted(v) ? [[k, Redacted.value(v)]] : []))),
    ...(props.databases === undefined ? {} : { databases: props.databases }),
  };
}
