# AUDIT-RECOVERY-PROVIDERS-20261002 UAT Notes

Audit F07: `PAYMENT_RECOVERY_PORT` and `FARE_QUOTE_RECOVERY_PORT` were both wired
to `Unavailable*` stubs that reject every action. This task inventories the two
ports' actions against what is actually configured in this repository, implements
a real adapter wherever an action has no external dependency to fabricate, and
leaves everything else explicitly blocked with the exact missing authorization.

> **Updated 2026-12-25 by `SR-LIVE-FINANCE-001-DEV-6`.** The original inventory
> closed `retry_capture` because no payment gateway was integrated. That reason
> no longer holds: the passenger charge core landed on 2026-10-11 and the ECPay
> adapter on 2026-10-25. `retry_capture` is still closed, now because **no
> recapture policy has been approved**. Sections 1 to 3 and the last two rows of
> the evidence table describe the current state; the other rows of the table
> record the 2026-10-02 run and were not re-measured.

## 1. Inventory: what each action actually needs

### `PaymentRecoveryPort` (`apps/api/src/modules/billing-settlement/payment-recovery.port.ts`)

| Action                  | What it would do                                                                                             | External dependency?                                       |
| ----------------------- | ------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------- |
| `retry_capture`         | Re-present a failed multi-taxi passenger charge to a card/PSP processor for capture.                         | **Yes.** The PSP is connected; the policy is not approved. |
| `begin_manual_recovery` | Record that an operator is taking the failed payment outside the automated system for manual reconciliation. | **No.** Pure internal state transition.                    |

The PSP side of `retry_capture` is connected:

- `fc77f579d087c019660128d85c6ec4a8644a989e` (PR #2555, 2026-10-11) added the
  passenger charge core: `PaymentChargeService`, the charge worker and
  `PassengerCoreManualPaymentRecoveryPort`.
- `ebfc8f424c8c5eadb3ab19dbc9eb5ad5a5070c85` (PR #2998, 2026-10-25) added the
  ECPay adapter, `apps/api/src/modules/passenger-app/payment/ecpay-payment-provider.ts`.
- ECPay Stage receipts for the charge, decline, timeout and duplicate-callback
  scenarios are listed in
  `docs/04-uat/system-remediation-20260906/SR-LIVE-FINANCE-001.md` section 4.
  They prove the sandbox, not a production merchant account.

What `retry_capture` still lacks is an approved policy. The charge worker
already spends the approved automatic retry budget. Nobody has decided who may
charge a passenger's card again after that budget is spent, how many times,
after which decline, or what the passenger is told first. Until that is decided
and recorded on `SR-LIVE-FINANCE-001`, the server reports
`payment_recapture_policy_not_approved` for every payment and operator, and no
command is opened and no PSP call is made.

Before the PSP landed (2026-10-02 to 2026-10-11) the reason was different: a
search of `apps/api/src` for a gateway, PSP or issuer adapter returned nothing.
That is history, not the current reason.

For `begin_manual_recovery`, the persistence contract already exists and is
confirmed, independent of which port is wired:
`BillingSettlementRepository.completeMultiTaxiPaymentRecoveryCommand`
(`billing-settlement.repository.ts`) unconditionally sets
`multi_taxi_passenger_payments.status = 'manual_recovery'` when
`action = 'begin_manual_recovery'`. The port's only job for this action is to
acknowledge the request; the database contract that records the handoff to a
human was already real.

For a payment that belongs to the passenger charge core, the adapter goes
through `PaymentChargeService.beginManualRecovery`, so the charge record and the
operations ledger move to `manual_recovery` in one transaction.

**Confirmed:** `begin_manual_recovery` has a real, internal contract.
`retry_capture` has a connected PSP and no approved policy.

#### When each action is enabled

The server decides from the payment itself. `BillingSettlementService` uses the
same check to describe the actions and to accept a command, so a call that skips
the page gets the same answer. The first matching row wins:

| Condition                                                               | `disabledReasonCode`                         |
| ----------------------------------------------------------------------- | -------------------------------------------- |
| The action waits for a policy decision (`retry_capture`)                | `payment_recapture_policy_not_approved`      |
| The payment is not `failed`                                             | `payment_recovery_status_not_eligible`       |
| A recovery command for it is still pending                              | `payment_recovery_pending`                   |
| Automatic capture is on and the system will still query an outcome      | `payment_recovery_outcome_check_pending`     |
| Automatic capture is on and the system will still capture automatically | `payment_recovery_automatic_capture_pending` |
| The operator has no `billing:write`                                     | `payment_recovery_write_authority_required`  |
| The wired adapter does not provide the action                           | `payment_recovery_provider_not_provisioned`  |

The two "automatic capture is on" rows protect money: an operator who takes over
a payment while its outcome is unknown could miss a capture that succeeded. When
automatic capture is off nothing will ever run that work, so manual recovery is
allowed.

`multi_taxi_passenger_payments.available_actions` (migration `V0060`) used to be
the source of these actions. No code ever wrote it, so the page offered nothing
for every real failed payment. It is no longer read. The column stays, because
removing it needs a migration and gains nothing.

### `FareQuoteRecoveryPort` (`apps/api/src/modules/product-rule/fare-quote-recovery.port.ts`)

The port has a single action, `retry_quote`. It would need to re-run the fare
computation that produced one of the three retryable anomaly reasons
(`quote_provider_unavailable`, `route_unresolved`, `calculation_mismatch`).
That computation is `OwnedMobilityService.buildFareQuoteSnapshot`
(`owned-mobility.service.ts:10367-10417`), outside this task's write scope
(`apps/api/src/modules/product-rule/`), and -- for the `fixedPrice` case this
port's only currently-reachable reason (`quote_provider_unavailable`) guards
(`owned-mobility.service.ts:10441-10446`) -- the fare itself is not computed
from a real quoting engine at all. It is a hardcoded constant,
`DEFAULT_PLATFORM_QUOTED_FARE` (`owned-mobility.service.ts:419-422`), stamped
onto every such order with `quotedFareSource: "platform_pricing_rule"`
(`owned-mobility.service.ts:1748-1749`). There is no accepted external
fare-quote vendor contract anywhere in this repository (the 2026-10-02 search
of `apps/api/src` found nothing fare-quote-specific), and the one candidate
computation to "retry" is itself a placeholder, not a confirmed pricing
engine. Wiring a cross-module adapter against a hardcoded constant would not
be implementing a confirmed contract -- it would be inventing one.

**Confirmed:** no provider contract exists for `retry_quote`. It stays
blocked, as it was, with the exact reason now on record.

## 2. What was implemented

`billing-settlement.module.ts` wires `PassengerCoreManualPaymentRecoveryPort`
(from PR #2555). The original `PlatformManualPaymentRecoveryPort` is still
exported for constructions that have no charge core behind them.

| Adapter                                  | `begin_manual_recovery`                         | `retry_capture`                                     |
| ---------------------------------------- | ----------------------------------------------- | --------------------------------------------------- |
| `PassengerCoreManualPaymentRecoveryPort` | Available; moves both ledgers for core payments | Closed: `payment_recapture_policy_not_approved`     |
| `PlatformManualPaymentRecoveryPort`      | Available; internal handoff only                | Closed: `payment_recovery_provider_not_provisioned` |
| `UnavailablePaymentRecoveryPort`         | Closed                                          | Closed: `payment_recovery_provider_not_provisioned` |

- `recover("begin_manual_recovery", ...)` → `{ status: "accepted" }`. No
  external call is made; this does not claim money moved or a processor
  responded, only that the system accepted the hand-off to manual ops, which
  is the literal meaning of the action name.
- `recover("retry_capture", ...)` throws in all three adapters. The service
  refuses the action before it reaches the adapter.
- `UnavailablePaymentRecoveryPort` is the default when nothing is injected,
  for example in an isolated unit construction.

`UnavailableFareQuoteRecoveryPort` (`fare-quote-recovery.port.ts`) is
unchanged in behavior; only its doc comment now records the exact reason
(above) so a future worker does not have to re-derive it.

## 3. Denial and idempotency regressions

`tests/unit/audit-recovery-providers-20261002.test.ts` (9 tests):

- `PlatformManualPaymentRecoveryPort`: confirms the per-action availability
  split and that `retry_capture` rejects rather than fabricating a capture.
- `BillingSettlementService.executeMultiTaxiPaymentRecovery`, with a repository
  double:
  - **Denial, wired adapter**: `retry_capture` is rejected with
    `409 payment_recapture_policy_not_approved`.
    `claimMultiTaxiPaymentRecoveryCommand` is never called and the charge core
    is never touched. The test also checks that the module wires this adapter.
  - **Denial, adapter without a charge core**: `retry_capture` is rejected with
    `409 payment_recovery_provider_not_provisioned`, again without a command.
  - **Idempotency**: `begin_manual_recovery` called twice with the same
    `Idempotency-Key` claims/completes a command exactly once; the second
    call returns the identical cached receipt from the recovery-command
    ledger without re-claiming or re-invoking the port.
- `FareAnomalyService` wired with the real `UnavailableFareQuoteRecoveryPort`:
  - **Denial**: the `retry_quote` action descriptor is exposed as
    `enabled: false, disabledReasonCode: "FARE_QUOTE_PROVIDER_NOT_PROVISIONED"`,
    and calling `retryQuote` throws `409 FARE_QUOTE_PROVIDER_NOT_PROVISIONED`.
  - **Idempotency**: with an available fake port, two `retryQuote` calls using
    the same `Idempotency-Key` invoke the port exactly once and return the
    identical cached receipt on replay.
- `UnavailablePaymentRecoveryPort`: confirms the DI-less default (used when no
  adapter is wired at all, e.g. a bare unit-test construction) still rejects
  every action.

`tests/unit/pax-payment-core-20261009/ops-recovery-actions.postgres.test.ts`
(12 tests, `SR-LIVE-FINANCE-001-DEV-6`) covers the same rules on PostgreSQL. It
creates the failed payments through the real charge flow and calls the mounted
controller over HTTP. It runs only when `GITHUB_ACTIONS=true`.

## §0.7 Candidate Evidence Table

| Property / Finding / Key                      | Value / Resolution                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| --------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Base SHA                                      | `9780f0bc2` (origin/dev, fast-forward merged into this branch after `AUDIT-PROOF-CLOSURE-20261002` and `AUDIT-DEPENDENCY-GATES-20261002` landed; `billing-settlement.module.ts` auto-merged cleanly, re-validated below)                                                                                                                                                                                                                                                            |
| CWD                                           | `/home/lupin/workspace/drts-fleet-platform/.artifacts/worktrees/auto/claude-audit-recovery-providers-20261002`                                                                                                                                                                                                                                                                                                                                                                      |
| Branch                                        | `claude/audit-recovery-providers-20261002`                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Files changed                                 | `apps/api/src/modules/billing-settlement/payment-recovery.port.ts`, `apps/api/src/modules/billing-settlement/billing-settlement.module.ts`, `apps/api/src/modules/product-rule/fare-quote-recovery.port.ts`, `tests/unit/audit-recovery-providers-20261002.test.ts`, this document                                                                                                                                                                                                  |
| Validation command (new + related unit tests) | `NODE_ENV=test pnpm exec vitest run tests/unit/audit-recovery-providers-20261002.test.ts tests/unit/billing-settlement.test.ts tests/unit/system-remediation/sr-qa-reports-001/c095-p5-fare-anomalies-ratings.test.ts tests/integration/conf-idem-005-client-intent.integration.test.ts --no-cache`                                                                                                                                                                                 |
| Validation result                             | 4 files, 34/34 passed, exit 0                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Typecheck                                     | `pnpm --filter @drts/api exec tsc --noEmit -p tsconfig.json` → exit 0; `pnpm exec tsc -p tsconfig.json --noEmit` (root, covers `tests/unit/`) → exit 0. (`@drts/contracts` and `@drts/control-plane-auth` were built locally first via `pnpm --filter <pkg> build`; their `dist/` is gitignored output, not a source change.)                                                                                                                                                       |
| Lint                                          | `pnpm --filter @drts/api exec eslint src/modules/billing-settlement/payment-recovery.port.ts src/modules/billing-settlement/billing-settlement.module.ts src/modules/product-rule/fare-quote-recovery.port.ts --max-warnings=0` → exit 0; `pnpm exec eslint tests/unit/audit-recovery-providers-20261002.test.ts --max-warnings=0` → exit 0                                                                                                                                         |
| Environment note                              | Shared `node_modules` symlinks in this worktree were broken (pointed at a reaped sibling worktree); ran a private `CI=true pnpm install --frozen-lockfile --prefer-offline` scoped to this worktree only (17.8s, 0 downloads, resolved from the local store) to restore a working install, per the "no installs through shared symlinks; use a private frozen install" constraint. No lockfile or manifest was changed.                                                             |
| VM restrictions observed                      | No product/dev/browser/Compose servers were started; only unit tests, typecheck and lint were run, as authorized for this task. No live payment, ERP, or fare-quote provider was called or configured.                                                                                                                                                                                                                                                                              |
| `confirmed_provider_contracts`                | 2026-10-02 result: no payment gateway/PSP/issuer and no fare-quote vendor was integrated. Superseded for payments by PR #2555 and PR #2998 (§1). `begin_manual_recovery`'s internal persistence contract (`completeMultiTaxiPaymentRecoveryCommand`) was confirmed then and is unchanged.                                                                                                                                                                                           |
| `real_adapter_or_explicit_blocker`            | 2026-10-02 result: `begin_manual_recovery` got a real, non-fabricating adapter; `retry_capture` and `retry_quote` stayed blocked with the missing contract named. Current: `retry_capture` is blocked by the missing policy, not by a missing PSP (§1). `retry_quote` is unchanged.                                                                                                                                                                                                 |
| `denial_and_idempotency_regressions`          | `tests/unit/audit-recovery-providers-20261002.test.ts`, 8/8 passing on 2026-10-02 (now 9, §3): fail-closed denial for both still-unprovisioned actions, and idempotent replay (provider/claim invoked exactly once per idempotency key) for both the now-real action and the fare-quote port's available-port path.                                                                                                                                                                 |
| `same_sha_review_ci`                          | Pending: recorded by reviewer/CI/merge against the `CANDIDATE_SHA` in this task's handoff, not by this document.                                                                                                                                                                                                                                                                                                                                                                    |
| `retry_capture`, current state (2026-12-25)   | Closed for every payment with `payment_recapture_policy_not_approved`. Opening it needs an approved recapture policy recorded on `SR-LIVE-FINANCE-001`, then its own task.                                                                                                                                                                                                                                                                                                          |
| Remaining blockers for future work            | `retry_capture`: an approved recapture policy (who, how many times, after which decline, what the passenger is told). The production merchant account, issuer and ERP contracts are separate external conditions of `SR-LIVE-FINANCE-001`. `retry_quote`: needs either a confirmed external fare-quote vendor contract, or the `owned-mobility` fixed-price quoting path to move off its hardcoded placeholder onto a real, accepted pricing engine; neither existed on 2026-10-02. |
