/**
 * The parts of the iPhone simulator check that can be judged without a Mac.
 *
 * REAL: the App's SDK clients and session, its card form bridge, its return
 * address, and the passenger web site's own 3DS return route.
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
import type { AddressInfo } from "node:net";
import path from "node:path";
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
import * as bff from "../../../apps/passenger-app-web/app/api/passenger-app/[...path]/route";
import {
  ECPAY_ACTION_ORIGINS,
  ECPAY_JQUERY_URL,
  ECPAY_SCRIPT_ORIGINS,
} from "../../../apps/passenger-app-web/components/payment/ecpay-csp";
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
  note?: { cards?: number; result?: string };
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
  OAUTH_CALLBACK_URI: string;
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
  OAUTH_CALLBACK_URI,
  CARD_SDK_SCRIPT,
  createLocalService,
  checkScenario,
  buildReceipt,
} = (await import(
  "../../e2e/pax-native-ios-return/local-service.mjs" as string
)) as LocalServiceModule;

const API_BASE = `https://${HOSTS.api}`;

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

/** The passenger web site: its real 3DS return route, and an empty page. */
const passengerWeb: RequestListener = (request, response) => {
  const chunks: Buffer[] = [];
  request.on("data", (chunk: Buffer) => chunks.push(chunk));
  request.on("end", () => {
    void (async () => {
      const url = new URL(request.url!, `http://${request.headers.host}`);
      if (!url.pathname.startsWith("/api/passenger-app/")) {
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

  async signIn() {
    const start = await this.session.oauthStart({
      provider: "line",
      redirectUri: OAUTH_CALLBACK_URI,
      purpose: "login",
    });
    const page = await send(start.authUrl);
    const link = /href="([^"]+)"/.exec(page.text)![1]!.replace(/&amp;/g, "&");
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
    const log = JSON.stringify(service.events);
    expect(log).not.toMatch(/sim-(access|refresh|code|state|login|3ds)-/);
    expect(log).not.toContain("simulated-");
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
      notVerified: { physicalDevice: "unverified", ecpayStage: "unverified" },
      observations: { coldLoginLinkShowsUnmatchedRoute: false },
      // Screens alone are not enough: the server saw nothing here.
      passed: false,
    });
  });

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
});

describe("the simulator flow and the checks describe the same steps", () => {
  const flow = read(`${E2E}/return-flow.yaml`);
  const source = read(`${E2E}/local-service.mjs`);

  it("covers every scenario and sends every marker the checks look for", () => {
    for (const name of Object.keys(SCENARIOS))
      expect(flow).toContain(`'${name}'`);
    const wanted = [...source.matchAll(/\.mark\("(\w+)"\)/g)].map(
      (match) => match[1],
    );
    expect(wanted.length).toBeGreaterThan(5);
    for (const label of wanted) expect(flow).toContain(`'/mark/${label}'`);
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
      ]),
    );
    // `control` expects 200; an unknown name would answer 404 at once.
    for (const name of new Set(waits)) await control(`wait/${name}`);
  });

  it("waits for each cold start after opening the link, then reads the screen", () => {
    const starts = flow.split("'/mark/cold_start'").slice(1);
    expect(starts).toHaveLength(2);
    const [signedOut, signedIn] = starts.map((rest) =>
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
    const outSteps = steps(link, "auth-oauth-line");
    const inSteps = steps(tap, "native-passenger-application");
    expect(signedOut!.slice(0, outSteps.length)).toBe(outSteps);
    expect(signedIn!.slice(0, inSteps.length)).toBe(inSteps);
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
