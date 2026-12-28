import { countFetches, createFetchBudget, importCredentialKey } from "@automations/shared";
import { createKodyRuntime, kodyHost, kodyStorage, loadDeploymentConfig, openSupabase } from "@automations/shared/kody";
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

/**
 * The deployment serves one Family. The Supabase URL, the public Supabase key, the Family ID and the credential key are
 * config in the package storage (set with `./configure` and `./set-supabase-api-key`). The Kody credential `supabase`
 * adds the JWT of the role to each Supabase request; the code opens it one time. The service logins are
 * encrypted rows in Supabase; `runtime.secret(name)` decrypts them.
 */
export async function entryDeps() {
  const config = await loadDeploymentConfig(kodyStorage());
  const { familyId, credentialKey, activenowCacheHours, fetchReserve } = config;
  const counter = countFetches(kodyHost.fetch);
  const supabase = await openSupabase(config, counter.wrap);
  const resolve = createCredentialResolver(createSupabaseCredentialStore(supabase), await importCredentialKey(credentialKey), familyId);
  const runtime = createKodyRuntime({ ...kodyHost, fetch: counter.fetch }, resolve);
  const activeNow = { store: kodyStorage(), ...(activenowCacheHours === undefined ? {} : { ttlMs: activenowCacheHours * 3_600_000 }) };
  const budget = createFetchBudget({ store: kodyStorage(), now: () => new Date() });
  return { runtime, storage: createSupabaseStorage(supabase), familyId, activeNow, counter, budget, fetchReserve };
}
