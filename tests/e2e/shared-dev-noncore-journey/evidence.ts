/**
 * Receipt, verdict and secret rules for the shared dev airport/Travel run.
 *
 * Every file a run leaves behind passes through SecretGuard. `finalize` is the
 * only place that may say "passed": it needs all four cases, the same runtime
 * before and after, and a complete cleanup.
 */
import { readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  mask,
  persistPrivateJson,
} from "../owned-referral-business-journey/protocol";

export const ARTIFACT_DIRECTORY = ".artifacts/shared-dev-noncore-journey";

export const REQUIRED_CASES = [
  "airport_pickup",
  "airport_dropoff",
  "travel_single",
  "travel_group",
] as const;
export type CaseId = (typeof REQUIRED_CASES)[number];

/** The declared tour: two legs, three departures, six vehicles. */
export const GROUP_SHAPE = { legs: 2, batches: 3, vehicles: 6 } as const;

export const RUNTIME_SERVICES = [
  "api",
  "admin",
  "ops",
  "partner",
  "tenant",
] as const;
export type ServiceRole = (typeof RUNTIME_SERVICES)[number];

export type StopFacts = {
  stage?: string;
  status?: number;
  apiCode?: string;
  missing?: string[];
  slot?: string;
  /** Harness file and line; the page text of the error is never kept. */
  at?: string;
  /** Whether the tenant's register holds an invoice for the period sent. */
  invoiceRecorded?: boolean;
};

/** The only error type whose text may reach a log or a file. */
export class JourneyStop extends Error {
  constructor(
    readonly code: string,
    readonly facts: StopFacts = {},
  ) {
    super(
      [
        code,
        facts.stage,
        facts.slot && `slot=${facts.slot}`,
        facts.status && `HTTP ${facts.status}`,
        facts.apiCode,
        facts.missing?.length && `missing=${facts.missing.join(",")}`,
        facts.invoiceRecorded !== undefined &&
          `invoiceRecorded=${facts.invoiceRecorded}`,
        facts.at && `at ${facts.at}`,
      ]
        .filter(Boolean)
        .join(" "),
    );
    this.name = "JourneyStop";
  }
}

export function demand(
  value: unknown,
  code: string,
  facts: StopFacts = {},
): asserts value {
  if (!value) throw new JourneyStop(code, facts);
}

/** Drop messages, stacks and call logs: they can quote a filled-in value. */
export function safeStop(error: unknown, stage: string): JourneyStop {
  if (error instanceof JourneyStop)
    return error.facts.stage
      ? error
      : new JourneyStop(error.code, { ...error.facts, stage });
  const name = error instanceof Error ? error.name : "";
  const text = error instanceof Error ? error.message : "";
  const pageCheck =
    name === "TimeoutError" ||
    /^(?:expect\(|Error: expect\(|locator\.|page\.|Timed out )/.test(text);
  const at = (error instanceof Error ? (error.stack ?? "") : "").match(
    /e2e\/shared-dev-noncore-journey\/([\w.-]+\.ts:\d+)/,
  )?.[1];
  return new JourneyStop(
    pageCheck ? "PAGE_CHECK_FAILED" : "UNEXPECTED_FAILURE",
    { stage, ...(at ? { at } : {}) },
  );
}

/** What was seen after one click on "Generate invoice"; never any page text. */
export type InvoiceSubmit = {
  /** The form's own request left the page. */
  sent: boolean;
  /** HTTP status of its answer; null when none came. */
  status: number | null;
  /** What the form said afterwards. */
  shown: "created" | "refused" | null;
  /** Error code of the API as the form names it. */
  refusalCode: string | null;
  signedOut: boolean;
  /** The register holds this period; null when it could not be read. */
  recorded: boolean | null;
};

/**
 * Names the first step that failed when the invoice page did not open. A
 * refusal by the site never reached billing; a refusal by the API did. With
 * `invoiceRecorded` true the invoice exists and must not be asked for again.
 */
export function invoiceStop(seen: InvoiceSubmit): JourneyStop {
  const code = !seen.sent
    ? "INVOICE_FORM_NOT_SENT"
    : seen.signedOut
      ? "INVOICE_SIGNED_OUT"
      : seen.status === null
        ? "INVOICE_NO_ANSWER"
        : seen.status >= 400
          ? "INVOICE_SITE_REFUSED"
          : seen.shown === "refused"
            ? "INVOICE_API_REFUSED"
            : "INVOICE_PAGE_NOT_OPENED";
  return new JourneyStop(code, {
    ...(seen.status !== null && seen.status >= 400
      ? { status: seen.status }
      : {}),
    ...(seen.refusalCode && /^[A-Z][A-Z0-9_]{2,63}$/.test(seen.refusalCode)
      ? { apiCode: seen.refusalCode }
      : {}),
    ...(seen.recorded === null ? {} : { invoiceRecorded: seen.recorded }),
  });
}

const SECRET_SHAPES: readonly [string, RegExp][] = [
  ["jwt", /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/],
  ["bearer", /\bBearer\s+[A-Za-z0-9._~+/-]{8,}/i],
  ["google-token", /\bya29\.[A-Za-z0-9._-]{8,}/],
  ["private-key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  // Boundaries keep the digits inside a UUID or a hash from matching.
  [
    "phone",
    /(?<![0-9A-Za-z])(?:\+?886[ -]?|0)9\d{2}[ -]?\d{3}[ -]?\d{3}(?![0-9A-Za-z])/,
  ],
];

export class SecretGuard {
  private readonly values = new Set<string>();
  constructor(private readonly emit: (value: string) => void = mask) {}

  /** Remember a token, key or phone, and register it as a log mask. */
  add(value: string): string {
    if (value.trim().length >= 8 && !this.values.has(value)) {
      this.values.add(value);
      this.emit(value);
    }
    return value;
  }

  findings(content: string): string[] {
    const found = SECRET_SHAPES.filter(([, shape]) => shape.test(content)).map(
      ([name]) => name,
    );
    // JSON escapes some characters, so compare the encoded form as well.
    if (
      [...this.values].some(
        (value) =>
          content.includes(value) ||
          content.includes(JSON.stringify(value).slice(1, -1)) ||
          content.includes(encodeURIComponent(value)),
      )
    )
      found.push("registered-value");
    return found;
  }

  async write(path: string, value: unknown): Promise<void> {
    demand(
      this.findings(JSON.stringify(value)).length === 0,
      "RECEIPT_CONTAINS_SECRET",
    );
    await persistPrivateJson(path, value);
  }
}

export type Money = { currency: string; amountMinor: number };

export type OrderReceipt = {
  slot: string;
  bookingId: string;
  orderId: string;
  businessDispatchSubtype: string;
  direction: "pickup" | "dropoff" | null;
  dispatch: {
    dispatchJobId: string;
    assignmentId: string;
    taskId: string;
    driverId: string;
    vehicleId: string;
  };
  completion: {
    orderStatus: string;
    taskStatus: string;
    startedAt: string;
    completedAt: string;
    stopCount: number;
    actualDistanceKm: number;
    actualDurationSec: number;
  };
  fare: {
    quoted: Money;
    actual: Money;
    partnerPage: "amount_shown" | "included_in_tour";
  };
  invoice: {
    invoiceId: string;
    /** The period as stored; both ends count, in UTC with milliseconds. */
    periodStart: string;
    periodEnd: string;
    lineAmount: Money;
    invoiceAmount: Money;
    lineCount: number;
    /** Lines of the same invoice that belong to other work on this tenant. */
    otherLineCount: number;
    linesSumToTotal: boolean;
    /** Invoices of this period after the same form was sent a second time. */
    invoicesForPeriod: number;
    /** Lines with this order on all invoices, after sending a later end too. */
    timesInvoiced: number;
    tenantPageRead: boolean;
    opsPageRead: boolean;
  };
};

export type CaseReceipt = {
  caseId: CaseId;
  status: "completed" | "failed";
  orders: OrderReceipt[];
  failure?: { code: string } & StopFacts;
  facts?: Record<string, unknown>;
};

export type RuntimeSnapshot = Partial<
  Record<
    ServiceRole,
    { service: string; revision: string; sha: string; origin: string }
  >
>;

/** One shared setting this run added, and what cleanup read back of it. */
export type SettingReceipt = {
  kind: "service_product" | "service_area";
  ref: string;
  action: "created" | "enabled";
  before: Record<string, unknown> | null;
  during: Record<string, unknown>;
  /** Last value cleanup read; null when there was none or no answer. */
  readback: Record<string, unknown> | null;
  restored: boolean;
  /** What stays behind although it is restored. */
  remains: string | null;
};

export type CleanupReceipt = {
  result: "clean" | "incomplete";
  steps: { step: string; ref: string; result: string; code?: string }[];
  /** Empty when shared dev already had every setting. */
  settings: SettingReceipt[];
};

export type VerdictInput = {
  runtimeSha: string;
  before: RuntimeSnapshot | null;
  after: RuntimeSnapshot | null;
  cases: CaseReceipt[] | null;
  stop: ({ code: string } & StopFacts) | null;
  cleanup: CleanupReceipt | null;
  leaks: string[];
};

const money = (value: Money | undefined): value is Money =>
  Boolean(value) &&
  typeof value!.currency === "string" &&
  value!.currency.length > 0 &&
  Number.isSafeInteger(value!.amountMinor) &&
  value!.amountMinor >= 0;

function orderProblems(order: OrderReceipt): string[] {
  const problems: string[] = [];
  const ids = [
    order.bookingId,
    order.orderId,
    ...Object.values(order.dispatch ?? {}),
  ];
  if (ids.length !== 7 || ids.some((id) => typeof id !== "string" || !id))
    problems.push("ORDER_OR_DISPATCH_MISSING");
  const done = order.completion;
  if (
    done?.orderStatus !== "completed" ||
    done.taskStatus !== "completed" ||
    !(Date.parse(done.completedAt) > Date.parse(done.startedAt)) ||
    !(done.actualDistanceKm > 0) ||
    !(done.actualDurationSec > 20)
  )
    problems.push("COMPLETION_MISSING");
  if (
    !money(order.fare?.quoted) ||
    !money(order.fare?.actual) ||
    order.fare.partnerPage !==
      (order.businessDispatchSubtype === "travel_agency_transfer"
        ? "included_in_tour"
        : "amount_shown")
  )
    problems.push("FARE_READBACK_MISSING");
  const bill = order.invoice;
  if (
    !bill?.invoiceId ||
    !money(bill.lineAmount) ||
    !money(bill.invoiceAmount) ||
    bill.lineAmount.amountMinor !== order.fare?.actual?.amountMinor ||
    !(bill.otherLineCount >= 0) ||
    bill.linesSumToTotal !== true ||
    bill.tenantPageRead !== true ||
    bill.opsPageRead !== true
  )
    problems.push("INVOICE_READBACK_MISSING");
  const completed = Date.parse(done?.completedAt);
  if (
    !(Date.parse(bill?.periodStart) <= completed) ||
    !(completed <= Date.parse(bill?.periodEnd))
  )
    problems.push("INVOICE_PERIOD_MISSES_ORDER");
  if (bill?.invoicesForPeriod !== 1) problems.push("INVOICE_REPEATED");
  if (bill?.timesInvoiced !== 1) problems.push("ORDER_BILLED_TWICE");
  return problems;
}

/** Empty result means this case is proven; anything else fails the run. */
export function caseProblems(receipt: CaseReceipt | undefined): string[] {
  if (!receipt) return ["CASE_MISSING"];
  if (receipt.status !== "completed")
    return [`CASE_FAILED:${receipt.failure?.code ?? "UNKNOWN"}`];
  const orders = receipt.orders ?? [];
  const problems = orders.flatMap(orderProblems);
  const group = receipt.caseId === "travel_group";
  if (orders.length !== (group ? GROUP_SHAPE.vehicles : 1))
    problems.push("ORDER_COUNT");
  const airport = receipt.caseId.startsWith("airport_");
  for (const order of orders) {
    if (
      order.businessDispatchSubtype !==
      (airport ? "credit_card_airport_transfer" : "travel_agency_transfer")
    )
      problems.push("WRONG_SERVICE");
    if (
      order.direction !==
      (receipt.caseId === "airport_pickup"
        ? "pickup"
        : receipt.caseId === "airport_dropoff"
          ? "dropoff"
          : null)
    )
      problems.push("WRONG_DIRECTION");
    // Pickup, two selected stops and drop-off.
    if (!airport && !(order.completion?.stopCount >= 4))
      problems.push("STOPS_MISSING");
  }
  // One invoice carries exactly this case's orders plus the declared others.
  if (
    new Set(orders.map((order) => order.invoice?.invoiceId)).size !== 1 ||
    orders.some(
      ({ invoice }) =>
        invoice?.lineCount !== orders.length + invoice?.otherLineCount,
    )
  )
    problems.push("INVOICE_LINES");
  if (group) {
    const parts = orders.map((order) => order.slot.split("/"));
    if (
      new Set(parts.map(([leg]) => leg)).size !== GROUP_SHAPE.legs ||
      new Set(parts.map(([leg, batch]) => `${leg}/${batch}`)).size !==
        GROUP_SHAPE.batches ||
      new Set(orders.map((order) => order.slot)).size !== GROUP_SHAPE.vehicles
    )
      problems.push("GROUP_SHAPE");
  }
  return [...new Set(problems)];
}

export function runtimeProblems(
  input: Pick<VerdictInput, "runtimeSha" | "before" | "after">,
): string[] {
  const problems: string[] = [];
  for (const [phase, snapshot] of [
    ["BEFORE", input.before],
    ["AFTER", input.after],
  ] as const) {
    if (!snapshot) {
      problems.push(`RUNTIME_${phase}_MISSING`);
      continue;
    }
    for (const role of RUNTIME_SERVICES) {
      const row = snapshot[role];
      if (!row?.revision) problems.push(`RUNTIME_${phase}_MISSING:${role}`);
      else if (row.sha !== input.runtimeSha)
        problems.push(`RUNTIME_${phase}_SHA_DIFFERS:${role}`);
    }
  }
  if (input.before && input.after)
    for (const role of RUNTIME_SERVICES)
      if (
        input.before[role]?.revision !== input.after[role]?.revision ||
        input.before[role]?.sha !== input.after[role]?.sha
      )
        problems.push(`RUNTIME_CHANGED:${role}`);
  return problems;
}

const IDENTITIES = [
  "dispatchJobId",
  "assignmentId",
  "taskId",
  "driverId",
  "vehicleId",
] as const;

export function evaluate(input: VerdictInput): {
  result: "passed" | "failed";
  reasons: string[];
} {
  const reasons = runtimeProblems(input);
  if (input.stop) reasons.push(`JOURNEY_STOPPED:${input.stop.code}`);
  if (!input.cases?.length) reasons.push("ZERO_SAMPLES");
  for (const caseId of REQUIRED_CASES) {
    const found = (input.cases ?? []).filter((item) => item.caseId === caseId);
    if (found.length > 1) reasons.push(`${caseId}:CASE_DUPLICATED`);
    reasons.push(
      ...caseProblems(found[0]).map((problem) => `${caseId}:${problem}`),
    );
  }
  const orders = (input.cases ?? []).flatMap((item) => item.orders ?? []);
  for (const values of [
    orders.map((order) => order.orderId),
    orders.map((order) => order.bookingId),
    ...IDENTITIES.map((key) => orders.map((order) => order.dispatch?.[key])),
  ])
    if (new Set(values).size !== values.length) {
      reasons.push("IDENTITY_REUSED_ACROSS_ORDERS");
      break;
    }
  if (!input.cleanup) reasons.push("CLEANUP_NOT_RUN");
  else if (
    input.cleanup.result !== "clean" ||
    input.cleanup.steps.some(
      (step) => !["done", "already_done", "absent"].includes(step.result),
    )
  )
    reasons.push("CLEANUP_INCOMPLETE");
  for (const { ref, restored } of input.cleanup?.settings ?? [])
    if (!restored) reasons.push(`SETTING_NOT_RESTORED:${ref}`);
  for (const file of input.leaks)
    reasons.push(`ARTIFACT_CONTAINS_SECRET:${file}`);
  return { result: reasons.length ? "failed" : "passed", reasons };
}

export const SIMULATED = [
  "外部地理資料：Travel 的地址來自頁面內建的模擬資料；機場地址來自部署當時的地圖服務，不代表實地到達",
  "cleanup.settings 所列的服務區域是本次建立的 SIM 示範邊界，不代表真實營運範圍",
  "司機定位為程式送出的模擬座標，不是實體 GPS；里程由模擬座標計算",
  "司機證照與車輛文件為 SIM 標示的合成檔案，不是真實營運資格",
  "銀行卡權益、旅行社名單、團務計畫與導遊聯絡資料為 SIM 標示的合成資料",
  "完成證明照片使用專案內的圖檔，簽收單號為 SIM 標示",
];

export const NOT_CLAIMED = [
  "實體載客",
  "收款、請款或乘客付款",
  "稅務發票或寄信",
  "正式環境",
];

/** Checks the isolated run makes and this run cannot; none may be dropped. */
export const UNVERIFIED = [
  {
    code: "DRIVER_APP_SCREENS",
    detail:
      "共享環境沒有部署司機網頁版。接單、出發、到站、完成改由已註冊裝置呼叫司機 API；司機端畫面、導航按鈕與相簿選圖未驗",
  },
  {
    code: "DATABASE_ROWS",
    detail:
      "隔離版直接查資料庫核對訂單、派車、任務、資格驗證與帳單的儲存列。本工具只用 API 與頁面讀回，未核對資料庫列",
  },
  {
    code: "GPS_EVENT_JOIN",
    detail:
      "隔離版核對定位事件與目前位置在資料庫的精確對應。本工具只核對 API 與頁面讀回同一筆模擬座標",
  },
  {
    code: "PRODUCT_AND_AREA_GOVERNANCE",
    detail:
      "隔離版每次都啟用服務產品、發布機場服務區域，並到資料庫核對。本工具只補共享環境缺少的設定，且只用 API 讀回；未列在 cleanup.settings 的設定是沿用既有值，本次未驗其啟用或發布",
  },
  {
    code: "TENANT_LOGIN_SCREEN",
    detail: "租戶工作階段由既有的 CI 授權交換取得，未走租戶登入畫面",
  },
] as const;

/** Added for the cases whose every fare was zero. */
export const zeroFares = (cases: CaseId[]) => ({
  code: "NON_ZERO_FARE",
  cases,
  detail:
    "所列案例的訂單、任務與帳單讀回金額全為 0（合作方結算的產品不由平台報價）。讀回一致，但這些案例的非零車資計算與開帳未驗",
});

export const CROSS_PERIOD_ALLOCATION = {
  status: "pending_verification",
  samples: 0,
  code: "CROSS_PERIOD_NON_ZERO_ALLOCATION_NO_SAMPLE",
  detail: "本次只有同日完成的訂單，沒有跨期非零分攤樣本，維持待驗",
} as const;

export function buildReceipt(
  input: VerdictInput & { definitionSha: string; runUrl: string | null },
) {
  const verdict = evaluate(input);
  const zero = (input.cases ?? [])
    .filter(({ orders }) =>
      orders.every(({ fare }) => !(fare.actual.amountMinor > 0)),
    )
    .map(({ caseId }) => caseId);
  return {
    schema: "shared-dev-noncore-journey/2",
    result: verdict.result,
    reasons: verdict.reasons,
    resultMeaning:
      "passed 只表示四個案例在同一執行版本完成並清理完畢；unverified 與 crossPeriodAllocation 仍未驗",
    definitionSha: input.definitionSha,
    runtimeSha: input.runtimeSha,
    runUrl: input.runUrl,
    runtime: { before: input.before, after: input.after },
    cases: REQUIRED_CASES.map(
      (caseId) =>
        (input.cases ?? []).find((item) => item.caseId === caseId) ?? {
          caseId,
          status: "missing" as const,
          orders: [],
        },
    ),
    stop: input.stop,
    cleanup: input.cleanup,
    crossPeriodAllocation: CROSS_PERIOD_ALLOCATION,
    unverified: [...UNVERIFIED, ...(zero.length ? [zeroFares(zero)] : [])],
    simulated: SIMULATED,
    notClaimed: NOT_CLAIMED,
  };
}

/** What the browser step leaves for finalize; a killed run leaves less. */
export type JourneyRecord = {
  cases: CaseReceipt[];
  stop: VerdictInput["stop"];
};

async function readJson<T>(path: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch {
    return null;
  }
}

export async function finalize(options: {
  directory: string;
  runtimeSha: string;
  definitionSha: string;
  runUrl: string | null;
  guard: SecretGuard;
}) {
  const { directory, guard } = options;
  const leaks: string[] = [];
  for (const name of await readdir(directory).catch(() => [] as string[])) {
    // Playwright keeps a directory of its own here; it is not uploaded.
    if (!name.endsWith(".json")) continue;
    const content = await readFile(join(directory, name), "utf8");
    if (guard.findings(content).length === 0) continue;
    // Remove it before the upload step can publish it.
    await rm(join(directory, name));
    leaks.push(name);
  }
  const journey = await readJson<JourneyRecord>(
    join(directory, "journey.json"),
  );
  const receipt = buildReceipt({
    runtimeSha: options.runtimeSha,
    definitionSha: options.definitionSha,
    runUrl: options.runUrl,
    before: await readJson(join(directory, "runtime-before.json")),
    after: await readJson(join(directory, "runtime-after.json")),
    cases: journey?.cases ?? null,
    stop: journey?.stop ?? null,
    cleanup: await readJson(join(directory, "cleanup.json")),
    leaks,
  });
  await guard.write(join(directory, "receipt.json"), receipt);
  return receipt;
}

/** Tokens, keys and phones this run held, from its private ledger. */
export function registerLedgerSecrets(guard: SecretGuard, ledger: unknown) {
  const visit = (value: unknown, key: string) => {
    if (Array.isArray(value)) value.forEach((item) => visit(item, key));
    else if (value && typeof value === "object")
      for (const [name, item] of Object.entries(value)) visit(item, name);
    else if (typeof value === "string" && /(?:token|apiKey|phone)$/i.test(key))
      guard.add(value);
  };
  visit(ledger, "");
}

async function main() {
  const env = (name: string) => {
    const value = process.env[name]?.trim();
    demand(value, "ENVIRONMENT_MISSING", { missing: [name] });
    return value;
  };
  const guard = new SecretGuard();
  registerLedgerSecrets(guard, await readJson(env("NONCORE_LEDGER_PATH")));
  const receipt = await finalize({
    directory: ARTIFACT_DIRECTORY,
    runtimeSha: env("EXPECTED_RUNTIME_SHA"),
    definitionSha: env("EXPECTED_DEFINITION_SHA"),
    runUrl: process.env.NONCORE_RUN_URL?.trim() || null,
    guard,
  });
  console.log(`[noncore] result=${receipt.result}`);
  for (const reason of receipt.reasons) console.log(`[noncore] ${reason}`);
  if (receipt.result !== "passed") process.exitCode = 1;
}

// Playwright loads this file as CommonJS, so import.meta is not available.
if (process.argv[1]?.endsWith("shared-dev-noncore-journey/evidence.ts"))
  void main().catch((error: unknown) => {
    console.error(`[noncore] ${safeStop(error, "finalize").message}`);
    process.exitCode = 1;
  });
