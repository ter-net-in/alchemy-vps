/** Only trusted engine code chooses Docker arguments, paths and images. */
export interface Service {
  tag: string;
  mount: string;
  memory: number;
  user: string;
  command: string[];
  env?: string[];
  stopSignal?: string;
  /** Size of /dev/shm in bytes. It counts towards `memory` when it is used. @default 64 MB, from Docker */
  sharedMemory?: number;
}

/** An optional callback can configure a temporary server before its clean shutdown. */
export type Initialize = (
  command: string[],
  configure?: (container: string) => Promise<void>,
  asRoot?: boolean,
) => Promise<void>;

export interface Engine<Settings extends { version: string } = { version: string }> {
  /** Validated and normalized. Stored in SQLite without credentials. */
  settings: Settings;
  warning?: string;
  /** Omit for a database that runs in the app. */
  service?: Service;
  /** Needed with a service. A command that keeps a read-only mount while the server is stopped, even across consecutive prunes. */
  holdVolume?: string[];
  /** Only on a new, unexposed volume. run() uses the service image, without a network. */
  prepare?(directory: string, run: Initialize, password: string): Promise<void>;
  /** When replacing the server, finish any offline upgrade before bringing up the new one. */
  upgrade?(directory: string, run: Initialize): Promise<void>;
  /** A known volume must still contain the data this engine needs. */
  check(directory: string): void;
  /** Wait until the server answers, so after any recovery. With `helper` nothing restarts it: give up when it stopped. */
  started?(container: string, helper?: boolean): Promise<void>;
  /** The new server cannot open what this older version leaves after a crash. Refuse the change instead of trying. */
  needsCleanStop?(from: string): boolean;
  /** Wait for startup and set the password of the login. Only first boot may create the login and database. */
  ready?(container: string, password: string, first: boolean): Promise<void>;
  /**
   * Read-only check of the application database, including on an otherwise unchanged plan. Throw Refused when data is
   * missing. Any other error means that a deploy may repair it. Not called for an engine without a service.
   */
  verify?(container: string, password: string): Promise<void>;
  /** The value of one app variable and, for a file database, its mount point in the app. */
  bind(host: string, password: string): { value: string; mount?: string };
}
