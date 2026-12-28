import type { StoredSessionsInput } from "../input-contracts.ts";
import { storedSessionsExport } from "../stored-sessions.ts";
import { entryDeps } from "./common.ts";

/**
 * Read-only: the stored Sessions of the Children. It reads Supabase only.
 * Input: { childId?: string, from?: string, to?: string }. `childId` is the UUID of a Child from the ./children export of @tomiwu/librus-watch (not a child name). Without `childId` the result has the Sessions of
 * every Child. `from` and `to` are days as `YYYY-MM-DD` (default: today and 13 days later; at most 60 days apart).
 * Other keys are rejected.
 */
export default async function storedSessions(input: StoredSessionsInput = {}) {
  return storedSessionsExport(await entryDeps(), input);
}
