# Payment and sign-in returns to the passenger App in an Android emulator

Builds the real passenger App for an Android emulator, opens its payment and sign-in browser, and checks where the App
lands and what it asks the server for afterwards. Thirteen scenarios, the simulated services and the request checks are
shared with the [iPhone check](../pax-native-ios-return/README.md); this page covers only what Android adds or changes,
including three scenarios of its own.

- Tasks: `PAX-NATIVE-3DS-RETURN-TO-PAYMENT-METHODS-20261123-DEV-6` (this check), `-DEV-7` (Android ends the App) and
  `-DEV-8` (another passenger, closing an unconfirmed check)
- Parent, which owns the outside checks: `PAX-NATIVE-3DS-RETURN-TO-PAYMENT-METHODS-20261123`

**A pass proves none of these: an Android phone, a store-signed App, ECPay Stage, Google's own registration,
production.** The receipt always lists all five as `unverified`.

| File                                         | Purpose                                                              |
| -------------------------------------------- | -------------------------------------------------------------------- |
| `run-emulator.sh`                            | Certificates, builds, emulator, host name check, scenarios, clean-up |
| `return-flow.yaml`                           | What the passenger taps and must see (Maestro)                       |
| `../pax-native-ios-return/local-service.mjs` | Shared: simulated services, scenarios, request checks, receipt       |
| Workflow                                     | `.github/workflows/passenger-android-return-emulator.yml`            |
| Offline tests                                | `tests/unit/pax-native-android-return-20261225/emulator-run.test.ts` |

## How the App learns that the browser is done

Read in the installed `expo-web-browser` 15.0.11 (`src/WebBrowser.ts`, `WebBrowserModule.kt`). Android has no native
sign-in session, so `openAuthSessionAsync` opens a Chrome Custom Tab and takes whichever comes first:

- `success`: a `url` event that starts with the return address (`drtspassenger://payment-methods/return`);
- `dismiss`: the App's `AppState` becomes `active` again. Android does not say why, so this covers every other way back.

It never answers `cancel` once the tab is open. A return link reaches the App as a new intent, which Android delivers
(`onNewIntent`, the `url` event) before it resumes the App (`onResume`, `active`), so a return should be `success`.
`createNativePassengerPaymentBrowser` turns `success` into "returned" and `dismiss` into "cancelled". The two have
different texts on the payment screen, and the flow checks them:

| Passenger                          | Result    | Payment screen                                              |
| ---------------------------------- | --------- | ----------------------------------------------------------- |
| Finishes 3DS, taps the return link | `success` | New card in the list: success. No new card: `驗證已返回，…` |
| Cancels 3DS, taps the return link  | `success` | `驗證已返回，付款結果仍待確認，請重新查詢。`                |
| Closes the browser                 | `dismiss` | `已取消驗證，付款結果尚未確認；可重新驗證或查詢。`          |
| Returns after the App ended        | none      | The link opens the App; see the next section                |

An App cannot close the tab on Android. The tab is opened so that Android drops it (`FLAG_ACTIVITY_NO_HISTORY`) once the
passenger is back in the App.

## When Android has ended the App

Android ends an App in two ways, and hands it the return link differently:

| How the App ended                                                       | Command         | Where the link goes                                                                                               |
| ----------------------------------------------------------------------- | --------------- | ----------------------------------------------------------------------------------------------------------------- |
| Stopped as a whole                                                      | `am force-stop` | The App starts with the link                                                                                      |
| Only its process, to free memory; the place among the recent apps stays | `am kill`       | The old screen is made again with the link that **first** opened it, then gets the new link through `onNewIntent` |

In the second case React Native loses the new link. Read in the installed sources, and seen in the device log of run
`51683241599`:

1. `react-native` 0.81.5, `ReactHostImpl.onNewIntent`: JavaScript has not started, so there is no React context. It logs
   "Tried to access onNewIntent while context is not ready" and drops the link; no `url` event follows.
2. `react-native`, `IntentModule.getInitialURL`: reads the intent the screen was made with. `ReactActivity.onNewIntent`
   does not replace that one, so the answer is empty or an older link.
3. `expo-linking` 8.0.12, `LinkingReactActivityLifecycleListener`: `expo` calls it before step 1, for the first intent
   and for each new one. It keeps the last link, and `Linking.getLinkingURL()` returns it.

So `createNativePassengerPaymentReturns` reads `getLinkingURL()`, and nothing else.

**A used link must not count twice.** When the passenger opens the App from the recent apps, Android makes the old
screen again with the link that first opened it. Nothing in the link shows that it is old. The App therefore stores a
payment return link (it holds no secret) once it has used it, and ignores the same link until it has opened another 3DS
page. A link that arrives while nobody is signed in is used up too.

The link only chooses the screen. What the payment screen says always comes from the server.

Known limit: the return page has only three possible links. If the passenger taps the same one again, without a new 3DS
page in between, and Android has ended the App in the meantime, the home screen opens.

## What is real

| Part                                                           | Here                                         |
| -------------------------------------------------------------- | -------------------------------------------- |
| Passenger App, its `app.config.ts`, plugins, `configured` mode | real, release build                          |
| Payment and sign-in browser (Chrome Custom Tab)                | real; package and version are in the receipt |
| Secure storage and links                                       | real, in the emulator                        |
| Return pages and 3DS return route of `passenger-app-web`       | real production build                        |
| HTTPS check in the App and in Chrome                           | real; see "Certificates"                     |
| Passenger API, LINE, Google, ECPay card script, 3DS page       | simulated by `local-service.mjs`             |

The App differs from the one in a store in five ways, which the receipt lists: signed with the public debug key of
Expo's template, `x86_64` only, an APK instead of an App Bundle, the simulated API address, and no Firebase or Google
Maps settings.

### Names

The emulator's own `/system/etc/hosts` points every name at `10.0.2.2`, which is the runner. `run-emulator.sh` looks up
each name inside the emulator (`ping`) and stops, before connecting to any, if one leads anywhere else. Android may
report its start before it is connected, so `start` first waits until `ping` names an address at all. Then every name
must answer over HTTPS with a certificate of this run. The image has no `curl` or `openssl`, so its `nc` makes the
connection by name and the runner speaks HTTPS through it. All of this happens before the App is built, at the start of
`build-app`, and again before the scenarios. A request to a payment host that must stay unused fails the scenario.

The emulator's `10.0.2.2` is the runner's `127.0.0.1`. Another program of the runner may already have port 443 (run
`51726704448`), so the service listens on 3912, and a firewall rule sends there what this machine sends to its own
`127.0.0.1:443`. Other connections keep their port, and `stop` removes the rule.

### Certificates

A release App trusts only Android's system certificate store. The image is Google's own without the Play Store, which
allows root, so the CA made for the run goes into that store. **The App's network security settings are not touched.**

Chrome needs a second CA. It treats a CA in the system store as a public one and may then ask for entries in public
certificate logs, which a private CA cannot have. The names that only the browser opens therefore have a certificate
from another CA, added to the user's certificates as a person would. The App does not trust that one.

Both the store and the names are mounted over the image's files until the emulator stops. Android 14 moved the system
store, so a newer image needs a change in `trust_and_map`.

### Browser first start

Chrome is told to skip its welcome screens (`--disable-fre`), and may show notifications, before any scenario. It reads
that only when it starts, and Android may have started it already, so it is stopped once. `processes-start.log` shows
whether it had.
`prepare_browser` then opens the return page and must see it; otherwise no scenario runs.

## Scenarios

Android runs sixteen: the thirteen shared ones, none left out, and three of its own. Each needs both the screen (Maestro)
and the request order (`checkScenario`) to pass, as on the iPhone. `local-service.mjs scenarios android` lists them in
the order they run. The steps of the shared ones differ here:

- Android asks nothing before it opens the browser or the App ("Continue" and "Open" on the iPhone).
- `closed_browser` uses the close button of the Chrome tab.
- `cold_start_signed_in`: Chrome is another app and stays open when the App ends, so the passenger finishes 3DS in the
  same page and returns from there. On the iPhone the browser ends with the App, and Safari opens the page instead. When
  the return page is missing, the shared check calls it "opened in Safari" here too.

- `account_switch_pending`: Android hands the App the link that brings A back, so the App knows it as used. B opens it
  again and gets the home screen. On the iPhone the browser keeps that link to itself, and payment methods may open.

`cold_start_signed_in`, `account_switch_pending` and `pending_dismissed` end the App with `am force-stop`.

### Only on Android

| Scenario                | What happens                                                                                             | Must open                                                   |
| ----------------------- | -------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| `system_ended_payment`  | Android ends the App's process during 3DS; the passenger taps the return link                            | Payment screen, list read again, still waiting for the card |
| `system_ended_login`    | The same during a LINE sign-in; the passenger taps the sign-in return link                               | Sign-in, which then works; never the payment screen         |
| `reopened_from_recents` | A payment link starts the App; Android ends it; the passenger opens it from the recent apps, not by link | Home; the binding still waits when the passenger looks      |

The home screen reads the card list as well. Only the home screen asks for `/fares`, so that request tells the two
apart.

Android's own log (`processes-<scenario>.log`) must show that the App ran, was ended and was started again. In these
three it must also show that Android made the old screen again instead of a new one. Otherwise the scenario fails, since
it would have tested an ordinary start. Everything after a `?` is removed from that log.

### Observation, not a pass condition

- `coldLoginLinkShowsUnmatchedRoute`: as on the iPhone.

## Running it

Open a pull request that touches one of the workflow's paths. The job uses GitHub's standard `ubuntu-24.04` runner,
which is free only for a public repository, so it is skipped if this one becomes private. It uses no secret, no EAS
build and no Google Play signing.

On your own Linux machine with KVM, Java 17 and the Android SDK (this redirects port 443 of `127.0.0.1`; `stop` undoes
it):

```bash
export PAX_ANDROID_RETURN_ALLOW_LOCAL=1 ANDROID_HOME=~/Android/Sdk
pnpm install --frozen-lockfile
for step in build-web start build-app test; do tests/e2e/pax-native-android-return/run-emulator.sh "$step" || break; done
tests/e2e/pax-native-android-return/run-emulator.sh stop
git restore apps/passenger-app && rm -rf apps/passenger-app/android
```

Offline tests:
`pnpm exec vitest run tests/unit/pax-native-android-return-20261225 tests/unit/pax-native-ios-return-20261224`.

## Receipt

The artifact `passenger-android-return-<commit>` holds `receipt.json`, `requests.json` (every request in order, without
codes, tokens or credentials), screenshots, Android's process log and Maestro's logs, which include the device log.
The receipt names the tested commit, the Android version and build, and the browser's package and version.

## Handing back to the parent task

After a merge, report the full merge SHA, the run number and the receipt's SHA-256 to
`PAX-NATIVE-3DS-RETURN-TO-PAYMENT-METHODS-20261123`. It is emulator evidence only: the parent's `required_acceptance`
still needs its ECPay Stage receipt and the check on a phone. The App used on that phone must contain the change of
`-DEV-7`.
