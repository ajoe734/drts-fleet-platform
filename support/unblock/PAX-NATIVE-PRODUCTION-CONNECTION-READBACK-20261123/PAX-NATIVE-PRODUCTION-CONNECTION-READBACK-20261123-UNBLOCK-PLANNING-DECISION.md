# PAX-NATIVE-PRODUCTION-CONNECTION-READBACK-20261123-UNBLOCK-PLANNING-DECISION

**Decision on 2026-12-13 — keep the parent blocked and route the remaining evidence to the release controller.** The existing product contract stands. This planning delivery grants no acceptance credit and makes no scope cut.

- Parent `PAX-NATIVE-PRODUCTION-CONNECTION-READBACK-20261123` remains a noncanonical verification task owned by Gemini2, reviewed by Codex2, with `status=blocked` and `waiting_for=Codex2`. Its source is `PAX-NATIVE-STORE-20261009` at `d26f09f5ed102bbb580347b787c3f662ca22dced`.
- The parent still requires `configured_native_production_api_and_callback_work_on_confirmed_release`. Signing passed for iOS Build 5. Production connection and login return remain unverified.
- Codex2 continues the planning helper on `codex2/pax-native-production-connection-readback-20261123-unblock-planning-decision` from `dev` at `a9fe501a14bc84e17fd06f0c7728892095e9c16d`. Pi independently reviews the new candidate. [PR #3722](https://github.com/ajoe734/drts-fleet-platform/pull/3722) and its original Gemini2 commit remain in the history (§3.2).
- Supervisor's 12/13 note limits this work to planning. The release controller must independently check current conditions. The endpoint responses, GitHub settings and build inventory below describe the **2026-12-09** evidence. This update made no live production requests and authorizes no deployment, permission change, message delivery, transaction, paid build or store submission.

## 1. Decision and supporting evidence

### 1.1 Preserve the report and distinguish the release gates

The parent retains generation `16c9062cf36044a09b6620a9e49e1524` and `candidate_sha`, `reviewed_sha` and `merge_sha` all equal to `not_applicable`. Two versions of `.local/system-release-20261123/passenger-native-production-connection-verified.json` appear in the record.

| Record                                                                                     | Bytes | SHA-256                                                            | What it establishes                                                                                              |
| ------------------------------------------------------------------------------------------ | ----: | ------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------- |
| Codex2 approval at 2026-11-23T05:09:57Z in the parent’s `worker_outcomes`                  | 31728 | `521f1f49ca47a880c8d48d9f90a42ca076b95efb69cc118485182baac8eef698` | Review of the gap report only. Historical hash from the approval.                                                |
| File generated at 2026-11-23T06:16:00Z, cited by the 12/09 decision and rechecked on 12/13 | 36338 | `8a912aaa473ad339ffa99a9f692b865a4a6e0770b710949ff29624c9d31f7f8f` | Later report, with `required_acceptance_satisfied=false`. The earlier review does not certify these later bytes. |

The §1.1 report and [Build 5 workflow](https://github.com/ajoe734/drts-fleet-platform/actions/runs/45108058264) record `com.cctechsupport.drts.passenger` version `0.1.0 (5)`, the `drtspassenger` scheme and 948/948 verified Mach-O code slots. The recorded Hermes bundle (`4059305` bytes, SHA-256 `62d1defdfe714f4be4e45c5aeefbdf84d9bbf20d6d0b5aa9eb3af2a9a7137fb4`) had configured mode with both public connection values compiled to `undefined`. The bootstrap error follows from the source in §2.1. No device launch is inferred.

#### Source prerequisites

All three merge commits below are ancestors of the 12/13 planning base. The respective release and device checks remain separate.

- `PAX-PAYMENT-BINDING-SESSION-WEB-NATIVE-WIRE-20261123` · [PR #3389](https://github.com/ajoe734/drts-fleet-platform/pull/3389) (head `66c87a8fa9c899bdd8c8b4ba9ad592903bcadb3e`, merged `2026-11-23T07:03:42Z` as `79ffc7e6fc45a5aca093ea33bbfafc4bfea7c237`, task archived).
- `PAX-NATIVE-GOOGLE-REGISTERED-LOGIN-RETURN-20261123` · [PR #3411](https://github.com/ajoe734/drts-fleet-platform/pull/3411) (head `2e67328e8dabe915c67156ce6ab7a4c4ae78dc7c`, merged `2026-11-23T15:54:28Z` as `e21f4c4fd081017431dbfac07b41a0b3bcd4e860`, planning disposition merged via [PR #3498](https://github.com/ajoe734/drts-fleet-platform/pull/3498), [PAX-NATIVE-GOOGLE-REGISTERED-LOGIN-RETURN-20261123-UNBLOCK-PLANNING-DECISION.md](../PAX-NATIVE-GOOGLE-REGISTERED-LOGIN-RETURN-20261123/PAX-NATIVE-GOOGLE-REGISTERED-LOGIN-RETURN-20261123-UNBLOCK-PLANNING-DECISION.md)). Source is merged. The task remains `blocked` for external Google Web client registration / deployed callback readback and packaged device return proof.
- `PAX-NATIVE-3DS-RETURN-TO-PAYMENT-METHODS-20261123` · [PR #3399](https://github.com/ajoe734/drts-fleet-platform/pull/3399) (head `886eb4191410a4ca6f4688f736402fe6bb9d16e8`, merged `2026-11-24T16:04:05Z` as `06a099d53284f5c22e396bfb96d935bbe6da274e`). Source is merged. The task remains `blocked` for `Codex2` same-SHA review reconciliation between final head `886eb4191410a4ca6f4688f736402fe6bb9d16e8` and pre-existing `reviewed_sha: 2231e2c3b78798f620d2e9ac5991c52f31682815` plus real-device ECPay Stage return proof.
- `PROD-REVIEWED-RELEASE-INVENTORY-EXECUTION-20261123` · The archived task covers partial reporting from `production-readonly-inventory.yml` run [46259948343](https://github.com/ajoe734/drts-fleet-platform/actions/runs/46259948343) (`2026-11-29T11:59:47Z`, `release/v2026.11.29.0` @ `a75db6b9c21a06a29765dae5d46f7538168dea5b`). The workflow itself reported failure. The downstream task `PROD-INVENTORY-AUDIENCE-AND-AGENCY-20261123` remains `blocked` (`waiting_for: Pi`, planning disposition merged via [PR #3486](https://github.com/ajoe734/drts-fleet-platform/pull/3486), [PROD-INVENTORY-AUDIENCE-AND-AGENCY-20261123-UNBLOCK-PLANNING-DECISION.md](../PROD-INVENTORY-AUDIENCE-AND-AGENCY-20261123/PROD-INVENTORY-AUDIENCE-AND-AGENCY-20261123-UNBLOCK-PLANNING-DECISION.md)) with `403` on backendServices/serverless-NEGs, `IMAGE_CONTRACT` on `drts-api`/`bank-console-web`, and `404` on `agency-portal-web`.

#### Hostname and build evidence as of 2026-12-09T18:34Z

The 11/23 and 12/03 observations recorded HTTP 500 from the provider route. On 12/09, `GET https://api.smarttransport.tw/api/passenger-app/auth/providers` returned HTTP 200 with `["email","phone"]`. Its candidate SHA `4f2bae1be87d5a7aac64e8a7a7e8983dfe5b22a5` matched the health response, the passenger web route and [Deploy — Dev run 48308100487](https://github.com/ajoe734/drts-fleet-platform/actions/runs/48308100487). The health response listed shared-dev origins. The [custom-domain runbook](../../../docs/03-runbooks/smarttransport-tw-custom-domains.md) §1 maps that hostname to `drts-dev-api` in `drts-dev-devcc-20260825`.

The recorded `PROD_RUNTIME_API_ORIGIN` pointed at the same hostname. That response cannot establish service in `drts-prod-devcc-20260825`. Do not rebind shared-dev, relax private API access or point a production package at the shared-dev route.

The 12/09 inventory found no further production build after Build 5 in the hosted workflow. Runs `46342251126`, `46738430734`, `47022712026`, `47034471430` and `47039777776` used configured preview. Simulator runs `47291521041` and `47377663845` also supply no production package evidence. The recorded GitHub variable inventory cannot establish which values reached EAS, the remote bundler or a deployed API.

The 12/09 inventory recorded no successful Deploy — Prod run. Its [last recorded run](https://github.com/ajoe734/drts-fleet-platform/actions/runs/25988293601) failed. The archived read-only report covers partial observations only.

### 1.2 Scope and triage

The 2026-12-09T18:29:21Z Chairman triage identified outdated prerequisite text and routed the reconciliation to Gemini2 and Claude. The task adds no new product or contract decision. The [Phase 1 PRD](../../../phase1_prd_detailed_v1.md) requires that passengers can book through the app. The release runbook and parent specification define the outstanding evidence.

The acceptance requirements on `PAX-NATIVE-GOOGLE-REGISTERED-LOGIN-RETURN-20261123`, `PAX-NATIVE-3DS-RETURN-TO-PAYMENT-METHODS-20261123`, `PAX-NATIVE-STORE-20261009`, `PROD-INVENTORY-AUDIENCE-AND-AGENCY-20261123`, `SR-LIVE-ENTRY-001`, and `SR-ACCEPT-001` remain unchanged. This helper changes one planning document. It does not change the product, workflow, release authority or environment.

## 2. Source and evidence inventory

### 2.1 Release contract checked against the 12/13 baseline

- [Native configuration](../../../apps/passenger-app/lib/config.ts) · In configured mode, `readNativePassengerBootstrapConfig` throws `passenger_connection_unconfigured` if either trimmed public connection value is empty. [NativePassengerBootstrap](../../../apps/passenger-app/lib/bootstrap.tsx) renders `passenger-bootstrap-unavailable` on failure. [redirectSystemPath](../../../apps/passenger-app/app/+native-intent.ts) distinguishes the OAuth callback from `drtspassenger://payment-methods/return`.
- [EAS profiles](../../../apps/passenger-app/eas.json) · The production profile selects the production environment, Store distribution and configured mode. [The hosted workflow](../../../.github/workflows/build-passenger-native.yml) runs [check-build-connection.mjs](../../../apps/passenger-app/scripts/check-build-connection.mjs) in the selected EAS environment before queueing. The script checks mode and nonempty values. It cannot establish the origin's identity or final bundle contents.
- [PassengerNativeAuthClient.getProviders](../../../packages/passenger-client/src/native/raw-auth.ts) calls [PassengerOAuthController.providers](../../../apps/api/src/modules/passenger-app/oauth/passenger-oauth.controller.ts) at `GET /api/passenger-app/auth/providers`. [PassengerOAuthService.start](../../../apps/api/src/modules/passenger-app/oauth/passenger-oauth.service.ts) checks the requested URI against the [exact allowlist](../../../apps/api/src/modules/passenger-app/oauth/oauth-provider.config.ts). For Google Web OAuth, `resolveOAuthProviderRedirectUri` selects an HTTPS redirect and `encodeNativePassengerOAuthState` binds the native return. Verify the exact registered HTTPS URI independently.
- [Production release configuration](../../../operations/verification/production-release-rail/rail.cjs) checks configured provider callbacks and gives the passenger web BFF a server-side API origin and audience. [Public entry verification](../../../operations/verification/production-release-rail/public-entry.cjs) checks the passenger web route against `expectedProviders`. The [native release runbook](../../../docs/03-runbooks/passenger-app-native-release-runbook.md) requires an actual passenger API base reachable by the app. A passing web check alone cannot establish it.

### 2.2 Existing evidence

The original 12/09 planning delta is `.local/system-release-20261123/pax-native-production-connection-unblock-planning-20261209.json` (`9288` bytes, SHA-256 `adf75702a605f10402226a6efa85abc38ed2a9091ac10f66c518e5126cd4043e`). It contains the historical HTTP, variable, workflow, prerequisite and dispatch-guard observations.

| Existing Evidence Path (relative to `/home/lupin/workspace/drts-fleet-platform`)            | Bytes | SHA-256                                                            |
| ------------------------------------------------------------------------------------------- | ----: | ------------------------------------------------------------------ |
| `.local/system-release-20261123/PAX-NATIVE-PRODUCTION-CONNECTION-READBACK-20261123.json`    |  4373 | `8c7cc2b01299b03e8f3f571933b5b159014045535bda1b4a1f50d360c2c52c70` |
| `.local/system-release-20261123/passenger-native-production-connection-verified.json`       | 36338 | `8a912aaa473ad339ffa99a9f692b865a4a6e0770b710949ff29624c9d31f7f8f` |
| `.local/system-release-20261123/passenger-native-existing-production-entry.json`            |  1621 | `5aecaa6141d1e345942ff414537bd216dedd5db5af1b57186afebd70c5a2b40c` |
| `.local/system-release-20261123/pax-ios-build5-connection-inputs.json`                      |  2122 | `d198fa34270bb2f9dc4e16ed756127f8d61707dc7e344cd68f30b7c7e699dcf4` |
| `.local/system-release-20261123/native-build5-existing-app-config-behavior.json`            |   546 | `37bf62d4db2aa2a7f8bd5a716a629f33acd23b22672b54642b1da83f98fdae09` |
| `.local/system-release-20261123/passenger-native-google-authorized-redirect-contract.json`  |  1664 | `21c35df79cb9b560b0f1a94318d5c2e72509fbc5d4407a024344c2e79b2d2794` |
| `.local/system-release-20261123/native-payment-web-return-contract.json`                    |  1391 | `48676dd636af7b2f47a324e7acf6ce5b665b92785e544946fcf44059c9c66575` |
| `.local/supervisor-monitor-20261202/1813-passenger-native-production-and-3ds-readback.json` |  4051 | `8adcf96aa7dc8c8b76eb7ec9607220453a4a5568db81577ce8c30221870f0a18` |
| `.orchestrator/chair-reviews/20261209T182921Z-gemini2.json`                                 |  6637 | `14c3284eac96a21c3da022b07df3374cdb3031c49abb982a30e9c824c1a38db0` |
| `.orchestrator/chair-reviews/20261209T182921Z-gemini2.md`                                   |  9632 | `4bbf60a3fc537116c0afc78f11d30af085e638632d21484d859e4afcf490b1ee` |

The original [PR #3722](https://github.com/ajoe734/drts-fleet-platform/pull/3722) also has a Supervisor request at `.local/system-release-20261123/pax-native-production-connection-unblock-supervisor-request-20261209.json` (`4382` bytes, SHA-256 `227b9cd04ff10898a90955a9f40dce52d3f68aa5961a6272aef42b8cc7e9585c`). Its suggested assignment and shorter parent message are historical. Do not replay them.

## 3. Parent follow-up and review

### 3.1 What the release controller still needs

1. **Identify the production route.** The original cloud and release owners handle `SR-LIVE-ENTRY-001` and `PROD-INVENTORY-AUDIENCE-AND-AGENCY-20261123` under their existing authority. Recheck the production passenger API origin, deployed project, revision and SHA, then obtain the actual HTTP 200 provider list from that route. Reconcile `PROD_PASSENGER_APP_ORIGIN`, `PROD_PUBLIC_ENTRY_CONFIG_JSON` and `PROD_OAUTH_REDIRECT_ALLOWLIST`, all absent in the 12/09 GitHub inventory. Check the deployed allowlist for `drtspassenger://auth/callback` and the registered HTTPS callback for every enabled web provider, including `/auth/callback/google` for Google.
2. **Reconcile the source.** The assigned reviewer Codex2 must reconcile the #3399 review at `2231e2c3b78798f620d2e9ac5991c52f31682815` with the merged PR's final head `886eb4191410a4ca6f4688f736402fe6bb9d16e8` on the 3DS task. Confirm the immutable release ref includes #3389, #3411 and #3399. This document makes no review decision on those tasks.
3. **Coordinate a single release build.** Once the route, callback and source are confirmed, the authorized release owner checks the existing EAS project `6d044e38-3c4a-4dce-890f-db368f13b37d` and its production environment. Supply verified values only if missing. Under the existing release process, coordinate one iOS production build of the confirmed ref via `build-passenger-native.yml`. Verify that `EXPO_PUBLIC_PASSENGER_API_BASE_URL` and `EXPO_PUBLIC_PASSENGER_OAUTH_CALLBACK_URI` reach the remote JS bundler and the signed package. Record only the necessary public fields or equality results.
4. **Collect independent receipts for that release.** Report signing, production connectivity and login separately. Real-device evidence must cover Google return to the requesting passenger session and ECPay Stage 3DS return with the verified order result and the same account's server-read payment methods. Keep the parent blocked for Supervisor disposition until the required evidence exists. Once Supervisor resumes the parent, Gemini2 updates the report for Codex2 review and the existing authorized acceptance process. Store submission remains outside scope.

### 3.2 Claude's reopen and Supervisor's recorded disposition

The original Gemini2 branch `gemini2/pax-native-production-connection-readback-20261123-unblock-planning-decision` started at `b02175d60d14a16ab740ed5496553947000caf47`. Its local ref, remote ref and draft PR #3722 head all matched `0b13d186891e3df425fbfaaa3906730ccec07a42` on 12/13. Claude reviewed helper generation `77170767ebb9413e848cfa33ab033c65`.

- The [GitHub bus](../../../tools/development-orchestrator/github_bus.py) can mark a draft ready when `sync_outbound` calls `upsert_review_pr` for a task in review. #3722 became ready at 2026-12-09T18:42:24Z before the parent disposition was stored. Claude reopened the task at 19:54:02Z after checking the content and evidence. The previous owner restored the draft. The [worker guard](../../../tools/development-orchestrator/control_plane/usecases/task_board_commands.py) rejected cross-task note and assignment attempts (both exit 1).
- In [ai_status.py](../../../tools/development-orchestrator/bin/ai_status.py), `transition_after_merge` calls `apply_unblock_parent_resolution`. A read-only call to `unblock_parent_resolution_fields` on the two task slices reproduced `todo` and a replacement message with the three fields omitted. The actual saved fields yielded `blocked`, `Codex2` and the complete parent message. The merge transaction owns `resolved_parent_at`.
- Supervisor updated the parent at 2026-12-13T10:34:44Z. The full message includes the original 2,232 characters plus the 12/13 qualification. It is 2,329 characters, 2,493 UTF-8 bytes, SHA-256 `99ebb94986642b80793bee8b6333f4387465c237c9a76c9ef0062e2a7ff0aef1` without an added newline. The parent still has no acceptance evidence.

Before handoff, compare both full strings and all routing fields again using the dispatch release. Stop on any mismatch. This read-only check uses `STATUS_CLI` from the dispatch.

```bash
set -euo pipefail
parent=PAX-NATIVE-PRODUCTION-CONNECTION-READBACK-20261123
helper=${parent}-UNBLOCK-PLANNING-DECISION
h=$("$STATUS_CLI" show "$helper")
p=$("$STATUS_CLI" show "$parent")
jq -en --argjson h "$h" --argjson p "$p" '
  $h.helper_parent == $p.id and
  $h.resolved_parent_status == "blocked" and $p.status == "blocked" and
  $h.resolved_parent_waiting_for == "Codex2" and $p.waiting_for == "Codex2" and
  $h.resolved_parent_next == $p.next and ($p.next | length) == 2329'
digest=$(jq -jr '.next' <<<"$p" | sha256sum)
test "${digest%% *}" = 99ebb94986642b80793bee8b6333f4387465c237c9a76c9ef0062e2a7ff0aef1
```

## 4. Verification ledger under AI_COLLABORATION_GUIDE.md §0.7

The 12/13 baseline advanced 75 commits from the original merge base and changed both [CI](../../../.github/workflows/ci.yml) and [integration CI](../../../.github/workflows/ci-integ.yml). Local sync commit `6191724c854b565ebbc936237da1dd35f60cbeac` retains the entire original candidate as its second parent. Only this planning file differs from the assigned baseline. The Codex2 branch needs its own PR because #3722 tracks the Gemini2 branch.

| Finding or acceptance              | Source and change                       | Original → current evidence                                                                                                                                                                                                                                                                                                           | Command and record                                                                                                                 | Outstanding                                                                          |
| ---------------------------------- | --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| 1. Route the decision              | §§1–2, native runbook and provider code | HTTP 500 → shared-dev HTTP 200 on 12/09. Neither proves production. All three source merges are in the new base.                                                                                                                                                                                                                      | Historical HTTP, variable and workflow reads in the 12/09 delta. `git merge-base --is-ancestor` for each merge exited 0 on 12/13.  | Release controller must establish the actual route.                                  |
| 2–4. Decision, scope and follow-up | §§1.1–1.2 and 3.1                       | No contract change or scope cut. Preserve separate release gates.                                                                                                                                                                                                                                                                     | Size and SHA-256 checks of all ten §2.2 files and the two 12/09 records passed. Source comparison and related task reads exited 0. | No product behavior changed. No new live test, build or device receipt.              |
| 5. Commit, push and PR             | §3.2 and this file on the Codex2 branch | #3722's earlier Smoke acceptance failure and cancelled jobs were superseded by [CI 48377074926](https://github.com/ajoe734/drts-fleet-platform/actions/runs/48377074926) and [integration 48377075047](https://github.com/ajoe734/drts-fleet-platform/actions/runs/48377075047). All four required checks passed for `0b13d186` only. | `git ls-remote` and `gh pr view 3722` exited 0. See the 12/13 record below for the new head, checks and PR.                        | Pi review and hosted results must match the new head. No approval or merge inferred. |
| 6. Claude reopen and parent update | §3.2, Supervisor disposition            | Missing metadata would reset the parent → saved fields preserve the complete next step.                                                                                                                                                                                                                                               | `ai-status.sh show` and the read-only resolution probe exited 0 under `orchestrator-47612d0a153f`. See `parent-before.json`.       | Repeat the full readback immediately before handoff.                                 |
| Parent acceptance key above §1     | Parent report and generation            | Build 5 signing passed. The configured connection and return remain unverified.                                                                                                                                                                                                                                                       | The recorded report hash matches the second row in §1.1. No acceptance entry exists.                                               | **Unsatisfied.** All §3.1 receipts remain required.                                  |

The 12/13 verification records are under `.local/system-release-20261123/pax-native-production-connection-unblock-codex2-20261213/` at the canonical root. `checks.log` records the commands, versions and exit codes for formatting, links, the readback, diff, trailers, consistency, classification and generated-file checks. `candidate.json` records the pushed SHA, PR identity and initial hosted runs. The task handoff and GitHub bus carry subsequent review and CI results.
