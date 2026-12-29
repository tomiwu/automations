import { describe, expect, it } from "vitest";
import { DIAGNOSTIC_MAX_BYTES, cutText, limitDiagnosticResult, utf8Bytes } from "./diagnostic-size.ts";

const TEXT = 'Zażółć 😀 "quote" \\ \n\u0001 ';
const big = (tag: string, times = 300): string => `${tag} ${TEXT.repeat(times)}`;

describe("cutText", () => {
  it("leaves a short text", () => {
    expect(cutText("abc", 3)).toBe("abc");
  });

  it("does not split a surrogate pair", () => {
    const cut = cutText("a😀b", 2);
    expect(cut).toBe("a<cut>");
    expect(cutText("a😀b", 3)).toBe("a😀<cut>");
  });
});

describe("limitDiagnosticResult", () => {
  it("returns a small result as it is, with the summary first", () => {
    const result = limitDiagnosticResult({ accounts: [{ account: "account 1", pageType: "panel", billingStatus: 200 }], fetches: { total: 1 } });
    expect(Object.keys(result)).toEqual(["summary", "accounts", "fetches"]);
    expect(result.summary).toEqual([{ account: "account 1", pageType: "panel", http: 200 }]);
    expect(result.reduced).toBeUndefined();
  });

  it("gives the first HTTP status that is not 2xx", () => {
    const account = { account: "account 1", billingStatus: 200, upcoming: { status: 500 }, candidates: [{ status: 404 }] };
    expect(limitDiagnosticResult({ accounts: [account] }).summary).toEqual([{ account: "account 1", http: 500 }]);
  });

  it("reduces every account with the same level and marks the result", () => {
    const accounts = [1, 2, 3].map((n) => ({ account: `account ${n}`, status: "x", skeleton: big(`s${n}`), list: [big("a"), big("b")] }));
    const result = limitDiagnosticResult({ accounts });
    expect(utf8Bytes(result)).toBeLessThanOrEqual(DIAGNOSTIC_MAX_BYTES);
    expect(result.reduced).toBe(true);
    expect(Object.keys(result)[0]).toBe("summary");
    const lengths = (result.accounts as { skeleton: string }[]).map((row) => row.skeleton.length);
    expect(new Set(lengths).size).toBe(1);
    expect(lengths[0]).toBeGreaterThan(1000);
  });

  it("keeps the summary of every account when only the labels fit", () => {
    const accounts = Array.from({ length: 400 }, (_, n) => ({ account: `account ${n + 1}`, status: big("status", 1), skeleton: big("s") }));
    const result = limitDiagnosticResult({ accounts }, 20_000);
    expect(utf8Bytes(result)).toBeLessThanOrEqual(20_000);
    expect((result.summary as unknown[]).length).toBeGreaterThan(50);
  });

  it("keeps the bound for a very long list of accounts", () => {
    const accounts = Array.from({ length: 5000 }, (_, n) => ({ account: `account ${n + 1}`, status: "failed", pageType: "login" }));
    const result = limitDiagnosticResult({ accounts }, 10_000);
    expect(utf8Bytes(result)).toBeLessThanOrEqual(10_000);
    expect(result.omittedAccounts).toBeGreaterThan(0);
  });

  it("reduces a result without accounts", () => {
    const result = limitDiagnosticResult({ ok: true, lines: Array.from({ length: 5000 }, () => big("line", 1)), map: { [big("key")]: 1 } });
    expect(utf8Bytes(result)).toBeLessThanOrEqual(DIAGNOSTIC_MAX_BYTES);
    expect(result).toMatchObject({ ok: true, reduced: true });
    expect(result.summary).toBeUndefined();
  });

  it("makes valid JSON without a split character", () => {
    const result = limitDiagnosticResult({ text: "😀".repeat(100_000) });
    const text = JSON.stringify(result);
    expect(JSON.parse(text)).toEqual(result);
    expect(text).not.toMatch(/\\ud[89ab][0-9a-f]{2}(?!\\ud[c-f])/i);
  });

  it("drops a value that JSON cannot hold", () => {
    expect(limitDiagnosticResult({ ok: true, none: undefined })).toEqual({ ok: true });
  });
});
