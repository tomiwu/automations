import { credential } from "kody:runtime";
import { importCredentialKey, type FetchFn } from "@automations/shared";
import { createKodyRuntime, credentialFetch, kodyHost, kodyStorage, loadDeploymentConfig, openSupabase, type KodyHost } from "@automations/shared/kody";
import { createCredentialResolver, createSupabaseCredentialStore, createSupabaseStorage } from "@automations/librus-data";
import { splitForTelegram, type Messenger } from "@tomiwu/librus-watch";
import { loadDashboardAllowlist } from "../dashboard-config.ts";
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
 * The deployment serves one Family. The Supabase URL, the public Supabase key, the Family ID and the credential key are
 * config in the package storage (set with `./configure` and `./set-supabase-api-key`). The Kody credential `supabase`
 * adds the JWT of the role to each Supabase request; the code opens it one time. The service logins are
 * encrypted rows in Supabase; `runtime.secret(name)` decrypts them. `host` is the fetch and the log of the services.
 */
export async function entryDeps(host: KodyHost = kodyHost) {
  const config = await loadDeploymentConfig(kodyStorage());
  const { familyId, credentialKey, paymentPhotos = false, dashboardReadJournal = false, remindersEnabled = false } = config;
  const supabase = await openSupabase(config);
  const resolve = createCredentialResolver(createSupabaseCredentialStore(supabase), await importCredentialKey(credentialKey), familyId);
  const runtime = createKodyRuntime(host, resolve);
  return {
    runtime,
    storage: createSupabaseStorage(supabase),
    familyId,
    paymentPhotos,
    remindersEnabled,
    journalPrimary: dashboardReadJournal,
    counters: kodyStorage(),
  };
}

/** Dependencies for the Dashboard app: the storage, the Family and the allowlist from the package storage. */
export async function dashboardDeps(): Promise<DashboardDeps> {
  const { storage, familyId, journalPrimary = false } = await entryDeps();
  return {
    storage,
    familyId,
    allowlist: await loadDashboardAllowlist(kodyStorage()),
    now: () => new Date(),
    readJournal: journalPrimary,
    journalPrimary,
  };
}

/**
 * The fetch of the Kody URL credential `telegram-bot` (`https://api.telegram.org/bot<token>`). The code opens it only
 * for a photo upload, so a missing credential does not stop a text or the rest of a run.
 */
async function telegramBotFetch(): Promise<FetchFn> {
  return credentialFetch(await credential("telegram-bot"), "telegram-bot").fetch;
}

/**
 * Calls the bot API. `sendPhoto` is a multipart upload through the Kody URL credential `telegram-bot` (the `request`
 * export takes JSON only, so it cannot carry the PNG). The other methods go through the external `telegram` package.
 */
export const telegramClient: TelegramClient = {
  async call(method, params) {
    if (method === "sendPhoto") return sendTelegramPhoto(await telegramBotFetch(), params);
    await request({ method, params, secretName: "TELEGRAM_BOT_TOKEN", confirm: true });
  },
};

/** Dependencies for the `telegram-update` webhook. */
export async function updateDeps(): Promise<UpdateDeps> {
  const { runtime, storage, familyId, journalPrimary = false } = await entryDeps();
  return {
    callback: { familyId, storage, client: telegramClient, journalPrimary },
    log: (message) => runtime.log("info", message),
  };
}
