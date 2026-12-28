/**
 * How a request proves who it is. Two modes:
 * - `{ key }`: the key of the role `automations_watcher`. The code sends it in `apikey` and in `Authorization: Bearer`
 *   (`admin-cli` and the tests).
 * - `{ apiKey }`: the public key of the project (Kody mode). The code sends only `apikey`. The fetch of the Kody
 *   credential `supabase` adds `Authorization: Bearer <JWT of automations_watcher>`.
 */
export type SupabaseAuth = { key: string; apiKey?: undefined } | { apiKey: string; key?: undefined };

/** The auth headers of one request. */
export function supabaseAuthHeaders(auth: SupabaseAuth): Record<string, string> {
  if (auth.apiKey !== undefined) return { apikey: auth.apiKey };
  return { apikey: auth.key, authorization: `Bearer ${auth.key}` };
}
