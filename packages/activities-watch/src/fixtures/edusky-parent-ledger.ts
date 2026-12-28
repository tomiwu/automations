/**
 * Invented answers of the Edusky API for a `ROLE_PARENT` login. The field names and types are the ones of the
 * recorded parent responses. The values are invented. The auth answer has no `agreements` field, and the old
 * list `agreements?page=1&perPage=20` answers HTTP 403 for a parent: only the `ext/` paths work.
 */
export const eduskyParentAuth = {
  id: 6,
  id_userdata: 7,
  username: "parent@example.org",
  email: "parent@example.org",
  roles: ["ROLE_PARENT"],
  name: "Parent",
  surname: "Example",
  financeDisable: 0,
  blockSettlementInfo: 0,
  blockSettlementView: 0,
};

export const eduskyForbiddenList = { title: "Forbidden", text: "Access denied" };

// The wrapper is one of the wrappers that the successful reader accepted.
export const eduskyParentList = {
  data: [
    { id: 90210 },
    { id: 90211 },
  ],
};

export const eduskyParentAgreement = {
  id: 90210,
  agreementStatus: 1,
  agreementNumber: "AB12CD34/2026",
  childName: "Child Two",
  courseTitle: "Example Course",
  debtValue: "120.50",
  paymentPlan: [
    { dateTo: "2026-10-10", value: "120.50", paymentMissingValue: 0 },
    { dateTo: "2026-11-10", value: "120.50", paymentMissingValue: 120 },
  ],
  paymentsMade: [
    { paymentDate: "2026-10-02", transferDate: "2026-10-01", value: "120.50" },
  ],
  bankAccount: "61109010140000071219812874",
};

export const eduskyParentBalance = {
  balance: { paymentsDueSum: "241.00", paymentsMadeSum: "120.50" },
};

/** The second agreement of the same login. It belongs to `Child One`. */
export const eduskyParentAgreementTwo = {
  id: 90211,
  agreementStatus: 1,
  agreementNumber: "EF56GH78/2026",
  childName: "Child One",
  courseTitle: "Example Course",
  debtValue: "80.00",
  paymentPlan: [
    { dateTo: "2026-10-12", value: "80.00", paymentMissingValue: 80 },
  ],
  paymentsMade: [],
  bankAccount: "61109010140000071219812874",
};

export const eduskyParentBalanceTwo = {
  balance: { paymentsDueSum: "80.00", paymentsMadeSum: "0.00" },
};
