# Payment and sign-in returns to the passenger App in an iPhone simulator

Builds the real passenger App for an iPhone simulator, opens its payment and sign-in browser, and checks where the App
lands and what it asks the server for afterwards.

| Part           | Task                                                      | Parent, which owns the outside checks                                                             |
| -------------- | --------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| Payment        | `PAX-NATIVE-3DS-RETURN-TO-PAYMENT-METHODS-20261123-DEV-5` | `PAX-NATIVE-3DS-RETURN-TO-PAYMENT-METHODS-20261123`: ECPay Stage, phone                           |
| Google sign-in | `PAX-NATIVE-GOOGLE-REGISTERED-LOGIN-RETURN-20261123-DEV`  | `PAX-NATIVE-GOOGLE-REGISTERED-LOGIN-RETURN-20261123`: Google's registration, production and phone |

`PAX-NATIVE-3DS-RETURN-TO-PAYMENT-METHODS-20261123-DEV-8` added the two scenarios about an unconfirmed 3DS check, on both
platforms: `account_switch_pending` and `pending_dismissed`.

**A pass proves none of these: a phone, release signing, ECPay Stage, Google's own registration, production.** The
receipt always lists all five as `unverified`.

| File                | Purpose                                                                                       |
| ------------------- | --------------------------------------------------------------------------------------------- |
| `run-simulator.sh`  | Certificate, host names, builds, simulator, scenarios, clean-up                               |
| `local-service.mjs` | Sign-in, card list, binding session, simulated Google and 3DS pages, log, checks, receipt     |
| `return-flow.yaml`  | What the passenger taps and must see (Maestro)                                                |
| Workflow            | `.github/workflows/passenger-ios-return-simulator.yml`, on pull requests that touch this path |
| Offline tests       | `tests/unit/pax-native-ios-return-20261224/local-service.test.ts`                             |

## What is real

| Part                                                             | Here                                             |
| ---------------------------------------------------------------- | ------------------------------------------------ |
| Passenger App, its `app.config.ts`, plugins, `configured` mode   | real, Release build                              |
| iOS payment and sign-in browser (`ASWebAuthenticationSession`)   | real, in the simulator                           |
| Keychain and links                                               | real, in the simulator                           |
| 3DS return route and payment methods page of `passenger-app-web` | real production build                            |
| `/auth/callback/google` page of `passenger-app-web`              | real production build                            |
| HTTPS check in the App and in iOS                                | real; the simulator trusts a CA made for the run |
| Passenger API, LINE, Google, ECPay card script, 3DS page         | simulated by `local-service.mjs`                 |
| State sent to Google, and Google's return address                | simulated; tests compare both with the API's own |

The App always loads its card form from ECPay's and jQuery's own addresses. `run-simulator.sh` points those names, and
every other ECPay host the product knows, at the runner itself, and stops before building the App if one resolves
anywhere else. A request to a payment host that must stay unused fails the scenario.

The build has no Apple certificate, team or profile. It carries only the simulator's ad-hoc signature: with signing
switched off completely, iOS gives the App no Keychain and it cannot sign in.

## Scenarios

Each needs both the screen (Maestro) and the request order (`checkScenario`) to pass.

| Scenario                 | Screen                                                           | Requests                                                                                                      |
| ------------------------ | ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `cold_start_signed_out`  | Return link starts the App: sign-in screen, no "Unmatched Route" | No card list read                                                                                             |
| `login_return`           | Sign-in link returns to the booking home, not the payment screen | Code exchanged, account read                                                                                  |
| `running_links`          | Payment and sign-in links leave the open home screen as it is    | No card list read after either link                                                                           |
| `completed_without_card` | Return claims `completed`: still unconfirmed, no success message | Browser opened, 3DS answered, formal page, tap, then a new list read with no new card; asked again, no change |
| `completed`              | Payment screen shows the new card                                | Same order; the new list read has one more card                                                               |
| `cancelled_3ds`          | Still unconfirmed, can ask again                                 | Return page says `failed`; list read after the return and again on request                                    |
| `closed_browser`         | Closed by hand: still unconfirmed, can ask again                 | 3DS never answered; list read after closing and again on request                                              |
| `cold_start_signed_in`   | App ended in 3DS; link in Safari starts it; no "Unmatched Route" | Its own binding and 3DS page, then account and list read after the start; no second binding                   |
| `account_switch_pending` | See "Another passenger on the same phone"                        | The same section                                                                                              |
| `pending_dismissed`      | See "Closing an unconfirmed check"                               | The same section                                                                                              |
| `google_login_return`    | Nothing tapped after Google's page; booking home                 | Five of one sign-in in order: started, Google's page, formal return page, code exchanged, account read        |
| `google_manual_return`   | Return page stays; its link is tapped; booking home              | The same five; the code is exchanged only after the tap                                                       |
| `google_cancelled`       | Cancelled at Google: sign-in screen with a message; then home    | Return page says `access_denied`; no session asked for; then the same five in a new sign-in                   |

After `completed_without_card`, the server adds the card and the App must then show success, so the "no success" checks
cannot pass just because the screen never shows it.

The payment scenarios up to `cold_start_signed_in` share only the sign-in: `login_return` signs in and they stay signed
in. Each 3DS scenario makes its own binding, so a failure in one does not carry over to the next. The five scenarios after
them each sign out first with the App's own button and then sign in, so none of them depends on another.

### Two passengers

The simulated LINE page has a button for each of two made-up passengers: A (`以測試帳號登入`, used by every scenario) and
B (`以第二位乘客登入`). Sessions and card lists belong to one passenger, and so does a 3DS page: the card goes to the
passenger who was sent there. `requests.json` says `A` or `B` for each request that carries a session.

The next two scenarios start with exactly one card for each passenger, whatever came before.

### Another passenger on the same phone

`account_switch_pending`, on one phone and in this order:

1. A signs in, binds a card and cancels 3DS. The payment screen says the result is unconfirmed.
2. A signs out with the App's button and B signs in. B sees only B's card and no unconfirmed check. The card form opens
   and can be sent; the flow goes back without sending it.
3. B opens A's return link, first with the App open and then to start it. Neither shows a success, A's card or A's check.
   After the start the App may open home or payment methods, since a used link opens home and only Android tells the App
   that A has used this one. The payment screen is then opened and checked in both cases.
4. B signs out and A signs in again: only A's card, no success.

If A's check reached B, the App would take B's own card for the new one and say `付款方式已依伺服器結果更新。`. That is why
B has a card from the start: such a mistake shows on the screen.

The scenario also fails when any request uses the session of the passenger who is not signed in, when a list has more
than that passenger's one card, and when a binding is sent as B, accepted or not.

### Closing an unconfirmed check

`pending_dismissed`: A cancels 3DS and the App is ended and opened again. Payment methods then shows the unconfirmed
check, and cards can be neither added nor removed. After `關閉待確認狀態` both work again. A binds once more, finishes 3DS,
and the list has exactly one more card. More than these two bindings, or a list that changed in between, fails.

### Google sign-in: automatic return and the link

LINE returns straight to the App. Google returns to the passenger web site's `/auth/callback/google`, whose script opens
the App at once (`window.location.assign`); the page also has a link for when that does not happen. The receipt lists the
two apart, each from its own scenario:

- `google.automaticReturn` (`google_login_return`): nothing is tapped on that page. If the App does not come back, the
  scenario fails and this says `did_not_return`; it does not try the link. `google_cancelled` needs the automatic return
  too.
- `google.returnByLink` (`google_manual_return`): when the script works, the browser closes at once and the link cannot
  be tapped. So in this scenario alone the local service adds one header, `Content-Security-Policy: script-src 'none'`,
  to that page. The page and its link stay exactly as the production build sends them. The link is at the end of the
  page; `google_manual_return_page.png` shows the page before the flow scrolls to it.

The simulated Google accepts only the registered HTTPS address and answers anything else with `redirect_uri_mismatch`,
as Google does. The code is exchanged only with the state and transaction it was issued for, and only once.

### Waiting for a web page

While a web page loads, the flow asks `local-service.mjs` (`/wait/<page>`, up to 3 minutes) and does not read the
screen. Afterwards it checks the screen as before; a page that never comes still fails. Where a scenario opens the same
page twice, the page of the first time does not count.

In run 51539028437 the card form's web view (WebKit's WebContent process) needed 68 and 70 seconds to start in two of
four scenarios, and about 0.2 seconds in the others. Both long starts ended 3 to 6 seconds after Maestro had given up
and stopped reading the screen. Two cases do not prove that reading the screen holds the start back, so the wait covers
both: it leaves the screen alone, and it is long enough for a slow start. The page itself loaded normally each time.

### Waiting for a cold start

After "Open" is tapped, or the App is opened by its icon, every cold start asks `/wait/cold_start` before it reads the
screen. It answers once the App has
sent a request after the last `cold_start` marker of the scenario, or after the same 3 minutes. What the App sent before
the marker does not count: `cold_start_signed_in` has used the App already. The 90-second screen check and the request
order are unchanged, so an App that never starts still fails.

Seconds from the marker to the App's first request, before this wait existed:

| Run (attempt)   | `cold_start_signed_out` | `cold_start_signed_in` |
| --------------- | ----------------------- | ---------------------- |
| 51539028437 (1) | 61.8                    | 9.0                    |
| 51548834663 (1) | 11.0                    | 8.2                    |
| 51584976426 (1) | 44.2                    | 8.8                    |
| 51586112602 (2) | 18.2                    | 8.0                    |
| 51603859410 (1) | 91.6                    | 14.3                   |
| 51611575639 (2) | 111.0, screen failed    | 9.1                    |

`cold_start_signed_out` is the App's first start after it is installed. In run 51611575639 "Open" was tapped at 16:11:47,
the screen check gave up at 16:13:19, and the App's first log line came at 16:13:29. **Why the start is slow is not
proven.** These runs all read the screen while the App started, so they cannot show whether that slows it down.

### Waiting for the question "Open"

iOS asks `Open in “智行乘客”?` the first time another program opens the App. That happens twice in a run: for the
simulator tool in `cold_start_signed_out` and for Safari in `cold_start_signed_in`. Later links are not asked about.

The tap on "Open" is optional and gives up after about 7 seconds, which was too soon twice. In run 51586112602, attempt 1,
the App did not start. In run 51760673748, attempt 1, the link was opened at 09:25:25 and the question came at 09:25:41.
It was never answered, covered the screen from then on, and all 13 scenarios failed.

Both places now wait up to 90 seconds for the question before they tap, or for the App's own screen if nothing is asked.
A question that never comes with an App that never starts still fails.

### Waiting for the browser confirmation "Continue"

Before opening `ASWebAuthenticationSession` for LINE, Google, or 3DS, iOS asks `“app” Wants to Use “<host>” to Sign In` with a `Continue` button. Three hosted runs on `completed_without_card` failed on the very first unconditional `tapOn: Continue` (`Element not found: Text matching regex: Continue`), with `requests.json` stopping at `seq 45` (`POST /api/passenger-app/payment-methods` -> `200`, `result: "action_required"`) and `threeDs: null` (`3ds.pax-ios.test/verify` never requested). Simulator logs (`device-simulator.log.gz`) and failure screenshots show that in all three runs the App **did** launch the browser (`Requesting remote view controller: SFBrowserServiceViewController; bundleId: com.apple.SafariViewService`, button `繼續付款驗證` disabled with spinner `正在確認付款資料...`):

| Run (job)                      | Commit     | `seq 45`        | `payment-verify` tap | `SafariViewService` request / connect                         | `tapOn: Continue` (duration / wall-clock) | Outcome                                                                                                                                                                       |
| ------------------------------ | ---------- | --------------- | -------------------- | ------------------------------------------------------------- | ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `51890813663` (`160432069717`) | `1ad62788` | `03:54:18.138Z` | `03:54:19.082Z`      | `03:54:19.634Z` / `Bootstrap success` `03:54:45.489Z` (25.9s) | `24.1s` (`03:54:23.345Z`–`03:54:47.930Z`) | Alert presented `03:54:46.792Z` (`Appeared` `03:54:47.227Z`, +27.6s); visibly on `completed_without_card_failed.png` — **delayed past default `tapOn` timeout**               |
| `51887035038` (`160419500618`) | `0bee713b` | `03:15:40.003Z` | `03:15:41.188Z`      | `03:15:41.881Z` / connected `03:15:41.976Z`                   | `17.4s` (`03:15:45.950Z`–`03:16:03.924Z`) | Still releasing prior `WebContent[27447]` assertion at `03:16:08.958Z`; no alert and no `3ds.pax-ios.test` request within window — **browser launched, prompt not yet shown** |
| `51855786798` (`160318975630`) | `b3053499` | `22:30:35.353Z` | `22:30:36.524Z`      | `22:30:37.195Z` / connected `22:30:37.247Z`                   | `17.3s` (`22:30:41.145Z`–`22:30:59.028Z`) | No alert and no `3ds.pax-ios.test` request within window — **browser launched, prompt not yet shown**                                                                         |

All eight browser entry points in `return-flow.yaml` (LINE x4, 3DS x2, Google x2) now replace bare `tapOn: Continue` with one consistent bounded confirmation flow:

1. `extendedWaitUntil` for `Continue|<page heading>` with `timeout: 90000` (headings are unique to `local-service.mjs`: `模擬第三方登入`, `模擬 3DS 驗證（非綠界）`, `模擬 Google 登入（非 Google）`).
2. If `Continue` is visible, tap `Continue` (non-optional, no blind retry).
3. If the page heading is visible without `Continue`, query `/served/<page>` and `assertTrue` so skipping `Continue` is allowed **only** when `local-service.mjs` proves this scenario's current `login` or `binding` request was already served (not a stale session or wrong page).
4. Call `/wait/<page>` and `assertTrue` on `{ served }`, then wait for the page's action button as before.

`local-service.mjs` assigns sequential integer `login` and `binding` numbers (no tokens or opaque IDs are logged) so `login_page`, `three_ds_page`, `google_page`, `google_return_page`, and scenario checks (`readLineSignIn`, `readReturn`, `checkClosedBrowser`, `checkColdStartSignedIn`, `checkSystemEndedLogin`) reject earlier-session browser hits.

Traceability (`DEV-FIX-30B0D7EC0CA19944`, shared issue `passenger-ios-browser-confirmation`): this standalone change leaves `PAX-NATIVE-PRODUCTION-CONNECTION-READBACK-20261123-DEV-4`, its candidate, and in-flight PR #4737 untouched; external acceptance stays with the original parent tasks.

### Which screen a cold start opens

`+native-intent.ts` sends a cold start to `/`, the App's home route and its only page. What that page shows depends on
the passenger: signed out it is the sign-in screen; signed in, `native-passenger-runtime.ts` reads the same link and
opens payment methods, with the earlier binding still unconfirmed (added in DEV-2 of the parent). Both are checked.

`observe_cold_login_link` is not a pass condition. It records whether a stale sign-in link that starts the App ends on
"Unmatched Route" (`observations.coldLoginLinkShowsUnmatchedRoute`).

## Running it

Open a pull request that touches one of the workflow's paths, which include the web site's sign-in code. The job uses GitHub's standard `macos-15` runner, which is
free only for a public repository, so it is skipped if this one becomes private. It uses no secret and no EAS build.

On your own Mac with Xcode 16.4 and Java 17 (this edits `/etc/hosts`; `stop` restores it):

```bash
export PAX_IOS_RETURN_ALLOW_LOCAL=1
pnpm install --frozen-lockfile
for step in build-web start build-app test; do tests/e2e/pax-native-ios-return/run-simulator.sh "$step" || break; done
tests/e2e/pax-native-ios-return/run-simulator.sh stop
git restore apps/passenger-app && rm -rf apps/passenger-app/ios
```

Offline tests: `pnpm exec vitest run tests/unit/pax-native-ios-return-20261224`.

## Receipt

The artifact `passenger-ios-return-<commit>` holds `receipt.json`, `requests.json` (every request in order, without
codes, tokens or credentials), screenshots and Maestro's logs. The simulator's own log (up to 70 MB) is kept, compressed,
only for a scenario that failed. The receipt names the tested commit, which is the pull
request's own head and not GitHub's merge commit.

## Handing back to the parent task

After a change to one part merges, report the full merge SHA, the run number and the receipt to that part's parent.

- `PAX-NATIVE-3DS-RETURN-TO-PAYMENT-METHODS-20261123` still needs its ECPay Stage receipt and the check on a phone.
- `PAX-NATIVE-GOOGLE-REGISTERED-LOGIN-RETURN-20261123` can use this as simulator evidence only. Its acceptance item
  `google_web_client_production_compatible_mobile_sign_in_returns_to_same_passenger_native_session` stays open until
  Google's registration, production and a phone have been checked.
