# Voice Booking Alert Response & Incident Operations Runbook

Task: `UV-EXEC-022`  
Planning Reference: `docs/02-architecture/phase1-unattended-voice-booking-sa-20260906.md` §10.2  
System Design Reference: `docs/02-architecture/phase1-unattended-voice-booking-sd-20260906.md` §13 / §14.3  
Alert Rules: `infra/monitoring/voice-alerts.yaml`  
Dashboard: `infra/monitoring/voice-dashboard.json`

---

## Overview & Operational Principles

This runbook defines operational triage, containment, escalation, and remediation procedures for all dimensional alerts emitted by the unattended voice booking subsystem under `UV-EXEC-022`.

### Core Operational Invariants

1. **Dimensional Routing & Scoping**: Every alert is tagged with 4 dimensions: `language`, `route_profile_version`, `provider`, and `brand_id`. Incident triage must isolate the incident to the affected dimension rather than shutting down unaffected languages or fleets.
2. **Fail-Closed on Integrity & Safety**: If duplicate orders, scope leaks, or unverified recording checkpoints occur, autonomous booking creation must immediately halt for that profile/brand scope and fall back to the human operator queue.
3. **Observation Window Rule (SA §10.2)**: Cost per successful dispatch is pending until the observation window ends (default 15 minutes after session close) to avoid incomplete dispatch bias.
4. **Estimate Never Overwrites Invoice (SD §14.3)**: Estimated rate-card ledger costs must never overwrite reconciled carrier billing invoices.
5. **No Synthetic Zero Cost**: If cost data is unavailable, the system reports `N/A (尚無成本資料)` instead of fabricating `0.00 TWD`.

---

## Alert Signal & Incident Response Procedures

### 1. VoiceErrorOrDuplicateBooking

- **Metric**: `drts_voice_error_or_duplicate_bookings_total`
- **Severity**: `P1 Critical`
- **Owner**: Ops On-Call
- **Route Channel**: `voice-pager-p1`
- **Specification**: SD §13.2 / UV-AC-032
- **Trigger**: Key field mismatch, duplicate order creation, or unauthorized booking occurred for specified language/profile/provider/brand (`increase >= 1` in 1 minute).
- **Impact**: Risk of duplicate vehicle dispatch or incorrect passenger destination.
- **Triage & Response Steps**:
  1. Check Ops Console `/callcenter` and query for recent active or error call sessions with the reported `brand_id` and `language`.
  2. Inspect the audit log for idempotency key collision or booking command mismatch.
  3. Activate the emergency kill switch using the real governance control-plane endpoint (`VoiceGovernanceController`, requires authenticated `@RequireRealms("platform", "ops")` operator identity):
     - **`<API_BASE_URL>` is the API origin without `/api`**, the same value the web consoles use. Every route below adds the `/api` prefix itself. `404 Cannot GET/POST` means the prefix is missing; `AUTH_REQUIRED` means the URL is right but the operator token is missing.
     - **Supported runtime-enforced scopes only**: `global`, `brand`, and `line` (`lineBindingId` or `dnis`).
     - **`profile` and `language` scopes are NOT supported** (writes return `400 VOICE_KILL_SWITCH_SCOPE_NOT_RUNTIME_ENFORCED`). Current workaround when an issue affects a specific route profile or language: stop the affected `brand`, `line` (`lineBindingId` or `dnis`), or `global` scope, then pin/publish a fixed route profile version before clearing the stop.
     - **Activate kill switch** (`active: true`):

       ```bash
       # Global stop (stops new admissions and new autonomous create_booking / change_booking / execute_policy_refund / rebook step-1 confirmations)
       curl -X POST "<API_BASE_URL>/api/admin/voice/governance/kill-switches" \
         -H "Authorization: Bearer <PLATFORM_OR_OPS_TOKEN>" \
         -H "Content-Type: application/json" \
         -d '{"scope": "global", "active": true, "reason": "Duplicate booking alert triggered"}'

       # Brand stop
       curl -X POST "<API_BASE_URL>/api/admin/voice/governance/kill-switches" \
         -H "Authorization: Bearer <PLATFORM_OR_OPS_TOKEN>" \
         -H "Content-Type: application/json" \
         -d '{"scope": "brand", "scopeId": "<brand_id>", "active": true, "reason": "Duplicate booking alert on brand"}'

       # Line stop (accepts either lineBindingId UUID or DNIS number)
       curl -X POST "<API_BASE_URL>/api/admin/voice/governance/kill-switches" \
         -H "Authorization: Bearer <PLATFORM_OR_OPS_TOKEN>" \
         -H "Content-Type: application/json" \
         -d '{"scope": "line", "scopeId": "<lineBindingId_or_dnis>", "active": true, "reason": "Duplicate booking alert on line"}'
       ```

     - **Effects while active (authoritative in PostgreSQL `admin.feature_flags`, read with `FOR SHARE` across all instances)**:
       - Blocked (`CAPABILITY_UNAVAILABLE` with human-handoff/callback guidance): `create_booking`, `change_booking`, `execute_policy_refund`, and rebook step 1 (`cancel_booking` for vehicle replacement). If kill switch engages between rebook step 1 (cancelled) and step 2 (replacement create), step 2 does NOT create a new order and persists a queryable `failed` record + follow-up event for human operators.
       - Still allowed: plain `cancel_booking`, `schedule_callback`, `create_customer_case`, `append_customer_case`, `submit_refund_review`, replay of already-committed receipts, and completion of already-accepted pending commands by `VoiceCommandRunnerService`.
       - Fail-closed: if kill-switch state or `voice.line_binding` DNIS cannot be read, all guarded autonomous commits are rejected. A rebook step 2 rejected this way keeps the same `failed` record and follow-up event.
       - A rejected new call returns to the PBX without a `voice_call_admission` row. Count rejected calls from the PBX, not from that table.
       - Every new call rejected by an active switch also adds 1 to `drts_voice_provider_overflow_total`. Three within 5 minutes raise alert 5, `VoiceProviderCapacityExceeded`. Check for an active switch before treating that alert as a carrier fault.

  4. **Verify activation / list active kill switches**:

     ```bash
     curl -X GET "<API_BASE_URL>/api/admin/voice/governance/kill-switches" \
       -H "Authorization: Bearer <PLATFORM_OR_OPS_TOKEN>"
     ```

     Confirm the target `flagKey` (`voice.admissionStopped`, `voice.killSwitch.brand.<brand_id>`, or `voice.killSwitch.line.<lineBindingId_or_dnis>`) reports `"active": true`, and verify that subsequent inbound calls / autonomous confirmations fall back to human transfer or callback guidance. A `brand` or `line` switch that was never set has no entry in the list.

     **Check the newest orders once more after about one minute.** The first time a `brand` or `line` switch is turned on, there is no row yet for a confirmation in progress to lock. Such a confirmation can still commit just after the endpoint reports success. It commits completely or not at all, and later confirmations are rejected. The `global` switch and any switch that was set before wait for it instead.

  5. **Deactivate (rollback) kill switch** (`active: false`) — takes effect immediately across all instances without restart:
     ```bash
     curl -X POST "<API_BASE_URL>/api/admin/voice/governance/kill-switches" \
       -H "Authorization: Bearer <PLATFORM_OR_OPS_TOKEN>" \
       -H "Content-Type: application/json" \
       -d '{"scope": "brand", "scopeId": "<brand_id>", "active": false, "reason": "Incident mitigated; resuming autonomous booking"}'
     ```
     Re-run `GET /api/admin/voice/governance/kill-switches` to verify `"active": false`, then run a canary/verification check before declaring recovery.
  6. Identify duplicate orders in dispatch and cancel unconfirmed duplicate dispatch jobs.

---

### 2. VoiceCrossScopeAccessDenied

- **Metric**: `drts_voice_cross_scope_denials_total`
- **Severity**: `P1 Critical`
- **Owner**: Security Ops On-Call
- **Route Channel**: `voice-pager-p1`
- **Trigger**: Voice session attempted to query or mutate resources outside its authorized tenant/brand boundary (`increase >= 1` in 1 minute).
- **Impact**: Potential tenant isolation breach or compromised agent prompt injection.
- **Triage & Response Steps**:
  1. Retrieve `voiceSessionId` and `brandId` from the security audit event logs.
  2. Inspect the LLM tool execution trace to see which tool was invoked with cross-brand parameters.
  3. Terminate the active session immediately via:
     ```bash
     curl -X POST http://localhost:3000/api/callcenter/sessions/<callId>/close \
       -H "Content-Type: application/json" \
       -d '{"reason": "security_cross_scope_violation"}'
     ```
  4. Inspect whether prompt injection or phone spoofing was attempted. Escalate to Security Incident Response if suspicious.

---

### 3. VoicePendingCommandTimeout

- **Metric**: `drts_voice_pending_command_timeouts_total`
- **Severity**: `P2 High`
- **Owner**: SRE On-Call
- **Route Channel**: `voice-oncall`
- **Trigger**: Booking or dispatch command issued to backend remained in pending reconciliation beyond timeout threshold (`increase >= 1` in 5 minutes).
- **Impact**: Passenger may have hung up while booking was half-committed.
- **Triage & Response Steps**:
  1. Inspect PostgreSQL order and voice session reconciliation logs.
  2. Check if the dispatch service or message broker is experiencing high latency or backlog.
  3. Check the command receipt status and determine whether an order was created in the database.
  4. If caller hung up before receipt confirmation, create an urgent callback task for the human operator to verify passenger intentions.

---

### 4. VoiceRecordingCheckpointFailure

- **Metric**: `drts_voice_recording_checkpoint_failures_total`
- **Severity**: `P1 Critical`
- **Owner**: SRE On-Call
- **Route Channel**: `voice-pager-p1`
- **Specification**: SD §13.2 / UV-AC-032
- **Trigger**: Voice recording manifest checksum verification failed or recording file was inaccessible at the compliance checkpoint (`increase >= 1` in 1 minute).
- **Impact**: Regulatory non-compliance; audio evidence missing for autonomous booking. Autonomous creation is gated closed per SD §13.2.
- **Triage & Response Steps**:
  1. Check telephony provider (e.g., TWM / Twilio) recording webhook delivery status and storage bucket upload errors.
  2. Verify Cloud Storage bucket permissions and signed URL validity.
  3. Ensure that booking creation gate correctly blocked completion for the affected session.
  4. If recording storage is degraded, route all traffic to human callcenter until recording persistence is confirmed healthy.

---

### 5. VoiceProviderCapacityExceeded

- **Metric**: `drts_voice_provider_overflow_total`
- **Severity**: `P2 High`
- **Owner**: SRE On-Call
- **Route Channel**: `voice-oncall`
- **Trigger**: Telephony provider SIP trunk, concurrency limit, or telephony capacity reached (`increase >= 3` in 5 minutes).
- **Impact**: Inbound callers may encounter busy signals or dropped calls.
- **Triage & Response Steps**:
  1. List the kill switches (alert 1, step 4). An active switch also raises this counter, so the alert can be the expected effect of a deliberate stop. Continue only if no switch is active for this brand or line.
  2. Inspect telephony provider trunk utilization metrics and concurrent call dashboard.
  3. Verify that pre-AI overflow admission handler is routing excess calls to IVR wait queue or overflow backup trunk.
  4. Request provider trunk capacity increase if inbound volume is sustained.
  5. Ensure all overflow admissions are properly recorded in denominator with reason `overflow`.

---

### 6. VoiceHandoffUnansweredBreach

- **Metric**: `drts_voice_handoff_queue_unanswered_count`
- **Severity**: `P2 High`
- **Owner**: Callcenter Ops Lead
- **Route Channel**: `voice-oncall`
- **Specification**: SA §10.1 / SD §13.2
- **Trigger**: Inbound caller transferred from AI to human queue remained unanswered beyond the 60-second SLA (`unanswered_count >= 1` for 2 minutes).
- **Impact**: Passenger abandoned or left waiting; customer service degradation.
- **Triage & Response Steps**:
  1. Inspect Ops Console `/callcenter` pending sessions and callback queue.
  2. Reassign available callcenter agents to the voice queue.
  3. If caller disconnected while waiting, confirm an automatic callback task was generated.
  4. Review agent staffing levels and active session concurrency.

---

### 7. VoiceDispatchUnavailableSpike

- **Metric**: `drts_voice_dispatch_unavailable_total`
- **Severity**: `P3 Warning`
- **Owner**: Fleet Ops
- **Route Channel**: `voice-oncall`
- **Trigger**: Spike in no-car-available, driver rejection, or dispatch timeout events (`increase >= 5` in 10 minutes) on a given brand.
- **Impact**: Passenger booking requests cannot be fulfilled by available fleet.
- **Triage & Response Steps**:
  1. Inspect fleet heatmaps and vehicle density in the affected service area.
  2. Verify that the AI agent correctly explained the no-car situation to callers and offered scheduled booking or alternative times.
  3. Alert fleet operations to reposition or dispatch standby vehicles to high-demand clusters.
  4. Verify that these events are properly retained in the dispatch denominator per SA §10.2.

---

### 8. VoiceCostAnomalySpike

- **Metric**: `drts_voice_call_unit_cost_twd`
- **Severity**: `P2 High`
- **Owner**: Finance Ops & Voice Engineering
- **Route Channel**: `voice-cost-audit`
- **Specification**: SD §14.3
- **Trigger**: Unit cost of an individual call exceeded the 50.0 TWD anomaly threshold (`call_unit_cost_twd > 50.0`).
- **Impact**: Budget overrun or runaway LLM tool looping.
- **Triage & Response Steps**:
  1. In Ops Console `/callcenter` or API `GET /callcenter/voice/usage/records?voiceSessionId=<id>`, inspect cost breakdown.
  2. Check breakdown by service type (`telephony`, `asr`, `tts`, `llm`, `storage`, `human_operator`).
  3. If `llm` token count is excessive, check session transcript for conversation looping or prompt degradation.
  4. If `telephony` leg duration is excessive, check if session disconnect signaling failed.
  5. Verify whether rate card was active and unverified flags were handled.

---

### 9. VoiceWorkerLeaseConflict

- **Metric**: `drts_voice_worker_lease_conflicts_total`
- **Severity**: `P1 Critical`
- **Owner**: SRE On-Call
- **Route Channel**: `voice-pager-p1`
- **Trigger**: Multiple distributed workers attempted concurrent mutation of the same voice session or CAS epoch fencing rejected a stale write (`increase >= 1` in 1 minute).
- **Impact**: Risk of split-brain state or conflicting passenger responses.
- **Triage & Response Steps**:
  1. Inspect voice worker pod logs for epoch fencing rejections and lease takeover events.
  2. Identify the contending worker IDs and verify whether a dead worker was slow to shut down.
  3. Verify that the database CAS update query (`UPDATE voice_sessions SET epoch = epoch + 1 WHERE epoch = :expected`) successfully prevented conflicting writes.
  4. Check worker health check and network partitions between Kubernetes nodes.
