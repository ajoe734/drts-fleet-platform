import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import type {
  OwnedOrderRecord,
  TrustedExecutionContext,
  VoiceCapabilityTokenClaims,
  VoiceResolvedLocation,
} from "@drts/contracts";
import { ApiRequestError } from "../../../apps/api/src/common/api-envelope";
import { OpsDispatchEventsService } from "../../../apps/api/src/common/ops-dispatch-events.service";
import { AuditNotificationService } from "../../../apps/api/src/modules/audit-notification/audit-notification.service";
import { CallcenterService } from "../../../apps/api/src/modules/callcenter/callcenter.service";
import { DriverProfileService } from "../../../apps/api/src/modules/driver-profile/driver-profile.service";
import { OwnedMobilityRepository } from "../../../apps/api/src/modules/owned-mobility/owned-mobility.repository";
import { OwnedMobilityService } from "../../../apps/api/src/modules/owned-mobility/owned-mobility.service";
import { OwnedMobilityTaskEventsService } from "../../../apps/api/src/modules/owned-mobility/owned-mobility-task-events.service";
import { RegulatoryRegistryService } from "../../../apps/api/src/modules/regulatory-registry/regulatory-registry.service";
import { ServiceAreaService } from "../../../apps/api/src/modules/service-area/service-area.service";
import { ServiceProductService } from "../../../apps/api/src/modules/service-product/service-product.service";
import { EligibilityContextResolver } from "../../../apps/api/src/modules/vehicle-eligibility/eligibility-context-resolver.service";
import { RuntimeEligibilityEvaluator } from "../../../apps/api/src/modules/vehicle-eligibility/runtime-eligibility-evaluator.service";
import { VehicleEligibilityService } from "../../../apps/api/src/modules/vehicle-eligibility/vehicle-eligibility.service";
import { VoiceBookingDraftService } from "../../../apps/api/src/modules/voice-booking/voice-booking-draft.service";
import type {
  VoiceBookingRepository,
  VoiceIntentRecord,
  VoiceProposalRecord,
  VoiceQueryExecutor,
  VoiceSessionRecord,
} from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import {
  DEFAULT_VOICE_DISPATCH_RECORDING_FINALIZE_WAIT_MAX_MS,
  DEFAULT_VOICE_DISPATCH_RECORDING_WAIT_MAX_MS,
  VoiceCommandRunnerService,
  type VoiceWorkExecutionResult,
} from "../../../apps/api/src/modules/voice-booking/voice-command-runner.service";
import { VoiceConfirmationService } from "../../../apps/api/src/modules/voice-booking/voice-confirmation.service";
import { VoiceDomainToolPorts } from "../../../apps/api/src/modules/voice-booking/voice-domain-tool-ports";
import { VoiceHandoffToolPorts } from "../../../apps/api/src/modules/voice-booking/voice-handoff-tool-ports";
import type { VoiceMediaRecordingAdapter } from "../../../apps/api/src/modules/voice-booking/voice-evidence.service";
import { OwnedAutonomousDispatchExecutorService } from "../../../apps/api/src/modules/owned-mobility/owned-autonomous-dispatch-executor.service";

const BRAND_ID = "brand-wait-1";
const SCOPE_ID = "33333333-3333-4333-8333-333333333333";
const LINE_ID = "44444444-4444-4444-8444-444444444444";
const ROUTE_PROFILE_ID = "00000000-0000-4000-8000-000000000001";
const DEFAULT_CHECKSUM = "a".repeat(64);
const DEFAULT_PLAYBACK_ID = "55555555-5555-4555-8555-555555555555";
const DEFAULT_SNAPSHOT_HASH = "sha256:snap-wait-1";

interface OrderRow {
  order_id: string;
  status: string;
  aggregate_version: number;
  record: OwnedOrderRecord & { recordingEvidenceRef?: string };
  updated_at: string;
}

interface WorkItemRow {
  work_id: string;
  command_id: string | null;
  voice_session_id: string | null;
  work_type: string;
  dedupe_key: string;
  payload_ref: string | null;
  status: string;
  attempt: number;
  run_after_ms: number;
  lease_epoch: number;
  leased_until_ms: number | null;
  last_error: string | null;
  created_at_ms: number;
}

interface CommandReceiptRow {
  command_id: string;
  intent_id: string;
  brand_id: string;
  call_id: string;
  action: string;
  payload_hash: string;
  status: "pending" | "succeeded" | "rejected";
  order_id: string | null;
  result_version: number;
  error_code: string | null;
  error_reason: string | null;
}

interface ConfirmationRow {
  confirmation_id: string;
  voice_session_id: string;
  intent_id: string;
  proposal_id: string;
  confirmation_purpose: string;
  draft_version: number;
  action: string;
  confirmation_method: string;
  snapshot_hash: string;
  readback_playback_id: string;
  readback_completed_event_id: string | null;
  input_epoch: number;
  media_epoch: number;
  control_sequence: number;
  lease_epoch: number;
  recording_checkpoint_id: string | null;
  evidence: Record<string, unknown>;
  state: string;
  decision: string | null;
  source_utterance_refs: string[];
  consumed_command_id: string | null;
  confirmed_at: string | null;
  expires_at: string;
  playback_generation: number;
  armed_after_playback_seq: number | null;
}

interface CheckpointRow {
  checkpoint_id: string;
  call_id: string;
  recording_id: string | null;
  manifest_version: number;
  manifest: Record<string, unknown>;
  manifest_hash: string;
  coverage: Record<string, unknown>;
  policy_version: string;
  verified_at: string | null;
}

interface RepairAuditRow {
  repair_id: string;
  work_id: string;
  request_id: string;
  actor_id: string;
  reason: string;
  expected_lease_epoch: number;
  previous_status: string;
  previous_attempt_count: number;
  previous_last_error: string | null;
  allocated_max_attempts: number;
  created_at_ms: number;
}

interface AttemptAuditRow {
  work_id: string;
  attempt_no: number;
  lease_epoch: number;
  attempt_stage: "started" | "terminal";
  outcome: "started" | "completed" | "failed" | "fenced";
  error_message: string | null;
}

function makeResolvedLocation(
  rawText: string,
  candidateId: string,
  lat: number,
  lng: number,
  nowMs: number,
): VoiceResolvedLocation {
  return {
    rawText,
    selectedCandidateId: candidateId,
    entranceId: null,
    address: {
      address: rawText,
      lat,
      lng,
      coordinateSource: "provider_candidate",
      geocodeConfidence: "exact",
      resolvedAt: new Date(nowMs).toISOString(),
    },
    resolutionVersion: "provider:now",
    validUntil: new Date(nowMs + 3_600_000).toISOString(),
  };
}

function validManifest(durableAtIso: string, checksum = DEFAULT_CHECKSUM) {
  return {
    objectKey: "recordings/wait-test/chk-1.ogg",
    objectVersion: "v1",
    checksum,
    byteLength: 4096,
    durableAt: durableAtIso,
  };
}

function validCoverage(params: {
  brandId?: string;
  callId: string;
  recordingId: string;
  legId?: string;
  snapshotHash?: string;
  readbackPlaybackId?: string;
  mediaEpoch?: number;
  receiptMediaEpoch?: number;
  startMs?: number;
  endMs?: number;
  confirmationReceipt?: Record<string, unknown> | null;
}) {
  const scope = {
    brandId: params.brandId ?? BRAND_ID,
    callId: params.callId,
    recordingId: params.recordingId,
    legId: params.legId ?? "leg-wait-1",
  };
  return {
    scope,
    snapshotHash: params.snapshotHash ?? DEFAULT_SNAPSHOT_HASH,
    readbackPlaybackId: params.readbackPlaybackId ?? DEFAULT_PLAYBACK_ID,
    mediaEpoch: params.mediaEpoch ?? 1,
    startMs: params.startMs ?? 0,
    endMs: params.endMs ?? 2000,
    ...(params.confirmationReceipt === null
      ? {}
      : {
          confirmationReceipt: params.confirmationReceipt ?? {
            scope,
            snapshotHash: params.snapshotHash ?? DEFAULT_SNAPSHOT_HASH,
            readbackPlaybackId:
              params.readbackPlaybackId ?? DEFAULT_PLAYBACK_ID,
            mediaEpoch: params.receiptMediaEpoch ?? params.mediaEpoch ?? 1,
            disclosure: { startMs: 0, endMs: 500 },
            readback: { startMs: 500, endMs: 1200, outcome: "completed" },
            confirmation: { method: "speech", startMs: 1200, endMs: 1800 },
          },
        }),
  };
}

function parseIntervalSeconds(sql: string, params: unknown[]): number {
  if (sql.includes("LEAST(30, 1 << LEAST(attempt, 5))")) {
    return -1; // handled by caller using row.attempt
  }
  if (sql.includes("interval '1 second' * $3")) {
    return Number(params[2] ?? 0);
  }
  const match = sql.match(/interval '(\d+) seconds?'/);
  return match ? Number(match[1]) : 0;
}

interface HarnessState {
  session: VoiceSessionRecord;
  orders: Map<string, OrderRow>;
  workItems: Map<string, WorkItemRow>;
  confirmations: Map<string, ConfirmationRow>;
  checkpoints: Map<string, CheckpointRow>;
  callSessions: Map<string, Record<string, unknown>>;
  commandReceipts: Map<string, CommandReceiptRow>;
  repairAudits: RepairAuditRow[];
  attemptAudits: AttemptAuditRow[];
  getNowMs: () => number;
}

/**
 * In-memory PostgreSQL table double implementing ONLY the SQL transport boundary.
 * All booking, confirmation, qualification, compliance gates, dispatch matching,
 * work-item claiming/fencing/retry/wake-up, and finalize_recording verification run
 * through the real production classes.
 */
function createRecordingWaitHarness(options?: {
  finalizeAdapter?: VoiceMediaRecordingAdapter;
  onBeforeDispatchQuery?: (sql: string, state: HarnessState) => void;
}) {
  let nowMs = Date.now();
  const voiceSessionId = randomUUID();
  const callId = `call_wait_${randomUUID().slice(0, 8)}`;
  const providerCallId = `pcall_${randomUUID().slice(0, 8)}`;
  const confirmationId = randomUUID();
  const recordingId = `rec_${randomUUID().slice(0, 8)}`;
  const legId = `leg_${randomUUID().slice(0, 8)}`;
  const playbackId = DEFAULT_PLAYBACK_ID;
  const readbackEventId = randomUUID();
  const requestId = randomUUID();

  const orders = new Map<string, OrderRow>();
  const callSessions = new Map<string, Record<string, unknown>>([
    [
      callId,
      { callId, recordingState: "pending", flags: ["recording_pending"] },
    ],
  ]);
  const workItems = new Map<string, WorkItemRow>();
  const commandReceipts = new Map<string, CommandReceiptRow>();
  const auditIntents = new Map<string, Record<string, unknown>>();
  const repairAudits: RepairAuditRow[] = [];
  const attemptAudits: AttemptAuditRow[] = [];
  const intents = new Map<string, VoiceIntentRecord>();
  const proposals = new Map<string, VoiceProposalRecord>();
  const confirmations = new Map<string, ConfirmationRow>();
  const checkpoints = new Map<string, CheckpointRow>();
  const sqlLog: string[] = [];

  const session: VoiceSessionRecord = {
    voiceSessionId,
    callId,
    providerAccountId: "acct-wait-1",
    providerCallId,
    resourceScopeId: SCOPE_ID,
    lineBindingId: LINE_ID,
    routeProfileId: ROUTE_PROFILE_ID,
    routeProfileVersion: 1,
    dialogState: "active",
    mediaState: "active",
    controlOwner: "ai",
    leaseEpoch: 1,
    sessionVersion: 1,
    commitStatus: "pending",
    recordingState: "capturing",
    confirmationState: "awaiting_answer",
    outcome: null,
    inputEpoch: 1,
    pendingInput: false,
    lastResolvedInputEpoch: 1,
    lastAppliedControlSequence: 2,
    conversationMode: "active",
    activeConfirmationId: confirmationId,
    createdAt: new Date(nowMs).toISOString(),
    updatedAt: new Date(nowMs).toISOString(),
  };

  const pickupLoc = makeResolvedLocation(
    "台北市大安區仁愛路四段",
    "cand-pickup",
    25.0338,
    121.5436,
    nowMs,
  );
  const dropoffLoc = makeResolvedLocation(
    "台北市信義區市府路1號",
    "cand-dropoff",
    25.0375,
    121.5637,
    nowMs,
  );

  const state: HarnessState = {
    session,
    orders,
    workItems,
    confirmations,
    checkpoints,
    callSessions,
    commandReceipts,
    repairAudits,
    attemptAudits,
    getNowMs: () => nowMs,
  };

  function cloneSnapshot() {
    return {
      session: structuredClone(session),
      orders: new Map(
        [...orders.entries()].map(([k, v]) => [k, structuredClone(v)]),
      ),
      callSessions: new Map(
        [...callSessions.entries()].map(([k, v]) => [k, structuredClone(v)]),
      ),
      workItems: new Map(
        [...workItems.entries()].map(([k, v]) => [k, structuredClone(v)]),
      ),
      commandReceipts: new Map(
        [...commandReceipts.entries()].map(([k, v]) => [k, structuredClone(v)]),
      ),
      auditIntents: new Map(
        [...auditIntents.entries()].map(([k, v]) => [k, structuredClone(v)]),
      ),
      repairAudits: structuredClone(repairAudits),
      attemptAudits: structuredClone(attemptAudits),
      intents: new Map(
        [...intents.entries()].map(([k, v]) => [k, structuredClone(v)]),
      ),
      proposals: new Map(
        [...proposals.entries()].map(([k, v]) => [k, structuredClone(v)]),
      ),
      confirmations: new Map(
        [...confirmations.entries()].map(([k, v]) => [k, structuredClone(v)]),
      ),
    };
  }

  function restoreSnapshot(snap: ReturnType<typeof cloneSnapshot>) {
    Object.assign(session, snap.session);
    orders.clear();
    for (const [k, v] of snap.orders) orders.set(k, v);
    callSessions.clear();
    for (const [k, v] of snap.callSessions) callSessions.set(k, v);
    workItems.clear();
    for (const [k, v] of snap.workItems) workItems.set(k, v);
    commandReceipts.clear();
    for (const [k, v] of snap.commandReceipts) commandReceipts.set(k, v);
    auditIntents.clear();
    for (const [k, v] of snap.auditIntents) auditIntents.set(k, v);
    repairAudits.length = 0;
    repairAudits.push(...snap.repairAudits);
    attemptAudits.length = 0;
    attemptAudits.push(...snap.attemptAudits);
    intents.clear();
    for (const [k, v] of snap.intents) intents.set(k, v);
    proposals.clear();
    for (const [k, v] of snap.proposals) proposals.set(k, v);
    confirmations.clear();
    for (const [k, v] of snap.confirmations) confirmations.set(k, v);
  }

  async function executeSql(
    rawSql: string,
    rawParams: unknown[] = [],
  ): Promise<{ rows: Record<string, unknown>[]; rowCount: number }> {
    const sql = rawSql.replace(/\s+/g, " ").trim();
    sqlLog.push(sql);
    options?.onBeforeDispatchQuery?.(sql, state);

    if (
      sql.startsWith("SET LOCAL ") ||
      sql.startsWith("SAVEPOINT ") ||
      sql.startsWith("RELEASE SAVEPOINT ") ||
      sql === "BEGIN" ||
      sql === "COMMIT" ||
      sql === "ROLLBACK"
    ) {
      return { rows: [], rowCount: 0 };
    }

    if (sql.includes("to_regclass('voice.phase1_work_item_attempt_audits')")) {
      return { rows: [{ exists: true }], rowCount: 1 };
    }
    if (sql.includes("to_regclass('voice.phase1_work_item_repair_audits')")) {
      return { rows: [{ exists: true }], rowCount: 1 };
    }

    if (sql.startsWith("SELECT voice_session_id FROM voice.session")) {
      return {
        rows: [{ voice_session_id: session.voiceSessionId }],
        rowCount: 1,
      };
    }

    if (
      sql.startsWith("SELECT recording_state") &&
      sql.includes("FROM voice.session")
    ) {
      const sid = String(rawParams[0]);
      if (sid !== session.voiceSessionId) return { rows: [], rowCount: 0 };
      return {
        rows: [
          {
            recording_state: session.recordingState,
            dialog_state: session.dialogState,
            media_state: session.mediaState,
            updated_at: session.updatedAt,
            updated_elapsed_ms: nowMs - Date.parse(session.updatedAt),
          },
        ],
        rowCount: 1,
      };
    }

    if (
      sql.includes("UPDATE voice.session SET recording_state = 'finalized'")
    ) {
      session.recordingState = "finalized";
      session.sessionVersion += 1;
      return { rows: [], rowCount: 1 };
    }

    if (
      sql.includes("UPDATE voice.session SET confirmation_state = 'consumed'")
    ) {
      session.confirmationState = "consumed";
      session.activeConfirmationId = null;
      session.sessionVersion += 1;
      return { rows: [], rowCount: 1 };
    }

    if (sql.startsWith("SELECT s.call_id, scope.brand_id")) {
      const sid = String(rawParams[0]);
      if (sid !== session.voiceSessionId) return { rows: [], rowCount: 0 };
      const boundOrders = [...intents.values()]
        .map((i) => i.boundOrderId)
        .filter((id): id is string => Boolean(id));
      if (boundOrders.length === 0) {
        return {
          rows: [
            {
              call_id: session.callId,
              brand_id: BRAND_ID,
              bound_order_id: null,
              resource_type: null,
              resource_ref: null,
            },
          ],
          rowCount: 1,
        };
      }
      return {
        rows: boundOrders.map((orderId) => ({
          call_id: session.callId,
          brand_id: BRAND_ID,
          bound_order_id: orderId,
          resource_type: "order",
          resource_ref: orderId,
        })),
        rowCount: boundOrders.length,
      };
    }

    if (sql.startsWith("SELECT scope_id FROM voice.resource_scope")) {
      return { rows: [{ scope_id: rawParams[0] }], rowCount: 1 };
    }

    if (sql.startsWith("SELECT record FROM crm.phase1_call_sessions")) {
      const rec = callSessions.get(String(rawParams[0]));
      return rec
        ? { rows: [{ record: structuredClone(rec) }], rowCount: 1 }
        : { rows: [], rowCount: 0 };
    }

    if (sql.startsWith("UPDATE crm.phase1_call_sessions")) {
      const cid = String(rawParams[0]);
      callSessions.set(cid, JSON.parse(String(rawParams[1])));
      return { rows: [], rowCount: 1 };
    }

    // Confirmed checkpoint JOIN query
    if (
      sql.includes("FROM voice.confirmation") &&
      sql.includes("JOIN voice.recording_checkpoint")
    ) {
      const reqSid = rawParams[0] ? String(rawParams[0]) : null;
      const reqConfirmationId = String(rawParams[1]);
      const reqCallId = String(rawParams[2]);
      const conf = confirmations.get(reqConfirmationId);
      if (!conf) return { rows: [], rowCount: 0 };
      if (reqSid && conf.voice_session_id !== reqSid)
        return { rows: [], rowCount: 0 };
      if (sql.includes("s.call_id = $3") && session.callId !== reqCallId)
        return { rows: [], rowCount: 0 };
      if (
        sql.includes("c.state IN") &&
        conf.state !== "accepted" &&
        conf.state !== "consumed"
      ) {
        return { rows: [], rowCount: 0 };
      }

      const requireVerified = sql.includes("rc.verified_at IS NOT NULL");
      const requireCallMatch = sql.includes("rc.call_id = $3");
      const candidates = [...checkpoints.values()]
        .filter((rc) => {
          if (requireCallMatch && rc.call_id !== reqCallId) return false;
          if (requireVerified && !rc.verified_at) return false;
          if (conf.recording_checkpoint_id !== null) {
            return rc.checkpoint_id === conf.recording_checkpoint_id;
          }
          return (
            rc.call_id === session.callId &&
            rc.coverage?.snapshotHash === conf.snapshot_hash &&
            rc.coverage?.readbackPlaybackId === conf.readback_playback_id
          );
        })
        .sort((a, b) => {
          if (b.manifest_version !== a.manifest_version) {
            return b.manifest_version - a.manifest_version;
          }
          return (
            Date.parse(b.verified_at ?? "") - Date.parse(a.verified_at ?? "")
          );
        });
      const match = candidates[0];
      if (!match) return { rows: [], rowCount: 0 };
      return {
        rows: [
          {
            checkpoint_id: match.checkpoint_id,
            checkpoint_call_id: match.call_id,
            recording_id: match.recording_id,
            manifest_version: match.manifest_version,
            manifest: structuredClone(match.manifest),
            manifest_hash: match.manifest_hash,
            coverage: structuredClone(match.coverage),
            policy_version: match.policy_version,
            verified_at: match.verified_at,
            confirmation_id: conf.confirmation_id,
            voice_session_id: conf.voice_session_id,
            session_call_id: session.callId,
            confirmation_state: conf.state,
            recording_checkpoint_id: conf.recording_checkpoint_id,
            snapshot_hash: conf.snapshot_hash,
            readback_playback_id: conf.readback_playback_id,
            media_epoch: conf.media_epoch,
          },
        ],
        rowCount: 1,
      };
    }

    if (sql.startsWith("SELECT confirmation_id FROM voice.confirmation")) {
      const sid = String(rawParams[0]);
      const propId = String(rawParams[1]);
      const found = [...confirmations.values()].filter(
        (c) =>
          c.voice_session_id === sid &&
          c.proposal_id === propId &&
          c.state === "awaiting_answer",
      );
      return {
        rows: found.map((c) => ({ confirmation_id: c.confirmation_id })),
        rowCount: found.length,
      };
    }

    if (sql.startsWith("UPDATE voice.confirmation SET state = 'consumed'")) {
      const cid = String(rawParams[0]);
      const conf = confirmations.get(cid);
      if (!conf) return { rows: [], rowCount: 0 };
      conf.state = "consumed";
      conf.decision = "confirm";
      conf.source_utterance_refs = JSON.parse(String(rawParams[1]));
      conf.confirmed_at = String(rawParams[2]);
      return { rows: [], rowCount: 1 };
    }

    if (sql.startsWith("INSERT INTO ops.phase1_owned_orders")) {
      const orderId = String(rawParams[0]);
      const status = String(rawParams[5] ?? "created");
      const record = JSON.parse(String(rawParams[14])) as OwnedOrderRecord & {
        recordingEvidenceRef?: string;
      };
      orders.set(orderId, {
        order_id: orderId,
        status: record.status ?? status,
        aggregate_version: Number(record.aggregateVersion ?? 1),
        record,
        updated_at: record.updatedAt ?? new Date(nowMs).toISOString(),
      });
      return { rows: [{ aggregate_version: 1 }], rowCount: 1 };
    }

    if (
      sql.startsWith(
        "SELECT status, record, aggregate_version FROM ops.phase1_owned_orders",
      )
    ) {
      const row = orders.get(String(rawParams[0]));
      if (!row) return { rows: [], rowCount: 0 };
      return {
        rows: [
          {
            status: row.status,
            record: structuredClone(row.record),
            aggregate_version: row.aggregate_version,
          },
        ],
        rowCount: 1,
      };
    }

    if (
      sql.startsWith(
        "SELECT record, aggregate_version FROM ops.phase1_owned_orders",
      )
    ) {
      const orderId = String(rawParams[0]);
      const row = orders.get(orderId);
      if (!row) return { rows: [], rowCount: 0 };
      if (rawParams.length >= 3) {
        const expectedCallId = rawParams[1] as string | null;
        const crmLinkedOrderId = rawParams[2] as string | null;
        const rowCallId = row.record.callId ?? null;
        const matches =
          (expectedCallId !== null && rowCallId === expectedCallId) ||
          (rowCallId === null &&
            crmLinkedOrderId !== null &&
            row.order_id === crmLinkedOrderId);
        if (!matches) return { rows: [], rowCount: 0 };
      }
      return {
        rows: [
          {
            record: structuredClone(row.record),
            aggregate_version: row.aggregate_version,
          },
        ],
        rowCount: 1,
      };
    }

    if (sql.startsWith("SELECT record FROM ops.phase1_owned_orders")) {
      const row = orders.get(String(rawParams[0]));
      if (!row) return { rows: [], rowCount: 0 };
      return { rows: [{ record: structuredClone(row.record) }], rowCount: 1 };
    }

    if (sql.startsWith("UPDATE ops.phase1_owned_orders")) {
      const orderId = String(rawParams[0]);
      const row = orders.get(orderId);
      if (!row) return { rows: [], rowCount: 0 };
      const patch = JSON.parse(String(rawParams[1])) as Record<string, unknown>;
      const merged = {
        ...row.record,
        ...patch,
      } as OwnedOrderRecord & { recordingEvidenceRef?: string };
      row.record = merged;
      row.status = typeof patch.status === "string" ? patch.status : row.status;
      row.aggregate_version = Number(
        patch.aggregateVersion ?? row.aggregate_version,
      );
      row.updated_at =
        typeof patch.updatedAt === "string" ? patch.updatedAt : row.updated_at;
      return { rows: [], rowCount: 1 };
    }

    if (sql.startsWith("INSERT INTO voice.command_receipt")) {
      const cmdId = String(rawParams[0]);
      const existing = [...commandReceipts.values()].find(
        (r) =>
          r.brand_id === String(rawParams[2]) &&
          r.call_id === String(rawParams[3]) &&
          r.intent_id === String(rawParams[1]) &&
          r.action === "create_owned_order",
      );
      if (existing) return { rows: [], rowCount: 0 };
      commandReceipts.set(cmdId, {
        command_id: cmdId,
        intent_id: String(rawParams[1]),
        brand_id: String(rawParams[2]),
        call_id: String(rawParams[3]),
        action: "create_owned_order",
        payload_hash: String(rawParams[4]),
        status: "succeeded",
        order_id: String(rawParams[5]),
        result_version: 1,
        error_code: null,
        error_reason: null,
      });
      return { rows: [{ command_id: cmdId }], rowCount: 1 };
    }

    if (sql.startsWith("SELECT order_id FROM voice.command_receipt")) {
      const row = commandReceipts.get(String(rawParams[0]));
      return row
        ? { rows: [{ order_id: row.order_id }], rowCount: 1 }
        : { rows: [], rowCount: 0 };
    }

    if (sql.startsWith("INSERT INTO voice.booking_audit_intent")) {
      auditIntents.set(String(rawParams[0]), {
        order_id: String(rawParams[1]),
        record: JSON.parse(String(rawParams[2])),
      });
      return { rows: [], rowCount: 1 };
    }

    if (sql.startsWith("INSERT INTO voice.work_item")) {
      const workId = randomUUID();
      const commandId = (rawParams[0] as string | null) ?? null;
      const vsid = (rawParams[1] as string | null) ?? null;
      const workType = String(rawParams[2]);
      const dedupeKey = String(rawParams[3]);
      const payloadRef = (rawParams[4] as string | null) ?? null;
      const exists = [...workItems.values()].find(
        (w) => w.dedupe_key === dedupeKey,
      );
      if (exists) return { rows: [], rowCount: 0 };
      workItems.set(workId, {
        work_id: workId,
        command_id: commandId,
        voice_session_id: vsid,
        work_type: workType,
        dedupe_key: dedupeKey,
        payload_ref: payloadRef,
        status: "pending",
        attempt: 0,
        run_after_ms: nowMs,
        lease_epoch: 0,
        leased_until_ms: null,
        last_error: null,
        created_at_ms: nowMs,
      });
      return { rows: [{ work_id: workId }], rowCount: 1 };
    }

    // Claim next work item
    if (sql.includes("WITH candidate AS")) {
      const supported = (rawParams[0] as string[] | null) ?? null;
      const eligible = [...workItems.values()]
        .filter((w) => {
          const claimable =
            (w.status === "pending" && w.run_after_ms <= nowMs) ||
            (w.status === "leased" &&
              w.leased_until_ms !== null &&
              w.leased_until_ms < nowMs);
          if (!claimable) return false;
          if (supported && !supported.includes(w.work_type)) return false;
          return true;
        })
        .sort((a, b) =>
          a.run_after_ms !== b.run_after_ms
            ? a.run_after_ms - b.run_after_ms
            : a.work_id.localeCompare(b.work_id),
        );
      const picked = eligible[0];
      if (!picked) return { rows: [], rowCount: 0 };
      picked.status = "leased";
      picked.attempt += 1;
      picked.lease_epoch += 1;
      picked.leased_until_ms = nowMs + 30_000;
      return {
        rows: [
          {
            work_id: picked.work_id,
            command_id: picked.command_id,
            voice_session_id: picked.voice_session_id,
            work_type: picked.work_type,
            dedupe_key: picked.dedupe_key,
            payload_ref: picked.payload_ref,
            lease_epoch: picked.lease_epoch,
            attempt: picked.attempt,
            created_at: new Date(picked.created_at_ms).toISOString(),
          },
        ],
        rowCount: 1,
      };
    }

    // Wake request_dispatch on finalize_recording
    if (
      sql.includes("UPDATE voice.work_item w") &&
      sql.includes("FROM voice.command_receipt r")
    ) {
      const orderId = String(rawParams[0]);
      const prefix = String(rawParams[1]).replace(/%$/, "");
      let updated = 0;
      for (const w of workItems.values()) {
        if (w.work_type !== "request_dispatch" || w.status !== "pending") {
          continue;
        }
        const receipt = w.command_id ? commandReceipts.get(w.command_id) : null;
        if (receipt?.order_id !== orderId) continue;
        w.run_after_ms = nowMs;
        if (w.last_error?.startsWith(prefix)) {
          w.last_error = null;
        }
        updated += 1;
      }
      return { rows: [], rowCount: updated };
    }

    // Lease check pre-dispatch
    if (
      sql.startsWith("SELECT work_id, status, lease_epoch FROM voice.work_item")
    ) {
      const w = workItems.get(String(rawParams[0]));
      if (!w) return { rows: [], rowCount: 0 };
      return {
        rows: [
          {
            work_id: w.work_id,
            status: w.status,
            lease_epoch: w.lease_epoch,
          },
        ],
        rowCount: 1,
      };
    }

    // Latest finalize_recording status for session
    if (
      sql.includes("FROM voice.work_item") &&
      sql.includes("work_type = 'finalize_recording'")
    ) {
      const sid = String(rawParams[0]);
      const found = [...workItems.values()]
        .filter(
          (w) =>
            w.voice_session_id === sid && w.work_type === "finalize_recording",
        )
        .sort((a, b) => b.created_at_ms - a.created_at_ms)[0];
      return found
        ? {
            rows: [
              {
                work_id: found.work_id,
                status: found.status,
                last_error: found.last_error,
                created_at: new Date(found.created_at_ms).toISOString(),
                elapsed_ms: nowMs - found.created_at_ms,
              },
            ],
            rowCount: 1,
          }
        : { rows: [], rowCount: 0 };
    }

    // Elapsed wait lookup
    if (sql.includes("AS elapsed_ms FROM voice.work_item")) {
      const w = workItems.get(String(rawParams[0]));
      if (!w) return { rows: [], rowCount: 0 };
      return {
        rows: [
          {
            created_at: new Date(w.created_at_ms).toISOString(),
            elapsed_ms: nowMs - w.created_at_ms,
          },
        ],
        rowCount: 1,
      };
    }

    // Repair audit latest lookup
    if (
      sql.includes("MAX(created_at)") &&
      sql.includes("phase1_work_item_repair_audits")
    ) {
      const wid = String(rawParams[0]);
      const matching = repairAudits.filter((r) => r.work_id === wid);
      if (matching.length === 0) {
        return {
          rows: [{ repaired_at: null, repair_elapsed_ms: null }],
          rowCount: 1,
        };
      }
      const maxCreated = Math.max(...matching.map((r) => r.created_at_ms));
      return {
        rows: [
          {
            repaired_at: new Date(maxCreated).toISOString(),
            repair_elapsed_ms: nowMs - maxCreated,
          },
        ],
        rowCount: 1,
      };
    }

    // repairFailedWorkItem lookup
    if (
      sql.includes("SELECT * FROM voice.phase1_work_item_repair_audits") &&
      sql.includes("request_id = $2")
    ) {
      const wid = String(rawParams[0]);
      const rid = String(rawParams[1]);
      const found = repairAudits.find(
        (r) => r.work_id === wid && r.request_id === rid,
      );
      if (!found) return { rows: [], rowCount: 0 };
      return {
        rows: [
          {
            ...found,
            created_at: new Date(found.created_at_ms).toISOString(),
          },
        ],
        rowCount: 1,
      };
    }

    if (sql.startsWith("INSERT INTO voice.phase1_work_item_repair_audits")) {
      const row: RepairAuditRow = {
        repair_id: randomUUID(),
        work_id: String(rawParams[0]),
        request_id: String(rawParams[1]),
        actor_id: String(rawParams[2]),
        reason: String(rawParams[3]),
        expected_lease_epoch: Number(rawParams[4]),
        previous_status: String(rawParams[5]),
        previous_attempt_count: Number(rawParams[6]),
        previous_last_error: (rawParams[7] as string | null) ?? null,
        allocated_max_attempts: Number(rawParams[8]),
        created_at_ms: nowMs,
      };
      repairAudits.push(row);
      return {
        rows: [
          { ...row, created_at: new Date(row.created_at_ms).toISOString() },
        ],
        rowCount: 1,
      };
    }

    if (
      sql.startsWith(
        "SELECT work_id, status, attempt, lease_epoch, last_error FROM voice.work_item",
      )
    ) {
      const w = workItems.get(String(rawParams[0]));
      if (!w) return { rows: [], rowCount: 0 };
      return {
        rows: [
          {
            work_id: w.work_id,
            status: w.status,
            attempt: w.attempt,
            lease_epoch: w.lease_epoch,
            last_error: w.last_error,
          },
        ],
        rowCount: 1,
      };
    }

    // Complete work item
    if (
      sql.startsWith("UPDATE voice.work_item") &&
      sql.includes("status = 'completed'")
    ) {
      const w = workItems.get(String(rawParams[0]));
      const expectedEpoch = Number(rawParams[1]);
      if (!w || w.status !== "leased" || w.lease_epoch !== expectedEpoch) {
        return { rows: [], rowCount: 0 };
      }
      w.status = "completed";
      w.leased_until_ms = null;
      w.last_error = null;
      return { rows: [{ work_id: w.work_id }], rowCount: 1 };
    }

    // Defer waiting for recording (does not consume failure budget)
    if (
      sql.startsWith("UPDATE voice.work_item") &&
      sql.includes("attempt = GREATEST(attempt - 1, 0)")
    ) {
      const w = workItems.get(String(rawParams[0]));
      const expectedEpoch = Number(rawParams[1]);
      if (!w || w.status !== "leased" || w.lease_epoch !== expectedEpoch) {
        return { rows: [], rowCount: 0 };
      }
      w.status = "pending";
      w.attempt = Math.max(w.attempt - 1, 0);
      w.leased_until_ms = null;
      if (sql.includes("last_error = NULL")) {
        w.run_after_ms = nowMs;
        w.last_error = null;
      } else {
        const delaySec = parseIntervalSeconds(sql, rawParams);
        w.run_after_ms = nowMs + delaySec * 1000;
        w.last_error = String(rawParams[3]);
      }
      return { rows: [{ work_id: w.work_id }], rowCount: 1 };
    }

    // Fail immediately (recording finalize failed or wait timeout)
    if (
      sql.startsWith("UPDATE voice.work_item") &&
      sql.includes("SET status = 'failed'")
    ) {
      const w = workItems.get(String(rawParams[0]));
      const expectedEpoch = Number(rawParams[1]);
      if (!w || w.status !== "leased" || w.lease_epoch !== expectedEpoch) {
        return { rows: [], rowCount: 0 };
      }
      w.status = "failed";
      w.leased_until_ms = null;
      w.last_error = String(rawParams[2]);
      return { rows: [{ work_id: w.work_id }], rowCount: 1 };
    }

    // Repair work item back to pending
    if (
      sql.startsWith("UPDATE voice.work_item") &&
      sql.includes("SET status = 'pending', attempt = 0")
    ) {
      const w = workItems.get(String(rawParams[0]));
      if (!w) return { rows: [], rowCount: 0 };
      w.status = "pending";
      w.attempt = 0;
      w.run_after_ms = nowMs;
      w.leased_until_ms = null;
      w.last_error = null;
      return { rows: [{ work_id: w.work_id }], rowCount: 1 };
    }

    // Normal failure retry / maxAttempts exhaustion
    if (
      sql.startsWith("UPDATE voice.work_item") &&
      sql.includes("CASE WHEN attempt >= $3 THEN 'failed' ELSE 'pending' END")
    ) {
      const w = workItems.get(String(rawParams[0]));
      const expectedEpoch = Number(rawParams[1]);
      const maxAttempts = Number(rawParams[2]);
      if (!w || w.status !== "leased" || w.lease_epoch !== expectedEpoch) {
        return { rows: [], rowCount: 0 };
      }
      w.status = w.attempt >= maxAttempts ? "failed" : "pending";
      w.leased_until_ms = null;
      const delaySec = Math.min(30, 1 << Math.min(w.attempt, 5));
      w.run_after_ms = nowMs + delaySec * 1000;
      w.last_error = String(rawParams[3]);
      return { rows: [{ work_id: w.work_id }], rowCount: 1 };
    }

    // Attempt audit inserts
    if (sql.startsWith("INSERT INTO voice.phase1_work_item_attempt_audits")) {
      const outcome = sql.includes("'started', 'started'")
        ? "started"
        : sql.includes("'completed'")
          ? "completed"
          : sql.includes("'fenced'")
            ? "fenced"
            : "failed";
      const stage = outcome === "started" ? "started" : "terminal";
      attemptAudits.push({
        work_id: String(rawParams[0]),
        attempt_no: Number(rawParams[1]),
        lease_epoch: Number(rawParams[2]),
        attempt_stage: stage,
        outcome,
        error_message:
          outcome === "fenced" || outcome === "failed"
            ? ((rawParams[3] as string | null) ?? null)
            : null,
      });
      return { rows: [], rowCount: 1 };
    }

    if (sql.includes("FROM voice.line_binding")) {
      return {
        rows: [
          {
            line_binding_id: String(rawParams[0] ?? LINE_ID),
            dnis: "0255501001",
            brand_id: BRAND_ID,
          },
        ],
        rowCount: 1,
      };
    }
    if (sql.includes("FROM admin.feature_flags")) {
      return sql.includes("ANY($1")
        ? { rows: [], rowCount: 0 }
        : { rows: [{ enabled: false }], rowCount: 1 };
    }

    throw new Error(`RecordingWaitHarness: unhandled SQL: ${sql}`);
  }

  const db = {
    isEnabled: () => true,
    query: (sql: string, params?: unknown[]) => executeSql(sql, params ?? []),
    connect: async () => ({
      query: (sql: string, params?: unknown[]) => executeSql(sql, params ?? []),
      release: () => undefined,
    }),
  };

  const withTransaction = async <T>(
    fn: (tx: VoiceQueryExecutor) => Promise<T>,
  ): Promise<T> => {
    const snap = cloneSnapshot();
    const tx: VoiceQueryExecutor = {
      query: ((sql: string, params?: readonly unknown[]) =>
        executeSql(
          sql,
          params ? [...params] : [],
        )) as VoiceQueryExecutor["query"],
    };
    try {
      return await fn(tx);
    } catch (err) {
      restoreSnapshot(snap);
      throw err;
    }
  };

  // Real domain services
  const auditService = new AuditNotificationService();
  const registry = new RegulatoryRegistryService(
    new OpsDispatchEventsService(new EventEmitter() as never),
    auditService,
    new DriverProfileService(auditService),
  );
  // Seed a fresh GPS fix near the pickup coordinates for the demo driver so
  // the real autonomous dispatch radius & freshness gate can produce an offer.
  void registry.recordDriverLocation({
    driverId: "drv-demo-001",
    lat: 25.034,
    lng: 121.544,
    accuracyM: 5,
    recordedAt: new Date(nowMs).toISOString(),
  });
  const products = new ServiceProductService(auditService);
  products.upsertRuntimeProfilePolicy({
    runtimeProfileCode: "ordinary_taxi",
    serviceProductCode: "taxi_realtime",
    active: true,
    effectiveFrom: "2020-01-01T00:00:00.000Z",
  });
  const areas = new ServiceAreaService();
  const eligibility = new VehicleEligibilityService(
    registry,
    auditService,
    undefined,
    products,
  );
  const runtimeEvaluator = new RuntimeEligibilityEvaluator(
    new EligibilityContextResolver(registry, products, eligibility),
    auditService,
  );
  const ownedRepo = new OwnedMobilityRepository(db as never);
  const ownedMobility = new OwnedMobilityService(
    registry,
    auditService,
    new CallcenterService(auditService),
    new OwnedMobilityTaskEventsService(new EventEmitter() as never),
    new OpsDispatchEventsService(new EventEmitter() as never),
    ownedRepo,
    undefined,
    eligibility,
    products,
    undefined,
    runtimeEvaluator,
    undefined,
    undefined,
    areas,
  );
  // Real loadOrderActionContext mock only at DB-loading seam? No: use real ownedMobility in-memory
  // state + override only loadOrderActionContext on the repository so prepareOrderAction reads
  // straight from the same orders map updated by finalize_recording SQL.
  const origLoadContext = ownedRepo.loadOrderActionContext.bind(ownedRepo);
  ownedRepo.loadOrderActionContext = async (key) => {
    if ("orderId" in key) {
      const row = orders.get(key.orderId);
      if (!row) return null;
      return {
        orders: [structuredClone(row.record)],
        dispatchJobs: (() => {
          const active = ownedMobility.getActiveDispatchJobForOrder(
            key.orderId,
          );
          const latest =
            active ?? ownedMobility.getLatestDispatchJobForOrder(key.orderId);
          return latest ? [structuredClone(latest)] : [];
        })(),
        dispatchAttempts: [],
        dispatchAssignments: ownedMobility
          .getDispatchAssignmentsForOrder(key.orderId)
          .map((a) => structuredClone(a)),
        driverTasks: ownedMobility
          .getDriverTasksForOrder(key.orderId)
          .map((t) => structuredClone(t)),
        dispatchTraceLogs: [],
        passengerDisclosureSnapshots: [],
      };
    }
    return origLoadContext(key);
  };
  ownedRepo.persistOrderWorkflow = async (_tx, changes) => {
    if (changes.orders) {
      for (const o of changes.orders) {
        const existing = orders.get(o.orderId);
        if (existing) {
          existing.record = structuredClone(o);
          existing.status = o.status;
          existing.aggregate_version = Number(
            o.aggregateVersion ?? existing.aggregate_version + 1,
          );
          existing.updated_at = o.updatedAt;
        }
      }
    }
  };
  ownedRepo.loadOrderCancellationForUpdate = async (_tx, orderId) => {
    const row = orders.get(orderId);
    if (!row) throw new Error(`Owned order ${orderId} missing`);
    const activeAssignment =
      ownedMobility.getActiveDispatchAssignmentForOrder(orderId);
    const activeTask = activeAssignment
      ? ownedMobility.getActiveDriverTaskForAssignment(
          activeAssignment.assignmentId,
        )
      : null;
    const activeJob = ownedMobility.getActiveDispatchJobForOrder(orderId);
    return {
      order: structuredClone(row.record),
      aggregateVersion: row.aggregate_version,
      assignmentVersion:
        ownedMobility.getDispatchAssignmentsForOrder(orderId).length,
      referralPassengerSubjectRef: null,
      assignment: activeAssignment ? structuredClone(activeAssignment) : null,
      task: activeTask ? structuredClone(activeTask) : null,
      dispatchJobs: activeJob ? [structuredClone(activeJob)] : [],
    };
  };
  ownedRepo.reserveDispatchResources = async () => [] as never;
  ownedRepo.updateOrderWithCas = async (_tx, order, expectedVersion) => {
    const row = orders.get(order.orderId);
    if (!row || row.aggregate_version !== expectedVersion) {
      throw new ApiRequestError(409, "ORDER_VERSION_CHANGED", "CAS mismatch");
    }
    const next = expectedVersion + 1;
    row.record = structuredClone({ ...order, aggregateVersion: next });
    row.status = order.status;
    row.aggregate_version = next;
    row.updated_at = order.updatedAt;
    return next;
  };

  const locationsStub = {
    async resolve(selection: { rawText: string; candidateId: string }) {
      return selection.candidateId === "cand-pickup" ? pickupLoc : dropoffLoc;
    },
  };

  const repository = {
    isEnabled: () => false,
    withTransaction,
    findSessionById: async (id: string) =>
      id === session.voiceSessionId ? structuredClone(session) : null,
    findResourceScopeById: async (id: string) =>
      id === SCOPE_ID
        ? {
            scopeId: SCOPE_ID,
            brandId: BRAND_ID,
            operatingUnitId: null,
            runtimeMapping: {
              runtimeProfileCode: "ordinary_taxi",
              serviceProductCode: "taxi_realtime",
            },
            grantedBy: "seed",
            status: "active",
            version: 1,
          }
        : null,
    findResolvedLocationByRef: async (_sid: string, ref: string) => {
      if (ref === "locref_pickup") return pickupLoc;
      if (ref === "locref_dropoff") return dropoffLoc;
      return null;
    },
    createOrGetTaskIntent: async (input: {
      voiceSessionId: string;
      taskRef: string;
      operationRef: string;
      action: string;
      effect: string;
      targetResourceType?: string | null;
      targetResourceRef?: string | null;
    }) => {
      const existing = [...intents.values()].find(
        (i) =>
          i.voiceSessionId === input.voiceSessionId &&
          i.operationRef === input.operationRef,
      );
      if (existing) return existing;
      const now = new Date(nowMs).toISOString();
      const record: VoiceIntentRecord = {
        intentId: randomUUID(),
        voiceSessionId: input.voiceSessionId,
        action: input.action,
        currentDraftVersion: 1,
        boundOrderId: null,
        status: "drafting",
        taskRef: input.taskRef,
        operationRef: input.operationRef,
        effect: input.effect,
        targetResourceType: input.targetResourceType ?? null,
        targetResourceRef: input.targetResourceRef ?? null,
        createdAt: now,
        updatedAt: now,
      };
      intents.set(record.intentId, record);
      return record;
    },
    createProposal: async (input: {
      proposalRef: string;
      voiceSessionId: string;
      intentId: string;
      taskRef: string;
      operationRef: string;
      proposalVersion: number;
      effect: string;
      resourceRefs: string[];
      payload: Record<string, unknown>;
      payloadHash: string;
      resourceVersions: Record<string, string>;
      policyVersion: string;
      locationEvidenceRefs: string[];
      authoritativeReadback: string;
      readbackVersion: string;
      confirmationPurpose: string;
      expiresAt: string;
    }) => {
      const existing = proposals.get(input.proposalRef);
      if (existing) return existing;
      const now = new Date(nowMs).toISOString();
      const record: VoiceProposalRecord = {
        proposalId: randomUUID(),
        proposalRef: input.proposalRef,
        voiceSessionId: input.voiceSessionId,
        intentId: input.intentId,
        taskRef: input.taskRef,
        operationRef: input.operationRef,
        proposalVersion: input.proposalVersion,
        effect: input.effect,
        resourceRefs: input.resourceRefs,
        payload: input.payload,
        payloadHash: input.payloadHash,
        resourceVersions: input.resourceVersions,
        policyVersion: input.policyVersion,
        identityGrantRef: null,
        locationEvidenceRefs: input.locationEvidenceRefs,
        amountMinor: null,
        currency: null,
        amountBasis: null,
        authoritativeReadback: input.authoritativeReadback,
        readbackVersion: input.readbackVersion,
        confirmationPurpose: input.confirmationPurpose,
        status: "prepared",
        expiresAt: input.expiresAt,
        createdAt: now,
        updatedAt: now,
      };
      proposals.set(record.proposalRef, record);
      return record;
    },
    findProposalByRef: async (ref: string) => proposals.get(ref) ?? null,
    updateProposalStatus: async (proposalId: string, status: string) => {
      for (const p of proposals.values()) {
        if (p.proposalId === proposalId) {
          p.status = status;
          return p;
        }
      }
      return null;
    },
    findActiveSessionConfirmation: async (sid: string) => {
      const active = [...confirmations.values()].find(
        (c) =>
          c.voice_session_id === sid &&
          ["readback_playing", "awaiting_answer", "accepted"].includes(c.state),
      );
      if (!active) return null;
      return {
        confirmationId: active.confirmation_id,
        voiceSessionId: active.voice_session_id,
        intentId: active.intent_id,
        proposalId: active.proposal_id,
        confirmationPurpose: active.confirmation_purpose,
        draftVersion: active.draft_version,
        action: active.action,
        confirmationMethod: active.confirmation_method,
        snapshotHash: active.snapshot_hash,
        readbackPlaybackId: active.readback_playback_id,
        readbackCompletedEventId: active.readback_completed_event_id,
        inputEpoch: active.input_epoch,
        mediaEpoch: active.media_epoch,
        controlSequence: active.control_sequence,
        leaseEpoch: active.lease_epoch,
        recordingCheckpointId: active.recording_checkpoint_id,
        evidence: active.evidence,
        state: active.state,
        decision: active.decision,
        sourceUtteranceRefs: active.source_utterance_refs,
        consumedCommandId: active.consumed_command_id,
        confirmedAt: active.confirmed_at,
        expiresAt: active.expires_at,
        playbackGeneration: active.playback_generation,
        armedAfterPlaybackSeq: active.armed_after_playback_seq,
      };
    },
    bindIntentResource: async (input: {
      intentId: string;
      boundOrderId?: string | null;
      status: string;
    }) => {
      const intent = intents.get(input.intentId);
      if (intent) {
        intent.boundOrderId = input.boundOrderId ?? intent.boundOrderId;
        intent.status = input.status;
      }
    },
    upsertCallResourceLink: async () => undefined,
    appendApplicationEvent: async () => undefined,
    findReceiptById: async (cmdId: string) => {
      const row = commandReceipts.get(cmdId);
      if (!row) return null;
      return {
        commandId: row.command_id,
        intentId: row.intent_id,
        brandId: row.brand_id,
        callId: row.call_id,
        action: row.action,
        payloadHash: row.payload_hash,
        status: row.status,
        orderId: row.order_id,
        resultVersion: row.result_version,
        errorCode: row.error_code,
        errorReason: row.error_reason,
      };
    },
    resolveRecordingContinuationScope: async () => ({
      brandId: BRAND_ID,
      callId,
      recordingId,
      legId,
    }),
  } as unknown as VoiceBookingRepository;

  const drafts = new VoiceBookingDraftService(
    repository,
    locationsStub as unknown as ConstructorParameters<
      typeof VoiceBookingDraftService
    >[1],
    areas,
    products,
  );

  // Real VoiceConfirmationService
  const confirmationService = new VoiceConfirmationService(
    repository,
    {} as never,
    {} as never,
  );

  const commands = {
    repository,
    enqueue: async (
      tx: VoiceQueryExecutor,
      commandId: string,
      vsid: string,
      workType: string,
    ) => {
      await tx.query(
        `INSERT INTO voice.work_item (command_id, voice_session_id, work_type, dedupe_key, payload_ref, run_after)
         VALUES ($1, $2, $3, $4, $5, now())
         ON CONFLICT (dedupe_key) DO NOTHING`,
        [commandId, vsid, workType, `${commandId}:${workType}`, commandId],
      );
    },
  };

  const ports = new VoiceDomainToolPorts(
    new VoiceHandoffToolPorts(repository, {} as never),
    undefined,
    undefined,
    {
      sessions: {} as never,
      sessionRepository: {
        findAssertedCallerPhone: async () => "0912345678",
      } as never,
      repository,
      contacts: {} as never,
      drafts,
      confirmation: confirmationService,
      credential: "cred",
      commands: commands as never,
    },
    undefined,
    undefined,
    {
      ownedMobility,
      ownedMobilityRepository: ownedRepo,
    },
  );

  const defaultFinalizeAdapter: VoiceMediaRecordingAdapter = {
    async finalizeRecording(params) {
      return {
        recordingId: params.scope.recordingId,
        scope: { ...params.scope, legId: params.scope.legId! },
        manifestRef: validManifest(new Date(nowMs).toISOString()),
        coverage: {
          startMs: 0,
          endMs: 2000,
          channels: ["inbound", "outbound"],
          closedEventId: `close:${params.scope.recordingId}`,
          endedAt: new Date(nowMs - 500).toISOString(),
        },
        verifiedAt: new Date(nowMs).toISOString(),
      };
    },
  };

  const makeRunner = (
    executor: OwnedAutonomousDispatchExecutorService = ownedMobility.getAutonomousDispatchExecutor(),
    adapter: VoiceMediaRecordingAdapter = options?.finalizeAdapter ??
      defaultFinalizeAdapter,
  ) =>
    new VoiceCommandRunnerService(
      commands as never,
      ownedRepo,
      executor,
      undefined,
      undefined,
      adapter,
    );

  const claims: VoiceCapabilityTokenClaims = {
    iss: "drts_voice_capability_issuer",
    aud: "voice-tool-gateway",
    exp: Math.floor(nowMs / 1000) + 600,
    iat: Math.floor(nowMs / 1000),
    servicePrincipalId: "svc-voice-media-worker",
    voiceSessionId,
    resourceScopeId: SCOPE_ID,
    routeProfileVersion: 1,
    leaseEpoch: 1,
    scopes: ["session_execute", "order_read_bound"],
  };

  function makeTrustedContext(
    execRef: string,
    withUtterance = false,
  ): TrustedExecutionContext {
    return {
      voiceSessionId,
      resourceScopeId: SCOPE_ID,
      routeProfileVersion: 1,
      controlOwner: "ai",
      leaseEpoch: 1,
      sessionVersion: session.sessionVersion,
      providerConnectionGeneration: 1,
      providerResponseId: "resp-wait-1",
      providerCallId,
      executionRef: execRef,
      sourceUtteranceRefs: ["utt-confirm-1"],
      inputEpoch: 1,
      lastProcessedInputSequence: 2,
      ...(withUtterance
        ? {
            confirmationUtterance: {
              requestId,
              providerResponseId: "resp-wait-1",
              providerItemId: "item-confirm-1",
              providerCallId,
              sourceUtteranceRef: "utt-confirm-1",
              callerLegId: voiceSessionId,
              confirmationId,
              startedAfterPlaybackSeq: 1,
              playbackGeneration: 1,
              echoFiltered: true,
            },
          }
        : {}),
    };
  }

  /** Prepares a booking and confirms it through the real VoiceDomainToolPorts + VoiceConfirmationService path. */
  async function createConfirmedVoiceBooking(): Promise<{
    orderId: string;
    proposalRef: string;
    commandId: string;
    dispatchWorkId: string;
  }> {
    const prep = await ports.executeToolCall(
      {
        name: "prepare_booking",
        args: {
          pickup_location_ref: "locref_pickup",
          dropoff_location_ref: "locref_dropoff",
          timing: { mode: "on_demand" },
          passenger_count: 1,
        },
      } as never,
      {
        claims,
        trustedContext: makeTrustedContext("exec-prepare-1"),
        authorizedOrderIds: [],
        verifiedCallScope: {
          lineBindingId: LINE_ID,
          resourceScope: {
            brandId: BRAND_ID,
            runtimeMapping: {
              runtimeProfileCode: "ordinary_taxi",
              serviceProductCode: "taxi_realtime",
            },
          },
        },
        signal: new AbortController().signal,
      },
    );
    expect(prep.outcome, JSON.stringify(prep)).toBe("ok");
    const proposalRef = String(prep.data.proposal_ref);
    const proposal = proposals.get(proposalRef)!;

    // Seed armed confirmation slot in awaiting_answer (mirrors completed present_confirmation playback).
    confirmations.set(confirmationId, {
      confirmation_id: confirmationId,
      voice_session_id: voiceSessionId,
      intent_id: proposal.intentId,
      proposal_id: proposal.proposalId,
      confirmation_purpose: proposal.confirmationPurpose,
      draft_version: 1,
      action: "create_owned_order",
      confirmation_method: "speech",
      snapshot_hash: DEFAULT_SNAPSHOT_HASH,
      readback_playback_id: playbackId,
      readback_completed_event_id: readbackEventId,
      input_epoch: 1,
      media_epoch: 1,
      control_sequence: 2,
      lease_epoch: 1,
      recording_checkpoint_id: null,
      evidence: { armedAtInputEpoch: 1 },
      state: "awaiting_answer",
      decision: null,
      source_utterance_refs: [],
      consumed_command_id: null,
      confirmed_at: null,
      expires_at: new Date(nowMs + 120_000).toISOString(),
      playback_generation: 1,
      armed_after_playback_seq: 1,
    });

    const confirmed = await ports.executeToolCall(
      {
        name: "respond_to_confirmation",
        args: { proposal_ref: proposalRef, decision: "confirm" },
      } as never,
      {
        claims,
        trustedContext: makeTrustedContext("exec-confirm-1", true),
        authorizedOrderIds: [],
        verifiedCallScope: {
          lineBindingId: LINE_ID,
          resourceScope: {
            brandId: BRAND_ID,
            runtimeMapping: {
              runtimeProfileCode: "ordinary_taxi",
              serviceProductCode: "taxi_realtime",
            },
          },
        },
        signal: new AbortController().signal,
      },
    );
    expect(confirmed.outcome, JSON.stringify(confirmed)).toBe("ok");
    const orderId = String(confirmed.data.booking_ref);
    const dispatchWork = [...workItems.values()].find(
      (w) => w.work_type === "request_dispatch",
    )!;
    expect(dispatchWork).toBeTruthy();
    return {
      orderId,
      proposalRef,
      commandId: dispatchWork.command_id!,
      dispatchWorkId: dispatchWork.work_id,
    };
  }

  function enqueueFinalizeRecording() {
    const workId = randomUUID();
    const row: WorkItemRow = {
      work_id: workId,
      command_id: null,
      voice_session_id: voiceSessionId,
      work_type: "finalize_recording",
      dedupe_key: `finalize_recording:ai:${voiceSessionId}`,
      payload_ref: JSON.stringify({
        voiceSessionId,
        callId,
        brandId: BRAND_ID,
      }),
      status: "pending",
      attempt: 0,
      run_after_ms: nowMs,
      lease_epoch: 0,
      leased_until_ms: null,
      last_error: null,
      created_at_ms: nowMs,
    };
    workItems.set(workId, row);
    return row;
  }

  function closeCallSession() {
    session.dialogState = "closed";
    session.mediaState = "ended";
    session.recordingState = "finalizing";
    session.updatedAt = new Date(nowMs).toISOString();
    return enqueueFinalizeRecording();
  }

  function seedCheckpoint(overrides?: Partial<CheckpointRow>): CheckpointRow {
    const checkpointId = overrides?.checkpoint_id ?? randomUUID();
    const row: CheckpointRow = {
      checkpoint_id: checkpointId,
      call_id: overrides?.call_id ?? callId,
      recording_id:
        "recording_id" in (overrides ?? {})
          ? (overrides?.recording_id ?? null)
          : recordingId,
      manifest_version: overrides?.manifest_version ?? 1,
      manifest:
        overrides?.manifest ?? validManifest(new Date(nowMs).toISOString()),
      manifest_hash: overrides?.manifest_hash ?? DEFAULT_CHECKSUM,
      coverage:
        overrides?.coverage ??
        validCoverage({
          callId: overrides?.call_id ?? callId,
          recordingId: overrides?.recording_id ?? recordingId,
        }),
      policy_version: overrides?.policy_version ?? "uv-policy-20260906-v1",
      verified_at:
        "verified_at" in (overrides ?? {})
          ? (overrides?.verified_at ?? null)
          : new Date(nowMs).toISOString(),
    };
    checkpoints.set(checkpointId, row);
    return row;
  }

  return {
    state,
    callId,
    voiceSessionId,
    confirmationId,
    recordingId,
    legId,
    playbackId,
    ownedMobility,
    ownedRepo,
    orders,
    workItems,
    confirmations,
    checkpoints,
    repairAudits,
    attemptAudits,
    sqlLog,
    getNowMs: () => nowMs,
    advanceMs: (ms: number) => {
      nowMs += ms;
    },
    makeRunner,
    createConfirmedVoiceBooking,
    enqueueFinalizeRecording,
    closeCallSession,
    seedCheckpoint,
  };
}

type DeferredResult = VoiceWorkExecutionResult & { deferred?: boolean };

describe("DEV-FIX-EDA0FCE0C519BD02: voice request_dispatch recording wait & wake-up", () => {
  it("defers request_dispatch beyond 5 polls without consuming attempt budget, wakes immediately on finalize_recording, and dispatches once across replay/restart", async () => {
    const h = createRecordingWaitHarness();
    const { orderId, dispatchWorkId } = await h.createConfirmedVoiceBooking();

    const initialOrder = h.orders.get(orderId)!.record;
    expect(initialOrder.recordingId).toBeNull();
    expect(initialOrder.complianceFlags).toEqual(["recording_pending"]);

    const runner = h.makeRunner();

    for (let poll = 1; poll <= 6; poll += 1) {
      const res = (await runner.runOnce({
        supportedTypes: ["request_dispatch"],
      })) as DeferredResult;
      expect(res.success).toBe(false);
      expect(res.deferred).toBe(true);
      expect(res.error).toMatch(/^VOICE_DISPATCH_WAITING_FOR_RECORDING/);

      const row = h.workItems.get(dispatchWorkId)!;
      expect(row.status).toBe("pending");
      expect(row.attempt).toBe(0);
      expect(row.lease_epoch).toBe(poll);
      expect(row.run_after_ms).toBeGreaterThan(h.getNowMs());
      expect(h.ownedMobility.getDriverTasksForOrder(orderId)).toHaveLength(0);

      // Before run_after elapses, polling must not re-claim immediately.
      expect(
        await runner.runOnce({ supportedTypes: ["request_dispatch"] }),
      ).toBeNull();

      // Advance clock past run_after for the next poll.
      h.advanceMs(row.run_after_ms - h.getNowMs());
    }

    // Push run_after forward so wake-up MUST actually reset run_after <= now().
    h.workItems.get(dispatchWorkId)!.run_after_ms = h.getNowMs() + 30_000;
    h.enqueueFinalizeRecording();
    const finalized = await runner.runOnce({
      supportedTypes: ["finalize_recording"],
    });
    expect(finalized?.success).toBe(true);

    const boundOrder = h.orders.get(orderId)!.record;
    expect(boundOrder.recordingId).toBe(h.recordingId);
    expect(boundOrder.recordingEvidenceRef).toBe(
      "recordings/wait-test/chk-1.ogg",
    );
    expect(boundOrder.complianceFlags).toEqual(["recording_bound"]);

    const woken = h.workItems.get(dispatchWorkId)!;
    expect(woken.status).toBe("pending");
    expect(woken.attempt).toBe(0);
    expect(woken.run_after_ms).toBeLessThanOrEqual(h.getNowMs());
    expect(woken.last_error).toBeNull();

    // Immediately claimable with NO clock advance.
    const dispatched = await runner.runOnce({
      supportedTypes: ["request_dispatch"],
    });
    expect(dispatched).toMatchObject({
      success: true,
      result: { status: "offered", orderId },
    });
    expect(h.workItems.get(dispatchWorkId)!.status).toBe("completed");
    expect(h.ownedMobility.getActiveDispatchJobForOrder(orderId)).toBeTruthy();
    expect(h.ownedMobility.getDriverTasksForOrder(orderId)).toHaveLength(1);

    // Replay and fresh peer restart must NOT dispatch a second time.
    expect(
      await runner.runOnce({ supportedTypes: ["request_dispatch"] }),
    ).toBeNull();
    const freshRunner = h.makeRunner(
      new OwnedAutonomousDispatchExecutorService(h.ownedMobility),
    );
    expect(
      await freshRunner.runOnce({ supportedTypes: ["request_dispatch"] }),
    ).toBeNull();
    expect(h.ownedMobility.getActiveDispatchJobForOrder(orderId)).toBeTruthy();
    expect(h.ownedMobility.getDriverTasksForOrder(orderId)).toHaveLength(1);
  });

  it("keeps original 5-attempt retry/failure limit when blocked by recording plus another compliance gate", async () => {
    const h = createRecordingWaitHarness();
    const { orderId, dispatchWorkId } = await h.createConfirmedVoiceBooking();
    const multiGateExecutor = {
      requestDispatch: vi.fn(async () => {
        throw new ApiRequestError(
          409,
          "DISPATCH_COMPLIANCE_BLOCKED",
          "Blocked by recording and service_area gates",
          { orderId, gateTypes: ["recording", "service_area"] },
        );
      }),
    } as unknown as OwnedAutonomousDispatchExecutorService;
    const runner = h.makeRunner(multiGateExecutor);

    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const res = (await runner.runOnce({
        supportedTypes: ["request_dispatch"],
      })) as DeferredResult;
      expect(res.success).toBe(false);
      expect(res.deferred).toBeUndefined();
      const row = h.workItems.get(dispatchWorkId)!;
      expect(row.attempt).toBe(attempt);
      expect(row.status).toBe(attempt === 5 ? "failed" : "pending");
      if (attempt < 5) {
        h.advanceMs(Math.max(0, row.run_after_ms - h.getNowMs()));
      }
    }
    expect(multiGateExecutor.requestDispatch).toHaveBeenCalledTimes(5);
  });

  it("keeps original 5-attempt retry/failure limit for non-recording errors", async () => {
    const h = createRecordingWaitHarness();
    const { dispatchWorkId } = await h.createConfirmedVoiceBooking();
    const failingExecutor = {
      requestDispatch: vi.fn(async () => {
        throw new Error("transient dispatch failure");
      }),
    } as unknown as OwnedAutonomousDispatchExecutorService;
    const runner = h.makeRunner(failingExecutor);

    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const res = (await runner.runOnce({
        supportedTypes: ["request_dispatch"],
      })) as DeferredResult;
      expect(res.success).toBe(false);
      expect(res.deferred).toBeUndefined();
      const row = h.workItems.get(dispatchWorkId)!;
      expect(row.attempt).toBe(attempt);
      expect(row.status).toBe(attempt === 5 ? "failed" : "pending");
      if (attempt < 5) {
        h.advanceMs(Math.max(0, row.run_after_ms - h.getNowMs()));
      }
    }
    expect(failingExecutor.requestDispatch).toHaveBeenCalledTimes(5);
  });

  it("terminates waiting request_dispatch when finalize_recording fails and allows recovery via repairFailedWorkItem", async () => {
    const h = createRecordingWaitHarness({
      finalizeAdapter: {
        async finalizeRecording() {
          throw new Error("recorder_storage_unavailable");
        },
      },
    });
    const { orderId, dispatchWorkId } = await h.createConfirmedVoiceBooking();
    const runner = h.makeRunner();

    const firstWait = (await runner.runOnce({
      supportedTypes: ["request_dispatch"],
    })) as DeferredResult;
    expect(firstWait.deferred).toBe(true);
    expect(h.workItems.get(dispatchWorkId)!.attempt).toBe(0);

    h.enqueueFinalizeRecording();
    const failedFinalize = await runner.runOnce({
      supportedTypes: ["finalize_recording"],
      maxAttempts: 1,
    });
    expect(failedFinalize?.success).toBe(false);

    h.advanceMs(
      Math.max(0, h.workItems.get(dispatchWorkId)!.run_after_ms - h.getNowMs()),
    );
    const failedDispatch = await runner.runOnce({
      supportedTypes: ["request_dispatch"],
    });
    expect(failedDispatch?.success).toBe(false);
    expect(failedDispatch?.error).toMatch(
      /^VOICE_DISPATCH_RECORDING_FINALIZE_FAILED/,
    );
    const rowAfterFail = h.workItems.get(dispatchWorkId)!;
    expect(rowAfterFail.status).toBe("failed");

    // Existing ops repair path recovers the failed work item in-place.
    const repaired = await runner.repairFailedWorkItem({
      workId: dispatchWorkId,
      requestId: "repair-req-finalize-1",
      actorId: "ops-admin-1",
      reason: "Recording finalized manually after outage",
      expectedLeaseEpoch: rowAfterFail.lease_epoch,
    });
    expect(repaired.deduped).toBe(false);
    expect(h.repairAudits).toHaveLength(1);
    expect(h.workItems.get(dispatchWorkId)!.status).toBe("pending");
    expect(h.workItems.get(dispatchWorkId)!.attempt).toBe(0);

    // Bind recording and verify repaired request_dispatch succeeds.
    const orderRow = h.orders.get(orderId)!;
    orderRow.record.recordingId = h.recordingId;
    orderRow.record.recordingEvidenceRef = "recordings/manual-recovery.ogg";
    orderRow.record.complianceFlags = ["recording_bound"];

    const recovered = await runner.runOnce({
      supportedTypes: ["request_dispatch"],
    });
    expect(recovered).toMatchObject({
      success: true,
      result: { status: "offered", orderId },
    });
  });

  it("keeps waiting while call is still active past finalize wait cap and ignores VOICE_PBX_CALL_AUTHORITY_TTL_SECONDS", async () => {
    const prevTtl = process.env.VOICE_PBX_CALL_AUTHORITY_TTL_SECONDS;
    process.env.VOICE_PBX_CALL_AUTHORITY_TTL_SECONDS = "60";
    try {
      const h = createRecordingWaitHarness();
      const { orderId, dispatchWorkId } = await h.createConfirmedVoiceBooking();
      const runner = h.makeRunner();

      const waiting = (await runner.runOnce({
        supportedTypes: ["request_dispatch"],
      })) as DeferredResult;
      expect(waiting.deferred).toBe(true);

      // Past both the unrelated 60s token TTL and the 300s post-call finalize cap
      // (601s total), but still well below the 3600s total cap while the call is active.
      h.advanceMs(
        DEFAULT_VOICE_DISPATCH_RECORDING_FINALIZE_WAIT_MAX_MS + 301_000,
      );
      const stillWaiting = (await runner.runOnce({
        supportedTypes: ["request_dispatch"],
      })) as DeferredResult;
      expect(stillWaiting.success).toBe(false);
      expect(stillWaiting.deferred).toBe(true);
      expect(stillWaiting.error).toMatch(
        /^VOICE_DISPATCH_WAITING_FOR_RECORDING/,
      );
      expect(h.workItems.get(dispatchWorkId)!.status).toBe("pending");
      expect(h.workItems.get(dispatchWorkId)!.attempt).toBe(0);

      // Once the call closes and finalizes, dispatch wakes and runs once.
      h.closeCallSession();
      const finalized = await runner.runOnce({
        supportedTypes: ["finalize_recording"],
      });
      expect(finalized?.success).toBe(true);
      const dispatched = await runner.runOnce({
        supportedTypes: ["request_dispatch"],
      });
      expect(dispatched).toMatchObject({
        success: true,
        result: { status: "offered", orderId },
      });
      expect(h.ownedMobility.getDriverTasksForOrder(orderId)).toHaveLength(1);
    } finally {
      if (prevTtl === undefined) {
        delete process.env.VOICE_PBX_CALL_AUTHORITY_TTL_SECONDS;
      } else {
        process.env.VOICE_PBX_CALL_AUTHORITY_TTL_SECONDS = prevTtl;
      }
    }
  });

  it("terminates waiting request_dispatch when finalize wait cap elapses after call end and repair resets wait origin", async () => {
    const h = createRecordingWaitHarness();
    const { orderId, dispatchWorkId } = await h.createConfirmedVoiceBooking();
    const runner = h.makeRunner();

    const waiting = (await runner.runOnce({
      supportedTypes: ["request_dispatch"],
    })) as DeferredResult;
    expect(waiting.deferred).toBe(true);

    h.closeCallSession();
    h.advanceMs(DEFAULT_VOICE_DISPATCH_RECORDING_FINALIZE_WAIT_MAX_MS);
    const timedOut = await runner.runOnce({
      supportedTypes: ["request_dispatch"],
    });
    expect(timedOut?.success).toBe(false);
    expect(timedOut?.error).toMatch(/^VOICE_DISPATCH_RECORDING_WAIT_TIMEOUT/);
    expect(timedOut?.error).toContain("after call end/finalize start");
    const failedRow = h.workItems.get(dispatchWorkId)!;
    expect(failedRow.status).toBe("failed");

    await runner.repairFailedWorkItem({
      workId: dispatchWorkId,
      requestId: "repair-req-finalize-timeout-1",
      actorId: "ops-admin-1",
      reason: "Re-open wait window after investigating recorder delay",
      expectedLeaseEpoch: failedRow.lease_epoch,
    });

    // Immediately after repair, wait window is fresh so it defers instead of timing out again.
    const reWaiting = (await runner.runOnce({
      supportedTypes: ["request_dispatch"],
    })) as DeferredResult;
    expect(reWaiting.deferred).toBe(true);
    expect(h.workItems.get(dispatchWorkId)!.status).toBe("pending");
    expect(h.ownedMobility.getDriverTasksForOrder(orderId)).toHaveLength(0);
  });

  it("terminates waiting request_dispatch when total wait cap is reached on a call that never closes and repair resets wait origin", async () => {
    const h = createRecordingWaitHarness();
    const { orderId, dispatchWorkId } = await h.createConfirmedVoiceBooking();
    const runner = h.makeRunner();

    const waiting = (await runner.runOnce({
      supportedTypes: ["request_dispatch"],
    })) as DeferredResult;
    expect(waiting.deferred).toBe(true);

    h.advanceMs(DEFAULT_VOICE_DISPATCH_RECORDING_WAIT_MAX_MS);
    const timedOut = await runner.runOnce({
      supportedTypes: ["request_dispatch"],
    });
    expect(timedOut?.success).toBe(false);
    expect(timedOut?.error).toMatch(/^VOICE_DISPATCH_RECORDING_WAIT_TIMEOUT/);
    expect(timedOut?.error).toContain("since dispatch work creation");
    const failedRow = h.workItems.get(dispatchWorkId)!;
    expect(failedRow.status).toBe("failed");

    await runner.repairFailedWorkItem({
      workId: dispatchWorkId,
      requestId: "repair-req-total-timeout-1",
      actorId: "ops-admin-1",
      reason: "Re-open total wait window after investigating unclosed call",
      expectedLeaseEpoch: failedRow.lease_epoch,
    });

    const reWaiting = (await runner.runOnce({
      supportedTypes: ["request_dispatch"],
    })) as DeferredResult;
    expect(reWaiting.deferred).toBe(true);
    expect(h.workItems.get(dispatchWorkId)!.status).toBe("pending");
    expect(h.ownedMobility.getDriverTasksForOrder(orderId)).toHaveLength(0);
  });

  it("never dispatches if order is cancelled while waiting for recording", async () => {
    const h = createRecordingWaitHarness();
    const { orderId, dispatchWorkId } = await h.createConfirmedVoiceBooking();
    const spyDispatch = vi.spyOn(
      h.ownedMobility.getAutonomousDispatchExecutor(),
      "requestDispatch",
    );
    const runner = h.makeRunner();

    const waiting = (await runner.runOnce({
      supportedTypes: ["request_dispatch"],
    })) as DeferredResult;
    expect(waiting.deferred).toBe(true);
    expect(spyDispatch).toHaveBeenCalledTimes(1);

    // Cancel order during wait.
    const orderRow = h.orders.get(orderId)!;
    orderRow.status = "cancelled";
    orderRow.record.status = "cancelled";
    const delayedRunAfter = h.getNowMs() + 30_000;
    h.workItems.get(dispatchWorkId)!.run_after_ms = delayedRunAfter;

    // finalize_recording binds recording for audit but MUST NOT wake cancelled order's dispatch.
    h.enqueueFinalizeRecording();
    const finalized = await runner.runOnce({
      supportedTypes: ["finalize_recording"],
    });
    expect(finalized?.success).toBe(true);
    expect(h.orders.get(orderId)!.record.recordingId).toBe(h.recordingId);
    expect(h.workItems.get(dispatchWorkId)!.run_after_ms).toBe(delayedRunAfter);

    // Advance past run_after: request_dispatch terminates cleanly without invoking executor.
    h.advanceMs(30_000);
    const terminal = await runner.runOnce({
      supportedTypes: ["request_dispatch"],
    });
    expect(terminal).toMatchObject({
      success: true,
      result: { status: "terminal", reason: "order_cancelled", orderId },
    });
    expect(spyDispatch).toHaveBeenCalledTimes(1);
    expect(h.ownedMobility.getActiveDispatchJobForOrder(orderId)).toBeNull();
    expect(h.ownedMobility.getDriverTasksForOrder(orderId)).toHaveLength(0);
  });

  it("fences defer update and pre-dispatch when lease is superseded", async () => {
    // Part A: lease overtaken during waiting defer update
    let overtakenInDefer = false;
    const hDefer = createRecordingWaitHarness({
      onBeforeDispatchQuery: (sql, state) => {
        if (
          !overtakenInDefer &&
          sql.includes("attempt = GREATEST(attempt - 1, 0)")
        ) {
          overtakenInDefer = true;
          for (const w of state.workItems.values()) {
            if (w.work_type === "request_dispatch") {
              w.lease_epoch = 99;
              w.last_error = "taken-by-peer";
            }
          }
        }
      },
    });
    const createdDefer = await hDefer.createConfirmedVoiceBooking();
    const deferRes = await hDefer.makeRunner().runOnce({
      supportedTypes: ["request_dispatch"],
    });
    expect(deferRes?.fenced).toBe(true);
    expect(hDefer.workItems.get(createdDefer.dispatchWorkId)!.lease_epoch).toBe(
      99,
    );
    expect(hDefer.workItems.get(createdDefer.dispatchWorkId)!.last_error).toBe(
      "taken-by-peer",
    );

    // Part B: lease overtaken before pre-dispatch check
    let overtakenPreDispatch = false;
    const hPre = createRecordingWaitHarness({
      onBeforeDispatchQuery: (sql, state) => {
        if (
          !overtakenPreDispatch &&
          sql.startsWith(
            "SELECT work_id, status, lease_epoch FROM voice.work_item",
          )
        ) {
          overtakenPreDispatch = true;
          for (const w of state.workItems.values()) {
            if (w.work_type === "request_dispatch") {
              w.lease_epoch = 42;
            }
          }
        }
      },
    });
    const createdPre = await hPre.createConfirmedVoiceBooking();
    const preRes = await hPre.makeRunner().runOnce({
      supportedTypes: ["request_dispatch"],
    });
    expect(preRes?.fenced).toBe(true);
    expect(
      hPre.ownedMobility.getDriverTasksForOrder(createdPre.orderId),
    ).toHaveLength(0);
  });

  it("releases order creation early when a verified checkpoint matches call and confirmation", async () => {
    const h = createRecordingWaitHarness();
    const checkpoint = h.seedCheckpoint();
    const { orderId } = await h.createConfirmedVoiceBooking();

    const order = h.orders.get(orderId)!.record;
    expect(order.recordingId).toBe(h.recordingId);
    expect(order.recordingEvidenceRef).toBe(checkpoint.checkpoint_id);
    expect(order.complianceFlags).toEqual(["recording_bound"]);

    const dispatched = await h.makeRunner().runOnce({
      supportedTypes: ["request_dispatch"],
    });
    expect(dispatched).toMatchObject({
      success: true,
      result: { status: "offered", orderId },
    });
    expect(h.ownedMobility.getDriverTasksForOrder(orderId)).toHaveLength(1);
  });

  it("binds a verified checkpoint appearing after order creation before request_dispatch", async () => {
    const h = createRecordingWaitHarness();
    const { orderId } = await h.createConfirmedVoiceBooking();
    expect(h.orders.get(orderId)!.record.recordingId).toBeNull();
    expect(h.orders.get(orderId)!.record.complianceFlags).toEqual([
      "recording_pending",
    ]);

    const checkpoint = h.seedCheckpoint();
    const dispatched = await h.makeRunner().runOnce({
      supportedTypes: ["request_dispatch"],
    });
    expect(dispatched).toMatchObject({
      success: true,
      result: { status: "offered", orderId },
    });
    expect(h.orders.get(orderId)!.record.recordingId).toBe(h.recordingId);
    expect(h.orders.get(orderId)!.record.recordingEvidenceRef).toBe(
      checkpoint.checkpoint_id,
    );
    expect(h.orders.get(orderId)!.record.complianceFlags).toEqual([
      "recording_bound",
    ]);
  });

  it.each([
    [
      "recordingId-only record without manifest or receipt",
      (h: ReturnType<typeof createRecordingWaitHarness>) =>
        h.seedCheckpoint({
          manifest: {},
          coverage: {
            scope: {
              brandId: BRAND_ID,
              callId: h.callId,
              recordingId: h.recordingId,
              legId: h.legId,
            },
          },
        }),
    ],
    [
      "unverified checkpoint (verified_at is null)",
      (h: ReturnType<typeof createRecordingWaitHarness>) =>
        h.seedCheckpoint({ verified_at: null }),
    ],
    [
      "manifest checksum mismatch",
      (h: ReturnType<typeof createRecordingWaitHarness>) =>
        h.seedCheckpoint({
          manifest_hash: "b".repeat(64),
        }),
    ],
    [
      "different callId",
      (h: ReturnType<typeof createRecordingWaitHarness>) =>
        h.seedCheckpoint({ call_id: "call_other_999" }),
    ],
    [
      "mismatched confirmation snapshotHash",
      (h: ReturnType<typeof createRecordingWaitHarness>) =>
        h.seedCheckpoint({
          coverage: validCoverage({
            callId: h.callId,
            recordingId: h.recordingId,
            snapshotHash: "sha256:different-snapshot",
          }),
        }),
    ],
    [
      "mismatched confirmation readbackPlaybackId",
      (h: ReturnType<typeof createRecordingWaitHarness>) =>
        h.seedCheckpoint({
          coverage: validCoverage({
            callId: h.callId,
            recordingId: h.recordingId,
            readbackPlaybackId: "99999999-9999-4999-8999-999999999999",
          }),
        }),
    ],
    [
      "mismatched confirmation mediaEpoch (coverage only)",
      (h: ReturnType<typeof createRecordingWaitHarness>) =>
        h.seedCheckpoint({
          coverage: validCoverage({
            callId: h.callId,
            recordingId: h.recordingId,
            mediaEpoch: 99,
            receiptMediaEpoch: 1,
          }),
        }),
    ],
    [
      "pinned recording_checkpoint_id points to invalid checkpoint without fallback to another valid row",
      (h: ReturnType<typeof createRecordingWaitHarness>) => {
        const bad = h.seedCheckpoint({
          manifest_version: 1,
          verified_at: null,
        });
        h.seedCheckpoint({ manifest_version: 2 });
        return { pinTo: bad.checkpoint_id };
      },
    ],
  ])("rejects invalid checkpoint: %s", async (_label, setup) => {
    const h = createRecordingWaitHarness();
    const { orderId, dispatchWorkId } = await h.createConfirmedVoiceBooking();
    const result = setup(h);
    if ("pinTo" in result) {
      h.confirmations.get(h.confirmationId)!.recording_checkpoint_id =
        result.pinTo;
    }

    const res = (await h.makeRunner().runOnce({
      supportedTypes: ["request_dispatch"],
    })) as DeferredResult;
    expect(res.success).toBe(false);
    expect(res.deferred).toBe(true);
    expect(h.orders.get(orderId)!.record.recordingId).toBeNull();
    expect(h.orders.get(orderId)!.record.complianceFlags).toEqual([
      "recording_pending",
    ]);
    expect(h.workItems.get(dispatchWorkId)!.attempt).toBe(0);
    expect(h.ownedMobility.getDriverTasksForOrder(orderId)).toHaveLength(0);
  });
});
