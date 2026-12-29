import { limitDiagnosticResult } from "@automations/shared";
import type { DeploySmokeInput } from "../input-contracts.ts";
import { deploySmokeExport } from "../deploy-smoke.ts";
import { entryDeps } from "./common.ts";

/**
 * Read-only post-deploy smoke. It prints no personal data and no secrets.
 * Input: { month?: string }. `month` is `YYYY-MM` (default: the current month; at most 12 months back).
 * Other keys are rejected.
 */
export default async function deploySmoke(input: DeploySmokeInput = {}) {
  const deps = await entryDeps();
  return limitDiagnosticResult(await deploySmokeExport({ ...deps, outcomes: deps.counters! }, input));
}