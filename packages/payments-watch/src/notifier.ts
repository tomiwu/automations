import type { Fee, Payment } from "@automations/librus-data";
import { t, type Child, type FetchFn, type Recipient } from "@automations/shared";
import { debtAlertText } from "./debt-alert.ts";
import { captionKeyOf, dueDateOf, formatAmount, reminderMarkerKeyOf } from "./payment-wording.ts";
import type { ZbpQr } from "./zbp.ts";

export interface PaymentNotice {
  child: Child;
  fee: Fee;
  payment: Payment;
  /** True for the reminder. The caption then starts with the reminder marker. */
  reminder?: boolean;
  /** True for a debt alert (#361). The text then says that the organizer shows a debt or an overdue payment. */
  debt?: boolean;
}

/**
 * Delivers a Payment to a Recipient. Watcher code knows only this port. Gives the Telegram message ID when known.
 * With a QR code it sends a photo. With `null` it sends a text message (organizer, child, amount, due date when known,
 * the buttons and the panel link when there is one). Both have the buttons Paid and Skip.
 */
export interface Notifier {
  sendPayment(recipient: Recipient, notice: PaymentNotice, qr: ZbpQr | null): Promise<number | void>;
}

export type TelegramParams = Record<string, string | number | boolean | Uint8Array | object>;

/** Calls one method of the Telegram bot API. It gives the result of the call, when there is one. */
export interface TelegramClient {
  call(method: string, params: TelegramParams): Promise<unknown>;
}

export function messageIdOf(response: unknown): number | undefined {
  const record = (response ?? {}) as Record<string, unknown>;
  const id = record.message_id ?? record.messageId;
  return typeof id === "number" ? id : record.result === undefined ? undefined : messageIdOf(record.result);
}

function differingConfigAmount({ fee, payment }: PaymentNotice): number | undefined {
  const configured = fee.amounts[payment.month];
  if (payment.amountSource !== "page" || !configured || configured === payment.amount) return undefined;
  return configured;
}

function captionOf(recipient: Recipient, notice: PaymentNotice): string {
  const { child, fee, payment } = notice;
  if (notice.debt) return debtAlertText(recipient, child, fee, payment);
  const language = recipient.language;
  const lines = [
    ...(notice.reminder ? [t(language, reminderMarkerKeyOf(fee))] : []),
    t(language, captionKeyOf(fee), {
      child: child.name,
      organizer: fee.organizer,
      month: payment.month,
      amount: formatAmount(payment.amount),
      date: dueDateOf(fee, payment.month),
      source: t(language, `payment.source.${payment.amountSource}`),
    }),
  ];
  const configured = differingConfigAmount(notice);
  if (configured !== undefined) {
    lines.push(
      t(language, "payment.amounts_differ", { page: formatAmount(payment.amount), config: formatAmount(configured) }),
    );
  }
  return lines.join("\n");
}

function buttonsOf(recipient: Recipient, payment: Payment) {
  return {
    inline_keyboard: [
      [
        { text: t(recipient.language, "payment.button.paid"), callback_data: `pay:${payment.id}:paid` },
        { text: t(recipient.language, "payment.button.skip"), callback_data: `pay:${payment.id}:skip` },
      ],
    ],
  };
}

function textOf(recipient: Recipient, notice: PaymentNotice): string {
  const caption = captionOf(recipient, notice);
  const url = notice.fee.paymentUrl;
  return url ? `${caption}\n${t(recipient.language, "payment.panel_link", { url })}` : caption;
}

/**
 * The v1 adapter. It sends the QR code as a photo with a caption and the buttons `Paid` and `Skip`. Without a QR code
 * it sends a text message with the same buttons, and the panel link when the Fee has one.
 */
export function createTelegramNotifier(client: TelegramClient): Notifier {
  return {
    async sendPayment(recipient, notice, qr) {
      const common = { chat_id: recipient.telegram_chat_id, reply_markup: buttonsOf(recipient, notice.payment) };
      if (qr === null) return messageIdOf(await client.call("sendMessage", { ...common, text: textOf(recipient, notice) }));
      return messageIdOf(await client.call("sendPhoto", { ...common, photo: qr.png, caption: captionOf(recipient, notice) }));
    },
  };
}

function formOf(params: TelegramParams): FormData {
  const form = new FormData();
  for (const [name, value] of Object.entries(params)) {
    if (value instanceof Uint8Array) form.append(name, new Blob([value as BlobPart], { type: "image/png" }), `${name}.png`);
    else form.append(name, typeof value === "object" ? JSON.stringify(value) : String(value));
  }
  return form;
}

/** Calls the bot API with `fetch`. The error message never contains the token. */
export function createTelegramHttpClient(fetchFn: FetchFn, token: string): TelegramClient {
  return {
    async call(method, params) {
      const response = await fetchFn(`https://api.telegram.org/bot${token}/${method}`, {
        method: "POST",
        body: formOf(params),
      });
      if (!response.ok) throw new Error(`Telegram ${method} failed with status ${response.status}`);
      return response.json().catch(() => undefined);
    },
  };
}
