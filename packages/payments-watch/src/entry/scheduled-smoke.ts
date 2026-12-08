import { deploySmokeExport } from "../deploy-smoke.ts";
import { entryDeps } from "./common.ts";

/**
 * Runs after the daily `scheduled-check`. It calls the deploy smoke export and rejects when two consecutive
 * scheduled-check runs failed, so Kody can alert.
 */
export default async function scheduledSmoke(input: unknown = {}): Promise<{ ok: true; month: string; paymentHeadCount: number }> {
  if (typeof input !== "object" || input === null || Object.keys(input).length > 0) {
    throw new Error("This export takes no input.");
  }
  const deps = await entryDeps();
  const smoke = await deploySmokeExport({ ...deps, outcomes: deps.counters! });
  if (smoke.scheduledAlert === "two_failures_in_a_row") {
    throw new Error("scheduled-check failed two times in a row");
  }
  return { ok: true, month: smoke.month, paymentHeadCount: smoke.paymentHeadCount };
}