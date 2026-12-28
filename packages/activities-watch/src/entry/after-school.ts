import type { AfterSchoolInput } from "../input-contracts.ts";
import { afterSchoolExport } from "../exports.ts";
import { entryDeps } from "./common.ts";

/**
 * Read-only: the after-school section of one Child for one day.
 * Input: { childId: string, day: string, language?: string }. `childId` is the UUID of a Child from the ./children export of @tomiwu/librus-watch (not a child name). `day` is a day as `YYYY-MM-DD`.
 * `language` is `pl` or `en` (default: the default language of the Family).
 * Other keys are rejected.
 */
export default async function afterSchool(input: AfterSchoolInput) {
  return afterSchoolExport(await entryDeps(), input);
}
