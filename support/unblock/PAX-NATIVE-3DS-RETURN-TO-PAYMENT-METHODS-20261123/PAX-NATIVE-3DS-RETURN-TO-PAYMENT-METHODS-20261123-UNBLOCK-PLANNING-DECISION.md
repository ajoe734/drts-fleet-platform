# PAX native 3DS return to payment methods

**Decision on 2026-12-13 UTC** — Keep the existing payment contract and all acceptance criteria. The parent stays **blocked, waiting for Codex2**. Codex2 still needs to review the merged source. The original release controller still needs to verify the flow on a real device against ECPay Stage. No product choice, scope cut or waiver is needed to route that work.

- Planning task `PAX-NATIVE-3DS-RETURN-TO-PAYMENT-METHODS-20261123-UNBLOCK-PLANNING-DECISION` · Codex / Gemini · [PR #3728](https://github.com/ajoe734/drts-fleet-platform/pull/3728)
- Parent `PAX-NATIVE-3DS-RETURN-TO-PAYMENT-METHODS-20261123` · Claude / Codex2 · [PR #3399](https://github.com/ajoe734/drts-fleet-platform/pull/3399)
- Outstanding parent key `native_payment_browser_can_return_after_verified_ecpay_order_result_and_read_actual_owner_methods`

## What the parent still needs

1. **Codex2** independently reviews the final PR #3399 head `886eb4191410a4ca6f4688f736402fe6bb9d16e8`, including the changes below. Supervisor and the GitHub bus must reconcile the candidate, review and CI evidence against that version. The [candidate lifecycle](../../../tools/development-orchestrator/skills/candidate-lifecycle.md) requires a matching `REVIEWED_SHA`. Reviewer approval alone cannot rewrite the candidate or its CI history.
2. **The original release controller** verifies the flow against the parent's existing acceptance criteria in `.local/system-release-20261123/PAX-NATIVE-3DS-RETURN-TO-PAYMENT-METHODS-20261123-ci-localization.json`. Check the normal HTML OrderResultURL, the Web return page, Expo browser return and authenticated refresh of the same passenger's methods. Check completed, failed and unconfirmed outcomes, manual close, cancellation, retry by reading again, Web with and without a session, account changes and isolation from OAuth. Neither the query string nor opening the app proves a successful bind.
3. **Supervisor** keeps the parent blocked while the review is outstanding and preserves the acceptance requirement after review. This planning change grants no release, production, messaging, transaction, cloud permission or paid build authority. It supplies no device or Stage result.

## Why the recorded approval stops at an earlier commit

Codex2 reopened `fe365a142aefa68db43ad187bc446b3113f1a28b` for two Next page contract issues. After Gemini2's repair, Codex2 approved `2231e2c3b78798f620d2e9ac5991c52f31682815` in generation `03ebe1bb4dfe45c1817fe4ba9430294c`. The parent still records that SHA in `candidate_sha`, `reviewed_sha` and `ci_sha`, with `ci_status=failure`. [Run 45129839788](https://github.com/ajoe734/drts-fleet-platform/actions/runs/45129839788/job/137591704459) found two inline translation violations. Commit `97f04db505e04fb5a68256f7db37d77c270d2d00` moved the copy into `PAY_T`.

PR #3399 subsequently merged into `dev` on 2026-11-24 at 16:04:05 UTC as `06a099d53284f5c22e396bfb96d935bbe6da274e`. [CI 45416094707](https://github.com/ajoe734/drts-fleet-platform/actions/runs/45416094707) and [integration 45416095783](https://github.com/ajoe734/drts-fleet-platform/actions/runs/45416095783) on the final head reported 36 successful and 14 skipped checks. The merge is an ancestor of both the December 9 baseline and the December 13 baseline below. All nine files changed by the merge match the final head byte for byte.

Five of those nine files differ from the approved version. This comparison is restricted to PR #3399's files because the branch also incorporated trunk changes. It supersedes the narrower interpretation in `.local/completion-20261129/pax-native-3ds-reconciliation.json`. The December 5 comparison is in `.local/supervisor-monitor-20261202/20261205-pax-3ds-3399-final-merged-head-review-gap.json`.

- `apps/passenger-app/app/+native-intent.ts` — In configured mode, `redirectSystemPath` handles the exact payment URI with `initial ? "/" : ""`. Cold start opens the app normally. That route alone does not demonstrate arrival at the correct account's payment methods.
- `apps/passenger-app-web/components/payment/payment-methods-screen.tsx` — The earlier screen already read the status. `PaymentMethodsScreen` now initializes it to null and reads it in a post-mount effect. Both `identityFence` callers consult `readReturnStatus()` immediately. Starting `bind` or `change` (default or delete) clears the previous notice.
- `apps/passenger-app-web/lib/payment/translations.ts` — `PAY_T` supplies the return link and notices.
- `apps/passenger-app/tests/unit/payment-bootstrap-flow-20261107/native-payment-bootstrap-flow.test.tsx` — The Stage wire format and legacy session cases use simulated transport.
- `tests/unit/pax-web-payment-ui-20261009/native-payment-return.test.tsx` — Check the cold-start and unrelated URI cases, anonymous account response, hydration and notice clearing.

The HTML path in `apps/passenger-app-web/app/api/passenger-app/[...path]/route.ts` (`forward`) redirects with HTTP 303 and maps the response to `completed`, `failed` or `unknown`. In `apps/passenger-app-web/app/account/payment-methods/page.tsx`, the zero-argument `PaymentMethodsPage` passes the fixed `drtspassenger://payment-methods/return` URI to the screen. Web `readOwnedMethods` checks account identity around `getMethods`.

In `apps/passenger-app/lib/platform/native-passenger-platform-ports.ts`, `createNativePassengerPaymentBrowser` reports a return or cancellation. In `apps/passenger-app/components/payment/native-payment-methods-screen.tsx`, `verify` calls `readBack` and `resolved` compares the outstanding intent with the server list. These are source observations for the reviewer. The parent key remains open.

## Supervisor disposition and readback

On December 9 the worker's two parent writes were denied. The December 10 hold prevented helper completion from defaulting the parent to `todo` while the resolution was missing. See `unblock_parent_resolution_fields` and `apply_unblock_parent_resolution` in `tools/development-orchestrator/bin/ai_status.py`.

Supervisor recorded the parent update at 2026-12-13 10:34:44 UTC. The release CLI read both cards back with matching `blocked`, `Codex2` and identical full text, including the December 13 addendum. That text is 1,868 characters (2,026 UTF-8 bytes), SHA-256 `55b2707f10390fd1cf0c4119eb673588f7c149a41664d591fef9f9d9314d1839` without an added newline. The corrected 1,771-character December request is historical. Replaying it would discard the addendum.

Repeat this read-only check with the dispatched release CLI immediately before handoff. Stop on any mismatch.

```bash
PARENT=PAX-NATIVE-3DS-RETURN-TO-PAYMENT-METHODS-20261123
HELPER=${PARENT}-UNBLOCK-PLANNING-DECISION
jq -en --slurpfile h <("$STATUS_CLI" show "$HELPER") --slurpfile p <("$STATUS_CLI" show "$PARENT") '
  ($h | length) == 1 and ($p | length) == 1 and
  $h[0].helper_parent == $p[0].id and
  $h[0].resolved_parent_status == "blocked" and $p[0].status == "blocked" and
  $h[0].resolved_parent_waiting_for == "Codex2" and $p[0].waiting_for == "Codex2" and
  ($p[0].next | type == "string" and length > 0 and length <= 4000) and
  $h[0].resolved_parent_next == $p[0].next'
```

## Planning PR history and verification

Gemini2 reopened Claude's `53e892acb8c1c8d6d6e9d685b20edd796503892c` on December 10 (helper outcome `gemini2-20261210T000631Z-fc7fb9cd`). Run `48437006266` passed. Runs `48436987720`, `48436987777` and `48437006861` were cancelled. Claude pushed the F2/F3 correction `3a40f9e16015b9fec1cf2320023f6314b375a5ae` and held for F1. Its local branch, remote branch and PR #3728 matched. [CI 48438103865](https://github.com/ajoe734/drts-fleet-platform/actions/runs/48438103865) and [integration 48438103890](https://github.com/ajoe734/drts-fleet-platform/actions/runs/48438103890) reported 36 successful and 15 skipped checks. The PR had no GitHub review at takeover.

The base moved 74 commits from `2cbc33560966871bcdb1e38f904ef737bb4f55c7` to `a9fe501a14bc84e17fd06f0c7728892095e9c16d`, including changes to both CI workflows. Codex preserved both published commits in anchor `0f592c6f274291a91d2d5b9aca28856a9d4c159f` on `codex/pax-native-3ds-return-to-payment-methods-20261123-unblock-planning-decision`. The existing PR uses `claude/pax-native-3ds-return-to-payment-methods-20261123-unblock-planning-decision`. The new head requires its own CI and Gemini review.

### §0.7 evidence

Evidence paths below are relative to the repository's machine-truth root. Earlier records are under `.local/pax-native-3ds-payment-methods-planning-20261209/`. December 13 readbacks are under `.local/pax-native-3ds-payment-methods-planning-20261213/`.

| Finding or requirement       | Change and evidence                                                                                                  | Check and result                                                                                                                                                                                               | Remaining work                                                                                         |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| F1 · parent update           | Missing resolution at reopening → Supervisor recorded all three fields. Historical denials in `guarded-writes.json`. | Release `47612d0a153f` CLI `show` for each card, full comparison above, exit 0. See `initial.json`.                                                                                                            | Repeat before handoff. Keep the parent blocked.                                                        |
| F2 · request integrity       | Placeholder → exact historical request in `supervisor-request.json`. Removed obsolete write instructions.            | `jq -e '.helper_metadata.resolved_parent_next == .parent_next'` exited 0. `readback.py` also verified the historical prefix and current addendum.                                                              | Use the complete live text.                                                                            |
| F3 · source and approval     | Qualified the approval, identified routing and notice changes, separated reviewer and bus duties.                    | `git diff 2231e2c3b 886eb4191` on the nine merged paths, ancestry and blob checks via `history.py`, exit 0. See `history.json` and `3399-readback.json`.                                                       | Codex2 review of the final parent head.                                                                |
| Decision and follow-up       | Retained existing contract, scope, key and release ownership.                                                        | Parent acceptance and source compared above. All 13 sizes and SHA-256 values in `source-inventory.json` matched, exit 0.                                                                                       | Device and ECPay Stage evidence remains with the original release controller.                          |
| Planning commit, push and PR | Single document on PR #3728. Prior results in `3728-before.json`, `3728-previous-runs.json` and `anchor.txt`.        | `git diff --check`, Prettier, canonical consistency, trailers and runtime mirror checks exited 0 on the document revision identified in `local-checks.log`. See `publication.json` for branch and PR identity. | Bind handoff, CI and independent Gemini review to the new head. Integration belongs to the GitHub bus. |

This change only updates the planning record. No product behavior was modified or exercised on the VM. There is no new runtime, device, transaction or deployment evidence.
