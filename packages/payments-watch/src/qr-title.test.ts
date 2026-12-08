import { describe, expect, it } from "vitest";
import { buildQrTitle } from "./qr-title.ts";

describe("buildQrTitle", () => {
  it("builds <payer ID> <child first name> <MM/YYYY>", () => {
    const title = buildQrTitle({ payerId: "AB12CD34/2026", childName: "Child One", month: "2026-12", feeTitle: "Example fee" });
    expect(title).toBe("AB12CD34/2026 Child 12/2026");
  });

  it("uses only the first name of the child", () => {
    expect(buildQrTitle({ payerId: "AB12", childName: "  Child  Two Three ", month: "2026-01", feeTitle: "x" })).toBe("AB12 Child 01/2026");
  });

  it("keeps the ID and the month and cuts the name when the title is longer than 32 characters", () => {
    const title = buildQrTitle({ payerId: "AB12CD34/2026", childName: "Childwithaverylongfirstname", month: "2026-12", feeTitle: "x" });
    expect(title).toHaveLength(32);
    expect(title).toBe("AB12CD34/2026 Childwitha 12/2026");
    expect(title.endsWith(" 12/2026")).toBe(true);
  });

  it("cuts the ID when the ID alone is too long, and the month stays", () => {
    const title = buildQrTitle({ payerId: "A".repeat(60), childName: "Child One", month: "2026-12", feeTitle: "x" });
    expect(title).toHaveLength(32);
    expect(title.endsWith(" 12/2026")).toBe(true);
  });

  it("replaces the characters that ZBP does not allow", () => {
    const title = buildQrTitle({ payerId: "AB|12*CD", childName: "Ch&ild One", month: "2026-12", feeTitle: "x" });
    expect(title).toBe("AB 12 CD Ch ild 12/2026");
    expect(title).not.toMatch(/[|*&]/);
  });

  it("uses the Fee title and the month when the ID is missing", () => {
    expect(buildQrTitle({ payerId: null, childName: "Child One", month: "2026-12", feeTitle: "Example fee" })).toBe("Example fee 12/2026");
    expect(buildQrTitle({ childName: "Child One", month: "2026-12", feeTitle: "Example fee" })).toBe("Example fee 12/2026");
    expect(buildQrTitle({ payerId: "  ", childName: "Child One", month: "2026-12", feeTitle: "Example fee" })).toBe("Example fee 12/2026");
  });

  it("cuts a long Fee title and keeps the month", () => {
    const title = buildQrTitle({ payerId: null, childName: "Child One", month: "2026-12", feeTitle: "Example fee with a very long title text" });
    expect(title).toBe("Example fee with a very 12/2026");
    expect(title.length).toBeLessThanOrEqual(32);
    expect(title.endsWith(" 12/2026")).toBe(true);
  });

  it("uses the ID alone with the month when the child name is empty", () => {
    expect(buildQrTitle({ payerId: "AB12", childName: " ", month: "2026-12", feeTitle: "x" })).toBe("AB12 12/2026");
  });

  it("does not fail for a month in an unknown form", () => {
    expect(buildQrTitle({ payerId: "AB12", childName: "Child One", month: "bad", feeTitle: "x" })).toBe("AB12 Child");
  });
});
