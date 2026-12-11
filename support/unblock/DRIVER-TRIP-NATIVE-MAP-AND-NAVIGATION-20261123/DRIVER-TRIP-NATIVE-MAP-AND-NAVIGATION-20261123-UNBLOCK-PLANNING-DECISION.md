# DRIVER-TRIP-NATIVE-MAP-AND-NAVIGATION-20261123 Unblock Planning Decision

## Scope

- Task: `DRIVER-TRIP-NATIVE-MAP-AND-NAVIGATION-20261123-UNBLOCK-PLANNING-DECISION`
- Parent: `DRIVER-TRIP-NATIVE-MAP-AND-NAVIGATION-20261123`
- Owner: `Claude`
- Reviewer: `Codex2`
- Decision date: `2026-11-30`

## Diagnosis

The chair's `blocked_task_triage` classified this parent as needing a
"missing product/contract decision." Reading the parent's live machine truth
and canonical source shows that classification is wrong for the current
state: there is no outstanding product or contract ambiguity left to resolve.

1. The product/contract decision was already made and already shipped. The
   task spec (`.local/system-release-20261123/DRIVER-TRIP-NATIVE-MAP-AND-NAVIGATION-20261123-native-scope.json`)
   fixes the semantics: native map providers only render pins when the device
   actually has a configured native capability; otherwise the driver app must
   still show address/coordinates and let the driver open existing external
   navigation, never falsely claim Google Maps is enabled, and must label an
   Apple Maps fallback honestly if used.
2. That semantics is implemented, merged, and independently re-reviewed at
   the exact same SHA: candidate `3e7499944834a7083a567994faf5448acce0a47e`
   (PR #3407) is `MERGED` (merge commit `a03be5c3a51110b482215dbe6eb5179e5ccec7e9`),
   own-head CI is green (`Smoke 45186627632`, `ci-integ 45186627905`), and
   Codex2's independent read-only review
   (`.local/system-release-20261123/driver-map-review-20261130-3e749994/review.json`,
   sha256 `646a50e9ddc1a337b28825f53ae4ec9f81cf013ab71c60822caa556ae7b59dab`)
   confirms every changed file matches the merged blobs and that the single
   `required_acceptance` key
   (`normal_driver_trip_uses_packaged_map_when_configured_and_coordinate_navigation_when_unavailable`)
   passes at the source/unit level (41 driver files / 611 tests, 13
   TripScreen/Web/native-project regression cases, 9 maps-SDK JS scenarios,
   36 simulated navigation handoffs; 2 AAPT2 cases skipped for lacking an
   Android SDK on this host, which is an environment limit, not a semantic
   gap).
3. The remaining gap the parent is actually blocked on is not a decision at
   all. It is the third bullet of the parent's own (pre-existing, unchanged)
   acceptance list: a **real signed native build** (Android APK with the
   actual `GOOGLE_MAPS_ANDROID_KEY` baked into the manifest via a normal EAS
   or equivalent native build; iOS IPA with the actual `GOOGLE_MAPS_IOS_KEY`
   and the native Google Maps component on a physical device) plus a
   physical-device pin render and coordinate-navigation fallback check on one
   authorized shared order. This requirement was written into the task spec
   before this helper ever ran — it is not a new ask invented here.
4. This exact category of requirement is already catalogued as a standing
   external gate, not a per-task planning question. `.local/completion-20261129/execution.md`
   ("External gates kept open") explicitly lists "Physical Android/iOS
   lifecycle, native OAuth/3DS/navigation/push/SOS ... need their real
   resources. Never count mock boundaries, an uploaded artifact, a build, a
   healthy endpoint, or a worker running as acceptance." The driver native
   map/navigation acceptance item is a direct instance of that same
   catalogued class of gate (physical-device native map rendering +
   native-navigation handoff), not a fresh discovery.
5. No AI lane or this VM can produce that evidence: there is no physical
   Android/iOS hardware attached to this VM, no EAS/App Store/Play signing
   credentials available to any lane, and `AGENTS.md` bars standing up
   product/native-build infrastructure on this VM regardless. The original
   task owner (Claude2) already reached and recorded this exact conclusion
   via `system-block` on the parent at `2026-11-30T13:05:05Z`, after the
   candidate was merged, CI-green and reviewer-approved.
6. There is accordingly nothing for a planning/consensus round to add. The
   parent is not missing a decision; it is correctly parked on a genuine
   external evidence gate that only a human with real signing credentials and
   physical devices can close.

## Canonical sources consulted

Higher-precedence first per `AI_COLLABORATION_GUIDE.md`:

1. `.local/system-release-20261123/DRIVER-TRIP-NATIVE-MAP-AND-NAVIGATION-20261123-native-scope.json` (task spec / acceptance)
2. `.local/completion-20261129/execution.md` (external-gates catalog)
3. `.local/system-release-20261123/driver-map-review-20261130-3e749994/review.json` (independent re-review of the exact merged candidate)
4. `.local/system-release-20261123/driver-map-ci-fix-verification.json`, `driver-map-ci-sdk-results.json`, `driver-native-map-all-driver-tests-final.log` (source/unit evidence)
5. `ai-status.json` task slice for `DRIVER-TRIP-NATIVE-MAP-AND-NAVIGATION-20261123` (`worker_outcomes`, current `next`)
6. `AGENTS.md` (this VM's product/native-build infrastructure restriction)

## Decision

`DRIVER-TRIP-NATIVE-MAP-AND-NAVIGATION-20261123` is unblocked on the
product/contract interpretation. There is no new product or contract
decision to make.

The binding decisions are:

1. The native-capability-aware map/fallback semantics already accepted in
   the task spec stand unchanged; this helper does not reopen them.
2. The merged candidate `3e7499944834a7083a567994faf5448acce0a47e` (PR #3407)
   already satisfies the task's `required_acceptance` key at the
   source/unit level; this helper does not request new source changes.
3. The remaining acceptance-list item (real signed native build + physical
   device pin render + coordinate-navigation fallback check) is release
   evidence, not planning. It belongs to the already-catalogued
   "physical Android/iOS lifecycle" external-gate class in
   `.local/completion-20261129/execution.md`.
4. This gate cannot be produced by any AI lane or this VM (no hardware, no
   signing credentials, VM restriction on native/product infra). It requires
   a human operator running a real signed build against one authorized
   shared order.

## Scope cut and routing

This unblock task does **not**:

1. Modify any driver-app source, write-scope file, or test.
2. Re-review or re-approve the already-merged candidate.
3. Produce or simulate the signed Android/iOS build or physical-device
   evidence; no mock/simulated run may be credited toward it.

Routed follow-up, in order:

1. **Supervisor (privileged session, no `ORCH_DISPATCH_ROLE`/`ORCH_RUN_ID`):**
   mark the parent `external_gate: true` so `blocked_task_triage` stops
   auto-creating further `-UNBLOCK-*` helpers for this same already-settled
   question, and land this helper's `resolved_parent_*` fields so the parent
   does not silently default to `todo` once this helper's candidate merges.
   A dispatched owner/reviewer session cannot run these commands itself —
   `assign` is not in the dispatched-worker allow-list and `note`/other
   commands are restricted to the dispatched worker's own task id
   (`TaskBoardCommandExecutor._guard_worker_command`,
   `tools/development-orchestrator/control_plane/usecases/task_board_commands.py:82-94`).
   Exact commands:

   ```bash
   # 1. Set external_gate on the parent directly (re-asserts current
   #    owner/reviewer; command_assign merges TASK_METADATA_JSON into the
   #    existing task record).
   TASK_METADATA_JSON='{"external_gate":true}' \
     AI_NAME=Supervisor ORCH_STATUS_ROOT="$PWD" python3 tools/development-orchestrator/bin/ai_status.py \
     assign DRIVER-TRIP-NATIVE-MAP-AND-NAVIGATION-20261123 Claude2 Codex2

   # 2. Belt-and-suspenders: also record resolved_parent_* on this helper so
   #    apply_unblock_parent_resolution (fires automatically once this
   #    helper's own candidate merges) cannot default the parent to "todo"
   #    if step 1 above has not landed yet by that time.
   TASK_METADATA_JSON='{"resolved_parent_status":"blocked","resolved_parent_waiting_for":"Supervisor","resolved_parent_next":"Candidate 3e7499944834 (PR#3407) merged/CI-green/Codex2-approved; required_acceptance satisfied at source/unit level. Remaining gap is the external native-build/physical-device acceptance item; needs a human-run signed Android/iOS build on one authorized shared order. No AI lane/VM action possible."}' \
     AI_NAME=Supervisor ORCH_STATUS_ROOT="$PWD" python3 tools/development-orchestrator/bin/ai_status.py \
     assign DRIVER-TRIP-NATIVE-MAP-AND-NAVIGATION-20261123-UNBLOCK-PLANNING-DECISION Claude Codex2
   ```

   Both the parent's `external_gate` flag (step 1) and this helper's
   `resolved_parent_*` metadata (step 2) need to land before/at this
   helper's merge so the automatic `apply_unblock_parent_resolution` step
   does not default the parent to `todo`.

2. **Human operator:** run a normal signed EAS (or equivalent) build for the
   driver app with the real `GOOGLE_MAPS_ANDROID_KEY` / `GOOGLE_MAPS_IOS_KEY`,
   install on a physical Android and iOS device, open a trip with real
   pickup/drop-off coordinates, and confirm (a) native map pins render when
   the native capability is actually present, (b) address/coordinates plus a
   working external-navigation handoff are still available when it is not,
   and (c) the screen never falsely claims Google Maps is enabled. Record the
   result back onto the parent task.

## Parent unblocked next step

The parent's own `next` field (set by Claude2's 2026-11-30T13:05:05Z
`system-block`) already states this concrete next step accurately:

> Candidate 3e7499944834 (PR#3407) is merged, CI green, Codex2-approved;
> source/unit scope ... is done. Remaining gap is purely the external gate:
> a real signed Android/iOS native build ... plus physical-device pin render
> and coordinate-navigation fallback check on one authorized shared order.
> No AI lane or this VM can produce that evidence ... Needs a human/real-device
> run.

This helper does not need to change that wording; it confirms it is correct
and adds the `external_gate` lever recommendation above so the chair does not
keep re-opening this as a planning question.

## Acceptance mapping

| Acceptance item                                                                             | Result                                                                                                                                                                 |
| --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Resolve or route the missing product/contract decision through canonical planning artifacts | Resolved as a misclassification: no product/contract decision is outstanding. The task spec's native-capability semantics already exist and are already implemented. |
| Record the decision                                                                          | Recorded here: no new product or contract decision is needed for `DRIVER-TRIP-NATIVE-MAP-AND-NAVIGATION-20261123`.                                                   |
| scope cut                                                                                    | Recorded in `Scope cut and routing`: this helper does not touch driver-app source, re-review the candidate, or produce native-build/device evidence.                 |
| or explicit follow-up needed by the parent task                                             | Recorded in `Parent unblocked next step` and `Scope cut and routing`: Supervisor-run `external_gate`/`resolved_parent_*` metadata, then a human-run signed build/device check. |
| Produce task-scoped commit/push/PR evidence for any canonical change                        | This artifact is the canonical change; committed/pushed on this task branch with PR evidence attached.                                                                |
| Update the parent task with the concrete unblocked next step                                | The parent's existing `next` field (from the 2026-11-30T13:05:05Z `system-block`) already carries the concrete unblocked next step; this helper confirms it and supplies the Supervisor-side lever to stop repeat chair triage.          |

## Verification basis

- `.local/system-release-20261123/DRIVER-TRIP-NATIVE-MAP-AND-NAVIGATION-20261123-native-scope.json`
- `.local/completion-20261129/execution.md`
- `.local/system-release-20261123/driver-map-review-20261130-3e749994/review.json`
- `.local/system-release-20261123/driver-map-ci-fix-verification.json`
- `.local/system-release-20261123/driver-map-ci-sdk-results.json`
- `.local/system-release-20261123/driver-native-map-all-driver-tests-final.log`
- `ai-status.json` task slice for `DRIVER-TRIP-NATIVE-MAP-AND-NAVIGATION-20261123` (read via `ai-status.sh show`, not the full file)
- `tools/development-orchestrator/control_plane/usecases/task_board_commands.py:82-94` (`_guard_worker_command` dispatched-worker allow-list)
- `AGENTS.md` (VM product/native-build infrastructure restriction)
