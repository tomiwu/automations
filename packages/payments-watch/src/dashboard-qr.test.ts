import { describe, expect, it } from "vitest";
import { pngDataUrl, qrPreviewOf } from "./dashboard-qr.ts";

describe("pngDataUrl", () => {
  it("encodes bytes as a PNG data URL, also for more bytes than one chunk", () => {
    expect(pngDataUrl(Uint8Array.from([137, 80, 78, 71]))).toBe("data:image/png;base64,iVBORw==");
    const large = pngDataUrl(new Uint8Array(100_000).fill(65));
    expect(atob(large.slice("data:image/png;base64,".length))).toBe("A".repeat(100_000));
  });
});

describe("qrPreviewOf", () => {
  it("gives null for an unknown Payment", async () => {
    expect(await qrPreviewOf("missing", { fees: [], payments: [], children: [] })).toBeNull();
  });
});
