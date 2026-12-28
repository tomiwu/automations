import type { NoInput } from "../input-contracts.ts";
import { childrenExport } from "../exports.ts";
import { entryDeps } from "./common.ts";

/**
 * Read-only: the id, name and calendar_id of every Child. Use the `id` as `childId` in the other exports.
 * Input: none. Any key is rejected.
 */
export default async function children(input: NoInput = {}) {
  return childrenExport(await entryDeps(), input);
}
