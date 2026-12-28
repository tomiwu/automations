import type { UpcomingInput } from "../input-contracts.ts";
import { upcomingExport } from "../exports.ts";
import { entryDeps } from "./common.ts";

/**
 * Read-only: upcoming homework and tests of one Child.
 * Input: { childId?: string, days?: number }. `childId` is the UUID of a Child from ./children (not a child name). Without `childId` the Family must have one Librus Child.
 * `days` is a whole number 0..60 (default 60). Other keys are rejected.
 */
export default async function upcoming(input: UpcomingInput = {}) {
  return upcomingExport(await entryDeps(), input);
}
