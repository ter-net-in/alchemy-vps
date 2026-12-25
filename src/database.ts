import { Resource } from "alchemy";
import type { DatabaseProps } from "./hostd/engines/index.ts";
import type { Providers } from "./server.ts";

export type { DatabaseProps };

export interface DatabaseAttributes {
  /** Use this in an app's `databases` setting. The login stays on the server. */
  name: string;
}

export type Database = Resource<"Vps.Database", DatabaseProps, DatabaseAttributes, never, Providers>;
/** A private database. Removing it from the stack stops it and keeps its data. */
export const Database = Resource<Database>("Vps.Database");
