#!/usr/bin/env bash
# E2E-006 — Driver multi-platform owned + forwarded chain
#
# Surface chain:
#   Driver App (mixed inbox via /driver/task-views + /driver/tasks) ──►
#   Driver App (owned detail, owned-accept rejection for forwarded mirror,
#               forwarded-orders accept & task-views readback) ──►
#   Ops Console (no-owned-assignment & no-owned-order check) ──►
#   Earnings API (by-platform)
#
# This scenario verifies that a mixed multi-platform driver view:
#   1. Shows at least one owned task and one actionable forwarded task together.
#   2. Keeps forwarded task routeLocked=true + non-DRTS sourcePlatform metadata intact.
#   3. Rejects forwarded mirror acceptance on POST /driver/tasks/:taskId/accept (403/404)
#      and accepts via POST /driver/forwarded-orders/:taskId/accept with task-views readback.
#   4. Never creates an owned order or dispatch_assignment for the forwarded task.
#   5. Exposes by-platform earnings breakdown through the platform earnings API.
#
# Fail-closed rule:
#   When the environment lacks a mixed owned + actionable forwarded sample,
#   this script fails (exit 1) so missing mixed coverage is never counted as pass.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/helpers.sh
source "${SCRIPT_DIR}/lib/helpers.sh"

SCENARIO="E2E-006"
chain_init

echo -e "\n${BOLD}════════════════════════════════════════════════════════${RESET}"
echo -e "${BOLD}  E2E-006 — Driver multi-platform owned + forwarded chain${RESET}"
echo -e "${BOLD}════════════════════════════════════════════════════════${RESET}"

DRIVER_ACTOR_ID="${E2E_FORWARDER_DRIVER_ID:-drv-demo-001}"
FORWARDER_SANDBOX_PLATFORM="forwarder_sandbox"
OWNED_TASK_ID=""
OWNED_TASK_STATUS=""
OWNED_SOURCE_PLATFORM=""
FORWARDED_TASK_ID=""
FORWARDED_OWNED_MIRROR_TASK_ID=""
FORWARDED_TASK_STATUS=""
FORWARDED_SOURCE_PLATFORM=""
FORWARDED_ORDER_DOMAIN=""
FORWARDED_ROUTE_LOCKED=""
FORWARDED_ACCEPTED_AT=""
FORWARDED_ACCEPT_OUTCOME=""
FORWARDED_MIRROR_ORDER_ID=""
BOOKING_FIXTURE=""
DISPATCH_FIXTURE=""
ASSIGN_FIXTURE=""
BIND_FIXTURE=""
ONLINE_FIXTURE=""
INBOUND_FIXTURE=""
BROADCAST_FIXTURE=""
ACCEPT_FIXTURE=""
FORWARDED_ACCEPT_FIXTURE=""

cleanup_e2e_006() {
  rm -f \
    "${BOOKING_FIXTURE:-}" \
    "${DISPATCH_FIXTURE:-}" \
    "${ASSIGN_FIXTURE:-}" \
    "${BIND_FIXTURE:-}" \
    "${ONLINE_FIXTURE:-}" \
    "${INBOUND_FIXTURE:-}" \
    "${BROADCAST_FIXTURE:-}" \
    "${ACCEPT_FIXTURE:-}" \
    "${FORWARDED_ACCEPT_FIXTURE:-}"
}
trap cleanup_e2e_006 EXIT

scan_driver_mixed_inbox() {
  switch_actor "driver_user" "$DRIVER_ACTOR_ID" "$E2E_SEED_TENANT_ID"

  log_step "1.1 — GET /driver/task-views (find owned + forwarded tasks)"
  http_call GET "/driver/task-views"
  assert_status "200"

  TOTAL_VIEWS=$(json_get ".data.items | length")
  log_info "Total unified driver task views visible: ${TOTAL_VIEWS:-0}"

  OWNED_TASK_ID=$(echo "$RESP_BODY" | \
    jq -r '.data.items[] | select(((.orderDomain // .order_domain) == "owned") or (((.sourcePlatform // .source_platform) == null) or ((.sourcePlatform // .source_platform) == "drts"))) | (.taskId // .task_id)' \
      2>/dev/null | head -1 || true)
  FORWARDED_TASK_ID=$(echo "$RESP_BODY" | \
    jq -r '.data.items[] | select(((.orderDomain // .order_domain) == "forwarded") or (((.sourcePlatform // .source_platform) != null) and ((.sourcePlatform // .source_platform) != "drts"))) | (.taskId // .task_id)' \
      2>/dev/null | head -1 || true)

  log_step "1.2 — GET /driver/tasks (confirm owned tasks & detect any forwarded mirror row)"
  http_call GET "/driver/tasks"
  assert_status "200"

  TOTAL_TASKS=$(json_get ".data.items | length")
  log_info "Total owned-endpoint driver tasks visible: ${TOTAL_TASKS:-0}"

  if [[ -z "$OWNED_TASK_ID" ]]; then
    OWNED_TASK_ID=$(echo "$RESP_BODY" | \
      jq -r '.data.items[] | select(((.sourcePlatform // .source_platform) == null) or ((.sourcePlatform // .source_platform) == "drts")) | (.taskId // .task_id)' \
        2>/dev/null | head -1 || true)
  fi

  FORWARDED_OWNED_MIRROR_TASK_ID=$(echo "$RESP_BODY" | \
    jq -r '.data.items[] | select(((.sourcePlatform // .source_platform) != null) and ((.sourcePlatform // .source_platform) != "drts")) | (.taskId // .task_id)' \
      2>/dev/null | head -1 || true)
}

seed_missing_owned_task() {
  log_step "0.1 — Seed owned task for ${DRIVER_ACTOR_ID} via tenant/bookings + dispatch"
  local window_start window_end booking_id order_id dispatch_job_id assign_vehicle_id selected_candidate

  window_start=$(date -u -d "+1 hour" +"%Y-%m-%dT%H:%M:%SZ" 2>/dev/null \
    || date -u -v+1H +"%Y-%m-%dT%H:%M:%SZ")
  window_end=$(date -u -d "+2 hours" +"%Y-%m-%dT%H:%M:%SZ" 2>/dev/null \
    || date -u -v+2H +"%Y-%m-%dT%H:%M:%SZ")

  switch_actor "tenant_admin" "e2e-tenant-admin-001" "$E2E_SEED_TENANT_ID"

  BOOKING_FIXTURE=$(mktemp /tmp/drts-e2e-006-booking-XXXXXX.json)
  jq \
    --arg ws "$window_start" \
    --arg we "$window_end" \
    '.reservationWindowStart = $ws | .reservationWindowEnd = $we' \
    "${SCRIPT_DIR}/fixtures/e2e-booking-enterprise.json" > "$BOOKING_FIXTURE"

  http_call POST "/tenant/bookings" "$BOOKING_FIXTURE"
  assert_status "200|201"
  booking_id=$(json_get_first ".data.bookingId" ".data.booking_id")
  if [[ -z "$booking_id" ]]; then
    log_fail "E2E-006 setup: POST /tenant/bookings missing bookingId: ${RESP_BODY}"
    exit 1
  fi

  http_call GET "/tenant/bookings/${booking_id}"
  assert_status "200"
  order_id=$(json_get_first ".data.orderId" ".data.order_id")
  if [[ -z "$order_id" ]]; then
    log_fail "E2E-006 setup: GET /tenant/bookings/${booking_id} missing orderId: ${RESP_BODY}"
    exit 1
  fi

  switch_actor "ops_user" "e2e-ops-001"
  prime_enterprise_dispatch_supply_locations

  DISPATCH_FIXTURE=$(mktemp /tmp/drts-e2e-006-dispatch-XXXXXX.json)
  printf '%s\n' '{"mode":"auto"}' > "$DISPATCH_FIXTURE"
  http_call POST "/orders/${order_id}/dispatch" "$DISPATCH_FIXTURE"
  assert_status "200|201"
  dispatch_job_id=$(json_get_first ".data.dispatchJobId" ".data.dispatch_job_id")

  if [[ -z "$dispatch_job_id" ]]; then
    http_call GET "/dispatch/tasks"
    assert_status "200"
    dispatch_job_id=$(echo "$RESP_BODY" | jq -r --arg oid "$order_id" \
      '.data.items[] | select((.orderId // .order_id) == $oid) | (.dispatchJobId // .dispatch_job_id)' \
      2>/dev/null | head -1 || true)
  fi

  if [[ -z "$dispatch_job_id" ]]; then
    log_fail "E2E-006 setup: dispatchJobId missing for orderId=${order_id}"
    exit 1
  fi

  http_call GET "/dispatch/tasks/${dispatch_job_id}/candidates"
  assert_status "200"
  selected_candidate=$(echo "$RESP_BODY" | jq -c --arg did "$DRIVER_ACTOR_ID" \
    '(.data.items // [])
     | map(select(((.driverId // .driver_id) == $did) and ((.eligibilityDecision // .eligibility_decision // "eligible") != "ineligible")))
     | .[0] // empty' 2>/dev/null || true)

  if [[ -z "$selected_candidate" ]]; then
    log_fail "E2E-006 setup: eligible candidate ${DRIVER_ACTOR_ID} not found for dispatchJobId=${dispatch_job_id}: ${RESP_BODY}"
    exit 1
  fi

  assign_vehicle_id=$(echo "$selected_candidate" | jq -r '(.vehicleId // .vehicle_id // empty)' 2>/dev/null || true)
  if [[ -z "$assign_vehicle_id" ]]; then
    log_fail "E2E-006 setup: candidate missing vehicleId: ${selected_candidate}"
    exit 1
  fi

  ASSIGN_FIXTURE=$(mktemp /tmp/drts-e2e-006-assign-XXXXXX.json)
  jq \
    --arg jobId "$dispatch_job_id" \
    --arg vehicle "$assign_vehicle_id" \
    --arg driver "$DRIVER_ACTOR_ID" \
    '.dispatchJobId = $jobId | .vehicleId = $vehicle | .driverId = $driver' \
    "${SCRIPT_DIR}/fixtures/e2e-dispatch-assign.json" > "$ASSIGN_FIXTURE"

  http_call POST "/dispatch/assign" "$ASSIGN_FIXTURE"
  assert_status "200|201"
  log_ok "E2E-006 setup: seeded owned task for ${DRIVER_ACTOR_ID} (orderId=${order_id}, dispatchJobId=${dispatch_job_id})"
}

seed_missing_forwarded_task() {
  log_step "0.2 — Seed ${FORWARDER_SANDBOX_PLATFORM} presence + forwarded task for ${DRIVER_ACTOR_ID}"
  local existing_presence binding_state account_id binding_epoch online_status mirror_order_id

  switch_actor "driver_user" "$DRIVER_ACTOR_ID" "$E2E_SEED_TENANT_ID"
  http_call GET "/platform-presence"
  assert_status "200"

  existing_presence=$(echo "$RESP_BODY" | jq -c --arg p "$FORWARDER_SANDBOX_PLATFORM" \
    '(.data.presences // []) | map(select((.platformCode // .platform_code) == $p)) | .[0] // empty' \
    2>/dev/null || true)
  binding_state=$(echo "$existing_presence" | jq -r '(.bindingState // .binding_state // empty)' 2>/dev/null || true)
  account_id=$(echo "$existing_presence" | jq -r '(.accountId // .account_id // empty)' 2>/dev/null || true)
  binding_epoch=$(echo "$existing_presence" | jq -r '(.bindingEpoch // .binding_epoch // empty)' 2>/dev/null || true)
  online_status=$(echo "$existing_presence" | jq -r '(.status // empty)' 2>/dev/null || true)

  if [[ -z "$account_id" || "$binding_state" == "not_bound" ]]; then
    BIND_FIXTURE=$(mktemp /tmp/drts-e2e-006-bind-XXXXXX.json)
    jq -n \
      --arg platformCode "$FORWARDER_SANDBOX_PLATFORM" \
      --arg accountId "sbx-e2e-006-${_E2E_RUN_ID}" \
      '{ platformCode: $platformCode, accountId: $accountId }' > "$BIND_FIXTURE"
    http_call POST "/platform-presence/bind" "$BIND_FIXTURE"
    assert_status "200|201"
    account_id=$(json_get_first ".data.accountId" ".data.account_id")
    binding_epoch=$(json_get_first ".data.bindingEpoch" ".data.binding_epoch")
    online_status=$(json_get ".data.status")
  fi

  if [[ "$online_status" != "online" ]]; then
    ONLINE_FIXTURE=$(mktemp /tmp/drts-e2e-006-online-XXXXXX.json)
    jq -n \
      --arg platformCode "$FORWARDER_SANDBOX_PLATFORM" \
      --arg expectedAccountId "$account_id" \
      --arg expectedBindingEpoch "$binding_epoch" \
      '{
        platformCode: $platformCode,
        expectedAccountId: $expectedAccountId,
        expectedBindingEpoch: (if ($expectedBindingEpoch | length) > 0 then $expectedBindingEpoch else null end)
      }' > "$ONLINE_FIXTURE"
    http_call POST "/platform-presence/online" "$ONLINE_FIXTURE"
    assert_status "200|201"
  fi

  switch_actor "ops_user" "e2e-ops-001"
  INBOUND_FIXTURE=$(mktemp /tmp/drts-e2e-006-inbound-XXXXXX.json)
  jq -n \
    --arg platformCode "$FORWARDER_SANDBOX_PLATFORM" \
    --arg externalOrderId "SBX-E2E-006-${_E2E_RUN_ID}" \
    '{
      platformCode: $platformCode,
      externalOrderId: $externalOrderId,
      payload: {
        serviceBucket: "standard_taxi",
        pickupAddress: "台中市梧棲區中二路一段9號",
        dropoffAddress: "台中市大安區興安路378號",
        sandbox: true,
        scenario: "E2E-006"
      }
    }' > "$INBOUND_FIXTURE"

  http_call POST "/forwarder/orders/inbound" "$INBOUND_FIXTURE"
  assert_status "200|201"
  mirror_order_id=$(json_get ".data.mirrorOrderId")
  if [[ -z "$mirror_order_id" ]]; then
    log_fail "E2E-006 setup: POST /forwarder/orders/inbound missing mirrorOrderId: ${RESP_BODY}"
    exit 1
  fi

  BROADCAST_FIXTURE=$(mktemp /tmp/drts-e2e-006-broadcast-XXXXXX.json)
  jq -n --arg driverId "$DRIVER_ACTOR_ID" '{ candidateDriverIds: [$driverId] }' > "$BROADCAST_FIXTURE"
  http_call POST "/forwarder/orders/${mirror_order_id}/broadcast" "$BROADCAST_FIXTURE"
  assert_status "200|201"
  log_ok "E2E-006 setup: seeded forwarded task mirrorOrderId=${mirror_order_id} for ${DRIVER_ACTOR_ID}"
}

# ══════════════════════════════════════════════════════════════════════════════
# LEG 1 — Driver App: mixed owned + forwarded visibility
# ══════════════════════════════════════════════════════════════════════════════
log_surface "Driver App — mixed task inbox visibility"

scan_driver_mixed_inbox

if [[ -z "$OWNED_TASK_ID" || -z "$FORWARDED_TASK_ID" ]]; then
  if [[ -z "$OWNED_TASK_ID" ]]; then
    seed_missing_owned_task
  fi
  if [[ -z "$FORWARDED_TASK_ID" ]]; then
    seed_missing_forwarded_task
  fi
  scan_driver_mixed_inbox
fi

if [[ -z "$OWNED_TASK_ID" || -z "$FORWARDED_TASK_ID" ]]; then
  log_fail "E2E-006 requires one owned task and one forwarded task in the same driver inbox."
  log_fail "ownedTaskId=${OWNED_TASK_ID:-<missing>} forwardedTaskId=${FORWARDED_TASK_ID:-<missing>} forwardedOwnedMirrorTaskId=${FORWARDED_OWNED_MIRROR_TASK_ID:-<none>}"
  save_evidence "$SCENARIO" "driver" "mixedSampleStatus" "missing"
  exit 1
fi

chain_set "driver" "ownedTaskId" "$OWNED_TASK_ID"
chain_set "driver" "forwardedTaskId" "$FORWARDED_TASK_ID"
save_evidence "$SCENARIO" "driver" "ownedTaskId" "$OWNED_TASK_ID"
save_evidence "$SCENARIO" "driver" "forwardedTaskId" "$FORWARDED_TASK_ID"
if [[ -n "$FORWARDED_OWNED_MIRROR_TASK_ID" ]]; then
  save_evidence "$SCENARIO" "driver" "forwardedOwnedMirrorTaskId" "$FORWARDED_OWNED_MIRROR_TASK_ID"
fi
log_ok "Found ownedTaskId=${OWNED_TASK_ID} and forwardedTaskId=${FORWARDED_TASK_ID}"

# ══════════════════════════════════════════════════════════════════════════════
# LEG 2 — Driver App: owned vs forwarded detail, mirror reject, forwarded accept
# ══════════════════════════════════════════════════════════════════════════════
log_surface "Driver App — owned vs forwarded task detail & isolation"

log_step "2.1 — GET /driver/tasks/:ownedTaskId"
http_call GET "/driver/tasks/${OWNED_TASK_ID}"
assert_status "200"

OWNED_TASK_STATUS=$(json_get_first ".data.status" ".data.taskStatus")
OWNED_SOURCE_PLATFORM=$(json_get_first ".data.sourcePlatform" ".data.source_platform")
OWNED_ROUTE_LOCKED=$(json_get_first ".data.routeLocked" ".data.route_locked")

save_evidence "$SCENARIO" "driver" "ownedTaskStatus" "${OWNED_TASK_STATUS:-unknown}"
save_evidence "$SCENARIO" "driver" "ownedSourcePlatform" "${OWNED_SOURCE_PLATFORM:-drts}"

if [[ -n "$OWNED_SOURCE_PLATFORM" && "$OWNED_SOURCE_PLATFORM" != "null" && "$OWNED_SOURCE_PLATFORM" != "drts" ]]; then
  log_fail "Expected owned task sourcePlatform to be null/drts, got ${OWNED_SOURCE_PLATFORM}"
  exit 1
fi

if [[ "${OWNED_ROUTE_LOCKED:-false}" == "true" ]]; then
  log_fail "Expected owned task routeLocked!=true, got true"
  exit 1
fi
log_ok "Owned task keeps local authority metadata"

log_step "2.2 — GET /driver/task-views/:forwardedTaskId"
http_call GET "/driver/task-views/${FORWARDED_TASK_ID}"
assert_status "200"

FORWARDED_TASK_STATUS=$(json_get_first ".data.localStatus" ".data.local_status" ".data.status" ".data.taskStatus")
FORWARDED_SOURCE_PLATFORM=$(json_get_first ".data.sourcePlatform" ".data.source_platform")
FORWARDED_ORDER_DOMAIN=$(json_get_first ".data.orderDomain" ".data.order_domain")
FORWARDED_ROUTE_LOCKED=$(json_get_first ".data.routeLocked" ".data.route_locked")

save_evidence "$SCENARIO" "driver" "forwardedTaskStatus" "${FORWARDED_TASK_STATUS:-unknown}"
save_evidence "$SCENARIO" "driver" "forwardedSourcePlatform" "${FORWARDED_SOURCE_PLATFORM:-unknown}"
save_evidence "$SCENARIO" "driver" "forwardedRouteLocked" "${FORWARDED_ROUTE_LOCKED:-false}"

if [[ -z "$FORWARDED_SOURCE_PLATFORM" || "$FORWARDED_SOURCE_PLATFORM" == "null" || "$FORWARDED_SOURCE_PLATFORM" == "drts" ]]; then
  log_fail "Expected forwarded task to carry non-DRTS sourcePlatform metadata."
  exit 1
fi

if [[ -n "$FORWARDED_ORDER_DOMAIN" && "$FORWARDED_ORDER_DOMAIN" != "forwarded" ]]; then
  log_fail "Expected forwarded task orderDomain=forwarded, got ${FORWARDED_ORDER_DOMAIN}"
  exit 1
fi

if [[ "${FORWARDED_ROUTE_LOCKED:-false}" != "true" ]]; then
  log_fail "Expected forwarded task routeLocked=true, got ${FORWARDED_ROUTE_LOCKED:-false}"
  exit 1
fi

chain_set "driver" "forwardedSourcePlatform" "$FORWARDED_SOURCE_PLATFORM"
log_ok "Forwarded task routeLocked=true, sourcePlatform=${FORWARDED_SOURCE_PLATFORM}, status=${FORWARDED_TASK_STATUS}"

log_step "2.3 — POST /driver/tasks/:forwardedTarget/accept must reject forwarded mirror (403/404)"
FORWARDED_ACCEPTED_AT=$(date -u +"%Y-%m-%dT%H:%M:%SZ")
ACCEPT_FIXTURE=$(mktemp /tmp/drts-e2e-006-accept-XXXXXX.json)
jq --arg ts "$FORWARDED_ACCEPTED_AT" '.acceptedAt = $ts' \
  "${SCRIPT_DIR}/fixtures/e2e-driver-accept.json" > "$ACCEPT_FIXTURE"

REJECT_TARGET_TASK_ID="${FORWARDED_OWNED_MIRROR_TASK_ID:-$FORWARDED_TASK_ID}"
http_call POST "/driver/tasks/${REJECT_TARGET_TASK_ID}/accept" "$ACCEPT_FIXTURE"
if [[ -n "$FORWARDED_OWNED_MIRROR_TASK_ID" ]]; then
  assert_status "403"
  OWNED_REJECT_CODE=$(json_get ".error.code")
  OWNED_REJECT_REASON=$(json_get ".error.details.disabledReasonCode")
  if [[ "$OWNED_REJECT_CODE" != "ACTION_NOT_AUTHORIZED" || "$OWNED_REJECT_REASON" != "FORWARDED_TASK_OWNED_ACTION_FORBIDDEN" ]]; then
    log_fail "Expected ACTION_NOT_AUTHORIZED / FORWARDED_TASK_OWNED_ACTION_FORBIDDEN for mirror ${REJECT_TARGET_TASK_ID}, got code=${OWNED_REJECT_CODE:-empty} reason=${OWNED_REJECT_REASON:-empty}"
    exit 1
  fi
else
  assert_status "403|404"
fi
save_evidence "$SCENARIO" "driver" "ownedAcceptRejectedStatus" "$RESP_STATUS"
log_ok "Owned accept entry rejected forwarded task ${REJECT_TARGET_TASK_ID} with HTTP ${RESP_STATUS}"

log_step "2.4 — POST /driver/forwarded-orders/:forwardedTaskId/accept"
if [[ "${FORWARDED_TASK_STATUS:-}" != "broadcasted" && "${FORWARDED_TASK_STATUS:-}" != "pending_acceptance" ]]; then
  log_fail "Expected actionable forwarded task status (broadcasted|pending_acceptance), got ${FORWARDED_TASK_STATUS:-unknown}"
  exit 1
fi

FORWARDED_ACCEPT_FIXTURE=$(mktemp /tmp/drts-e2e-006-forwarded-accept-XXXXXX.json)
jq -n --arg driverId "$DRIVER_ACTOR_ID" '{ driverId: $driverId }' > "$FORWARDED_ACCEPT_FIXTURE"

http_call POST "/driver/forwarded-orders/${FORWARDED_TASK_ID}/accept" "$FORWARDED_ACCEPT_FIXTURE"
assert_status "200|201"

FORWARDED_ACCEPT_OUTCOME=$(json_get ".data.outcome")
FORWARDED_MIRROR_ORDER_ID=$(json_get ".data.managementCorrelationIds.mirrorOrderId")
if [[ -z "$FORWARDED_ACCEPT_OUTCOME" ]] || ! echo "$FORWARDED_ACCEPT_OUTCOME" | grep -qE "^(accept_pending|confirmed_by_platform|completed_synced)$"; then
  log_fail "Expected forwarded accept outcome accept_pending|confirmed_by_platform|completed_synced, got ${FORWARDED_ACCEPT_OUTCOME:-empty}"
  exit 1
fi
if [[ -z "$FORWARDED_MIRROR_ORDER_ID" ]]; then
  log_fail "Forwarded accept response missing managementCorrelationIds.mirrorOrderId"
  exit 1
fi
save_evidence "$SCENARIO" "driver" "forwardedAcceptedAt" "$FORWARDED_ACCEPTED_AT"
save_evidence "$SCENARIO" "driver" "forwardedAcceptOutcome" "$FORWARDED_ACCEPT_OUTCOME"
save_evidence "$SCENARIO" "driver" "forwardedMirrorOrderId" "$FORWARDED_MIRROR_ORDER_ID"
log_ok "Forwarded order accepted via formal endpoint: outcome=${FORWARDED_ACCEPT_OUTCOME}, mirrorOrderId=${FORWARDED_MIRROR_ORDER_ID}"

log_step "2.5 — GET /driver/task-views/:forwardedTaskId (verify readback after accept)"
http_call GET "/driver/task-views/${FORWARDED_TASK_ID}"
assert_status "200"

FORWARDED_POST_ACCEPT_STATUS=$(json_get_first ".data.localStatus" ".data.local_status" ".data.status" ".data.taskStatus")
FORWARDED_POST_ACCEPT_ROUTE_LOCKED=$(json_get_first ".data.routeLocked" ".data.route_locked")
FORWARDED_POST_ACCEPT_PLATFORM=$(json_get_first ".data.sourcePlatform" ".data.source_platform")

if [[ "${FORWARDED_POST_ACCEPT_ROUTE_LOCKED:-false}" != "true" || "$FORWARDED_POST_ACCEPT_PLATFORM" != "$FORWARDED_SOURCE_PLATFORM" ]]; then
  log_fail "Forwarded task-views readback lost metadata: routeLocked=${FORWARDED_POST_ACCEPT_ROUTE_LOCKED:-false} sourcePlatform=${FORWARDED_POST_ACCEPT_PLATFORM:-empty}"
  exit 1
fi
if [[ -z "$FORWARDED_POST_ACCEPT_STATUS" ]] || ! echo "$FORWARDED_POST_ACCEPT_STATUS" | grep -qE "^(accept_pending|confirmed_by_platform|completed_synced)$"; then
  log_fail "Expected forwarded task-views readback status in accept_pending|confirmed_by_platform|completed_synced, got ${FORWARDED_POST_ACCEPT_STATUS:-empty}"
  exit 1
fi
save_evidence "$SCENARIO" "driver" "forwardedTaskStatusAfterAccept" "$FORWARDED_POST_ACCEPT_STATUS"
log_ok "Forwarded task-views readback verified: status=${FORWARDED_POST_ACCEPT_STATUS}"

# ══════════════════════════════════════════════════════════════════════════════
# LEG 3 — Ops Console: forwarded task must not create owned order/assignment
# ══════════════════════════════════════════════════════════════════════════════
log_surface "Ops Console — no-owned-order & no-owned-assignment check"

switch_actor "ops_user" "e2e-ops-001"

log_step "3.1 — GET /dispatch/tasks"
http_call GET "/dispatch/tasks"
assert_status "200"

OWNED_JOB_FOR_FORWARDED=$(echo "$RESP_BODY" | \
  jq -r --arg tid "$FORWARDED_TASK_ID" --arg mid "$FORWARDED_MIRROR_ORDER_ID" \
    '.data.items[] | select(((.orderId // .order_id // .sourceTaskId // .source_task_id // .forwardedTaskId // .forwarded_task_id) == $tid) or ((.orderId // .order_id // .sourceTaskId // .source_task_id // .forwardedTaskId // .forwarded_task_id) == $mid)) | (.dispatchJobId // .dispatch_job_id)' \
  2>/dev/null | head -1 || true)

if [[ -n "$OWNED_JOB_FOR_FORWARDED" ]]; then
  log_fail "Found owned dispatch_assignment for forwarded task ${FORWARDED_TASK_ID}: dispatchJobId=${OWNED_JOB_FOR_FORWARDED}"
  exit 1
fi

log_step "3.2 — GET /orders (verify no owned order created for forwarded task)"
http_call GET "/orders"
assert_status "200"

OWNED_ORDER_FOR_FORWARDED=$(echo "$RESP_BODY" | \
  jq -r --arg tid "$FORWARDED_TASK_ID" --arg mid "$FORWARDED_MIRROR_ORDER_ID" \
    '.data.items[] | select(((.orderId // .order_id) == $tid) or ((.orderId // .order_id) == $mid) or ((.externalOrderId // .external_order_id) == $tid) or ((.mirrorOrderId // .mirror_order_id) == $mid)) | (.orderId // .order_id)' \
  2>/dev/null | head -1 || true)

if [[ -n "$OWNED_ORDER_FOR_FORWARDED" ]]; then
  log_fail "Found owned order for forwarded task ${FORWARDED_TASK_ID}: orderId=${OWNED_ORDER_FOR_FORWARDED}"
  exit 1
fi

save_evidence "$SCENARIO" "ops" "forwardedOwnedAssignmentDetected" "false"
save_evidence "$SCENARIO" "ops" "forwardedOwnedOrderDetected" "false"
log_ok "No owned order or dispatch job found for forwarded task"

# ══════════════════════════════════════════════════════════════════════════════
# LEG 4 — Earnings API: by-platform breakdown remains available
# ══════════════════════════════════════════════════════════════════════════════
log_surface "Ops Console — by-platform earnings breakdown"

log_step "4.1 — GET /platform-earnings/summary"
# Explicitly request the seeded demo driver (DRIVER_ACTOR_ID) rather than
# ops_user's own resolved identity. ops.phase1_platform_earnings_ledger.driver_id
# is a strict uuid column, and "drv-demo-001" is a non-uuid in-memory-fallback
# key (see platform-earnings.service.ts PLATFORM_EARNINGS_SEED /
# DEMO_DRIVER_ALIASES); platform-earnings.repository.ts recognizes this known
# demo identity and binds SQL NULL for it so the authoritative query still
# executes (zero rows) instead of throwing an invalid-UUID-syntax error, and
# the service's seeded fallback supplies the breakdown.
http_call GET "/platform-earnings/summary?driverId=${DRIVER_ACTOR_ID}"
assert_status "200"

EARNINGS_DRIVER_ID=$(json_get ".data.driverId")
EARNINGS_TOTAL_NET=$(json_get ".data.totalNet.amountMinor")
save_evidence "$SCENARIO" "earnings" "driverId" "${EARNINGS_DRIVER_ID:-unknown}"
save_evidence "$SCENARIO" "earnings" "totalNetAmountMinor" "${EARNINGS_TOTAL_NET:-0}"
log_ok "Platform earnings summary driverId=${EARNINGS_DRIVER_ID:-unknown} totalNet=${EARNINGS_TOTAL_NET:-0}"

log_step "4.2 — GET /platform-earnings/by-platform"
http_call GET "/platform-earnings/by-platform?driverId=${DRIVER_ACTOR_ID}"
assert_status "200"

PLATFORM_ITEM_COUNT=$(json_get ".data.items | length")
if [[ "${PLATFORM_ITEM_COUNT:-0}" -le 0 ]]; then
  log_fail "Expected at least one platform earnings item, got ${PLATFORM_ITEM_COUNT:-0}"
  exit 1
fi

PLATFORM_CODES=$(echo "$RESP_BODY" | jq -r '[.data.items[].platformCode] | join(",")' 2>/dev/null || true)
chain_set "earnings" "platformCodes" "${PLATFORM_CODES:-unknown}"
save_evidence "$SCENARIO" "earnings" "platformCodes" "${PLATFORM_CODES:-unknown}"
save_evidence "$SCENARIO" "earnings" "platformItemCount" "${PLATFORM_ITEM_COUNT:-0}"
log_ok "Platform earnings breakdown returned ${PLATFORM_ITEM_COUNT} items: ${PLATFORM_CODES:-unknown}"

# ══════════════════════════════════════════════════════════════════════════════
# CHAIN VERIFICATION
# ══════════════════════════════════════════════════════════════════════════════
log_step "Chain continuity assertions"
assert_chain "driver" "ownedTaskId"
assert_chain "driver" "forwardedTaskId"
assert_chain "driver" "forwardedSourcePlatform"
assert_chain "earnings" "platformCodes"

print_chain_summary

echo ""
log_ok "E2E-006 complete — driver multi-platform owned + forwarded chain passed."
echo -e "Evidence log: ${EVIDENCE_FILE}"
