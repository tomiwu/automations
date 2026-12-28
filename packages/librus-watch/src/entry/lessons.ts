import type { ChildInput } from "../input-contracts.ts";
import { lessonsExport } from "../exports.ts";
import { entryDeps } from "./common.ts";

/**
 * Read-only: the Lessons of one Child for the next 14 days.
 * Input: { childId?: string }. `childId` is the UUID of a Child from ./children (not a child name). Without `childId` the Family must have one Librus Child. Other keys are rejected.
 */
export default async function lessons(input: ChildInput = {}) {
  return lessonsExport(await entryDeps(), input);
}
