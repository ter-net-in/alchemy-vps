import { Resource } from "alchemy";
import type { Providers } from "./server.ts";

export interface StaticSiteProps {
  /** The built folder, relative to where you run Alchemy. Every non-hidden file is public. */
  dir: string;
  /** Must already point to the server. Caddy gets the certificate. */
  domain: string;
  /** Serve index.html for missing page paths without a dot. */
  spa?: boolean;
  /** File in dir to serve with status 404, for example "404.html". */
  notFound?: string;
}

export interface StaticSiteAttributes {
  url: string;
  domain: string;
  release: number;
}

export type StaticSite = Resource<"Vps.StaticSite", StaticSiteProps, StaticSiteAttributes, never, Providers>;
/** A folder of public files served directly by Caddy. */
export const StaticSite = Resource<StaticSite>("Vps.StaticSite");
