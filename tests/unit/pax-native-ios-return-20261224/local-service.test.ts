/**
 * The parts of the iPhone simulator check that can be judged without a Mac.
 *
 * REAL: the App's SDK clients and session, its card form bridge, its return
 * address, the passenger web site's own 3DS return route and its rule for
 * returning a Google sign-in to the App, and the API's Google state and address.
 * SIMULATED: the token store, the browser (this test follows the links) and
 * TLS. The hosted workflow covers the App itself.
 */
import { readFileSync } from "node:fs";
import {
  createServer,
  request as httpRequest,
  type RequestListener,
  type Server,
} from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { runInNewContext } from "node:vm";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NATIVE_PASSENGER_PAYMENT_RETURN_URI } from "../../../apps/passenger-app/app/+native-intent";
import {
  NATIVE_ECPAY_FIELDS_CHANNEL,
  NATIVE_ECPAY_JQUERY_URL,
  NATIVE_ECPAY_WEB_SDK_URLS,
  createNativeEcpayFieldsBridge,
  createNativeEcpayHostedFieldsHtml,
} from "../../../apps/passenger-app/lib/payment/native-ecpay-fields-bridge";
import {
  encodeNativePassengerOAuthState,
  resolveOAuthProviderRedirectUri,
} from "../../../apps/api/src/modules/passenger-app/oauth/oauth-provider.config";
import * as bff from "../../../apps/passenger-app-web/app/api/passenger-app/[...path]/route";
import {
  buildNativePassengerOAuthReturnUrl,
  resolveNativePassengerOAuthCallbackUriFromState,
} from "../../../apps/passenger-app-web/app/auth/native-oauth-return";
import {
  ECPAY_ACTION_ORIGINS,
  ECPAY_JQUERY_URL,
  ECPAY_SCRIPT_ORIGINS,
} from "../../../apps/passenger-app-web/components/payment/ecpay-csp";
import { t as authText } from "../../../apps/passenger-app-web/lib/auth/translations";
import {
  NativePassengerSession,
  PassengerClient,
  PassengerNativeAuthClient,
  PassengerPaymentClient,
  createNativePassengerFetch,
  type FetchFn,
  type NativePassengerTokenPair,
} from "../../../packages/passenger-client/src";

interface RequestEvent {
  seq: number;
  scenario: string;
  caller: string;
  method: string;
  host: string;
  path: string;
  status: number | null;
  query?: Record<string, string>;
  note?: {
    account?: string;
    cards?: number;
    result?: string;
    login?: number | null;
    binding?: number | null;
    scripts?: string;
  };
}
interface ScenarioResult {
  scenario: string;
  passed: boolean;
  problems: string[];
  sequence: Record<string, number | null>;
}
interface LocalService {
  events: RequestEvent[];
  handlePublic: RequestListener;
  handleUpstream: RequestListener;
  handleControl: RequestListener;
}
interface LocalServiceModule {
  HOSTS: Record<string, string>;
  REFUSED_HOSTS: string[];
  SCENARIOS: Record<string, { acceptance: string }>;
  ANDROID_SCENARIOS: Record<string, { acceptance: string }>;
  scenariosOf(platform?: string): string[];
  OAUTH_CALLBACK_URI: string;
  GOOGLE_REDIRECT_URI: string;
  encodeGoogleState(rawState: string): string;
  CARD_SDK_SCRIPT: string;
  createLocalService(options: {
    webPort: number;
    pageWaitMs?: number;
  }): LocalService;
  checkScenario(name: string, events: RequestEvent[]): ScenarioResult;
  buildReceipt(input: {
    build: object;
    ui: Record<string, string>;
    events: RequestEvent[];
  }): any;
}

const ROOT = path.resolve(__dirname, "../../..");
const E2E = "tests/e2e/pax-native-ios-return";
const read = (file: string) => readFileSync(path.join(ROOT, file), "utf8");
// Plain JavaScript without declarations: it runs under bare Node on the Mac.
const {
  HOSTS,
  REFUSED_HOSTS,
  SCENARIOS,
  ANDROID_SCENARIOS,
  scenariosOf,
  OAUTH_CALLBACK_URI,
  GOOGLE_REDIRECT_URI,
  encodeGoogleState,
  CARD_SDK_SCRIPT,
  createLocalService,
  checkScenario,
  buildReceipt,
} = (await import(
  "../../e2e/pax-native-ios-return/local-service.mjs" as string
)) as LocalServiceModule;

const API_BASE = `https://${HOSTS.api}`;
/** On the simulated LINE page: the first passenger, and the second one. */
const A_BUTTON = "以測試帳號登入";
const B_BUTTON = "以第二位乘客登入";

let service: LocalService;
let servers: Server[];
let publicPort: number;
let controlPort: number;

async function listen(handler: RequestListener): Promise<number> {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  return (server.address() as AddressInfo).port;
}

interface Reply {
  status: number;
  location: string | undefined;
  policy: string | undefined;
  text: string;
}
/** What host names and the simulator's certificate do on the Mac. */
function send(
  url: string,
  options: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
  } = {},
): Promise<Reply> {
  const target = new URL(url);
  return new Promise((resolve, reject) => {
    const outgoing = httpRequest(
      {
        host: "127.0.0.1",
        port: publicPort,
        method: options.method ?? "GET",
        path: `${target.pathname}${target.search}`,
        headers: { ...options.headers, Host: target.host },
      },
      (incoming) => {
        const chunks: Buffer[] = [];
        incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
        incoming.on("end", () =>
          resolve({
            status: incoming.statusCode ?? 0,
            location: incoming.headers.location,
            policy: incoming.headers["content-security-policy"] as
              | string
              | undefined,
            text: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    outgoing.on("error", reject);
    outgoing.end(options.body);
  });
}
const appFetch: FetchFn = async (url, options) => {
  const reply = await send(url, options);
  return {
    ok: reply.status >= 200 && reply.status < 300,
    status: reply.status,
    json: async () => JSON.parse(reply.text),
  };
};
const control = async (action: string) => {
  const response = await fetch(`http://127.0.0.1:${controlPort}/${action}`);
  expect(response.status).toBe(200);
  return response.json();
};

const WEB_POLICY = "script-src 'self'";
/** The passenger web site: its real 3DS return route, and an empty page. */
const passengerWeb: RequestListener = (request, response) => {
  const chunks: Buffer[] = [];
  request.on("data", (chunk: Buffer) => chunks.push(chunk));
  request.on("end", () => {
    void (async () => {
      const url = new URL(request.url!, `http://${request.headers.host}`);
      if (!url.pathname.startsWith("/api/passenger-app/")) {
        response.setHeader("Content-Security-Policy", WEB_POLICY);
        response.end("return page");
        return;
      }
      const answer = await bff.POST(
        new NextRequest(url, {
          method: "POST",
          headers: request.headers as Record<string, string>,
          body: Buffer.concat(chunks),
        }),
        {
          params: Promise.resolve({
            path: url.pathname.split("/").slice(3),
          }),
        },
      );
      response.writeHead(
        answer.status,
        Object.fromEntries(answer.headers.entries()),
      );
      response.end(await answer.text());
    })();
  });
};

/** The App's own clients around a token store kept in memory. */
class AppUnderTest {
  stored: NativePassengerTokenPair | null = null;
  auth = new PassengerNativeAuthClient({
    baseUrl: API_BASE,
    fetchFn: appFetch,
  });
  session = new NativePassengerSession(this.auth, {
    read: async () => this.stored,
    write: async (tokens) => void (this.stored = tokens),
    clear: async () => void (this.stored = null),
  });
  fetchFn = createNativePassengerFetch({
    baseUrl: API_BASE,
    fetchFn: appFetch,
    session: this.session,
  });
  passenger = new PassengerClient({ baseUrl: API_BASE, fetchFn: this.fetchFn });
  payment = new PassengerPaymentClient({
    baseUrl: API_BASE,
    fetchFn: this.fetchFn,
  });

  /** What the App's own button does; it forgets the session either way. */
  async signOut() {
    expect(await this.session.logout()).toMatchObject({
      localCleared: true,
      remoteRevocation: "confirmed",
    });
  }

  /** Up to the simulated LINE page. */
  async openLine() {
    const start = await this.session.oauthStart({
      provider: "line",
      redirectUri: OAUTH_CALLBACK_URI,
      purpose: "login",
    });
    return { start, page: await send(start.authUrl) };
  }

  /** The first requests of the home screen, which reads the card list too. */
  async openHome() {
    await this.passenger.getAccount();
    await this.fetchFn(`${API_BASE}/api/passenger-app/fares`);
    await this.payment.getMethods();
  }

  async finishLine(
    start: Awaited<ReturnType<NativePassengerSession["oauthStart"]>>,
    button = A_BUTTON,
  ) {
    const page = await send(start.authUrl);
    const link = new RegExp(`href="([^"]+)">${button}</a>`)
      .exec(page.text)![1]!
      .replace(/&amp;/g, "&");
    expect(link.startsWith(`${OAUTH_CALLBACK_URI}?`)).toBe(true);
    const query = new URLSearchParams(link.split("?")[1]);
    expect(query.get("state")).toBe(start.state);
    await this.session.oauthCallback({
      provider: "line",
      code: query.get("code")!,
      state: query.get("state")!,
      transactionId: start.transactionId,
    });
    return this.passenger.getAccount();
  }

  async signIn(button = A_BUTTON) {
    const { start } = await this.openLine();
    return this.finishLine(start, button);
  }

  /** Up to Google's page. */
  async openGoogle() {
    const start = await this.session.oauthStart({
      provider: "google",
      redirectUri: OAUTH_CALLBACK_URI,
      purpose: "login",
    });
    return { start, page: await send(start.authUrl) };
  }

  /** What the App does with the address that the formal page opened. */
  async finishGoogle(
    transactionId: string,
    returned: { code: string; state: string },
  ) {
    await this.session.oauthCallback({
      provider: "google",
      ...returned,
      transactionId,
    });
    return this.passenger.getAccount();
  }

  async signInWithGoogle() {
    const { start, page } = await this.openGoogle();
    const { fields } = await answerGoogle(page, "以測試帳號登入");
    return this.finishGoogle(start.transactionId, {
      code: fields.get("code")!,
      state: fields.get("state")!,
    });
  }

  /** Runs the simulated card SDK against the App's real card form bridge. */
  async collectCredential() {
    const session = await this.payment.getBindingSession();
    expect(createNativeEcpayHostedFieldsHtml(session)).toContain(
      NATIVE_ECPAY_WEB_SDK_URLS.Stage,
    );
    const page: { ECPay?: any } = {};
    const sdk = await send(NATIVE_ECPAY_WEB_SDK_URLS.Stage);
    expect(sdk.text).toBe(CARD_SDK_SCRIPT);
    new Function("window", "document", sdk.text)(page, {
      getElementById: () => ({}),
    });
    const calls: string[] = [];
    page.ECPay.initialize(session.serverType, 1, (error?: string) =>
      calls.push(`initialize:${error}`),
    );
    page.ECPay.addBindingCard(
      session.merchantToken,
      "zh-TW",
      (error?: string) => calls.push(`add:${error}`),
    );
    expect(calls).toEqual(["initialize:undefined", "add:undefined"]);

    let requestId = "";
    const bridge = createNativeEcpayFieldsBridge({
      sendJavaScript: (script) => (requestId = /"(\d+)"/.exec(script)![1]!),
      onReady: () => {},
      onError: () => {
        throw new Error("card form failed");
      },
    });
    const message = (value: object) =>
      bridge.handleMessage(
        JSON.stringify({ channel: NATIVE_ECPAY_FIELDS_CHANNEL, ...value }),
      );
    message({ type: "ready" });
    const command = bridge.port.collectCredential();
    page.ECPay.getBindCardPayToken((result: { BindCardPayToken: string }) =>
      message({
        type: "credential",
        requestId,
        providerToken: result.BindCardPayToken,
      }),
    );
    return command;
  }

  async bind(): Promise<string> {
    const result = await this.payment.bindMethod(
      await this.collectCredential(),
    );
    if (result.status !== "action_required") throw new Error("no 3DS");
    return result.nextActionUrl;
  }
}

/** Presses a button on the simulated 3DS page and follows the site's answer. */
async function answer3ds(url: string, label: "完成驗證" | "取消驗證") {
  const page = await send(url);
  const form = page.text
    .split("<form")
    .find((part) => part.includes(`>${label}</button>`))!;
  const action = /action="([^"]+)"/.exec(form)![1]!;
  const value = /value="([^"]+)"/
    .exec(form)![1]!
    .replace(/&#(\d+);/g, (_match, code) => String.fromCharCode(Number(code)));
  const answer = await send(action, {
    method: "POST",
    headers: {
      Accept: "text/html",
      "Content-Type": "application/x-www-form-urlencoded",
      Origin: `https://${HOSTS.threeDs}`,
    },
    body: new URLSearchParams({ ResultData: value }).toString(),
  });
  expect(answer.status).toBe(303);
  expect((await send(answer.location!)).status).toBe(200);
  return answer.location;
}

/**
 * Presses a link on the simulated Google page, loads the passenger web site's
 * page behind it, and applies that page's own rule for returning to the App.
 */
async function answerGoogle(page: Reply, label: "以測試帳號登入" | "取消登入") {
  const link = new RegExp(`<a href="([^"]+)">${label}</a>`)
    .exec(page.text)![1]!
    .replace(/&#(\d+);/g, (_match, code) => String.fromCharCode(Number(code)));
  const formal = await send(link);
  expect(formal.status).toBe(200);
  const returned = buildNativePassengerOAuthReturnUrl(
    "google",
    new URL(link).searchParams,
  )!;
  expect(returned.split("?")[0]).toBe(OAUTH_CALLBACK_URI);
  return {
    link,
    formal,
    fields: new URLSearchParams(returned.split("?")[1]),
  };
}

/** What return-flow.yaml does in one Google scenario. */
async function runGoogle(app: AppUnderTest, name: string) {
  await control(`scenario/${name}`);
  await control("mark/google_signed_out");
  if (name === "google_cancelled") {
    const { page } = await app.openGoogle();
    await answerGoogle(page, "取消登入");
    await control("mark/google_cancel_shown");
  }
  if (name !== "google_manual_return") return app.signInWithGoogle();
  const { start, page } = await app.openGoogle();
  const { fields } = await answerGoogle(page, "以測試帳號登入");
  await control("mark/google_return_tap");
  return app.finishGoogle(start.transactionId, {
    code: fields.get("code")!,
    state: fields.get("state")!,
  });
}
const GOOGLE_SCENARIOS = [
  "google_login_return",
  "google_manual_return",
  "google_cancelled",
];

/** What return-flow.yaml does in one 3DS scenario. */
async function runReturn(app: AppUnderTest, name: string) {
  await control(`scenario/${name}`);
  const before = (await app.payment.getMethods()).methods;
  const location = await answer3ds(
    await app.bind(),
    name === "cancelled_3ds" ? "取消驗證" : "完成驗證",
  );
  await control("mark/return_tap");
  const after = (await app.payment.getMethods()).methods;
  if (name !== "completed") {
    await control("mark/requery");
    await app.payment.getMethods();
  }
  return { before, location, after };
}

/** What return-flow.yaml does in account_switch_pending. */
async function runAccountSwitch(app: AppUnderTest) {
  await control("scenario/account_switch_pending");
  await control("mark/signed_out");
  await app.signIn();
  const { after: ofA } = await cancel3ds(app);
  await app.signOut();

  await app.signIn(B_BUTTON);
  await app.openHome();
  await control("mark/b_payment_screen");
  const { methods: ofB } = await app.payment.getMethods();
  await app.payment.getBindingSession();
  await control("mark/old_link_opened");
  await app.payment.getMethods();
  await control("mark/cold_start");
  await app.openHome();
  await control("mark/cold_start_seen");
  await control("mark/b_payment_screen_again");
  await app.payment.getMethods();
  await app.signOut();

  await app.signIn();
  await control("mark/a_payment_screen");
  const { methods: ofAAgain } = await app.payment.getMethods();
  return { ofA, ofB, ofAAgain };
}
/** What return-flow.yaml does in pending_dismissed. */
async function runPendingDismissed(app: AppUnderTest) {
  await control("scenario/pending_dismissed");
  await control("mark/signed_out");
  await app.signIn();
  const { before } = await cancel3ds(app);
  await control("mark/cold_start");
  await app.openHome();
  await control("mark/cold_start_seen");
  await app.payment.getMethods();
  await control("mark/dismiss_pending");
  await answer3ds(await app.bind(), "完成驗證");
  await control("mark/return_tap");
  const { methods: after } = await app.payment.getMethods();
  return { before, after };
}
async function cancel3ds(app: AppUnderTest) {
  const { methods: before } = await app.payment.getMethods();
  await answer3ds(await app.bind(), "取消驗證");
  await control("mark/return_tap");
  const { methods: after } = await app.payment.getMethods();
  return { before, after };
}
const SWITCH_SCENARIOS = ["account_switch_pending", "pending_dismissed"];

beforeEach(async () => {
  servers = [];
  const webPort = await listen(passengerWeb);
  service = createLocalService({ webPort, pageWaitMs: 300 });
  publicPort = await listen(service.handlePublic);
  controlPort = await listen(service.handleControl);
  vi.stubEnv(
    "DRTS_API_URL",
    `http://127.0.0.1:${await listen(service.handleUpstream)}`,
  );
  vi.stubEnv("DRTS_API_AUTH_AUDIENCE", "");
  vi.stubEnv("NODE_ENV", "production");
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(
    servers.map(
      (server) =>
        new Promise((resolve) => {
          server.close(resolve);
          server.closeAllConnections();
        }),
    ),
  );
});

describe("the local service satisfies the App's own SDK", () => {
  it("signs in through the returned link and refuses anyone else", async () => {
    const app = new AppUnderTest();
    await expect(app.payment.getMethods()).rejects.toMatchObject({
      status: 401,
    });
    await control("scenario/login_return");
    expect(await app.signIn()).toMatchObject({
      drtsPassengerId: "sim-passenger-1",
      status: "active",
    });
    expect((await app.payment.getMethods()).methods).toEqual([]);
    expect(checkScenario("login_return", service.events)).toMatchObject({
      passed: true,
      problems: [],
    });
  });

  it("adds the card only when the scenario says the server has it", async () => {
    const app = new AppUnderTest();
    await app.signIn();
    const claimed = `https://${HOSTS.web}/account/payment-methods?ecpay_3ds=completed`;

    const without = await runReturn(app, "completed_without_card");
    // The web site really was told "completed", yet nothing was added.
    expect(without.location).toBe(claimed);
    expect(without.after).toEqual([]);
    await control("deliver-card");
    expect((await app.payment.getMethods()).methods).toHaveLength(1);

    const completed = await runReturn(app, "completed");
    expect(completed.location).toBe(claimed);
    expect(completed.after.map((card) => card.paymentMethodId)).toEqual([
      "sim-card-completed_without_card",
      "sim-card-completed",
    ]);

    const cancelled = await runReturn(app, "cancelled_3ds");
    expect(cancelled.location).toBe(claimed.replace("completed", "failed"));
    expect(cancelled.after).toEqual(cancelled.before);

    for (const name of ["completed_without_card", "completed", "cancelled_3ds"])
      expect(checkScenario(name, service.events)).toMatchObject({
        passed: true,
        problems: [],
      });
  });

  it("keeps codes, tokens and credentials out of the request log", async () => {
    const app = new AppUnderTest();
    await app.signIn();
    await runReturn(app, "completed");
    await runAccountSwitch(app);
    await runPendingDismissed(app);
    for (const name of GOOGLE_SCENARIOS) await runGoogle(app, name);
    const log = JSON.stringify(service.events);
    expect(log).not.toMatch(/sim-(access|refresh|code|state|login|3ds)-/);
    expect(log).not.toContain("simulated-");
    expect(log).not.toContain("drtspassenger.");
  });
});

describe("two passengers", () => {
  const idsOf = async (app: AppUnderTest) =>
    (await app.payment.getMethods()).methods.map(
      (card) => card.paymentMethodId,
    );

  it("keeps the first button and adds one for the second passenger", async () => {
    const { page } = await new AppUnderTest().openLine();
    const labels = [...page.text.matchAll(/<a [^>]+>([^<]+)<\/a>/g)];
    expect(labels.map((match) => match[1])).toEqual([A_BUTTON, B_BUTTON]);
    const [a, b] = [new AppUnderTest(), new AppUnderTest()];
    expect(await a.signIn()).toMatchObject({
      drtsPassengerId: "sim-passenger-1",
    });
    expect(await b.signIn(B_BUTTON)).toMatchObject({
      drtsPassengerId: "sim-passenger-2",
    });
    const identityOf = async (app: AppUnderTest) =>
      (await app.passenger.getIdentities()).identities[0]!;
    const [ofA, ofB] = [await identityOf(a), await identityOf(b)];
    expect(ofA.drtsPassengerId).toBe("sim-passenger-1");
    expect(ofB.drtsPassengerId).toBe("sim-passenger-2");
    expect(ofA.identityId).not.toBe(ofB.identityId);
  });

  it("never gives B's token a card of A, or the reverse", async () => {
    const [a, b] = [new AppUnderTest(), new AppUnderTest()];
    await a.signIn();
    await b.signIn(B_BUTTON);
    await control("scenario/completed");
    const ofA = await a.bind();
    await answer3ds(ofA, "完成驗證");
    expect(await idsOf(a)).toEqual(["sim-card-completed"]);
    expect(await idsOf(b)).toEqual([]);

    // Whoever opened 3DS gets the card, not whoever asks first afterwards.
    const ofB = await b.bind();
    expect(await idsOf(a)).toHaveLength(1);
    await answer3ds(ofB, "完成驗證");
    expect(await idsOf(b)).toEqual(["sim-card-b-completed"]);
    expect(await idsOf(a)).toEqual(["sim-card-completed"]);

    // A refreshed session still belongs to the same passenger.
    const refreshed = await b.auth.refresh(b.stored!.refreshToken);
    const reply = await send(`${API_BASE}/api/passenger-app/payment-methods`, {
      headers: { Authorization: `Bearer ${refreshed.accessToken}` },
    });
    expect(reply.text).toContain("sim-card-b-completed");
    expect(reply.text).not.toContain("sim-card-completed");
    const accounts = service.events
      .filter((event) => event.path.endsWith("/payment-methods"))
      .map((event) => event.note?.account);
    expect(new Set(accounts.filter(Boolean))).toEqual(new Set(["A", "B"]));
  });

  it("starts the new scenarios with one card each, whatever came before", async () => {
    const [a, b] = [new AppUnderTest(), new AppUnderTest()];
    await a.signIn();
    await b.signIn(B_BUTTON);
    await runReturn(a, "completed");
    for (const name of SWITCH_SCENARIOS) {
      await control(`scenario/${name}`);
      expect(await idsOf(a)).toEqual(["sim-card-own"]);
      expect(await idsOf(b)).toEqual(["sim-card-b-own"]);
      await control("deliver-card");
      expect(await idsOf(a)).toEqual(["sim-card-own", `sim-card-${name}`]);
      expect(await idsOf(b)).toEqual(["sim-card-b-own"]);
    }
  });
});

describe("another passenger signs in while a 3DS check is unconfirmed", () => {
  const name = "account_switch_pending";
  const problems = (events: RequestEvent[]) =>
    checkScenario(name, events).problems;
  const isB = (event: RequestEvent) => event.note?.account === "B";
  const isList = (event: RequestEvent) =>
    event.method === "GET" &&
    event.path.endsWith("/payment-methods") &&
    event.note?.cards !== undefined;
  const at = (label: string) =>
    service.events.find((event) => event.path === label)!;

  it("shows each passenger only their own card, in the expected order", async () => {
    const lists = await runAccountSwitch(new AppUnderTest());
    const ids = Object.values(lists).map((methods) =>
      methods.map((card) => card.paymentMethodId),
    );
    expect(ids).toEqual([
      ["sim-card-own"],
      ["sim-card-b-own"],
      ["sim-card-own"],
    ]);
    const result = checkScenario(name, service.events);
    expect(result).toMatchObject({ passed: true, problems: [] });
    const order = Object.values(result.sequence);
    expect(order).not.toContain(null);
    expect(order).toEqual([...order].sort((a, b) => a! - b!));
  });

  it("does not depend on the passenger who was signed in before", async () => {
    const app = new AppUnderTest();
    await app.signIn(B_BUTTON);
    await runReturn(app, "completed");
    await control(`scenario/${name}`);
    await app.openHome();
    await app.signOut();
    await runAccountSwitch(app);
    expect(problems(service.events)).toEqual([]);
  });

  it("fails when B reads a list that holds a card of A", async () => {
    await runAccountSwitch(new AppUnderTest());
    const ofB = service.events.filter((event) => isList(event) && isB(event));
    expect(ofB.length).toBeGreaterThan(3);
    for (const leaked of ofB)
      expect(
        problems(
          service.events.map((event) =>
            event === leaked
              ? { ...event, note: { ...event.note, cards: 2 } }
              : event,
          ),
        ),
      ).toEqual(["a card list did not hold exactly the passenger's own card"]);
  });

  it("fails when the App goes on with the session of the other passenger", async () => {
    await runAccountSwitch(new AppUnderTest());
    const ofA = service.events.find(
      (event) => isList(event) && event.note!.account === "A",
    )!;
    const ofB = service.events.find((event) => isList(event) && isB(event))!;
    expect(
      problems([
        ...service.events,
        { ...ofA, seq: at("old_link_opened").seq + 0.5 },
      ]),
    ).toEqual(["the App used A's session while B was signed in"]);
    expect(
      problems([
        ...service.events,
        { ...ofB, seq: at("a_payment_screen").seq + 0.5 },
      ]),
    ).toEqual(["the App used B's session while A was signed in"]);
  });

  it("fails when anything is bound as B, accepted or not", async () => {
    await runAccountSwitch(new AppUnderTest());
    const bind = service.events.find(
      (event) => event.method === "POST" && event.note?.result,
    )!;
    const seq = at("old_link_opened").seq + 0.5;
    const accepted = { ...bind, seq, note: { ...bind.note, account: "B" } };
    const refused: RequestEvent = { ...bind, seq, status: 401 };
    delete refused.note;
    for (const asB of [accepted, refused])
      expect(problems([...service.events, asB])).toEqual([
        "a card binding was sent that was not A's own",
      ]);
    expect(
      problems([
        ...service.events,
        { ...bind, seq: service.events.length + 1 },
      ]),
    ).toEqual(["the App sent 2 card bindings, expected 1"]);
  });

  it("fails when one step is missing", async () => {
    await runAccountSwitch(new AppUnderTest());
    for (const label of [
      "signed_out",
      "b_payment_screen",
      "old_link_opened",
      "cold_start",
      "cold_start_seen",
      "b_payment_screen_again",
      "a_payment_screen",
    ])
      expect(
        problems(service.events.filter((event) => event.path !== label)),
      ).toEqual([`missing: flow marker ${label}`]);
    const without = (matches: (event: RequestEvent) => boolean) =>
      problems(service.events.filter((event) => !matches(event)));
    const isLogout = (event: RequestEvent) =>
      event.path.endsWith("/auth/logout");
    expect(without((event) => isLogout(event) && !isB(event))).toEqual([
      "missing: sign-out of A in the App",
    ]);
    expect(without((event) => isLogout(event) && isB(event))).toEqual([
      "missing: sign-out of B in the App",
    ]);
    expect(without((event) => Boolean(event.query?.binding_session))).toEqual([
      "missing: card form opened as B",
    ]);
    // Only the App's own list read after the link shows what it did with it.
    const readList = (event: RequestEvent) =>
      isList(event) &&
      event.seq > at("old_link_opened").seq &&
      event.seq < at("cold_start_seen").seq;
    expect(without(readList)).toEqual(["missing: flow marker cold_start"]);
  });

  it("fails when the second passenger is A again", async () => {
    const app = new AppUnderTest();
    const signIn = app.signIn.bind(app);
    app.signIn = () => signIn(A_BUTTON);
    await runAccountSwitch(app);
    expect(problems(service.events)).toEqual([
      "missing: App exchanged the returned code as B",
    ]);
  });
});

describe("the passenger closes an unconfirmed 3DS check and binds again", () => {
  const name = "pending_dismissed";
  const problems = (events: RequestEvent[]) =>
    checkScenario(name, events).problems;
  const at = (label: string) =>
    service.events.find((event) => event.path === label)!;
  const isBind = (event: RequestEvent) => event.note?.result !== undefined;

  it("ends with exactly one more card", async () => {
    const { before, after } = await runPendingDismissed(new AppUnderTest());
    expect(before.map((card) => card.paymentMethodId)).toEqual([
      "sim-card-own",
    ]);
    expect(after.map((card) => card.paymentMethodId)).toEqual([
      "sim-card-own",
      "sim-card-pending_dismissed",
    ]);
    const result = checkScenario(name, service.events);
    expect(result).toMatchObject({ passed: true, problems: [] });
    const order = Object.values(result.sequence);
    expect(order).not.toContain(null);
    expect(order).toEqual([...order].sort((a, b) => a! - b!));
  });

  it("fails when a step is missing or the App did not start again", async () => {
    await runPendingDismissed(new AppUnderTest());
    for (const label of [
      "signed_out",
      "cold_start",
      "cold_start_seen",
      "dismiss_pending",
    ])
      expect(
        problems(service.events.filter((event) => event.path !== label)),
      ).toEqual([`missing: flow marker ${label}`]);
    const start = at("cold_start").seq;
    const dismissed = at("dismiss_pending").seq;
    expect(
      problems(
        service.events.filter(
          (event) => event.seq <= start || event.seq >= dismissed,
        ),
      ),
    ).toEqual(["missing: App read the account after it was opened again"]);
    expect(
      problems(service.events.filter((event) => event.seq <= dismissed)),
    ).toEqual([
      "missing: card binding that asks for 3DS",
      "missing: flow marker return_tap",
    ]);
  });

  it("fails when a card was bound before the check was closed", async () => {
    await runPendingDismissed(new AppUnderTest());
    const bind = service.events.find(isBind)!;
    expect(
      problems([
        ...service.events,
        { ...bind, seq: at("dismiss_pending").seq - 0.5 },
      ]),
    ).toEqual(["the App sent 3 card bindings, expected 2"]);
  });

  it("fails when the list did not grow by one card", async () => {
    await runPendingDismissed(new AppUnderTest());
    const last = service.events.at(-1)!;
    const withCards = (cards: number) =>
      problems([
        ...service.events.slice(0, -1),
        { ...last, note: { ...last.note, cards } },
      ]);
    expect(withCards(2)).toEqual([]);
    expect(withCards(1)).toEqual([
      "the list after the return has 0 new card(s), expected 1",
    ]);
    expect(withCards(3)).toEqual([
      "the list after the return has 2 new card(s), expected 1",
    ]);
    // The cancelled binding must not have left a card behind either.
    const again = service.events.filter(isBind).at(-1)!;
    expect(
      problems(
        service.events.map((event) =>
          event.seq >= again.seq && event.note?.cards !== undefined
            ? { ...event, note: { ...event.note, cards: event.note.cards + 1 } }
            : event,
        ),
      ),
    ).toEqual(["the list changed between the two card bindings"]);
  });
});

describe("a Google sign-in through the web site's return page", () => {
  const FIVE = ["start", "page", "returnPage", "exchange", "account"];
  const inOrder = (values: (number | null)[]) =>
    values.every(
      (value, index) => value !== null && value > (values[index - 1] ?? 0),
    );
  const own = (name: string) =>
    service.events.filter((event) => event.scenario === name);

  it("leaves the five requests of one transaction in order", async () => {
    const app = new AppUnderTest();
    expect(await runGoogle(app, "google_login_return")).toMatchObject({
      drtsPassengerId: "sim-passenger-1",
    });
    expect((await app.passenger.getIdentities()).identities).toMatchObject([
      { provider: "google" },
    ]);
    const result = checkScenario("google_login_return", service.events);
    expect(result).toMatchObject({ passed: true, problems: [] });
    const found = FIVE.map((step) => result.sequence[step]!);
    expect(inOrder(found)).toBe(true);
    const events = found.map(
      (seq) => service.events.find((event) => event.seq === seq)!,
    );
    expect(events.map((event) => [event.caller, event.host])).toEqual([
      ["app", HOSTS.api],
      ["browser", HOSTS.login],
      ["browser", HOSTS.web],
      ["app", HOSTS.api],
      ["app", HOSTS.api],
    ]);
    expect(events[2]!.path).toBe("/auth/callback/google");
  });

  it("fails when any of the five is missing, late or from another sign-in", async () => {
    await runGoogle(new AppUnderTest(), "google_login_return");
    const events = own("google_login_return");
    const { sequence } = checkScenario("google_login_return", events);
    const last = events.at(-1)!.seq;
    const missing = {
      start: "Google sign-in started by the App",
      page: "simulated Google page opened in the browser",
      returnPage: "formal /auth/callback/google page with a code",
      exchange: "App exchanged the returned code",
      account: "App read the account after signing in",
    };
    for (const [step, what] of Object.entries(missing)) {
      const change = (edit: (event: RequestEvent) => RequestEvent[]) =>
        checkScenario(
          "google_login_return",
          events
            .flatMap((event) =>
              event.seq === sequence[step] ? edit(event) : [event],
            )
            .sort((a, b) => a.seq - b.seq),
        ).problems;
      expect(change(() => [])).toEqual([`missing: ${what}`]);
      if (step !== "account")
        expect(change((event) => [{ ...event, seq: last + 1 }])).toHaveLength(
          1,
        );
      if (step !== "start")
        expect(
          change((event) => [{ ...event, note: { ...event.note, login: 99 } }]),
        ).toEqual([`missing: ${what}`]);
    }
    expect(
      checkScenario(
        "google_login_return",
        events.map((event) =>
          event.note?.result === "code"
            ? { ...event, note: { ...event.note, result: "access_denied" } }
            : event,
        ),
      ).problems,
    ).toEqual([`missing: ${missing.returnPage}`]);
  });

  it("uses the API's own state format and HTTPS address", async () => {
    vi.stubEnv(
      "OAUTH_REDIRECT_ALLOWLIST",
      `${OAUTH_CALLBACK_URI},${GOOGLE_REDIRECT_URI}`,
    );
    const { start } = await new AppUnderTest().openGoogle();
    const rawState = start.state.split(".").at(-1)!;
    expect(start.state).toBe(
      encodeNativePassengerOAuthState(rawState, OAUTH_CALLBACK_URI),
    );
    // As long and with the same characters as the API's own random part.
    const apiRaw = "Ab3_-".repeat(7).slice(0, 32);
    expect(encodeGoogleState(apiRaw)).toBe(
      encodeNativePassengerOAuthState(apiRaw, OAUTH_CALLBACK_URI),
    );
    expect(resolveNativePassengerOAuthCallbackUriFromState(start.state)).toBe(
      OAUTH_CALLBACK_URI,
    );
    expect(new URL(start.authUrl).searchParams.get("redirect_uri")).toBe(
      resolveOAuthProviderRedirectUri("google", OAUTH_CALLBACK_URI)!
        .providerRedirectUri,
    );
  });

  it("returns only to the registered HTTPS address, never to the App", async () => {
    const { start, page } = await new AppUnderTest().openGoogle();
    const links = [...page.text.matchAll(/href="([^"]+)"/g)].map((m) => m[1]!);
    expect(links).toHaveLength(2);
    for (const link of links)
      expect(link.startsWith(`${GOOGLE_REDIRECT_URI}?`)).toBe(true);
    for (const redirectUri of [
      OAUTH_CALLBACK_URI,
      "drtspassenger://auth/callback",
      GOOGLE_REDIRECT_URI.replace("https:", "http:"),
      `${GOOGLE_REDIRECT_URI}/`,
      `https://${HOSTS.api}/auth/callback/google`,
      "",
    ]) {
      const url = new URL(start.authUrl);
      url.searchParams.set("redirect_uri", redirectUri);
      const refused = await send(url.href);
      expect(refused).toMatchObject({
        status: 400,
        text: "redirect_uri_mismatch",
      });
    }
    // A LINE sign-in cannot be finished on Google's page either.
    const line = await new AppUnderTest().session.oauthStart({
      provider: "line",
      redirectUri: OAUTH_CALLBACK_URI,
      purpose: "login",
    });
    const url = new URL(start.authUrl);
    url.searchParams.set("state", line.state);
    expect((await send(url.href)).status).toBe(400);
  });

  it("starts only for the App's own return address and one provider", async () => {
    const post = (step: string, body: object) =>
      send(`${API_BASE}/api/passenger-app/auth/oauth/google/${step}`, {
        method: "POST",
        body: JSON.stringify(body),
      });
    const start = {
      provider: "google",
      redirectUri: OAUTH_CALLBACK_URI,
      purpose: "login",
    };
    for (const change of [
      { provider: "line" },
      { redirectUri: GOOGLE_REDIRECT_URI },
      { redirectUri: "drtspassenger://payment-methods/return" },
    ])
      expect((await post("start", { ...start, ...change })).status).toBe(400);

    const app = new AppUnderTest();
    const signIn = await app.openGoogle();
    const { fields } = await answerGoogle(signIn.page, "以測試帳號登入");
    const refused = await post("callback", {
      ...Object.fromEntries(fields),
      provider: "line",
      transactionId: signIn.start.transactionId,
    });
    expect(refused.status).toBe(401);
  });

  it("refuses a reused or mismatched state, code or transaction", async () => {
    const app = new AppUnderTest();
    const begin = async () => {
      const { start, page } = await app.openGoogle();
      const { fields } = await answerGoogle(page, "以測試帳號登入");
      return {
        transactionId: start.transactionId,
        code: fields.get("code")!,
        state: fields.get("state")!,
      };
    };
    const refuse = async (
      command: Awaited<ReturnType<typeof begin>>,
      provider: "google" | "line" = "google",
    ) => {
      await expect(
        app.session.oauthCallback({ provider, ...command }),
      ).rejects.toMatchObject({ status: 401, code: "invalid_grant" });
      expect(app.stored).toBeNull();
    };
    const other = await begin();
    for (const field of ["state", "code", "transactionId"] as const) {
      const mine = await begin();
      await refuse({ ...mine, [field]: `${mine[field]}x` });
      await refuse({ ...(await begin()), [field]: other[field] });
    }
    await refuse(await begin(), "line");
    // A refused attempt uses the transaction up, as in the API.
    const spoiled = await begin();
    await refuse({ ...spoiled, code: "wrong" });
    await refuse(spoiled);

    const good = await begin();
    await app.session.oauthCallback({ provider: "google", ...good });
    expect(app.stored).not.toBeNull();
    app.stored = null;
    await refuse(good);
  });

  it("gives no session after a cancellation and lets the passenger try again", async () => {
    const app = new AppUnderTest();
    await control("scenario/google_cancelled");
    await control("mark/google_signed_out");
    const { start, page } = await app.openGoogle();
    const { link, fields } = await answerGoogle(page, "取消登入");
    expect(link.startsWith(`${GOOGLE_REDIRECT_URI}?error=access_denied&`)).toBe(
      true,
    );
    expect(Object.fromEntries(fields)).toEqual({
      error: "access_denied",
      state: start.state,
    });
    expect(app.stored).toBeNull();
    await control("mark/google_cancel_shown");
    expect(checkScenario("google_cancelled", service.events).problems).toEqual([
      "missing: Google sign-in started by the App",
    ]);

    await app.signInWithGoogle();
    const events = own("google_cancelled");
    const { sequence, ...result } = checkScenario("google_cancelled", events);
    expect(result).toMatchObject({ passed: true, problems: [] });
    expect(
      inOrder(
        [
          ...["signedOut", "start", "page", "returnPage", "shown"],
          ...["startAgain", "pageAgain", "returnPageAgain"],
          ...["exchange", "account"],
        ].map((step) => sequence[step]!),
      ),
    ).toBe(true);

    const shown = events.find((event) => event.path === "google_cancel_shown")!;
    for (const path of ["auth/oauth/google/callback", "auth/refresh", "me"]) {
      const early = {
        ...events.at(-1)!,
        path: `/api/passenger-app/${path}`,
        seq: shown.seq - 0.5,
      };
      expect(
        checkScenario("google_cancelled", [...events, early]).problems,
      ).toEqual(["the App asked for a session after the cancellation"]);
    }
    expect(
      checkScenario(
        "google_cancelled",
        events.map((event) =>
          event.note?.result === "access_denied"
            ? { ...event, note: { ...event.note, result: "code" } }
            : event,
        ),
      ).problems,
    ).toEqual([
      "missing: formal /auth/callback/google page with access_denied",
    ]);
    expect(
      checkScenario("google_cancelled", [
        ...events.filter((event) => event !== shown),
        { ...shown, seq: sequence.page! + 0.5 },
      ]).problems,
    ).toEqual(["the sign-in screen was read before the cancellation"]);
  });

  it("blocks the return page's scripts only where the link is tested", async () => {
    const app = new AppUnderTest();
    for (const name of GOOGLE_SCENARIOS) {
      await control(`scenario/${name}`);
      const { page } = await app.openGoogle();
      const { formal } = await answerGoogle(page, "以測試帳號登入");
      // The site's own policy stays; the second one can only take away.
      expect(formal.policy).toBe(
        name === "google_manual_return"
          ? `${WEB_POLICY}, script-src 'none'`
          : WEB_POLICY,
      );
      expect(formal.text).toBe("return page");
    }
    await control("scenario/google_manual_return");
    const payment = await send(`https://${HOSTS.web}/account/payment-methods`);
    expect(payment.policy).toBe(WEB_POLICY);
  });

  it("never counts a tapped link as an automatic return, or the reverse", async () => {
    const app = new AppUnderTest();
    await runGoogle(app, "google_manual_return");
    const manual = own("google_manual_return");
    expect(checkScenario("google_manual_return", manual)).toMatchObject({
      passed: true,
      problems: [],
    });
    const problems = (events: RequestEvent[]) =>
      checkScenario("google_manual_return", events).problems;
    const tap = manual.find((event) => event.path === "google_return_tap")!;
    expect(problems(manual.filter((event) => event !== tap))).toEqual([
      "missing: flow marker google_return_tap",
    ]);
    expect(
      problems([
        ...manual.filter((event) => event !== tap),
        { ...tap, seq: manual.at(-1)!.seq + 1 },
      ]),
    ).toEqual(["the App signed in before the link was tapped"]);
    expect(
      problems(
        manual.map((event) =>
          event.note?.scripts
            ? { ...event, note: { ...event.note, scripts: "allowed" } }
            : event,
        ),
      ),
    ).toEqual(["the return page could still open the App by itself"]);
    expect(
      problems([
        ...manual.filter((event) => event !== tap),
        { ...tap, seq: 0.5 },
      ]),
    ).toEqual(["the link was tapped before the return page loaded"]);
    expect(
      checkScenario(
        "google_login_return",
        manual.map((event) => ({ ...event, scenario: "google_login_return" })),
      ).problems,
    ).toEqual(["the link was tapped, so the return was not automatic"]);
  });

  it("waits for the pages of the last Google sign-in only", async () => {
    const app = new AppUnderTest();
    await control("scenario/google_cancelled");
    expect(await control("wait/google_page")).toEqual({ served: false });
    const first = await app.openGoogle();
    expect(await control("wait/google_page")).toEqual({ served: true });
    expect(await control("wait/login_page")).toEqual({ served: false }); // LINE
    expect(await control("wait/google_return_page")).toEqual({ served: false });
    await answerGoogle(first.page, "取消登入");
    expect(await control("wait/google_return_page")).toEqual({ served: true });
    const second = await app.session.oauthStart({
      provider: "google",
      redirectUri: OAUTH_CALLBACK_URI,
      purpose: "login",
    });
    expect(await control("wait/google_page")).toEqual({ served: false });
    expect(await control("wait/google_return_page")).toEqual({ served: false });
    await answerGoogle(await send(second.authUrl), "以測試帳號登入");
    expect(await control("wait/google_page")).toEqual({ served: true });
    expect(await control("wait/google_return_page")).toEqual({ served: true });
  });
});

describe("the request order decides, not the screen", () => {
  async function completedEvents() {
    const app = new AppUnderTest();
    await app.signIn();
    await runReturn(app, "completed");
    return service.events.filter((event) => event.scenario === "completed");
  }
  const isList = (event: RequestEvent) =>
    event.caller === "app" &&
    event.method === "GET" &&
    event.path.endsWith("/payment-methods") &&
    !event.query;

  it("fails when the App does not read the list after returning", async () => {
    const events = await completedEvents();
    const last = events.filter(isList).at(-1)!;
    expect(
      checkScenario(
        "completed",
        events.filter((event) => event !== last),
      ),
    ).toMatchObject({
      passed: false,
      problems: ["missing: App list read after the return"],
    });
  });

  it("does not accept a list read by the web site", async () => {
    const events = await completedEvents();
    const last = events.filter(isList).at(-1)!;
    expect(
      checkScenario(
        "completed",
        events.map((event) =>
          event === last ? { ...event, caller: "web" } : event,
        ),
      ).problems,
    ).toEqual(["missing: App list read after the return"]);
  });

  it("fails when the list was read before the passenger came back", async () => {
    const events = await completedEvents();
    const tap = events.find((event) => event.path === "return_tap")!;
    const list = events.filter(isList).at(-1)!;
    const early = { ...list, seq: tap.seq - 0.5 };
    expect(checkScenario("completed", [...events, early]).problems).toEqual([
      "the App read the list before the passenger returned",
    ]);
  });

  it("fails when the server's list does not match the scenario", async () => {
    const events = (await completedEvents()).map((event) => ({
      ...event,
      scenario: "completed_without_card",
    }));
    expect(checkScenario("completed_without_card", events).problems).toContain(
      "the list after the return has 1 new card(s), expected 0",
    );
  });

  it("fails when closing the browser still answered 3DS or was not asked again", async () => {
    const app = new AppUnderTest();
    await app.signIn();
    await control("scenario/closed_browser");
    const url = await app.bind();
    await send(url);
    await control("mark/close_browser");
    await app.payment.getMethods();
    expect(checkScenario("closed_browser", service.events).problems).toEqual([
      "missing: flow marker requery",
    ]);
    await control("mark/requery");
    await app.payment.getMethods();
    expect(checkScenario("closed_browser", service.events).passed).toBe(true);
    await answer3ds(url, "完成驗證");
    expect(checkScenario("closed_browser", service.events).problems).toEqual([
      "3DS was answered although the browser was closed",
    ]);
  });

  it("fails when a link received while the App is open loads the payment screen", async () => {
    const app = new AppUnderTest();
    await app.signIn();
    await control("scenario/running_links");
    await app.payment.getMethods(); // the home screen's own read
    await control("mark/open_payment_link");
    await control("mark/open_login_link");
    await control("mark/links_done");
    expect(checkScenario("running_links", service.events).passed).toBe(true);

    await control("mark/open_payment_link");
    const events = service.events.filter(
      (event) => event.path !== "links_done",
    );
    await app.payment.getMethods();
    expect(
      checkScenario("running_links", [...events, service.events.at(-1)!])
        .problems,
    ).toContain("the App read the list, so a link changed the screen");
  });

  it("tells a signed-out cold start from a signed-in one", async () => {
    const app = new AppUnderTest();
    await control("scenario/cold_start_signed_out");
    await control("mark/cold_start");
    await app.auth.getProviders();
    expect(checkScenario("cold_start_signed_out", service.events).passed).toBe(
      true,
    );
    await app.signIn();
    await app.payment.getMethods();
    expect(
      checkScenario("cold_start_signed_out", service.events).problems,
    ).toEqual(["the payment list was read without a sign-in"]);

    await control("scenario/cold_start_signed_in");
    await send(await app.bind());
    await send(
      `https://${HOSTS.web}/account/payment-methods?ecpay_3ds=completed`,
    );
    await control("mark/cold_start");
    await app.passenger.getAccount();
    await app.payment.getMethods();
    await control("mark/requery");
    await app.payment.getMethods();
    expect(checkScenario("cold_start_signed_in", service.events)).toMatchObject(
      { passed: true, problems: [] },
    );
    // Without its own binding there is nothing unconfirmed to look at.
    expect(
      checkScenario(
        "cold_start_signed_in",
        service.events.filter((event) => event.method !== "POST"),
      ).problems,
    ).toEqual(["missing: card binding that asks for 3DS"]);
    await app.bind();
    expect(
      checkScenario("cold_start_signed_in", service.events).problems,
    ).toEqual(["the App sent another card binding"]);
  });
});

describe("Android's own scenarios", () => {
  const returnPage = `https://${HOSTS.web}/account/payment-methods?ecpay_3ds=completed`;
  const problems = (name: string, events = service.events) =>
    checkScenario(name, events).problems;

  it("adds three to the thirteen that the iPhone runs, each in its place", () => {
    expect(scenariosOf()).toEqual(Object.keys(SCENARIOS));
    expect(scenariosOf("ios")).toHaveLength(13);
    const android = scenariosOf("android");
    expect(android).toHaveLength(16);
    expect(android.filter((name) => name in SCENARIOS)).toEqual(scenariosOf());
    const own = Object.keys(ANDROID_SCENARIOS);
    // The first two need the shared sign-in, which the ones after them end.
    expect(android.slice(7, 13)).toEqual([
      "cold_start_signed_in",
      own[0],
      own[1],
      ...SWITCH_SCENARIOS,
      "google_login_return",
    ]);
    expect(android.at(-1)).toBe(own[2]);
    expect(own).toEqual([
      "reopened_from_recents",
      "system_ended_payment",
      "system_ended_login",
    ]);
  });

  it("accepts the link only when the payment screen opened, not the home screen", async () => {
    const app = new AppUnderTest();
    await app.signIn();
    const coldStart = async (opensHome: boolean) => {
      await control("scenario/system_ended_payment");
      const before = service.events.length;
      await send(await app.bind());
      await send(returnPage);
      await control("mark/cold_start");
      if (opensHome) await app.openHome();
      else await app.passenger.getAccount();
      if (!opensHome) await app.payment.getMethods();
      await control("mark/requery");
      await app.payment.getMethods();
      return problems("system_ended_payment", service.events.slice(before));
    };
    expect(await coldStart(false)).toEqual([]);
    // What the App did before: it read the list there as well.
    expect(await coldStart(true)).toEqual([
      "the App opened the home screen, not the payment one",
    ]);
  });

  it("fails when opening the App from the recent apps uses the old link again", async () => {
    const app = new AppUnderTest();
    await app.signIn();
    const reopen = async (usesOldLink: boolean) => {
      await control("scenario/reopened_from_recents");
      const before = service.events.length;
      await send(await app.bind());
      await send(returnPage);
      await control("mark/cold_start");
      await app.passenger.getAccount();
      await app.payment.getMethods();
      await control("mark/reopened");
      if (usesOldLink) {
        await app.passenger.getAccount();
        await app.payment.getMethods();
      } else await app.openHome();
      await control("mark/open_payment_screen");
      await app.payment.getMethods();
      return service.events.slice(before);
    };
    const passed = await reopen(false);
    expect(checkScenario("reopened_from_recents", passed)).toMatchObject({
      passed: true,
      problems: [],
    });
    expect(problems("reopened_from_recents", await reopen(true))).toEqual([
      "missing: home screen after opening the App from the recent apps",
    ]);
    // There is no old link to use again unless the link started the App.
    const reopened = passed.find((event) => event.path === "reopened")!;
    const home = passed.find((event) => event.path.endsWith("/fares"))!;
    expect(
      problems("reopened_from_recents", [
        ...passed,
        { ...home, seq: reopened.seq - 0.5 },
      ]),
    ).toEqual(["the link did not open the payment screen first"]);
    expect(
      problems(
        "reopened_from_recents",
        passed.filter((event) => event.path !== "/account/payment-methods"),
      ),
    ).toEqual(["missing: formal return page opened in the browser"]);
  });

  it("needs a new sign-in after the App ended during the first one", async () => {
    await control("scenario/system_ended_login");
    await new AppUnderTest().openLine();
    // The page of the sign-in that ended does not count for the next one.
    expect(await control("wait/login_page")).toEqual({ served: true });
    await control("mark/cold_start");
    const app = new AppUnderTest();
    await app.auth.getProviders();
    expect(problems("system_ended_login")).toEqual([
      "missing: sign-in started by the App",
    ]);
    const next = await app.session.oauthStart({
      provider: "line",
      redirectUri: OAUTH_CALLBACK_URI,
      purpose: "login",
    });
    expect(next.transactionId).toBeTruthy();
    expect(await control("wait/login_page")).toEqual({ served: false });
    await app.finishLine(next);
    expect(await control("wait/login_page")).toEqual({ served: true });
    expect(checkScenario("system_ended_login", service.events)).toMatchObject({
      passed: true,
      problems: [],
    });

    const opened = service.events.find((event) => event.path === "cold_start")!;
    for (const path of ["/me", "/payment-methods", "/auth/oauth/line/callback"])
      expect(
        problems("system_ended_login", [
          ...service.events,
          {
            ...service.events.at(-1)!,
            method: "GET",
            path: `/api/passenger-app${path}`,
            seq: opened.seq + 0.5,
          },
        ]),
      ).toEqual(["the old sign-in link gave the App a session"]);
  });
});

describe("waiting for a page without reading the screen", () => {
  const returnPage = `https://${HOSTS.web}/account/payment-methods?ecpay_3ds=completed`;

  it("answers as soon as the page has been sent, not before", async () => {
    await control("scenario/cold_start_signed_in");
    let answered = false;
    const waiting = control("wait/return_page").then((answer) => {
      answered = true;
      return answer;
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(answered).toBe(false);
    await send(returnPage);
    expect(await waiting).toEqual({ served: true });
  });

  it("gives up in time, so the screen check can report the failure", async () => {
    await control("scenario/completed");
    expect(await control("wait/three_ds_page")).toEqual({ served: false });
  });

  it("does not accept a page from the scenario before", async () => {
    await control("scenario/completed");
    await send(returnPage);
    expect(await control("wait/return_page")).toEqual({ served: true });
    await control("scenario/cancelled_3ds");
    expect(await control("wait/return_page")).toEqual({ served: false });
  });

  it("recognises every page the App's own steps load", async () => {
    const app = new AppUnderTest();
    await control("scenario/completed");
    await app.signIn();
    expect(await control("wait/login_page")).toEqual({ served: true });
    await send(NATIVE_ECPAY_WEB_SDK_URLS.Stage);
    expect(await control("wait/card_form")).toEqual({ served: true });
    await answer3ds(await app.bind(), "完成驗證");
    expect(await control("wait/three_ds_page")).toEqual({ served: true });
    expect(await control("wait/return_page")).toEqual({ served: true });
  });
});

describe("waiting for a page that a scenario opens twice", () => {
  it("does not accept the card form, 3DS or return page of the first time", async () => {
    const app = new AppUnderTest();
    await control("scenario/pending_dismissed");
    await app.signIn();
    await send(NATIVE_ECPAY_WEB_SDK_URLS.Stage);
    expect(await control("wait/card_form")).toEqual({ served: true });
    await answer3ds(await app.bind(), "取消驗證");
    expect(await control("wait/three_ds_page")).toEqual({ served: true });
    expect(await control("wait/return_page")).toEqual({ served: true });

    await app.openHome();
    expect(await control("wait/card_form")).toEqual({ served: false });
    await send(NATIVE_ECPAY_WEB_SDK_URLS.Stage);
    expect(await control("wait/card_form")).toEqual({ served: true });
    const next = await app.bind();
    expect(await control("wait/three_ds_page")).toEqual({ served: false });
    expect(await control("wait/return_page")).toEqual({ served: false });
    await answer3ds(next, "完成驗證");
    expect(await control("wait/three_ds_page")).toEqual({ served: true });
    expect(await control("wait/return_page")).toEqual({ served: true });
  });
});

describe("waiting for a cold start without reading the screen", () => {
  /** `control`, plus whether the answer has arrived yet. */
  function startWaiting() {
    const state = { answered: false };
    const answer = control("wait/cold_start").then((reply) => {
      state.answered = true;
      return reply;
    });
    return { state, answer };
  }
  const pause = () => new Promise((resolve) => setTimeout(resolve, 50));

  it("answers once the App has sent a request, not before", async () => {
    await control("scenario/cold_start_signed_out");
    await control("mark/cold_start");
    const { state, answer } = startWaiting();
    await pause();
    expect(state.answered).toBe(false);
    await new AppUnderTest().auth.getProviders();
    expect(await answer).toEqual({ served: true });
  });

  it("does not count what the App or a web page sent before the marker", async () => {
    const app = new AppUnderTest();
    await app.signIn();
    await control("scenario/cold_start_signed_in");
    await send(await app.bind());
    await control("mark/cold_start");
    // Safari may still load something after the marker; that is not the App.
    await send(
      `https://${HOSTS.web}/account/payment-methods?ecpay_3ds=completed`,
    );
    const { state, answer } = startWaiting();
    await pause();
    expect(state.answered).toBe(false);
    await app.passenger.getAccount();
    expect(await answer).toEqual({ served: true });
  });

  it("counts from the last marker and only in its own scenario", async () => {
    const app = new AppUnderTest();
    await control("scenario/cold_start_signed_out");
    await control("mark/cold_start");
    await app.auth.getProviders();
    expect(await control("wait/cold_start")).toEqual({ served: true });
    await control("mark/cold_start");
    expect(await control("wait/cold_start")).toEqual({ served: false });
    await control("scenario/cold_start_signed_in");
    await app.auth.getProviders();
    expect(await control("wait/cold_start")).toEqual({ served: false });
  });

  it("reports an App that never starts, and the scenario still fails", async () => {
    await control("scenario/cold_start_signed_out");
    await control("mark/cold_start");
    expect(await control("wait/cold_start")).toEqual({ served: false });
    const scenario = buildReceipt({
      build: {},
      ui: { cold_start_signed_out: "failed" },
      events: service.events,
    }).scenarios[0];
    expect(scenario).toMatchObject({
      scenario: "cold_start_signed_out",
      screen: "failed",
      problems: ["missing: sign-in options read after the cold start"],
      passed: false,
    });
  });

  it("gives up after 3 minutes unless told otherwise", async () => {
    vi.useFakeTimers();
    try {
      const { handleControl } = createLocalService({ webPort: 0 });
      let reply = "";
      const ask = (url: string) =>
        handleControl(
          { url, method: "GET", resume: () => {} } as any,
          {
            destroyed: false,
            writeHead: () => {},
            end: (body: string) => (reply = body),
          } as any,
        );
      ask("/scenario/cold_start_signed_out");
      ask("/mark/cold_start");
      reply = "";
      ask("/wait/cold_start");
      await vi.advanceTimersByTimeAsync(179_000);
      expect(reply).toBe("");
      await vi.advanceTimersByTimeAsync(1_000);
      expect(JSON.parse(reply)).toEqual({ served: false });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("the receipt", () => {
  const build = { commit: "a".repeat(40) };
  const allScreens = Object.fromEntries(
    Object.keys(SCENARIOS).map((name) => [name, "passed"]),
  );

  it("never claims a phone, ECPay or an Apple signature", async () => {
    const receipt = buildReceipt({ build, ui: allScreens, events: [] });
    expect(receipt).toMatchObject({
      environment: "ios_simulator",
      commit: build.commit,
      parentTask: "PAX-NATIVE-3DS-RETURN-TO-PAYMENT-METHODS-20261123",
      signing: { signed: false, appleCertificate: false },
      google: {
        parentTask: "PAX-NATIVE-GOOGLE-REGISTERED-LOGIN-RETURN-20261123",
        automaticReturn: "not_tested",
        returnByLink: "not_tested",
      },
      observations: { coldLoginLinkShowsUnmatchedRoute: false },
      // Screens alone are not enough: the server saw nothing here.
      passed: false,
    });
    expect(receipt.notVerified).toEqual({
      physicalDevice: "unverified",
      releaseSigning: "unverified",
      ecpayStage: "unverified",
      googleRegistration: "unverified",
      production: "unverified",
    });
  });

  it("lists the automatic return and the link separately", async () => {
    const google = (events: RequestEvent[]) => {
      const receipt = buildReceipt({ build, ui: allScreens, events });
      return [receipt.google.automaticReturn, receipt.google.returnByLink];
    };
    const app = new AppUnderTest();
    await runGoogle(app, "google_manual_return");
    expect(google(service.events)).toEqual(["not_tested", "returned"]);
    await runGoogle(app, "google_login_return");
    expect(google(service.events)).toEqual(["returned", "returned"]);

    // The page came, but nothing reached the App afterwards.
    const stuck = (name: string) =>
      service.events.filter(
        (event) =>
          event.scenario !== name || !event.path.endsWith("/google/callback"),
      );
    expect(google(stuck("google_login_return"))).toEqual([
      "did_not_return",
      "returned",
    ]);
    expect(google(stuck("google_manual_return"))).toEqual([
      "returned",
      "did_not_return",
    ]);
    // Exchanging the two runs must not turn either into the other's result.
    const swapped = service.events.map((event) => ({
      ...event,
      scenario:
        event.scenario === "google_login_return"
          ? "google_manual_return"
          : "google_login_return",
    }));
    expect(google(swapped)).toEqual(["did_not_return", "not_tested"]);
  });

  it.each([
    ["account_switch_pending", runAccountSwitch],
    ["pending_dismissed", runPendingDismissed],
  ])(
    "%s: fails when the screen or the requests are missing or wrong",
    async (name, runScenario) => {
      await (runScenario as (app: AppUnderTest) => Promise<unknown>)(
        new AppUnderTest(),
      );
      const judge = (ui: Record<string, string>, events = service.events) =>
        buildReceipt({ build, ui, events }).scenarios.find(
          (entry: ScenarioResult) => entry.scenario === name,
        );
      expect(judge(allScreens)).toMatchObject({
        screen: "passed",
        server: "passed",
        passed: true,
      });
      // The scenario was not run on the phone, or its screen was wrong.
      expect(
        judge({ ...allScreens, [name]: undefined as never }),
      ).toMatchObject({ screen: "not_run", server: "passed", passed: false });
      expect(judge({ ...allScreens, [name]: "failed" })).toMatchObject({
        server: "passed",
        passed: false,
      });
      // The server never saw it, or saw another order than the screen claims.
      expect(judge(allScreens, [])).toMatchObject({
        screen: "passed",
        server: "failed",
        problems: expect.arrayContaining(["missing: flow marker signed_out"]),
        passed: false,
      });
      const reversed = service.events.map((event) => ({
        ...event,
        seq: service.events.length + 1 - event.seq,
      }));
      expect(
        judge(
          allScreens,
          reversed.sort((a, b) => a.seq - b.seq),
        ),
      ).toMatchObject({ screen: "passed", server: "failed", passed: false });
    },
  );

  it("needs both the screen and the requests of every scenario", async () => {
    const app = new AppUnderTest();
    await control("scenario/login_return");
    await app.signIn();
    const scenario = (ui: Record<string, string>) =>
      buildReceipt({ build, ui, events: service.events }).scenarios.find(
        (entry: ScenarioResult) => entry.scenario === "login_return",
      );
    expect(scenario(allScreens)).toMatchObject({ passed: true });
    expect(scenario({ login_return: "failed" })).toMatchObject({
      server: "passed",
      passed: false,
    });
    expect(scenario({})).toMatchObject({ screen: "not_run", passed: false });
  });
});

describe("nothing can reach ECPay or a real account", () => {
  it("answers for every payment host the App or the web site can use", () => {
    const local = [...Object.values(HOSTS), ...REFUSED_HOSTS];
    const used = [
      NATIVE_ECPAY_JQUERY_URL,
      ...Object.values(NATIVE_ECPAY_WEB_SDK_URLS),
      ECPAY_JQUERY_URL,
      ...ECPAY_SCRIPT_ORIGINS,
      ...ECPAY_ACTION_ORIGINS,
    ].map((url) => new URL(url).hostname);
    expect(local).toEqual(expect.arrayContaining(used));
  });

  it("refuses and reports the payment hosts that must stay unused", async () => {
    await control("scenario/cold_start_signed_out");
    await control("mark/cold_start");
    await new AppUnderTest().auth.getProviders();
    expect((await send(`https://${REFUSED_HOSTS[0]}/x`)).status).toBe(421);
    expect(
      checkScenario("cold_start_signed_out", service.events),
    ).toMatchObject({
      passed: false,
      problems: [`unexpected host was used: ${REFUSED_HOSTS[0]}`],
    });
  });

  it("runs on a standard macOS runner without secrets, EAS or loose versions", () => {
    const workflow = read(
      ".github/workflows/passenger-ios-return-simulator.yml",
    );
    const settings = workflow.replace(/^\s*#.*$/gm, "");
    expect(settings).toMatch(/^on:\n {2}pull_request:\n {4}paths:$/m);
    expect(settings).toMatch(/^permissions:\n {2}contents: read\n$/m);
    expect(settings.match(/permissions:/g)).toHaveLength(1);
    expect(settings.match(/runs-on: .+/g)).toEqual(["runs-on: macos-15"]);
    expect(settings).toMatch(/timeout-minutes: \d+/);
    const actions = settings.match(/uses: .+/g)!;
    expect(actions.length).toBeGreaterThan(0);
    for (const action of actions)
      expect(action).toMatch(/^uses: [\w./-]+@[0-9a-f]{40} # v[\d.]+$/);
    const script = read(`${E2E}/run-simulator.sh`);
    for (const text of [settings, script]) {
      expect(text).not.toMatch(/secrets\.|GITHUB_TOKEN|EXPO_TOKEN/);
      expect(text).not.toMatch(/eas-cli|\beas (build|env)/);
      expect(text).not.toMatch(/APPLE_ID|\.p12|\.mobileprovision/);
    }
    expect(script).toMatch(/MAESTRO_SHA256=[0-9a-f]{64}/);
  });

  it("runs again when the Google return page or what it imports changes", () => {
    const web = "apps/passenger-app-web";
    const page = `${web}/app/auth/callback/[provider]/page.tsx`;
    const imported = [...read(page).matchAll(/from "(\.[^"]+)"/g)].map(
      (match) => path.posix.join(path.posix.dirname(page), match[1]!),
    );
    expect(imported).toContain(`${web}/app/auth/native-oauth-return`);
    const paths = [
      ...read(".github/workflows/passenger-ios-return-simulator.yml").matchAll(
        /^ {6}- (\S+)$/gm,
      ),
    ].map((match) => match[1]!);
    for (const file of [page, ...imported])
      expect(
        paths.filter(
          (entry) =>
            entry.endsWith("/**") && file.startsWith(entry.slice(0, -2)),
        ),
        file,
      ).not.toEqual([]);
    expect(paths).toContain(`${web}/next.config.ts`);
  });
});

describe("the simulator flow and the checks describe the same steps", () => {
  const flow = read(`${E2E}/return-flow.yaml`);
  const source = read(`${E2E}/local-service.mjs`);

  it("covers every scenario and sends every marker the checks look for", () => {
    for (const name of Object.keys(SCENARIOS))
      expect(flow).toContain(`'${name}'`);
    const wanted = [...source.matchAll(/\.mark(?:After)?\(\s*"(\w+)"/g)].map(
      (match) => match[1]!,
    );
    // Of the Android scenarios; tests/unit/pax-native-android-return-20261225.
    const android = ["reopened", "open_payment_screen"];
    expect(wanted).toEqual(expect.arrayContaining(android));
    const shared = wanted.filter((label) => !android.includes(label));
    expect(shared.length).toBeGreaterThan(5);
    for (const label of shared) expect(flow).toContain(`'/mark/${label}'`);
  });

  it("waits only for what the local service knows", async () => {
    const waits = [...flow.matchAll(/'\/wait\/(\w+)'/g)].map((m) => m[1]!);
    expect(new Set(waits)).toEqual(
      new Set([
        "login_page",
        "card_form",
        "three_ds_page",
        "return_page",
        "cold_start",
        "google_page",
        "google_return_page",
      ]),
    );
    // `control` expects 200; an unknown name would answer 404 at once.
    for (const name of new Set(waits)) await control(`wait/${name}`);
  });

  it("taps the return link only in the scenario that tests it", () => {
    const link = authText("returnToPassengerApp");
    const blocks = flow
      .split(/^(?=- runFlow:)/m)
      .filter((block) => block.includes(link));
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toContain("true: ${SCENARIO == 'google_manual_return'}");
    expect(blocks[0]).toContain(
      `'/mark/google_return_tap')}\n      - tapOn: ${link}\n`,
    );
    expect(blocks[0]).toContain(`visible: ${authText("oauth")}\n`);
    // The App's own words for a sign-in that did not finish.
    const message = "第三方登入未完成，請重新嘗試。";
    expect(flow).toContain(`text: ${message}`);
    expect(
      read("apps/passenger-app/components/auth/passenger-login-screen.tsx"),
    ).toContain(message);
  });

  it("keeps the Google sign-ins away from the shared one", () => {
    const names = Object.keys(SCENARIOS);
    expect(names.slice(-5)).toEqual([...SWITCH_SCENARIOS, ...GOOGLE_SCENARIOS]);
    // Each signs out before the marker that its checks start from.
    expect(flow.indexOf("id: account-logout")).toBeGreaterThan(0);
    expect(flow.indexOf("id: account-logout")).toBeLessThan(
      flow.indexOf("'/mark/google_signed_out'"),
    );
  });

  it("waits for each cold start after opening the link, then reads the screen", () => {
    const starts = flow.split("'/mark/cold_start'").slice(1);
    expect(starts).toHaveLength(4);
    const [signedOut, signedIn, oldLink, reopened] = starts.map((rest) =>
      rest
        .split("\n")
        .slice(1)
        .map((line) => line.trim())
        .join("\n"),
    );
    const open = "- tapOn:\ntext: Open\noptional: true\n";
    const wait = "- evalScript: ${http.get(CONTROL + '/wait/cold_start')}\n";
    const see = (id: string) =>
      `- extendedWaitUntil:\nvisible:\nid: ${id}\ntimeout: 90000\n`;
    const link = `- openLink: ${NATIVE_PASSENGER_PAYMENT_RETURN_URI}?ecpay_3ds=completed\n`;
    const tap = "- tapOn: 返回 App 付款方式\n";
    const steps = (first: string, id: string) => first + open + wait + see(id);
    // The first link from each program: iOS may take long to ask about it.
    const asked = (screen: string) =>
      `- extendedWaitUntil:\nvisible: Open|${screen}\ntimeout: 90000\n`;
    const outSteps = steps(link + asked("登入或註冊"), "auth-oauth-line");
    const inSteps = steps(
      tap + asked("重新查詢付款方式"),
      "native-passenger-application",
    );
    expect(
      read(
        "apps/passenger-app/components/payment/native-payment-methods-screen.tsx",
      ),
    ).toContain('label="重新查詢付款方式"');
    expect(signedOut!.slice(0, outSteps.length)).toBe(outSteps);
    expect(signedIn!.slice(0, inSteps.length)).toBe(inSteps);
    const oldSteps = steps(
      link.replace("completed", "failed"),
      "native-passenger-application",
    );
    expect(oldLink!.slice(0, oldSteps.length)).toBe(oldSteps);
    // Opened by its icon, so there is no question to answer.
    const iconSteps = "- launchApp\n" + wait + see("app-nav-account");
    expect(reopened!.slice(0, iconSteps.length)).toBe(iconSteps);
  });

  it("opens the return address that the App declares", () => {
    const opened = [...flow.matchAll(/openLink: (drtspassenger:\S+)/g)].map(
      (match) => match[1]!.split("?")[0],
    );
    expect(new Set(opened)).toEqual(
      new Set([NATIVE_PASSENGER_PAYMENT_RETURN_URI, OAUTH_CALLBACK_URI]),
    );
    expect(read(`${E2E}/run-simulator.sh`)).toContain(
      `EXPO_PUBLIC_PASSENGER_OAUTH_CALLBACK_URI=${OAUTH_CALLBACK_URI}`,
    );
  });
});

describe("iOS browser confirmation (Continue) across all eight entry points", () => {
  type Command = string | Record<string, any>;
  interface Step {
    kind: string;
    value: any;
  }
  const load = createRequire(import.meta.url);
  const yaml = createRequire(load.resolve("eslint/package.json"))("js-yaml");
  const flowSource = read(`${E2E}/return-flow.yaml`);
  const docs = yaml.loadAll(flowSource) as [unknown, Command[]];

  const flattenCommands = (list: Command[]): Step[] =>
    list.flatMap((command) => {
      if (typeof command === "string") return [{ kind: command, value: null }];
      const [kind, value] = Object.entries(command)[0]!;
      return [{ kind, value }];
    });

  function scenarioCommands(scenario: string): Step[] {
    const pick = (list: Command[]): Step[] =>
      list.flatMap((command) => {
        if (typeof command === "string")
          return [{ kind: command, value: null }];
        const [kind, value] = Object.entries(command)[0]!;
        if (kind === "runFlow" && typeof value.when?.true === "string") {
          const runs = Boolean(
            runInNewContext(value.when.true.slice(2, -1), {
              SCENARIO: scenario,
            }),
          );
          return runs ? pick(value.commands) : [];
        }
        return [{ kind, value }];
      });
    return pick(docs[1]);
  }

  function findAllConfirmationBlocks(list: Command[]): Step[][] {
    const found: Step[][] = [];
    const scan = (commands: Command[]) => {
      const steps = flattenCommands(commands);
      for (let i = 0; i < steps.length; i += 1) {
        const step = steps[i]!;
        if (
          step.kind === "extendedWaitUntil" &&
          String(step.value?.visible ?? "").startsWith("Continue|")
        )
          found.push(steps.slice(i, i + 6));
        if (step.kind === "runFlow" && Array.isArray(step.value?.commands))
          scan(step.value.commands);
      }
    };
    scan(list);
    return found;
  }

  /**
   * Minimal Maestro interpreter for one extracted browser confirmation block.
   * Executes real HTTP calls to local-service.mjs (`/served/<page>` and
   * `/wait/<page>`) while reading screen state from `getVisible()`.
   */
  async function runConfirmationBlock(
    block: Step[],
    options: {
      pollTexts: () => Promise<string[]>;
      maxWaitPolls?: number;
      onTapContinue?: () => Promise<void>;
    },
  ): Promise<{
    tappedContinue: boolean;
    skippedContinue: boolean;
    failedAt: string;
    error: string;
  }> {
    const maxPolls = options.maxWaitPolls ?? 5;
    let tappedContinue = false;
    let skippedContinue = false;
    const output: Record<string, any> = {};
    const isVisible = (pattern: string, texts: string[]) => {
      const re = new RegExp(`^(?:${pattern})$`);
      return texts.some((text) => re.test(text));
    };
    const evalMaestro = async (expr: string) => {
      const assign =
        /^\$\{output\.(\w+)\s*=\s*json\(http\.get\(CONTROL \+ '([^']+)'\)\.body\)\}$/.exec(
          expr,
        );
      if (!assign) throw new Error(`unsupported Maestro expression: ${expr}`);
      const [, key, controlPath] = assign;
      const body = await control(controlPath!.replace(/^\//, ""));
      output[key!] = body;
    };
    const assertMaestro = (expr: string) => {
      const field = /^\$\{output\.(\w+)\.(\w+)\}$/.exec(expr);
      if (!field) throw new Error(`unsupported assertTrue: ${expr}`);
      const [, key, prop] = field;
      if (output[key!]?.[prop!] !== true)
        throw new Error(
          `assertTrue failed: ${expr} => ${output[key!]?.[prop!]}`,
        );
    };

    const [
      waitPrompt,
      ifContinue,
      ifPage,
      waitServer,
      assertServer,
      waitButton,
    ] = block as [Step, Step, Step, Step, Step, Step];

    let texts: string[] = [];
    let matched = false;
    for (let poll = 0; poll < maxPolls; poll += 1) {
      texts = await options.pollTexts();
      if (isVisible(waitPrompt.value.visible, texts)) {
        matched = true;
        break;
      }
    }
    if (!matched) {
      return {
        tappedContinue,
        skippedContinue,
        failedAt: "waitPrompt",
        error: `timeout waiting for ${waitPrompt.value.visible}`,
      };
    }

    if (isVisible(ifContinue.value.when.visible, texts)) {
      tappedContinue = true;
      await options.onTapContinue?.();
      texts = await options.pollTexts();
    }
    if (isVisible(ifPage.value.when.visible, texts)) {
      if (!tappedContinue) skippedContinue = true;
      try {
        for (const sub of flattenCommands(ifPage.value.commands)) {
          if (sub.kind === "evalScript") await evalMaestro(sub.value);
          else if (sub.kind === "assertTrue") assertMaestro(sub.value);
        }
      } catch (error) {
        return {
          tappedContinue,
          skippedContinue,
          failedAt: "ifPage",
          error: (error as Error).message,
        };
      }
    }
    try {
      await evalMaestro(waitServer.value);
      assertMaestro(assertServer.value);
    } catch (error) {
      return {
        tappedContinue,
        skippedContinue,
        failedAt: "waitServer",
        error: (error as Error).message,
      };
    }
    let buttonVisible = false;
    for (let poll = 0; poll < maxPolls; poll += 1) {
      texts = await options.pollTexts();
      if (isVisible(waitButton.value.visible, texts)) {
        buttonVisible = true;
        break;
      }
    }
    if (!buttonVisible) {
      return {
        tappedContinue,
        skippedContinue,
        failedAt: "waitButton",
        error: `timeout waiting for ${waitButton.value.visible}`,
      };
    }
    return { tappedContinue, skippedContinue, failedAt: "", error: "" };
  }

  const EXPECTED_SPECS = [
    { wait: "login_page", heading: "模擬第三方登入", count: 4 },
    { wait: "three_ds_page", heading: "模擬 3DS 驗證（非綠界）", count: 2 },
    { wait: "google_page", heading: "模擬 Google 登入（非 Google）", count: 2 },
  ] as const;

  const extractBlockFor = (scenario: string, wait: string, occurrence = 0) => {
    const steps = scenarioCommands(scenario);
    const matches = steps.flatMap((step, index) =>
      step.kind === "extendedWaitUntil" &&
      String(step.value?.visible ?? "").startsWith("Continue|") &&
      steps[index + 3]?.value?.includes(`/wait/${wait}'`)
        ? [steps.slice(index, index + 6)]
        : [],
    );
    expect(matches.length).toBeGreaterThan(occurrence);
    return matches[occurrence]!;
  };

  it("replaces every unconditional tapOn Continue across all 8 entry points", async () => {
    const blocks = findAllConfirmationBlocks(docs[1]);
    expect(blocks).toHaveLength(8);
    // AST walk: every tapOn targeting Continue must live only inside
    // runFlow { when: { visible: "Continue" }, commands: [{ tapOn: "Continue" }] }.
    let conditionalContinueTaps = 0;
    const isContinueTap = (command: Command) => {
      if (typeof command !== "object" || command === null) return false;
      if (!("tapOn" in command)) return false;
      const target = command.tapOn;
      return (
        target === "Continue" ||
        (typeof target === "object" &&
          target !== null &&
          target.text === "Continue")
      );
    };
    const walkContinueTaps = (list: Command[], insideGuard: boolean) => {
      for (const command of list) {
        if (isContinueTap(command)) {
          expect(insideGuard, JSON.stringify(command)).toBe(true);
          expect(command).toEqual({ tapOn: "Continue" });
          conditionalContinueTaps += 1;
        } else if (
          typeof command === "object" &&
          command !== null &&
          "runFlow" in command
        ) {
          const rf = command.runFlow;
          const guarded =
            JSON.stringify(rf.when) ===
              JSON.stringify({ visible: "Continue" }) &&
            JSON.stringify(rf.commands) ===
              JSON.stringify([{ tapOn: "Continue" }]);
          walkContinueTaps(rf.commands, guarded);
        }
      }
    };
    walkContinueTaps(docs[1], false);
    expect(conditionalContinueTaps).toBe(8);
    const counts: Record<string, number> = {};
    for (const block of blocks) {
      const [
        waitPrompt,
        ifContinue,
        ifPage,
        waitServer,
        assertServer,
        waitButton,
      ] = block as [Step, Step, Step, Step, Step, Step];
      const heading = String(waitPrompt.value.visible).split("|")[1]!;
      const spec = EXPECTED_SPECS.find((entry) => entry.heading === heading);
      expect(spec, heading).toBeDefined();
      counts[spec!.wait] = (counts[spec!.wait] ?? 0) + 1;
      expect(waitPrompt.value).toEqual({
        visible: `Continue|${spec!.heading}`,
        timeout: 90000,
      });
      expect(ifContinue.value).toEqual({
        when: { visible: "Continue" },
        commands: [{ tapOn: "Continue" }],
      });
      expect(ifPage.value).toEqual({
        when: { visible: spec!.heading },
        commands: [
          {
            evalScript: `\${output.browserServed = json(http.get(CONTROL + '/served/${spec!.wait}').body)}`,
          },
          { assertTrue: "${output.browserServed.served}" },
        ],
      });
      expect(waitServer).toEqual({
        kind: "evalScript",
        value: `\${output.browserPage = json(http.get(CONTROL + '/wait/${spec!.wait}').body)}`,
      });
      expect(assertServer).toEqual({
        kind: "assertTrue",
        value: "${output.browserPage.served}",
      });
      expect(waitButton.kind).toBe("extendedWaitUntil");
      expect(waitButton.value.timeout).toBe(60000);
    }
    expect(counts).toEqual({
      login_page: 4,
      three_ds_page: 2,
      google_page: 2,
    });
    // /served/<name> knows every /wait/<name> and rejects unknown names.
    for (const name of [
      "login_page",
      "card_form",
      "three_ds_page",
      "return_page",
      "cold_start",
      "google_page",
      "google_return_page",
    ])
      expect(await control(`served/${name}`)).toEqual({ served: false });
    const unknown = await fetch(`http://127.0.0.1:${controlPort}/served/bogus`);
    expect(unknown.status).toBe(404);
  });

  it("handles delayed Continue prompts for 3DS, LINE, and Google", async () => {
    const app = new AppUnderTest();
    // 3DS (completed_without_card)
    await app.signIn();
    await control("scenario/completed_without_card");
    const threeDsUrl = await app.bind();
    let polls = 0;
    let browserOpened = false;
    const threeDsResult = await runConfirmationBlock(
      extractBlockFor("completed_without_card", "three_ds_page"),
      {
        pollTexts: async () => {
          polls += 1;
          if (browserOpened) return ["模擬 3DS 驗證（非綠界）", "完成驗證"];
          return polls >= 3 ? ["Continue"] : ["正在確認付款資料..."];
        },
        onTapContinue: async () => {
          expect((await send(threeDsUrl)).status).toBe(200);
          browserOpened = true;
        },
      },
    );
    expect(threeDsResult).toEqual({
      tappedContinue: true,
      skippedContinue: false,
      failedAt: "",
      error: "",
    });
    await answer3ds(threeDsUrl, "完成驗證");
    await control("mark/return_tap");
    await app.payment.getMethods();
    await control("mark/requery");
    await app.payment.getMethods();
    expect(
      checkScenario("completed_without_card", service.events),
    ).toMatchObject({
      passed: true,
      problems: [],
    });

    // LINE (login_return)
    const lineApp = new AppUnderTest();
    await control("scenario/login_return");
    const line = await lineApp.session.oauthStart({
      provider: "line",
      redirectUri: OAUTH_CALLBACK_URI,
      purpose: "login",
    });
    polls = 0;
    browserOpened = false;
    const lineResult = await runConfirmationBlock(
      extractBlockFor("login_return", "login_page"),
      {
        pollTexts: async () => {
          polls += 1;
          if (browserOpened) return ["模擬第三方登入", A_BUTTON];
          return polls >= 3 ? ["Continue"] : ["登入或註冊"];
        },
        onTapContinue: async () => {
          const reply = await send(line.authUrl);
          expect(reply.status).toBe(200);
          const link = new RegExp(`href="([^"]+)">${A_BUTTON}</a>`)
            .exec(reply.text)![1]!
            .replace(/&amp;/g, "&");
          const query = new URLSearchParams(link.split("?")[1]);
          await lineApp.session.oauthCallback({
            provider: "line",
            code: query.get("code")!,
            state: query.get("state")!,
            transactionId: line.transactionId,
          });
          await lineApp.passenger.getAccount();
          browserOpened = true;
        },
      },
    );
    expect(lineResult).toEqual({
      tappedContinue: true,
      skippedContinue: false,
      failedAt: "",
      error: "",
    });
    expect(checkScenario("login_return", service.events)).toMatchObject({
      passed: true,
      problems: [],
    });

    // Google (google_login_return)
    const googleApp = new AppUnderTest();
    await control("scenario/google_login_return");
    await control("mark/google_signed_out");
    const google = await googleApp.session.oauthStart({
      provider: "google",
      redirectUri: OAUTH_CALLBACK_URI,
      purpose: "login",
    });
    polls = 0;
    browserOpened = false;
    let googlePageReply: Reply | undefined;
    const googleResult = await runConfirmationBlock(
      extractBlockFor("google_login_return", "google_page"),
      {
        pollTexts: async () => {
          polls += 1;
          if (browserOpened) return ["模擬 Google 登入（非 Google）", A_BUTTON];
          return polls >= 3 ? ["Continue"] : ["登入或註冊"];
        },
        onTapContinue: async () => {
          googlePageReply = await send(google.authUrl);
          expect(googlePageReply.status).toBe(200);
          browserOpened = true;
        },
      },
    );
    expect(googleResult).toEqual({
      tappedContinue: true,
      skippedContinue: false,
      failedAt: "",
      error: "",
    });
    const { fields } = await answerGoogle(googlePageReply!, "以測試帳號登入");
    await googleApp.finishGoogle(google.transactionId, {
      code: fields.get("code")!,
      state: fields.get("state")!,
    });
    expect(checkScenario("google_login_return", service.events)).toMatchObject({
      passed: true,
      problems: [],
    });
  });

  it("allows skipping Continue only when the current session page was served directly", async () => {
    const app = new AppUnderTest();
    await app.signIn();
    await control("scenario/completed_without_card");
    const threeDsUrl = await app.bind();
    expect((await send(threeDsUrl)).status).toBe(200);
    const result = await runConfirmationBlock(
      extractBlockFor("completed_without_card", "three_ds_page"),
      {
        pollTexts: async () => ["模擬 3DS 驗證（非綠界）", "完成驗證"],
      },
    );
    expect(result).toEqual({
      tappedContinue: false,
      skippedContinue: true,
      failedAt: "",
      error: "",
    });
    await answer3ds(threeDsUrl, "完成驗證");
    await control("mark/return_tap");
    await app.payment.getMethods();
    await control("mark/requery");
    await app.payment.getMethods();
    expect(
      checkScenario("completed_without_card", service.events),
    ).toMatchObject({
      passed: true,
      problems: [],
    });
  });

  it("fails when the App never launches the browser", async () => {
    const app = new AppUnderTest();
    await app.signIn();
    await control("scenario/completed_without_card");
    await app.bind();
    expect(await control("served/three_ds_page")).toEqual({ served: false });
    expect(await control("wait/three_ds_page")).toEqual({ served: false });
    const result = await runConfirmationBlock(
      extractBlockFor("completed_without_card", "three_ds_page"),
      {
        pollTexts: async () => ["正在確認付款資料..."],
        maxWaitPolls: 3,
      },
    );
    expect(result.failedAt).toBe("waitPrompt");
    expect(result.tappedContinue).toBe(false);
    expect(result.skippedContinue).toBe(false);
    expect(
      checkScenario("completed_without_card", service.events).problems,
    ).toContain("missing: 3DS page opened in the payment browser");
    const receipt = buildReceipt({
      build: { commit: "a".repeat(40) },
      ui: { completed_without_card: "failed" },
      events: service.events,
    });
    expect(
      receipt.scenarios.find(
        (s: any) => s.scenario === "completed_without_card",
      ),
    ).toMatchObject({ screen: "failed", server: "failed", passed: false });
  });

  it("fails on wrong browser page even if its heading text matches", async () => {
    const app = new AppUnderTest();
    await app.signIn();
    // 3DS scenario opens wrong path on 3ds host (404) and return page on web host
    await control("scenario/completed_without_card");
    await app.bind();
    expect((await send(`https://${HOSTS.threeDs}/other`)).status).toBe(404);
    expect(
      (
        await send(
          `https://${HOSTS.web}/account/payment-methods?ecpay_3ds=completed`,
        )
      ).status,
    ).toBe(200);
    expect(await control("served/three_ds_page")).toEqual({ served: false });
    expect(await control("wait/three_ds_page")).toEqual({ served: false });
    const spoofing3ds = await runConfirmationBlock(
      extractBlockFor("completed_without_card", "three_ds_page"),
      {
        pollTexts: async () => ["模擬 3DS 驗證（非綠界）", "完成驗證"],
      },
    );
    expect(spoofing3ds.failedAt).toBe("ifPage");
    expect(spoofing3ds.error).toContain("assertTrue failed");
    expect(
      checkScenario("completed_without_card", service.events).problems,
    ).toContain("missing: 3DS page opened in the payment browser");

    // LINE scenario starts LINE login but opens Google page instead
    await control("scenario/login_return");
    await app.session.oauthStart({
      provider: "line",
      redirectUri: OAUTH_CALLBACK_URI,
      purpose: "login",
    });
    const google = await app.openGoogle();
    expect(google.page.status).toBe(200);
    expect(await control("served/login_page")).toEqual({ served: false });
    expect(
      (
        await runConfirmationBlock(
          extractBlockFor("login_return", "login_page"),
          {
            pollTexts: async () => ["模擬第三方登入", A_BUTTON],
          },
        )
      ).failedAt,
    ).toBe("ifPage");
    expect(checkScenario("login_return", service.events).problems).toContain(
      "missing: sign-in page opened in the browser",
    );

    // Google scenario starts Google login but opens LINE page instead
    await control("scenario/google_login_return");
    await control("mark/google_signed_out");
    await app.session.oauthStart({
      provider: "google",
      redirectUri: OAUTH_CALLBACK_URI,
      purpose: "login",
    });
    const line = await app.openLine();
    expect(line.page.status).toBe(200);
    expect(await control("served/google_page")).toEqual({ served: false });
    expect(
      (
        await runConfirmationBlock(
          extractBlockFor("google_login_return", "google_page"),
          {
            pollTexts: async () => ["模擬 Google 登入（非 Google）", A_BUTTON],
          },
        )
      ).failedAt,
    ).toBe("ifPage");
    expect(
      checkScenario("google_login_return", service.events).problems,
    ).toContain("missing: simulated Google page opened in the browser");
  });

  it("rejects stale pages from earlier sessions in the same scenario", async () => {
    const app = new AppUnderTest();
    // 1) pending_dismissed: 1st bind's 3DS URL must not satisfy 2nd bind
    await control("scenario/pending_dismissed");
    await control("mark/signed_out");
    await app.signIn();
    const firstBind3ds = await app.bind();
    await answer3ds(firstBind3ds, "取消驗證");
    await control("mark/return_tap");
    await app.payment.getMethods();
    await control("mark/cold_start");
    await app.openHome();
    await control("mark/cold_start_seen");
    await app.payment.getMethods();
    await control("mark/dismiss_pending");
    await app.bind(); // 2nd bind (binding #2)
    expect((await send(firstBind3ds)).status).toBe(200); // stale binding #1
    expect(await control("served/three_ds_page")).toEqual({ served: false });
    expect(await control("wait/three_ds_page")).toEqual({ served: false });
    expect(
      (
        await runConfirmationBlock(
          extractBlockFor("pending_dismissed", "three_ds_page", 1),
          { pollTexts: async () => ["模擬 3DS 驗證（非綠界）", "完成驗證"] },
        )
      ).failedAt,
    ).toBe("ifPage");
    // Only binding #1 appeared after binding #2, so server check must still fail
    const pendingProblems = checkScenario(
      "pending_dismissed",
      service.events,
    ).problems;
    expect(pendingProblems).toContain(
      "missing: 3DS page opened in the payment browser",
    );

    // 2) account_switch_pending: 1st LINE login URL must not satisfy 2nd login
    const switchApp = new AppUnderTest();
    await control("scenario/account_switch_pending");
    await control("mark/signed_out");
    const firstLine = await switchApp.openLine();
    expect(firstLine.page.status).toBe(200);
    await switchApp.session.oauthStart({
      provider: "line",
      redirectUri: OAUTH_CALLBACK_URI,
      purpose: "login",
    }); // 2nd LINE oauthStart
    expect((await send(firstLine.start.authUrl)).status).toBe(200); // stale login
    expect(await control("served/login_page")).toEqual({ served: false });
    expect(await control("wait/login_page")).toEqual({ served: false });
    expect(
      (
        await runConfirmationBlock(
          extractBlockFor("account_switch_pending", "login_page", 1),
          { pollTexts: async () => ["模擬第三方登入", B_BUTTON] },
        )
      ).failedAt,
    ).toBe("ifPage");

    // 3) google_cancelled: 1st Google login URL must not satisfy 2nd login
    const googleApp = new AppUnderTest();
    await control("scenario/google_cancelled");
    await control("mark/google_signed_out");
    const firstGoogle = await googleApp.openGoogle();
    await answerGoogle(firstGoogle.page, "取消登入");
    await control("mark/google_cancel_shown");
    await googleApp.session.oauthStart({
      provider: "google",
      redirectUri: OAUTH_CALLBACK_URI,
      purpose: "login",
    }); // 2nd Google oauthStart
    expect((await send(firstGoogle.start.authUrl)).status).toBe(200); // stale login
    expect(await control("served/google_page")).toEqual({ served: false });
    expect(await control("wait/google_page")).toEqual({ served: false });
    expect(
      (
        await runConfirmationBlock(
          extractBlockFor("google_cancelled", "google_page", 1),
          {
            pollTexts: async () => ["模擬 Google 登入（非 Google）", A_BUTTON],
          },
        )
      ).failedAt,
    ).toBe("ifPage");
    expect(
      checkScenario("google_cancelled", service.events).problems,
    ).toContain("missing: simulated Google page opened in the browser");
  });

  it("fails on timeout both before Continue and after tapping Continue without retry", async () => {
    const app = new AppUnderTest();
    await app.signIn();
    await control("scenario/completed_without_card");
    await app.bind();
    let tapCount = 0;
    const preTapTimeout = await runConfirmationBlock(
      extractBlockFor("completed_without_card", "three_ds_page"),
      {
        pollTexts: async () => ["正在確認付款資料..."],
        maxWaitPolls: 2,
        onTapContinue: async () => {
          tapCount += 1;
        },
      },
    );
    expect(preTapTimeout.failedAt).toBe("waitPrompt");
    expect(tapCount).toBe(0);

    const postTapTimeout = await runConfirmationBlock(
      extractBlockFor("completed_without_card", "three_ds_page"),
      {
        pollTexts: async () =>
          tapCount === 0 ? ["Continue"] : ["正在載入..."],
        onTapContinue: async () => {
          tapCount += 1;
        },
      },
    );
    expect(postTapTimeout.failedAt).toBe("waitServer");
    expect(postTapTimeout.error).toContain("assertTrue failed");
    expect(tapCount).toBe(1);
    expect(
      checkScenario("completed_without_card", service.events).problems,
    ).toContain("missing: 3DS page opened in the payment browser");
  });
});
