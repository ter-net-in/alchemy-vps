import * as Provider from "alchemy/Provider";
import { containerProvider } from "./app-provider.ts";
import { Job, plannedSources } from "./job.ts";
import type { Server } from "./server.ts";

export const jobProvider = (server: Server) => Provider.effect(Job, containerProvider(server, "jobs", plannedSources));
