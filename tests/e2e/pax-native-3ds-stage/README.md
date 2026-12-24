# ECPay 3DS return to the App's payment methods

Checks that a passenger who finishes, fails, cancels or closes ECPay's 3DS page comes back to the App's payment
screen, and that the App calls a card bound only when that passenger's server list shows it.

- Task: `PAX-NATIVE-3DS-RETURN-TO-PAYMENT-METHODS-20261123-DEV-4`
- Parent: `PAX-NATIVE-3DS-RETURN-TO-PAYMENT-METHODS-20261123`. The parent owns the Stage run and the phone check.

**Merging this directory proves neither ECPay Stage nor a phone.**

| File                         | Purpose                                                                                                 |
| ---------------------------- | ------------------------------------------------------------------------------------------------------- |
| `return-flow.ts`             | Run gate, form forwarding, return page, App screen, clean-up, receipt, simulated ECPay                  |
| `return-flow.test.ts`        | Offline tests, run by the normal root vitest suite. No database, browser or network; nothing is skipped |
| `stage-return.acceptance.ts` | One run through Chromium, the built passenger web app and PostgreSQL                                    |

The default Playwright config does not select `*.acceptance.ts`, and no workflow starts this check.

## What is real

| Part                                                  | vitest           | `rehearsal`          | `ecpay-stage`        |
| ----------------------------------------------------- | ---------------- | -------------------- | -------------------- |
| Web BFF (HTML form, 303) and return page              | real code, jsdom | real build, Chromium | real build, Chromium |
| Payment controller, service, `EcpayPaymentProvider`   | real             | real                 | real                 |
| Payment tables                                        | in memory        | PostgreSQL           | PostgreSQL           |
| App payment screen and payment browser adapter        | real             | real                 | real                 |
| App card form                                         | simulated        | real, in Chromium    | real, in Chromium    |
| ECPay API, card SDK and 3DS page                      | simulated        | simulated            | **ECPay Stage**      |
| React Native elements, the phone opening the App link | simulated        | simulated            | simulated            |

The browser's OrderResultURL form is stopped before it reaches `ride.smarttransport.tw` and is sent byte for byte to the
local web app with `Accept: text/html`.

## Running it

Use a clean checkout of the commit under test, with its own `pnpm install`.

```bash
SHA=$(git rev-parse HEAD)
pnpm --filter "@drts/passenger-app-web^..." build
DRTS_CANDIDATE_SHA=$SHA pnpm --filter @drts/passenger-app-web build
export PAX_NATIVE_3DS_CANDIDATE_SHA=$SHA PSP_SANDBOX=true
export GITHUB_ACTIONS=true   # required by the shared PostgreSQL harness
export DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:<port>/drts_fleet_platform

PAX_NATIVE_3DS_STAGE_RUN=rehearsal pnpm exec playwright test -c playwright.pax-native-3ds-stage.config.ts
```

The offline tests need none of this: `pnpm exec vitest run tests/e2e/pax-native-3ds-stage`.

The run above needs a scratch PostgreSQL (`postgis/postgis:16-3.4`), a native `psql` on `PATH`, and Playwright's Chromium.

For the Stage run, set `PAX_NATIVE_3DS_STAGE_RUN=ecpay-stage` and have the environment supply `PSP_MERCHANT_ID`,
`PSP_HASH_KEY`, `PSP_HASH_IV` and `PSP_TOKEN_ENCRYPTION_KEY_NAME` (ECPay's Stage test merchant). Never commit those values.

## Before asking for the Stage run

Run the rehearsal on the merge commit first. The Stage run needs its own approval and happens once.

- **Hosts:** Node reaches `*-stage.ecpay.com.tw` only. Chromium reaches those and `code.jquery.com`, which the App's card
  form loads. Every other host is refused before a connection opens and is listed in the receipt.
- **ECPay's server notice:** sent to `ride.smarttransport.invalid`, which cannot resolve, so no deployed site is called.
- **Database:** must be on this machine. The harness creates its own databases and drops them when it closes.
- **Payment effect:** one NT$5 test-card authorization, which the product code voids. The second passenger cancels at 3DS.
- **Clean-up:** always attempted and recorded, first through the API and then at ECPay directly. If 3DS breaks off before
  its form arrives, the card's ID is unknown: the receipt says `unseenCardPossible` and the run fails. Check that member
  at ECPay by hand. Do not interrupt a run, because clean-up comes last.
- **One at a time:** `psp-sandbox-acceptance.yml` uses the same Stage merchant. Do not run both at once.
- **Cancel:** the Stage page's link reads `取消(Cancel)` and opens a native browser confirm dialog (from the accepted
  cancel run of PAX-PAYMENT-CORE-20261009, `cancel-run2`). The check registers its dialog handler before the click,
  because Playwright dismisses an unhandled dialog and nothing would be cancelled. It fails with `cancel_button_not_found`
  or `cancel_confirmation_not_accepted` rather than counting a cancel that did not happen. The simulated page uses the
  same label and dialog. DEV-FIX-5936625E75329CCE made this change with no new Stage run. Offline cases use a stand-in Page. The three
  headless-Chromium cases against the simulated page live in `stage-return.acceptance.ts` and run only with
  `PAX_NATIVE_3DS_STAGE_RUN=rehearsal pnpm exec playwright test -c playwright.pax-native-3ds-stage.config.ts -g "cancelling on the 3DS page"`,
  because the root vitest jobs install no browser. The full PostgreSQL rehearsal passed on `bf37f7ab2` (303 failed, 0 cards, App not shown as success) on 2026-12-24. Four reruns on the later
  commit stopped at `db-apply.sh`, which the shared harness limits to 180 s, while the machine's load average was about 20. The 3 Chromium cases passed there. Rerun the full rehearsal on the merge commit.
- **Not yet known:** whether Stage accepts the `.invalid` notice address. If no form comes back within 20 seconds of a
  confirmed cancel, the check closes the browser, as a passenger would.
- **Masking:** the receipt is withheld, and the run fails, if it holds a key, token, full card number, ECPay URL or
  BindCardID. Screenshots cover every input.

## Receipt

`.artifacts/pax-native-3ds-stage/receipt.json`, or `$PAX_PSP_SANDBOX_EVIDENCE_DIR/receipt.json`. It names the full candidate SHA and
the environment. `ecpayStageReturnVerified` is true only for an `ecpay-stage` run that called ECPay and had no problems.
`physicalDeviceVerified` is always false here.

## Handing back to the parent task

After this merges, the parent's owner runs the rehearsal on the merge commit, then asks once for the Stage run and states
the hosts, database, payment effect and masking listed above. The Stage receipt and the phone check are recorded on the
parent, not here.

## Where this came from

Moved from an unreviewed local script in `.local/pax-native-3ds-stage-20261223/`, which never ran:

| Source                          | SHA-256                                                            |
| ------------------------------- | ------------------------------------------------------------------ |
| `native-payment-stage.test.tsx` | `0839f97da37615404fe3fb58df1f1f2e349c546772e546ed2ad826eafb77d433` |
| `run.sh`                        | `ce9c79c0fdb1fa686d3f0a2ed513567185456f1271e843883b0b60d86052e687` |
| `run-plan.md`                   | `8445b8a51108baeb18554ba0e4be45e43644ac24c8d3af35b6d84f951027f38f` |

Changed on the way: merchant values come from the environment instead of the file; the form is captured and forwarded
instead of mapping `ride.smarttransport.tw` to a local TLS server; the database and API come from
`startProductOrderStageContext`; the run flag, candidate check, receipt and rehearsal are new.
