# Payment return to the passenger App in an iPhone simulator

Builds the real passenger App for an iPhone simulator, opens its payment browser, and checks where the App lands and
whether it asks the server for the card list again.

- Task: `PAX-NATIVE-3DS-RETURN-TO-PAYMENT-METHODS-20261123-DEV-5`
- Parent: `PAX-NATIVE-3DS-RETURN-TO-PAYMENT-METHODS-20261123`. The parent owns the ECPay Stage run and the phone check.

**A pass proves neither a phone nor ECPay Stage.** The receipt always lists both as `unverified`.

| File                | Purpose                                                                                       |
| ------------------- | --------------------------------------------------------------------------------------------- |
| `run-simulator.sh`  | Certificate, host names, builds, simulator, scenarios, clean-up                               |
| `local-service.mjs` | Sign-in, card list, binding session, simulated 3DS page, request log, checks, receipt         |
| `return-flow.yaml`  | What the passenger taps and must see (Maestro)                                                |
| Workflow            | `.github/workflows/passenger-ios-return-simulator.yml`, on pull requests that touch this path |
| Offline tests       | `tests/unit/pax-native-ios-return-20261224/local-service.test.ts`                             |

## What is real

| Part                                                                | Here                                             |
| ------------------------------------------------------------------- | ------------------------------------------------ |
| Passenger App, its `app.config.ts`, plugins, `configured` mode      | real, Release build                              |
| iOS payment browser (`ASWebAuthenticationSession`), Keychain, links | real, in the simulator                           |
| 3DS return route and payment methods page of `passenger-app-web`    | real production build                            |
| HTTPS check in the App and in iOS                                   | real; the simulator trusts a CA made for the run |
| Passenger API, sign-in provider, ECPay card script, 3DS page        | simulated by `local-service.mjs`                 |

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

After `completed_without_card`, the server adds the card and the App must then show success, so the "no success" checks
cannot pass just because the screen never shows it.

Only the sign-in is shared: `login_return` signs in and the later scenarios stay signed in. Each 3DS scenario makes its
own binding, so a failure in one does not carry over to the next.

### Waiting for a web page

While a web page loads, the flow asks `local-service.mjs` (`/wait/<page>`, up to 3 minutes) and does not read the
screen. Afterwards it checks the screen as before; a page that never comes still fails.

In run 51539028437 the card form's web view (WebKit's WebContent process) needed 68 and 70 seconds to start in two of
four scenarios, and about 0.2 seconds in the others. Both long starts ended 3 to 6 seconds after Maestro had given up
and stopped reading the screen. Two cases do not prove that reading the screen holds the start back, so the wait covers
both: it leaves the screen alone, and it is long enough for a slow start. The page itself loaded normally each time.

### Waiting for a cold start

After "Open" is tapped, both cold starts ask `/wait/cold_start` before they read the screen. It answers once the App has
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

The wait does not help when "Open" is never tapped. In run 51586112602, attempt 1, the simulator did not show that
question in time; the App did not start and the scenario failed, as it still would.

### Which screen a cold start opens

`+native-intent.ts` sends a cold start to `/`, the App's home route and its only page. What that page shows depends on
the passenger: signed out it is the sign-in screen; signed in, `native-passenger-runtime.ts` reads the same link and
opens payment methods, with the earlier binding still unconfirmed (added in DEV-2 of the parent). Both are checked.

`observe_cold_login_link` is not a pass condition. It records whether a stale sign-in link that starts the App ends on
"Unmatched Route" (`observations.coldLoginLinkShowsUnmatchedRoute`).

## Running it

Open a pull request that touches one of the workflow's paths. The job uses GitHub's standard `macos-15` runner, which is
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

After this merges, report the full merge SHA and the run number to
`PAX-NATIVE-3DS-RETURN-TO-PAYMENT-METHODS-20261123`. The parent still needs its ECPay Stage receipt and the check on a
phone.
