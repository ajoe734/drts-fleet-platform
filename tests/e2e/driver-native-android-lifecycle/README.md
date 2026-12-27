# The driver App in the background, offline, ended and stopped (Android emulator)

Builds the release driver App from the Android project in this repository, moves an Android emulator along a road, and
checks which positions and which SOS reach the server while the App is in the background, has no network, is ended by the
system or is stopped by force.

- Task: `SR-LIVE-DRIVER-001-DEV-4`
- Parent, which owns the outside checks: `SR-LIVE-DRIVER-001`

**A pass proves none of these: an Android phone, a store-signed App, push notifications, the iPhone App's lifecycle.**
The receipt always lists all four as `unverified`.

| File                  | Purpose                                                                              |
| --------------------- | ------------------------------------------------------------------------------------ |
| `run-emulator.sh`     | Certificates, build, emulator, host name check, the steps of each scenario, clean-up |
| `lifecycle-flow.yaml` | What the driver taps and must see (Maestro)                                          |
| `local-service.mjs`   | Simulated driver API, the log, the judge of each scenario, the receipt               |
| Workflow              | `.github/workflows/driver-android-lifecycle-emulator.yml`                            |
| Offline tests         | `tests/unit/driver-native-android-lifecycle-20261225/local-service.test.ts`          |

The emulator, its certificates and the host name check are the passenger App's: `run-emulator.sh` loads
[`../pax-native-android-return/run-emulator.sh`](../pax-native-android-return/README.md) and uses its functions.

## What is real

| Part                                                                    | Here                                     |
| ----------------------------------------------------------------------- | ---------------------------------------- |
| Driver App, its Android project, queue of positions, saved SOS, sign-in | real, release build                      |
| Android's permissions, location service, network switch, process ends   | real, in the emulator                    |
| Google Play services, which hand positions to the App                   | real; the version is in the receipt      |
| Positions                                                               | given to Google Play services, see below |
| Driver API                                                              | simulated by `local-service.mjs`         |

The App differs from the one in a store in five ways, which the receipt lists: signed with the public debug key,
`x86_64` only, an APK instead of an App Bundle, the simulated API address, and no Firebase or Google Maps settings.
There is no `expo prebuild`, EAS build or secret. The driver, the vehicle, the trip and the places are invented.

### How the phone is moved

The road has one place every 302 m. Maestro's `setLocation` puts Google Play services in their mock mode and gives them
the place; they hand it to the App. So this shows what the App does with a position, not how a phone finds one.

- The emulator's own GPS (`geo fix`) does not work here. The App asks for a balanced accuracy, and for that Google Play
  services never turn to the GPS: in run 51752723210 none of 9 places arrived, and 3 of 3 did with Maestro. Android's own
  test providers did not reach the App either.
- The phone stays at least 32 seconds between two places. In the background the App keeps a position to itself that
  comes less than 30 seconds after the last one it sent, and Google Play services hand it each place only once.

### Nothing leaves the runner

The App knows four API addresses: the one of this check and three real ones (production, shared dev, and an older one).
The emulator resolves all four to the runner. Before the build and again before the scenarios, each name is looked up in
the emulator; if one leads anywhere else, everything stops. An offline test fails when the App's source gains an address
that is not on that list. The service refuses the three real names, and one request to them, such as an SOS, fails the
receipt. The one exception is `/.well-known/assetlinks.json`, which Android asks for because the App claims a link there.

## How a scenario is judged

Everything goes into one ordered log: each request of the App, each thing the script did to the emulator and read back
from Android, and each screen the driver saw. A scenario passes only when its steps on the emulator ended well **and**
the log shows what it must. A scenario that was not run, or a screen that says one thing while the requests say another,
fails the receipt. The offline tests play one complete run and then change one thing at a time.

| Scenario                        | Passes only if                                                                                                                                    |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `background_permission_missing` | The shift screen asks for background location, a tap on the disabled button does nothing, no shift starts, no position says `available`           |
| `on_duty`                       | The same driver with the permission starts a shift and is reported as `available`                                                                 |
| `background_on_duty`            | A position arrives from each of 3 places while another app is in front; all are marked `background`                                               |
| `background_on_trip`            | The same for 4 places, with the trip's number                                                                                                     |
| `offline_in_background`         | No request gets out while offline; every position the phone kept arrives later, without opening the App                                           |
| `response_lost`                 | The service takes a position, the answer is lost; the App sends the same `eventId` again after its own waiting time, and it counts once           |
| `system_ended_offline`          | Android reports the end of the process; the positions are still on the phone after opening the App offline, and arrive once there is a network    |
| `force_stopped`                 | Between the stop and the next opening there is no request and no position of the App; what was waiting before arrives afterwards                  |
| `sos_offline`                   | The screen says `尚未送達` before and after the process ended; the first answer is lost; one case is opened, and then the screen shows its number |

While the App looks for the phone's place, the button to go on duty turns and shows no label, whatever the permission is.
A tap then would say nothing about the permission, so both steps that tap it wait for its label first. The label alone
does not mean that the button can be tapped: without the permission it is back, and the button stays disabled.

The mark `background` alone does not show that the App was off the screen: with the background permission the App sets it
in front as well, because Android hands it every position through the same background task. So a scenario counts only
what the service got after Android named another app as the one on the screen, and before the script opened the App again.

For the whole run: every number the App gave a position arrived exactly once, and the App gave up on none.

In the background the App has no timers, so it looks for positions that are due again only when a new one comes. That is
why the phone keeps moving in `offline_in_background` after the network is back.

### What "in order" means

Within one request the numbers must rise. Sorted by number, the recording times and the places on the road must never go
back. **Requests may overtake each other**: after a failure each position waits for its own next try (10 seconds, then
twice as long each time, at most 5 minutes), so a new position can arrive before older ones. The server keeps the newest
recording time as the driver's position whatever arrives later. The receipt counts these as `arrivedAfterANewerOne`.

### The two ways an App ends

- **By the system.** `am kill` leaves an App alone that has a location service, so the process gets the signal Android
  itself uses when memory runs out (`SIGKILL`), and Android's own log must report that this process died.
- **By force** (`am force-stop`, the button in Android's settings). Android then runs nothing of the App until the
  driver opens it. The receipt says so and claims no position for that time. Android itself may still know where the
  phone was last, and the App sends that one place on opening, with its real time. In run 51752723210 it was 7 minutes
  old and older than the installation. The receipt then says `sentAndroidsLastKnownPlaceOnOpening`. A second time, or
  any other place from while the App was stopped, fails the scenario.

### Observations, not pass conditions

- `androidRestartedTheProcessByItself`: whether Android started the App's process again before the driver did.
- `onDutyAfterReturningToTheApp`: how many places an available driver passes after looking at the App again, and how many
  positions the App sends from them. Those it still had from the background do not count.

## Running it

Open a pull request that touches one of the workflow's paths. The job uses GitHub's standard `ubuntu-24.04` runner,
which is free only for a public repository, so it is skipped if this one becomes private.

On your own Linux machine with KVM, Java 17 and the Android SDK (this redirects port 443 of the machine's loopback
address to the simulated service; `stop` ends that):

```bash
export DRIVER_ANDROID_ALLOW_LOCAL=1 ANDROID_HOME=~/Android/Sdk
pnpm install --frozen-lockfile
for step in start build-app test; do tests/e2e/driver-native-android-lifecycle/run-emulator.sh "$step" || break; done
tests/e2e/driver-native-android-lifecycle/run-emulator.sh stop
```

Offline tests: `pnpm exec vitest run tests/unit/driver-native-android-lifecycle-20261225`.

## Receipt

The artifact `driver-android-lifecycle-<commit>` holds `receipt.json`, `log.json` (the whole log, without tokens),
screenshots, and for each scenario Android's log and location state. The receipt names the tested commit, the Android
version and build, Google Play services, and the SHA-256 of the App and of its JavaScript.

## Handing back to the parent task

After a merge, report the full merge SHA, the run number and the receipt's SHA-256 to `SR-LIVE-DRIVER-001`. It is
emulator evidence only: do not enter it as the parent's `required_acceptance`, which still needs a phone.
