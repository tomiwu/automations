import type { Fee, Payment, StorageAdapter } from "@automations/librus-data";
import { t, type Config, type Language, type MessageKey, type Recipient } from "@automations/shared";
import { loadDashboardPayments } from "./dashboard-source.ts";
import { decidePayment } from "./decision.ts";
import { listEffectiveFees } from "./effective-fees.ts";
import type { TelegramClient } from "./notifier.ts";

const PREFIX = "pay:";

export interface CallbackQuery {
  id: string;
  data: string;
  chatId: string;
  messageId: number;
  caption?: string;
  /** The text of a message that has no photo (a Payment sent as text). */
  text?: string;
}

export interface CallbackDeps {
  familyId: string;
  storage: StorageAdapter;
  client: TelegramClient;
  /** When true, Payments come from the Journal and decisions skip the projection table. */
  journalPrimary?: boolean;
}

type Decision = "paid" | "skipped";

interface Parsed {
  paymentId: string;
  decision: Decision;
}

const DATA_PATTERN = /^pay:([^:]+):(paid|skip)$/;

function parse(data: string): Parsed | undefined {
  const [, paymentId, action] = DATA_PATTERN.exec(data) ?? [];
  if (!paymentId || !action) return undefined;
  return { paymentId, decision: action === "paid" ? "paid" : "skipped" };
}

async function answer(deps: CallbackDeps, query: CallbackQuery, language: Language, key: MessageKey): Promise<void> {
  await deps.client.call("answerCallbackQuery", {
    callback_query_id: query.id,
    text: t(language, key),
    show_alert: true,
  });
}

async function showStatus(deps: CallbackDeps, query: CallbackQuery, recipient: Recipient, decision: Decision): Promise<void> {
  const status = t(recipient.language, `payment.status.${decision}`);
  await deps.client.call("answerCallbackQuery", { callback_query_id: query.id, text: status });
  const base = { chat_id: query.chatId, message_id: query.messageId, reply_markup: { inline_keyboard: [] } };
  if (query.caption === undefined && query.text !== undefined) {
    await deps.client.call("editMessageText", { ...base, text: `${query.text}\n${status}` });
    return;
  }
  await deps.client.call("editMessageCaption", { ...base, caption: query.caption ? `${query.caption}\n${status}` : status });
}

function recipientOf(config: Config, query: CallbackQuery, fee: Fee): Recipient | undefined {
  return config.recipients.find(
    (candidate) => candidate.telegram_chat_id === query.chatId && candidate.child_ids.includes(fee.childId),
  );
}

function languageOf(config: Config, query: CallbackQuery): Language {
  const chat = config.recipients.find((candidate) => candidate.telegram_chat_id === query.chatId);
  return chat?.language ?? config.family.default_language;
}

async function findCallbackPayment(deps: CallbackDeps, paymentId: string, fees: readonly Fee[]): Promise<Payment | undefined> {
  const journalPrimary = deps.journalPrimary ?? false;
  const fromJournal = await loadDashboardPayments(deps.storage, deps.familyId, fees, journalPrimary);
  const matched = fromJournal.find((candidate) => candidate.id === paymentId);
  if (matched || !journalPrimary) return matched;
  return (await deps.storage.listPayments(deps.familyId)).find((candidate) => candidate.id === paymentId);
}

/** The Payment of the press and its Fee, from the one effective Fee list. */
async function subjectOf(deps: CallbackDeps, paymentId: string): Promise<{ payment: Payment; fee: Fee } | undefined> {
  const fees = await listEffectiveFees(deps.storage, deps.familyId, { journalPrimary: deps.journalPrimary ?? false });
  const payment = await findCallbackPayment(deps, paymentId, fees);
  const fee = payment && fees.find((candidate) => candidate.id === payment.feeId);
  return payment && fee ? { payment, fee } : undefined;
}

async function decide(deps: CallbackDeps, query: CallbackQuery, config: Config, parsed: Parsed): Promise<void> {
  const language = languageOf(config, query);
  const subject = await subjectOf(deps, parsed.paymentId);
  if (!subject) return answer(deps, query, language, "payment.callback.unknown");
  const { payment, fee } = subject;
  const recipient = recipientOf(config, query, fee);
  if (!recipient) return answer(deps, query, language, "payment.callback.denied");
  return apply(deps, query, recipient, parsed, { payment, fee });
}

async function apply(
  deps: CallbackDeps,
  query: CallbackQuery,
  recipient: Recipient,
  parsed: Parsed,
  subject: { payment: Payment; fee: Fee },
): Promise<void> {
  const { storage, familyId } = deps;
  if (subject.payment.status === "cancelled") return answer(deps, query, recipient.language, "payment.callback.cancelled");
  const journalPrimary = deps.journalPrimary ?? false;
  if (
    await decidePayment({
      storage,
      familyId,
      ...subject,
      decision: parsed.decision,
      decidedBy: query.chatId,
      confirmationSource: "parent_telegram",
      at: new Date(),
      journalPrimary,
    })
  ) {
    return showStatus(deps, query, recipient, parsed.decision);
  }
  return answer(deps, query, recipient.language, "payment.callback.already");
}

/**
 * Handles a `pay:<payment id>:paid|skip` button press. Returns false when the data is not a `pay:` callback.
 * Only a Recipient of the Child of the Fee can change the Payment. The first press appends the decision event
 * to the Journal, sets the status, edits the message and removes the buttons. A later press changes nothing.
 */
export async function handlePaymentCallback(deps: CallbackDeps, query: CallbackQuery): Promise<boolean> {
  if (!query.data.startsWith(PREFIX)) return false;
  const config = await deps.storage.loadConfig(deps.familyId);
  const parsed = parse(query.data);
  if (parsed) await decide(deps, query, config, parsed);
  else await answer(deps, query, config.family.default_language, "payment.callback.unknown");
  return true;
}
