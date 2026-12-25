import type { HeldLease } from "../protocol.ts";

export function assertFields(data: unknown, allowed: string[], error: string): asserts data is Record<string, unknown> {
  if (!data || typeof data !== "object" || Array.isArray(data) || Object.keys(data).some((k) => !allowed.includes(k)))
    throw new Refused(400, error);
}

export interface Asked {
  readonly request: Request;
  readonly method: string;
  readonly path: string;
  readonly query: URLSearchParams;
  /** Parsed JSON. Written by a client, so check every field. */
  readonly body: any;
  readonly held: readonly HeldLease[];
  /** The project that asks, or null for an old client. `underLease` checks it; a request without a lease needs `checkOwner`. */
  readonly project: string | null;
  /** Who asks, for messages. Not proof of anything. */
  readonly client: string;
}

/** Refuse with `Refused`. An answer must begin within 10 seconds, because Bun ends a silent request after that. */
export type Handler = (asked: Asked) => Response | Promise<Response>;

/** A request that is refused with a reason the user can act on. */
export class Refused extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}
