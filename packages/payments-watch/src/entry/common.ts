import { credential } from "kody:runtime";
import { countFetches, importCredentialKey, type FetchCounter } from "@automations/shared";
import { createKodyRuntime, kodyHost, kodyStorage, loadDeploymentConfig, openCredentialFetch, openSupabaseFetch, type KodyHost } from "@automations/shared/kody";
import { createCredentialResolver, createSupabaseCredentialStore, createSupabaseStorage } from "@automations/librus-data";
import { splitForTelegram, type Messenger } from "@tomiwu/librus-watch";
import { loadDashboardAllowlist } from "../dashboard-config.ts";
import { loadDueDayRules } from "../due-day-rules.ts";
import type { DashboardDeps } from "../dashboard.ts";
import sendMessage from "kody:@tomiwu/telegram/send-message";
import request from "kody:@tomiwu/telegram/request";
import type { TelegramClient } from "../notifier.ts";
import { sendTelegramPhoto } from "../telegram-photo.ts";
import type { UpdateDeps } from "../telegram-update.ts";

/** Sends to Telegram through the external `telegram` package. A long text goes out as several messages. */
export const telegramMessenger: Messenger = {
  async send(chatId, text) {
    for (const part of splitForTelegram(text)) {
      await sendMessage({ chatId, text: part, secretName: "TELEGRAM_BOT_TOKEN", confirm: true });
    }
  },
};

/**
 * The deployment serves one Family. The Supabase URL, the Family ID and the credential key are config in the
 * package storage (set with `./configure`). Supabase requests go through the fetch of the Kody Key credential `supabase` (a Supabase secret key that Kody sends as the `apikey` header; the code sets no auth header). It is opened one time for each run. The service logins are
 * encrypted rows in Supabase; `runtime.secret(name)` decrypts them.
 * `host` is the fetch of the run. `counter` counts every fetch (Supabase, the services and the photo uploads).
 */
export async function entryDeps(host: KodyHost = kodyHost) {
  const { supabaseUrl, familyId, credentialKey, paymentPhotos = false, dashboardReadJournal = false, remindersEnabled = false, debtAlertsEnabled = false } =
    await loadDeploymentConfig(kodyStorage());
  const dueDayRules = await loadDueDayRules(kodyStorage());
  const counter = countFetches(host.fetch);
  const opened = await openSupabaseFetch();
  const supabase = { url: supabaseUrl, fetch: counter.wrap(opened.fetch, opened.defaultHost), log: host.log };
  const resolve = createCredentialResolver(createSupabaseCredentialStore(supabase), await importCredentialKey(credentialKey), familyId);
  const runtime = createKodyRuntime({ ...host, fetch: counter.fetch }, resolve);
  return {
    runtime,
    counter,
    storage: createSupabaseStorage(supabase),
    familyId,
    paymentPhotos,
    remindersEnabled,
    debtAlertsEnabled,
    dueDayRules,
    journalPrimary: dashboardReadJournal,
    counters: kodyStorage(),
  };
}

/** Dependencies for the Dashboard app: the storage, the Family and the allowlist from the package storage. */
export async function dashboardDeps(): Promise<DashboardDeps> {
  const { storage, familyId, journalPrimary = false, dueDayRules } = await entryDeps();
  return {
    storage,
    familyId,
    allowlist: await loadDashboardAllowlist(kodyStorage()),
    dueDayRules,
    now: () => new Date(),
    readJournal: journalPrimary,
    journalPrimary,
  };
}

/**
 * Calls the bot API. `sendPhoto` is a multipart upload through the fetch of the Kody URL credential `telegram-bot`
 * (`https://api.telegram.org/bot<token>`; the `request` export takes JSON only, so it cannot carry the PNG). The
 * credential is opened only when a photo goes out. Its fetches count in `counter` (host `api.telegram.org`). The
 * other methods go through the external `telegram` package.
 */
export function createTelegramClient(counter: FetchCounter): TelegramClient {
  return {
    async call(method, params) {
      if (method === "sendPhoto") {
        const { fetch, defaultHost } = await openCredentialFetch("telegram-bot", () => credential("telegram-bot"));
        return sendTelegramPhoto(counter.wrap(fetch, defaultHost), params);
      }
      await request({ method, params, secretName: "TELEGRAM_BOT_TOKEN", confirm: true });
    },
  };
}

/** Dependencies for the `telegram-update` webhook. */
export async function updateDeps(): Promise<UpdateDeps> {
  const { runtime, storage, familyId, counter, journalPrimary = false } = await entryDeps();
  return {
    callback: { familyId, storage, client: createTelegramClient(counter), journalPrimary },
    log: (message) => runtime.log("info", message),
  };
}
