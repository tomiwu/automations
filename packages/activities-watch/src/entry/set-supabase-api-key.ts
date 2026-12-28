import type { SetSupabaseApiKeyInput } from "../input-contracts.ts";
import { setSupabaseApiKey } from "@automations/shared";
import { kodyStorage } from "@automations/shared/kody";

/**
 * Sets only `supabaseApiKey` in the stored deployment config. Only the owner calls it through Kody (the same access as
 * `./configure`). It needs no `credentialKey`: the other stored fields stay as they are. Call it once on a deployment
 * that was configured before this field existed.
 * Input: { supabaseApiKey: string }. The value is the public key of the Supabase project: a `sb_publishable_` key, or the
 * anon JWT. A `sb_secret_` key, and a JWT of the role `service_role` or `automations_watcher`, are rejected. Any other key is rejected.
 *
 * @param input - `{ supabaseApiKey }`, the public key.
 * @returns `{ supabaseApiKey: "set" }`. It never returns the value or the config.
 *
 * @example
 * import setSupabaseApiKey from "kody:@tomiwu/activities-watch/set-supabase-api-key";
 * await setSupabaseApiKey({ supabaseApiKey: "<sb_publishable_ key>" });
 */
export default function setSupabaseApiKeyEntry(input: SetSupabaseApiKeyInput): Promise<{ supabaseApiKey: "set" }> {
  return setSupabaseApiKey(kodyStorage(), input);
}
