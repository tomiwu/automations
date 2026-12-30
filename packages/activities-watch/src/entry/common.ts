import { countFetches, createFetchBudget, importCredentialKey } from "@automations/shared";
import { createKodyRuntime, kodyHost, kodyStorage, loadDeploymentConfig, openSupabaseFetch } from "@automations/shared/kody";
import { createCredentialResolver, createSupabaseCredentialStore, createSupabaseStorage } from "@automations/librus-data";
import { splitForTelegram, type Messenger } from "@tomiwu/librus-watch";
import sendMessage from "kody:@tomiwu/telegram/send-message";

/** Sends to Telegram through the external `telegram` package. A long text goes out as several messages. */
export const telegramMessenger: Messenger = {
  async send(chatId, text) {
    for (const part of splitForTelegram(text)) {
      await sendMessage({ chatId, text: part, secretName: "TELEGRAM_BOT_TOKEN", confirm: true });
    }
  },
};

/** The package storage, for the shape diagnostics of the ledger. It needs no config and makes no request. */
export const diagnosticsStore = () => kodyStorage();

/**
 * The deployment serves one Family. The Supabase URL, the Family ID and the credential key are config in the
 * package storage (set with `./configure`). Supabase requests go through the fetch of the Kody Key credential `supabase` (a Supabase secret key that Kody sends as the `apikey` header; the code sets no auth header). It is opened one time for each run. The service logins are
 * encrypted rows in Supabase; `runtime.secret(name)` decrypts them.
 */
export async function entryDeps() {
  const { supabaseUrl, familyId, credentialKey, activenowCacheHours, fetchReserve } = await loadDeploymentConfig(kodyStorage());
  const counter = countFetches(kodyHost.fetch);
  const opened = await openSupabaseFetch();
  const supabase = { url: supabaseUrl, fetch: counter.wrap(opened.fetch, opened.defaultHost), log: kodyHost.log };
  const resolve = createCredentialResolver(createSupabaseCredentialStore(supabase), await importCredentialKey(credentialKey), familyId);
  const runtime = createKodyRuntime({ ...kodyHost, fetch: counter.fetch }, resolve);
  const activeNow = { store: kodyStorage(), ...(activenowCacheHours === undefined ? {} : { ttlMs: activenowCacheHours * 3_600_000 }) };
  const budget = createFetchBudget({ store: kodyStorage(), now: () => new Date() });
  return { runtime, storage: createSupabaseStorage(supabase), familyId, activeNow, counter, budget, fetchReserve, diagnostics: diagnosticsStore() };
}
