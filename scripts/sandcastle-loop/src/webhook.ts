// The loop events webhook. The URL and the key are in a file outside .sandcastle/.env (LOOP_WEBHOOK_FILE).
// The body is signed with HMAC-SHA256 (header X-Loop-Signature), so the key never goes over the network.
// A failed send never stops the loop. The log never shows the URL or the key.
import { createHmac } from "node:crypto";

export const EVENTS = ["pr_opened", "ci_failed", "loop_idle", "loop_crashed", "done"] as const;
export type LoopEvent = (typeof EVENTS)[number];

export interface WebhookConfig {
  url: string;
  key: string;
}

const ASSIGNMENT = /^\s*(LOOP_WEBHOOK_URL|LOOP_WEBHOOK_KEY)=(.*)$/;

function valueOf(text: string, name: string): string {
  const line = text.split("\n").map((l) => ASSIGNMENT.exec(l)).filter((m) => m?.[1] === name).at(-1);
  return (line?.[2] ?? "").trim().replace(/^(["'])(.*)\1$/, "$2");
}

/** Read LOOP_WEBHOOK_URL and LOOP_WEBHOOK_KEY from dotenv text. Without both: `undefined` (the webhook is off). */
export function parseWebhookFile(text: string): WebhookConfig | undefined {
  const url = valueOf(text, "LOOP_WEBHOOK_URL");
  const key = valueOf(text, "LOOP_WEBHOOK_KEY");
  return url.startsWith("https://") && key ? { url, key } : undefined;
}

export type EventData = { repo?: string; issue?: number; pr?: string; message?: string; exit_code?: number };

/** The JSON body. Text goes through `redact`, so a secret in a message never leaves the box. */
export function eventBody(event: LoopEvent, data: EventData, at: Date, redact: (text: string) => string): string {
  return redact(JSON.stringify({ event, at: at.toISOString(), ...data }));
}

export function signature(key: string, body: string): string {
  return `sha256=${createHmac("sha256", key).update(body).digest("hex")}`;
}

export interface WebhookDeps {
  fetch: (url: string, init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal }) => Promise<{ ok: boolean; status: number }>;
  redact: (text: string) => string;
  now: () => Date;
  log: (line: string) => void;
  timeoutMs: number;
}

/** Send one event. It returns true when the receiver answers with a 2xx status. It never throws. */
export async function sendEvent(config: WebhookConfig | undefined, event: LoopEvent, data: EventData, deps: WebhookDeps): Promise<boolean> {
  if (!config) return false;
  const body = eventBody(event, data, deps.now(), deps.redact);
  try {
    const response = await deps.fetch(config.url, {
      method: "POST",
      headers: { "content-type": "application/json", "x-loop-event": event, "x-loop-signature": signature(config.key, body) },
      body,
      signal: AbortSignal.timeout(deps.timeoutMs),
    });
    if (!response.ok) deps.log(`Webhook ${event}: the receiver answered ${response.status}.`);
    return response.ok;
  } catch (error) {
    deps.log(`Webhook ${event} failed: ${deps.redact(error instanceof Error ? error.name : "error")}.`);
    return false;
  }
}
