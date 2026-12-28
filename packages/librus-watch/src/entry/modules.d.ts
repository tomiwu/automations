/// <reference path="../../../shared/src/kody-runtime.d.ts" />

declare module "kody:@tomiwu/telegram/send-message" {
  export default function sendMessage(params: Record<string, unknown>): Promise<{ ok: true; messageId: number | null }>;
}

declare module "kody:@tomiwu/payments-watch/telegram-update" {
  export default function telegramUpdate(input: Record<string, unknown>): Promise<{ ok: true }>;
}
