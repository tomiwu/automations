/** The storage key of the deployment config in the package storage. */
export const DEPLOYMENT_CONFIG_KEY = "deployment-config";

/** The part of the package storage that this module needs. `KodyStorage` of `kody.ts` fits. */
export interface ConfigStorage {
  get(key: string): Promise<unknown>;
  set(key: string, value: string): Promise<unknown>;
}

const INVALID_STORED = "The stored deployment config is not a valid JSON object.";

function parseStored(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    // The parser message can quote the text, and the text holds the credential key. Do not pass it on.
    throw new Error(INVALID_STORED);
  }
}

function storedObject(stored: unknown): Record<string, unknown> {
  const value = typeof stored === "string" ? parseStored(stored) : stored;
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(INVALID_STORED);
  return value as Record<string, unknown>;
}

/**
 * Sets some fields in the stored deployment config. The other fields stay as they are: this code does not validate or
 * re-encode them, so it needs no `credentialKey`. It writes nothing when the config is not set or not a JSON object.
 */
export async function patchStoredConfig(storage: ConfigStorage, patch: Record<string, unknown>): Promise<void> {
  const stored = await storage.get(DEPLOYMENT_CONFIG_KEY);
  if (stored == null || stored === "") {
    throw new Error("The deployment config is not set. Call the ./configure export with { supabaseUrl, familyId, credentialKey }.");
  }
  await storage.set(DEPLOYMENT_CONFIG_KEY, JSON.stringify({ ...storedObject(stored), ...patch }));
}
