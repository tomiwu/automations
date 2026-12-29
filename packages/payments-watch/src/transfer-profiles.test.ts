/**
 * Offline tests for the private transfer profiles (#363). All data is invented. `TRANSFER_PROFILE_DEMO=1` writes the
 * `./payment-qr` output of the main cases to `/tmp/transfer-profiles-demo.json`.
 */
import { writeFileSync } from "node:fs";
import { derivedBalanceFeeId, derivedFeeId, type NewJournalEvent } from "@automations/librus-data";
import { fakeRuntime } from "@automations/shared";
import { describe, expect, it, vi } from "vitest";
import { paymentQrExport } from "./payment-qr-export.ts";
import { ACCOUNT_ACTIVENOW, ACCOUNT_EDUSKY, ACCOUNT_MONDO, account, CHILD1, entry, FAMILY_ID, memoryWith, NOW, NRB, realFee, seedLedger, snapshot } from "./test-fixtures/ledger.ts";
import { loadTransferProfiles, saveTransferProfiles, TRANSFER_PROFILES_KEY, transferProfilesExport } from "./transfer-profiles.ts";

vi.mock("kody:runtime", () => ({ packageContext: undefined, packageStorage: () => undefined }));

const NIP = "5260250274";
const BAD_NRB = "61109010140000071219812875";
const FEE_REAL = "00000000-0000-4000-8000-0000000000f9";

function memoryPackageStorage(initial?: unknown) {
  const data = new Map<string, unknown>();
  if (initial !== undefined) data.set(TRANSFER_PROFILES_KEY, initial);
  return { data, get: async (key: string) => data.get(key), set: async (key: string, value: string) => void data.set(key, value) };
}

const profile = (accountId: string, extra: Record<string, unknown> = {}) => ({
  accountId, recipientName: "Example Recipient", nrb: NRB, titleTemplate: "{childName} {MM/YYYY}", recipientConfirmed: true, titleConfirmed: true, ...extra,
});

const pending = (feeId: string, amount: number, hash: string): NewJournalEvent => ({
  familyId: FAMILY_ID, childId: CHILD1, seq: 1, kind: "payment", eventType: "PaymentDue", contentHash: hash, source: "payments-watch",
  stream: `payment:${CHILD1}:${feeId}:2026-12`, day: null,
  payload: { status: "pending", amount, amountSource: "config", organizer: "Example Organizer", month: "2026-12", feeId, childId: CHILD1, familyId: FAMILY_ID },
});

/** A PayU-only ActiveNow Payment and a balance-only Mondo debt. */
async function setup(stored?: unknown) {
  const storage = memoryWith([account(ACCOUNT_ACTIVENOW, "activenow"), account(ACCOUNT_MONDO, "mondo")]);
  await storage.appendEvents([pending(derivedFeeId(ACCOUNT_ACTIVENOW, "Dance"), 8000, "h1"), pending(derivedBalanceFeeId(ACCOUNT_MONDO), 15000, "h2")]);
  await seedLedger(storage, {
    accountId: ACCOUNT_ACTIVENOW,
    snapshot: snapshot(ACCOUNT_ACTIVENOW, { transfer: { account: "", recipientName: "", payuOnly: true }, entries: [entry("2026-12-15", "Dance", 8000)] }),
  });
  await seedLedger(storage, { accountId: ACCOUNT_MONDO, snapshot: snapshot(ACCOUNT_MONDO, { service: "mondo", transfer: null, balance: -15000 }) });
  const profileStorage = memoryPackageStorage(stored);
  return { deps: { storage, familyId: FAMILY_ID, runtime: fakeRuntime({ now: NOW }), profileStorage }, profileStorage };
}

const stored = (...profiles: unknown[]) => JSON.stringify(profiles);
const byOrganizerKind = (out: Awaited<ReturnType<typeof paymentQrExport>>) => ({
  activenow: out.payments.find((p) => p.amount === 8000)!,
  mondo: out.payments.find((p) => p.amount === 15000)!,
});

describe("./payment-qr with transfer profiles", () => {
  it("gives a QR to a PayU-only ActiveNow Payment and a balance-only Mondo debt that have a confirmed profile", async () => {
    const { deps } = await setup(stored(profile(ACCOUNT_ACTIVENOW), profile(ACCOUNT_MONDO, { nip: NIP, titleTemplate: "{payerId} {monthName}", payerId: "AGR7" })));
    const { activenow, mondo } = byOrganizerKind(await paymentQrExport(deps));
    expect(activenow).toMatchObject({ method: "bank_transfer", qrUnavailableReason: null, qrPayload: `|PL|${NRB}|008000|Example Recipient|Child One 12/2026|||` });
    expect(mondo).toMatchObject({ method: "bank_transfer", qrUnavailableReason: null, qrPayload: `${NIP}|PL|${NRB}|015000|Example Recipient|AGR7 grudnia|||` });
  });

  it("keeps today's behavior when there is no profile", async () => {
    const { deps } = await setup();
    const { activenow, mondo } = byOrganizerKind(await paymentQrExport(deps));
    expect([activenow.qrUnavailableReason, activenow.method]).toEqual(["online_only", "online"]);
    expect([mondo.qrUnavailableReason, mondo.method]).toEqual(["missing_transfer_data", "unknown"]);
  });

  it.each([
    ["recipient", { recipientConfirmed: false }],
    ["title format", { titleConfirmed: false }],
  ])("gives no QR when the %s is not confirmed", async (_name, extra) => {
    const { deps } = await setup(stored(profile(ACCOUNT_ACTIVENOW, extra), profile(ACCOUNT_MONDO, extra)));
    const { activenow, mondo } = byOrganizerKind(await paymentQrExport(deps));
    for (const item of [activenow, mondo]) expect(item).toMatchObject({ qrPayload: null, qrUnavailableReason: "unconfirmed_transfer_data", qrValidUntil: null });
  });

  it("gives no QR and invents no value when a placeholder has no value", async () => {
    const { deps } = await setup(stored(profile(ACCOUNT_ACTIVENOW, { titleTemplate: "{payerId} {group}" }), profile(ACCOUNT_MONDO, { titleTemplate: "{childName} {group}", group: "Group A" })));
    const { activenow, mondo } = byOrganizerKind(await paymentQrExport(deps));
    expect([activenow.qrPayload, activenow.qrUnavailableReason]).toEqual([null, "unconfirmed_transfer_data"]);
    expect(mondo.qrPayload).toContain("|Child One Group A|");
  });

  it("gives no QR and does not cut a title that is longer than 32 characters", async () => {
    const long = "{childName} {childName} {childName} {childName}";
    const { deps } = await setup(stored(profile(ACCOUNT_ACTIVENOW, { titleTemplate: long }), profile(ACCOUNT_MONDO, { titleTemplate: "{childName} 123456789012345678901234" })));
    const { activenow, mondo } = byOrganizerKind(await paymentQrExport(deps));
    for (const item of [activenow, mondo]) expect([item.qrPayload, item.qrUnavailableReason]).toEqual([null, "invalid_transfer_data"]);
  });

  it("accepts a title of exactly 32 characters", async () => {
    const { deps } = await setup(stored(profile(ACCOUNT_ACTIVENOW, { titleTemplate: "{childName} 1234567890123456789" })));
    expect(byOrganizerKind(await paymentQrExport(deps)).activenow.qrPayload).toContain("|Child One 1234567890123456789|");
  });

  it("does not use a stored profile with an invalid NRB", async () => {
    const { deps } = await setup(stored(profile(ACCOUNT_ACTIVENOW, { nrb: BAD_NRB }), profile(ACCOUNT_MONDO, { nrb: "123" })));
    const { activenow, mondo } = byOrganizerKind(await paymentQrExport(deps));
    for (const item of [activenow, mondo]) expect([item.qrPayload, item.qrUnavailableReason]).toEqual([null, "invalid_transfer_data"]);
  });

  it("does not use a profile of another Account, and a real Fee keeps its own transfer data", async () => {
    const { deps } = await setup(stored(profile(ACCOUNT_EDUSKY, { recipientName: "Other Recipient" })));
    deps.storage.setFee(realFee({ id: FEE_REAL, accountId: ACCOUNT_EDUSKY, recipientName: "Real Recipient", title: "Real fee" }));
    await deps.storage.appendEvents([pending(FEE_REAL, 3000, "h3")]);
    const out = await paymentQrExport(deps);
    expect(out.payments.find((p) => p.amount === 3000)?.qrPayload).toContain("|Real Recipient|");
    expect(byOrganizerKind(out).mondo.qrUnavailableReason).toBe("missing_transfer_data");
  });

  it("ignores a stored value that is not JSON and logs no QR text, NRB or recipient", async () => {
    const { deps } = await setup("{not json");
    expect(byOrganizerKind(await paymentQrExport(deps)).activenow.qrUnavailableReason).toBe("online_only");
    const logs: string[] = [];
    const runtime = { ...deps.runtime, log: (_level: string, message: string) => void logs.push(message) } as typeof deps.runtime;
    const withProfile = await setup(stored(profile(ACCOUNT_ACTIVENOW)));
    await paymentQrExport({ ...withProfile.deps, runtime });
    expect(logs.join(" ")).not.toMatch(new RegExp(`${NRB}|Example Recipient|PL\\|`));
  });

  it.runIf(process.env.TRANSFER_PROFILE_DEMO === "1")("writes the ./payment-qr output to /tmp/transfer-profiles-demo.json", async () => {
    const { deps } = await setup(stored(profile(ACCOUNT_ACTIVENOW), profile(ACCOUNT_MONDO, { nip: NIP, titleTemplate: "{payerId} {monthName}", payerId: "AGR7" })));
    writeFileSync("/tmp/transfer-profiles-demo.json", `${JSON.stringify(await paymentQrExport(deps), null, 2)}\n`);
  });
});

describe("saveTransferProfiles", () => {
  it("replaces the stored profiles, removes spaces from the NRB and returns only the safe summary", async () => {
    const storage = memoryPackageStorage(stored(profile("old")));
    const spaced = "61 1090 1014 0000 0712 1981 2874";
    const out = await saveTransferProfiles(storage, { profiles: [profile("account-1", { nrb: spaced, nip: NIP, payerId: "AGR7", group: "A", source: "owner", validFrom: "2026-12-01", checkedAt: "2026-12-29" })] });
    expect(out).toEqual({ profiles: [{ accountId: "account-1", recipientConfirmed: true, titleConfirmed: true, nrbLast4: "2874" }] });
    expect(JSON.parse(storage.data.get(TRANSFER_PROFILES_KEY) as string)).toEqual([expect.objectContaining({ accountId: "account-1", nrb: NRB })]);
    expect(JSON.stringify(out)).not.toContain(NRB);
  });

  it("rejects an invalid NRB with the account ID in the error and not the NRB, and writes nothing", async () => {
    const storage = memoryPackageStorage(stored(profile("old")));
    const error = await saveTransferProfiles(storage, { profiles: [profile("account-9", { nrb: BAD_NRB })] }).catch((e: Error) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("account-9");
    expect((error as Error).message).not.toContain(BAD_NRB);
    expect(storage.data.get(TRANSFER_PROFILES_KEY)).toBe(stored(profile("old")));
  });

  it.each([
    ["a NIP with a wrong checksum", { nip: "5260250275" }],
    ["an empty title template", { titleTemplate: "  " }],
    ["an unknown placeholder", { titleTemplate: "{childName} {school}" }],
    ["a missing recipient", { recipientName: "" }],
    ["a flag that is not a boolean", { titleConfirmed: "yes" }],
    ["an unknown key", { extra: 1 }],
    ["a missing flag", { recipientConfirmed: undefined }],
    ["a payer ID that is not a text", { payerId: 5 }],
  ])("rejects %s", async (_name, extra) => {
    const storage = memoryPackageStorage();
    await expect(saveTransferProfiles(storage, { profiles: [profile("account-1", extra)] })).rejects.toThrow("account-1");
    expect(storage.data.size).toBe(0);
  });

  it.each([
    ["an unknown key", { profiles: [], other: 1 }],
    ["profiles that are not a list", { profiles: "x" }],
    ["a missing list", {}],
    ["a duplicate account", { profiles: [profile("a"), profile("a")] }],
    ["an entry that is not an object", { profiles: [5] }],
    ["an entry without an account ID", { profiles: [{ ...profile("a"), accountId: "" }] }],
  ])("rejects %s", async (_name, input) => {
    const storage = memoryPackageStorage();
    await expect(saveTransferProfiles(storage, input)).rejects.toThrow();
    expect(storage.data.size).toBe(0);
  });

  it("saves an empty list to remove every profile", async () => {
    const storage = memoryPackageStorage(stored(profile("old")));
    expect(await saveTransferProfiles(storage, { profiles: [] })).toEqual({ profiles: [] });
    expect(await loadTransferProfiles(storage)).toEqual({ valid: [], invalid: [] });
  });
});

describe("loadTransferProfiles and ./transfer-profiles", () => {
  it("separates valid profiles from invalid ones and skips entries without an account ID", async () => {
    const storage = memoryPackageStorage(stored(profile("good"), profile("bad", { nrb: BAD_NRB }), profile("worse", { titleTemplate: "{x}" }), { nrb: NRB }, 5));
    const loaded = await loadTransferProfiles(storage);
    expect(loaded.valid.map((item) => item.accountId)).toEqual(["good"]);
    expect(loaded.invalid).toEqual(["bad", "worse"]);
  });

  it("returns only the account ID, the two flags and the last 4 digits of the NRB", async () => {
    const storage = memoryPackageStorage(stored(profile("good", { recipientConfirmed: false, nip: NIP, payerId: "AGR7" }), profile("bad", { nrb: BAD_NRB })));
    const out = await transferProfilesExport(storage);
    expect(out).toEqual({ profiles: [{ accountId: "good", recipientConfirmed: false, titleConfirmed: true, nrbLast4: "2874" }], invalidAccountIds: ["bad"] });
    const text = JSON.stringify(out);
    for (const secret of [NRB, BAD_NRB, "Example Recipient", NIP, "AGR7", "{childName}"]) expect(text).not.toContain(secret);
  });

  it("returns an empty result when nothing is stored", async () => {
    expect(await transferProfilesExport(memoryPackageStorage())).toEqual({ profiles: [], invalidAccountIds: [] });
  });

  it("rejects any input key", async () => {
    await expect(transferProfilesExport(memoryPackageStorage(), { accountId: "good" })).rejects.toThrow("accountId");
  });

  it("writes nothing", async () => {
    const storage = memoryPackageStorage(stored(profile("good")));
    const before = JSON.stringify([...storage.data]);
    await transferProfilesExport(storage);
    expect(JSON.stringify([...storage.data])).toBe(before);
  });
});
