/** The keys that `./configure` accepts in the deployment config. `kody.ts` rejects every other key. */
export const DEPLOYMENT_CONFIG_KEYS = [
  "supabaseUrl",
  "familyId",
  "credentialKey",
  "supabaseApiKey",
  "activenowCacheHours",
  "fetchReserve",
  "paymentPhotos",
  "dashboardReadJournal",
  "remindersEnabled",
] as const;

/** The keys of the `./set-supabase-api-key` export of each watcher package. */
export const SET_SUPABASE_API_KEY_KEYS = ["supabaseApiKey"] as const;

/** The text that tells a caller which keys an export accepts. An empty list gives `Permitted keys: none.` */
export function permittedKeysText(allowed: readonly string[]): string {
  return `Permitted keys: ${allowed.length === 0 ? "none" : allowed.join(", ")}.`;
}

/** The error text for input keys that an export does not accept. It lists the keys that the export accepts. */
export function unknownKeysMessage(unknown: readonly string[], allowed: readonly string[]): string {
  return `Unknown input key(s): ${unknown.join(", ")}. ${permittedKeysText(allowed)}`;
}

/** The error text for a `childId` that is not in the config. It does not repeat the value of the caller. */
export const UNKNOWN_CHILD_MESSAGE =
  "Unknown child. childId must be the UUID of a Child from the ./children export (not a child name).";
