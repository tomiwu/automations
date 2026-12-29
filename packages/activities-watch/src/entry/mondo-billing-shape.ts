import { limitDiagnosticResult } from "@automations/shared";
import type { NoInput } from "../input-contracts.ts";
import { mondoBillingShapeExport } from "../mondo-billing-shape.ts";
import { entryDeps } from "./common.ts";

/**
 * Read-only probe of the Mondo billing page shape. It writes nothing.
 * Input: none. Any key is rejected.
 */
export default async function mondoBillingShape(input: NoInput = {}) {
  const { runtime, storage, familyId, counter } = await entryDeps();
  return limitDiagnosticResult(await mondoBillingShapeExport({ runtime, storage, familyId, counter }, input));
}
