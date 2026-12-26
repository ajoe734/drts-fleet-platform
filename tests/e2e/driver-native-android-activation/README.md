# One-tap activation of the driver App (Android emulator)

Builds the release driver App from the Android project in this repository and activates it with the links and codes that
the real API sends out. The API and its PostgreSQL run on the same machine as the emulator.

- Task: `DRV-ONB-012-DEV-4`
- Parent, which owns the outside checks: `DRV-ONB-012`

**A pass proves none of these: an Android phone, a store-signed App, Android verifying the domain by itself, an SMS or
an email arriving at a person, the iPhone App.** The receipt always lists them as `unverified`, and it registers none
of the parent's acceptance keys.

| File                   | Purpose                                                                                        |
| ---------------------- | ---------------------------------------------------------------------------------------------- |
| `run-emulator.sh`      | Builds, certificates, API, emulator, host name check, the steps of each scenario, clean-up     |
| `activation-flow.yaml` | What the driver taps and must see (Maestro)                                                    |
| `local-service.mjs`    | Receives SMS and email, passes requests on to the API, reads the database, judges, the receipt |
| Workflow               | `.github/workflows/driver-android-activation-emulator.yml`                                     |
| Offline tests          | `tests/unit/driver-native-android-activation-20261225/local-service.test.ts`                   |

The emulator and its certificates are the passenger App's: `run-emulator.sh` loads
[`../pax-native-android-return/run-emulator.sh`](../pax-native-android-return/README.md) and uses its functions. The host
name check is a copy of the passenger's with one difference: it finds Android's `zygote64` also while an app is being
started, when two processes have that name (run 51847282207 stopped on that).

## What is real

| Part                                                      | Here                                                                         |
| --------------------------------------------------------- | ---------------------------------------------------------------------------- |
| Driver App and its Android project                        | real, release build, with the product's own API address                      |
| `apps/api`, registration, sign-in, `/driver-activate`     | real, built from the tested commit without a change                          |
| PostgreSQL                                                | real, empty at the start, with every migration                               |
| Approving a driver, issuing the invitation, both messages | real API and delivery service                                                |
| SMS and email                                             | the API's own senders; both end at `local-service.mjs` instead of a provider |
| The driver's submission                                   | stored as already sent, without the fleet's scanned documents                |
| The schedule that sends the messages                      | not used; the same delivery service is called directly                       |

Every link and code is read from the received SMS and email, which have to agree. The App differs from the one in a
store in four ways, which the receipt lists: signed with the public debug key, `x86_64` only, an APK instead of an App
Bundle, no Firebase or Google Maps settings. The drivers, their numbers and addresses are invented.

### Nothing leaves the runner

The App knows three API addresses: `api.smarttransport.tw`, shared dev and an older one. The emulator resolves all three
to the runner. Before the build and again before the scenarios each name is looked up in the emulator; if one leads
anywhere else, everything stops. The service passes on requests to the first name only, and one request of the App to
another fails the receipt. An offline test fails when the App's source gains an address that is not on that list.

The App and Chrome need different certificates for the same name: a release App trusts only the system's CAs, while
Chrome wants public log entries for those and accepts a user's CA. The service hands out Chrome's while the App is
removed and the App's otherwise.

### How a link is opened

With an ordinary `VIEW` intent that names no app, as a message app does. An emulator cannot verify a domain with Google
for an App signed with a debug key, so `api.smarttransport.tw` is approved for it by hand (`pm set-app-links`). The
receipt says so.

## How a scenario is judged

Everything goes into one ordered log: what the script did and what Android said, each request, each screen the driver
saw, and what the database held at that moment. A scenario passes only when its steps on the screen ended well **and**
the log holds exactly the steps in `SCENARIOS`. One more registration, a missing step, a scenario that was not run, or a
screen that says one thing while the database says another fails the receipt. Each scenario has drivers of its own.

| Scenario        | Passes only if                                                                                                                                                   |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cold_start`    | The App was not running; the link leads to the workspace; one binding                                                                                            |
| `background`    | The same process, not signed in, comes back from the background and binds with another link                                                                      |
| `replayed_link` | After clearing the App it has a new device number; the same link is refused; the first binding is unchanged                                                      |
| `signed_in`     | Another driver's link shows that somebody is signed in and sends nothing; binding and session unchanged; after a new installation that link binds its own driver |
| `manual_code`   | A code starting with 0 and the registered mobile bind the device; the link of the same invitation is refused afterwards                                          |
| `wrong_codes`   | Five wrong codes, then the right one, are refused; the link still binds once                                                                                     |
| `browser`       | Without the App, the page opens three times in Chrome with its hint only; the invitation is unused; then the App is installed and binds with it                  |
| `expired`       | The link is refused; no binding. The expiry time was rewritten; nobody waited                                                                                    |
| `suspended`     | The driver was suspended through the API; the link is refused; no binding                                                                                        |

"The workspace of the same driver" means: the API gave this driver's session to the App, answered that session with this
driver's own profile, and the App showed its workspace, first by itself and again after the settings page. The App does
not show a new driver's name, because the profile it reads is still empty at that time.

## What becomes public

The log and the receipt name drivers, devices and sessions by labels such as `cold_start/first` or `session-4`. Links,
codes, contacts and session tokens stay in a private directory, which `stop` deletes. `stop` copies out only the receipt,
the log, screenshots, and text logs with every known secret removed; a receipt or log that still holds one fails the job.
A screenshot is taken only when the texts on the screen hold none, so some screens have none. Chrome's address bar shows
the whole link, so the picture of that page is of the address without a link.

## Running it

Open a pull request that touches one of the workflow's paths. The job uses GitHub's standard `ubuntu-24.04` runner,
which is free only for a public repository, so it is skipped if this one becomes private.

On your own Linux machine with KVM, Java 17, the Android SDK, `psql` and an empty PostGIS 16 database (this redirects
port 443 of the loopback address; `stop` undoes that and also deletes the private directory):

```bash
export DRIVER_ACTIVATION_ALLOW_LOCAL=1 ANDROID_HOME=~/Android/Sdk
export DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/drts_fleet_platform
pnpm install --frozen-lockfile
for step in build-api start build-app test; do
  tests/e2e/driver-native-android-activation/run-emulator.sh "$step" || break
done
tests/e2e/driver-native-android-activation/run-emulator.sh stop
```

Offline tests: `pnpm exec vitest run tests/unit/driver-native-android-activation-20261225`.

## Receipt

The artifact `driver-android-activation-<commit>` holds `receipt.json`, `events.json` (the whole log), screenshots and the
scrubbed text logs. The receipt names the tested commit, the Android version and build, PostgreSQL and its latest
migration, and the SHA-256 of the App and of its JavaScript. `stop` prints the SHA-256 of the receipt itself.

## Handing back to the parent task

After a merge, report the full merge SHA, the run number and the receipt's SHA-256 to `DRV-ONB-012`. It is emulator
evidence only: `dev_deploy`, `operational_acceptance`, `driver_onboarding_dual_delivery` and
`driver_onboarding_native_activation` stay with the parent.
