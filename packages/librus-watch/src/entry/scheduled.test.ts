import { describe, expect, it, vi } from "vitest";

const entryDeps = vi.fn();
vi.mock("./common.ts", () => ({ entryDeps, createTelegramMessenger: () => ({ send: async () => undefined }) }));

const { default: scheduled } = await import("./scheduled.ts");

describe("scheduled entry", () => {
  it("rejects input before it reads the deps", async () => {
    await expect(scheduled({ a: 1 })).rejects.toThrow("Unknown input key(s): a. Permitted keys: none.");
    await expect(scheduled(null as never)).rejects.toThrow("Input must be an object.");
    expect(entryDeps).not.toHaveBeenCalled();
  });
});
