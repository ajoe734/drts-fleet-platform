import { spawnSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  caseProblems,
  evaluate,
  finalize,
  invoiceStop,
  JourneyStop,
  registerLedgerSecrets,
  REQUIRED_CASES,
  RUNTIME_SERVICES,
  safeStop,
  SecretGuard,
  UNVERIFIED,
  zeroFares,
  type CaseId,
  type CaseReceipt,
  type InvoiceSubmit,
  type OrderReceipt,
  type RuntimeSnapshot,
  type SettingReceipt,
  type VerdictInput,
} from "../../e2e/shared-dev-noncore-journey/evidence";

const SHA = "a".repeat(40);
const OTHER = "b".repeat(40);

let next = 0;
const order = (
  caseId: CaseId,
  slot: string = caseId,
  invoiceId = `invoice-${next + 1}`,
  lineCount = 1,
): OrderReceipt => {
  const id = `${++next}`;
  const travel = caseId.startsWith("travel_");
  const fare = { currency: "TWD", amountMinor: 120_000 };
  return {
    slot,
    bookingId: `booking-${id}`,
    orderId: `order-${id}`,
    businessDispatchSubtype: travel
      ? "travel_agency_transfer"
      : "credit_card_airport_transfer",
    direction:
      caseId === "airport_pickup"
        ? "pickup"
        : caseId === "airport_dropoff"
          ? "dropoff"
          : null,
    dispatch: {
      dispatchJobId: `job-${id}`,
      assignmentId: `assignment-${id}`,
      taskId: `task-${id}`,
      driverId: `driver-${id}`,
      vehicleId: `vehicle-${id}`,
    },
    completion: {
      orderStatus: "completed",
      taskStatus: "completed",
      startedAt: "2026-12-25T01:00:00.000Z",
      completedAt: "2026-12-25T01:00:30.000Z",
      stopCount: travel ? 4 : 2,
      actualDistanceKm: 0.33,
      actualDurationSec: 30,
    },
    fare: {
      quoted: fare,
      actual: fare,
      partnerPage: travel ? "included_in_tour" : "amount_shown",
    },
    invoice: {
      invoiceId,
      periodStart: "2026-12-25T01:00:00.000Z",
      periodEnd: "2026-12-25T01:00:30.000Z",
      lineAmount: fare,
      invoiceAmount: fare,
      lineCount,
      otherLineCount: 0,
      linesSumToTotal: true,
      invoicesForPeriod: 1,
      timesInvoiced: 1,
      tenantPageRead: true,
      opsPageRead: true,
    },
  };
};
const SLOTS = [
  "out/A/A",
  "out/A/B",
  "out/C/C",
  "out/C/D",
  "back/B/A",
  "back/B/B",
];
const passing = (caseId: CaseId): CaseReceipt => {
  const invoiceId = `invoice-group-${next}`;
  return {
    caseId,
    status: "completed",
    orders:
      caseId === "travel_group"
        ? SLOTS.map((slot) => order(caseId, slot, invoiceId, SLOTS.length))
        : [order(caseId)],
  };
};
const runtime = (sha = SHA, revision = "1"): RuntimeSnapshot =>
  Object.fromEntries(
    RUNTIME_SERVICES.map((role) => [
      role,
      {
        service: `drts-dev-${role}`,
        revision: `${role}-${revision}`,
        sha,
        origin: `https://${role}.fake.run.app`,
      },
    ]),
  );
const setting = (restored: boolean): SettingReceipt => ({
  kind: "service_product",
  ref: "travel_agency_transfer",
  action: "created",
  before: null,
  during: { active: true },
  readback: { active: !restored },
  restored,
  remains: restored ? "紀錄已停用並留下" : null,
});
const input = (): VerdictInput => ({
  runtimeSha: SHA,
  before: runtime(),
  after: runtime(),
  cases: REQUIRED_CASES.map(passing),
  stop: null,
  cleanup: {
    result: "clean",
    steps: [{ step: "entry-deactivated", ref: "sim", result: "done" }],
    settings: [setting(true)],
  },
  leaks: [],
});

describe("verdict", () => {
  it("passes only the complete run", () => {
    expect(evaluate(input())).toEqual({ result: "passed", reasons: [] });
  });

  it.each(REQUIRED_CASES)("fails without %s", (caseId) => {
    const value = input();
    value.cases = value.cases!.filter((item) => item.caseId !== caseId);
    expect(evaluate(value)).toEqual({
      result: "failed",
      reasons: [`${caseId}:CASE_MISSING`],
    });
  });

  it.each(REQUIRED_CASES)("fails when %s has no order", (caseId) => {
    const value = input();
    value.cases!.find((item) => item.caseId === caseId)!.orders = [];
    expect(evaluate(value).reasons).toContain(`${caseId}:ORDER_COUNT`);
  });

  it("does not count a skipped or empty run", () => {
    for (const cases of [null, []])
      expect(evaluate({ ...input(), cases }).reasons).toEqual([
        "ZERO_SAMPLES",
        ...REQUIRED_CASES.map((caseId) => `${caseId}:CASE_MISSING`),
      ]);
    const skipped = input();
    (skipped.cases![0] as { status: string }).status = "skipped";
    expect(evaluate(skipped).reasons).toEqual([
      "airport_pickup:CASE_FAILED:UNKNOWN",
    ]);
  });

  it("fails on a stop, even when all four cases were recorded", () => {
    expect(
      evaluate({ ...input(), stop: { code: "JOURNEY_TIMEOUT" } }).reasons,
    ).toEqual(["JOURNEY_STOPPED:JOURNEY_TIMEOUT"]);
  });

  it.each([
    ["one service before", "before", "RUNTIME_BEFORE_SHA_DIFFERS:api"],
    ["one service after", "after", "RUNTIME_AFTER_SHA_DIFFERS:api"],
  ] as const)("fails when %s runs another version", (_name, phase, reason) => {
    const value = input();
    value[phase]!.api!.sha = OTHER;
    expect(evaluate(value).reasons).toEqual([reason, "RUNTIME_CHANGED:api"]);
  });

  it("fails when a new revision serves the same version", () => {
    const value = input();
    value.after!.tenant!.revision = "tenant-2";
    expect(evaluate(value).reasons).toEqual(["RUNTIME_CHANGED:tenant"]);
  });

  it("fails without one of the two runtime checks", () => {
    expect(evaluate({ ...input(), after: null }).reasons).toEqual([
      "RUNTIME_AFTER_MISSING",
    ]);
    const value = input();
    delete value.before!.partner;
    expect(evaluate(value).reasons).toContain("RUNTIME_BEFORE_MISSING:partner");
  });

  it("fails without a complete cleanup", () => {
    expect(evaluate({ ...input(), cleanup: null }).reasons).toEqual([
      "CLEANUP_NOT_RUN",
    ]);
    for (const result of ["failed", "not_run"])
      expect(
        evaluate({
          ...input(),
          // A summary that contradicts its own steps is not believed.
          cleanup: {
            result: "clean",
            steps: [{ step: "x", ref: "y", result }],
            settings: [],
          },
        }).reasons,
      ).toEqual(["CLEANUP_INCOMPLETE"]);
    expect(
      evaluate({
        ...input(),
        cleanup: { result: "incomplete", steps: [], settings: [] },
      }).reasons,
    ).toEqual(["CLEANUP_INCOMPLETE"]);
  });

  it("fails and names a shared setting that was not restored", () => {
    const value = input();
    value.cleanup!.settings.push({ ...setting(false), ref: "SIM_AREA" });
    expect(evaluate(value)).toEqual({
      result: "failed",
      reasons: ["SETTING_NOT_RESTORED:SIM_AREA"],
    });
  });

  it("fails when one case was recorded twice", () => {
    const value = input();
    value.cases!.push(passing("travel_single"));
    expect(evaluate(value).reasons).toEqual(["travel_single:CASE_DUPLICATED"]);
  });

  it("fails when two orders share an identity", () => {
    for (const change of [
      (a: OrderReceipt, b: OrderReceipt) => (a.orderId = b.orderId),
      (a: OrderReceipt, b: OrderReceipt) =>
        (a.dispatch.vehicleId = b.dispatch.vehicleId),
    ]) {
      const value = input();
      change(value.cases![0]!.orders[0]!, value.cases![3]!.orders[2]!);
      expect(evaluate(value).reasons).toEqual([
        "IDENTITY_REUSED_ACROSS_ORDERS",
      ]);
    }
  });
});

describe("one case", () => {
  const change = (caseId: CaseId, edit: (value: OrderReceipt) => unknown) => {
    const receipt = passing(caseId);
    edit(receipt.orders[0]!);
    return caseProblems(receipt);
  };
  it.each<[string, (value: OrderReceipt) => unknown, string]>([
    [
      "no dispatch job",
      (o) => (o.dispatch.dispatchJobId = ""),
      "ORDER_OR_DISPATCH_MISSING",
    ],
    ["no booking", (o) => (o.bookingId = ""), "ORDER_OR_DISPATCH_MISSING"],
    [
      "no vehicle",
      (o) => delete (o.dispatch as Partial<typeof o.dispatch>).vehicleId,
      "ORDER_OR_DISPATCH_MISSING",
    ],
    [
      "an open order",
      (o) => (o.completion.orderStatus = "on_trip"),
      "COMPLETION_MISSING",
    ],
    [
      "an open task",
      (o) => (o.completion.taskStatus = "on_trip"),
      "COMPLETION_MISSING",
    ],
    [
      "no distance",
      (o) => (o.completion.actualDistanceKm = 0),
      "COMPLETION_MISSING",
    ],
    [
      "an instant trip",
      (o) => (o.completion.actualDurationSec = 20),
      "COMPLETION_MISSING",
    ],
    [
      "an end before the start",
      (o) => (o.completion.completedAt = o.completion.startedAt),
      "COMPLETION_MISSING",
    ],
    [
      "no quote",
      (o) => delete (o.fare as Partial<typeof o.fare>).quoted,
      "FARE_READBACK_MISSING",
    ],
    [
      "a fare without a currency",
      (o) => (o.fare.actual = { currency: "", amountMinor: 120_000 }),
      "FARE_READBACK_MISSING",
    ],
    [
      "no fare page",
      (o) => (o.fare.partnerPage = "included_in_tour"),
      "FARE_READBACK_MISSING",
    ],
    [
      "no invoice",
      (o) => (o.invoice.invoiceId = ""),
      "INVOICE_READBACK_MISSING",
    ],
    [
      "another line amount",
      (o) => (o.invoice.lineAmount = { currency: "TWD", amountMinor: 1 }),
      "INVOICE_READBACK_MISSING",
    ],
    [
      "a line without a currency",
      (o) => (o.invoice.lineAmount = { currency: "", amountMinor: 120_000 }),
      "INVOICE_READBACK_MISSING",
    ],
    [
      "a negative invoice",
      (o) => (o.invoice.invoiceAmount = { currency: "TWD", amountMinor: -1 }),
      "INVOICE_READBACK_MISSING",
    ],
    [
      "an impossible line count",
      (o) => Object.assign(o.invoice, { lineCount: 0, otherLineCount: -1 }),
      "INVOICE_READBACK_MISSING",
    ],
    [
      "a wrong invoice total",
      (o) => (o.invoice.linesSumToTotal = false),
      "INVOICE_READBACK_MISSING",
    ],
    [
      "an unread tenant page",
      (o) => (o.invoice.tenantPageRead = false),
      "INVOICE_READBACK_MISSING",
    ],
    [
      "an unread Ops page",
      (o) => (o.invoice.opsPageRead = false),
      "INVOICE_READBACK_MISSING",
    ],
    [
      "a period that starts one millisecond late",
      (o) => {
        o.invoice.periodStart = "2026-12-25T01:00:30.001Z";
        o.invoice.periodEnd = "2026-12-25T01:00:31.000Z";
      },
      "INVOICE_PERIOD_MISSES_ORDER",
    ],
    [
      "a period that ends one millisecond early",
      (o) => (o.invoice.periodEnd = "2026-12-25T01:00:29.999Z"),
      "INVOICE_PERIOD_MISSES_ORDER",
    ],
    [
      "no period",
      (o) => delete (o.invoice as Partial<typeof o.invoice>).periodEnd,
      "INVOICE_PERIOD_MISSES_ORDER",
    ],
    [
      "a second invoice after the same form was sent again",
      (o) => (o.invoice.invoicesForPeriod = 2),
      "INVOICE_REPEATED",
    ],
    [
      "a period that was not sent again",
      (o) => delete (o.invoice as Partial<typeof o.invoice>).invoicesForPeriod,
      "INVOICE_REPEATED",
    ],
    [
      "a trip billed again with a later end",
      (o) => (o.invoice.timesInvoiced = 2),
      "ORDER_BILLED_TWICE",
    ],
    [
      "trips that were not sent with a later end",
      (o) => delete (o.invoice as Partial<typeof o.invoice>).timesInvoiced,
      "ORDER_BILLED_TWICE",
    ],
    [
      "the other direction",
      (o) => (o.direction = "dropoff"),
      "WRONG_DIRECTION",
    ],
    [
      "another service",
      (o) => {
        o.businessDispatchSubtype = "travel_agency_transfer";
        o.fare.partnerPage = "included_in_tour";
      },
      "WRONG_SERVICE",
    ],
  ])("is not proven with %s", (_name, edit, problem) => {
    expect(change("airport_pickup", edit)).toEqual([problem]);
  });

  it("explains every line of the invoice", () => {
    const extra = passing("airport_dropoff");
    extra.orders[0]!.invoice.lineCount = 2;
    expect(caseProblems(extra)).toEqual(["INVOICE_LINES"]);
    extra.orders[0]!.invoice.otherLineCount = 1;
    expect(caseProblems(extra)).toEqual([]);
    const split = passing("travel_group");
    split.orders[3]!.invoice.invoiceId = "invoice-another";
    expect(caseProblems(split)).toEqual(["INVOICE_LINES"]);
  });

  it("needs the selected stops of a Travel trip", () => {
    expect(
      change("travel_single", (o) => (o.completion.stopCount = 2)),
    ).toEqual(["STOPS_MISSING"]);
  });

  it("needs all six vehicles in three departures of two legs", () => {
    const five = passing("travel_group");
    five.orders.pop();
    expect(caseProblems(five)).toEqual([
      "ORDER_COUNT",
      "INVOICE_LINES",
      "GROUP_SHAPE",
    ]);
    const oneLeg = passing("travel_group");
    oneLeg.orders.forEach(
      (item, index) => (item.slot = `out/${index % 3}/${index}`),
    );
    expect(caseProblems(oneLeg)).toEqual(["GROUP_SHAPE"]);
    const twoBatches = passing("travel_group");
    twoBatches.orders.forEach(
      (item, index) => (item.slot = `${index % 2}/x/${index}`),
    );
    expect(caseProblems(twoBatches)).toEqual(["GROUP_SHAPE"]);
  });
});

describe("an invoice page that did not open", () => {
  const answered: InvoiceSubmit = {
    sent: true,
    status: 200,
    shown: null,
    refusalCode: null,
    signedOut: false,
    recorded: false,
  };
  it.each<[string, Partial<InvoiceSubmit>, string]>([
    [
      "the browser kept the form back",
      { sent: false, status: null },
      "INVOICE_FORM_NOT_SENT invoiceRecorded=false",
    ],
    [
      // Run 51914353293 on shared dev: the site itself refused all four.
      "the tenant site refused the form",
      { status: 500, shown: "refused" },
      "INVOICE_SITE_REFUSED HTTP 500 invoiceRecorded=false",
    ],
    [
      "the billing API refused the period",
      { shown: "refused", refusalCode: "VALIDATION_ERROR" },
      "INVOICE_API_REFUSED VALIDATION_ERROR invoiceRecorded=false",
    ],
    [
      "nothing answered, and the register cannot be read either",
      { status: null, recorded: null },
      "INVOICE_NO_ANSWER",
    ],
    [
      "nothing answered, but the invoice exists",
      { status: null, recorded: true },
      "INVOICE_NO_ANSWER invoiceRecorded=true",
    ],
    [
      "the invoice exists, but its page did not open",
      { shown: "created", recorded: true },
      "INVOICE_PAGE_NOT_OPENED invoiceRecorded=true",
    ],
    [
      "the session had ended",
      { status: 303, signedOut: true },
      "INVOICE_SIGNED_OUT invoiceRecorded=false",
    ],
  ])("says that %s", (_name, seen, message) => {
    expect(invoiceStop({ ...answered, ...seen }).message).toBe(message);
  });

  it("keeps anything but an error code out of the stop", () => {
    for (const refusalCode of [
      "No eligible trips found",
      "0900000036",
      "eyJ.a.b",
    ])
      expect(
        invoiceStop({ ...answered, shown: "refused", refusalCode }).message,
      ).toBe("INVOICE_API_REFUSED invoiceRecorded=false");
  });

  it("keeps the reason and the register answer in the receipt", () => {
    const stop = safeStop(
      invoiceStop({ ...answered, status: 500 }),
      "tenant generates the invoice",
    );
    const receipt: CaseReceipt = {
      caseId: "airport_pickup",
      status: "failed",
      orders: [],
      failure: { code: stop.code, ...stop.facts },
    };
    expect(receipt.failure).toEqual({
      code: "INVOICE_SITE_REFUSED",
      stage: "tenant generates the invoice",
      status: 500,
      invoiceRecorded: false,
    });
    expect(caseProblems(receipt)).toEqual(["CASE_FAILED:INVOICE_SITE_REFUSED"]);
  });
});

describe("secrets", () => {
  // Fake values with the shapes of real ones.
  const JWT = `eyJ${"h".repeat(12)}.${"p".repeat(12)}.${"s".repeat(12)}`;
  const API_KEY = 'fake-"key"/with+escapes=='; // gitleaks:allow
  const quiet = () => new SecretGuard(() => undefined);

  it.each([
    ["jwt", JWT],
    ["bearer", "Bearer fake-opaque-token"],
    ["google-token", "ya29.fake-access-token"],
    ["private-key", ["-----BEGIN", "PRIVATE KEY-----"].join(" ")],
    ["phone", "call 0900000036 now"],
    ["phone", "+886 900-000-036"],
  ])("finds a %s", (name, content) => {
    expect(quiet().findings(content)).toContain(name);
  });

  it("does not take identifiers for phone numbers", () => {
    expect(
      quiet().findings(
        "10000000-0000-0000-0000-000000000901 b0912345678 2026-12-25T09:12:34.567Z 0912345678901",
      ),
    ).toEqual([]);
  });

  it("finds a registered value in its raw, JSON and URL form, and masks it once", () => {
    const masks: string[] = [];
    const guard = new SecretGuard((value) => masks.push(value));
    guard.add(API_KEY);
    guard.add(API_KEY);
    guard.add("short");
    expect(masks).toEqual([API_KEY]);
    for (const content of [
      API_KEY,
      JSON.stringify({ key: API_KEY }),
      `?k=${encodeURIComponent(API_KEY)}`,
    ])
      expect(guard.findings(content)).toEqual(["registered-value"]);
  });

  it("takes tokens, keys and phones from the ledger, not identifiers", () => {
    const masks: string[] = [];
    registerLedgerSecrets(new SecretGuard((value) => masks.push(value)), {
      sessions: [
        { role: "admin", token: "token-value", sessionId: "session-1234" },
      ],
      entries: [
        {
          entrySlug: "sim-entry-slug",
          keyId: "key-12345",
          apiKey: "api-key-value",
        },
      ],
      devices: [
        {
          activationToken: "activation-value",
          bindingId: "binding-1",
          token: null,
        },
      ],
      contactPhone: "0900000034",
    });
    expect(masks).toEqual([
      "token-value",
      "api-key-value",
      "activation-value",
      "0900000034",
    ]);
  });

  it("keeps page and network messages out of a stop", () => {
    const cases = [
      [
        new Error("expect(locator).toHaveText failed\nReceived: 0900000036"),
        "PAGE_CHECK_FAILED",
      ],
      [
        Object.assign(new Error(`page.goto ${JWT}`), { name: "TimeoutError" }),
        "PAGE_CHECK_FAILED",
      ],
      [new TypeError(`Bearer ${JWT}`), "UNEXPECTED_FAILURE"],
      ["0900000036", "UNEXPECTED_FAILURE"],
    ] as const;
    for (const [error, code] of cases)
      expect(safeStop(error, "a stage").message).toBe(`${code} a stage`);
    const placed = new Error("expect(locator) 0900000036");
    placed.stack = `Error: 0900000036
    at open (/w/node_modules/playwright/lib/page.js:1:2)
    at step (/w/tests/e2e/shared-dev-noncore-journey/noncore-journey.spec.ts:1123:9)
    at test (/w/tests/e2e/shared-dev-noncore-journey/noncore-journey.spec.ts:1500:3)`;
    expect(safeStop(placed, "a stage").message).toBe(
      "PAGE_CHECK_FAILED a stage at noncore-journey.spec.ts:1123",
    );
    const own = new JourneyStop("CODE", { stage: "first" });
    expect(safeStop(own, "second")).toBe(own);
  });
});

describe("receipt on disk", () => {
  let directory: string;
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "noncore-evidence-"));
  });
  afterEach(() => rm(directory, { recursive: true }));
  const put = (name: string, value: unknown) =>
    writeFile(join(directory, name), JSON.stringify(value));
  const run = (guard = new SecretGuard(() => undefined)) =>
    finalize({
      directory,
      runtimeSha: SHA,
      definitionSha: OTHER,
      runUrl: "https://github.com/example/repo/actions/runs/1",
      guard,
    });
  const complete = async () => {
    const value = input();
    await put("journey.json", { cases: value.cases, stop: null });
    await put("runtime-before.json", value.before);
    await put("runtime-after.json", value.after);
    await put("cleanup.json", value.cleanup);
    // Playwright's own output directory.
    await mkdir(join(directory, "test-output"), { recursive: true });
  };

  it("lists every order and what stays unproven", async () => {
    await complete();
    const receipt = await run();
    expect(receipt).toMatchObject({
      result: "passed",
      runtimeSha: SHA,
      definitionSha: OTHER,
      crossPeriodAllocation: { status: "pending_verification", samples: 0 },
    });
    expect(receipt.cases.flatMap((item) => item.orders)).toHaveLength(9);
    expect(receipt.unverified).toEqual(UNVERIFIED);
    // Every setting the run added, with its value after the restore.
    expect(receipt.cleanup!.settings).toEqual([setting(true)]);
    const simulated = receipt.simulated.join("\n");
    expect(simulated).toContain("外部地理資料");
    expect(simulated).toContain("文件");
    expect(simulated).toContain("SIM 示範邊界");
    expect(
      JSON.parse(await readFile(join(directory, "receipt.json"), "utf8")),
    ).toEqual(JSON.parse(JSON.stringify(receipt)));
  });

  it.each([
    ["every case", [...REQUIRED_CASES]],
    ["Travel only", ["travel_single", "travel_group"] as CaseId[]],
  ])("names %s when its fares were all zero", async (_name, expected) => {
    await complete();
    const zero = input().cases!;
    for (const { fare, invoice } of zero
      .filter(({ caseId }) => expected.includes(caseId))
      .flatMap((item) => item.orders))
      for (const amount of [
        fare.quoted,
        fare.actual,
        invoice.lineAmount,
        invoice.invoiceAmount,
      ])
        amount.amountMinor = 0;
    await put("journey.json", { cases: zero, stop: null });
    const receipt = await run();
    expect(receipt.result).toBe("passed");
    expect(receipt.unverified).toEqual([...UNVERIFIED, zeroFares(expected)]);
  });

  it("fails from an empty directory instead of passing", async () => {
    const receipt = await run();
    expect(receipt.result).toBe("failed");
    expect(receipt.reasons).toEqual([
      "RUNTIME_BEFORE_MISSING",
      "RUNTIME_AFTER_MISSING",
      "ZERO_SAMPLES",
      ...REQUIRED_CASES.map((caseId) => `${caseId}:CASE_MISSING`),
      "CLEANUP_NOT_RUN",
    ]);
  });

  it("fails after a killed run, whose record says it did not finish", async () => {
    await complete();
    await put("journey.json", {
      cases: input().cases!.slice(0, 2),
      stop: { code: "JOURNEY_NOT_FINISHED", stage: "travel_single" },
    });
    expect((await run()).reasons).toEqual([
      "JOURNEY_STOPPED:JOURNEY_NOT_FINISHED",
      "travel_single:CASE_MISSING",
      "travel_group:CASE_MISSING",
    ]);
  });

  it.each([
    ["a registered key", "fake-registered-key"],
    ["a phone", "0900000036"],
  ])(
    "deletes a file with %s before it can be uploaded",
    async (_name, value) => {
      await complete();
      await put("cleanup.json", { result: "clean", steps: [], note: value });
      const guard = new SecretGuard(() => undefined);
      guard.add("fake-registered-key");
      const receipt = await run(guard);
      expect(receipt.result).toBe("failed");
      expect(receipt.reasons).toContain(
        "ARTIFACT_CONTAINS_SECRET:cleanup.json",
      );
      expect(await readdir(directory)).not.toContain("cleanup.json");
      expect(
        await readFile(join(directory, "receipt.json"), "utf8"),
      ).not.toContain(value);
    },
  );

  it("gives the workflow step the result as its exit code", async () => {
    const command = (env: Record<string, string>) =>
      spawnSync(
        resolve("node_modules/.bin/tsx"),
        [resolve("tests/e2e/shared-dev-noncore-journey/evidence.ts")],
        {
          cwd: root,
          encoding: "utf8",
          timeout: 60_000,
          env: { PATH: process.env.PATH!, HOME: root, ...env },
        },
      );
    const root = directory;
    const env = {
      NONCORE_LEDGER_PATH: join(root, "ledger.json"),
      EXPECTED_RUNTIME_SHA: SHA,
      EXPECTED_DEFINITION_SHA: OTHER,
    };
    directory = join(root, ".artifacts/shared-dev-noncore-journey");
    try {
      await mkdir(directory, { recursive: true });
      await complete();
      expect(command(env)).toMatchObject({
        status: 0,
        stdout: "[noncore] result=passed\n",
      });
      await rm(join(directory, "cleanup.json"));
      expect(command(env)).toMatchObject({
        status: 1,
        stdout: "[noncore] result=failed\n[noncore] CLEANUP_NOT_RUN\n",
      });
      expect(command({ ...env, EXPECTED_RUNTIME_SHA: "" })).toMatchObject({
        status: 1,
        stderr:
          "[noncore] ENVIRONMENT_MISSING finalize missing=EXPECTED_RUNTIME_SHA\n",
      });
    } finally {
      directory = root;
    }
  }, 120_000);

  it("refuses to write a file that holds a secret", async () => {
    const guard = new SecretGuard(() => undefined);
    guard.add("fake-registered-key");
    const path = join(directory, "journey.json");
    await expect(
      guard.write(path, { note: "fake-registered-key" }),
    ).rejects.toThrow("RECEIPT_CONTAINS_SECRET");
    expect(await readdir(directory)).toEqual([]);
  });
});
