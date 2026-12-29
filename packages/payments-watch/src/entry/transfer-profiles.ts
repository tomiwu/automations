import { kodyStorage } from "@automations/shared/kody";
import type { TransferProfilesInput } from "../input-contracts.ts";
import { transferProfilesExport } from "../transfer-profiles.ts";

/**
 * Read-only: the private transfer profiles of the organizer Accounts. It reads the package storage only (no fetch) and writes nothing.
 * Input: none. Any key is rejected.
 * Returns `{ profiles, invalidAccountIds }`. Each profile has only `accountId`, `recipientConfirmed`, `titleConfirmed` and `nrbLast4` (the last 4 digits of the NRB). It never returns the full NRB, the NIP, the recipient or the title template. `invalidAccountIds` lists the stored profiles that fail the checks and are not used.
 */
export default function transferProfiles(input: TransferProfilesInput = {}) {
  return transferProfilesExport(kodyStorage(), input);
}
