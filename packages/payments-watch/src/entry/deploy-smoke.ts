import { deploySmokeExport } from "../deploy-smoke.ts";
import { entryDeps } from "./common.ts";

/** Read-only post-deploy smoke. It takes optional `{ month? }`. */
export default async function deploySmoke(input: unknown = {}) {
  const deps = await entryDeps();
  return deploySmokeExport({ ...deps, outcomes: deps.counters! }, input);
}