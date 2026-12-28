import { credential, packageContext, packageStorage, type KodyCredentialClient } from "kody:runtime";
import type { FetchFn, LogLevel, Runtime } from "./runtime.ts";
import { DEPLOYMENT_CONFIG_KEYS, permittedKeysText } from "./input-keys.ts";
import { publicApiKeyOf } from "./supabase-api-key.ts";
import { DEPLOYMENT_CONFIG_KEY } from "./stored-config.ts";

/**
 * The names that `kody:runtime` really exports (seen on Kody on 2026-10-22).
 * Code may import only these names; `kody.test.ts` checks every import of `kody:runtime` against this list.
 */
export const KODY_RUNTIME_EXPORTS = [
  "KodyRuntime",
  "createAuthenticatedFetch",
  "credential",
  "credentials",
  "default",
  "email",
  "events",
  "kody",
  "oauthClientCredentials",
  "packageContext",
  "packageSecrets",
  "packageStorage",
  "packages",
  "secretHeaders",
  "workflows",
] as const;

/** A fetch that Kody applies one credential to, and the host to count a relative URL for. */
export interface CredentialFetch {
  fetch: FetchFn;
  /** The first host of the credential (for example `api.telegram.org`). It is the host of a relative URL. */
  defaultHost: string | undefined;
}

/**
 * Takes the `fetch` of a Kody credential client. The error text has the label only, never a value. The client is
 * opaque: the code does not read the credential, it only sends requests through it.
 */
export function credentialFetch(client: Pick<KodyCredentialClient, "fetch" | "hosts"> | undefined, label: string): CredentialFetch {
  if (typeof client?.fetch !== "function") throw new Error(`Kody credential ${label} is not available.`);
  const bound: FetchFn = (input, init) => client.fetch(input, init);
  return { fetch: bound, defaultHost: client.hosts?.[0] };
}

/**
 * The fetch of the Kody credential need `supabase`: a Key that adds `Authorization: Bearer <JWT of automations_watcher>`
 * to each request. The caller adds the public `apikey` header. Open it one time for each run, not for each request.
 */
export async function openSupabaseFetch(): Promise<CredentialFetch> {
  return credentialFetch(await credential("supabase"), "supabase");
}

/** The key-value storage of the package (`packageStorage()` of `kody:runtime`). */
export interface KodyStorage {
  get(key: string): Promise<unknown>;
  set(key: string, value: string): Promise<unknown>;
}

/** The platform parts that the Kody Runtime uses. */
export interface KodyHost {
  fetch: FetchFn;
  log(level: LogLevel, message: string): void;
}

/**
 * `secret(name)` gives the service credential with this name (for example `accounts.login_secret`). The value comes
 * from `resolveCredential`: on Kody it is the encrypted row in Supabase, decrypted with the credential key.
 */
export function createKodyRuntime(
  host: KodyHost,
  resolveCredential: (name: string) => Promise<string>,
  now: () => Date = () => new Date(),
): Runtime {
  return {
    fetch: (input, init) => host.fetch(input, init),
    secret: (name) => resolveCredential(name),
    now,
    log: (level, message) => host.log(level, message),
    schedule: () => {
      throw new Error("On Kody, schedules are the jobs in package.json (kody.jobs).");
    },
  };
}

/** Plain (non-secret) settings of one deployment. They live in the package storage, not in the code. */
export interface DeploymentConfig {
  supabaseUrl: string;
  familyId: string;
  /** Base64 AES-256 key that decrypts the service credentials in Supabase. Never returned by an export. */
  credentialKey: string;
  /**
   * The public (publishable or anon) key of the Supabase project. It goes in the `apikey` header; the Kody credential
   * `supabase` adds the `Authorization` header. Optional so that old stored configs load; set it with
   * `./set-supabase-api-key`. It is not a secret, but no export returns it.
   */
  supabaseApiKey?: string;
  /** Hours between two fetches of one ActiveNow Account. Optional; the default is 24. */
  activenowCacheHours?: number;
  /** payments-watch: send the Payment Notifications and reminders as QR photos with Paid and Skip. Optional; default false (text). */
  paymentPhotos?: boolean;
  /** payments-watch: the Dashboard reads the Journal payment heads, not the `payments` table. Optional; default false (table). */
  dashboardReadJournal?: boolean;
  /** payments-watch: make Payments and reminders from the saved organizer ledgers. Optional; default false until the owner approves `./preview-payments`. */
  remindersEnabled?: boolean;
  /** Fetches that the watchers keep free in the week for the time-critical jobs. Optional; the default is 150. */
  fetchReserve?: number;
}

export { DEPLOYMENT_CONFIG_KEY };

const CONFIG_KEYS: ReadonlySet<string> = new Set(DEPLOYMENT_CONFIG_KEYS);

function configObject(raw: unknown): Record<string, unknown> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("The config must be an object.");
  const extra = Object.keys(raw).filter((key) => !CONFIG_KEYS.has(key));
  if (extra.length > 0) throw new Error(`Unknown config keys: ${extra.join(", ")}. ${permittedKeysText(DEPLOYMENT_CONFIG_KEYS)}`);
  return raw as Record<string, unknown>;
}

function projectUrl(value: unknown): string {
  const url = typeof value === "string" ? value.replace(/\/+$/, "") : "";
  if (!/^https:\/\/[^/\s]+$/.test(url)) {
    throw new Error("supabaseUrl must be the https project URL, for example https://<ref>.supabase.co");
  }
  return url;
}

function keyOf(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9+/]{43}=$/.test(value)) {
    throw new Error("credentialKey must be 32 bytes in base64 (admin new-credential-key).");
  }
  return value;
}

function idOf(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9-]{1,64}$/.test(value)) throw new Error("familyId must be an ID.");
  return value;
}

function apiKeyOf(value: unknown): { supabaseApiKey?: string } {
  return value === undefined ? {} : { supabaseApiKey: publicApiKeyOf(value) };
}

const MAX_CACHE_HOURS = 720;

function hoursOf(value: unknown): { activenowCacheHours?: number } {
  if (value === undefined) return {};
  const valid = typeof value === "number" && value > 0 && value <= MAX_CACHE_HOURS;
  if (!valid) {
    throw new Error("activenowCacheHours must be a number of hours above 0 and at most 720.");
  }
  return { activenowCacheHours: value };
}

const MAX_RESERVE = 2500;

function reserveOf(value: unknown): { fetchReserve?: number } {
  if (value === undefined) return {};
  if (!Number.isInteger(value) || (value as number) < 0 || (value as number) > MAX_RESERVE) {
    throw new Error("fetchReserve must be a whole number of fetches from 0 to 2500.");
  }
  return { fetchReserve: value as number };
}

function photosOf(value: unknown): { paymentPhotos?: boolean } {
  if (value === undefined) return {};
  if (typeof value !== "boolean") throw new Error("paymentPhotos must be true or false.");
  return { paymentPhotos: value };
}

function journalReadOf(value: unknown): { dashboardReadJournal?: boolean } {
  if (value === undefined) return {};
  if (typeof value !== "boolean") throw new Error("dashboardReadJournal must be true or false.");
  return { dashboardReadJournal: value };
}

function remindersOf(value: unknown): { remindersEnabled?: boolean } {
  if (value === undefined) return {};
  if (typeof value !== "boolean") throw new Error("remindersEnabled must be true or false.");
  return { remindersEnabled: value };
}

/** Validates a deployment config. Unknown keys are rejected. */
export function parseDeploymentConfig(raw: unknown): DeploymentConfig {
  const config = configObject(raw);
  return {
    supabaseUrl: projectUrl(config.supabaseUrl),
    familyId: idOf(config.familyId),
    credentialKey: keyOf(config.credentialKey),
    ...apiKeyOf(config.supabaseApiKey),
    ...hoursOf(config.activenowCacheHours),
    ...photosOf(config.paymentPhotos),
    ...journalReadOf(config.dashboardReadJournal),
    ...remindersOf(config.remindersEnabled),
    ...reserveOf(config.fetchReserve),
  };
}

/** Reads the deployment config. Throws with the fix when it is not set. */
export async function loadDeploymentConfig(storage: KodyStorage): Promise<DeploymentConfig> {
  const stored = await storage.get(DEPLOYMENT_CONFIG_KEY);
  if (stored == null || stored === "") {
    throw new Error("The deployment config is not set. Call the ./configure export with { supabaseUrl, familyId, credentialKey }.");
  }
  return parseDeploymentConfig(typeof stored === "string" ? JSON.parse(stored) : stored);
}

/** What `./configure` returns: the config without the keys. */
export type SavedConfig = Omit<DeploymentConfig, "credentialKey" | "supabaseApiKey"> & { credentialKey: "set" };

/** Validates and saves the deployment config. The result never contains the key. */
export async function saveDeploymentConfig(storage: KodyStorage, raw: unknown): Promise<SavedConfig> {
  const config = parseDeploymentConfig(raw);
  await storage.set(DEPLOYMENT_CONFIG_KEY, JSON.stringify(config));
  return { supabaseUrl: config.supabaseUrl, familyId: config.familyId, credentialKey: "set" };
}

/** The Supabase connection of one run, in Kody mode: the public key goes in `apikey`, the credential adds the JWT. */
export interface KodySupabase {
  url: string;
  apiKey: string;
  fetch: FetchFn;
}

/** The text of the error when the public key is not set. */
export const SUPABASE_API_KEY_MISSING =
  "The Supabase public key is not set. Call the ./set-supabase-api-key export with { supabaseApiKey } (a sb_publishable_ key or the anon JWT).";

/**
 * Opens the Supabase connection of one run. It opens `credential("supabase")` one time. `wrap` puts the fetch in the
 * counter of the run (`FetchCounter.wrap`). It throws, and opens nothing, when the config has no `supabaseApiKey`.
 */
export async function openSupabase(
  config: Pick<DeploymentConfig, "supabaseUrl" | "supabaseApiKey">,
  wrap: (fetchFn: FetchFn, defaultHost?: string) => FetchFn = (fetchFn) => fetchFn,
): Promise<KodySupabase> {
  if (config.supabaseApiKey === undefined) throw new Error(SUPABASE_API_KEY_MISSING);
  const { fetch: supabaseFetch, defaultHost } = await openSupabaseFetch();
  return { url: config.supabaseUrl, apiKey: config.supabaseApiKey, fetch: wrap(supabaseFetch, defaultHost) };
}

/** Only the entry files of the packages import this module. This is the only file that imports `kody:runtime`. */
export const kodyHost: KodyHost = {
  fetch: (input, init) => fetch(input, init),
  log: (level, message) => console.log(`[${level}] ${message}`),
};

export const kodyStorage = (): KodyStorage => packageStorage();

/** The mount path of the package app (`packageContext.appBasePath` of `kody:runtime`). It is empty outside the app. */
export const kodyAppBasePath = (): string => packageContext?.appBasePath ?? "";
