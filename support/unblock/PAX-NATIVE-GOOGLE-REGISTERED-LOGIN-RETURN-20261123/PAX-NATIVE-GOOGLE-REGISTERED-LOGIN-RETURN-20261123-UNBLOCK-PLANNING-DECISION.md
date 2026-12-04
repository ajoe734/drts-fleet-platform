# PAX native Google return — planning disposition

Task: `PAX-NATIVE-GOOGLE-REGISTERED-LOGIN-RETURN-20261123-UNBLOCK-PLANNING-DECISION`

Parent: `PAX-NATIVE-GOOGLE-REGISTERED-LOGIN-RETURN-20261123`

Owner/reviewer: Codex/Codex2; parent remains Claude/Codex2.

Readback date: 2026-11-30 UTC.

## Decision and boundary

There is no missing OAuth product/contract choice to invent. The parent has an
approved, CI-green, merged implementation and an outstanding external acceptance
prerequisite. Choose the helper's **explicit follow-up** disposition: retain the
existing contract, required acceptance and parent `blocked` status, and route the
specific registration/configuration/package/device evidence to the original
release controller through Supervisor. No scope cut, acceptance waiver, new
provider, native-client migration, security gate or product-code change is approved.

The existing required key remains:
`google_web_client_production_compatible_mobile_sign_in_returns_to_same_passenger_native_session`.
Neither code review, a registered app scheme, a signed package, a unit-test pass
nor a planning merge independently satisfies it. The parent acceptance explicitly
uses controlled-provider simulation and excludes real-user accounts. This helper
does not authorize real-user authentication or introduce a new live-account test.

Only this task's specified planning artifact is changed. Unresolved external
delivery is already recorded on the parent task; it is not a new backlog item or
an unresolved product choice requiring a different product decision. Preserve
the original parent verification artifact and its complete findings/history.

## Verified implementation and publication identity

| Item                    | Evidence and interpretation                                                                                                                                                                                                                                                                                                     |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Frozen parent candidate | `2e67328e8dabe915c67156ce6ab7a4c4ae78dc7c`, branch `fix/pax-native-google-return-trailer-20261123`, generation `554b669cd943449d9c9bb862c86e00b5`. This helper does not change it.                                                                                                                                              |
| Published parent        | [PR #3411](https://github.com/ajoe734/drts-fleet-platform/pull/3411), merged 2026-11-23T15:54:28Z; separate squash merge `e21f4c4fd081017431dbfac07b41a0b3bcd4e860`. `gh pr view 3411` independently confirms candidate head and merge.                                                                                         |
| Review/CI               | Current release `show` reports matching candidate/reviewed/CI SHA, `ci_status: success`. Codex2's 2026-11-30 review records 150 focused tests and simulation limits. Fresh GitHub readback reports 61 SUCCESS/39 SKIPPED, no pending or failed checks. These are existing parent results, not new product tests by this helper. |
| Required acceptance     | Parent remains blocked, without evidence satisfying its required key. The original 2026-11-23 connection readback remains `required_acceptance_satisfied: false`; it is historical evidence, not a fresh query of today's EAS/cloud configuration.                                                                              |

The prior source finding R1 (accepted alternate native URI returned to the
canonical URI instead) was independently reproduced/repaired in the parent's
verification history. The 2026-11-30 review confirms it remains repaired on the
frozen candidate. Do not reopen source or repeat its repair solely because
production/device evidence is missing.

## Actual contract and callers checked

| Source / symbol                                                                                                                                        | Existing behavior retained                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AI_COLLABORATION_GUIDE.md` §0.5, §0.7, §2 and §5                                                                                                      | Machine truth, same-SHA evidence, original ownership and distinct external acceptance remain authoritative. A helper cannot waive a parent's acceptance.                                                                                                                                                                                                                                                                                           |
| `apps/api/src/modules/passenger-app/oauth/oauth-provider.config.ts`: `resolveOAuthProviderRedirectUri`, `encodeNativePassengerOAuthState`              | Native request must be exactly allowlisted and supported. Google uses a selected allowlisted HTTPS provider callback; native return target is encoded in state. HTTPS selection prefers the Google callback path, with an existing fallback to another eligible HTTPS entry. Operator must read back the **actually selected exact URI**, not merely prove an HTTPS entry exists. Other providers/direct Web callbacks retain their existing path. |
| `apps/api/src/modules/passenger-app/oauth/passenger-oauth.service.ts`: `start`, `callback`, `exchangeCode`                                             | `start` stores the provider redirect URI and hash over the full bound state; authorization and token exchange use that transaction URI. Existing PKCE, state, nonce, expiry, one-time consumption, link ownership and session checks remain required.                                                                                                                                                                                              |
| `apps/passenger-app-web/app/auth/native-oauth-return.ts`: `buildNativePassengerOAuthReturnUrl`; callback `[provider]/page.tsx`: `OAuthCallbackContent` | Google HTTPS page returns code/error and state to the bound supported native URI, with an interactive fallback anchor. Native path does not consume Web BFF cookies; existing Web login retains its own transaction/session.                                                                                                                                                                                                                       |
| `apps/passenger-app/components/auth/passenger-login-screen.tsx`: `oauth`, `callbackFields`                                                             | Normal native entry calls `session.oauthStart`, opens `browser.openAuthSession(start.authUrl, callbackUri)`, validates returned state/URI, sends the original transaction ID to `session.oauthCallback`, then `readAccount`. Cancellation does not create a successful login.                                                                                                                                                                      |
| `docs/03-runbooks/passenger-app-native-release-runbook.md`: inputs, Google callback contract and hosted evidence                                       | App embeds its actual API URL and native callback in the selected configured EAS environment. API allowlist includes native and Google-registered HTTPS callback separately. Build/install/device proof is distinct from JS checks and provider registration.                                                                                                                                                                                      |

The Phase 1 L1 documents and extracted execution-rule OAuth/login searches do
not supply a competing Google-native client/registration decision. The specific
parent acceptance and existing implementation above are the applicable detailed
contract. No older Phase 1 summary or historical signing result overrides them.
Payment returns, Web BFF binding and other providers are outside this repair.

## Concrete next step for the original release controller

1. **Read existing evidence first.** Supervisor coordinates the existing release
   controller, cloud/account owner and native/device operator. Reuse valid
   receipts rather than rebuilding or requesting new access automatically. Keep
   parent owner/reviewer Claude/Codex2; `waiting_for: Codex2` is the existing valid
   routing lane, not an assertion that Codex2 owns credentials or a device.
2. **Confirm registration and deployed routes.** Supply a redacted readback tying
   the actual configured Google Web client to its exact registered HTTPS URI,
   deployed passenger-web callback and API allowlist. Verify the URI actually
   selected by `resolveOAuthProviderRedirectUri` and used for both authorization
   and exchange; verify the native target is separately allowlisted. Do not
   print client secrets, tokens, authorization codes or full state. A sample
   hostname or app scheme in Info.plist is insufficient.
3. **Tie the package to the release.** Identify the immutable deployed source
   containing the reviewed implementation, plus the configured packaged app's
   source SHA, platform/profile, artifact hash and embedded public API/native
   callback configuration. Confirm app scheme and API origin match the intended
   environment. The historical signed `d26f09f5ed102bbb580347b787c3f662ca22dced`
   package predates the fix, and its readback found missing API/callback inputs;
   it cannot prove the new return path. If new deployment/build is required,
   the original authorized operator follows existing shared-dev/hosted native
   rails and checks live target variables; this helper dispatches neither.
4. **Obtain the missing device result outside this VM.** From the packaged app's
   normal Google login entry, preserve the original controlled-provider boundary:
   no real-user account call. Record the confirmed release/package identity,
   platform/device, normal return to the requesting session and its API account
   readback, user cancellation and preserved Web behavior. Explicitly separate
   actual client-registration/configuration readback, device observations and
   provider/store mocks. Existing controlled-provider tests support the contract
   but cannot be relabeled as physical-device proof. If a lawful controlled
   device setup is absent, record that exact missing setup under the original
   release coordination; do not invent credentials or a new provider mode.
5. **Resume acceptance only on new actionable evidence.** The original authorized
   acceptance actor records the existing key through the current release CLI
   after matching the receipts to the confirmed release. Keep all original
   required acceptance conditions. Missing evidence is not a reason to redispatch
   source repair or repeatedly ask the owner to accept the same merged code.
   Any requested waiver/scope change would require an explicit user decision;
   none is assumed or requested by this disposition.

No product/dev/preview/browser/E2E/PG/Compose service is started on this VM.
No deployment, Google/Expo account mutation, native build, device test or real
provider/account login is performed by this helper.

## Supervisor disposition and readback

Supervisor recorded the blocked parent disposition on 2026-12-01 UTC. The parent and helper were read back again on 2026-12-02 UTC. The parent still routes to Codex2, and its next step matches the helper’s recorded disposition. The existing native sign-in acceptance remains with the original release controller.

### Original write attempt

Both necessary writes were attempted with `AI_NAME=Codex`, the original dispatch
fence and the specified release CLI. Each exited **1**:

| Write                                                                                     | Actual rejection                                                     | Effect                            |
| ----------------------------------------------------------------------------------------- | -------------------------------------------------------------------- | --------------------------------- |
| `note` on the parent with the concrete next step                                          | `Dispatched worker cannot mutate a different task`                   | Parent next not updated.          |
| `assign` on this helper, retaining Codex/Codex2, with blocked parent disposition metadata | `Dispatched workers must use their assigned task lifecycle commands` | Helper disposition not persisted. |

Before/after task slices compare equal. This is the repository's role guard,
not an approval request to the user. Worker does not remove dispatch variables,
impersonate Supervisor or directly edit machine-truth JSON/logs. Source:
release `control_plane/usecases/task_board_commands.py`,
`TaskBoardCommandExecutor._guard_worker_command`.

The release `bin/ai_status.py` functions `unblock_parent_resolution_fields` and
`apply_unblock_parent_resolution` default a helper's parent disposition to
`todo` when none is persisted. Handoff alone does not store `PARENT_*` values;
passing them only in the owner's handoff environment cannot protect a later
merge transaction. Therefore **do not hand off or merge this helper until
Supervisor persists the blocked disposition and matching parent next and the
owner reads them back**. Keep all frozen candidate/review/CI/merge evidence.

Durable request and guard evidence:
`/home/lupin/workspace/drts-fleet-platform/.local/pax-google-planning-20261130/`.
`supervisor-request.json` contains the exact 1400-character `parent_next` and:

```json
{
  "resolved_parent_status": "blocked",
  "resolved_parent_waiting_for": "Codex2",
  "resolved_parent_next": "<same exact parent_next from supervisor-request.json>"
}
```

The following sequence is for the **genuine non-worker Supervisor context**,
using the current release CLI. Re-read both tasks first. If status, evidence or
roles have advanced, reconcile instead of replaying this snapshot. Preserve all
other fields, scopes and acceptance; let the completion lifecycle set
`resolved_parent_at`.

```bash
CLI=/home/lupin/workspace/drts-fleet-platform/.artifacts/releases/orchestrator-3d94cf013c41/tools/development-orchestrator/bin/ai-status.sh
REQUEST=/home/lupin/workspace/drts-fleet-platform/.local/pax-google-planning-20261130/supervisor-request.json
PARENT=PAX-NATIVE-GOOGLE-REGISTERED-LOGIN-RETURN-20261123
HELPER=PAX-NATIVE-GOOGLE-REGISTERED-LOGIN-RETURN-20261123-UNBLOCK-PLANNING-DECISION
"$CLI" show "$PARENT"
"$CLI" show "$HELPER"
TASK_METADATA_JSON=$(jq -c '.helper_metadata' "$REQUEST") \
  AI_NAME=Supervisor "$CLI" assign "$HELPER" Codex Codex2
AI_NAME=Supervisor "$CLI" note "$PARENT" "$(jq -r '.parent_next' "$REQUEST")"
"$CLI" show "$PARENT" | jq '{id,status,next,waiting_for,candidate_sha,reviewed_sha,ci_sha,merge_sha}'
"$CLI" show "$HELPER" | jq '{id,status,resolved_parent_status,resolved_parent_waiting_for,resolved_parent_next}'
```

After successful matching readback, owner verifies helper local/remote/PR heads
agree, then hands that exact helper SHA to Codex2. The parent remains blocked
for the original external prerequisites even after this planning helper merges.

## §0.7 finding and acceptance evidence

| Finding / acceptance                                                | Source and disposition                                    | Before → this round                                                                | Verification and evidence                                                                                                                                                   | Still pending                                                                                                     |
| ------------------------------------------------------------------- | --------------------------------------------------------- | ---------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Resolve/route missing product or contract decision; record decision | Parent task slice, actual callers above; this packet      | Generic planning label → explicit external release coordination; contract retained | Current release `show` exit 0; source inspection; `source-inventory.json` records existing evidence path/size/SHA-256 without copying it                                    | No product behavior change; behavioral old/new reproduction is inapplicable to this document-only helper          |
| Scope cut or explicit follow-up                                     | Concrete next steps 1–5 above                             | No scope cut; original required key and no-real-user boundary retained             | Cross-checked parent acceptance, runbook, historical connection readback and latest reviewer findings                                                                       | Actual registration/deployed configuration/packaged device receipts remain external                               |
| Update parent with concrete next; safe helper disposition           | Guarded writes and Supervisor request above               | Two exit-1 rejections, before/after tasks unchanged                                | `guarded-writes.json`, `task-slices-before.json`, `supervisor-request.json`                                                                                                 | **Not satisfied:** genuine Supervisor must persist both writes and owner must read them back before handoff/merge |
| Task-scoped commit/push/PR evidence                                 | Only this specified packet on assigned branch             | Anchor and ordinary push; draft PR prepared for reviewability                      | Exact SHA/remote/PR identity and completed document checks in `publication.json` / `document-checks.json` under evidence root; actual identity also reported in helper next | Candidate handoff held for machine-truth writes; independent review/hosted CI/merge pending                       |
| Parent required acceptance                                          | Parent's frozen source and original verification artifact | Existing code/CI/review/merge preserved; no acceptance credit claimed              | Existing 2026-11-30 Codex2 review, PR #3411 readback and historical connection receipt                                                                                      | **Not satisfied:** this packet and its checks do not supply external/device acceptance                            |

Existing evidence is not duplicated. `source-inventory.json` records hashes and
sizes for the original redirect-contract/connection readbacks, parent verification
history, head-freeze readback and reviewer PR readback. `/` had 112 GiB free
before this small evidence delta. No repository copy or temporary worktree is
created. All launched document checks must finish and their results be recorded
before the owner yields; failed guarded writes remain distinct from passed
document checks. Parent product suites are not rerun for this planning change.
