import { readFileSync } from "node:fs";
import type { Account, Activity } from "@automations/shared";
import { CHILD1, FAMILY_ID, NRB } from "./ledger.ts";

/** Invented organizer answers for the end-to-end payment flow test. One entry in `FLOW_SERVICES` for each ledger Service. */
export type Stage = "open" | "settled" | "failed";
export interface Answer {
  status?: number;
  body: string;
  location?: string;
}
export type Answers = Record<string, Answer>;

export interface ServiceFlow {
  account: Account;
  activity: Activity;
  /** The answers of the organizer in one stage. A key is `METHOD origin/path`. */
  answers(stage: Stage): Answers;
  /** The Payments that the open stage must store: concrete organizer name, amount in grosze. */
  payments: ReadonlyArray<{ organizer: string; amount: number }>;
  /** True when the open Payments of the Service get a QR. */
  hasQr: boolean;
}

export const SECRETS = {
  CHILD1_ACTIVENOW_LOGIN: "login-one",
  CHILD1_ACTIVENOW_PASSWORD: "password one",
  CHILD1_EDUSKY_LOGIN: "login-two",
  CHILD1_EDUSKY_PASSWORD: "password two",
  CHILD1_MONDO_LOGIN: "login-three",
  CHILD1_MONDO_PASSWORD: "password three",
  EDUSKY_CLIENT_SECRET: "client-secret",
};

const NIP = "5261040811";
const html = (name: string): string => readFileSync(new URL(`../fixtures/payment-flow/${name}`, import.meta.url), "utf8");
const json = (value: unknown, status = 200): Answer => ({ status, body: JSON.stringify(value) });

const account = (id: string, service: Account["service"], origin: string, group: string): Account => ({
  id, family_id: FAMILY_ID, child_id: CHILD1, service, origin, group, enabled: true,
  login_secret: `CHILD1_${service.toUpperCase()}_LOGIN`, password_secret: `CHILD1_${service.toUpperCase()}_PASSWORD`,
});

const activity = (id: string, accountId: string, name: string): Activity => ({
  id, family_id: FAMILY_ID, child_id: CHILD1, account_id: accountId, name, weekday: 2, start_time: "15:00", end_time: "16:00", place: "Example Hall", enabled: true,
});

const ACTIVENOW = "https://activenow.example.org";
const EDUSKY = "https://organizer.edusky.example.org";
const MONDO = "https://mondo.example.org";

const activenowAnswers = (): Answers => ({
  [`GET ${ACTIVENOW}/users/sign_in`]: { body: html("activenow-login.html") },
  [`POST ${ACTIVENOW}/users/sign_in`]: { body: html("activenow-picker.html") },
  [`POST ${ACTIVENOW}/role_selector/change_role`]: { status: 302, body: "", location: "/client_panel/upcoming_classes" },
  [`GET ${ACTIVENOW}/client_panel/upcoming_classes`]: { body: html("activenow-panel.html") },
  [`GET ${ACTIVENOW}/client_panel/all_events/events`]: { body: html("activenow-lessons.html") },
  [`GET ${ACTIVENOW}/client_panel/settlements/index`]: { body: html("activenow-settlements.html") },
  [`GET ${ACTIVENOW}/client_panel/settlements/table`]: { body: html("activenow-settlements-future.html") },
});

const mondoAnswers = (): Answers => ({
  [`POST ${MONDO}/login`]: { body: html("mondo-picker.html") },
  [`GET ${MONDO}/parent/xhr-saldo/h-one`]: { body: html("mondo-saldo.html") },
  [`GET ${MONDO}/parent/xhr-activity/h-one`]: { body: html("mondo-activity.html") },
});

/** Two agreements of one login: Piano (8000 grosze) and Violin (6000). In the settled stage the organizer shows the Piano payment. */
const agreement = (id: number, number: string, course: string, value: number, made: unknown[]) => ({
  id, agreementNumber: number, courseTitle: course, debtValue: made.length > 0 ? 0 : value, plan: [{ dateTo: "2026-12-05", value }], made,
  transfer: { recipientName: "Example Foundation", nip: NIP, account: NRB },
});

const eduskyAnswers = (stage: Stage): Answers => {
  const made = stage === "settled" ? [{ paymentDate: "2026-12-11", value: 80 }] : [];
  const piano = agreement(1, "AG/1/2026", "Piano", 80, made);
  const violin = agreement(2, "AG/2/2026", "Violin", 60, []);
  const failed = stage === "failed" ? { status: 500, body: "error" } : undefined;
  return {
    [`GET ${EDUSKY}/core/web/external/baseconfig`]: json({ OAuth2: { clientId: "cid", accessTokenUri: `${EDUSKY}/core/web/oauth/v2/token` } }),
    [`GET ${EDUSKY}/core/web/oauth/v2/token`]: failed ?? json({ access_token: "tok" }),
    [`GET ${EDUSKY}/core/web/api/common/users/auth`]: json({ id: 6, id_userdata: 7, roles: ["ROLE_PARENT"] }),
    [`GET ${EDUSKY}/core/web/api/ext/calendaritemslist`]: json([]),
    [`GET ${EDUSKY}/core/web/api/ext/agreements`]: json({ data: [{ id: 1 }, { id: 2 }] }),
    [`GET ${EDUSKY}/core/web/api/ext/agreements/1`]: json(piano),
    [`GET ${EDUSKY}/core/web/api/ext/agreements/2`]: json(violin),
    [`GET ${EDUSKY}/core/web/api/ext/agreementinvoicesbalance`]: json({ made: [] }),
  };
};

const ids = { activenow: "00000000-0000-4000-8000-0000000000a1", mondo: "00000000-0000-4000-8000-0000000000a2", edusky: "00000000-0000-4000-8000-0000000000a3" };

export const FLOW_SERVICES: Record<string, ServiceFlow> = {
  activenow: {
    account: account(ids.activenow, "activenow", ACTIVENOW, "Child One"),
    activity: activity("00000000-0000-4000-8000-0000000000d1", ids.activenow, "Dance"),
    answers: activenowAnswers,
    payments: [{ organizer: "Dance", amount: 15000 }],
    hasQr: false,
  },
  edusky: {
    account: account(ids.edusky, "edusky", EDUSKY, "Child One"),
    activity: activity("00000000-0000-4000-8000-0000000000d3", ids.edusky, "Piano"),
    answers: eduskyAnswers,
    payments: [{ organizer: "Example Foundation - Piano", amount: 8000 }, { organizer: "Example Foundation - Violin", amount: 6000 }],
    hasQr: true,
  },
  mondo: {
    account: account(ids.mondo, "mondo", MONDO, "Child One"),
    activity: activity("00000000-0000-4000-8000-0000000000d2", ids.mondo, "Choir"),
    answers: mondoAnswers,
    payments: [{ organizer: "Choir", amount: 4000 }],
    hasQr: false,
  },
};
