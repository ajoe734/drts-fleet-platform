/**
 * Shared steps for returning from ECPay 3DS to the App's payment methods.
 *
 * `return-flow.test.ts` (offline, vitest) and `stage-return.acceptance.ts`
 * (Playwright) both run these functions, so the Stage run executes code that
 * the offline tests already cover. See README.md for what is real in each.
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { Script } from "node:vm";
import type { Dialog, Page } from "@playwright/test";
import type { PassengerPaymentMethod } from "@drts/contracts";
import type { ComponentType, ReactNode } from "react";
import * as ts from "typescript";
import { NATIVE_PASSENGER_PAYMENT_RETURN_URI } from "../../../apps/passenger-app/app/+native-intent";
import {
  buildEcpayEnvelope,
  decryptEcpayData,
} from "../../../apps/api/src/modules/passenger-app/payment/ecpay-cipher";
import { EcpayPaymentProvider } from "../../../apps/api/src/modules/passenger-app/payment/ecpay-payment-provider";
import { PaymentTokenCipher } from "../../../apps/api/src/modules/passenger-app/payment/payment-token-cipher";
import * as passengerClient from "../../../packages/passenger-client/src/index";
import {
  PassengerPaymentClient,
  type PassengerPaymentFieldsAvailability,
} from "../../../packages/passenger-client/src/index";
import * as uiTokens from "../../../packages/ui-tokens/src/index";
import {
  STAGE_TEST_CARD,
  createRecordingFetch,
  extractCallbackBindCardIdAndRegister,
  Redactor,
  writeJsonArtifact,
  type EcpayCallRecord,
} from "../pax-psp-sandbox/evidence";

export { NATIVE_PASSENGER_PAYMENT_RETURN_URI };
export const TASK_ID =
  "PAX-NATIVE-3DS-RETURN-TO-PAYMENT-METHODS-20261123-DEV-4";
export const PARENT_TASK_ID =
  "PAX-NATIVE-3DS-RETURN-TO-PAYMENT-METHODS-20261123";
export const ORDER_RESULT_PATH =
  "/api/passenger-app/payment-methods/ecpay/order-result";
export const RETURN_PAGE_PATH = "/account/payment-methods";
/** ECPay's server notice must not reach the deployed site; `.invalid` never resolves. */
export const UNREACHABLE_SERVER_NOTICE_URL =
  "https://ride.smarttransport.invalid/api/passenger-app/payment-methods/ecpay/callback";
const RETURN_STATUSES = ["completed", "failed", "unknown"] as const;
export type ReturnStatus = (typeof RETURN_STATUSES)[number];

// ---------------------------------------------------------------------------
// Run gate: everything here is checked before the first outside connection.
// ---------------------------------------------------------------------------

export const RUN_FLAG = "PAX_NATIVE_3DS_STAGE_RUN";
export const CANDIDATE_SHA_ENV = "PAX_NATIVE_3DS_CANDIDATE_SHA";
/** `rehearsal` runs the same steps with a simulated ECPay and is never Stage evidence. */
export type RunMode = "ecpay-stage" | "rehearsal";
type Env = Record<string, string | undefined>;

export interface Merchant {
  merchantId: string;
  hashKey: string;
  hashIv: string;
  keyRing: string;
}

const STAGE_HOST = /^[a-z0-9-]+-stage\.ecpay\.com\.tw$/;
export function isStageHost(hostname: string): boolean {
  return STAGE_HOST.test(hostname);
}
export function isLoopbackHost(hostname: string): boolean {
  return ["127.0.0.1", "localhost", "[::1]", "::1"].includes(hostname);
}

/** Throwaway values for offline use. Real test merchant values come from the environment. */
export function simulatedMerchant(): Merchant {
  return {
    merchantId: "SIMULATED",
    hashKey: randomBytes(8).toString("hex"),
    hashIv: randomBytes(8).toString("hex"),
    keyRing: JSON.stringify({
      activeKeyId: "sim",
      keys: { sim: randomBytes(32).toString("base64") },
    }),
  };
}

export function readRunSettings(env: Env): {
  mode: RunMode;
  candidateSha: string;
  merchant: Merchant;
} {
  const mode = env[RUN_FLAG];
  if (mode !== "ecpay-stage" && mode !== "rehearsal")
    throw new Error(
      `run_flag_missing: set ${RUN_FLAG} to ecpay-stage or rehearsal`,
    );
  if (env.PSP_SANDBOX !== "true")
    throw new Error("refusing_non_sandbox_psp: PSP_SANDBOX must be true");
  const candidateSha = env[CANDIDATE_SHA_ENV] ?? "";
  if (!/^[0-9a-f]{40}$/.test(candidateSha))
    throw new Error(
      `candidate_sha_missing: ${CANDIDATE_SHA_ENV} must be 40 hex`,
    );
  const database = env.PASSENGER_APP_TEST_DATABASE_URL || env.DATABASE_URL;
  if (!database || !isLoopbackHost(new URL(database).hostname))
    throw new Error("refusing_non_local_database");
  if (mode === "rehearsal")
    return { mode, candidateSha, merchant: simulatedMerchant() };
  const required = (name: string) => {
    const value = env[name]?.trim();
    if (!value) throw new Error(`missing_required_env:${name}`);
    return value;
  };
  return {
    mode,
    candidateSha,
    merchant: {
      merchantId: required("PSP_MERCHANT_ID"),
      hashKey: required("PSP_HASH_KEY"),
      hashIv: required("PSP_HASH_IV"),
      keyRing: required("PSP_TOKEN_ENCRYPTION_KEY_NAME"),
    },
  };
}

/** Every address the provider can use must be an ECPay Stage host. */
export function assertStageEndpoints(
  provider: Pick<
    EcpayPaymentProvider,
    | "sandbox"
    | "serverType"
    | "baseUrl"
    | "paymentBaseUrl"
    | "sdkScriptUrl"
    | "approvedActionOrigins"
  >,
): void {
  const urls = [
    provider.baseUrl,
    provider.paymentBaseUrl,
    provider.sdkScriptUrl,
    ...provider.approvedActionOrigins,
  ];
  if (
    !provider.sandbox ||
    provider.serverType !== "Stage" ||
    !urls.every((url) => {
      const { protocol, hostname } = new URL(url);
      return protocol === "https:" && isStageHost(hostname);
    })
  )
    throw new Error("refusing_non_stage_ecpay_endpoint");
}

export interface Outbound {
  ecpay: number;
  refusedHosts: string[];
}
type EcpayResponder = (url: URL, init?: RequestInit) => Promise<Response>;

/**
 * Allows this machine and ECPay Stage only; any other host is refused before a
 * connection opens. With `simulate`, ECPay requests are answered in-process.
 */
export function createGuardedFetch(
  nativeFetch: typeof fetch,
  simulate?: EcpayResponder,
): { fetch: typeof fetch; outbound: Outbound } {
  const outbound: Outbound = { ecpay: 0, refusedHosts: [] };
  const guarded: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (isLoopbackHost(url.hostname)) return nativeFetch(input, init);
    if (url.protocol !== "https:" || !isStageHost(url.hostname)) {
      outbound.refusedHosts.push(url.hostname);
      throw new Error(`refusing_non_stage_host:${url.hostname}`);
    }
    if (simulate) return simulate(url, init);
    outbound.ecpay += 1;
    return nativeFetch(input, init);
  };
  return { fetch: guarded, outbound };
}

export interface PreparedRun {
  mode: RunMode;
  candidateSha: string;
  merchant: Merchant;
  provider: EcpayPaymentProvider;
  cipher: PaymentTokenCipher;
  redactor: Redactor;
  calls: EcpayCallRecord[];
  outbound: Outbound;
  simulated: SimulatedEcpay | null;
  setStep(step: string): void;
  restoreFetch(): void;
}

/** Checks the gate, then installs the guarded fetch and builds the real provider. */
export function prepareRun(env: Env): PreparedRun {
  const settings = readRunSettings(env);
  const { merchant } = settings;
  // The PostgreSQL harness needs GITHUB_ACTIONS=true when it is imported. Off
  // GitHub, turn it off again here, or Redactor would print every secret below
  // as a log mask.
  if (!env.GITHUB_RUN_ID) process.env.GITHUB_ACTIONS = "false";
  const redactor = new Redactor([
    merchant.merchantId,
    merchant.hashKey,
    merchant.hashIv,
    merchant.keyRing,
    ...Object.values(
      (JSON.parse(merchant.keyRing) as { keys: Record<string, string> }).keys,
    ),
  ]);
  const simulated =
    settings.mode === "rehearsal" ? new SimulatedEcpay(merchant) : null;
  const calls: EcpayCallRecord[] = [];
  let step = "init";
  const provider = new EcpayPaymentProvider({
    merchantId: merchant.merchantId,
    hashKey: merchant.hashKey,
    hashIv: merchant.hashIv,
    sandbox: env.PSP_SANDBOX === "true",
    returnUrl: UNREACHABLE_SERVER_NOTICE_URL,
    fetchFn: createRecordingFetch({
      ...merchant,
      redactor,
      records: calls,
      currentStep: () => step,
    }),
  });
  assertStageEndpoints(provider);
  const cipher = new PaymentTokenCipher(merchant.keyRing);
  const nativeFetch = globalThis.fetch;
  const guarded = createGuardedFetch(
    nativeFetch,
    simulated ? (url, init) => simulated.respond(url, init) : undefined,
  );
  globalThis.fetch = guarded.fetch;
  return {
    ...settings,
    provider,
    cipher,
    redactor,
    calls,
    outbound: guarded.outbound,
    simulated,
    setStep: (next) => {
      step = next;
    },
    restoreFetch: () => {
      globalThis.fetch = nativeFetch;
    },
  };
}

/** The receipt may only name a commit that is really checked out, unmodified. */
export function assertCandidateCheckout(checkout: {
  candidateSha: string;
  head: string;
  modified: string;
}): void {
  if (checkout.head !== checkout.candidateSha)
    throw new Error(`candidate_sha_mismatch:${checkout.head}`);
  if (checkout.modified.trim()) throw new Error("candidate_checkout_modified");
}
export function readCheckout(candidateSha: string) {
  const git = (...args: string[]) =>
    execFileSync("git", args, { encoding: "utf8" }).trim();
  return {
    candidateSha,
    head: git("rev-parse", "HEAD"),
    modified: git("status", "--porcelain", "--untracked-files=no"),
  };
}

// ---------------------------------------------------------------------------
// OrderResultURL form -> passenger web BFF -> return page
// ---------------------------------------------------------------------------

/** What the browser sent. `body` is forwarded byte for byte. */
export interface CapturedForm {
  method: string;
  url: string;
  contentType: string;
  origin: string | null;
  body: Buffer;
}
export interface ForwardedOrderResult {
  httpStatus: 303;
  ecpay3ds: ReturnStatus;
  returnUrl: string;
  bodyBytes: number;
}

export async function forwardOrderResult(
  form: CapturedForm,
  webOrigin: string,
): Promise<ForwardedOrderResult> {
  if (
    form.method !== "POST" ||
    new URL(form.url).pathname !== ORDER_RESULT_PATH ||
    !form.contentType.startsWith("application/x-www-form-urlencoded") ||
    form.body.length === 0
  )
    throw new Error("order_result_form_unexpected");
  const response = await fetch(new URL(ORDER_RESULT_PATH, webOrigin), {
    method: "POST",
    redirect: "manual",
    headers: {
      accept: "text/html,application/xhtml+xml",
      "content-type": form.contentType,
      ...(form.origin ? { origin: form.origin } : {}),
    },
    body: new Uint8Array(form.body),
  });
  if (response.status !== 303)
    throw new Error(`order_result_not_redirected:${response.status}`);
  const target = new URL(response.headers.get("location") ?? "", webOrigin);
  const query = [...target.searchParams];
  const status = RETURN_STATUSES.find((value) => value === query[0]?.[1]);
  if (
    target.origin !== webOrigin ||
    target.pathname !== RETURN_PAGE_PATH ||
    query.length !== 1 ||
    query[0]![0] !== "ecpay_3ds" ||
    !status
  )
    throw new Error("order_result_redirect_unexpected");
  return {
    httpStatus: 303,
    ecpay3ds: status,
    returnUrl: target.href,
    bodyBytes: form.body.length,
  };
}

export interface ReturnPageReading {
  path: string;
  appLink: string;
  text: string;
}
const RETURN_NOTICE: Record<ReturnStatus, RegExp> = {
  completed: /此瀏覽器無網頁登入狀態.+重新查詢同帳號的綁卡結果/s,
  failed: /綁定失敗或發卡行拒絕.+回到 App 確認或重試/s,
  unknown: /卡片綁定尚待確認.+回到 App 重新查詢付款方式/s,
};

/** The page may only repeat ECPay's answer and point to the App; it proves no card. */
export function assertReturnPage(
  reading: ReturnPageReading,
  status: ReturnStatus,
): void {
  if (reading.path !== RETURN_PAGE_PATH)
    throw new Error(`return_page_left:${reading.path}`);
  if (
    reading.appLink !==
    `${NATIVE_PASSENGER_PAYMENT_RETURN_URI}?ecpay_3ds=${status}`
  )
    throw new Error("return_page_app_link_unexpected");
  if (!RETURN_NOTICE[status].test(reading.text))
    throw new Error(`return_page_notice_missing:${status}`);
  if (reading.text.includes(STAGE_TEST_CARD.last4))
    throw new Error("return_page_shows_a_card");
}

export async function openReturnPage(
  page: Page,
  returnUrl: string,
): Promise<ReturnPageReading> {
  await page.goto(returnUrl);
  const link = page.getByRole("link", { name: "返回 App 付款方式" });
  await link.waitFor();
  await page.waitForLoadState("networkidle");
  return {
    path: new URL(page.url()).pathname,
    appLink: (await link.getAttribute("href")) ?? "",
    text: await page.locator("body").innerText(),
  };
}

// ---------------------------------------------------------------------------
// The App's payment screen
// ---------------------------------------------------------------------------

export interface PassengerConnection {
  client: PassengerPaymentClient;
  /** HTTP status of every payment-method list read, in order. */
  reads: number[];
}

/** One signed-in passenger: the screen and the checks use the same token. */
export function connectPassenger(
  apiOrigin: string,
  accessToken: string,
): PassengerConnection {
  const reads: number[] = [];
  const client = new PassengerPaymentClient({
    baseUrl: apiOrigin,
    fetchFn: async (url, options = {}) => {
      const response = await fetch(url, {
        ...options,
        headers: {
          ...(options.headers as Record<string, string>),
          authorization: `Bearer ${accessToken}`,
        },
      } as RequestInit);
      const { pathname, search } = new URL(url);
      if (
        (options.method ?? "GET") === "GET" &&
        pathname.endsWith("/payment-methods") &&
        !search
      )
        reads.push(response.status);
      return response;
    },
  });
  return { client, reads };
}

export type HostedFieldsComponent = ComponentType<{
  client: PassengerPaymentClient;
  onReady(fields: PassengerPaymentFieldsAvailability): void;
}>;
export type AuthSessionResult =
  | { type: "success"; url: string }
  | { type: "cancel" };
type OpenAuthSession = (
  url: string,
  returnUri: string,
) => Promise<AuthSessionResult>;

interface HostProps {
  testID?: string;
  accessibilityLabel?: string;
  disabled?: boolean;
  onPress?: () => unknown;
  children?: ReactNode;
}

/** react-dom needs a DOM; Playwright runs in plain Node, so give it a jsdom one. */
function ensureDom(): void {
  if (typeof document !== "undefined") return;
  const { JSDOM } = createRequire(path.resolve("package.json"))(
    "jsdom",
  ) as typeof import("jsdom");
  const { window } = new JSDOM("<!doctype html><body></body>", {
    url: "http://localhost/",
    pretendToBeVisual: true,
  });
  Object.assign(globalThis, { window, document: window.document });
}

/** Loads an App source file as is, with React Native replaced by plain DOM elements. */
export async function loadNativeModule<T>(
  relativePath: string,
  extra: Record<string, unknown> = {},
): Promise<T> {
  ensureDom();
  const React = await import("react");
  const host = (tag: string) =>
    function HostElement(props: HostProps) {
      return React.createElement(
        tag,
        {
          "data-testid": props.testID,
          "aria-label": props.accessibilityLabel,
          ...(tag === "button"
            ? {
                disabled: props.disabled,
                onClick: () => void props.onPress?.(),
              }
            : {}),
        },
        props.children,
      );
    };
  const bindings: Record<string, unknown> = {
    react: React,
    "react-native": {
      View: host("div"),
      ScrollView: host("div"),
      Text: host("span"),
      Pressable: host("button"),
      ActivityIndicator: host("i"),
      StyleSheet: { create: (styles: unknown) => styles },
      AppState: {},
    },
    // Imported by the platform file, not used by the payment browser adapter.
    "expo-secure-store": {},
    "expo-web-browser": {},
    "expo-linking": {},
    "expo-modules-core": {},
    "@drts/passenger-client": passengerClient,
    "@drts/ui-tokens": uiTokens,
    ...extra,
  };
  const filename = path.resolve(relativePath);
  const { outputText } = ts.transpileModule(readFileSync(filename, "utf8"), {
    fileName: filename,
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.React,
      esModuleInterop: true,
    },
  });
  const module = { exports: {} };
  new Script(`(function(module,exports,require){\n${outputText}\n})`, {
    filename,
  }).runInThisContext()(module, module.exports, (specifier: string) => {
    if (specifier in bindings) return bindings[specifier];
    throw new Error(`Unexpected native require: ${specifier}`);
  });
  return module.exports as T;
}

const WAIT_MS = 120_000;
/** Longer than every bounded browser step of one visit together. */
const VISIT_MS = 10 * 60_000;

/** Mounts the App's real payment screen, wired as in NativePassengerPaymentRoute. */
async function mountPaymentScreen(options: {
  client: PassengerPaymentClient;
  hostedFields: HostedFieldsComponent;
  openAuthSession: OpenAuthSession;
}) {
  const [
    { NativePaymentMethodsScreen },
    { createNativePassengerPaymentBrowser },
  ] = await Promise.all([
    loadNativeModule<{
      NativePaymentMethodsScreen: ComponentType<Record<string, unknown>>;
    }>(
      "apps/passenger-app/components/payment/native-payment-methods-screen.tsx",
    ),
    loadNativeModule<{
      createNativePassengerPaymentBrowser(browser: {
        openAuthSessionAsync: OpenAuthSession;
      }): unknown;
    }>("apps/passenger-app/lib/platform/native-passenger-platform-ports.ts"),
  ]);
  const React = await import("react");
  const { render, within, fireEvent, waitFor } =
    await import("@testing-library/react");
  const browser = createNativePassengerPaymentBrowser({
    openAuthSessionAsync: options.openAuthSession,
  });
  function PaymentRoute() {
    const [fields, setFields] =
      React.useState<PassengerPaymentFieldsAvailability>({
        status: "unavailable",
      });
    return React.createElement(NativePaymentMethodsScreen, {
      client: options.client,
      fields,
      browser,
      hostedFieldsView: React.createElement(options.hostedFields, {
        client: options.client,
        onReady: setFields,
      }),
      onSupport: () => {},
    });
  }
  const container = document.body.appendChild(document.createElement("div"));
  const view = render(React.createElement(PaymentRoute), { container });
  const queries = within(container);
  const text = (id: string) => queries.queryByTestId(id)?.textContent ?? null;
  return {
    text,
    shows: (id: string) => queries.queryByTestId(id) !== null,
    /** Waits until one of the elements is present and, for buttons, enabled. */
    waitFor: (ids: string[], timeout = WAIT_MS) =>
      waitFor(
        () => {
          const found = ids.some((id) => {
            const element = queries.queryByTestId(id);
            return element !== null && !element.hasAttribute("disabled");
          });
          if (!found)
            throw new Error(`app_screen_not_showing:${ids.join("|")}`);
        },
        { timeout, interval: 50 },
      ),
    press: (id: string) => {
      fireEvent.click(queries.getByTestId(id));
    },
    unmount: () => {
      view.unmount();
      container.remove();
    },
  };
}

// ---------------------------------------------------------------------------
// One passenger's trip: bind, verify, return, read the list again, clean up
// ---------------------------------------------------------------------------

/** Only a new Stage test card in the server's list counts. Links and queries do not. */
export function newlyBoundCard(
  before: PassengerPaymentMethod[],
  after: PassengerPaymentMethod[],
): PassengerPaymentMethod | null {
  const known = new Set(before.map((method) => method.paymentMethodId));
  const added = after.filter((method) => !known.has(method.paymentMethodId));
  return added.length === 1 && added[0]!.last4 === STAGE_TEST_CARD.last4
    ? added[0]!
    : null;
}

export interface BrowserVisit {
  session: AuthSessionResult;
  orderResult?: ForwardedOrderResult;
}
export interface CleanupRecord {
  attempted: true;
  removedByApi: number;
  removedDirectly: number;
  remainingInList: number | null;
  /** The 3DS visit broke off before its form arrived, so ECPay may hold a card we cannot name. */
  unseenCardPossible: boolean;
  confirmed: boolean;
  errors: string[];
}
export interface ReturnCaseRecord {
  name: string;
  orderResultStatus: 303 | null;
  ecpay3ds: ReturnStatus | null;
  /** Whether the App got the return link, or the browser was just closed. */
  returnedBy: "app_link" | "browser_closed" | null;
  listReadsAfterReturn: number[];
  methodsBefore: number | null;
  methodsAfter: number | null;
  bound: boolean;
  boundCardLast4: string | null;
  appShowsSuccess: boolean | null;
  appMessage: string | null;
  failure: string | null;
  cleanup: CleanupRecord;
}

/** Collects BindCardIDs from the form so clean-up works even if the server lost it. */
export function noteCallbackSecrets(
  form: CapturedForm,
  run: Pick<PreparedRun, "merchant" | "redactor">,
  bindCardIds: Set<string>,
): void {
  const { bindCardId } = extractCallbackBindCardIdAndRegister({
    raw: form.body.toString("utf8"),
    ...run.merchant,
    redactor: run.redactor,
  });
  if (bindCardId) bindCardIds.add(bindCardId);
}

async function removeCards(options: {
  client: PassengerPaymentClient;
  provider: Pick<EcpayPaymentProvider, "unbind">;
  passengerId: string;
  bindCardIds: Set<string>;
  unseenCardPossible: boolean;
  redactor: Redactor;
}): Promise<CleanupRecord> {
  const record: CleanupRecord = {
    attempted: true,
    removedByApi: 0,
    removedDirectly: 0,
    remainingInList: null,
    unseenCardPossible: options.unseenCardPossible,
    confirmed: false,
    errors: [],
  };
  const attempt = async (work: () => Promise<void>) => {
    try {
      await work();
    } catch (error) {
      record.errors.push(options.redactor.text((error as Error).message));
    }
  };
  await attempt(async () => {
    for (const method of (await options.client.getMethods()).methods)
      await attempt(async () => {
        const { success } = await options.client.removeMethod(
          method.paymentMethodId,
        );
        if (success) record.removedByApi += 1;
      });
    record.remainingInList = (await options.client.getMethods()).methods.length;
  });
  // The API did not account for every card ECPay issued: ask ECPay directly.
  if (
    record.remainingInList !== 0 ||
    record.removedByApi < options.bindCardIds.size
  )
    for (const bindCardId of options.bindCardIds)
      await attempt(async () => {
        const { passengerId } = options;
        if (await options.provider.unbind(bindCardId, { passengerId }))
          record.removedDirectly += 1;
      });
  const issued = options.bindCardIds.size;
  record.confirmed =
    !record.unseenCardPossible &&
    ((issued > 0 && record.removedDirectly === issued) ||
      (record.remainingInList === 0 && record.removedByApi >= issued));
  return record;
}

/** Never throws: a failure is recorded, and clean-up always runs and is recorded. */
export async function runReturnCase(options: {
  name: string;
  passengerId: string;
  connection: PassengerConnection;
  hostedFields: HostedFieldsComponent;
  fillCard?: () => Promise<void>;
  visit: (url: string, bindCardIds: Set<string>) => Promise<BrowserVisit>;
  provider: Pick<EcpayPaymentProvider, "unbind">;
  redactor: Redactor;
}): Promise<ReturnCaseRecord> {
  const { client, reads } = options.connection;
  const bindCardIds = new Set<string>();
  const record: Omit<ReturnCaseRecord, "cleanup"> = {
    name: options.name,
    orderResultStatus: null,
    ecpay3ds: null,
    returnedBy: null,
    listReadsAfterReturn: [],
    methodsBefore: null,
    methodsAfter: null,
    bound: false,
    boundCardLast4: null,
    appShowsSuccess: null,
    appMessage: null,
    failure: null,
  };
  let screen: Awaited<ReturnType<typeof mountPaymentScreen>> | null = null;
  let visitError: unknown;
  let cleanup: CleanupRecord;
  try {
    screen = await mountPaymentScreen({
      client,
      hostedFields: options.hostedFields,
      openAuthSession: async (url, returnUri) => {
        // The screen hides browser errors, so keep the first one for the record.
        try {
          options.redactor.add(url);
          if (!isStageHost(new URL(url).hostname))
            throw new Error("refusing_non_stage_3ds_host");
          if (returnUri !== NATIVE_PASSENGER_PAYMENT_RETURN_URI)
            throw new Error("app_return_uri_unexpected");
          const visit = await options.visit(url, bindCardIds);
          record.orderResultStatus = visit.orderResult?.httpStatus ?? null;
          record.ecpay3ds = visit.orderResult?.ecpay3ds ?? null;
          record.returnedBy =
            visit.session.type === "success" ? "app_link" : "browser_closed";
          return visit.session;
        } catch (error) {
          visitError = error;
          throw error;
        }
      },
    });
    await screen.waitFor(["payment-empty"]);
    const before = (await client.getMethods()).methods;
    record.methodsBefore = before.length;
    await screen.waitFor(["payment-add"]);
    screen.press("payment-add");
    await options.fillCard?.();
    await screen.waitFor(["payment-bind"]);
    screen.press("payment-bind");
    await screen.waitFor(["payment-verify"]);
    if (screen.shows("payment-success"))
      throw new Error("app_showed_success_before_3ds");
    const readsBefore = reads.length;
    screen.press("payment-verify");
    await screen.waitFor(["payment-success", "payment-error"], VISIT_MS);
    if (visitError) throw visitError;
    record.listReadsAfterReturn = reads.slice(readsBefore);
    record.appShowsSuccess = screen.shows("payment-success");
    record.appMessage =
      screen.text("payment-success") ?? screen.text("payment-error");
    const after = (await client.getMethods()).methods;
    record.methodsAfter = after.length;
    const card = newlyBoundCard(before, after);
    record.bound = card !== null;
    record.boundCardLast4 = card?.last4 ?? null;
    if (record.appShowsSuccess !== record.bound)
      throw new Error("app_and_server_list_disagree");
  } catch (error) {
    record.failure = options.redactor.text((error as Error).message);
  } finally {
    screen?.unmount();
    cleanup = await removeCards({
      ...options,
      client,
      bindCardIds,
      unseenCardPossible: visitError !== undefined && bindCardIds.size === 0,
    });
  }
  return { ...record, cleanup };
}

// ---------------------------------------------------------------------------
// Receipt
// ---------------------------------------------------------------------------

export interface Receipt {
  schema: "pax-native-3ds-return-receipt/v1";
  taskId: typeof TASK_ID;
  parentTaskId: typeof PARENT_TASK_ID;
  mode: RunMode;
  candidateSha: string;
  /** True only for a finished ecpay-stage run in which every case met its expectation. */
  ecpayStageReturnVerified: boolean;
  /** This check has no phone; the parent task collects that evidence. */
  physicalDeviceVerified: false;
  startedAt: string;
  finishedAt: string;
  environment: Record<string, string | number | boolean | null>;
  outbound: Outbound;
  browserHosts: string[];
  blockedBrowserHosts: string[];
  cases: ReturnCaseRecord[];
  problems: string[];
  ecpayCalls: EcpayCallRecord[];
}

/** What one run must show: a finished 3DS binds the card, a cancelled one does not. */
export const COMPLETED_CASE = "completed_3ds";
export const CANCELLED_CASE = "cancelled_3ds";
export function findProblems(cases: ReturnCaseRecord[]): string[] {
  const problems = cases.flatMap(({ name, failure, cleanup }) => [
    ...(failure ? [`${name}: ${failure}`] : []),
    ...(cleanup.confirmed ? [] : [`${name}: card removal not confirmed`]),
  ]);
  const completed = cases.find(({ name }) => name === COMPLETED_CASE);
  if (
    !completed?.bound ||
    completed.ecpay3ds !== "completed" ||
    completed.returnedBy !== "app_link" ||
    !completed.listReadsAfterReturn.includes(200)
  )
    problems.push(`${COMPLETED_CASE}: card not confirmed in the App`);
  const cancelled = cases.find(({ name }) => name === CANCELLED_CASE);
  if (!cancelled || cancelled.bound || cancelled.appShowsSuccess !== false)
    problems.push(`${CANCELLED_CASE}: App did not stay unconfirmed`);
  return problems;
}

export function buildReceipt(
  run: Pick<PreparedRun, "mode" | "candidateSha" | "outbound" | "calls">,
  observed: Pick<
    Receipt,
    | "startedAt"
    | "environment"
    | "browserHosts"
    | "blockedBrowserHosts"
    | "cases"
  > & { runError?: string | null },
): Receipt {
  const problems = [
    ...(observed.runError ? [`run: ${observed.runError}`] : []),
    ...findProblems(observed.cases),
  ];
  return {
    schema: "pax-native-3ds-return-receipt/v1",
    taskId: TASK_ID,
    parentTaskId: PARENT_TASK_ID,
    mode: run.mode,
    candidateSha: run.candidateSha,
    ecpayStageReturnVerified:
      run.mode === "ecpay-stage" &&
      run.outbound.ecpay > 0 &&
      problems.length === 0,
    physicalDeviceVerified: false,
    startedAt: observed.startedAt,
    finishedAt: new Date().toISOString(),
    environment: observed.environment,
    outbound: run.outbound,
    browserHosts: observed.browserHosts,
    blockedBrowserHosts: observed.blockedBrowserHosts,
    cases: observed.cases,
    problems,
    ecpayCalls: run.calls,
  };
}

const FORBIDDEN_IN_RECEIPT: Array<[string, RegExp]> = [
  ["ecpay_url_with_path", /https?:\/\/[^\s"/]*ecpay\.com\.tw\/[^\s"]/i],
  ["raw_bind_card_id_field", /"BindCardID"\s*:/],
  ["bearer_token", /\beyJ[A-Za-z0-9_-]{10,}\./],
];

export function findReceiptLeak(
  receipt: unknown,
  redactor: Redactor,
): string | null {
  const serialized = JSON.stringify(receipt);
  return (
    redactor.findLeak(serialized) ??
    FORBIDDEN_IN_RECEIPT.find(([, pattern]) => pattern.test(serialized))?.[0] ??
    null
  );
}

/** Withholds the whole receipt, and fails the run, if anything secret is in it. */
export function writeReceipt(redactor: Redactor, receipt: Receipt): void {
  const leak = findReceiptLeak(receipt, redactor);
  writeJsonArtifact(
    redactor,
    "receipt.json",
    leak ? { error: "receipt_withheld", kind: leak } : receipt,
  );
  if (leak) throw new Error(`receipt_withheld:${leak}`);
}

// ---------------------------------------------------------------------------
// Cancelling on the Stage 3DS page
// ---------------------------------------------------------------------------

/** The Stage page's cancel link, as recorded in the accepted cancel run. */
export const STAGE_CANCEL_LABEL = /^\s*取消\s*\(Cancel\)\s*$/;

/**
 * Clicks the cancel link and accepts the browser's native confirm dialog.
 * Playwright dismisses an unhandled dialog, which would cancel nothing, so
 * the handler is registered before the click. Throws, rather than reporting a
 * cancel, when the link is missing or the dialog was not accepted.
 */
export async function cancelStageThreeD(
  page: Page,
  timeoutMs = 10_000,
): Promise<{ dialogType: string }> {
  let dialogType: string | null = null;
  let accepted = false;
  const onDialog = async (dialog: Dialog) => {
    const type = dialog.type();
    await dialog.accept();
    if (type !== "confirm") return;
    dialogType = type;
    accepted = true;
  };
  page.on("dialog", onDialog);
  try {
    const cancel = page.getByText(STAGE_CANCEL_LABEL).first();
    try {
      await cancel.waitFor({ state: "visible", timeout: timeoutMs });
    } catch {
      throw new Error("cancel_button_not_found");
    }
    await cancel.click();
    const deadline = Date.now() + timeoutMs;
    while (!accepted && Date.now() < deadline) await page.waitForTimeout(100);
    if (!accepted || dialogType !== "confirm")
      throw new Error("cancel_confirmation_not_accepted");
    return { dialogType };
  } finally {
    page.off("dialog", onDialog);
  }
}

// ---------------------------------------------------------------------------
// Simulated ECPay, for offline tests and rehearsals only
// ---------------------------------------------------------------------------

export class SimulatedEcpay {
  readonly requests: string[] = [];
  /** Set by CreateBindCard: what ECPay would remember about the open 3DS check. */
  pending: {
    memberId: string;
    tradeNo: string;
    orderResultUrl: string;
  } | null = null;
  private sequence = 0;

  constructor(private readonly merchant: Merchant) {}

  async respond(url: URL, init?: RequestInit): Promise<Response> {
    const { hashKey, hashIv } = this.merchant;
    const action = url.pathname.split("/").at(-1)!;
    this.requests.push(action);
    const { Data } = JSON.parse(String(init?.body)) as { Data: string };
    const request = decryptEcpayData(Data, hashKey, hashIv);
    if (action === "GetTokenbyBindingCard")
      return this.answer({
        Token: `SIMULATED_MERCHANT_TOKEN_${randomBytes(6).toString("hex")}`,
        TokenExpireDate: "2099/12/31 23:59:59",
      });
    if (action === "CreateBindCard") {
      this.sequence += 1;
      this.pending = {
        memberId: String(request.MerchantMemberID),
        tradeNo: `SIMTRADE${Date.now()}${this.sequence}`.slice(0, 20),
        orderResultUrl: String(request.OrderResultURL),
      };
      return this.answer({
        ThreeDInfo: {
          ThreeDURL: `https://cc-stage.ecpay.com.tw/ThreeD/Verify?token=${randomBytes(8).toString("hex")}`,
        },
        OrderInfo: { MerchantTradeNo: this.pending.tradeNo },
      });
    }
    if (action === "DoAction" || action === "DeleteMemberBindCard")
      return this.answer({});
    throw new Error(`simulated_ecpay_has_no_answer_for:${action}`);
  }

  private envelope(data: Record<string, unknown>) {
    const { RqHeader, ...outer } = buildEcpayEnvelope({
      ...this.merchant,
      data,
    });
    return { ...outer, RpHeader: RqHeader, TransCode: 1, TransMsg: "Success" };
  }

  private answer(data: Record<string, unknown>): Response {
    return Response.json(
      this.envelope({ RtnCode: 1, RtnMsg: "Success", ...data }),
    );
  }

  /**
   * The `ResultData` value of the OrderResultURL form. `unknown` is a genuine
   * result that belongs to no open binding here, so the server cannot store it.
   */
  resultData(outcome: ReturnStatus): string {
    if (!this.pending) throw new Error("simulated_ecpay_has_no_open_3ds");
    const known = outcome !== "unknown";
    return JSON.stringify({
      ...this.envelope({
        RtnCode: outcome === "failed" ? 10100058 : 1,
        RtnMsg: outcome === "failed" ? "Declined" : "Success",
        MerchantMemberID: known ? this.pending.memberId : "SOMEBODYELSE",
        ...(outcome === "failed"
          ? {}
          : {
              BindCardID: `SIMULATED_BIND_CARD_${randomBytes(6).toString("hex")}`,
              CardInfo: {
                Card6No: STAGE_TEST_CARD.number.slice(0, 6),
                Card4No: STAGE_TEST_CARD.last4,
                CardValidMM: "12",
                CardValidYY: "40",
              },
            }),
        OrderInfo: {
          MerchantTradeNo: known ? this.pending.tradeNo : "SIMUNMATCHED",
          TradeNo: `SIM${Date.now()}`,
          TotalAmount: 5,
        },
      }),
      // Stage sends no header here (PAX-PRODUCT-ORDER-ECPAY-STAGE-20261123).
      RpHeader: null,
    });
  }

  /** Stands in for ECPay's WEB JS SDK: same calls and marker element, plain inputs. */
  sdkScript(): string {
    return `window.ECPay = {
      Language: { zhTW: "zh-TW" },
      initialize: function (_type, _mode, done) { done(null); },
      addBindingCard: function (_token, _language, done) {
        document.getElementById("ECPayPayment").innerHTML =
          '<div class="ecpay-JsType"><input placeholder="0000 0000 0000 0000">' +
          '<input placeholder="MM/YY"><input aria-label="CVV" placeholder="000">' +
          '<input id="CardholderName"></div>';
        done(null);
      },
      getBindCardPayToken: function (done) {
        done({ RtnCode: 1, BindCardPayToken: "SIMULATED_PAY_TOKEN_${randomBytes(6).toString("hex")}" });
      }
    };`;
  }

  /** Stands in for the Stage 3DS page: ask for an OTP, submit it, or cancel. */
  threeDPage(): string {
    const input = (outcome: ReturnStatus) =>
      this.resultData(outcome).replaceAll('"', "&quot;");
    return `<!doctype html><meta charset="utf-8"><title>3D</title>
      <a href="#" onclick="document.getElementById('otp').hidden=false">取得OTP服務密碼</a>
      <a href="#" onclick="if (confirm('確定要取消嗎？')) document.getElementById('cancel').submit(); return false;">取消(Cancel)</a>
      <form id="otp" hidden method="post" action="${this.pending!.orderResultUrl}">
        <input type="hidden" name="ResultData" value="${input("completed")}">
        <input type="text" aria-label="OTP"><button>送出</button></form>
      <form id="cancel" method="post" action="${this.pending!.orderResultUrl}">
        <input type="hidden" name="ResultData" value="${input("failed")}"></form>`;
  }
}
