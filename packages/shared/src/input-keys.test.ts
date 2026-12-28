import { describe, expect, it } from "vitest";
import { DEPLOYMENT_CONFIG_KEYS, permittedKeysText, unknownKeysMessage, UNKNOWN_CHILD_MESSAGE } from "./input-keys.ts";

describe("input key messages", () => {
  it("lists the permitted keys", () => {
    expect(unknownKeysMessage(["child"], ["childId", "from", "to"])).toBe(
      "Unknown input key(s): child. Permitted keys: childId, from, to.",
    );
    expect(unknownKeysMessage(["child", "days"], ["childId"])).toBe("Unknown input key(s): child, days. Permitted keys: childId.");
  });

  it("says none when the export takes no input", () => {
    expect(permittedKeysText([])).toBe("Permitted keys: none.");
    expect(unknownKeysMessage(["x"], [])).toBe("Unknown input key(s): x. Permitted keys: none.");
  });

  it("tells the caller that childId is a UUID from ./children and keeps the value out", () => {
    expect(UNKNOWN_CHILD_MESSAGE).toContain("UUID");
    expect(UNKNOWN_CHILD_MESSAGE).toContain("./children");
  });

  it("names the deployment config keys", () => {
    expect(DEPLOYMENT_CONFIG_KEYS).toContain("supabaseUrl");
    expect(new Set(DEPLOYMENT_CONFIG_KEYS).size).toBe(DEPLOYMENT_CONFIG_KEYS.length);
  });
});
