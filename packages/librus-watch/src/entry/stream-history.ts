import type { StreamHistoryInput } from "../input-contracts.ts";
import { streamHistoryExport } from "../stream-history.ts";
import { entryDeps } from "./common.ts";

/**
 * Read-only: the Journal events of one stream, oldest first. It reads Supabase only.
 * Input: { stream: string }. `stream` is the name of one Journal stream, at most 300 characters. Other keys are rejected.
 */
export default async function streamHistory(input: StreamHistoryInput) {
  return streamHistoryExport(await entryDeps(), input);
}
