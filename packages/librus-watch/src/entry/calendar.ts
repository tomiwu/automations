import type { ChildInput } from "../input-contracts.ts";
import { calendarExport } from "../exports.ts";
import { entryDeps } from "./common.ts";

/**
 * Read-only: the Lessons of the next 14 days with the homework and tests of the same days, in one read with one
 * Librus login.
 * Input: { childId?: string }. `childId` is the UUID of a Child from ./children (not a child name). Without `childId` the Family must have one Librus Child. Other keys are rejected.
 */
export default async function calendar(input: ChildInput = {}) {
  return calendarExport(await entryDeps(), input);
}
