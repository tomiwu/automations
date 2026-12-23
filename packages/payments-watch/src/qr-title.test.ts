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

describe("buildQrTitle with exactTitle", () => {
  const month = "2026-12";

  it("keeps a 20-character title and appends the month when both fit", () => {
    const feeTitle = "Example class 2026/1";
    expect(feeTitle).toHaveLength(20);
    const title = buildQrTitle({ exactTitle: true, childName: "Child One", month, feeTitle });
    expect(title).toBe("Example class 2026/1 12/2026");
    expect(title).toHaveLength(28);
  });

  it("keeps a 28-character title complete and omits the month when the month does not fit", () => {
    const feeTitle = "Example class Child One 2026";
    expect(feeTitle).toHaveLength(28);
    const title = buildQrTitle({ exactTitle: true, childName: "Child One", month, feeTitle });
    expect(title).toBe(feeTitle);
  });

  it("appends the month when the result is exactly 32 characters", () => {
    const feeTitle = "A".repeat(24);
    const title = buildQrTitle({ exactTitle: true, childName: "Child One", month, feeTitle });
    expect(title).toBe(`${feeTitle} 12/2026`);
    expect(title).toHaveLength(32);
  });

  it("omits the month when the head is 25 characters, one more than fits", () => {
    const feeTitle = "A".repeat(25);
    expect(buildQrTitle({ exactTitle: true, childName: "Child One", month, feeTitle })).toBe(feeTitle);
  });

  it("keeps a 32-character head and omits the month", () => {
    const feeTitle = "B".repeat(32);
    expect(buildQrTitle({ exactTitle: true, childName: "Child One", month, feeTitle })).toBe(feeTitle);
  });

  it("cuts a head longer than 32 characters to 32 and omits the month", () => {
    const title = buildQrTitle({ exactTitle: true, childName: "Child One", month, feeTitle: "C".repeat(40) });
    expect(title).toBe("C".repeat(32));
  });

  it("uses the payer ID and the child first name as the head, and keeps them complete", () => {
    const title = buildQrTitle({ exactTitle: true, payerId: "AB12CD34/2026", childName: "Childwithaverylongfirstname", month, feeTitle: "x" });
    expect(title).toBe("AB12CD34/2026 Childwithaverylong");
    expect(title).toHaveLength(32);
  });

  it("returns the clean head when the month is not valid", () => {
    expect(buildQrTitle({ exactTitle: true, childName: "Child One", month: "bad", feeTitle: "Example fee" })).toBe("Example fee");
  });

  it("returns only the month, without a space, when the head is empty", () => {
    expect(buildQrTitle({ exactTitle: true, childName: "Child One", month, feeTitle: "" })).toBe("12/2026");
  });
});

describe("buildQrTitle with exactTitle false", () => {
  it("cuts the head and keeps the month, as before", () => {
    const input = { childName: "Child One", month: "2026-12", feeTitle: "Example fee with a very long title text" };
    const cut = buildQrTitle({ ...input, exactTitle: false });
    expect(cut).toBe("Example fee with a very 12/2026");
    expect(cut).toBe(buildQrTitle(input));
  });

  it("gives the same title for false, undefined and omitted", () => {
    const input = { payerId: "AB12CD34/2026", childName: "Childwithaverylongfirstname", month: "2026-12", feeTitle: "x" };
    expect(buildQrTitle({ ...input, exactTitle: false })).toBe("AB12CD34/2026 Childwitha 12/2026");
    expect(buildQrTitle({ ...input, exactTitle: undefined })).toBe("AB12CD34/2026 Childwitha 12/2026");
    expect(buildQrTitle(input)).toBe("AB12CD34/2026 Childwitha 12/2026");
  });
});
