import type { KodyStorage } from "@automations/shared/kody";
import { checkKeys, inputObject } from "@tomiwu/librus-watch";
import { INPUT_KEYS } from "./input-contracts.ts";

// The storage key of `saveDeploymentConfig`. Only a type import of `@automations/shared/kody` is safe here: its value import loads `kody:runtime`.
const DEPLOYMENT_CONFIG_KEY = "deployment-config";
const FLAG = "dashboardReadJournal";

function flagOf(input: unknown): boolean {
  const object = inputObject(input);
  checkKeys(object, INPUT_KEYS["./set-dashboard-read-journal"]);
  if (typeof object[FLAG] !== "boolean") throw new Error(`${FLAG} must be true or false.`);
  return object[FLAG];
}

const INVALID_STORED = "The stored deployment config is not a valid JSON object.";

function parseStored(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    // The parser message can quote the text, and the text holds the key. Do not pass it on.
    throw new Error(INVALID_STORED);
  }
}

function storedObject(stored: unknown): Record<string, unknown> {
  const value = typeof stored === "string" ? parseStored(stored) : stored;
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(INVALID_STORED);
  return value as Record<string, unknown>;
}

/**
 * Sets only `dashboardReadJournal` in the stored deployment config. The other fields stay as they are: this code does
 * not validate or re-encode them, so it needs no `credentialKey`. It returns only the new flag value.
 */
export async function setDashboardReadJournal(storage: KodyStorage, input: unknown): Promise<{ dashboardReadJournal: boolean }> {
  const flag = flagOf(input);
  const stored = await storage.get(DEPLOYMENT_CONFIG_KEY);
  if (stored == null || stored === "") {
    throw new Error("The deployment config is not set. Call the ./configure export with { supabaseUrl, familyId, credentialKey }.");
  }
  const config = storedObject(stored);
  await storage.set(DEPLOYMENT_CONFIG_KEY, JSON.stringify({ ...config, [FLAG]: flag }));
  return { dashboardReadJournal: flag };
}
