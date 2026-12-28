import { checkKeys, inputObject } from "@tomiwu/librus-watch";
import { INPUT_KEYS } from "../input-contracts.ts";
import type { NoInput } from "../input-contracts.ts";
import { deploySmokeExport } from "../deploy-smoke.ts";
import { entryDeps } from "./common.ts";

/**
 * Runs after the daily `scheduled-check`. It calls the deploy smoke export and rejects when two consecutive
 * scheduled-check runs failed, so Kody can alert.
 * Input: none. Any key is rejected.
 */
export default async function scheduledSmoke(input: NoInput = {}): Promise<{ ok: true; month: string; paymentHeadCount: number }> {
  checkKeys(inputObject(input), INPUT_KEYS["./scheduled-smoke"]);
  const deps = await entryDeps();
  const smoke = await deploySmokeExport({ ...deps, outcomes: deps.counters! });
  if (smoke.scheduledAlert === "two_failures_in_a_row") {
    throw new Error("scheduled-check failed two times in a row");
  }
  return { ok: true, month: smoke.month, paymentHeadCount: smoke.paymentHeadCount };
}