import type { ConfigureInput } from "../input-contracts.ts";
import { kodyStorage, saveDeploymentConfig, type SavedConfig } from "@automations/shared/kody";

/**
 * Saves the deployment config of this package: the Supabase project URL, the Family ID and the
 * credential key (base64, from `admin new-credential-key`). Only the owner calls it; never pass the key through an agent.
 * Call it once after the first deploy (and again to rotate the key).
 *
 * Input: { supabaseUrl: string, familyId: string, credentialKey: string, supabaseApiKey?: string, activenowCacheHours?: number, fetchReserve?: number, paymentPhotos?: boolean, dashboardReadJournal?: boolean, remindersEnabled?: boolean }.
 * `supabaseUrl` is the https project URL. `familyId` is the Family ID. `credentialKey` is 32 bytes in base64. `supabaseApiKey` is the public key of the project (`sb_publishable_...` or the anon JWT); `./set-supabase-api-key` changes it alone.
 * `activenowCacheHours` (default 24) is the time between two ActiveNow fetches of one Account. Unknown keys are rejected.
 *
 * @param input - The deployment config.
 * @returns The saved config without the key.
 *
 * @example
 * import configure from "kody:@tomiwu/activities-watch/configure";
 * await configure({ supabaseUrl: "https://<ref>.supabase.co", familyId: "<family id>", credentialKey: "<base64 key>" });
 */
export default async function configure(input: ConfigureInput): Promise<SavedConfig> {
  return saveDeploymentConfig(kodyStorage(), input);
}
