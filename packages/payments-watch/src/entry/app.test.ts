import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const FAKE_SECRET = "sb_secret_FAKE0123456789";
const FAKE_NAME = "Child One";
const FAILED_TEXT = "The app failed. Error code: app_failed.";

const mocks = vi.hoisted(() => ({ dashboardDeps: vi.fn(), handleDashboard: vi.fn(), packageContext: { appBasePath: "" } }));

vi.mock("kody:runtime", () => ({ packageContext: mocks.packageContext }));
vi.mock("./common.ts", () => ({ dashboardDeps: mocks.dashboardDeps }));
vi.mock("../dashboard.ts", async (importOriginal) => ({ ...(await importOriginal<object>()), handleDashboard: mocks.handleDashboard }));

import app from "./app.ts";

class FakeStatusError extends Error {
  override name = "HttpStatusError";
  readonly status = 500;
}

let lines: string[] = [];

beforeEach(() => {
  lines = [];
  mocks.packageContext.appBasePath = "";
  mocks.dashboardDeps.mockReset();
  mocks.handleDashboard.mockReset();
  vi.spyOn(console, "log").mockImplementation((line: string) => {
    lines.push(String(line));
  });
});

afterEach(() => vi.restoreAllMocks());

const leakMessage = `${FAKE_SECRET} ${FAKE_NAME}`;
const post = (path: string) => new Request(`https://example.test${path}`, { method: "POST", body: "user=x&token=y" });

async function expectFailedAnswer(response: Response): Promise<void> {
  expect(response.status).toBe(503);
  expect(await response.text()).toBe(FAILED_TEXT);
  expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
}

describe("app failure log", () => {
  it("logs stage=deps and the error class when the dependencies throw, never the message", async () => {
    mocks.dashboardDeps.mockRejectedValue(new TypeError(leakMessage));
    await expectFailedAnswer(await app(post("/login")));
    expect(lines).toEqual(["[error] dashboard failed: stage=deps error=TypeError method=POST route=/login"]);
    expect(lines.join("\n")).not.toContain(FAKE_SECRET);
    expect(lines.join("\n")).not.toContain(FAKE_NAME);
  });

  it("logs stage=handler and the error class when the handler throws", async () => {
    mocks.dashboardDeps.mockResolvedValue({});
    mocks.handleDashboard.mockRejectedValue(new RangeError(leakMessage));
    await expectFailedAnswer(await app(new Request("https://example.test/")));
    expect(lines).toEqual(["[error] dashboard failed: stage=handler error=RangeError method=GET route=/"]);
  });

  it("adds the HTTP status when the error has one", async () => {
    mocks.dashboardDeps.mockRejectedValue(new FakeStatusError(leakMessage));
    await app(post("/login"));
    expect(lines).toEqual(["[error] dashboard failed: stage=deps error=HttpStatusError status=500 method=POST route=/login"]);
  });

  it("logs a payments path as a pattern and drops the query string and the payment ID", async () => {
    mocks.dashboardDeps.mockRejectedValue(new Error(leakMessage));
    await app(post("/payments/pay-secret-1/paid?token=abc"));
    expect(lines).toEqual(["[error] dashboard failed: stage=deps error=Error method=POST route=/payments/:id/:action"]);
  });

  it("logs any other path as other", async () => {
    mocks.dashboardDeps.mockRejectedValue(new Error(leakMessage));
    await app(new Request("https://example.test/admin/Child%20One?secret=1"));
    expect(lines).toEqual(["[error] dashboard failed: stage=deps error=Error method=GET route=other"]);
  });

  it("logs the route without the mount path of the app", async () => {
    mocks.packageContext.appBasePath = "/apps/payments-watch";
    mocks.dashboardDeps.mockRejectedValue(new TypeError(leakMessage));
    await app(post("/apps/payments-watch/login/"));
    expect(lines).toEqual(["[error] dashboard failed: stage=deps error=TypeError method=POST route=/login"]);
  });

  it("logs an error with no usable name as UnknownError", async () => {
    const error = new Error(leakMessage);
    error.name = "  ";
    mocks.dashboardDeps.mockRejectedValue(error);
    await app(post("/login"));
    expect(lines).toEqual(["[error] dashboard failed: stage=deps error=UnknownError method=POST route=/login"]);
  });

  it("logs a thrown value that is not an Error as UnknownError", async () => {
    mocks.dashboardDeps.mockRejectedValue(leakMessage);
    await app(new Request("https://example.test/logout"));
    expect(lines).toEqual(["[error] dashboard failed: stage=deps error=UnknownError method=GET route=/logout"]);
  });

  it("logs nothing when the handler answers", async () => {
    mocks.dashboardDeps.mockResolvedValue({});
    mocks.handleDashboard.mockResolvedValue(new Response("ok"));
    expect((await app(new Request("https://example.test/login"))).status).toBe(200);
    expect(lines).toEqual([]);
  });
});
