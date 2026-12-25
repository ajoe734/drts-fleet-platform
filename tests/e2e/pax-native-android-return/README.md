# Payment and sign-in returns to the passenger App in an Android emulator

Builds the real passenger App for an Android emulator, opens its payment and sign-in browser, and checks where the App
lands and what it asks the server for afterwards. The scenarios, the simulated services and the request checks are the
ones of the [iPhone check](../pax-native-ios-return/README.md); this page covers only what Android adds or changes.

- Task: `PAX-NATIVE-3DS-RETURN-TO-PAYMENT-METHODS-20261123-DEV-6`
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
| Returns after the App ended        | none      | The link starts the App; see "cold start" below             |

An App cannot close the tab on Android. The tab is opened so that Android drops it (`FLAG_ACTIVITY_NO_HISTORY`) once the
passenger is back in the App.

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
each name inside the emulator (`ping`) and stops, before connecting to any, if one leads anywhere else. Then every name
must answer over HTTPS with a certificate of this run. The image has no `curl` or `openssl`, so its `nc` makes the
connection by name and the runner speaks HTTPS through it. All of this happens before the App is built, at the start of
`build-app`, and again before the scenarios. A request to a payment host that must stay unused fails the
scenario.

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
that only when it starts, and Android may have started it already, so it is stopped once.
`prepare_browser` then opens the return page and must see it; otherwise no scenario runs.

## Scenarios

All eleven scenarios apply to Android, so none is left out. Each needs both the screen (Maestro) and the request order
(`checkScenario`) to pass, as on the iPhone. The steps differ here:

- Android asks nothing before it opens the browser or the App ("Continue" and "Open" on the iPhone).
- `closed_browser` uses the close button of the Chrome tab.
- `cold_start_signed_in`: Chrome is another app and stays open when the App ends, so the passenger finishes 3DS in the
  same page and returns from there. On the iPhone the browser ends with the App, and Safari opens the page instead. When
  the return page is missing, the shared check calls it "opened in Safari" here too.

`cold_start_signed_in` ends the App with `am force-stop`. Android's own process log must show that the App ran, was
ended and was started again (`processes-cold_start_signed_in.log`), or the scenario fails.

### Observations, not pass conditions

- `afterAndroidEndedTheApp`: Android can also end only the App's process when memory is short, and keep its place among
  the recent apps (`am kill`). The return link is then handed to that old place instead of starting the App with it.
  The receipt says which screen opens: `payment_methods` or `home`.
- `coldLoginLinkShowsUnmatchedRoute`: as on the iPhone.

## Running it

Open a pull request that touches one of the workflow's paths. The job uses GitHub's standard `ubuntu-24.04` runner,
which is free only for a public repository, so it is skipped if this one becomes private. It uses no secret, no EAS
build and no Google Play signing.

On your own Linux machine with KVM, Java 17 and the Android SDK (this changes the lowest port an ordinary user may open;
`stop` restores it):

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
codes, tokens or credentials), screenshots and Maestro's logs. The device log is kept only for a scenario that failed.
The receipt names the tested commit, the Android version and build, and the browser's package and version.

## Handing back to the parent task

After a merge, report the full merge SHA, the run number and the receipt's SHA-256 to
`PAX-NATIVE-3DS-RETURN-TO-PAYMENT-METHODS-20261123`. It is emulator evidence only: the parent's `required_acceptance`
still needs its ECPay Stage receipt and the check on a phone.
