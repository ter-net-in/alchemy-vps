// What the laptop, CI and the server agree on. Plain data only.

/** Raised when an older client or server could misunderstand a request. */
export const PROTOCOL = 1;
/** A server that does not understand tokens must refuse a request carrying one. */
export const GRANTS_PROTOCOL = 2;

export interface AppRef {
  readonly stack: string;
  readonly stage: string;
  /** Alchemy's full resource name inside the stack. */
  readonly app: string;
}

/** GET /logs returns one JSON record per line, followed by an end or an error. */
export interface LogLine {
  readonly timestamp: string;
  readonly message: string;
}

export type LogRecord = LogLine | { end: true } | { error: string };
export const MAX_LOG_LINES = 10_000;

export interface VolumeSpec {
  readonly name: string;
  readonly path: string;
  /** Files that a backup must copy as SQLite databases. */
  readonly sqlite?: readonly string[];
}

export interface AppSpec extends ContainerSpec {
  readonly maxBody?: string;
  readonly compress?: boolean;
  readonly headers?: Readonly<Record<string, string | null>>;
  readonly domain?: string;
  readonly alsoAt?: readonly string[];
  readonly redirectFrom?: readonly string[];
  readonly port?: number;
  readonly health: string;
  readonly healthSeconds: number;
  readonly strategy: "replace";
}

export interface ContainerSpec {
  readonly readOnly?: boolean;
  readonly tmpfs?: Readonly<Record<string, { size: string; exec?: boolean }>>;
  readonly dropCapabilities?: boolean;
  readonly command?: readonly string[];
  readonly externalNetworks?: readonly string[];
  readonly envFrom?: readonly string[];
  /** Pinned: `name@sha256:...`, `sha256:...` for an image that is already on the server, or `source:...` for one that hostd built. */
  readonly image: string;
  readonly volumes: readonly VolumeSpec[];
  readonly networks?: readonly string[];
  readonly memory?: string;
  readonly cpus?: number;
  readonly env: Readonly<Record<string, string>>;
  /** Kept apart from `env`, so they are never shown, logged or returned. */
  readonly secrets: Readonly<Record<string, string>>;
  readonly databases?: Readonly<Record<string, string>>;
}

export interface JobSpec extends ContainerSpec {
  readonly schedule: string;
  readonly timeZone?: string;
  readonly timeoutMinutes?: number;
}

export interface JobRun {
  readonly id: number;
  readonly release: number;
  readonly start: string;
  readonly durationMs: number;
  readonly result: string;
  readonly exitCode: number | null;
  readonly manual: boolean;
}

export interface JobStatus {
  readonly schedule: string;
  readonly timeZone: string;
  readonly next: string | null;
  readonly runs: readonly JobRun[];
}

export interface DatabaseRef {
  readonly stack: string;
  readonly stage: string;
  readonly name: string;
}

export interface DatabaseComparison {
  readonly warning?: string;
  readonly active: boolean;
  readonly same: boolean;
  readonly restart: boolean;
  /** For a new database: the ones that this stack and stage already have. */
  readonly others?: readonly string[];
}

export interface DatabaseStatus extends DatabaseRef {
  readonly id: string;
  readonly engine: string;
  readonly version: string;
  readonly image: string | null;
  readonly state: "active" | "kept" | "deleting";
  readonly bytes: number | null;
  readonly error: string | null;
}

export interface DatabaseChange {
  readonly done: boolean;
  readonly error: string | null;
}

export interface SiteFile {
  readonly path: string;
  readonly size: number;
  readonly hash: string;
}

export interface SiteSpec {
  readonly domain: string;
  readonly source: string;
  readonly spa?: boolean;
  readonly notFound?: string;
}

export interface BuildView {
  /** `missing`: send the source. */
  readonly state: "missing" | "waiting" | "building" | "ready" | "failed";
  /** What a running build is doing. */
  readonly step: string;
  /** Why it failed, with the last lines that Docker printed. */
  readonly error: string | null;
}

export interface StartBuild {
  /** The hash of everything that decides the image. */
  readonly source: string;
  readonly upload: string;
  /** Of the archive, to notice a damaged upload. */
  readonly sha256: string;
  readonly dockerfile: string;
  readonly target?: string;
  readonly args: Readonly<Record<string, string>>;
}

export interface OpView {
  readonly id: number;
  /** `return`: a site that was moved to us goes back to its old container. */
  readonly kind: "release" | "delete" | "return" | "site" | "site-delete" | "job" | "job-delete";
  readonly app: AppRef;
  readonly phase: string;
  readonly settled: boolean;
  readonly error: string | null;
  /** Its container is gone, but the end of its log is still available. */
  readonly hasLogs?: true;
  /** Set when a person rolled back: the release whose settings are used again. */
  readonly rollbackOf: number | null;
  readonly domain?: string;
  readonly alsoAt?: readonly string[];
  readonly redirectFrom?: readonly string[];
  readonly image: string;
  readonly source?: string;
  readonly client: string;
  readonly at: string;
}

export interface Comparison {
  /** Opaque, only used between plan and apply. */
  readonly envVersion?: string;
  /** What is live now, or null when the app does not exist on the server. */
  readonly live: OpView | null;
  /** Is the live release exactly what was asked for? */
  readonly same: boolean;
}

export interface AppStatus {
  readonly live: OpView;
  readonly running: boolean;
  readonly job?: JobStatus;
  /** Docker reported an out-of-memory kill during this release, possibly before an automatic restart. */
  readonly oomKilled?: boolean;
  /** The primary domain's certificate, also understood by older clients. */
  readonly certificate?: "ready" | "pending";
  readonly certificates?: Readonly<Record<string, "ready" | "pending">>;
  /** Releases that a rollback can return to, newest first. */
  readonly kept: readonly OpView[];
}

export interface Identity {
  readonly serverGrants?: true;
  readonly serverId: string;
  readonly protocol: number;
  readonly version: string;
  readonly stackNames?: true;
}

export interface StackOwner {
  readonly stack: string;
  readonly stage: string;
  readonly project: string;
  readonly since: string;
  /** Number of the lease that registered the project. Dates alone can repeat. */
  readonly registration: number;
}

/** Project names are public, appear in HTTP headers and can be copied into commands. */
export const validProject = (name: unknown): name is string =>
  typeof name === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,95}$/.test(name);

/** What `take-over` asks on the server, as root. */
export interface TakeOverCommand {
  /** `look` also searches a site that was not handed over yet. */
  readonly action: "look" | "view" | "prepare" | "restore" | "finish";
  readonly domain: string;
  /** Folders of the old container that are not taken along. */
  readonly leave?: readonly string[];
}

export interface TakeOverView {
  readonly state: "preparing" | "waiting" | "moved" | "finishing";
  readonly file: string;
  readonly block: string;
  /** The app that has the site now. */
  readonly ref?: AppRef;
  readonly live: boolean;
  readonly container?: string;
  readonly volumes?: readonly string[];
}

export interface OldSite {
  readonly options?: Pick<AppSpec, "maxBody" | "compress" | "headers">;
  readonly file: string;
  readonly block: string;
  /** Directives of the block that our own route does not have. */
  readonly extras: readonly string[];
  readonly container: string;
  readonly port: number;
  readonly volumes: readonly { readonly volume: string; readonly path: string }[];
  /** Only the names. */
  readonly env: readonly string[];
}

export interface HeldLease {
  readonly number: number;
  readonly token: string;
  /** Filled in by hostd from the request header. */
  readonly project?: string | null;
}
