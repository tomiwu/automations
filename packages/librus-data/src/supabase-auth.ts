/**
 * The auth headers of a Supabase request.
 * - Kody mode (no `key`): none. The fetch of the Kody credential `supabase` adds `apikey: {value}` (a Supabase secret
 *   key, `sb_secret_...`). The code sets neither `apikey` nor `authorization`: a secret key in `Authorization: Bearer`
 *   fails the JWT check of Supabase.
 * - Key mode (`admin-cli`, tests): `apikey` and `authorization: Bearer` with the key.
 */
export function supabaseAuthHeaders(key: string | undefined): Record<string, string> {
  return key === undefined ? {} : { apikey: key, authorization: `Bearer ${key}` };
}
