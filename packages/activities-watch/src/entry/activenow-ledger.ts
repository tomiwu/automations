import type { ActivenowLedgerInput } from "../input-contracts.ts";
import { activenowLedgerExport } from "../activenow-ledger-export.ts";
import { entryDeps } from "./common.ts";

/**
 * Read-only diagnostics: the live ActiveNow ledger of each Account. It writes nothing. `entryDeps` wraps the
 * Kody host fetch in a counter before it builds the runtime and the storage, so `fetches` counts both
 * Supabase and ActiveNow.
 * Input: { monthsBack?: number }. `monthsBack` is a whole number 1..6 (default 3): how many months the read covers.
 * Other keys are rejected.
 */
export default async function activenowLedger(input: ActivenowLedgerInput = {}) {
  const { runtime, storage, familyId, counter } = await entryDeps();
  return activenowLedgerExport({ runtime, storage, familyId, counter }, input);
}
