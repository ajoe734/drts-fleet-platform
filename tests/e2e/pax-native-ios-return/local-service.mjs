/**
 * Local stand-in for everything outside the passenger App in the iPhone
 * simulator check, and in the Android emulator check beside it: sign-in, the payment method list, the card binding session
 * and a simulated 3DS page. It also records the order of every request.
 *
 * The pages that send the passenger back to the App, after a payment and after
 * a Google sign-in, are NOT made here. Requests for the passenger web site are
 * passed to the built apps/passenger-app-web.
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
export const GOOGLE_TASK_ID =
  "PAX-NATIVE-GOOGLE-REGISTERED-LOGIN-RETURN-20261123-DEV";
export const GOOGLE_PARENT_TASK_ID =
  "PAX-NATIVE-GOOGLE-REGISTERED-LOGIN-RETURN-20261123";
export const ANDROID_TASK_ID =
  "PAX-NATIVE-3DS-RETURN-TO-PAYMENT-METHODS-20261123-DEV-7";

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
/** Opened by the phone's browser. The App itself opens the other names. */
const BROWSER_HOSTS = Object.freeze([HOSTS.web, HOSTS.threeDs, HOSTS.login]);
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
/**
 * Two made-up passengers; the names A and B are only used here and in the log.
 * `cardPrefix` tells their cards apart on the screen.
 */
const PASSENGERS = Object.freeze({
  A: {
    account: "A",
    id: "sim-passenger-1",
    name: "模擬乘客",
    subject: "sim-subject",
    identityId: "sim-identity-1",
    cardPrefix: "sim-card-",
  },
  B: {
    account: "B",
    id: "sim-passenger-2",
    name: "第二位模擬乘客",
    subject: "sim-subject-2",
    identityId: "sim-identity-2",
    cardPrefix: "sim-card-b-",
  },
});
const GOOGLE_PAGE_PATH = "/google/authorize";
const GOOGLE_RETURN_PATH = "/auth/callback/google";
/** A Google web client returns to a registered HTTPS address, never to an App. */
export const GOOGLE_REDIRECT_URI = `https://${HOSTS.web}${GOOGLE_RETURN_PATH}`;
/** Must stay equal to the API's encodeNativePassengerOAuthState (tested). */
export const encodeGoogleState = (rawState) =>
  `drtspassenger.${Buffer.from(OAUTH_CALLBACK_URI).toString("base64url")}.${rawState}`;

/**
 * `cardAppears` decides whether finishing 3DS adds the card to the server's
 * list. The 3DS answer itself always claims success when the passenger finishes.
 *
 * `blockReturnScripts` adds one header to the formal Google return page, so its
 * script cannot open the App and only the page's own link is left. When the
 * script works the page closes at once and that link could never be tapped.
 *
 * `oneCardEach` starts the scenario with one card for each passenger, whatever
 * the scenarios before it left.
 *
 * The last five sign out first: the ones before them share the sign-in of
 * `login_return`.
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
  account_switch_pending: {
    acceptance:
      "3DS 待確認時換帳號，前一位乘客的卡片、待確認狀態與付款返回連結都不影響下一位",
    cardAppears: false,
    oneCardEach: true,
    check: checkAccountSwitchPending,
  },
  pending_dismissed: {
    acceptance:
      "取消 3DS 後重開 App 並關閉待確認狀態，可重新綁卡且清單只多一張卡",
    cardAppears: true,
    oneCardEach: true,
    check: checkPendingDismissed,
  },
  google_login_return: {
    acceptance: "Google 登入經正式 HTTPS 回呼頁自動返回 App 並完成登入",
    check: checkGoogleLoginReturn,
  },
  google_manual_return: {
    acceptance: "回呼頁沒有自動返回時，點頁面上的連結可返回 App 並完成登入",
    blockReturnScripts: true,
    check: checkGoogleManualReturn,
  },
  google_cancelled: {
    acceptance: "在 Google 取消後仍在登入畫面、沒有工作階段且可再次登入",
    check: checkGoogleCancelled,
  },
});

/**
 * Only Android ends an App's process and keeps its place among the recent apps.
 * A link is then handed to that old place, which keeps the link it was first
 * opened with. See tests/e2e/pax-native-android-return/README.md.
 */
export const ANDROID_SCENARIOS = Object.freeze({
  reopened_from_recents: {
    acceptance: "從最近使用清單重開 App 時不沿用舊的付款返回連結",
    after: "cold_start_signed_in",
    check: checkReopenedFromRecents,
  },
  system_ended_payment: {
    acceptance: "Android 結束 App 程序後由付款返回連結直接開到付款方式頁",
    after: "reopened_from_recents",
    check: checkColdStartSignedIn,
  },
  // Signs out first, so it follows the scenarios that share a sign-in.
  system_ended_login: {
    acceptance: "Android 結束 App 程序後由登入返回連結回到登入畫面且可再次登入",
    after: "google_cancelled",
    check: checkSystemEndedLogin,
  },
});
const ALL_SCENARIOS = Object.freeze({ ...SCENARIOS, ...ANDROID_SCENARIOS });

/** In the order they run: Android puts its own ones between the shared ones. */
export function scenariosOf(platform = "ios") {
  const names = Object.keys(SCENARIOS);
  if (platform === "android")
    for (const [name, { after }] of Object.entries(ANDROID_SCENARIOS))
      names.splice(names.indexOf(after) + 1, 0, name);
  return names;
}

/* ------------------------------------------------------------------ checks */

const isList = (event) =>
  event.caller === "app" &&
  event.method === "GET" &&
  event.path === `${API}/payment-methods` &&
  !event.query?.binding_session;
/** Only the home screen asks for fares. It reads the card list as well. */
const isHome = (event) =>
  event.caller === "app" && event.path === `${API}/fares`;
const isBind = (event) =>
  event.caller === "app" &&
  event.method === "POST" &&
  event.path === `${API}/payment-methods`;
const isActionRequiredBind = (event) =>
  isBind(event) &&
  event.status === 200 &&
  event.note?.result === "action_required";
const isPage = (host) => (event) => event.host === host && event.status === 200;
const isThreeDsPage = (event) =>
  isPage(HOSTS.threeDs)(event) && event.path === "/verify";
const isLoginPage = (event) =>
  isPage(HOSTS.login)(event) && event.path === "/authorize";
const isGooglePage = (event) =>
  isPage(HOSTS.login)(event) && event.path === GOOGLE_PAGE_PATH;
const isGoogleReturnPage = (event) =>
  isPage(HOSTS.web)(event) && event.path === GOOGLE_RETURN_PATH;
const isOAuthStep = (provider, step) => (event) =>
  event.caller === "app" &&
  event.path === `${API}/auth/oauth/${provider}/${step}` &&
  event.status === 200;
const isLineStart = isOAuthStep("line", "start");
const isGoogleStart = isOAuthStep("google", "start");
const sameLogin = (event, start) =>
  start.note?.login != null && event.note?.login === start.note.login;
const sameBinding = (event, bind) =>
  bind.note?.binding != null && event.note?.binding === bind.note.binding;
const isReturnPage = (event) =>
  isPage(HOSTS.web)(event) && event.path === RETURN_PAGE_PATH;
const isAccountRead = (event) =>
  event.caller === "app" &&
  event.method === "GET" &&
  event.path === `${API}/me` &&
  event.status === 200;
/** The same request, made with the session of this passenger. */
const as = (account, matches) => (event) =>
  matches(event) && event.note?.account === account;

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
/** After the last `isStart`, or at all when there was none. */
const hasSentAfter = (isStart, isWanted) => (own) =>
  own.slice(own.findLastIndex(isStart) + 1).some(isWanted);
/** A second attempt must not be satisfied by a page from an earlier session. */
const hasSentSinceLast =
  (isStart, isWanted, matchesStart = () => true) =>
  (own) => {
    const startIndex = own.findLastIndex(isStart);
    if (startIndex === -1) return false;
    const start = own[startIndex];
    return own
      .slice(startIndex + 1)
      .some((event) => isWanted(event) && matchesStart(event, start));
  };

/**
 * What the flow waits for through `/wait/<name>` instead of on the screen,
 * judged on the current scenario's own requests. On the hosted Mac the web
 * view's process twice took about 70 seconds to start, both times until a few
 * seconds after Maestro had stopped reading the screen; the App's first start
 * has taken longer than the 90 seconds the screen check allows. See README.md.
 */
const WAITS = Object.freeze({
  login_page: hasSentSinceLast(isLineStart, isLoginPage, sameLogin),
  // Every way to the card form passes a screen that reads the account.
  card_form: hasSentAfter(isAccountRead, isPage(HOSTS.cardSdk)),
  three_ds_page: hasSentSinceLast(
    isActionRequiredBind,
    isThreeDsPage,
    sameBinding,
  ),
  return_page: hasSentAfter(isBind, isReturnPage),
  google_page: hasSentSinceLast(isGoogleStart, isGooglePage, sameLogin),
  google_return_page: hasSentSinceLast(
    isGoogleStart,
    isGoogleReturnPage,
    sameLogin,
  ),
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
      return this.markAfter(label, null);
    },
    markAfter(label, after) {
      return this.need(
        `flow marker ${label}`,
        after,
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
function readReturn(read, after, { returnStatus, newCards }) {
  const bind = read.need(
    "card binding that asks for 3DS",
    after,
    isActionRequiredBind,
  );
  const threeDs = read.need(
    "3DS page opened in the payment browser",
    bind,
    (event) => isThreeDsPage(event) && sameBinding(event, bind),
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
  const tap = read.markAfter("return_tap", after);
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
  return { bind, threeDs, answer, page, tap, list };
}
function checkReturn(events, expected) {
  const read = reader(events);
  const found = readReturn(read, null, expected);
  return finish(read, {
    ...found,
    ...(expected.newCards === 0
      ? { requery: checkRequery(read, found.list) }
      : {}),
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
    isActionRequiredBind,
  );
  const threeDs = read.need(
    "3DS page opened in the payment browser",
    bind,
    (event) => isThreeDsPage(event) && sameBinding(event, bind),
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
/** The four requests of one LINE sign-in; `account` says whose it must be. */
function readLineSignIn(read, after, account) {
  const whose = (what) => (account ? `${what} as ${account}` : what);
  const own = (matches) => (account ? as(account, matches) : matches);
  const start = read.need("sign-in started by the App", after, isLineStart);
  const forThisLogin = (matches) => (event) =>
    matches(event) && sameLogin(event, start);
  const page = read.need(
    "sign-in page opened in the browser",
    start,
    forThisLogin(isLoginPage),
  );
  const callback = read.need(
    whose("App exchanged the returned code"),
    page,
    forThisLogin(own(isOAuthStep("line", "callback"))),
  );
  const accountRead = read.need(
    whose("App read the account after signing in"),
    callback,
    forThisLogin(own(isAccountRead)),
  );
  return { start, page, callback, account: accountRead };
}
function checkLoginReturn(events) {
  const read = reader(events);
  return finish(read, readLineSignIn(read, null));
}
/**
 * A leaves a 3DS check unconfirmed and signs out, B signs in on the same phone,
 * opens A's return link in the running App and again to start it, and then A
 * comes back. Both have one card from the start, so B's own card would confirm
 * a check of A that is still there; the screen checks look for that success.
 */
function checkAccountSwitchPending(events) {
  const read = reader(events);
  const signedOut = read.mark("signed_out");
  const first = readLineSignIn(read, signedOut, "A");
  const cancelled = readReturn(read, first.account, {
    returnStatus: "failed",
    newCards: 0,
  });
  const signOut = (account, after) =>
    read.need(
      `sign-out of ${account} in the App`,
      after,
      as(
        account,
        (event) =>
          event.caller === "app" &&
          event.path === `${API}/auth/logout` &&
          event.status === 200,
      ),
    );
  const listOf = (account, what, after) =>
    read.need(`${account}'s card list ${what}`, after, as(account, isList));

  const leaves = signOut("A", cancelled.list);
  const second = readLineSignIn(read, leaves, "B");
  const opened = read.markAfter("b_payment_screen", second.account);
  const list = listOf("B", "on the payment screen", opened);
  const form = read.need(
    "card form opened as B",
    list,
    as(
      "B",
      (event) =>
        event.path === `${API}/payment-methods` &&
        Boolean(event.query?.binding_session) &&
        event.status === 200,
    ),
  );
  const link = read.markAfter("old_link_opened", form);
  const listAfterLink = listOf("B", "after A's old return link", link);
  const started = readColdStart(read, listAfterLink, "B");
  const openedAgain = read.markAfter("b_payment_screen_again", started.seen);
  const listAgain = listOf("B", "after that link started the App", openedAgain);
  const leavesAgain = signOut("B", listAgain);

  const third = readLineSignIn(read, leavesAgain, "A");
  const back = read.markAfter("a_payment_screen", third.account);
  const listOfA = listOf("A", "after coming back", back);

  for (const [account, other, from, to] of [
    ["A", "B", first.callback, leaves],
    ["B", "A", second.callback, leavesAgain],
    ["A", "B", third.callback, { seq: Infinity }],
  ])
    if (
      to &&
      read.between(
        from,
        to,
        as(other, () => true),
      ).length > 0
    )
      read.problems.push(
        `the App used ${other}'s session while ${account} was signed in`,
      );
  if (events.some((event) => isList(event) && (event.note?.cards ?? 1) !== 1))
    read.problems.push(
      "a card list did not hold exactly the passenger's own card",
    );
  if (events.some((event) => isBind(event) && event.note?.account !== "A"))
    read.problems.push("a card binding was sent that was not A's own");
  else checkBindings(read, events, 1);
  return finish(read, {
    signedOut,
    ...first,
    ...named("cancelled", cancelled),
    signOutA: leaves,
    ...named("b", second),
    paymentB: opened,
    listB: list,
    formB: form,
    oldLink: link,
    listAfterLink,
    ...named("bLink", started),
    paymentBAgain: openedAgain,
    listBAgain: listAgain,
    signOutB: leavesAgain,
    ...named("a", third),
    paymentA: back,
    listA: listOfA,
  });
}
/** Cancel 3DS, open the App again, close the unconfirmed check, bind again. */
function checkPendingDismissed(events) {
  const read = reader(events);
  const signedOut = read.mark("signed_out");
  const signIn = readLineSignIn(read, signedOut, "A");
  const cancelled = readReturn(read, signIn.account, {
    returnStatus: "failed",
    newCards: 0,
  });
  const started = readColdStart(read, cancelled.list, "A");
  const list = read.need(
    "App list read on the payment screen after it was opened again",
    started.seen,
    as("A", isList),
  );
  const dismissed = read.markAfter("dismiss_pending", list);
  const bound = readReturn(read, dismissed, {
    returnStatus: "completed",
    newCards: 1,
  });
  if (
    cancelled.bind &&
    bound.bind &&
    cancelled.bind.note.cards !== bound.bind.note.cards
  )
    read.problems.push("the list changed between the two card bindings");
  checkBindings(read, events, 2);
  return finish(read, {
    signedOut,
    ...signIn,
    ...named("cancelled", cancelled),
    ...started,
    listAgain: list,
    dismissed,
    ...named("bound", bound),
  });
}
/** Steps that occur more than once in a scenario, under names of their own. */
const named = (prefix, steps) =>
  Object.fromEntries(
    Object.entries(steps).map(([name, event]) => [
      `${prefix}${name[0].toUpperCase()}${name.slice(1)}`,
      event,
    ]),
  );
/**
 * The account is read before the flow leaves the first screen, so a read by the
 * account screen of an App that never ended does not count as a start.
 */
function readColdStart(read, after, account) {
  const open = read.markAfter("cold_start", after);
  const restored = read.need(
    "App read the account after it was opened again",
    open,
    as(account, isAccountRead),
  );
  const seen = read.markAfter("cold_start_seen", restored);
  return { open, restored, seen };
}
function checkBindings(read, events, expected) {
  const sent = events.filter(isBind).length;
  if (sent > expected)
    read.problems.push(
      `the App sent ${sent} card bindings, expected ${expected}`,
    );
}
/** The link belongs to a sign-in that ended with the App's process. */
function checkSystemEndedLogin(events) {
  const read = reader(events);
  const start = read.need(
    "sign-in started before the App ended",
    null,
    isLineStart,
  );
  const page = read.need(
    "sign-in page opened in the browser before the App ended",
    start,
    (event) => isLoginPage(event) && sameLogin(event, start),
  );
  const open = read.mark("cold_start");
  if (page && open && open.seq < page.seq)
    read.problems.push("the App was started before the sign-in page loaded");
  const providers = read.need(
    "sign-in options read after the cold start",
    open,
    (event) => event.caller === "app" && event.path === `${API}/auth/providers`,
  );
  const again = readLineSignIn(read, providers);
  const usesSession = (event) =>
    event.caller === "app" &&
    (isList(event) ||
      isHome(event) ||
      [`${API}/me`, `${API}/auth/oauth/line/callback`].includes(event.path));
  if (read.between(open, again.start, usesSession).length > 0)
    read.problems.push("the old sign-in link gave the App a session");
  return finish(read, {
    start,
    page,
    open,
    providers,
    startAgain: again.start,
    pageAgain: again.page,
    callback: again.callback,
    account: again.account,
  });
}
/** The five requests of one Google sign-in, all of the same transaction. */
function readGoogleSignIn(read, after) {
  const start = read.need(
    "Google sign-in started by the App",
    after,
    isGoogleStart,
  );
  const next = (what, before, matches) =>
    read.need(
      what,
      before,
      (event) => matches(event) && event.note?.login === start.note.login,
    );
  const page = next(
    "simulated Google page opened in the browser",
    start,
    isGooglePage,
  );
  const returnPage = next(
    "formal /auth/callback/google page with a code",
    page,
    (event) => isGoogleReturnPage(event) && event.note.result === "code",
  );
  const exchange = next(
    "App exchanged the returned code",
    returnPage,
    (event) =>
      event.caller === "app" &&
      event.path === `${API}/auth/oauth/google/callback` &&
      event.status === 200,
  );
  const account = next(
    "App read the account after signing in",
    exchange,
    (event) =>
      event.caller === "app" &&
      event.method === "GET" &&
      event.path === `${API}/me` &&
      event.status === 200,
  );
  return { start, page, returnPage, exchange, account };
}
const isReturnLinkTap = (event) =>
  event.caller === "flow" && event.path === "google_return_tap";

/** Nothing was tapped on the formal page, so its script opened the App. */
function checkGoogleLoginReturn(events) {
  const read = reader(events);
  const signedOut = read.mark("google_signed_out");
  const signIn = readGoogleSignIn(read, signedOut);
  if (events.some(isReturnLinkTap))
    read.problems.push("the link was tapped, so the return was not automatic");
  return finish(read, { signedOut, ...signIn });
}
/** The page's script was blocked, so the link the passenger tapped did it. */
function checkGoogleManualReturn(events) {
  const read = reader(events);
  const signedOut = read.mark("google_signed_out");
  const signIn = readGoogleSignIn(read, signedOut);
  const tap = read.mark("google_return_tap");
  const { returnPage, exchange } = signIn;
  if (returnPage && returnPage.note.scripts !== "blocked")
    read.problems.push("the return page could still open the App by itself");
  if (returnPage && tap && tap.seq < returnPage.seq)
    read.problems.push("the link was tapped before the return page loaded");
  if (exchange && tap && exchange.seq < tap.seq)
    read.problems.push("the App signed in before the link was tapped");
  return finish(read, { signedOut, ...signIn, tap });
}
function checkGoogleCancelled(events) {
  const read = reader(events);
  const signedOut = read.mark("google_signed_out");
  const start = read.need(
    "Google sign-in started by the App",
    signedOut,
    isGoogleStart,
  );
  const page = read.need(
    "simulated Google page opened in the browser",
    start,
    (event) => isGooglePage(event) && event.note.login === start.note.login,
  );
  const returnPage = read.need(
    "formal /auth/callback/google page with access_denied",
    page,
    (event) =>
      isGoogleReturnPage(event) &&
      event.note.result === "access_denied" &&
      event.note.login === start.note.login,
  );
  const shown = read.mark("google_cancel_shown");
  if (returnPage && shown && shown.seq < returnPage.seq)
    read.problems.push("the sign-in screen was read before the cancellation");
  const usesSession = (event) =>
    event.caller === "app" &&
    [
      `${API}/auth/oauth/google/callback`,
      `${API}/auth/refresh`,
      `${API}/me`,
    ].includes(event.path);
  if (shown && read.between(signedOut, shown, usesSession).length > 0)
    read.problems.push("the App asked for a session after the cancellation");
  const again = readGoogleSignIn(read, shown);
  return finish(read, {
    signedOut,
    start,
    page,
    returnPage,
    shown,
    startAgain: again.start,
    pageAgain: again.page,
    returnPageAgain: again.returnPage,
    exchange: again.exchange,
    account: again.account,
  });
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
    isActionRequiredBind,
  );
  const threeDs = read.need(
    "3DS page opened in the payment browser",
    bind,
    (event) => isThreeDsPage(event) && sameBinding(event, bind),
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
  if (read.between(open, requery, isHome).length > 0)
    read.problems.push("the App opened the home screen, not the payment one");
  return finish(read, { bind, threeDs, page, open, account, list, requery });
}
/**
 * The first cold start is by the link, so that link is the one Android keeps.
 * The second one is by the passenger, from the recent apps.
 */
function checkReopenedFromRecents(events) {
  const read = reader(events);
  const bind = read.need(
    "card binding that asks for 3DS",
    null,
    (event) => isBind(event) && event.note?.result === "action_required",
  );
  const page = read.need(
    "formal return page opened in the browser",
    bind,
    (event) => isReturnPage(event) && event.query?.ecpay_3ds === "completed",
  );
  const open = read.mark("cold_start");
  if (page && open && open.seq < page.seq)
    read.problems.push("the App was started before the return page loaded");
  const list = read.need(
    "App list read after the cold start",
    open,
    (event) => isList(event) && event.status === 200,
  );
  const reopen = read.mark("reopened");
  if (read.between(open, reopen, isHome).length > 0)
    read.problems.push("the link did not open the payment screen first");
  const home = read.need(
    "home screen after opening the App from the recent apps",
    reopen,
    isHome,
  );
  const ask = read.mark("open_payment_screen");
  if (home && ask && ask.seq < home.seq)
    read.problems.push("the passenger left before the home screen opened");
  const listAgain = read.need(
    "App list read on the payment screen the passenger opened",
    ask,
    (event) => isList(event) && event.status === 200,
  );
  if (bind && listAgain && listAgain.note.cards !== bind.note.cards)
    read.problems.push("the list changed without a finished 3DS");
  if (events.filter(isBind).length > 1)
    read.problems.push("the App sent another card binding");
  return finish(read, {
    bind,
    page,
    open,
    list,
    reopen,
    home,
    ask,
    listAgain,
  });
}

export function checkScenario(name, events) {
  const scenario = ALL_SCENARIOS[name];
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

/**
 * How the formal page brought the passenger back. Each way is read only from its
 * own scenario, so a tapped link never counts as an automatic return.
 */
function readGoogleReturn(name, events, byTap) {
  const { sequence } = checkScenario(name, events);
  if (sequence.returnPage === null) return "not_tested";
  if (sequence.exchange === null) return "did_not_return";
  const tapped = events.some(
    (event) =>
      event.scenario === name &&
      isReturnLinkTap(event) &&
      event.seq < sequence.exchange,
  );
  if (tapped === byTap) return "returned";
  return byTap ? "not_tested" : "did_not_return";
}

/**
 * What the receipt says differs between the two, and Android has scenarios of
 * its own; the shared ones and their checks are the same.
 */
const PLATFORMS = Object.freeze({
  ios: {
    task: TASK_ID,
    googleTask: GOOGLE_TASK_ID,
    environment: "ios_simulator",
    signing: {
      signed: false,
      appleCertificate: false,
      note: "Ad-hoc simulator signature only; it cannot be installed on a phone.",
    },
  },
  android: {
    task: ANDROID_TASK_ID,
    googleTask: ANDROID_TASK_ID,
    environment: "android_emulator",
    signing: {
      releaseKey: false,
      googlePlay: false,
      note: "Signed with the public debug key of Expo's project template, which Google Play refuses.",
    },
  },
});
const wasMarked = (events, label) =>
  events.some((event) => event.caller === "flow" && event.path === label);

/** The external checks stay unverified whatever this run shows. */
export function buildReceipt({ build, ui, events, platform = "ios" }) {
  const phone = PLATFORMS[platform];
  if (!phone) throw new Error(`unknown platform: ${platform}`);
  const scenarios = scenariosOf(platform).map((name) => {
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
    task: phone.task,
    parentTask: PARENT_TASK_ID,
    environment: phone.environment,
    ...build,
    signing: phone.signing,
    simulated: [
      "passenger API",
      "LINE sign-in",
      "Google sign-in",
      "ECPay card SDK",
      "3DS page",
    ],
    scenarios,
    google: {
      task: phone.googleTask,
      parentTask: GOOGLE_PARENT_TASK_ID,
      automaticReturn: readGoogleReturn("google_login_return", events, false),
      returnByLink: readGoogleReturn("google_manual_return", events, true),
      note: "returnByLink: the local service blocked the page's scripts with one added header; page and link come from the production build.",
    },
    observations: {
      coldLoginLinkShowsUnmatchedRoute: wasMarked(
        events,
        "cold_login_link_unmatched",
      ),
    },
    notVerified: {
      physicalDevice: "unverified",
      releaseSigning: "unverified",
      ecpayStage: "unverified",
      googleRegistration: "unverified",
      production: "unverified",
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
  const passengers = Object.fromEntries(
    Object.entries(PASSENGERS).map(([account, passenger]) => [
      account,
      { ...passenger, cards: [] },
    ]),
  );
  // 3DS page to the passenger who was sent there.
  const transactions = new Map();
  const logins = new Map();
  // Token to the sign-in it came from, which knows its passenger.
  const accessTokens = new Map();
  const refreshTokens = new Map();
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
  function addCard({ cards, cardPrefix }, label = scenario) {
    cardNumber += 1;
    cards.push({
      payment_method_id: `${cardPrefix}${label}`,
      last4: String(cardNumber).padStart(4, "0"),
      card_type: "模擬卡",
      expiry_month: "12",
      expiry_year: "2099",
      is_default: cards.length === 0,
    });
  }
  function issueSession(login) {
    const access = newId("sim-access");
    const refresh = newId("sim-refresh");
    accessTokens.set(access, login);
    refreshTokens.set(refresh, login);
    return { access_token: access, refresh_token: refresh };
  }

  /** One transaction per sign-in; any attempt uses it up, as in the API. */
  function answerOAuth(provider, step, body, event) {
    const fail = (status, code) => ({ status, body: { error: { code } } });
    if (step === "start") {
      if (
        body?.provider !== provider ||
        body.redirectUri !== OAUTH_CALLBACK_URI
      )
        return fail(400, "validation_error");
      const rawState = newId("sim-state");
      const login = {
        number: logins.size + 1,
        provider,
        transactionId: newId("sim-login"),
        state: provider === "google" ? encodeGoogleState(rawState) : rawState,
        code: newId("sim-code"),
        // Only the simulated LINE page offers this one.
        secondCode: newId("sim-code"),
        passenger: passengers.A,
        used: false,
      };
      logins.set(login.state, login);
      event.note = { login: login.number };
      const query = new URLSearchParams({ state: login.state });
      if (provider === "google") query.set("redirect_uri", GOOGLE_REDIRECT_URI);
      return {
        status: 200,
        body: {
          data: {
            auth_url: `https://${HOSTS.login}${provider === "google" ? GOOGLE_PAGE_PATH : "/authorize"}?${query}`,
            transaction_id: login.transactionId,
            expires_at: new Date(now().getTime() + 600_000).toISOString(),
            state: login.state,
          },
        },
      };
    }
    const login = [...logins.values()].find(
      (one) => one.transactionId === body?.transactionId,
    );
    if (!login || login.used) return fail(401, "invalid_grant");
    login.used = true;
    event.note = { login: login.number };
    const second = provider === "line" && body.code === login.secondCode;
    if (
      login.provider !== provider ||
      body.provider !== provider ||
      login.state !== body.state ||
      (login.code !== body.code && !second)
    )
      return fail(401, "invalid_grant");
    if (second) login.passenger = passengers.B;
    event.note.account = login.passenger.account;
    return {
      status: 200,
      body: {
        data: {
          result: "logged_in",
          drts_passenger_id: login.passenger.id,
          ...issueSession(login),
        },
      },
    };
  }

  /** Answers as the passenger API does: snake_case inside a data envelope. */
  function answerApi(request, url, body, event) {
    const ok = (data) => ({ status: 200, body: { data } });
    const fail = (status, code) => ({ status, body: { error: { code } } });
    const route = `${request.method} ${url.pathname}`;
    const bearer = /^Bearer (.+)$/.exec(request.headers.authorization ?? "");
    const session = bearer ? accessTokens.get(bearer[1]) : undefined;
    const oauth =
      /^POST .+\/auth\/oauth\/(google|line)\/(start|callback)$/.exec(route);
    if (oauth) return answerOAuth(oauth[1], oauth[2], body, event);

    switch (route) {
      case `GET ${API}/auth/providers`:
        return ok({ providers: ["google", "line"] });
      case `POST ${API}/auth/refresh`: {
        const login = refreshTokens.get(body?.refreshToken);
        if (!refreshTokens.delete(body?.refreshToken))
          return fail(401, "invalid_grant");
        event.note = { account: login.passenger.account };
        return ok(issueSession(login));
      }
      case `POST ${API}/auth/logout`: {
        const login = refreshTokens.get(body?.refreshToken);
        if (login) event.note = { account: login.passenger.account };
        refreshTokens.delete(body?.refreshToken);
        return ok({ success: true });
      }
      case `POST ${ORDER_RESULT_PATH}`: {
        const [id, answer] = String(body?.Data ?? "").split("|");
        const transaction = transactions.get(id);
        if (!transaction || transaction.answered)
          return fail(400, "validation_error");
        transaction.answered = true;
        if (answer !== "complete") return ok({ status: "failed" });
        const { passenger } = transaction;
        if (cardAppears) addCard(passenger);
        event.note = {
          account: passenger.account,
          cards: passenger.cards.length,
        };
        return ok({ status: "completed" });
      }
    }
    if (!session) return fail(401, "unauthorized");
    const { passenger } = session;
    const { account, cards } = passenger;
    event.note = { account };
    switch (route) {
      case `GET ${API}/me`:
        event.note = { login: session.number, account };
        return ok({
          account: {
            drts_passenger_id: passenger.id,
            display_name: passenger.name,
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
              drts_passenger_id: passenger.id,
              provider: session.provider,
              subject: passenger.subject,
              identity_id: passenger.identityId,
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
        event.note = { account, cards: cards.length };
        return ok({ methods: cards });
      case `POST ${API}/payment-methods`: {
        if (!String(body?.providerToken ?? "").startsWith("simulated-"))
          return fail(400, "invalid_payment_credential");
        const id = newId("sim-3ds");
        const binding = transactions.size + 1;
        transactions.set(id, { number: binding, answered: false, passenger });
        event.note = {
          account,
          result: "action_required",
          cards: cards.length,
          binding,
        };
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
    let blockScripts = false;
    if (event && url.pathname === GOOGLE_RETURN_PATH) {
      const query = url.searchParams;
      blockScripts = SCENARIOS[scenario]?.blockReturnScripts === true;
      event.note = {
        login: logins.get(query.get("state"))?.number ?? null,
        result:
          query.get("error") === "access_denied"
            ? "access_denied"
            : query.has("code")
              ? "code"
              : "other",
        scripts: blockScripts ? "blocked" : "allowed",
      };
    }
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
        // A second policy can only take away; the site's own stays in force.
        response.writeHead(answer.statusCode, [
          ...answer.rawHeaders,
          ...(blockScripts
            ? ["Content-Security-Policy", "script-src 'none'"]
            : []),
        ]);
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
    if (host === HOSTS.login && url.pathname === GOOGLE_PAGE_PATH) {
      const login = logins.get(url.searchParams.get("state"));
      const redirectUri = url.searchParams.get("redirect_uri");
      // Google shows this to the passenger instead of returning anywhere.
      if (login?.provider !== "google" || redirectUri !== GOOGLE_REDIRECT_URI)
        return send(response, event, 400, html, "redirect_uri_mismatch");
      event.note = { login: login.number };
      const answer = (result, label) =>
        `<a href="${escapeHtml(`${redirectUri}?${new URLSearchParams({ ...result, state: login.state })}`)}">${label}</a>`;
      return send(
        response,
        event,
        200,
        html,
        page(
          "模擬 Google 登入（非 Google）",
          answer({ code: login.code }, "以測試帳號登入") +
            answer({ error: "access_denied" }, "取消登入"),
        ),
      );
    }
    if (host === HOSTS.login && url.pathname === "/authorize") {
      const login = logins.get(url.searchParams.get("state"));
      if (login?.provider === "line") {
        event.note = { login: login.number };
        return send(
          response,
          event,
          200,
          html,
          page(
            "模擬第三方登入",
            [
              [login.code, "以測試帳號登入"],
              [login.secondCode, "以第二位乘客登入"],
            ]
              .map(
                ([code, label]) =>
                  `<a href="${OAUTH_CALLBACK_URI}?code=${code}&amp;state=${login.state}">${label}</a>`,
              )
              .join(""),
          ),
        );
      }
    }
    if (host === HOSTS.threeDs && url.pathname === "/verify") {
      const id = url.searchParams.get("id");
      const transaction = transactions.get(id);
      if (transaction) {
        event.note = {
          account: transaction.passenger.account,
          binding: transaction.number,
        };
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

  /** For the two run scripts and flows only; loopback, no TLS. */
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
      if (SCENARIOS[name]?.oneCardEach)
        for (const passenger of Object.values(passengers)) {
          passenger.cards.length = 0;
          addCard(passenger, "own");
        }
      return reply(200, { scenario });
    }
    if (action === "mark") {
      const mark = { pathname: name, searchParams: new URLSearchParams() };
      record("flow", request, mark, "control").status = 200;
      return reply(200, { marked: name });
    }
    if (action === "served" && WAITS[name]) {
      const served = WAITS[name](
        events.filter((event) => event.scenario === scenario),
      );
      return reply(200, { served });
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
    // For the passenger whose 3DS was answered without a card: always A.
    if (action === "deliver-card") {
      addCard(passengers.A);
      return reply(200, { cards: passengers.A.cards.length });
    }
    if (action === "check" && ALL_SCENARIOS[name])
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
  const publicServer = https.createServer(tls, service.handlePublic);
  // Android: the App and the browser trust different CAs. See its README.
  if (env.PAX_IOS_TLS_BROWSER_CERT)
    for (const host of BROWSER_HOSTS)
      publicServer.addContext(host, {
        cert: readFileSync(env.PAX_IOS_TLS_BROWSER_CERT),
        key: readFileSync(env.PAX_IOS_TLS_BROWSER_KEY),
      });
  // macOS lets an ordinary user bind port 443 only on the wildcard address.
  await listen(publicServer, Number(env.PAX_IOS_TLS_PORT ?? 443), "::");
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
function writeReceipt([buildFile, uiFile, eventsFile, receiptFile, platform]) {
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
    platform,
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
    console.log(scenariosOf(rest[0]).join("\n"));
  else {
    console.error(
      "usage: local-service.mjs serve|receipt|hosts|scenarios [android]",
    );
    process.exitCode = 2;
  }
}
