# Phase 1 Open Questions

These questions are intentionally isolated here so the repo does not silently invent answers.

## Open Items

### Q-PROD-INVENTORY-AUDIENCE-AND-AGENCY-20261123 — planning settled; authorized production evidence pending

父卡已合併 collector／agency input，沒有缺少的新產品選擇或 scope cut。
原 inventory execution 卡的 done 僅接受 partial report，不滿足父卡實際
backend id／audience、唯一 backend→NEG→observed API／bank service 及
agency metadata 的 required_acceptance。正式 run46259948343 attempt1
仍有 backend／NEG 403、API／bank IMAGE_CONTRACT、選定 agency service404；
五項原 finding 及原 candidate／review／CI／merge 證據保留。

Supervisor 協調原發布盤點 lane Pi 與既有 SR-LIVE-ENTRY-001 owner Codex，
取得確切讀取授權差額或等效已核實 metadata、真正 agency 選定來源及
IMAGE_CONTRACT 最小安全定位；SR-ACCEPT-001 現任 owner Claude、reviewer Claude2，
保留正式缺口及目前依賴／驗收交接 next。2026-11-30T05:03:36Z 的 Codex／Codex2
是歷史指派。新證據到位後，原 owner Codex2／reviewer Gemini2
恢復原驗收。無差額不重派、不同身份不擅自重試、不改 IAM／DNS／OAuth、
不重開已完成的 partial 執行卡、不猜服務名稱。

父卡保持 blocked／Pi。本輪正式 CLI 對 parent note 及 helper metadata
寫入均被 dispatch guard 拒絕；genuine Supervisor 須先寫入精確 parent next
與 helper resolved_parent_status blocked、resolved_parent_waiting_for Pi、
相同 resolved_parent_next 並讀回，才可 helper handoff／merge。
詳見[判定、逐 finding 證據、接辦路由與精確 Supervisor 請求](support/unblock/PROD-INVENTORY-AUDIENCE-AND-AGENCY-20261123/PROD-INVENTORY-AUDIENCE-AND-AGENCY-20261123-UNBLOCK-PLANNING-DECISION.md)。

### Q-DRV-ONB-013-20261122 — planning settled; Supervisor scope recorded; parent repair pending

DRV-ONB-013 的實際 blocker 是 V0140–V0142 尚未登記於共用 schema
allocation ledger，且修正所需 ledger／兩份既有 guards 不在原任務
write_scopes。沒有新的產品／契約選擇或 scope cut；保留雙通道通知、
一次性邀請、交易一致性、strict ingress 及 DRV-ONB-012 實收／實機驗收。

Supervisor 依協作規範 §0.7 核對平行衝突後，擴充原任務三檔 scope。
原 owner Codex2 再於原分支／PR #3358 追加 driver_onboarding_allocations
及 amendment、補齊兩份 guards 六處 collectors，保留 assertions，執行
正式 guards／受影響回歸，更新原 finding 表並以新 SHA 交 Gemini 審查。
目前 56 pass／2 fail 是原 allocation 缺漏重現；proposal 尚未套用。

11/22 worker 對 parent note 與 helper disposition 的正式 CLI 寫入均遭
dispatch guard 拒絕。genuine Supervisor 必須先寫入具體 parent next、
範圍聯集與 helper `resolved_parent_status: blocked`、
`resolved_parent_waiting_for: Codex2` 及相同 `resolved_parent_next`，讀回後
才可 helper handoff／merge。scope 協調完成前 parent 保持 blocked；不得
以 helper 合併自動恢復或繞過範圍。

11/23 原 owner 已透過指定 release CLI 讀回三檔 scope 聯集及 parent
具體 next；與 helper 的 blocked disposition／resolved_parent_next
一致，前置協調已滿足。helper 可沿既有 PR #3360 handoff Gemini；parent
仍由原 owner 在 PR #3358 完成 allocation／guards 修補與新 SHA 驗證，
不因本規劃交付自動恢復或取得產品驗收。
詳見[決策、逐 finding 證據與精確 Supervisor CLI 請求](support/unblock/DRV-ONB-013/DRV-ONB-013-UNBLOCK-PLANNING-DECISION.md)。

### Q-BUREAU-R12-20261025 — planning settled; original hosted acceptance remains blocked

The R12 v5 task specification and recorded user instruction already settle the
unsupported daily Attachment 5 format: keep it superseded/SKIP, while retaining
the applicable daily-record requirements and existing downloads. The recorded
Asia/Taipei date policy also remains binding. This planning helper introduces no
new product decision, scope cut, exporter, authentication route or runtime gate.
All three parent acceptance keys and the original ten cases remain binding;
the accepted first two keys do not establish the remaining same-release download
key. Parent owner/reviewer remain Codex/Claude2.

Supervisor must coordinate the original sole shared-dev operator to establish
the original managed FULL prerequisites: an immutable deployed source with the
accepted fixes and PG enabled; a lawful isolated, reversible source-failure
fixture for TEN08; actual daily-table retention/backup/restore evidence for
TEN09; and two active principals in different tenants with exact existing issuer
grants for TEN10. First confirm whether those tenant fixtures already exist,
without printing secrets. If absent, coordinate the original IAM/setup owner
and precise scope before changes. Neither same-tenant actors nor another job's
sessions satisfy this prerequisite. Preserve accepted source work, including
`e412842e72a50d30ce3d1382b48870720ed27729` / PR #3082, which is now reviewed,
CI green and merged; do not reopen it for missing runtime evidence.

Keep the parent blocked. Both dispatched-worker attempts to write the parent
note and helper disposition metadata were rejected by the current release guard.
Genuine Supervisor must persist `resolved_parent_status: blocked`,
`resolved_parent_waiting_for: Codex`, and the packet's exact
`resolved_parent_next`, plus the matching parent note, before helper handoff or
merge. Only new actionable same-release evidence permits the original lifecycle
to resume acceptance. See the [decision packet, source and evidence inventory,
verification ledger and exact guarded-write request](support/unblock/BUREAU-R12-SUBMITTED-DAILY-REPORT-TEMPLATE-20261025/BUREAU-R12-SUBMITTED-DAILY-REPORT-TEMPLATE-20261025-UNBLOCK-PLANNING-DECISION.md).

### Q-PAX-DESIGN-V2-20261015 — AU-04 source supplement

The original design specification already requires AU-04 to show the AU-02
states: empty, format error, sending and rate limited. Source and imported
AU-04 at reviewed `8e20b183098674e75fe4ad2924f3b92dc88718c3` and owner evidence
anchor `2ebdcae50aa7c64f6a21ce0f2ef2a6f72aadd53e` contain only filled and format
error frames. SRC-AU04 remains OPEN; referring to AU-02 in the board description
does not deliver those missing Email frames. No acceptance scope cut is approved.

Supervisor/Claude must coordinate the original interactive Claude Design source
operator to supply actual empty/sending/rate-limited Email frames, preserving
the existing states and the other 27 boards. Deliver a versioned AU-04 export,
consistent canvas.json if dimensions/index change, and old/new hashes. Original
owner Codex then imports those bytes unchanged on PR #2657, updates the original
UAT SRC-AU04/README, reruns the import/state/policy checks and submits a new SHA
to parent reviewer Codex2. Both parent acceptance keys remain binding. A new
product decision is unnecessary for this repair; only an explicit user decision
could change the state requirement. No such decision is recorded here.

Keep the parent blocked, waiting for Claude. On 2026-10-17 the assigned helper
owner Codex read back the current release CLI: parent.next already equals the
helper's resolved_parent_next, with resolved_parent_status blocked and
resolved_parent_waiting_for Claude. The former guarded-write PENDING is
historical; source delivery remains pending. Chairman reassigned the current
helper reviewer from Claude to Pi during this run;
parent owner/reviewer remain Codex/Codex2. Let the lifecycle write
resolved_parent_at. A planning merge must not resume the parent without the
source delivery. See the [original finding, supplement
requirements, exact state-write request and verification evidence](support/unblock/PAX-DESIGN-V2-20261015/PAX-DESIGN-V2-20261015-UNBLOCK-PLANNING-DECISION.md).

### Q-SR-OPS-CAPACITY-FAILCLOSED-20261012 — publication disposition and background-worker evidence

Planning triage confirms the existing C123 workload and report contracts; no
product waiver or acceptance scope cut is approved. The accepted operational
baseline requires the full 900-second 900/4500/450 workload, 50 concurrent intake
requests, 50 running-or-queued report jobs, 500 dispatchable orders and genuine
SLO/security/degradation/SQL evidence. Supervisor already allocated the exact
planner, collector, durable report producer and affected caller/fixture repairs
on the original parent. Those grants do not resolve publication or live runtime
acceptance, and this helper adds no product-source or deployment scope.

Supervisor/Claude must obtain a cited lawful publication/provenance disposition
for the four malformed published ancestors retained in PR #2575. Preserve all
published refs and source credit; appending a compliant commit does not repair
an ancestor. No rewrite, replacement source branch, transplant, checker waiver
or inferred reviewer approval is authorized. Parent owner/reviewer remain
Codex2/Codex; its publication HOLD and both original acceptance keys stay OPEN.

Supervisor must also coordinate the original deployment/runtime owner to bind
effective CPU allocation, billing/scaling and any existing managed trigger to
the actual API revision, then establish durable idle/recovery processing, export
start within five minutes and completion within thirty minutes. In-process
worker source and continuously loaded hosted tests do not establish that
runtime contract. If configuration or a managed trigger is needed, record its
precise scope, owner/reviewer, environment/release and applicable approval
before implementation. Missing observations remain unknown. This entry does
not choose billing values or authorize cloud mutation, production execution or
VM hosting; existing read-only production approval remains limited to its run.

The dispatched helper's earlier parent-note and disposition-metadata writes
were both rejected by the release guard. On 2026-10-12 genuine Supervisor
persisted `resolved_parent_status: blocked`,
`resolved_parent_waiting_for: Claude` and the packet's exact
`resolved_parent_next`, plus the matching parent note. The operator receipt and
fresh release-CLI readback confirm this delivery prerequisite is satisfied;
`resolved_parent_at` is absent until the helper merge transaction. Only this
existing documentation helper resumes its independent delivery lifecycle.
Keep the parent blocked and publication on HOLD until its actual remaining
conditions change; both original acceptance keys remain OPEN. See the [decision
packet, operator receipt, acceptance mapping and exact routing
request](support/unblock/SR-OPS-CAPACITY-FAILCLOSED-20261012/SR-OPS-CAPACITY-FAILCLOSED-20261012-UNBLOCK-PLANNING-DECISION.md).

### Q-PAX-PAYMENT-CORE-20261009 — approved financial policy and notice expiry

Status: `human_required` for actual financial policy values and notice deadline
approval; Supervisor/Chairman owns routing. Parent owner/reviewer remain
Codex/Codex2. SA/SD §8 and the original A8 require policy-based recovery but
do not supply retry intervals, definitive-decline treatment, unknown-result
readback intervals, or a notice expiry. The registered Supervisor supplement
explicitly forbids deriving those values from tests or environment defaults.

Obtain a cited approval for the exact `PaymentCapturePolicy` fields
`retryDelaysMs`, `retryDefinitiveDeclines`, `unknownReadbackDelaysMs`, and an
explicit future absolute `PAX_PAYMENT_RECOVERY_NOTICE_EXPIRES_AT` with approver,
timestamp, applicable environment/release and renewal ownership. Unknown PSP
acknowledgement remains readback-only. No numeric proposal, automatic recurring
TTL, financial default, or acceptance scope cut is approved by this entry.
Missing configuration stays disabled/fail-closed.

Supervisor must coordinate Payment-specific hosted formal-schema PG/HTTP
acceptance on existing tasks and record non-cyclic prerequisite sequencing:
QA depends on Core; Device API depends on QA; PSP adapter depends on Core and
Payment UI. Those dependencies cannot be bypassed by declaring Core accepted
or by giving this helper device/provider implementation scope. Preserve both
Core acceptance keys and its reviewed/merged candidate. Resume acceptance only
when approved inputs and retrievable authorized evidence actually change.

The dispatched helper's earlier parent-note and metadata commands were rejected
by the release guard. On 2026-10-12 genuine Supervisor persisted
`resolved_parent_status: blocked`, `resolved_parent_waiting_for: Claude`
and the packet's concrete `resolved_parent_next`, plus the matching parent note.
Operator receipt and fresh release-CLI readback confirm this state prerequisite
is satisfied; only the existing helper resumes its independent delivery
lifecycle. Actual human policy approval and Payment-specific external evidence
remain OPEN; parent acceptance does not resume. See the [decision request,
source evidence, routing matrix and
delivery limits](support/unblock/PAX-PAYMENT-CORE-20261009/PAX-PAYMENT-CORE-20261009-UNBLOCK-PLANNING-DECISION.md).

### Q-PAX-WEB-BOOKING-UI-20261009 — reservation settings contract and booking canvas routing

The parent remains blocked; this is a planning route, with no acceptance scope
cut. SA/SD §7 requires the configured reservation lead time, but §3 and the
passenger contracts/module do not define the UI's
`GET /api/passenger-app/settings`. Supervisor must coordinate an API/contract
owner and reviewer, the shared client/BFF scopes, and a typed configuration
response backed by `OwnedMobilityService.getMinLeadTimeMinutes()` (the existing
server reservation authority). The suggested settings endpoint/response in the
helper is a proposal awaiting that contract decision, not an implemented API.
Do not introduce a separate UI default or interpret the SD's example of 30
minutes as a fixed policy. Preserve both parent acceptance keys.

Supervisor must also route an approved Passenger address/time booking canvas
response. Existing P5 E-19/A03/A04 artboards and realm tokens remain binding;
the shared picker requirements do not supply the missing app-specific artboard.
The helper includes screen requirements only; UI composition work stops until
the design response exists. There is no new human product-choice gate for
existing scope coordination.

Parent owner/reviewer remain Gemini/Codex2. The latest independent review is
`b79c3715c69f02c1bf5d23fd54fb2e1e0be39f2d`; PR #2508 subsequently advanced to
unreviewed `869cd21fc3eba8ef513af9bc3f031aaf61bc5638`. Original owner must reconcile
R1–R11/Design and both acceptance keys in the original UAT, retaining prior
evidence and verifying newer changes rather than declaring them accepted.
API wiring and configuration tests precede booking UI resumption; final visual
completion additionally requires the approved canvas.

The dispatched helper cannot write parent notes or disposition metadata:
both current-release CLI attempts were rejected by the worker guard.
Supervisor must record `resolved_parent_status: blocked`,
`resolved_parent_waiting_for: Claude` (governance coordination lane), and the explicit next step below
before helper handoff/merge, and update the parent's next step without resuming
it. This prevents a planning-only merge from making the parent runnable.
See the [source evidence, proposed contract, screen requirements, exact state
writes and resume conditions](support/unblock/PAX-WEB-BOOKING-UI-20261009/PAX-WEB-BOOKING-UI-20261009-UNBLOCK-PLANNING-DECISION.md).

### Q-SR-GCP-ARTIFACT-ACTIVATION-20261004 — planning resolved; hosted activation pending

No new product choice or acceptance scope cut is needed. PRD §9.8.3 and service
contracts §3.11 retain immutable fee-plan publication; the existing artifact
provider contracts and all four parent acceptance keys remain binding.
Supervisor's 2026-10-07 10:31 UTC decision resolves the old scope/permission
routing: activation PR #2384 is independently reviewed and merged as `0be15c0a`;
the controller await fix is separately merged as `2467f88a`. Do not request
another controller repair or blanket resource permission. Source review/CI/merge
does not close live acceptance. Parent owner/reviewer remain Claude/Claude2.

The parent next step and helper blocked disposition are now recorded in machine
truth. Supervisor/operator must resolve provisioning workflow registration or a
controlled hosted bootstrap, then collect private GCS/real ClamAV/readback,
C125 real-upload acceptance, and full deploy candidate/browser evidence in that
order. Keep the parent blocked until actual hosted evidence changes. The workflow
is absent from the observed Actions registry; do not promote the entire failed
snapshot to bypass the full-deploy gate. Latest observed deploy `37602185882`,
publish `v2026.10.07.0` / source `3ecd55d6`, failed operational acceptance after
successful deployment and health; neither the historical startup timeout nor
full-release success describes that run. The VM hosting restriction remains.
This helper performs no cloud mutation and may proceed to scoped review. See the
[current decision, preserved history, gate mapping and verified state writes](support/unblock/SR-GCP-ARTIFACT-ACTIVATION-20261004/SR-GCP-ARTIFACT-ACTIVATION-20261004-UNBLOCK-PLANNING-DECISION.md).

### Q-SR-PARTNER-NOTIFY-UI-20260917 — approved notification canvas handoff

Supervisor/Claude must identify the design owner and reviewer, authorize the
Platform Admin partner-detail notification canvas scope, and record its approved
revision before parent owner Gemini implements the screen. The existing canvas
has no notification tab; the parent's screen-requirements note is a request,
not an approved design. Keep the parent blocked for UI work and preserve Codex
as its reviewer and all three required acceptance keys. There is no product
scope cut: endpoint acceptance still does not establish device delivery, and
manual retry still returns work to the sole consumer outbox worker.

This is follow-up on the existing parent, not a new unregistered implementation
task. Supervisor must also coordinate the remaining shared test scopes and
history-preserving candidate recovery from the latest review. The helper worker
cannot write the parent or helper disposition metadata through its dispatch
guard; Supervisor must record `resolved_parent_status: blocked` before helper
merge so routing this question cannot silently resume the parent. See the
[decision, screen requirements, evidence, and exact next steps](support/unblock/SR-PARTNER-NOTIFY-UI-20260917/SR-PARTNER-NOTIFY-UI-20260917-UNBLOCK-PLANNING-DECISION.md).

### Q-SR-QA-WEBHOOK-TENANT-BINDING-001 — repair scope authorization pending

> Historical routing request, superseded 2026-09-13: canonical task state now records `superseded_by_verified_successors`; completed SR-AUTH-SELECTOR-001 and SR-QA-WEBHOOK-001-ACCEPTANCE-RUNNER replace the old candidate. No new permission or rerun of the old candidate is needed. Its failed evidence remains historical; the parent retains its C111–C115 gates.

Supervisor/Claude must authorize product write scopes and IAM/tenant overlap
sequencing for `SR-QA-WEBHOOK-001-FIX-TENANT-BINDING` (owner Codex, reviewer
Gemini), and add the repair as a dependency of `SR-QA-WEBHOOK-001` acceptance.
The required cross-tenant rejection remains unchanged; no scope cut or new
entitlement is approved. Keep the repair blocked with `waiting_for: Claude`
until machine truth records the authorization. This is follow-up on the existing
repair task, not a new implementation assignment. See the
[decision, proposed scopes, and resume gate](support/unblock/SR-QA-WEBHOOK-001-FIX-TENANT-BINDING/SR-QA-WEBHOOK-001-FIX-TENANT-BINDING-UNBLOCK-PLANNING-DECISION.md).

### Q-SR-ENV-COPY-001 — runtime source and integration scope routing

Supervisor/Chairman must authorize the runtime badge wiring scopes and sequence
overlapping shell/deployment work for parent `SR-ENV-COPY-001` (Codex / Codex2).
The existing task contract already requires authoritative runtime environment,
no domain guessing, and no production/healthy claim for unknown data. Retain
that acceptance. The parent can resume authorized catalog cleanup and scoped
resolver work; full acceptance still requires actual render integration.
Before wiring, record the existing deployment configuration producer, its
server/client delivery boundary and allowed values; unresolved source selection
returns to Supervisor/Chairman, not an invented environment variable.
This is a follow-up on the existing parent, not a new implementation task or
scope grant. See [decision, paths and resume gate](support/unblock/SR-ENV-COPY-001/SR-ENV-COPY-001-UNBLOCK-PLANNING-DECISION.md).

### Q-SR-QA-TENANT-001 — UAT provisioning follow-up, no product scope cut

The planning triage found no unresolved product/contract choice in the reported
blocker. PRD §9.1.2, service contracts §3.2 and the parent execution task retain
the full tenant acceptance matrix. Supervisor/Gemini must coordinate provisioned
disposable tenants and legitimate writable/read-only identities. The current parent
uses `DRTS_UAT_ENV`, `DRTS_UAT_API_URL` (origin), tenant A/B IDs and tokens,
and `DRTS_UAT_USER_EMAIL`; record deployment SHA, identity expiry/refresh and
DB teardown ownership. Current parent owner Codex2 and reviewer Codex resume
scoped test development and, once access exists, real write/readback verification.
This remains an open environment follow-up on the registered parent, not a new
implementation task or scope grant. Preserve useful in-progress test work; helper
merge cannot clear the live acceptance gate. See the [planning decision and resume conditions](support/unblock/SR-QA-TENANT-001/SR-QA-TENANT-001-UNBLOCK-PLANNING-DECISION.md).

### Q-SR-QA-WEBHOOK-001 — tenant repair scope and webhook deadline

Existing tenant isolation rules already forbid the API key metadata exposure
reported by `SR-QA-WEBHOOK-001`; no product waiver is implied. Supervisor/Claude
must authorize and sequence the existing P0
`SR-QA-WEBHOOK-001-FIX-TENANT-BINDING`, add it to the parent's dependencies,
and route the still-unspecified default webhook transport deadline contract.
Codex owns parent/repair execution; Gemini reviews them. Preserve all C111–C115
acceptance and the parent's blocked state, including usage and external evidence
gates. See the [contract basis, proposed scope and resume steps](support/unblock/SR-QA-WEBHOOK-001/SR-QA-WEBHOOK-001-UNBLOCK-PLANNING-DECISION.md).

Open remediation follow-ups as of 2026-09-08: `Q-SR-OPS-SHELL-001`, `Q-SR-BANK-002`, `Q-SR-ENTERPRISE-SEARCH-001`, `Q-SR-FLEET-DATA-001`, `Q-SR-DRIVER-WEB-001`, `Q-SR-ENTERPRISE-FORM-001`, `Q-SR-ENTERPRISE-DATA-001`, `Q-SR-PROOF-001`, `Q-SR-REPORT-001`.

### Q-SR-ENTERPRISE-FORM-001 — theme precedence and shared scope authorization

Supervisor/Chairman must confirm whether enterprise canvas branding or tenant
realm tokens govern the shared enterprise theme, then authorize the theme and
three existing translation keys with overlap/dependency sequencing. Parent owner
Codex2 and reviewer Codex preserve full acceptance and the blocked state until
that authorization or an accepted, merged shared-theme producer exists.
`SR-DESIGN-001` covers leave/academy/Host contracts and is not an established
theme dependency. This is an explicit follow-up on the existing parent, not a
scope grant or a new registered implementation task. See the
[decision routing and resume gate](support/unblock/SR-ENTERPRISE-FORM-001/SR-ENTERPRISE-FORM-001-UNBLOCK-PLANNING-DECISION.md).

The original fifteen questions on this board were answered. Worth noting how, because the
distribution was not what the board implied: of the fifteen, four were closed by
a human decision, four were already answered by an accepted decision or a
canonical document and had simply never been marked, four turned out to be
already implemented, one asked about an identifier that does not exist, and two
presumed something that was not there — an object store, and accounting-record
status. Only the first four needed anyone to decide anything.

A question left open past its answer is not free. It reads as unresolved risk,
and `CONF-DOC-001` wrote interim defaults into an L1 contract partly because
these looked live. When a new question is added here, the first check is whether
the code or an accepted packet already answers it.

| ID                 | Question                                                                                                              | Source / Module                                                          | Named Owner                             | Decision Route                                                                                                                                                                                                                                                                           | Interim Default                                                                                                                                                             |
| ------------------ | --------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ | --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Q-SR-OPS-SHELL-001 | Confirm the dispatch audit resource-context receiver contract and authorize the missing sender/receiver write scopes. | SR-OPS-SHELL-001; dispatch audit CTA; PRD §13.3; service contracts §3.13 | Codex (parent owner); Gemini (reviewer) | Supervisor first reviews scope overlap/dependencies; Codex and Gemini confirm existing receiver/API semantics. Escalate to human product owner only if acceptance must be reduced. See [routing record](support/unblock/SR-OPS-SHELL-001/SR-OPS-SHELL-001-UNBLOCK-PLANNING-DECISION.md). | Keep full parent acceptance and blocked state; no invented query contract or unauthorized shared-file edits. Reuse existing runtime URL resolver after scope authorization. |

### Q-SR-BANK-002 — scope authorization pending

This item remains open; it is a routing decision, not a new grant of financial access.
Supervisor/Claude must authorize shared-file scope and dependency sequencing for
`SR-BANK-002` (owner Gemini, reviewer Codex): central tenant settlement route policy
and bank read-model failure behavior. Preserve the parent acceptance and blocked
state. Do not broaden all roles to bypass 403 or return seed statements after API
failure. The existing completed `SR-IAM-001` and `SR-BANK-001` are provenance,
not authorization to edit their shared files under the parent.
See [decision and executable follow-up](support/unblock/SR-BANK-002/SR-BANK-002-UNBLOCK-PLANNING-DECISION.md).

### Q-SR-ENTERPRISE-SEARCH-001 — producer and contract routing pending

This question remains **open**: Supervisor/Chairman must register or identify the
missing booking-filter producer, authorize backend and shared contract/client
scopes with dependency ordering, and route exact date/passenger/status/pagination
semantics to contract review. Parent owner Codex2 and reviewer Codex retain the
full acceptance; no scope cut or frontend-only substitute is approved. The parent
stays blocked until the producer is accepted and merged. See the
[decision routing record](support/unblock/SR-ENTERPRISE-SEARCH-001/SR-ENTERPRISE-SEARCH-001-UNBLOCK-PLANNING-DECISION.md)
for evidence, named follow-ups, and the resume gate. This is tracked follow-up on
the existing parent, not a claim that a new producer is already on the task board.

### Q-SR-FLEET-DATA-001 — shared scope and detail surface routing pending

Supervisor/Chairman must authorize the parent's missing training/cases page and
shared table/copy scopes, with explicit sequencing against `SR-FLEET-CASE-001`
and `SR-ACADEMY-FE-001`. Parent owner Codex and reviewer Codex2 retain full
acceptance: unknown document/training state is not completed, and unintegrated
data must be visible. Do not make FLEET-DATA depend on FLEET-CASE: CASE already
depends on DATA. Confirm the intended authorized detail surface before adding
a new screen. See the [routing decision and resume gate](support/unblock/SR-FLEET-DATA-001/SR-FLEET-DATA-001-UNBLOCK-PLANNING-DECISION.md).
This is an open supervisor follow-up on the existing parent, not scope approval
or a reduction in acceptance. The parent remains blocked pending authorization;
its existing CSV/filter work can resume within current scopes when dispatched.

### Q-SR-DRIVER-WEB-001 — Metro scope authorization pending

Owner: Codex2 (parent); reviewer: Codex; decision route: supervisor scope review.
The parent reports SQLite WASM resolution failure after native-map isolation.
Authorize the smallest driver Metro configuration scope, after checking overlapping
writers and recording necessary dependencies in machine truth, or register a
separate producer with a parent dependency. This entry does not grant that scope.
Preserve all three web-route checks and native import regression acceptance;
do not replace the offline queue or waive browser checks to obtain a green export.
The parent remains blocked until authorization. See the
[decision and continuation record](support/unblock/SR-DRIVER-WEB-001/SR-DRIVER-WEB-001-UNBLOCK-PLANNING-DECISION.md)
for source evidence, exact proposed path and validation gates. No new product
semantics or acceptance scope cut is approved.

### Q-SR-ENTERPRISE-DATA-001 — shared scope and contact contract routing pending

Owner: Codex2 (parent); reviewer: Codex. Supervisor/Chairman must adjudicate
the shared detail 404, support action, and theme scopes and record dependency
ordering before parent UI completion. Contract reviewer Codex must confirm an
authorized driver/support contact source or route an explicit unavailable-contact
acceptance decision. Passenger/onsite contact is not driver contact. Preserve
the full parent acceptance; history repair does not grant scope or clear this
gate. The parent remains blocked pending these decisions, tracked on the
existing parent task rather than an unregistered producer. See the
[routing record and concrete resume gate](support/unblock/SR-ENTERPRISE-DATA-001/SR-ENTERPRISE-DATA-001-UNBLOCK-PLANNING-DECISION.md).

### Q-SR-PROOF-001 — proof contract and scope routing pending

Supervisor/Chairman must authorize repository/module/proof storage-scanner
scopes, record SR-CONTRACT-001 ordering or an explicit reviewed alternative,
route the missing proof UI states, and select an unused recovery branch.
Parent owner Codex and reviewer Gemini retain all proof validation, readback,
concurrency and durable receipt acceptance. PRD §9.8.4 and service contracts
§3.11 already establish product ownership; this open item concerns the missing
implementation allocation, not permission to accept arbitrary proof IDs.
SR-CONTRACT-001 is currently todo; its owner Gemini must supply the reviewed
contract/persistence allocation before dependent implementation. The parent is
`blocked` as of 2026-09-08T16:35:21Z, waiting for Gemini to route the remaining
authorizations to Supervisor/Chairman; history recovery did not supply them.
The [resume gate](support/unblock/SR-PROOF-001/SR-PROOF-001-UNBLOCK-PLANNING-DECISION.md)
still applies to dependent implementation. This follow-up is tracked on the existing parent; any separate
producer must first be registered by the supervisor in machine truth.

### Q-SR-REPORT-001 — ordinary report shared-file scope pending

Supervisor/Chairman must authorize the parent's shared format declaration in
`packages/contracts/src/index.ts` and affected assertions in
`tests/unit/reporting-filing.test.ts`, with overlapping writer dependencies,
or register a coordinated producer. Parent owner Codex and reviewer Gemini retain
full CSV/XLSX/PDF acceptance under PRD §9.5.6 and the filing-byte exclusion under
§9.10.2. No product scope cut is needed. Keep SR-REPORT-001 blocked until scope
and sequencing are recorded in machine truth; history recovery alone does not
satisfy that gate. See the [evidence, routing decision and resume gate](support/unblock/SR-REPORT-001/SR-REPORT-001-UNBLOCK-PLANNING-DECISION.md).
This is an explicit follow-up on the existing parent, not authorization to edit
shared files or a claim that a new producer task already exists.

### Q-SR-OPS-PROOF-001 — preparation handoff and live resource sequencing pending

Supervisor/Chairman must record the preparation-versus-live acceptance boundary
for SR-OPS-PROOF-001 (Codex / Codex2) and route isolated resource preparation
through Gemini, owner of SR-LIVE-OPS-001. LIVE-OPS already depends on OPS-PROOF;
do not add the reverse dependency or require completed live receipts to begin
resource coordination. Preserve both acceptance sets until the supervisor records
a reviewed allocation; no preparation-only scope cut is approved by this helper.
The parent remains blocked pending that decision and retrievable authorized
inputs. This is follow-up on the existing parent, not a new unregistered task.
See the [decision route and resume gate](support/unblock/SR-OPS-PROOF-001/SR-OPS-PROOF-001-UNBLOCK-PLANNING-DECISION.md).

## Resolved Items

| ID            | Resolution                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Accepted Decision                                                                                                                                                  |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| Q-007         | Already answered by an accepted canonical document, and this question was restating a rule rather than raising one. `CANONICAL_DOCUMENT_MAP.md` section 4's product-semantics precedence list ranks `phase1_prd_detailed_v1.md` third and `phase1_service_contracts_v1.md` fifth, while item 8 is "OpenAPI examples, **UI skeletons**, generated artifacts, and local placeholders" — last. So when a booking or complaint rule conflicts with an existing UI placeholder, the placeholder loses: change the skeleton, never bend the contract. That is the interim default this question carried, and it was already binding.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | `CANONICAL_DOCUMENT_MAP.md` section 4, precedence item 8                                                                                                           |
| Q-013         | The interim default is implemented. One shared frontend codebase with distinct per-partner entry contexts: `apps/partner-booking-web/app/[tenantSlug]/` is a dynamic route with `(authenticated)` and `(public)` groups, `entrySlug` carries the context through the contracts, and two bank entries already coexist to prove the model — `bank-demo-alpha-airport` and `bank-demo-beta-airport`, alongside `ctbc` and `program-acme-world-elite`. No repository is forked per bank, which is what the question asked to avoid. **Implemented but not enabled**: Partner Booking is paused and returns HTTP 404, gated on `EXT-001` bank credentials, so the topology is verified in code rather than in production.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Code-backed closure, 2026-08-20 conformance follow-up                                                                                                              |
| Q-014         | Implemented. Fourteen routes carry a `partner/` prefix behind `@RequireRealms("partner")` in `tenant-partner.controller.ts`, including `partner/ingress/handoff`, `partner/ingress/referral-embed-handoff`, `partner/eligibility/verify`, `partner/entries/:entrySlug`, and the four `partner/referral/*` surfaces. The partner realm has its own authentication mode (`partner_api_key`) rather than borrowing tenant-admin auth, which is exactly what the interim default required.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Code-backed closure, 2026-08-20 conformance follow-up                                                                                                              |
| Q-015         | Implemented, and both options exist rather than one being chosen. `PARTNER_ELIGIBILITY_MODES` is `["none", "bank_card_inline", "reference_required"]`, configurable per entry: `bank_card_inline` verifies synchronously before booking creation, and `reference_required` accepts a partner-issued proof resolved by `ReferenceTokenEligibilityAdapter` (`issuer_reference_lookup_v1`). Both adapters sit side by side under `tenant-partner/`. The interim default — backend-visible eligibility truth before booking, by direct verify or reference-backed proof only — is what shipped.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Code-backed closure, 2026-08-20 conformance follow-up                                                                                                              |
| Q-005         | **Moot, not deferred (2026-08-20).** The question asked whether filing artifacts need storage-level Object Lock or whether an immutable manifest plus hash suffices. It presumed artifacts. There are none: `reporting-filing` writes no bytes, `apps/api` has no object-store client, `DEFAULT_CONTROLLED_DOWNLOAD_HOST` is a non-resolving `.local` host with no route serving it, and the `checksum` hashes the manifest listing rather than file content. Phase 1 will not build the generator — the 立案 registration was filed externally — so there is nothing to lock. If a future wave produces real artifacts the order is generator, then object store, then an Object Lock evaluation, and this question reopens at that third step.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | `docs/01-decisions/SD-DP-20260820-012-phase1-regulatory-output-scope.md`, accepted 2026-08-20                                                                      |
| Q-005b        | Retention periods are sourced and applied. 汽車運輸業管理規則 §91(4) requires operational data — vehicle number, booking and pickup/dropoff times, route, mileage, fares, tolls — to be kept **at least two years**, and requires the operator to give 公路主管機關 query and download access. 商業會計法 §38's five-year (會計憑證) and ten-year (會計帳簿・財務報表) floors **do not apply**: `filing_package` and `audit_log` are not accounting records and a separate accounting system will own those (decided 2026-08-20). Audio recordings are retained **180 days** as a CTI provider contract term; §91(4) does not list recordings, so no floor conflicts. The recording _index_ stays at 730 days so a phone order remains traceable, per contracts §3.9 and PRD §14.2 item 2. Applied to `evidence-governance.ts`, the policy runbook, and the archival script default, which previously carried an unsourced 2555-day value in three places. Note 個資法 makes retention a ceiling as well as §91 making it a floor — the seven-year default was exposure, not safety, which is why two families were shortened.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Code-backed closure, 2026-08-20; legal research recorded in the policy runbook                                                                                     |
| Q-016         | 汽車運輸業管理規則 §91(4) requires the operator to 「配合公路主管機關提供查詢及下載之權限」. Phase 1 answers this with **staff-mediated export**: the regulator-case controller is `@RequireRealms("platform")` and no regulator realm exists, so platform staff export on the authority's behalf. Accepted by the operator 2026-08-20 as sufficient. Recorded as a compliance judgement rather than a legal opinion, with the counter-reading noted: the article says provide the _permission_ to query and download, which can be read as the authority holding it rather than exercising it through an intermediary. If a regulator takes that reading, the fix is a regulator realm scoped to that authority's own cases.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | `docs/01-decisions/SD-DP-20260820-012-phase1-regulatory-output-scope.md`, accepted 2026-08-20                                                                      |
| Q-002         | Airport-transfer flight metadata **is** reserved in Phase 1 contracts, under different field names than this question assumed: `flightNo`, `flightNoPresent`, `terminal`, `arrival`, and `arrivalThresholdMin` (`packages/contracts/src/index.ts:1214`, `:1241`, `:2088`). The identifier `flight_ref` this question named does not exist anywhere in the repository. No flight-tracking runtime is implemented (zero matches for flight polling or status logic in `apps/api`), which is the intended Phase 1 boundary. Phase 2 flight integration reuses the reserved fields rather than introducing new ones.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Code-backed closure, 2026-08-19 conformance follow-up; no decision packet required — the interim default was already the implemented state                         |
| Q-004         | Forwarded orders keep a mirrored completion projection only (`completed_synced`); no local `trip completed` truth entity exists or is required. Answered by an accepted decision rather than left open: `SD-DP-20260817-010` (`GAP-CONF-04`) ratifies the external platform as the sole authoritative state machine for trip execution, with DRTS as relay and mirror, and expresses in-flight execution through `confirmed_by_platform` plus `authoritativeSnapshot.nativeStatus`. That packet's decision route already named `GAP-CONF-04` as the resolving vehicle.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | `docs/01-decisions/SD-DP-20260817-010-state-models-conformance-resolution.md`, accepted 2026-08-19                                                                 |
| Q-003         | Phase 1 driver payout stops at statement and reimbursement; **no wallet ledger, and withdrawal is not enabled**. There is no contradiction to resolve, contrary to an earlier reading of this question: PRD §9.4.8 item 5 already reads "可提領（若平台開放）" — a platform-gated option, not a requirement — and Phase 1 does not open it. Service contracts §3.11 ("driver wallet 僅為讀模型，不作真值帳本") states the same position. Implementation matches both: settlement is statement-driven (`payoutStatus` is a field on the driver statement, `pending` -> `paid`), there is no balance entity, and `apps/driver-app/app/earnings.tsx` is a read view over statements covering PRD §9.4.8 items 1-4 (日/週/月 earnings, service fee, subsidy, statement). Standing reason not to revisit casually: holding driver balances would make the platform a custodian of user funds, which in Taiwan engages 電子支付機構管理條例 — a licensing question, not an engineering one. Reopening requires that regulatory answer first.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Code-backed closure, 2026-08-19 conformance follow-up; PRD §9.4.8 and contracts §3.11 already agree, so no L1 revision is required                                 |
| Q-005a        | Phase 1's filing-artifact durability commitment is settled at the application and data layer: an immutable manifest carrying `manifestHash` and `checksum` with `immutable: true` (`reporting-filing.service.ts:116-121`), plus controlled signed download per contracts §3.12. That is the Phase 1 answer; the storage-lock question is split out as the narrowed Q-005. One consistency gap is recorded rather than assumed away: `GAP-CONF-03` closed the identical question for audit logs by moving immutability out of application convention into a database trigger (`V0080__audit_log_immutability.sql`), on the reasoning that a code convention cannot constrain the people who can change code. `admin.phase1_filing_packages` has no equivalent, and its audience is a regulator. Logged in the synchronisation backlog below.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Code-backed closure, 2026-08-19 conformance follow-up                                                                                                              |
| Q-001         | **Latest user decision, 2026-09-13: one call may create at most one order; prioritize operational launch.** This supersedes the same-day earlier 1:N answer. Keep existing single-order schema constraints, linkedOrderId contract and console journey; preserve request/intent idempotency and authorization. No multi-order migration or UI expansion is in the initial release scope.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | service contracts §10.1 (`callcenter` + `owned-mobility`); current SA/SD §3.7–3.8                                                                                  | `Codex` (Contracts & Schema) | Product decision settled; verify the existing single-order flow in current QA. Multi-order task withdrawn and removed from release dependencies. |
| Q-006         | Passenger App / Web is deferred beyond Phase 1 closeout. Reopening requires a human topology decision (standalone consumer app vs embedded web route vs third-party white-label). Current Phase 1 demand entry relies on third-party ride-hailing, partner / tenant channel, and operator manual entry.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | `support/sidecars/MSC-P1-001/MSC-P1-001-SURFACE-DECISION-PACKET.md` §Decision 1 (also `docs/01-decisions/SD-DP-20260422-001-phase1-entry-and-receipt-topology.md`) |
| Q-008         | Dedicated concierge / call-point portal surface is deferred beyond Phase 1. Callcenter booking workflow is complete in `ops-console-web` for Phase 1. Reopening dedicated concierge portal requires a human topology decision (extend ops-console-web with restricted role vs dedicated frontend app).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | `support/sidecars/MSC-P1-001/MSC-P1-001-SURFACE-DECISION-PACKET.md` §Decision 2 (also `docs/01-decisions/SD-DP-20260422-001-phase1-entry-and-receipt-topology.md`) |
| Q-009         | Phase 1 removes first-party `Passenger App / Web` from the current completion bar. Demand entry is third-party ride-hailing, partner / tenant channel, and operator / backoffice manual entry.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | `docs/01-decisions/SD-DP-20260422-001-phase1-entry-and-receipt-topology.md`                                                                                        |
| Q-010         | Phase 1 does not ship a passenger receipt UI. Receipt ownership follows order source, while DRTS keeps canonical finance / settlement / audit records and admin / tenant / backoffice retrieval.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | `docs/01-decisions/SD-DP-20260422-001-phase1-entry-and-receipt-topology.md`                                                                                        |
| Q-011         | `GAP-P2S3-001` follows staged identity cutover: internal control-plane API first, internal web surfaces second; tenant, driver, partner, and webhook paths are not default IAP targets.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | `docs/01-decisions/SD-DP-20260422-002-identity-cutover-topology.md`                                                                                                |
| Q-012         | Accepted decision packets temporarily supersede conflicting L1 wording within scoped execution conflicts; L1 PRD / SA sync happens later in a controlled design revision.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | `docs/01-decisions/SD-DP-20260422-003-design-truth-supersession-rule.md`                                                                                           |
| Q-SR-PUSH-001 | **Resolved 2026-09-15 (P05).** The passenger push provider/device question this item routed for authorization is answered: the passenger receiver stays the existing `apps/passenger-web` (no native passenger app, per Q-006/Q-009 above), off-page delivery uses browser Web Push (VAPID) directly, and no external push vendor is added — so there is no third-party "provider" contract to negotiate, and "device" is a browser `PushSubscription` (`endpoint` + `p256dh`/`auth`) bound to the ride's own access token rather than a driver/session-style device registration. Implemented in `SR-PUSH-WEBPUSH-20260915` on top of `SR-PUSH-001`'s provider-neutral adapter: `PassengerPushRepository` + `PassengerPushDeviceResolver` (the previously-unregistered `PassengerDeviceResolver` interface now has a real implementation bound into `MultiTaxiModule`), `WebPushTransport` (RFC 8291/8188 aes128gcm encryption + RFC 8292 VAPID signing, injected as `PASSENGER_PUSH_TRANSPORT`), subscribe/unsubscribe endpoints scoped to `ride:read` on the passenger's own access token, and a `public/sw.js` service worker + `lib/passenger-push-subscription.ts` in passenger-web. `SR-LIVE-PUSH-001`'s real-device acceptance gate and C023/N10 are unchanged by this closure — this only resolves which provider/device model applies, not the live-device evidence requirement. One narrower item was intentionally **not** self-resolved here and stays open: `PASSENGER_PUSH_DELIVERY_RESULTS` (`packages/contracts`) has no "no active subscription" result value, and adding one is `packages/contracts` writer territory reserved for `SR-CONTRACT-001` integration, not an individual task's contract edit — see `docs/04-uat/system-remediation-20260906/SR-PUSH-WEBPUSH-20260915.md` §5 for the concrete follow-up ask. | `docs/04-uat/system-remediation-20260906/SR-PUSH-WEBPUSH-20260915.md`; original routing was `support/unblock/SR-PUSH-001/SR-PUSH-001-UNBLOCK-PLANNING-DECISION.md` |

## Contract & Schema Synchronisation Backlog

- 汽車運輸業管理規則 §91(4) requires the operator to give 公路主管機關 query and download access to operational data. The platform has `regulatory:read` / `regulatory:write` scopes and a regulator-case export surface, but that controller is `@RequireRealms("platform")` — there is no regulator realm, so an authority cannot query directly and platform staff must export on its behalf. Whether that satisfies the article is a compliance judgement, not an engineering one. Surfaced 2026-08-20. Owner: `Gemini` (Infra & Compliance).

- **Q-001 multi-order implementation withdrawn, 2026-09-13 (latest instruction).** After the earlier 1:N answer, the user explicitly said 「改回一通電話只能一張訂單」 and 「先做到能夠上線營運」. Keep V0082/V0088 call uniqueness, the existing voice intent fence and single-order UI. `SR-CALL-MULTIORDER-20260913` is retained only as a withdrawn historical record, with no implementation scopes; it no longer blocks `SR-RELEASE-001`. Verify retry/concurrency/recording/tenant isolation through the existing single-order QA. No multi-order product change or migration was executed. The superseded proposal is preserved in the local discussion snapshot; current design is inventory §3.7–3.8.

- ~~Completed filing packages carry an application-level `immutable: true` flag but no database-level protection.~~ **Closed 2026-08-23** by `V0083__filing_package_completed_immutability.sql`. Not append-only: the repository upserts a package through queued -> running -> completed, so the trigger freezes a row only once `status` is `completed`, and blocks TRUNCATE outright.

- ~~Driver `supportedServiceBuckets` can be set at registration but has no admin endpoint for post-registration adjustment.~~ **Closed 2026-08-23**: `POST regulatory/drivers/:driverId/service-buckets`, audited with old and new values. It rejects an empty list, because a driver with no bucket can never be dispatched -- a suspension by accident rather than a dispatch setting.

| Item                              | Description                                                                                                                                                                                                                                                                                                                                                                                                                                              | Owning Backlog / Task | Status |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------- | ------ |
| `call_point_id` contract-type gap | **Closed 2026-08-23.** No field was added. The Call Point / Concierge surface is retired and serves HTTP 404 (PRD 9.1.3), so nothing carries a `callPointId`, and adding one would have made the count look right while meaning less. `CANONICAL_IDS` in `packages/contracts` now records all eighteen with a status, and `tests/unit/canonical-ids.test.ts` asserts every `in_use` id is a real field — the property the specification stated in prose. | `packages/contracts`  | Closed |
