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

DRIVER_ACTOR_ID="${E2E_DRIVER_ACTOR_ID:-e2e-driver-${E2E_SEED_DRIVER_ID}}"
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
ACCEPT_FIXTURE=""
FORWARDED_ACCEPT_FIXTURE=""

cleanup_e2e_006() {
  rm -f "${ACCEPT_FIXTURE:-}" "${FORWARDED_ACCEPT_FIXTURE:-}"
}
trap cleanup_e2e_006 EXIT

# ══════════════════════════════════════════════════════════════════════════════
# LEG 1 — Driver App: mixed owned + forwarded visibility
# ══════════════════════════════════════════════════════════════════════════════
log_surface "Driver App — mixed task inbox visibility"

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
http_call GET "/platform-earnings/summary"
assert_status "200"

EARNINGS_DRIVER_ID=$(json_get ".data.driverId")
EARNINGS_TOTAL_NET=$(json_get ".data.totalNet.amountMinor")
save_evidence "$SCENARIO" "earnings" "driverId" "${EARNINGS_DRIVER_ID:-unknown}"
save_evidence "$SCENARIO" "earnings" "totalNetAmountMinor" "${EARNINGS_TOTAL_NET:-0}"
log_ok "Platform earnings summary driverId=${EARNINGS_DRIVER_ID:-unknown} totalNet=${EARNINGS_TOTAL_NET:-0}"

log_step "4.2 — GET /platform-earnings/by-platform"
http_call GET "/platform-earnings/by-platform"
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
