import { limitDiagnosticResult } from "@automations/shared";
import type { NoInput } from "../input-contracts.ts";
import { eduskyBillingShapeExport } from "../edusky-billing-shape.ts";
import { entryDeps } from "./common.ts";

/**
 * Read-only probe of the Edusky billing data shape. It writes nothing.
 * Input: none. Any key is rejected.
 */
export default async function eduskyBillingShape(input: NoInput = {}) {
  const { runtime, storage, familyId, counter } = await entryDeps();
  return limitDiagnosticResult(await eduskyBillingShapeExport({ runtime, storage, familyId, counter }, input));
}
