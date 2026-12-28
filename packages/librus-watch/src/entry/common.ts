import { credential } from "kody:runtime";
import { countFetches, createFetchBudget, importCredentialKey, type FetchCounter, type FetchFn } from "@automations/shared";
import { createKodyRuntime, credentialFetch, kodyHost, kodyStorage, loadDeploymentConfig, openSupabase } from "@automations/shared/kody";
import { createCredentialResolver, createSupabaseCredentialStore, createSupabaseStorage } from "@automations/librus-data";
import sendMessage from "kody:@tomiwu/telegram/send-message";
import { splitForTelegram, type Messenger } from "../deliver.ts";
import { mimeOf } from "../message-attachments.ts";
import { sendTelegramDocument } from "../telegram-document.ts";

/**
 * The fetch of the Kody URL credential `telegram-bot` (`https://api.telegram.org/bot<token>`), counted in the counter of
 * the run. The code opens it only for a document upload, so a missing credential does not stop a text or the rest of a run.
 */
async function telegramBotFetch(counter: FetchCounter): Promise<FetchFn> {
  const { fetch, defaultHost } = credentialFetch(await credential("telegram-bot"), "telegram-bot");
  return counter.wrap(fetch, defaultHost);
}

/**
 * Sends to Telegram. Text goes through the external `telegram` package; a long text goes out as several messages.
 * A document is a multipart upload through the Kody URL credential `telegram-bot` (see telegram-document.ts).
 * `counter` is the counter of the run: the upload counts as a fetch of `api.telegram.org`.
 */
export function createTelegramMessenger(counter: FetchCounter): Messenger {
  return {
    async send(chatId, text) {
      for (const part of splitForTelegram(text)) {
        await sendMessage({ chatId, text: part, secretName: "TELEGRAM_BOT_TOKEN", confirm: true });
      }
    },
    async sendDocument(chatId, fileName, document, caption) {
      const fetchFn = await telegramBotFetch(counter);
      await sendTelegramDocument(fetchFn, { chatId, fileName, caption, bytes: document, contentType: mimeOf(fileName) });
    },
  };
}

/**
 * The deployment serves one Family. The Supabase URL, the public Supabase key, the Family ID and the credential key are
 * config in the package storage (set with `./configure` and `./set-supabase-api-key`). The Kody credential `supabase`
 * adds the JWT of the role to each Supabase request; the code opens it one time. The service logins are
 * encrypted rows in Supabase; `runtime.secret(name)` decrypts them. `counter` counts the fetches of Supabase, Librus and
 * the document uploads. `budget` keeps the weekly count of the package (see `fetch-budget.ts` of `@automations/shared`).
 * The Telegram text sends go through the `telegram` package and are not in the count.
 */
export async function entryDeps() {
  const config = await loadDeploymentConfig(kodyStorage());
  const { familyId, credentialKey, fetchReserve } = config;
  const counter = countFetches(kodyHost.fetch);
  const supabase = await openSupabase(config, counter.wrap);
  const resolve = createCredentialResolver(createSupabaseCredentialStore(supabase), await importCredentialKey(credentialKey), familyId);
  const runtime = createKodyRuntime({ ...kodyHost, fetch: counter.fetch }, resolve);
  const budget = createFetchBudget({ store: kodyStorage(), now: () => new Date() });
  return { runtime, storage: createSupabaseStorage(supabase), familyId, counter, nameStore: kodyStorage(), budget, fetchReserve };
}
