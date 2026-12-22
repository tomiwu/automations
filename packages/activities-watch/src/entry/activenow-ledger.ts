import { activenowLedgerExport } from "../activenow-ledger-export.ts";
import { entryDeps } from "./common.ts";

/**
 * Read-only diagnostics: the live ActiveNow ledger of each Account. It writes nothing. `entryDeps` wraps the
 * Kody host fetch in a counter before it builds the runtime and the storage, so `fetches` counts both
 * Supabase and ActiveNow.
 */
export default async function activenowLedger(input: unknown = {}) {
  const { runtime, storage, familyId, counter } = await entryDeps();
  return activenowLedgerExport({ runtime, storage, familyId, counter }, input);
}
