import { kodyStorage } from "@automations/shared/kody";
import type { SetTransferProfilesInput } from "../input-contracts.ts";
import { saveTransferProfiles } from "../transfer-profiles.ts";

/**
 * Replaces the private transfer profiles in the package storage. Only the owner calls it through Kody. It needs no `credentialKey` and does not change the deployment config or its flags. It writes nothing to Supabase.
 * Input: { profiles: object[] }. Each profile has `accountId`, `recipientName`, `nrb` (26 digits with a correct checksum; spaces are removed), `titleTemplate`, `recipientConfirmed` and `titleConfirmed`, and optional `nip`, `payerId`, `group`, `source`, `validFrom` and `checkedAt`. The template may use `{childName}`, `{payerId}`, `{group}`, `{monthName}` and `{MM/YYYY}` only. An empty list removes every profile. An invalid profile, an unknown key or a repeated `accountId` fails the call, with the Account ID in the error (never the NRB), and nothing is saved.
 *
 * @param input - `{ profiles: [...] }`.
 * @returns `{ profiles }`: for each saved profile `accountId`, `recipientConfirmed`, `titleConfirmed` and `nrbLast4`. It never returns the full NRB or the recipient.
 */
export default function setTransferProfiles(input: SetTransferProfilesInput): Promise<{ profiles: { accountId: string; recipientConfirmed: boolean; titleConfirmed: boolean; nrbLast4: string }[] }> {
  return saveTransferProfiles(kodyStorage(), input);
}
