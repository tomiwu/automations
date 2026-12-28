import type { ConfigureInput } from "../input-contracts.ts";
import { kodyStorage, saveDeploymentConfig, type SavedConfig } from "@automations/shared/kody";
import { saveDashboardAllowlist, type DashboardUser } from "../dashboard-config.ts";

/**
 * Saves the deployment config of this package: the Supabase project URL, the Family ID and the
 * credential key (base64, from `admin new-credential-key`). Only the owner calls it; never pass the key through an agent.
 * Call it once after the first deploy (and again to rotate the key).
 * The optional `allowlist` is the list of Dashboard users, `{ user, tokenDigest }` with the SHA-256 of the login
 * token in hex. Without it, the saved allowlist stays as it is.
 *
 * Input: { supabaseUrl: string, familyId: string, credentialKey: string, supabaseApiKey?: string, activenowCacheHours?: number, fetchReserve?: number, paymentPhotos?: boolean, dashboardReadJournal?: boolean, remindersEnabled?: boolean, allowlist?: { user: string, tokenDigest: string }[] }.
 * `supabaseUrl` is the https project URL. `familyId` is the Family ID. `credentialKey` is 32 bytes in base64. `supabaseApiKey` is the public key of the project (`sb_publishable_...` or the anon JWT); `./set-supabase-api-key` changes it alone. Unknown keys are rejected.
 *
 * @param input - The deployment config and the optional Dashboard allowlist.
 * @returns The saved config without the key, and the saved Dashboard users when given.
 *
 * @example
 * import configure from "kody:@tomiwu/payments-watch/configure";
 * await configure({ supabaseUrl: "https://<ref>.supabase.co", familyId: "<family id>", credentialKey: "<base64 key>" });
 */
export default async function configure(input: ConfigureInput): Promise<SavedConfig & { allowlist?: string[] }> {
  if (typeof input !== "object" || input === null) return saveDeploymentConfig(kodyStorage(), input);
  const { allowlist, ...rest } = input as unknown as Record<string, unknown>;
  const saved = await saveDeploymentConfig(kodyStorage(), rest);
  if (allowlist === undefined) return saved;
  const users: DashboardUser[] = await saveDashboardAllowlist(kodyStorage(), allowlist);
  return { ...saved, allowlist: users.map((entry) => entry.user) };
}
