// What the package exports. Another version of Alchemy can miss a module that we import. Bun's own error for that says
// nothing about versions, so name them here.
import { forUser, mismatch } from "./versions.ts";

export const { App, Database, host, HostdError, Job, Providers, StaticSite } = await import("./index.ts").catch(
  (e: Error) => {
    const found = mismatch();
    throw found ? forUser(`${found} This version cannot be loaded at all: ${e.message}`) : e;
  },
);
