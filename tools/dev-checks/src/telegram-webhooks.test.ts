import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

// One Telegram bot token has one webhook (#348). `librus-watch` owns the Kody webhook `telegram`, and Kody has an
// approved endpoint for that name. `payments-watch` keeps its own webhook declaration, but the owner never mints or
// registers it: `librus-watch` forwards the `pay:` presses to it. This test fails when a package declares a new
// webhook, when a permitted one changes, or when the `librus-watch` webhook `telegram` is removed.
const root = fileURLToPath(new URL("../../../", import.meta.url));
const packagesDir = join(root, "packages");

interface Webhook {
  name: string;
  export: string;
  responseMode?: string;
  verification?: { type?: string };
}

interface Manifest {
  exports: Record<string, string>;
  kody?: { webhooks?: Webhook[]; dependencies?: Record<string, string> };
}

const PERMITTED = [
  { package: "librus-watch", name: "telegram", export: "./telegram" },
  { package: "payments-watch", name: "telegram-update", export: "./telegram-update" },
];

const manifestOf = (pkg: string): Manifest => JSON.parse(readFileSync(join(packagesDir, pkg, "package.json"), "utf8")) as Manifest;
const packages = readdirSync(packagesDir).sort();

const declared = packages.flatMap((pkg) =>
  (manifestOf(pkg).kody?.webhooks ?? []).map((webhook) => ({ package: pkg, name: webhook.name, export: webhook.export })),
);

describe("Telegram webhook declarations", () => {
  it("lists exactly the permitted declarations", () => {
    expect(declared).toEqual(PERMITTED);
  });

  it("keeps the librus-watch webhook `telegram` with ack and url-secret verification", () => {
    const webhook = manifestOf("librus-watch").kody?.webhooks?.find((candidate) => candidate.name === "telegram");
    expect(webhook).toMatchObject({ export: "./telegram", responseMode: "ack", verification: { type: "url-secret" } });
  });

  it.each(PERMITTED)("$package: the webhook $name points to an export of the package", (permitted) => {
    expect(manifestOf(permitted.package).exports[permitted.export]).toBeDefined();
  });

  it("declares the Kody dependency of librus-watch on payments-watch, and no build dependency", () => {
    const manifest = manifestOf("librus-watch") as Manifest & { dependencies?: Record<string, string> };
    expect(manifest.kody?.dependencies?.["@tomiwu/payments-watch"]).toBe("*");
    expect(Object.keys(manifest.dependencies ?? {})).not.toContain("@tomiwu/payments-watch");
  });
});

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((item) => {
    const path = join(dir, item.name);
    if (item.isDirectory()) return item.name === "node_modules" || item.name === "fixtures" || item.name === "test-fixtures" ? [] : sourceFiles(path);
    return /\.ts$/.test(item.name) && !/\.test\.ts$|test-fixtures\.ts$/.test(item.name) ? [path] : [];
  });
}

/** The prefix (up to the first colon, with the colon) of each `callback_data` template in the code. */
function callbackPrefixes(): string[] {
  const found = packages.flatMap((pkg) =>
    sourceFiles(join(packagesDir, pkg, "src")).flatMap((file) =>
      [...readFileSync(file, "utf8").matchAll(/callback_data:\s*[`"']([^`"'$:]*:)/g)].map((match) => match[1] ?? ""),
    ),
  );
  return [...new Set(found)].sort();
}

describe("callback routing table", () => {
  it("has a route for every callback prefix that a package sends", async () => {
    const url = pathToFileURL(join(packagesDir, "librus-watch", "src", "telegram-update.ts")).href;
    const { CALLBACK_ROUTES } = (await import(/* @vite-ignore */ url)) as { CALLBACK_ROUTES: Record<string, string> };
    const prefixes = callbackPrefixes();
    expect(prefixes.length).toBeGreaterThan(0);
    expect(Object.keys(CALLBACK_ROUTES).sort()).toEqual(prefixes);
  });
});
