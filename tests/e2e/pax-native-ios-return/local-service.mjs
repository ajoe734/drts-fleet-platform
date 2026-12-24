/**
 * Local stand-in for everything outside the passenger App in the iPhone
 * simulator check: sign-in, the payment method list, the card binding session
 * and a simulated 3DS page. It also records the order of every request.
 *
 * The page that sends the passenger back to the App is NOT made here. Requests
 * for the passenger web site are passed to the built apps/passenger-app-web.
 *
 * Everything is synthetic. No request leaves this machine: run-simulator.sh
 * maps the card SDK's host names to loopback, and this file answers for them.
 */
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { pathToFileURL } from "node:url";

export const TASK_ID =
  "PAX-NATIVE-3DS-RETURN-TO-PAYMENT-METHODS-20261123-DEV-5";
export const PARENT_TASK_ID =
  "PAX-NATIVE-3DS-RETURN-TO-PAYMENT-METHODS-20261123";

export const HOSTS = Object.freeze({
  api: "api.pax-ios.test",
  web: "ride.pax-ios.test",
  threeDs: "3ds.pax-ios.test",
  login: "login.pax-ios.test",
  // Fixed by the App (native-ecpay-fields-bridge.ts), so it can only be
  // replaced by name. The real host is never contacted.
  cardSdk: "ecpg-stage.ecpay.com.tw",
  jquery: "code.jquery.com",
});
/** Mapped to loopback too, and refused: nothing in this check may use them. */
export const REFUSED_HOSTS = Object.freeze([
  "ecpg.ecpay.com.tw",
  "payment-stage.ecpay.com.tw",
  "payment.ecpay.com.tw",
  "cc-stage.ecpay.com.tw",
]);

export const OAUTH_CALLBACK_URI = "drtspassenger://oauth/callback";
export const POLICY_VERSION = "sim-1";
const API = "/api/passenger-app";
const ORDER_RESULT_PATH = `${API}/payment-methods/ecpay/order-result`;
const RETURN_PAGE_PATH = "/account/payment-methods";
const PASSENGER_ID = "sim-passenger-1";

/**
 * `cardAppears` decides whether finishing 3DS adds the card to the server's
 * list. The 3DS answer itself always claims success when the passenger finishes.
 */
export const SCENARIOS = Object.freeze({
  cold_start_signed_out: {
    acceptance: "App 已結束時由付款返回連結冷啟動（未登入）",
    check: checkColdStartSignedOut,
  },
  login_return: {
    acceptance: "登入返回連結不會被導到付款頁",
    check: checkLoginReturn,
  },
  running_links: {
    acceptance: "App 執行中收到付款或登入返回連結不換頁",
    check: checkRunningLinks,
  },
  completed_without_card: {
    acceptance: "返回網址聲稱完成但服務清單沒有新卡時不得顯示綁卡成功",
    cardAppears: false,
    check: (events) =>
      checkReturn(events, { returnStatus: "completed", newCards: 0 }),
  },
  completed: {
    acceptance: "選擇返回後 App 回到付款方式頁並重新向服務取得清單",
    cardAppears: true,
    check: (events) =>
      checkReturn(events, { returnStatus: "completed", newCards: 1 }),
  },
  cancelled_3ds: {
    acceptance: "取消後維持未確認且可重新查詢",
    cardAppears: false,
    check: (events) =>
      checkReturn(events, { returnStatus: "failed", newCards: 0 }),
  },
  closed_browser: {
    acceptance: "手動關閉瀏覽器後維持未確認且可重新查詢",
    cardAppears: false,
    check: checkClosedBrowser,
  },
  cold_start_signed_in: {
    acceptance: "App 已結束時由付款返回連結冷啟動（已登入）",
    check: checkColdStartSignedIn,
  },
});

/* ------------------------------------------------------------------ checks */

const isList = (event) =>
  event.caller === "app" &&
  event.method === "GET" &&
  event.path === `${API}/payment-methods` &&
  !event.query?.binding_session;
const isBind = (event) =>
  event.caller === "app" &&
  event.method === "POST" &&
  event.path === `${API}/payment-methods`;
const isPage = (host) => (event) => event.host === host && event.status === 200;
const isThreeDsPage = isPage(HOSTS.threeDs);
const isLoginPage = isPage(HOSTS.login);
const isReturnPage = (event) =>
  isPage(HOSTS.web)(event) && event.path === RETURN_PAGE_PATH;

/**
 * The App runs once it has sent a request after the last `cold_start` marker.
 * What it sent before iOS ended it does not count.
 */
function hasColdStarted(own) {
  const opened = own.findLastIndex(
    (event) => event.caller === "flow" && event.path === "cold_start",
  );
  return (
    opened !== -1 && own.slice(opened).some((event) => event.caller === "app")
  );
}
const hasSent = (isWanted) => (own) => own.some(isWanted);

/**
 * What the flow waits for through `/wait/<name>` instead of on the screen,
 * judged on the current scenario's own requests. On the hosted Mac the web
 * view's process twice took about 70 seconds to start, both times until a few
 * seconds after Maestro had stopped reading the screen; the App's first start
 * has taken longer than the 90 seconds the screen check allows. See README.md.
 */
const WAITS = Object.freeze({
  login_page: hasSent(isLoginPage),
  card_form: hasSent(isPage(HOSTS.cardSdk)),
  three_ds_page: hasSent(isThreeDsPage),
  return_page: hasSent(isReturnPage),
  cold_start: hasColdStarted,
});

function reader(events) {
  const problems = [];
  return {
    problems,
    /**
     * First matching event after `after`; null means from the start. When the
     * step before is itself missing, only that first gap is reported.
     */
    need(what, after, matches) {
      if (after === undefined) return undefined;
      const found = events.find(
        (event) => event.seq > (after?.seq ?? 0) && matches(event),
      );
      if (!found) problems.push(`missing: ${what}`);
      return found;
    },
    mark(label) {
      return this.need(
        `flow marker ${label}`,
        null,
        (event) => event.caller === "flow" && event.path === label,
      );
    },
    between(from, to, matches) {
      if (from === undefined) return [];
      return events.filter(
        (event) =>
          event.seq > from.seq &&
          event.seq < (to?.seq ?? Infinity) &&
          matches(event),
      );
    },
  };
}
function finish(read, evidence) {
  const sequence = Object.fromEntries(
    Object.entries(evidence).map(([name, event]) => [name, event?.seq ?? null]),
  );
  return {
    passed: read.problems.length === 0,
    problems: read.problems,
    sequence,
  };
}

/** Bind, open 3DS, answer it, formal return page, tap, then a new list read. */
function checkReturn(events, { returnStatus, newCards }) {
  const read = reader(events);
  const bind = read.need(
    "card binding that asks for 3DS",
    null,
    (event) => isBind(event) && event.note?.result === "action_required",
  );
  const threeDs = read.need(
    "3DS page opened in the payment browser",
    bind,
    isThreeDsPage,
  );
  const answer = read.need(
    "3DS form posted to the passenger web site",
    threeDs,
    (event) =>
      event.host === HOSTS.web &&
      event.method === "POST" &&
      event.path === ORDER_RESULT_PATH &&
      event.status === 303,
  );
  const page = read.need(
    `formal return page with ecpay_3ds=${returnStatus}`,
    answer,
    (event) => isReturnPage(event) && event.query?.ecpay_3ds === returnStatus,
  );
  const tap = read.mark("return_tap");
  if (page && tap && tap.seq < page.seq)
    read.problems.push("the return was tapped before the return page loaded");
  // A list read while the browser is open would make the later one ambiguous.
  if (
    bind &&
    tap &&
    read.between(bind, tap, (event) => isList(event)).length > 0
  )
    read.problems.push("the App read the list before the passenger returned");
  const list = read.need(
    "App list read after the return",
    tap,
    (event) => isList(event) && event.status === 200,
  );
  if (bind && list) {
    const added = list.note.cards - bind.note.cards;
    if (added !== newCards)
      read.problems.push(
        `the list after the return has ${added} new card(s), expected ${newCards}`,
      );
  }
  const requery = newCards === 0 ? checkRequery(read, list) : undefined;
  return finish(read, {
    bind,
    threeDs,
    answer,
    page,
    tap,
    list,
    ...(newCards === 0 ? { requery } : {}),
  });
}
function checkRequery(read, after) {
  const asked = read.mark("requery");
  if (asked && after && asked.seq < after.seq)
    read.problems.push("the query was repeated before the first one finished");
  const list = read.need(
    "App list read after asking again",
    asked,
    (event) => isList(event) && event.status === 200,
  );
  if (list && after && list.note.cards !== after.note.cards)
    read.problems.push("the list changed without a confirmed card");
  return list;
}
function checkClosedBrowser(events) {
  const read = reader(events);
  const bind = read.need(
    "card binding that asks for 3DS",
    null,
    (event) => isBind(event) && event.note?.result === "action_required",
  );
  const threeDs = read.need(
    "3DS page opened in the payment browser",
    bind,
    isThreeDsPage,
  );
  const close = read.mark("close_browser");
  if (
    events.some(
      (event) => event.host === HOSTS.web && event.path === ORDER_RESULT_PATH,
    )
  )
    read.problems.push("3DS was answered although the browser was closed");
  const list = read.need(
    "App list read after closing the browser",
    close,
    (event) => isList(event) && event.status === 200,
  );
  if (bind && list && list.note.cards !== bind.note.cards)
    read.problems.push("the list changed without a finished 3DS");
  const requery = checkRequery(read, list);
  return finish(read, { bind, threeDs, close, list, requery });
}
function checkLoginReturn(events) {
  const read = reader(events);
  const start = read.need(
    "sign-in started by the App",
    null,
    (event) =>
      event.caller === "app" &&
      event.path === `${API}/auth/oauth/line/start` &&
      event.status === 200,
  );
  const page = read.need(
    "sign-in page opened in the browser",
    start,
    isLoginPage,
  );
  const callback = read.need(
    "App exchanged the returned code",
    page,
    (event) =>
      event.caller === "app" &&
      event.path === `${API}/auth/oauth/line/callback` &&
      event.status === 200,
  );
  const account = read.need(
    "App read the account after signing in",
    callback,
    (event) =>
      event.caller === "app" &&
      event.method === "GET" &&
      event.path === `${API}/me` &&
      event.status === 200,
  );
  return finish(read, { start, page, callback, account });
}
/** Changing to the payment screen always reads the list; staying put does not. */
function checkRunningLinks(events) {
  const read = reader(events);
  const payment = read.mark("open_payment_link");
  const login = read.mark("open_login_link");
  const done = read.mark("links_done");
  if (read.between(payment, done, isList).length > 0)
    read.problems.push("the App read the list, so a link changed the screen");
  return finish(read, { payment, login, done });
}
function checkColdStartSignedOut(events) {
  const read = reader(events);
  const open = read.mark("cold_start");
  const providers = read.need(
    "sign-in options read after the cold start",
    open,
    (event) => event.caller === "app" && event.path === `${API}/auth/providers`,
  );
  if (read.between(open, undefined, isList).length > 0)
    read.problems.push("the payment list was read without a sign-in");
  return finish(read, { open, providers });
}
/** The binding is this scenario's own, so no other scenario can break it. */
function checkColdStartSignedIn(events) {
  const read = reader(events);
  const bind = read.need(
    "card binding that asks for 3DS",
    null,
    (event) => isBind(event) && event.note?.result === "action_required",
  );
  const threeDs = read.need(
    "3DS page opened in the payment browser",
    bind,
    isThreeDsPage,
  );
  const page = read.need(
    "formal return page opened in Safari",
    threeDs,
    (event) => isReturnPage(event) && event.query?.ecpay_3ds === "completed",
  );
  const open = read.mark("cold_start");
  if (page && open && open.seq < page.seq)
    read.problems.push("the App was started before the return page loaded");
  const account = read.need(
    "App read the account after the cold start",
    open,
    (event) =>
      event.caller === "app" &&
      event.method === "GET" &&
      event.path === `${API}/me` &&
      event.status === 200,
  );
  const list = read.need(
    "App list read after the cold start",
    account,
    (event) => isList(event) && event.status === 200,
  );
  if (bind && list && list.note.cards !== bind.note.cards)
    read.problems.push("the list changed without a finished 3DS");
  if (events.filter(isBind).length > 1)
    read.problems.push("the App sent another card binding");
  const requery = checkRequery(read, list);
  return finish(read, { bind, threeDs, page, open, account, list, requery });
}

export function checkScenario(name, events) {
  const scenario = SCENARIOS[name];
  if (!scenario) throw new Error(`unknown scenario: ${name}`);
  const own = events.filter((event) => event.scenario === name);
  const result = scenario.check(own);
  const refused = own.filter((event) => event.caller === "refused");
  for (const event of refused)
    result.problems.push(`unexpected host was used: ${event.host}`);
  return {
    scenario: name,
    acceptance: scenario.acceptance,
    ...result,
    passed: result.passed && refused.length === 0,
  };
}

/* ----------------------------------------------------------------- receipt */

/** The two external checks stay unverified whatever this run shows. */
export function buildReceipt({ build, ui, events }) {
  const scenarios = Object.keys(SCENARIOS).map((name) => {
    const server = checkScenario(name, events);
    const screen = ui[name] ?? "not_run";
    return {
      scenario: name,
      acceptance: server.acceptance,
      screen,
      server: server.passed ? "passed" : "failed",
      problems: server.problems,
      requestSequence: server.sequence,
      passed: screen === "passed" && server.passed,
    };
  });
  return {
    schemaVersion: 1,
    task: TASK_ID,
    parentTask: PARENT_TASK_ID,
    environment: "ios_simulator",
    ...build,
    signing: {
      signed: false,
      appleCertificate: false,
      note: "Ad-hoc simulator signature only; it cannot be installed on a phone.",
    },
    simulated: [
      "passenger API",
      "sign-in provider",
      "ECPay card SDK",
      "3DS page",
    ],
    scenarios,
    observations: {
      coldLoginLinkShowsUnmatchedRoute: events.some(
        (event) =>
          event.caller === "flow" && event.path === "cold_login_link_unmatched",
      ),
    },
    notVerified: {
      physicalDevice: "unverified",
      ecpayStage: "unverified",
    },
    passed: scenarios.every((scenario) => scenario.passed),
  };
}

/* ----------------------------------------------------------------- service */

const escapeHtml = (value) =>
  String(value).replace(
    /[&<>"']/g,
    (character) => `&#${character.charCodeAt(0)};`,
  );
const page = (title, body) => `<!DOCTYPE html>
<html lang="zh-Hant"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>body{font:18px -apple-system,sans-serif;margin:24px}a,button{display:block;width:100%;box-sizing:border-box;margin:24px 0;padding:18px;font-size:20px;text-align:center}</style>
</head><body><h1>${title}</h1>${body}</body></html>`;

/** Same calls the App makes; the credential is opaque and worthless. */
export const CARD_SDK_SCRIPT = `window.ECPay = {
  Language: { zhTW: "zh-TW" },
  initialize: function (serverType, loading, callback) { callback(); },
  addBindingCard: function (token, language, callback) {
    document.getElementById("ECPayPayment").textContent = "模擬刷卡元件（非綠界）";
    callback();
  },
  getBindCardPayToken: function (callback) {
    var suffix = Date.now().toString(36) + Math.random().toString(36).slice(2);
    callback({ RtnCode: 1, BindCardPayToken: "simulated-credential-" + suffix });
  }
};`;

export function createLocalService({
  webPort,
  now = () => new Date(),
  // Below the 5 minutes after which Maestro gives up on a request.
  pageWaitMs = 180_000,
} = {}) {
  const events = [];
  let scenario = "setup";
  let cardAppears = false;
  let cardNumber = 0;
  const cards = [];
  const transactions = new Map();
  const logins = new Map();
  const accessTokens = new Set();
  const refreshTokens = new Set();
  const newId = (prefix) => `${prefix}-${randomBytes(12).toString("hex")}`;

  function record(caller, request, url, host) {
    const query = {};
    // Nothing else from a query is kept: it may hold a code or a state.
    for (const name of ["ecpay_3ds", "binding_session"])
      if (url.searchParams.has(name)) query[name] = url.searchParams.get(name);
    const event = {
      seq: events.length + 1,
      at: now().toISOString(),
      scenario,
      caller,
      method: request.method,
      host,
      path: url.pathname,
      ...(Object.keys(query).length > 0 ? { query } : {}),
      status: null,
    };
    events.push(event);
    return event;
  }
  function addCard() {
    cardNumber += 1;
    cards.push({
      payment_method_id: `sim-card-${scenario}`,
      last4: String(cardNumber).padStart(4, "0"),
      card_type: "模擬卡",
      expiry_month: "12",
      expiry_year: "2099",
      is_default: cards.length === 0,
    });
  }
  function issueSession() {
    const access = newId("sim-access");
    const refresh = newId("sim-refresh");
    accessTokens.add(access);
    refreshTokens.add(refresh);
    return { access_token: access, refresh_token: refresh };
  }

  /** Answers as the passenger API does: snake_case inside a data envelope. */
  function answerApi(request, url, body, event) {
    const ok = (data) => ({ status: 200, body: { data } });
    const fail = (status, code) => ({ status, body: { error: { code } } });
    const route = `${request.method} ${url.pathname}`;
    const bearer = /^Bearer (.+)$/.exec(request.headers.authorization ?? "");
    const signedIn = Boolean(bearer && accessTokens.has(bearer[1]));

    switch (route) {
      case `GET ${API}/auth/providers`:
        return ok({ providers: ["line"] });
      case `POST ${API}/auth/oauth/line/start`: {
        if (body?.redirectUri !== OAUTH_CALLBACK_URI)
          return fail(400, "validation_error");
        const login = {
          transactionId: newId("sim-login"),
          state: newId("sim-state"),
          code: newId("sim-code"),
        };
        logins.set(login.state, login);
        return ok({
          auth_url: `https://${HOSTS.login}/authorize?state=${login.state}`,
          transaction_id: login.transactionId,
          expires_at: new Date(now().getTime() + 600_000).toISOString(),
          state: login.state,
        });
      }
      case `POST ${API}/auth/oauth/line/callback`: {
        const login = logins.get(body?.state);
        logins.delete(body?.state);
        if (
          !login ||
          login.code !== body.code ||
          login.transactionId !== body.transactionId
        )
          return fail(400, "invalid_grant");
        return ok({
          result: "logged_in",
          drts_passenger_id: PASSENGER_ID,
          ...issueSession(),
        });
      }
      case `POST ${API}/auth/refresh`:
        if (!refreshTokens.delete(body?.refreshToken))
          return fail(401, "invalid_grant");
        return ok(issueSession());
      case `POST ${API}/auth/logout`:
        refreshTokens.delete(body?.refreshToken);
        return ok({ success: true });
      case `POST ${ORDER_RESULT_PATH}`: {
        const [id, answer] = String(body?.Data ?? "").split("|");
        const transaction = transactions.get(id);
        if (!transaction || transaction.answered)
          return fail(400, "validation_error");
        transaction.answered = true;
        if (answer !== "complete") return ok({ status: "failed" });
        if (cardAppears) addCard();
        event.note = { cards: cards.length };
        return ok({ status: "completed" });
      }
    }
    if (!signedIn) return fail(401, "unauthorized");
    switch (route) {
      case `GET ${API}/me`:
        return ok({
          account: {
            drts_passenger_id: PASSENGER_ID,
            display_name: "模擬乘客",
            contact_phone_verified: false,
            terms_version: POLICY_VERSION,
            privacy_version: POLICY_VERSION,
            status: "active",
            created_at: "2026-01-01T00:00:00.000Z",
          },
        });
      case `GET ${API}/me/identities`:
        return ok({
          identities: [
            {
              drts_passenger_id: PASSENGER_ID,
              provider: "line",
              subject: "sim-subject",
              identity_id: "sim-identity-1",
            },
          ],
        });
      case `GET ${API}/payment-methods`:
        if (url.searchParams.has("binding_session"))
          return ok({
            provider: "ecpay",
            merchant_token: "simulated-merchant-token",
            token_expire_date: "2099/12/31 23:59:59",
            server_type: "Stage",
            sandbox: true,
          });
        event.note = { cards: cards.length };
        return ok({ methods: cards });
      case `POST ${API}/payment-methods`: {
        if (!String(body?.providerToken ?? "").startsWith("simulated-"))
          return fail(400, "invalid_payment_credential");
        const id = newId("sim-3ds");
        transactions.set(id, { answered: false });
        event.note = { result: "action_required", cards: cards.length };
        return ok({
          status: "action_required",
          next_action_url: `https://${HOSTS.threeDs}/verify?id=${id}`,
        });
      }
    }
    // Booking data is outside this check; the home screen says it is missing.
    return fail(503, "not_provided_by_local_service");
  }

  function send(response, event, status, headers, body) {
    if (event) event.status = status;
    response.writeHead(status, { "Cache-Control": "no-store", ...headers });
    response.end(body);
  }
  const html = { "Content-Type": "text/html; charset=utf-8" };
  const script = { "Content-Type": "text/javascript; charset=utf-8" };
  const json = { "Content-Type": "application/json; charset=utf-8" };

  function handleApi(caller, request, response, url, host) {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      const event = record(caller, request, url, host);
      let body = null;
      try {
        const text = Buffer.concat(chunks).toString("utf8");
        body = text ? JSON.parse(text) : null;
      } catch {
        send(response, event, 400, json, '{"error":{"code":"invalid_json"}}');
        return;
      }
      const answer = answerApi(request, url, body, event);
      send(response, event, answer.status, json, JSON.stringify(answer.body));
    });
  }

  /** As Cloud Run does: TLS ends here and the site's own server answers. */
  function forwardToWeb(request, response, url, host) {
    const event = url.pathname.startsWith("/_next/")
      ? null
      : record("browser", request, url, host);
    const upstream = http.request(
      {
        host: "127.0.0.1",
        port: webPort,
        method: request.method,
        path: request.url,
        headers: { ...request.headers, "x-forwarded-proto": "https" },
      },
      (answer) => {
        if (event) event.status = answer.statusCode;
        response.writeHead(answer.statusCode, answer.rawHeaders);
        answer.pipe(response);
      },
    );
    upstream.on("error", () => {
      if (!response.headersSent)
        send(response, event, 502, html, "passenger web is not running");
      else response.destroy();
    });
    request.pipe(upstream);
  }

  function handlePublic(request, response) {
    const host = String(request.headers.host ?? "").replace(/:\d+$/, "");
    const url = new URL(request.url, `https://${HOSTS.web}`);
    if (host === HOSTS.api)
      return handleApi("app", request, response, url, host);
    if (host === HOSTS.web) return forwardToWeb(request, response, url, host);

    const known = Object.values(HOSTS).includes(host);
    const event = record(known ? "browser" : "refused", request, url, host);
    if (host === HOSTS.jquery)
      return send(response, event, 200, script, "window.jQuery=window.$={};");
    if (host === HOSTS.cardSdk && url.pathname === "/Scripts/sdk-1.0.0.js")
      return send(response, event, 200, script, CARD_SDK_SCRIPT);
    if (host === HOSTS.login && url.pathname === "/authorize") {
      const login = logins.get(url.searchParams.get("state"));
      if (login)
        return send(
          response,
          event,
          200,
          html,
          page(
            "模擬第三方登入",
            `<a href="${OAUTH_CALLBACK_URI}?code=${login.code}&amp;state=${login.state}">以測試帳號登入</a>`,
          ),
        );
    }
    if (host === HOSTS.threeDs && url.pathname === "/verify") {
      const id = url.searchParams.get("id");
      if (transactions.has(id)) {
        // ECPay posts its result to the merchant from the passenger's browser.
        const form = (answer, label) =>
          `<form method="post" action="https://${HOSTS.web}${ORDER_RESULT_PATH}">
<input type="hidden" name="ResultData" value="${escapeHtml(
            JSON.stringify({
              MerchantID: "SIMULATED",
              Data: `${id}|${answer}`,
            }),
          )}"><button type="submit">${label}</button></form>`;
        return send(
          response,
          event,
          200,
          html,
          page(
            "模擬 3DS 驗證（非綠界）",
            form("complete", "完成驗證") + form("cancel", "取消驗證"),
          ),
        );
      }
    }
    return send(response, event, known ? 404 : 421, html, "not available");
  }

  /** The web site's server calls the API here, so the log can tell them apart. */
  function handleUpstream(request, response) {
    const url = new URL(request.url, "http://127.0.0.1");
    handleApi("web", request, response, url, "upstream");
  }

  /** For run-simulator.sh and return-flow.yaml only; loopback, no TLS. */
  function handleControl(request, response) {
    const reply = (status, body) =>
      send(response, null, status, json, JSON.stringify(body));
    const [, action, name] = new URL(
      request.url,
      "http://127.0.0.1",
    ).pathname.split("/");
    request.resume();
    if (action === "health") return reply(200, { ok: true });
    if (action === "events") return reply(200, events);
    if (action === "scenario") {
      scenario = name;
      cardAppears = SCENARIOS[name]?.cardAppears === true;
      return reply(200, { scenario });
    }
    if (action === "mark") {
      const mark = { pathname: name, searchParams: new URLSearchParams() };
      record("flow", request, mark, "control").status = 200;
      return reply(200, { marked: name });
    }
    if (action === "wait" && WAITS[name]) {
      const giveUpAt = Date.now() + pageWaitMs;
      const look = () => {
        if (response.destroyed) return;
        const served = WAITS[name](
          events.filter((event) => event.scenario === scenario),
        );
        if (served || Date.now() >= giveUpAt) reply(200, { served });
        else setTimeout(look, 100);
      };
      return look();
    }
    if (action === "deliver-card") {
      addCard();
      return reply(200, { cards: cards.length });
    }
    if (action === "check" && SCENARIOS[name])
      return reply(200, checkScenario(name, events));
    return reply(404, { error: "unknown control action" });
  }

  return { events, handlePublic, handleUpstream, handleControl };
}

/* --------------------------------------------------------------------- CLI */

function listen(server, port, host) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve(server));
  });
}
async function serve(env) {
  const service = createLocalService({ webPort: Number(env.PAX_IOS_WEB_PORT) });
  const tls = {
    cert: readFileSync(env.PAX_IOS_TLS_CERT),
    key: readFileSync(env.PAX_IOS_TLS_KEY),
  };
  // macOS lets an ordinary user bind port 443 only on the wildcard address.
  await listen(
    https.createServer(tls, service.handlePublic),
    Number(env.PAX_IOS_TLS_PORT ?? 443),
    "::",
  );
  await listen(
    http.createServer(service.handleUpstream),
    Number(env.PAX_IOS_UPSTREAM_PORT),
    "127.0.0.1",
  );
  await listen(
    http.createServer(service.handleControl),
    Number(env.PAX_IOS_CONTROL_PORT),
    "127.0.0.1",
  );
  console.log("local service is ready");
}
function writeReceipt([buildFile, uiFile, eventsFile, receiptFile]) {
  const ui = Object.fromEntries(
    readFileSync(uiFile, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => line.split("\t")),
  );
  const receipt = buildReceipt({
    build: JSON.parse(readFileSync(buildFile, "utf8")),
    ui,
    events: JSON.parse(readFileSync(eventsFile, "utf8")),
  });
  writeFileSync(receiptFile, `${JSON.stringify(receipt, null, 2)}\n`);
  for (const scenario of receipt.scenarios)
    console.log(
      `${scenario.passed ? "PASS" : "FAIL"} ${scenario.scenario} (screen ${scenario.screen}, requests ${scenario.server})${scenario.problems.map((problem) => `\n     ${problem}`).join("")}`,
    );
  if (!receipt.passed) process.exitCode = 1;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const [command, ...rest] = process.argv.slice(2);
  if (command === "serve") await serve(process.env);
  else if (command === "receipt") writeReceipt(rest);
  else if (command === "hosts")
    console.log([...Object.values(HOSTS), ...REFUSED_HOSTS].join("\n"));
  else if (command === "scenarios")
    console.log(Object.keys(SCENARIOS).join("\n"));
  else {
    console.error("usage: local-service.mjs serve|receipt|hosts|scenarios");
    process.exitCode = 2;
  }
}
