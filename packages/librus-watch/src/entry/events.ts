import type { EventsInput } from "../input-contracts.ts";
import { eventsExport } from "../exports.ts";
import { entryDeps } from "./common.ts";

/**
 * Read-only: the stored content of the Items of one Child (meetings, days off, trips, Terminarz entries,
 * announcements, messages, grades). It reads Supabase only.
 * Input: { childId?: string, from?: string, to?: string, since?: string }. `childId` is the UUID of a Child from ./children (not a child name). Without `childId` the Family must
 * have one Librus Child. `from` and `to` are days as `YYYY-MM-DD`. `since` is an ISO time (default: 7 days ago).
 * Other keys are rejected.
 */
export default async function events(input: EventsInput = {}) {
  return eventsExport(await entryDeps(), input);
}
