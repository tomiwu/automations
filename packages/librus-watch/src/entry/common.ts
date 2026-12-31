import { credential } from "kody:runtime";
import { countFetches, createFetchBudget, importCredentialKey, type FetchCounter } from "@automations/shared";
import { createKodyRuntime, kodyHost, kodyStorage, loadDeploymentConfig, openCredentialFetch, openSupabaseFetch } from "@automations/shared/kody";
import { createCredentialResolver, createSupabaseCredentialStore, createSupabaseStorage } from "@automations/librus-data";
import sendMessage from "kody:@tomiwu/telegram/send-message";
import { splitForTelegram, type Messenger } from "../deliver.ts";
import { mimeOf } from "../message-attachments.ts";
import { sendTelegramDocument } from "../telegram-document.ts";

/**
 * Sends to Telegram. Text goes through the external `telegram` package; a long text goes out as several messages.
 * A document is a multipart upload through the fetch of the Kody URL credential `telegram-bot` (`https://api.telegram.org/bot<token>`).
 * The credential is opened only when a document goes out, so a missing credential does not stop the text messages.
 * Its fetches count in `counter` (host `api.telegram.org`).
 */
export function createTelegramMessenger(counter: FetchCounter): Messenger {
  return {
    async send(chatId, text) {
      for (const part of splitForTelegram(text)) {
        await sendMessage({ chatId, text: part, secretName: "TELEGRAM_BOT_TOKEN", confirm: true });
      }
    },
    async sendDocument(chatId, fileName, document, caption) {
      const { fetch, defaultHost } = await openCredentialFetch("telegram-bot", () => credential("telegram-bot"));
      await sendTelegramDocument(counter.wrap(fetch, defaultHost), { chatId, fileName, caption, bytes: document, contentType: mimeOf(fileName) });
    },
  };
}

/**
 * The deployment serves one Family. The Supabase URL, the Family ID and the credential key are config in the
 * package storage (set with `./configure`). Supabase requests go through the fetch of the Kody Key credential `supabase` (a Supabase secret key that Kody sends as the `apikey` header; the code sets no auth header). It is opened one time for each run. The service logins are
 * encrypted rows in Supabase; `runtime.secret(name)` decrypts them. `counter` counts the fetches of Supabase and
 * Librus. `budget` keeps the weekly count of the package (see `fetch-budget.ts` of `@automations/shared`). The text sends go through the `telegram` package and are not in the count; the document uploads are.
 */
export async function entryDeps() {
  const { supabaseUrl, familyId, credentialKey, fetchReserve } = await loadDeploymentConfig(kodyStorage());
  const counter = countFetches(kodyHost.fetch);
  const opened = await openSupabaseFetch();
  const supabase = { url: supabaseUrl, fetch: counter.wrap(opened.fetch, opened.defaultHost), log: kodyHost.log };
  const resolve = createCredentialResolver(createSupabaseCredentialStore(supabase), await importCredentialKey(credentialKey), familyId);
  const runtime = createKodyRuntime({ ...kodyHost, fetch: counter.fetch }, resolve);
  const budget = createFetchBudget({ store: kodyStorage(), now: () => new Date() });
  return { runtime, storage: createSupabaseStorage(supabase), familyId, counter, nameStore: kodyStorage(), markerStore: kodyStorage(), budget, fetchReserve };
}
