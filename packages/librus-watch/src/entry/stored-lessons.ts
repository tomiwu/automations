import type { StoredLessonsInput } from "../input-contracts.ts";
import { storedLessonsExport } from "../stored-lessons.ts";
import { entryDeps } from "./common.ts";

/**
 * Read-only: the stored Lessons and homework of one Child. It reads Supabase only.
 * Input: { childId?: string, from?: string, to?: string }. `childId` is the UUID of a Child from ./children (not a child name). Without `childId` the Family must have one Librus
 * Child. `from` and `to` are days as `YYYY-MM-DD` (default: today and 13 days later; at most 60 days apart).
 * Other keys are rejected.
 */
export default async function storedLessons(input: StoredLessonsInput = {}) {
  return storedLessonsExport(await entryDeps(), input);
}
