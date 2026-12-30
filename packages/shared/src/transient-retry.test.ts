import { describe, expect, it } from "vitest";
import { HttpStatusError, errorClass, isTransientError, withTransientRetry } from "./transient-retry.ts";

const D1_OVERLOAD = "D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window.";

function harness() {
  const delays: number[] = [];
  const logs: string[] = [];
  return {
    delays,
    logs,
    options: {
      name: "example op",
      sleep: async (ms: number) => void delays.push(ms),
      log: (level: string, message: string) => void logs.push(`${level} ${message}`),
      random: () => 0.5,
    },
  };
}

const failThenSucceed = (errors: unknown[]) => {
  let calls = 0;
  return {
    calls: () => calls,
    run: async () => {
      const error = errors[calls];
      calls += 1;
      if (error !== undefined) throw error;
      return "done";
    },
  };
};

describe("isTransientError", () => {
  it("accepts the D1 overload error in both of its wordings", () => {
    expect(isTransientError(new Error(D1_OVERLOAD))).toBe(true);
    expect(isTransientError(new Error("D1_ERROR: D1 DB is overloaded."))).toBe(true);
    expect(isTransientError(new Error("D1_ERROR: Too many resources consumed"))).toBe(true);
  });

  it("does not accept another D1 error or an overload text without D1_ERROR", () => {
    expect(isTransientError(new Error("D1_ERROR: no such table: kv"))).toBe(false);
    expect(isTransientError(new Error("the server is overloaded"))).toBe(false);
  });

  it.each([429, 502, 503, 504])("accepts HTTP %i", (status) => {
    expect(isTransientError(new HttpStatusError(`failed: ${status}`, status))).toBe(true);
  });

  it.each([400, 401, 403, 404, 409, 422, 500])("does not accept HTTP %i", (status) => {
    expect(isTransientError(new HttpStatusError(`failed: ${status}`, status))).toBe(false);
  });

  it("accepts a fetch timeout and an abort", () => {
    expect(isTransientError(new DOMException("timed out", "TimeoutError"))).toBe(true);
    expect(isTransientError(new DOMException("aborted", "AbortError"))).toBe(true);
  });

  it("accepts a network TypeError of fetch and refuses a code TypeError", () => {
    expect(isTransientError(new TypeError("fetch failed"))).toBe(true);
    expect(isTransientError(new TypeError("Failed to fetch"))).toBe(true);
    expect(isTransientError(new TypeError("Cannot read properties of undefined (reading 'x')"))).toBe(false);
  });

  it("does not accept a parse error, a fetch cap error or a plain error", () => {
    expect(isTransientError(new SyntaxError("Unexpected token"))).toBe(false);
    expect(isTransientError(new Error("EntitlementLimitError: plan limit reached"))).toBe(false);
    expect(isTransientError(new Error("Librus: login rejected"))).toBe(false);
    expect(isTransientError("D1_ERROR overloaded")).toBe(false);
    expect(isTransientError(undefined)).toBe(false);
  });
});

describe("errorClass", () => {
  it("names the class and never the message", () => {
    expect(errorClass(new Error(D1_OVERLOAD))).toBe("D1Overload");
    expect(errorClass(new HttpStatusError("Supabase GET x?secret=1 failed: 503 body", 503))).toBe("HTTP 503");
    expect(errorClass(new DOMException("m", "TimeoutError"))).toBe("TimeoutError");
    expect(errorClass(new TypeError("fetch failed"))).toBe("TypeError");
    expect(errorClass("text")).toBe("UnknownError");
  });
});

describe("withTransientRetry", () => {
  it("returns the value at once and does not sleep or log", async () => {
    const { options, delays, logs } = harness();
    expect(await withTransientRetry(async () => 7, options)).toBe(7);
    expect(delays).toEqual([]);
    expect(logs).toEqual([]);
  });

  it("retries a transient error and logs one warn line for each retry", async () => {
    const { options, delays, logs } = harness();
    const op = failThenSucceed([new Error(D1_OVERLOAD)]);
    expect(await withTransientRetry(op.run, options)).toBe("done");
    expect(op.calls()).toBe(2);
    expect(delays).toEqual([500]);
    expect(logs).toEqual(["warn retry example op attempt=1/3 error=D1Overload wait=500ms"]);
  });

  it("makes at most 3 attempts, with a growing wait, and throws the last error", async () => {
    const { options, delays, logs } = harness();
    const last = new HttpStatusError("last", 503);
    const op = failThenSucceed([new HttpStatusError("a", 503), new HttpStatusError("b", 502), last, new Error("never")]);
    await expect(withTransientRetry(op.run, options)).rejects.toBe(last);
    expect(op.calls()).toBe(3);
    expect(delays).toEqual([500, 1500]);
    expect(logs).toHaveLength(2);
  });

  it("does not retry an error that is not transient", async () => {
    const { options, delays, logs } = harness();
    const error = new HttpStatusError("bad request", 400);
    const op = failThenSucceed([error]);
    await expect(withTransientRetry(op.run, options)).rejects.toBe(error);
    expect(op.calls()).toBe(1);
    expect(delays).toEqual([]);
    expect(logs).toEqual([]);
  });

  it("adds jitter to the wait", async () => {
    const low = harness();
    const high = harness();
    await withTransientRetry(failThenSucceed([new TypeError("fetch failed")]).run, { ...low.options, random: () => 0 });
    await withTransientRetry(failThenSucceed([new TypeError("fetch failed")]).run, { ...high.options, random: () => 1 });
    expect(low.delays).toEqual([375]);
    expect(high.delays).toEqual([625]);
  });

  it("passes the attempt number to the operation", async () => {
    const { options } = harness();
    const seen: number[] = [];
    await withTransientRetry(async (attempt) => {
      seen.push(attempt);
      if (attempt < 3) throw new HttpStatusError("x", 429);
    }, options);
    expect(seen).toEqual([1, 2, 3]);
  });

  it("uses the isTransient option and the attempts option", async () => {
    const { options, delays } = harness();
    const op = failThenSucceed([new Error("custom"), new Error("custom"), new Error("custom")]);
    const result = withTransientRetry(op.run, { ...options, attempts: 2, isTransient: (error) => String(error).includes("custom") });
    await expect(result).rejects.toThrow("custom");
    expect(op.calls()).toBe(2);
    expect(delays).toEqual([500]);
  });

  it("never writes the message, a URL query or a value into the log", async () => {
    const { options, logs } = harness();
    const secret = new HttpStatusError("Supabase GET payments?token=ghp_FAKE0123456789 failed: 503 ghp_FAKE0123456789", 503);
    await withTransientRetry(failThenSucceed([secret]).run, options);
    expect(logs.join("\n")).not.toContain("ghp_FAKE");
    expect(logs.join("\n")).not.toContain("token=");
  });
});
