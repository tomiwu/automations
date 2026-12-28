import { SET_SUPABASE_API_KEY_KEYS, unknownKeysMessage } from "./input-keys.ts";

/** The storage key of the deployment config in the package storage. */
export const DEPLOYMENT_CONFIG_KEY = "deployment-config";

/** The part of the package storage that this module needs. `KodyStorage` of `kody.ts` fits. */
export interface ConfigStorage {
  get(key: string): Promise<unknown>;
  set(key: string, value: string): Promise<unknown>;
}

const SB_PUBLISHABLE = "sb_publishable_";
const KEY_TEXT = /^[A-Za-z0-9_.-]{30,2048}$/;

const isPublishable = (text: string): boolean => text.startsWith(SB_PUBLISHABLE);
const isAnonJwt = (text: string): boolean => text.split(".").length === 3 && jwtRole(text) === "anon";

function jwtRole(value: string): unknown {
  const payload = value.split(".")[1] ?? "";
  try {
    const base64 = payload.replace(/-/g, "+").replace(/_/g, "/");
    return (JSON.parse(atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, "="))) as { role?: unknown }).role;
  } catch {
    return undefined;
  }
}

/**
 * Validates the public key of the Supabase project: a `sb_publishable_` key, or a JWT with the role `anon`. A
 * `sb_secret_` key and a JWT of any other role (for example `service_role` or `automations_watcher`) are refused.
 * The error text never repeats the value.
 */
export function publicApiKeyOf(value: unknown): string {
  const text = typeof value === "string" && KEY_TEXT.test(value) ? value : "";
  if (!isPublishable(text) && !isAnonJwt(text)) {
    throw new Error("supabaseApiKey must be the public key of the project: a sb_publishable_ key, or a JWT with the role anon.");
  }
  return text;
}

function keyOf(input: unknown): string {
  if (typeof input !== "object" || input === null || Array.isArray(input)) throw new Error("Input must be an object.");
  const unknown = Object.keys(input).filter((key) => !(SET_SUPABASE_API_KEY_KEYS as readonly string[]).includes(key));
  if (unknown.length > 0) throw new Error(unknownKeysMessage(unknown, SET_SUPABASE_API_KEY_KEYS));
  return publicApiKeyOf((input as Record<string, unknown>).supabaseApiKey);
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
 * Sets only `supabaseApiKey` in the stored deployment config. The other fields stay as they are: this code does not
 * validate or re-encode them, so it needs no `credentialKey`. It writes nothing when the config is not set or the input
 * is wrong. It returns `{ supabaseApiKey: "set" }`, never the value.
 */
export async function setSupabaseApiKey(storage: ConfigStorage, input: unknown): Promise<{ supabaseApiKey: "set" }> {
  const supabaseApiKey = keyOf(input);
  const stored = await storage.get(DEPLOYMENT_CONFIG_KEY);
  if (stored == null || stored === "") {
    throw new Error("The deployment config is not set. Call the ./configure export with { supabaseUrl, familyId, credentialKey }.");
  }
  await storage.set(DEPLOYMENT_CONFIG_KEY, JSON.stringify({ ...storedObject(stored), supabaseApiKey }));
  return { supabaseApiKey: "set" };
}
