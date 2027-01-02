import { readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";

// Issue #351: every diagnostic export returns a result well below the Kody limit (102,400 bytes), with the summary
// of every account first. The entries run for real. Only the dependencies and the probes are replaced by fakes that
// give oversized invented data (multibyte characters, characters that JSON escapes).
const SAFE_BOUND = 50_000;

const fake = vi.hoisted(() => {
  const TEXT = 'Zażółć gęślą jaźń ✓ 😀 "quoted" back\\slash \n\t\u0001 ';
  const big = (tag: string): string => `${tag} ${TEXT.repeat(400)}`;
  const accounts = (): object[] =>
    [1, 2, 3].map((n) => ({
      account: `account ${n}`,
      status: n === 2 ? big("status") : undefined,
      billingLink: "/client_panel/billing?account_id",
      billingStatus: n === 2 ? 403 : 200,
      pageType: "panel",
      head: { title: big("head") },
      skeleton: big("skeleton"),
      nav: [{ path: "/parent/payments", label: big("label") }],
      candidates: [{ path: "/parent/payments", status: 200, finalPath: "/parent/payments", contentType: "text/html", skeleton: big("candidate") }],
      authStatus: 200,
      authShape: big("shape"),
      upcoming: { source: "markup", status: 200, skeleton: big("upcoming"), jsSnippets: [big("one"), big("two"), big("three")] },
    }));
  const smoke = (): object => ({
    timezone: "UTC",
    month: "2026-12",
    feeCount: 400,
    enabledFeeCount: 400,
    paymentHeadCount: 3,
    lastSavedAt: Object.fromEntries(Array.from({ length: 40 }, (_, n) => [big(`child-${n}`).slice(0, 200), big("saved")])),
    childrenWithEnabledFee: Array.from({ length: 40 }, (_, n) => big(`child-${n}`)),
    diagnosis: [],
    scheduledConsecutiveFailures: 0,
  });
  const differences = (): object[] =>
    Array.from({ length: 3000 }, (_, n) => ({ problem: "missing_in_table", stream: `payment/${n}/${TEXT.repeat(2)}`, paymentId: `p${n}`, field: "status" }));
  return { accounts, smoke, differences, big };
});

vi.mock("../../../packages/activities-watch/src/entry/common.ts", () => ({ entryDeps: async () => ({}), diagnosticsStore: () => ({}) }));
vi.mock("../../../packages/activities-watch/src/ledger-diagnostics.ts", () => ({
  ledgerDiagnosticsExport: async () => ({ records: Array.from({ length: 10 }, (_, n) => ({ at: fake.big(`at-${n}`), accountId: fake.big("account"), shape: { part: fake.big("part"), keys: { [fake.big("key")]: fake.big("class") } } })) }),
}));
vi.mock("../../../packages/payments-watch/src/entry/common.ts", () => ({ entryDeps: async () => ({ counters: {} }) }));
vi.mock("../../../packages/activities-watch/src/activenow-billing-shape.ts", () => ({
  activenowBillingShapeExport: async () => ({ accounts: fake.accounts() }),
}));
vi.mock("../../../packages/activities-watch/src/edusky-billing-shape.ts", () => ({
  eduskyBillingShapeExport: async () => ({ accounts: fake.accounts() }),
}));
vi.mock("../../../packages/activities-watch/src/mondo-billing-shape.ts", () => ({
  mondoBillingShapeExport: async () => ({ accounts: fake.accounts() }),
}));
vi.mock("../../../packages/payments-watch/src/deploy-smoke.ts", () => ({
  deploySmokeExport: async () => ({ ...fake.smoke(), month: fake.big("month").repeat(4) }),
}));
vi.mock("../../../packages/payments-watch/src/payments-consistency-check.ts", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  paymentsConsistencyForMonth: async () => ({ month: "2026-12", journalCount: 3000, tableCount: 0, differences: fake.differences() }),
}));

const root = fileURLToPath(new URL("../../../", import.meta.url));

interface Driver {
  input?: unknown;
  accounts: boolean;
}

/** Every diagnostic export, by package and export name. */
const DIAGNOSTIC: Record<string, Driver> = {
  "activities-watch ./activenow-billing-shape": { accounts: true },
  "activities-watch ./edusky-billing-shape": { accounts: true },
  "activities-watch ./mondo-billing-shape": { accounts: true },
  "activities-watch ./ledger-diagnostics": { accounts: false },
  "payments-watch ./deploy-smoke": { accounts: false },
  "payments-watch ./scheduled-smoke": { accounts: false },
  "payments-watch ./payments-consistency": { accounts: false, input: { month: "2026-12" } },
};

/** Exports that return data or do work. They are not diagnostics. A new export must be in one of the two lists. */
const NOT_DIAGNOSTIC = new Set([
  ".", "./scheduled", "./login-recovery", "./sessions", "./stored-sessions", "./after-school", "./activenow-ledger", "./configure",
  "./upcoming", "./lessons", "./calendar", "./children", "./events", "./stored-lessons", "./stream-history", "./telegram",
  "./app", "./telegram-update", "./stored-payments", "./payment-qr", "./preview-payments", "./set-dashboard-read-journal", "./set-debt-alerts", "./transfer-profiles", "./set-transfer-profiles", "./due-day-rules", "./set-due-day-rules",
  "./contract", "./fake-postgrest", "./fixtures", "./kody",
]);

interface Manifest {
  exports: Record<string, string>;
  kody?: { jobs?: Record<string, { entry: string }> };
}

function exportsOf(pkg: string): { name: string; file: string }[] {
  const manifest = JSON.parse(readFileSync(join(root, "packages", pkg, "package.json"), "utf8")) as Manifest;
  const found = Object.entries(manifest.exports).map(([name, file]) => ({ name, file }));
  for (const { entry } of Object.values(manifest.kody?.jobs ?? {})) {
    if (!found.some((item) => item.file === entry)) found.push({ name: `./${basename(entry, ".ts")}`, file: entry });
  }
  return found;
}

const packages = readdirSync(join(root, "packages"));
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

function strings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(strings);
  if (value && typeof value === "object") return Object.entries(value).flatMap(([key, item]) => [key, ...strings(item)]);
  return [];
}

async function runEntry(key: string, driver: Driver): Promise<unknown> {
  const [pkg, name] = key.split(" ") as [string, string];
  const file = exportsOf(pkg).find((item) => item.name === name)!.file;
  const module = (await import(/* @vite-ignore */ join(root, "packages", pkg, file))) as { default: (input?: unknown) => Promise<unknown> };
  return module.default(driver.input);
}

describe("diagnostic exports stay below the size bound", () => {
  it("classifies every export of every package", () => {
    const unknown = packages.flatMap((pkg) =>
      exportsOf(pkg)
        .filter((item) => !(`${pkg} ${item.name}` in DIAGNOSTIC) && !NOT_DIAGNOSTIC.has(item.name))
        .map((item) => `${pkg} ${item.name}`),
    );
    expect(unknown, "A new export is not classified. Add it to DIAGNOSTIC (with a size test) or to NOT_DIAGNOSTIC.").toEqual([]);
  });

  it("finds every diagnostic export in a package", () => {
    for (const key of Object.keys(DIAGNOSTIC)) {
      const [pkg, name] = key.split(" ") as [string, string];
      expect(exportsOf(pkg).some((item) => item.name === name), key).toBe(true);
    }
  });

  it.each(Object.entries(DIAGNOSTIC))("%s: valid JSON under the bound, summary first", async (key, driver) => {
    const result = await runEntry(key, driver);
    const text = JSON.stringify(result);
    expect(new TextEncoder().encode(text).length).toBeLessThan(SAFE_BOUND);
    expect(JSON.parse(text)).toEqual(result);
    expect(strings(result).filter((item) => LONE_SURROGATE.test(item))).toEqual([]);
    expect(result).toMatchObject({ reduced: true });
    if (driver.accounts) {
      const object = result as { summary: { account: string; pageType?: string; http?: number }[]; accounts: { account: string }[] };
      expect(Object.keys(object)[0]).toBe("summary");
      expect(object.summary.map((row) => row.account)).toEqual(["account 1", "account 2", "account 3"]);
      expect(object.summary[1]).toMatchObject({ pageType: "panel", http: 403 });
      expect(object.accounts.map((row) => row.account)).toEqual(["account 1", "account 2", "account 3"]);
    }
  });
});
