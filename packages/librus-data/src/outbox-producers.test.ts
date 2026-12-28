import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { OUTBOX_PRODUCERS, TELEGRAM_SENDERS } from "./outbox-keys.ts";

const ROOT = join(import.meta.dirname, "../../..");

function productionFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((item) => {
    const path = join(dir, item.name);
    if (item.isDirectory()) return item.name === "node_modules" ? [] : productionFiles(path);
    return /\.(ts|mts)$/.test(item.name) && !/\.(test|d)\.ts$/.test(item.name) ? [path] : [];
  });
}

const files = ["packages", "tools"].flatMap((top) => readdirSync(join(ROOT, top)).flatMap((name) => productionFiles(join(ROOT, top, name))));
const OWN_FILES = /(contract|fixtures|fake-postgrest|memory|supabase|storage)\.ts$|\/test-fixtures/;
const withText = files.map((path) => ({ file: relative(ROOT, path), text: readFileSync(path, "utf8") }));

const writes = (pattern: RegExp, skip = OWN_FILES) => withText.filter(({ file, text }) => !skip.test(file) && pattern.test(text)).map(({ file }) => file);

/** Outbox writes and Telegram calls. A new producer must be in the registry of `outbox-keys.ts`. */
describe("registry of Outbox producers and Telegram senders", () => {
  it("lists every production file that writes the Outbox", () => {
    const registered = OUTBOX_PRODUCERS.map((producer) => producer.file).sort();
    expect(writes(/\.enqueueNotifications?\(/).sort()).toEqual(registered);
  });

  it("lists every production file that calls Telegram", () => {
    const calls = /messenger\.send\(|sendMessage\(|\.sendPayment\(|sendTelegramPhoto\(|client\.call\(|sendDocument\(|api\.telegram\.org\/bot\$|(?<!function )postTelegramMultipart\(/;
    const known = TELEGRAM_SENDERS.map((sender) => sender.file);
    const found = writes(calls);
    expect(found.filter((file) => !known.includes(file))).toEqual([]);
    expect(known.filter((file) => !found.includes(file))).toEqual([]);
  });

  it("gives payments-watch the only payment producer and only payment delivery", () => {
    const payment = OUTBOX_PRODUCERS.filter((producer) => producer.types);
    expect(payment.map((producer) => producer.owner)).toEqual(["payments-watch"]);
    const outside = withText.filter(({ file, text }) => !file.includes("payments-watch") && /paymentNoticeKey|payments-notice:/.test(text));
    expect(outside.map(({ file }) => file).filter((file) => !/outbox-keys\.ts$|index\.ts$/.test(file))).toEqual([]);
  });
});
