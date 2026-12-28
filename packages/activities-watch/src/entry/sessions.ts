import type { NoInput } from "../input-contracts.ts";
import { sessionsExport } from "../exports.ts";
import { entryDeps } from "./common.ts";

/**
 * Read-only: every Session of every Child for the next 14 days.
 * Input: none. Any key is rejected.
 */
export default async function sessions(input: NoInput = {}) {
  return sessionsExport(await entryDeps(), input);
}
