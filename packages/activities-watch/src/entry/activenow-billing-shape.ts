import { limitDiagnosticResult } from "@automations/shared";
import type { NoInput } from "../input-contracts.ts";
import { activenowBillingShapeExport } from "../activenow-billing-shape.ts";
import { entryDeps } from "./common.ts";

/**
 * Read-only probe of the ActiveNow billing page shape. It writes nothing.
 * Input: none. Any key is rejected.
 */
export default async function activenowBillingShape(input: NoInput = {}) {
  const { runtime, storage, familyId, counter } = await entryDeps();
  return limitDiagnosticResult(await activenowBillingShapeExport({ runtime, storage, familyId, counter }, input));
}