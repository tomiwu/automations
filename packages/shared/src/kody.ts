import { credential, packageContext, packageStorage } from "kody:runtime";
import type { FetchFn, LogLevel, Runtime } from "./runtime.ts";
import { DEPLOYMENT_CONFIG_KEYS, permittedKeysText } from "./input-keys.ts";
import { withTransientRetry } from "./transient-retry.ts";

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

/** A Kody credential client, reduced to the parts that the code uses. */
export interface CredentialClientLike {
  readonly hosts: ReadonlyArray<string>;
  fetch(input: string, init?: RequestInit): Promise<Response>;
}

/**
 * The fetch of a Kody credential client and the host of its requests. The result holds no credential value. It throws
 * with the label only when the client has no `fetch` function.
 */
export function credentialFetch(client: CredentialClientLike, label: string): { fetch: FetchFn; defaultHost: string | undefined } {
  if (typeof client?.fetch !== "function") throw new Error(`Kody credential ${label} is not available.`);
  return { fetch: (input, init) => client.fetch(input, init), defaultHost: client.hosts?.[0] };
}

/**
 * Opens a credential and gives its fetch. Kody requires a literal key in the call of `credential(...)`, so the caller
 * passes `open` (`() => credential("name")`). The error text has the label only, never a value or the error of Kody.
 */
export async function openCredentialFetch(label: string, open: () => Promise<CredentialClientLike>): Promise<{ fetch: FetchFn; defaultHost: string | undefined }> {
  const client = await Promise.resolve()
    .then(open)
    .catch(() => {
      throw new Error(`Kody credential ${label} is not available.`);
    });
  return credentialFetch(client, label);
}

/**
 * The fetch of the Kody Key credential need `supabase`. The Key holds a Supabase secret key (`sb_secret_...`) and Kody
 * sends it as the `apikey` header. The code adds no `apikey` and no `authorization` header. Open it one time for each run.
 */
export const openSupabaseFetch = (): Promise<{ fetch: FetchFn; defaultHost: string | undefined }> => openCredentialFetch("supabase", () => credential("supabase"));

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
  /** Hours between two fetches of one ActiveNow Account. Optional; the default is 24. */
  activenowCacheHours?: number;
  /** payments-watch: send the Payment Notifications and reminders as QR photos with Paid and Skip. Optional; default false (text). */
  paymentPhotos?: boolean;
  /** payments-watch: the Dashboard reads the Journal payment heads, not the `payments` table. Optional; default false (table). */
  dashboardReadJournal?: boolean;
  /** payments-watch: make Payments and reminders from the saved organizer ledgers. Optional; default false until the owner approves `./preview-payments`. */
  remindersEnabled?: boolean;
  /** payments-watch: with `remindersEnabled` off, send one Telegram alert a day for a debt or an overdue Payment. Optional; default false. */
  debtAlertsEnabled?: boolean;
  /** Fetches that the watchers keep free in the week for the time-critical jobs. Optional; the default is 150. */
  fetchReserve?: number;
}

export const DEPLOYMENT_CONFIG_KEY = "deployment-config";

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

function debtAlertsOf(value: unknown): { debtAlertsEnabled?: boolean } {
  if (value === undefined) return {};
  if (typeof value !== "boolean") throw new Error("debtAlertsEnabled must be true or false.");
  return { debtAlertsEnabled: value };
}

/** Validates a deployment config. Unknown keys are rejected. */
export function parseDeploymentConfig(raw: unknown): DeploymentConfig {
  const config = configObject(raw);
  return {
    supabaseUrl: projectUrl(config.supabaseUrl),
    familyId: idOf(config.familyId),
    credentialKey: keyOf(config.credentialKey),
    ...hoursOf(config.activenowCacheHours),
    ...photosOf(config.paymentPhotos),
    ...journalReadOf(config.dashboardReadJournal),
    ...remindersOf(config.remindersEnabled),
    ...debtAlertsOf(config.debtAlertsEnabled),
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

/** What `./configure` returns: the config without the key. */
export type SavedConfig = Omit<DeploymentConfig, "credentialKey"> & { credentialKey: "set" };

/** Validates and saves the deployment config. The result never contains the key. */
export async function saveDeploymentConfig(storage: KodyStorage, raw: unknown): Promise<SavedConfig> {
  const config = parseDeploymentConfig(raw);
  await storage.set(DEPLOYMENT_CONFIG_KEY, JSON.stringify(config));
  return { supabaseUrl: config.supabaseUrl, familyId: config.familyId, credentialKey: "set" };
}

/** Only the entry files of the packages import this module. */
export const kodyHost: KodyHost = {
  fetch: (input, init) => fetch(input, init),
  log: (level, message) => console.log(`[${level}] ${message}`),
};

export interface RetryingStorageOptions {
  sleep?: (ms: number) => Promise<void>;
  log?: (level: LogLevel, message: string) => void;
}

/**
 * Wraps a storage so `get` and `set` try again after a transient fault (the D1 overload error of Kody). `set` of one key
 * with one value is idempotent, so a second attempt is safe. The log line has the operation only, never the key or the value.
 */
export function retryingStorage(inner: KodyStorage, options: RetryingStorageOptions = {}): KodyStorage {
  function retry<T>(name: string, operation: () => Promise<T>): Promise<T> {
    return withTransientRetry(operation, { name, ...options });
  }
  return {
    get: (key) => retry("package storage get", () => inner.get(key)),
    set: (key, value) => retry("package storage set", () => inner.set(key, value)),
  };
}

/** The package storage with the retry of transient faults. This is the only place that calls `packageStorage()`. */
export const kodyStorage = (): KodyStorage => retryingStorage(packageStorage(), { log: kodyHost.log });

/** The mount path of the package app (`packageContext.appBasePath` of `kody:runtime`). It is empty outside the app. */
export const kodyAppBasePath = (): string => packageContext?.appBasePath ?? "";
