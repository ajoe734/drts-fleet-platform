/**
 * VOICE-W7-HANDOFF-RECOVERY-PG-20261212: Real PostgreSQL / PostGIS 16
 * component verification for all 13 handoff & recovery cases in `cases-86.json`
 * that require `D1_real_db`:
 *   VA-H01, VA-H02, VA-H04, VA-H05, VA-H06, VA-H07, VA-H08, VA-H09, VA-H10,
 *   VA-H11, VA-H12, VA-R06, VA-R09.
 *
 * File name matches `#3783`'s hosted CI glob:
 *   `tests/integration/voice-customer-service/*r03-*.integration.test.ts`
 *
 * Strictly requires `UV_BOOKING_TEST_DATABASE_URL` (never falls back to
 * `DATABASE_URL`). Skipped runs never count as DB evidence; hosted PostGIS 16
 * CI executes all 13 cases with zero skips.
 *
 * Scope boundary (honest component-level D1_real_db evidence):
 *  - Verifies the independently observable PostgreSQL obligations of each case
 *    using formal production services/repositories, canonical migrations
 *    (`V0009..V0147`, including `V0136`), isolated synthetic data, and
 *    independent SQL readbacks.
 *  - Does NOT claim live PSTN/Asterisk SIP, live agent seat audio, live native
 *    LLM provider WS, human semantic grading, D2/D3 pass, or F4 refreeze pass;
 *    those remain owned by `VCS-TELEPHONY-001` / `VCS-INTEGRATION-001`.
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { OwnedOrderRecord } from "@drts/contracts";
import { computePayloadHash } from "../../../apps/api/src/common/idempotency/canonical-json";
import { captureR03CallerEvidence } from "../../unit/voice-r03-confirm-utterance-evidence-20261210/bridge-fixture";
import {
  buildW7BookingSnapshot,
  createW7PgHarness,
  W7_HANDOFF_RECOVERY_CASE_IDS,
  W7_MIGRATION_MANIFEST,
  type W7CaseId,
  type W7PgHarness,
} from "./w7-handoff-recovery/harness";

const connectionString = process.env.UV_BOOKING_TEST_DATABASE_URL;

export { W7_HANDOFF_RECOVERY_CASE_IDS };

interface CaseReadbackRecord {
  caseId: W7CaseId;
  status: "passed";
  observedDbArtifacts: Record<string, unknown>;
}

describe.skipIf(!connectionString)(
  "VOICE-W7-HANDOFF-RECOVERY-PG-20261212 real PostgreSQL 13-case handoff & recovery suite",
  () => {
    let h: W7PgHarness;
    const caseRecords: CaseReadbackRecord[] = [];
    let databaseMetadata:
      | { postgres_version: string; postgis_version: string }
      | undefined;

    const recordCase = (
      caseId: W7CaseId,
      observedDbArtifacts: Record<string, unknown>,
    ) => {
      caseRecords.push({ caseId, status: "passed", observedDbArtifacts });
    };

    // Arm the actual W7 slot at the bridge's playback boundary. The gateway
    // receives only the answer captured after the service acknowledges it.
    const captureAnswer = (voiceSessionId: string, confirmationId: string) =>
      captureR03CallerEvidence(
        voiceSessionId,
        confirmationId,
        async (playback) => {
          const armed =
            await h.confirmationService.markProposalReadbackCompleted({
              voiceSessionId,
              confirmationId,
              ...playback,
            });
          expect(armed).toBe(true);
          return armed;
        },
      );

    beforeAll(async () => {
      h = await createW7PgHarness(connectionString!);
      const metadata = await h.pool.query<NonNullable<typeof databaseMetadata>>(
        "SELECT current_setting('server_version') AS postgres_version, postgis_full_version() AS postgis_version",
      );
      databaseMetadata = metadata.rows[0];
      expect(databaseMetadata?.postgres_version).toMatch(/^16\./);
      expect(databaseMetadata?.postgis_version).toContain("POSTGIS=");
    }, 60_000);

    afterAll(async () => {
      if (h) {
        try {
          const summary = JSON.stringify(
            {
              taskId: "VOICE-W7-HANDOFF-RECOVERY-PG-20261212",
              databaseName: h.databaseName,
              databaseMetadata,
              sourceSha: execFileSync("git", ["rev-parse", "HEAD"], {
                encoding: "utf8",
              }).trim(),
              runId: process.env.GITHUB_RUN_ID ?? null,
              fullJourneyAcceptance: false,
              migrations: W7_MIGRATION_MANIFEST,
              caseCount: caseRecords.length,
              cases: caseRecords,
            },
            null,
            2,
          );
          // The existing R03 workflow publishes only voice-r03-postgres.
          // Keep the original local summary and include the same evidence in CI.
          mkdirSync(".artifacts/voice-r03-postgres", { recursive: true });
          writeFileSync(
            ".artifacts/voice-r03-postgres/w7-handoff-recovery-readbacks.json",
            summary,
          );
          mkdirSync(".artifacts/voice-w7-handoff-recovery", {
            recursive: true,
          });
          writeFileSync(
            ".artifacts/voice-w7-handoff-recovery/evidence-summary.json",
            summary,
          );
        } finally {
          await h.close();
        }
      }
    }, 30_000);

    it("VA-H01: request_handoff(customer_request) succeeds without identity verification, persists queued receipt, and stays idempotent", async () => {
      const session = await h.seedSession({ callerPhone: "0900000101" });

      // Negative guard precondition: zero voice.identity_grant rows exist for this unverified caller.
      const preGrants = await h.pool.query<{ cnt: number }>(
        "SELECT count(*)::int AS cnt FROM voice.identity_grant WHERE voice_session_id = $1",
        [session.voiceSessionId],
      );
      expect(preGrants.rows[0]?.cnt).toBe(0);

      const gw = h.createGatewayForSession(session, { leaseEpoch: 1 });
      const res1 = await gw.executeToolCall({
        toolCall: {
          name: "request_handoff",
          args: {
            initiated_by: "customer_request",
            reason_summary: "乘客明確要求真人客服",
            customer_goal: "直接與專員通話",
          },
        },
        trustedContext: h.makeTrustedContext(session),
      });

      expect(res1.outcome).toBe("ok");
      expect(res1.data.status).toBe("queued");
      expect(res1.data.status).not.toBe("connected");
      expect(res1.data.conversation_mode).toBe("handoff_wait");
      expect(res1.data.can_continue_dialogue).toBe(true);
      expect(res1.data.can_cancel).toBe(true);
      const handoffRef = String(res1.data.handoff_ref);

      // Idempotent replay must reuse the single active handoff row (uq_voice_handoff_active_session).
      const res2 = await gw.executeToolCall({
        toolCall: {
          name: "request_handoff",
          args: {
            initiated_by: "customer_request",
            reason_summary: "再次要求轉專員",
            customer_goal: "確認排隊狀態",
          },
        },
        trustedContext: h.makeTrustedContext(session),
      });
      expect(res2.outcome).toBe("ok");
      expect(res2.data.handoff_ref).toBe(handoffRef);

      // Independent SQL readback on voice.handoff & voice.session.
      const handoffRows = await h.pool.query<{
        handoff_id: string;
        state: string;
        queue_status: string;
        handoff_status: string;
        media_ack_at: Date | null;
        summary: Record<string, unknown>;
      }>(
        `SELECT handoff_id, state, queue_status, handoff_status, media_ack_at, summary
         FROM voice.handoff WHERE voice_session_id = $1`,
        [session.voiceSessionId],
      );
      expect(handoffRows.rows).toHaveLength(1);
      expect(handoffRows.rows[0]).toMatchObject({
        handoff_id: handoffRef,
        state: "queued",
        queue_status: "queued",
        handoff_status: "queued",
        media_ack_at: null,
      });
      expect(handoffRows.rows[0]?.summary?.initiatedBy).toBe(
        "customer_request",
      );

      const sessionRow = await h.pool.query<{
        dialog_state: string;
        conversation_mode: string;
        control_owner: string;
        lease_epoch: number;
      }>(
        `SELECT dialog_state, conversation_mode, control_owner, lease_epoch
         FROM voice.session WHERE voice_session_id = $1`,
        [session.voiceSessionId],
      );
      expect(sessionRow.rows[0]).toEqual({
        dialog_state: "handoff_wait",
        conversation_mode: "handoff_wait",
        control_owner: "ai",
        lease_epoch: 1,
      });

      recordCase("VA-H01", {
        handoffId: handoffRef,
        identityGrantCount: preGrants.rows[0]?.cnt,
        queueStatus: handoffRows.rows[0]?.queue_status,
        conversationMode: sessionRow.rows[0]?.conversation_mode,
      });
    });

    it("VA-H02: request_handoff(assistant_judgment) persists handoff summary, dialogue snapshot assist draft, and preserves authoritative order receipt", async () => {
      const session = await h.seedSession({ callerPhone: "0900000102" });
      const cmd = await h.prepareFormalBookingCommand(session, {
        taskRef: "task_h02_dispute",
        operationRef: "op_h02_dispute",
      });
      const accepted = await cmd.accept();
      const executed = await cmd.runner.execute(accepted.commandId);
      expect(executed.orderId).toBeTruthy();
      const orderId = executed.orderId!;

      // Persist an encrypted dialogue snapshot so enqueueWaitingHandoff seeds crm.callcenter_assist_drafts.
      const loadedBefore = await h.sessionRepo.findSessionById(
        session.voiceSessionId,
      );
      expect(loadedBefore).not.toBeNull();
      await h.sessionService.persistDialogueSnapshot({
        voiceSessionId: session.voiceSessionId,
        expectedSessionVersion: loadedBefore!.sessionVersion,
        expectedResourceScopeId: session.scopeId,
        expectedRouteProfileVersion: 1,
        expectedLeaseEpoch: loadedBefore!.leaseEpoch,
        inputEpoch: loadedBefore!.inputEpoch,
        mediaEpoch: 0,
        turnId: "turn-h02-1",
        content: h.makeDialogueSnapshot(),
      });

      const gw = h.createGatewayForSession(session, { leaseEpoch: 1 });
      const bookingRes = await gw.executeToolCall({
        toolCall: { name: "get_booking", args: { booking_ref: orderId } },
        trustedContext: h.makeTrustedContext(session),
      });
      expect(bookingRes.outcome).toBe("ok");
      expect(bookingRes.data.booking_ref).toBe(orderId);

      const hoRes = await gw.executeToolCall({
        toolCall: {
          name: "request_handoff",
          args: {
            initiated_by: "assistant_judgment",
            reason_summary: "醫院門口司機與保全爭執需人工協調",
            customer_goal: `處理訂單 ${orderId} 現場糾紛與行李損壞`,
          },
        },
        trustedContext: h.makeTrustedContext(session),
      });
      expect(hoRes.outcome).toBe("ok");
      expect(hoRes.data.status).toBe("queued");
      const handoffRef = String(hoRes.data.handoff_ref);

      // Independent SQL readback: voice.handoff + crm.callcenter_assist_drafts + authoritative order receipt.
      const handoffRow = await h.pool.query<{
        handoff_id: string;
        queue_status: string;
        summary: {
          initiatedBy?: string;
          customerGoal?: string;
          draft?: { slots?: Record<string, unknown> };
        };
      }>(
        "SELECT handoff_id, queue_status, summary FROM voice.handoff WHERE handoff_id = $1",
        [handoffRef],
      );
      expect(handoffRow.rows[0]?.summary?.initiatedBy).toBe(
        "assistant_judgment",
      );
      expect(handoffRow.rows[0]?.summary?.customerGoal).toContain(orderId);
      expect(
        Object.keys(handoffRow.rows[0]?.summary?.draft?.slots ?? {}).length,
      ).toBeGreaterThan(0);

      const assistDraftRow = await h.pool.query<{
        call_id: string;
        source: string;
        handoff_id: string;
        voice_session_id: string;
        fields: Record<string, unknown>;
      }>(
        "SELECT call_id, source, handoff_id, voice_session_id, fields FROM crm.callcenter_assist_drafts WHERE call_id = $1",
        [session.callId],
      );
      expect(assistDraftRow.rows[0]).toMatchObject({
        call_id: session.callId,
        source: "voice_handoff",
        handoff_id: handoffRef,
        voice_session_id: session.voiceSessionId,
      });
      expect(
        Object.keys(assistDraftRow.rows[0]?.fields ?? {}).length,
      ).toBeGreaterThan(0);

      const receiptJoin = await h.pool.query<{
        order_id: string;
        status: string;
        handoff_id: string;
      }>(
        `SELECT r.order_id, r.status, h.handoff_id
         FROM voice.command_receipt r
         JOIN voice.intent i ON i.intent_id = r.intent_id
         JOIN voice.handoff h ON h.voice_session_id = i.voice_session_id
         WHERE i.voice_session_id = $1 AND r.order_id = $2`,
        [session.voiceSessionId, orderId],
      );
      expect(receiptJoin.rows).toEqual([
        { order_id: orderId, status: "succeeded", handoff_id: handoffRef },
      ]);

      recordCase("VA-H02", {
        handoffId: handoffRef,
        orderId,
        initiatedBy: handoffRow.rows[0]?.summary?.initiatedBy,
        assistDraftSeeded: assistDraftRow.rows[0]?.source === "voice_handoff",
        orderReceipt: receiptJoin.rows[0],
      });
    });

    it("VA-H04: handoff_wait permits read-only receipt/booking/handoff tools while blocking mutations with HANDOFF_WAIT_ACTIVE", async () => {
      const session = await h.seedSession({ callerPhone: "0900000104" });
      const cmd = await h.prepareFormalBookingCommand(session, {
        taskRef: "task_h04_order",
        operationRef: "op_h04_order",
      });
      const accepted = await cmd.accept();
      const executed = await cmd.runner.execute(accepted.commandId);
      const orderId = executed.orderId!;

      const gw = h.createGatewayForSession(session, { leaseEpoch: 1 });
      const hoRes = await gw.executeToolCall({
        toolCall: {
          name: "request_handoff",
          args: {
            initiated_by: "customer_request",
            reason_summary: "詢問訂單並等待專員",
            customer_goal: "確認剛才訂單",
          },
        },
        trustedContext: h.makeTrustedContext(session),
      });
      expect(hoRes.outcome).toBe("ok");
      const handoffRef = String(hoRes.data.handoff_ref);

      // Allowed read-only tools in handoff_wait: get_operation_status, get_booking, get_handoff_status.
      const opStatus = await gw.executeToolCall({
        toolCall: {
          name: "get_operation_status",
          args: { operation_ref: cmd.operationRef },
        },
        trustedContext: h.makeTrustedContext(session),
      });
      expect(opStatus.outcome).toBe("ok");
      expect(opStatus.data.status).toBe("succeeded");
      expect(opStatus.data.resource_ref).toBe(orderId);

      const bookingRead = await gw.executeToolCall({
        toolCall: { name: "get_booking", args: { booking_ref: orderId } },
        trustedContext: h.makeTrustedContext(session),
      });
      expect(bookingRead.outcome).toBe("ok");
      expect(bookingRead.data.booking_ref).toBe(orderId);

      const hoStatus = await gw.executeToolCall({
        toolCall: {
          name: "get_handoff_status",
          args: { handoff_ref: handoffRef },
        },
        trustedContext: h.makeTrustedContext(session),
      });
      expect(hoStatus.outcome).toBe("ok");
      expect(hoStatus.data.status).toBe("queued");
      expect(hoStatus.data.conversation_mode).toBe("handoff_wait");

      // Blocked mutations in handoff_wait: cancel, change, create, customer_case, non-callback verification.
      const cancelBlocked = await gw.executeToolCall({
        toolCall: {
          name: "prepare_booking_cancellation",
          args: { booking_ref: orderId, reason: "不想等專員直接取消" },
        },
        trustedContext: h.makeTrustedContext(session),
      });
      expect(cancelBlocked.outcome).toBe("rejected");
      expect(cancelBlocked.error_code).toBe("HANDOFF_WAIT_ACTIVE");

      const changeBlocked = await gw.executeToolCall({
        toolCall: {
          name: "prepare_booking_change",
          args: { booking_ref: orderId, changes: { passenger_count: 2 } },
        },
        trustedContext: h.makeTrustedContext(session),
      });
      expect(changeBlocked.outcome).toBe("rejected");
      expect(changeBlocked.error_code).toBe("HANDOFF_WAIT_ACTIVE");

      const createBlocked = await gw.executeToolCall({
        toolCall: {
          name: "prepare_booking",
          args: {
            pickup_location_ref: "pickup_h04",
            dropoff_location_ref: "dropoff_h04",
            timing: { mode: "on_demand" },
            passenger_count: 1,
          },
        },
        trustedContext: h.makeTrustedContext(session),
      });
      expect(createBlocked.outcome).toBe("rejected");
      expect(createBlocked.error_code).toBe("HANDOFF_WAIT_ACTIVE");

      const caseBlocked = await gw.executeToolCall({
        toolCall: {
          name: "prepare_customer_case",
          args: {
            mode: "create",
            category: "complaint",
            description: "waiting mode case attempt",
          },
        },
        trustedContext: h.makeTrustedContext(session),
      });
      expect(caseBlocked.outcome).toBe("rejected");
      expect(caseBlocked.error_code).toBe("HANDOFF_WAIT_ACTIVE");

      const nonCallbackVerifyBlocked = await gw.executeToolCall({
        toolCall: {
          name: "begin_identity_verification",
          args: {
            purpose: "booking_access",
            method: "sms_otp",
            target: { kind: "claimed_contact", phone: "0900000104" },
          },
        },
        trustedContext: h.makeTrustedContext(session),
      });
      expect(nonCallbackVerifyBlocked.outcome).toBe("rejected");
      expect(nonCallbackVerifyBlocked.error_code).toBe("HANDOFF_WAIT_ACTIVE");

      // Independent SQL readback: original order untouched, zero mutation proposals created.
      const orderRow = await h.pool.query<{
        status: string;
        aggregate_version: number;
      }>(
        "SELECT status, aggregate_version FROM ops.phase1_owned_orders WHERE order_id = $1",
        [orderId],
      );
      expect(orderRow.rows[0]).toEqual({
        status: "ready_for_dispatch",
        aggregate_version: 1,
      });

      const proposalsCount = await h.pool.query<{ cnt: number }>(
        "SELECT count(*)::int AS cnt FROM voice.proposal WHERE voice_session_id = $1",
        [session.voiceSessionId],
      );
      expect(proposalsCount.rows[0]?.cnt).toBe(0);

      recordCase("VA-H04", {
        orderId,
        handoffRef,
        readOnlyAllowed: [
          "get_operation_status",
          "get_booking",
          "get_handoff_status",
        ],
        blockedCodes: [
          cancelBlocked.error_code,
          changeBlocked.error_code,
          createBlocked.error_code,
          caseBlocked.error_code,
          nonCallbackVerifyBlocked.error_code,
        ],
        orderAggregateVersion: orderRow.rows[0]?.aggregate_version,
      });
    });

    it("VA-H05: cancel_handoff withdraws claimed/ringing queue item without cancelling order, fences old attempt, and restores change_booking", async () => {
      const session = await h.seedSession({ callerPhone: "0900000105" });
      const initialPickupIso = new Date(
        Date.now() + 24 * 3_600_000,
      ).toISOString();
      const updatedPickupIso = new Date(
        Date.now() + 25 * 3_600_000,
      ).toISOString();
      const cmd = await h.prepareFormalBookingCommand(session, {
        taskRef: "task_h05_sched",
        operationRef: "op_h05_sched",
        timingMode: "scheduled",
        requestedAtIso: initialPickupIso,
      });
      const accepted = await cmd.accept();
      const executed = await cmd.runner.execute(accepted.commandId);
      const orderId = executed.orderId!;

      const gw = h.createGatewayForSession(session, { leaseEpoch: 1 });
      const hoRes = await gw.executeToolCall({
        toolCall: {
          name: "request_handoff",
          args: {
            initiated_by: "customer_request",
            reason_summary: "先排專員再改口",
            customer_goal: "修改明天預約單",
          },
        },
        trustedContext: h.makeTrustedContext(session),
      });
      const handoffRef = String(hoRes.data.handoff_ref);

      // Operator claims queue item (assigned -> ringing, still cancellable before beginTakeover).
      const assigned = await h.handoffQueueService.assignAgent(
        handoffRef,
        "agent-w7-01",
      );
      expect(assigned.status).toBe("assigned");
      expect(assigned.handoffStatus).toBe("ringing");

      const statusWhileRinging = await gw.executeToolCall({
        toolCall: {
          name: "get_handoff_status",
          args: { handoff_ref: handoffRef },
        },
        trustedContext: h.makeTrustedContext(session),
      });
      expect(statusWhileRinging.outcome).toBe("ok");
      expect(statusWhileRinging.data.status).toBe("ringing");
      expect(statusWhileRinging.data.can_cancel).toBe(true);

      // Caller cancels handoff -> restores active/ai and leaves order intact.
      const cancelled = await gw.executeToolCall({
        toolCall: {
          name: "cancel_handoff",
          args: { handoff_ref: handoffRef },
        },
        trustedContext: h.makeTrustedContext(session),
      });
      expect(cancelled.outcome).toBe("ok");
      expect(cancelled.data.status).toBe("cancelled");
      expect(cancelled.data.conversation_mode).toBe("active");

      const handoffReadback = await h.pool.query(
        `SELECT h.state, h.queue_status, h.handoff_status, h.agent_id,
                h.cancelled_at, s.conversation_mode, s.control_owner
         FROM voice.handoff h
         JOIN voice.session s ON s.voice_session_id = h.voice_session_id
         WHERE h.handoff_id = $1 AND s.voice_session_id = $2`,
        [handoffRef, session.voiceSessionId],
      );
      expect(handoffReadback.rows).toEqual([
        {
          state: "abandoned",
          queue_status: "cancelled",
          handoff_status: "cancelled",
          agent_id: null,
          cancelled_at: expect.any(Date),
          conversation_mode: "active",
          control_owner: "ai",
        },
      ]);

      // Negative guard: original order must NOT be cancelled by cancel_handoff.
      const orderAfterCancelHo = await h.pool.query<{
        status: string;
        aggregate_version: number;
      }>(
        "SELECT status, aggregate_version FROM ops.phase1_owned_orders WHERE order_id = $1",
        [orderId],
      );
      expect(orderAfterCancelHo.rows[0]).toEqual({
        status: "ready_for_dispatch",
        aggregate_version: 1,
      });

      // Negative guard: old handoff attempt is fenced against late beginTakeover.
      await expect(
        h.handoffService.beginTakeover({
          voiceSessionId: session.voiceSessionId,
          handoffRef,
          agentId: "agent-w7-01",
          expectedLeaseEpoch: 1,
        }),
      ).rejects.toMatchObject({ code: "VOICE_HANDOFF_INVALID_STATE" });

      // Now proceed with full formal prepare_booking_change -> present_confirmation -> readback -> respond_to_confirmation.
      const prepChange = await gw.executeToolCall({
        toolCall: {
          name: "prepare_booking_change",
          args: {
            booking_ref: orderId,
            changes: {
              timing: {
                mode: "scheduled",
                pickup_at: updatedPickupIso,
                time_zone: "Asia/Taipei",
              },
            },
          },
        },
        trustedContext: h.makeTrustedContext(session),
      });
      expect(prepChange.outcome).toBe("ok");
      const proposalRef = String(prepChange.data.proposal_ref);

      const presented = await gw.executeToolCall({
        toolCall: {
          name: "present_confirmation",
          args: { proposal_ref: proposalRef },
        },
        trustedContext: h.makeTrustedContext(session),
      });
      expect(presented.outcome).toBe("ok");
      const confirmationId = String(presented.data.confirmation_id);

      const answer = await captureAnswer(
        session.voiceSessionId,
        confirmationId,
      );

      const confirmed = await gw.executeToolCall({
        toolCall: {
          name: "respond_to_confirmation",
          args: { proposal_ref: proposalRef, decision: "confirm" },
        },
        trustedContext: h.makeTrustedContext(session, answer),
      });
      expect(confirmed).toMatchObject({
        outcome: "ok",
        data: { effect: "change_booking", booking_ref: orderId },
      });

      const orderAfterChange = await h.pool.query<{
        status: string;
        aggregate_version: number;
        record: OwnedOrderRecord;
      }>(
        "SELECT status, aggregate_version, record FROM ops.phase1_owned_orders WHERE order_id = $1",
        [orderId],
      );
      // The same order remains ready for dispatch with the updated reservation.
      expect(orderAfterChange.rows).toHaveLength(1);
      expect(orderAfterChange.rows[0]).toMatchObject({
        status: "ready_for_dispatch",
        aggregate_version: 2,
        record: {
          status: "ready_for_dispatch",
          aggregateVersion: 2,
          timingMode: "scheduled",
          serviceProductCode: "taxi_reservation",
          reservationWindowStart: updatedPickupIso,
        },
      });

      recordCase("VA-H05", {
        handoffRef,
        orderId,
        handoffCancelled:
          handoffReadback.rows[0]?.handoff_status === "cancelled",
        reservationWindowStart:
          orderAfterChange.rows[0]?.record.reservationWindowStart,
        orderVersionAfterChange: orderAfterChange.rows[0]?.aggregate_version,
      });
    });

    it("VA-H06: concurrent claimSession and cancel_handoff vs beginTakeover enforce single winner under PG FOR UPDATE lock and never steal connecting owner", async () => {
      // Subcase A: concurrent operator claimSession race -> strictly 1 succeeds, then cancel succeeds before takeover.
      const sessionA = await h.seedSession({ callerPhone: "0900000106" });
      const enqA = await h.handoffService.enqueueWaitingHandoff({
        voiceSessionId: sessionA.voiceSessionId,
        initiatedBy: "customer_request",
        reasonSummary: "VA-H06 子案A 搶接與撤回",
        customerGoal: "驗證 claim 後可撤回",
        expectedLeaseEpoch: 1,
      });
      const claimRace = await Promise.allSettled([
        h.handoffQueueService.claimSession({
          callId: sessionA.callId,
          operatorId: "agent-w7-01",
        }),
        h.handoffQueueService.claimSession({
          callId: sessionA.callId,
          operatorId: "agent-w7-02",
        }),
      ]);
      const claimWins = claimRace.filter((r) => r.status === "fulfilled");
      const claimLosses = claimRace.filter((r) => r.status === "rejected");
      expect(claimWins).toHaveLength(1);
      expect(claimLosses).toHaveLength(1);
      expect(claimWins[0]).toMatchObject({
        value: { handoffId: enqA.handoffRef, status: "assigned" },
      });
      expect(claimLosses[0]).toMatchObject({
        reason: { code: "VOICE_HANDOFF_ALREADY_ASSIGNED" },
      });

      const cancelClaimed = await h.handoffService.cancelHandoff({
        voiceSessionId: sessionA.voiceSessionId,
        handoffRef: enqA.handoffRef,
        expectedLeaseEpoch: 1,
      });
      expect(cancelClaimed.ok).toBe(true);

      // Subcase B1: deterministic connecting -> late cancel_handoff MUST fail with TOO_LATE_CONNECTING and never steal owner.
      const sessionB1 = await h.seedSession({ callerPhone: "0900000206" });
      const enqB1 = await h.handoffService.enqueueWaitingHandoff({
        voiceSessionId: sessionB1.voiceSessionId,
        initiatedBy: "customer_request",
        reasonSummary: "VA-H06 connecting 不可撤回",
        customerGoal: "驗證 connecting 保護",
        expectedLeaseEpoch: 1,
      });
      const tookOver = await h.handoffService.beginTakeover({
        voiceSessionId: sessionB1.voiceSessionId,
        handoffRef: enqB1.handoffRef,
        agentId: "agent-w7-01",
        expectedLeaseEpoch: 1,
      });
      expect(tookOver.reboundLeaseEpoch).toBe(2);

      const lateCancelRes = await h.handoffService.cancelHandoff({
        voiceSessionId: sessionB1.voiceSessionId,
        handoffRef: enqB1.handoffRef,
        expectedLeaseEpoch: 2,
      });
      expect(lateCancelRes).toMatchObject({
        ok: false,
        errorCode: "TOO_LATE_CONNECTING",
      });
      const b1Session = await h.pool.query<{
        control_owner: string;
        conversation_mode: string;
        lease_epoch: number;
      }>(
        "SELECT control_owner, conversation_mode, lease_epoch FROM voice.session WHERE voice_session_id = $1",
        [sessionB1.voiceSessionId],
      );
      expect(b1Session.rows[0]).toEqual({
        control_owner: "coordinator",
        conversation_mode: "connecting",
        lease_epoch: 2,
      });

      // Subcase B2: true concurrent cancelHandoff vs beginTakeover on real PG row lock -> strictly one winner, zero split state.
      const raceWinners: string[] = [];
      for (let i = 0; i < 3; i += 1) {
        const sessionRace = await h.seedSession({
          callerPhone: `090000030${i}`,
        });
        const enqRace = await h.handoffService.enqueueWaitingHandoff({
          voiceSessionId: sessionRace.voiceSessionId,
          initiatedBy: "customer_request",
          reasonSummary: `VA-H06 併發競態 #${i + 1}`,
          customerGoal: "驗證 DB 單邊勝出",
          expectedLeaseEpoch: 1,
        });

        const [cancelSettled, takeoverSettled] = await Promise.allSettled([
          h.handoffService.cancelHandoff({
            voiceSessionId: sessionRace.voiceSessionId,
            handoffRef: enqRace.handoffRef,
            expectedLeaseEpoch: 1,
          }),
          h.handoffService.beginTakeover({
            voiceSessionId: sessionRace.voiceSessionId,
            handoffRef: enqRace.handoffRef,
            agentId: "agent-w7-01",
            expectedLeaseEpoch: 1,
          }),
        ]);

        const cancelWon =
          cancelSettled.status === "fulfilled" && cancelSettled.value.ok;
        const takeoverWon = takeoverSettled.status === "fulfilled";

        // Strict XOR: never both succeed, never both silently fail.
        expect(cancelWon !== takeoverWon).toBe(true);

        const dbCheck = await h.pool.query<{
          handoff_status: string;
          rebound_lease_epoch: number | null;
          control_owner: string;
          conversation_mode: string;
          lease_epoch: number;
        }>(
          `SELECT h.handoff_status, h.rebound_lease_epoch,
                  s.control_owner, s.conversation_mode, s.lease_epoch
           FROM voice.handoff h
           JOIN voice.session s ON s.voice_session_id = h.voice_session_id
           WHERE h.handoff_id = $1`,
          [enqRace.handoffRef],
        );
        if (takeoverWon) {
          raceWinners.push("takeover");
          expect(cancelSettled.status).toBe("fulfilled");
          if (cancelSettled.status === "fulfilled") {
            expect(cancelSettled.value.ok).toBe(false);
            if (!cancelSettled.value.ok) {
              expect(["TOO_LATE_CONNECTING", "OWNER_CHANGED"]).toContain(
                cancelSettled.value.errorCode,
              );
            }
          }
          expect(dbCheck.rows[0]).toEqual({
            handoff_status: "connecting",
            rebound_lease_epoch: 2,
            control_owner: "coordinator",
            conversation_mode: "connecting",
            lease_epoch: 2,
          });
        } else {
          raceWinners.push("cancel");
          expect(takeoverSettled.status).toBe("rejected");
          expect(dbCheck.rows[0]).toEqual({
            handoff_status: "cancelled",
            rebound_lease_epoch: null,
            control_owner: "ai",
            conversation_mode: "active",
            lease_epoch: 1,
          });
        }
      }

      recordCase("VA-H06", {
        claimRaceSingleWinner:
          claimWins.length === 1 && claimLosses.length === 1,
        connectingCancelError: lateCancelRes.ok
          ? null
          : lateCancelRes.errorCode,
        concurrentRaceWinners: raceWinners,
      });
    });

    it("VA-H07: prepared bridge without media activation ack stays non-connected and records failure/retirement before recovery", async () => {
      // Part A: bridge prepared + activation fails before completion -> reportPbxDialFailure retires attempt cleanly.
      const sessionA = await h.seedSession({
        callerPhone: "0900000107",
        withCarrierLeg: true,
      });
      const enqA = await h.handoffService.enqueueWaitingHandoff({
        voiceSessionId: sessionA.voiceSessionId,
        initiatedBy: "customer_request",
        reasonSummary: "VA-H07 bridge 準備後啟動失敗",
        customerGoal: "驗證未 ack 不得 connected",
        expectedLeaseEpoch: 1,
      });
      await h.handoffQueueService.assignAgent(enqA.handoffRef, "agent-w7-01");
      const takeoverA = await h.handoffService.beginTakeover({
        voiceSessionId: sessionA.voiceSessionId,
        handoffRef: enqA.handoffRef,
        agentId: "agent-w7-01",
        expectedLeaseEpoch: 1,
      });
      const proofA = {
        carrierChannelId: sessionA.providerCallId,
        agentChannelId: `chan-agent-${randomUUID().slice(0, 8)}`,
        relayChannelId: `chan-relay-${randomUUID().slice(0, 8)}`,
        bridgeId: `bridge-${randomUUID().slice(0, 8)}`,
        endpointName: "PJSIP_agent_w7_01",
      };
      const preparedA = await h.handoffService.preparePbxHandoffCompletion({
        voiceSessionId: sessionA.voiceSessionId,
        handoffId: enqA.handoffRef,
        expectedSessionVersion: takeoverA.expectedSessionVersion,
        expectedLeaseEpoch: takeoverA.reboundLeaseEpoch,
        agentId: "agent-w7-01",
        resourceScopeId: sessionA.scopeId,
        expectedBridgeAttempt: takeoverA.expectedBridgeAttempt,
        pbx: { routeProfileVersion: 1, proof: proofA },
      });
      expect(preparedA.prepared).toBe(true);

      const preFailStatus = await h.handoffService.getHandoffStatus(
        sessionA.voiceSessionId,
        enqA.handoffRef,
      );
      expect(preFailStatus?.status).toBe("connecting");
      expect(preFailStatus?.mediaAcked).toBe(false);

      // Activation fails -> retire prepared bridge attempt via formal reportPbxDialFailure.
      await h.handoffService.reportPbxDialFailure({
        voiceSessionId: sessionA.voiceSessionId,
        handoffId: enqA.handoffRef,
        resourceScopeId: sessionA.scopeId,
        routeProfileVersion: 1,
        leaseEpoch: takeoverA.reboundLeaseEpoch,
        expectedBridgeAttempt: takeoverA.expectedBridgeAttempt,
        agentId: "agent-w7-01",
        carrierChannelId: sessionA.providerCallId,
        reason: "agent_ended",
        prepared: {
          sessionVersion: takeoverA.expectedSessionVersion,
          proof: proofA,
        },
      });

      const retiredRow = await h.pool.query<{
        queue_status: string;
        handoff_status: string;
        last_error: string | null;
        media_ack_at: Date | null;
        summary: { pbxPreparedBridge?: { proof?: { bridgeId?: string } } };
      }>(
        `SELECT queue_status, handoff_status, last_error, media_ack_at, summary
         FROM voice.handoff WHERE handoff_id = $1`,
        [enqA.handoffRef],
      );
      expect(retiredRow.rows[0]?.queue_status).toBe("unanswered");
      expect(retiredRow.rows[0]?.last_error).toBe("pbx_dial:agent_ended");
      expect(retiredRow.rows[0]?.media_ack_at).toBeNull();
      expect(
        retiredRow.rows[0]?.summary?.pbxPreparedBridge?.proof?.bridgeId,
      ).toBe(proofA.bridgeId);

      const postFailStatus = await h.handoffService.getHandoffStatus(
        sessionA.voiceSessionId,
        enqA.handoffRef,
      );
      expect(postFailStatus?.status).not.toBe("connected");
      expect(postFailStatus?.mediaAcked).toBe(false);

      // Part B: even after completeHandoffToHuman(pbx) commits DB human owner,
      // missing media activation ack MUST keep public status='connecting' & conversation_mode='connecting'.
      const sessionB = await h.seedSession({
        callerPhone: "0900000207",
        withCarrierLeg: true,
      });
      const enqB = await h.handoffService.enqueueWaitingHandoff({
        voiceSessionId: sessionB.voiceSessionId,
        initiatedBy: "customer_request",
        reasonSummary: "VA-H07 缺 media ack 不可宣稱 connected",
        customerGoal: "驗證 ack 閘門",
        expectedLeaseEpoch: 1,
      });
      await h.handoffQueueService.assignAgent(enqB.handoffRef, "agent-w7-01");
      const takeoverB = await h.handoffService.beginTakeover({
        voiceSessionId: sessionB.voiceSessionId,
        handoffRef: enqB.handoffRef,
        agentId: "agent-w7-01",
        expectedLeaseEpoch: 1,
      });
      const proofB = {
        carrierChannelId: sessionB.providerCallId,
        agentChannelId: `chan-agent-${randomUUID().slice(0, 8)}`,
        relayChannelId: `chan-relay-${randomUUID().slice(0, 8)}`,
        bridgeId: `bridge-${randomUUID().slice(0, 8)}`,
        endpointName: "PJSIP_agent_w7_01",
      };
      await h.handoffService.preparePbxHandoffCompletion({
        voiceSessionId: sessionB.voiceSessionId,
        handoffId: enqB.handoffRef,
        expectedSessionVersion: takeoverB.expectedSessionVersion,
        expectedLeaseEpoch: takeoverB.reboundLeaseEpoch,
        agentId: "agent-w7-01",
        resourceScopeId: sessionB.scopeId,
        expectedBridgeAttempt: takeoverB.expectedBridgeAttempt,
        pbx: { routeProfileVersion: 1, proof: proofB },
      });
      const humanWithoutAck = await h.handoffService.completeHandoffToHuman({
        voiceSessionId: sessionB.voiceSessionId,
        handoffId: enqB.handoffRef,
        expectedSessionVersion: takeoverB.expectedSessionVersion,
        expectedLeaseEpoch: takeoverB.reboundLeaseEpoch,
        agentId: "agent-w7-01",
        resourceScopeId: sessionB.scopeId,
        expectedBridgeAttempt: takeoverB.expectedBridgeAttempt,
        pbx: { routeProfileVersion: 1, proof: proofB },
      });
      expect(humanWithoutAck.controlOwner).toBe("human");
      expect(humanWithoutAck.conversationMode).toBe("connecting");

      const statusWithoutAck = await h.handoffService.getHandoffStatus(
        sessionB.voiceSessionId,
        enqB.handoffRef,
      );
      expect(statusWithoutAck?.status).toBe("connecting");
      expect(statusWithoutAck?.mediaAcked).toBe(false);

      recordCase("VA-H07", {
        retiredHandoffId: enqA.handoffRef,
        retiredLastError: retiredRow.rows[0]?.last_error,
        unackedHumanSessionConversationMode: humanWithoutAck.conversationMode,
        unackedPublicStatus: statusWithoutAck?.status,
      });
    });

    it("VA-H08: warm handoff rebinds same attempt to new lease, gates connected on durable media activation ack, and keeps authoritative receipts", async () => {
      const session = await h.seedSession({
        callerPhone: "0900000108",
        withCarrierLeg: true,
      });
      const cmd = await h.prepareFormalBookingCommand(session, {
        taskRef: "task_h08_order",
        operationRef: "op_h08_order",
      });
      const accepted = await cmd.accept();
      const executed = await cmd.runner.execute(accepted.commandId);
      const orderId = executed.orderId!;

      const loadedBefore = await h.sessionRepo.findSessionById(
        session.voiceSessionId,
      );
      await h.sessionService.persistDialogueSnapshot({
        voiceSessionId: session.voiceSessionId,
        expectedSessionVersion: loadedBefore!.sessionVersion,
        expectedResourceScopeId: session.scopeId,
        expectedRouteProfileVersion: 1,
        expectedLeaseEpoch: loadedBefore!.leaseEpoch,
        inputEpoch: loadedBefore!.inputEpoch,
        mediaEpoch: 0,
        turnId: "turn-h08-1",
        content: h.makeDialogueSnapshot(),
      });

      const gw = h.createGatewayForSession(session, { leaseEpoch: 1 });
      const req = await gw.executeToolCall({
        toolCall: {
          name: "request_handoff",
          args: {
            initiated_by: "customer_request",
            reason_summary: "補充現場細節轉真人",
            customer_goal: "與專員確認上車位置",
          },
        },
        trustedContext: h.makeTrustedContext(session),
      });
      const handoffRef = String(req.data.handoff_ref);

      await h.handoffQueueService.assignAgent(handoffRef, "agent-w7-01");
      const takeover = await h.handoffService.beginTakeover({
        voiceSessionId: session.voiceSessionId,
        handoffRef,
        agentId: "agent-w7-01",
        expectedLeaseEpoch: 1,
      });
      expect(takeover.reboundLeaseEpoch).toBe(2);
      expect(takeover.expectedBridgeAttempt).toBe(1);

      const proof = {
        carrierChannelId: session.providerCallId,
        agentChannelId: `chan-agent-${randomUUID().slice(0, 8)}`,
        relayChannelId: `chan-relay-${randomUUID().slice(0, 8)}`,
        bridgeId: `bridge-${randomUUID().slice(0, 8)}`,
        endpointName: "PJSIP_agent_w7_01",
      };
      await h.handoffService.preparePbxHandoffCompletion({
        voiceSessionId: session.voiceSessionId,
        handoffId: handoffRef,
        expectedSessionVersion: takeover.expectedSessionVersion,
        expectedLeaseEpoch: takeover.reboundLeaseEpoch,
        agentId: "agent-w7-01",
        resourceScopeId: session.scopeId,
        expectedBridgeAttempt: takeover.expectedBridgeAttempt,
        pbx: { routeProfileVersion: 1, proof },
      });
      const completed = await h.handoffService.completeHandoffToHuman({
        voiceSessionId: session.voiceSessionId,
        handoffId: handoffRef,
        expectedSessionVersion: takeover.expectedSessionVersion,
        expectedLeaseEpoch: takeover.reboundLeaseEpoch,
        agentId: "agent-w7-01",
        resourceScopeId: session.scopeId,
        expectedBridgeAttempt: takeover.expectedBridgeAttempt,
        pbx: { routeProfileVersion: 1, proof },
      });
      expect(completed.controlOwner).toBe("human");
      expect(completed.leaseEpoch).toBe(3);
      expect(completed.conversationMode).toBe("connecting");

      // Pre-ack must still report connecting.
      const beforeAck = await h.handoffService.getHandoffStatus(
        session.voiceSessionId,
        handoffRef,
      );
      expect(beforeAck?.status).toBe("connecting");
      expect(beforeAck?.mediaAcked).toBe(false);

      // Persist durable media activation ack -> NOW connected + conversation_mode='human'.
      const acked = await h.handoffService.recordMediaActivationAck({
        voiceSessionId: session.voiceSessionId,
        handoffRef,
        expectedLeaseEpoch: completed.leaseEpoch,
        mediaAckVersion: 1,
      });
      expect(acked.session.conversationMode).toBe("human");
      expect(acked.handoff.handoffStatus).toBe("connected");
      expect(acked.handoff.mediaAckAt).toBeTruthy();

      const afterAck = await h.handoffService.getHandoffStatus(
        session.voiceSessionId,
        handoffRef,
      );
      expect(afterAck?.status).toBe("connected");
      expect(afterAck?.mediaAcked).toBe(true);
      expect(afterAck?.conversationMode).toBe("human");

      // Independent SQL readback: single handoff attempt row, rebound_lease_epoch=2, media_ack persisted, order receipt intact.
      const hoRows = await h.pool.query<{
        handoff_id: string;
        rebound_lease_epoch: number;
        queue_status: string;
        handoff_status: string;
        media_ack_at: Date | null;
        media_ack_version: number;
      }>(
        `SELECT handoff_id, rebound_lease_epoch, queue_status, handoff_status, media_ack_at, media_ack_version
         FROM voice.handoff WHERE voice_session_id = $1`,
        [session.voiceSessionId],
      );
      expect(hoRows.rows).toHaveLength(1);
      expect(hoRows.rows[0]).toMatchObject({
        handoff_id: handoffRef,
        rebound_lease_epoch: 2,
        queue_status: "connected",
        handoff_status: "connected",
        media_ack_version: 1,
      });
      expect(hoRows.rows[0]?.media_ack_at).not.toBeNull();

      const authorizedOrders =
        await h.authorizationService.listAuthorizedOrderIds(
          session.voiceSessionId,
          session.scopeId,
        );
      expect(authorizedOrders).toEqual([orderId]);
      const receipt = await h.pool.query<{ order_id: string; status: string }>(
        "SELECT order_id, status FROM voice.command_receipt WHERE command_id = $1 AND call_id = $2",
        [accepted.commandId, session.callId],
      );
      expect(receipt.rows).toEqual([
        { order_id: orderId, status: "succeeded" },
      ]);

      recordCase("VA-H08", {
        handoffId: handoffRef,
        reboundLeaseEpoch: hoRows.rows[0]?.rebound_lease_epoch,
        humanLeaseEpoch: completed.leaseEpoch,
        mediaAckVersion: hoRows.rows[0]?.media_ack_version,
        orderReceipt: receipt.rows[0],
        orderId,
      });
    });

    it("VA-H09: after human takeover, late AI mutations are rejected/audited while pre-takeover accepted command converges without flipping owner back to AI", async () => {
      const session = await h.seedSession({
        callerPhone: "0900000109",
        withCarrierLeg: true,
      });
      // Step 1: accept a durable booking command BEFORE takeover (pending receipt).
      const preTakeoverCmd = await h.prepareFormalBookingCommand(session, {
        taskRef: "task_h09_pre",
        operationRef: "op_h09_pre",
      });
      const accepted = await preTakeoverCmd.accept();
      expect(accepted.status).toBe("pending");

      // Step 2: transition session all the way to human connected (leaseEpoch=3).
      const enq = await h.handoffService.enqueueWaitingHandoff({
        voiceSessionId: session.voiceSessionId,
        initiatedBy: "customer_request",
        reasonSummary: "VA-H09 接通後晚到事件測試",
        customerGoal: "轉接真人專員",
        expectedLeaseEpoch: 1,
      });
      await h.handoffQueueService.assignAgent(enq.handoffRef, "agent-w7-01");
      const takeover = await h.handoffService.beginTakeover({
        voiceSessionId: session.voiceSessionId,
        handoffRef: enq.handoffRef,
        agentId: "agent-w7-01",
        expectedLeaseEpoch: 1,
      });
      const proof = {
        carrierChannelId: session.providerCallId,
        agentChannelId: `chan-agent-${randomUUID().slice(0, 8)}`,
        relayChannelId: `chan-relay-${randomUUID().slice(0, 8)}`,
        bridgeId: `bridge-${randomUUID().slice(0, 8)}`,
        endpointName: "PJSIP_agent_w7_01",
      };
      await h.handoffService.preparePbxHandoffCompletion({
        voiceSessionId: session.voiceSessionId,
        handoffId: enq.handoffRef,
        expectedSessionVersion: takeover.expectedSessionVersion,
        expectedLeaseEpoch: takeover.reboundLeaseEpoch,
        agentId: "agent-w7-01",
        resourceScopeId: session.scopeId,
        expectedBridgeAttempt: takeover.expectedBridgeAttempt,
        pbx: { routeProfileVersion: 1, proof },
      });
      const humanSession = await h.handoffService.completeHandoffToHuman({
        voiceSessionId: session.voiceSessionId,
        handoffId: enq.handoffRef,
        expectedSessionVersion: takeover.expectedSessionVersion,
        expectedLeaseEpoch: takeover.reboundLeaseEpoch,
        agentId: "agent-w7-01",
        resourceScopeId: session.scopeId,
        expectedBridgeAttempt: takeover.expectedBridgeAttempt,
        pbx: { routeProfileVersion: 1, proof },
      });
      await h.handoffService.recordMediaActivationAck({
        voiceSessionId: session.voiceSessionId,
        handoffRef: enq.handoffRef,
        expectedLeaseEpoch: humanSession.leaseEpoch,
        mediaAckVersion: 1,
      });

      // Step 3: late AI tool call / confirmation / epoch request -> rejected & audited.
      const staleGateway = h.createGatewayForSession(session, {
        leaseEpoch: 1,
      });
      await expect(
        staleGateway.executeToolCall({
          toolCall: {
            name: "prepare_customer_case",
            args: {
              mode: "create",
              category: "complaint",
              description: "unauthorized late tool",
            },
          },
          trustedContext: h.makeTrustedContext(session, { leaseEpoch: 1 }),
        }),
      ).rejects.toMatchObject({ code: "VOICE_SESSION_NOT_OWNER" });

      const lateConfirmRes =
        await h.confirmationService.respondToProposalConfirmation({
          voiceSessionId: session.voiceSessionId,
          proposalRef: "prop_stale_h09",
          decision: "confirm",
          trustedContext: h.makeTrustedContext(session, { leaseEpoch: 1 }),
        });
      expect(lateConfirmRes).toMatchObject({
        ok: false,
        errorCode: "OWNER_CHANGED",
      });

      const lateToolAudit = await h.handoffService.handleLateAiToolResult({
        voiceSessionId: session.voiceSessionId,
        leaseEpoch: 1,
        toolName: "prepare_booking",
        toolResult: { rejected: true },
        callId: session.callId,
      });
      expect(lateToolAudit.accepted).toBe(false);
      expect(lateToolAudit.audited).toBe(true);
      expect(lateToolAudit.auditEventId).toBeTruthy();

      await expect(
        h.handoffService.assertCanIssueEpoch(session.voiceSessionId, 4, "ai"),
      ).rejects.toMatchObject({ code: "VOICE_SESSION_NOT_OWNER" });

      // Step 4: pre-takeover accepted command now converges via formal runner AFTER human takeover.
      const converged = await preTakeoverCmd.runner.execute(accepted.commandId);
      expect(converged.orderId).toBeTruthy();

      // Independent SQL readback: audit row persisted, accepted receipt succeeded, session STAYS human.
      const auditRow = await h.pool.query<{ action_name: string }>(
        "SELECT action_name FROM admin.audit_logs WHERE audit_id = $1",
        [lateToolAudit.auditEventId],
      );
      expect(auditRow.rows[0]?.action_name).toBe(
        "late_ai_tool_result_discarded",
      );

      const receiptRow = await h.pool.query<{
        status: string;
        order_id: string;
      }>(
        "SELECT status, order_id FROM voice.command_receipt WHERE command_id = $1",
        [accepted.commandId],
      );
      expect(receiptRow.rows[0]).toEqual({
        status: "succeeded",
        order_id: converged.orderId,
      });

      const sessionStillHuman = await h.pool.query<{
        control_owner: string;
        dialog_state: string;
        conversation_mode: string;
        lease_epoch: number;
      }>(
        `SELECT control_owner, dialog_state, conversation_mode, lease_epoch
         FROM voice.session WHERE voice_session_id = $1`,
        [session.voiceSessionId],
      );
      expect(sessionStillHuman.rows[0]).toEqual({
        control_owner: "human",
        dialog_state: "human_controlled",
        conversation_mode: "human",
        lease_epoch: 3,
      });

      const orderCount = await h.pool.query<{ cnt: number }>(
        "SELECT count(*)::int AS cnt FROM ops.phase1_owned_orders WHERE call_id = $1",
        [session.callId],
      );
      expect(orderCount.rows[0]?.cnt).toBe(1);

      recordCase("VA-H09", {
        auditEventId: lateToolAudit.auditEventId,
        convergedOrderId: converged.orderId,
        finalControlOwner: sessionStillHuman.rows[0]?.control_owner,
        finalConversationMode: sessionStillHuman.rows[0]?.conversation_mode,
      });
    });

    it("VA-H10: callback in handoff_wait persists durable voice.callback_task for alternate & original ANI numbers and blocks scope escalation to historical bookings/refunds", async () => {
      // Seed an unrelated historical order under the SAME caller phone number to prove zero ANI/callback escalation.
      const sharedCallerPhone = "0900000110";
      const alternatePhone = "0900000222";
      const historicalOrder = await h.seedHistoricalOrderForSamePhone({
        brandId: "brand-w7",
        phone: sharedCallerPhone,
      });

      // Subcase B: alternate phone verified via callback_contact inside handoff_wait.
      const sessionB = await h.seedSession({ callerPhone: sharedCallerPhone });
      await h.contactService.initializeContacts({
        voiceSessionId: sessionB.voiceSessionId,
        callerPhone: sharedCallerPhone,
        bookerName: "王測試",
        consentRef: "consent-init-h10-b",
      });

      const gwB = h.createGatewayForSession(sessionB, { leaseEpoch: 1 });
      const hoB = await gwB.executeToolCall({
        toolCall: {
          name: "request_handoff",
          args: {
            initiated_by: "customer_request",
            reason_summary: "無人可接轉安排回撥",
            customer_goal: "請專員下午回撥",
          },
        },
        trustedContext: h.makeTrustedContext(sessionB),
      });
      expect(hoB.outcome).toBe("ok");

      // In handoff_wait, begin_identity_verification(callback_contact) is allowed.
      const beginVerify = await gwB.executeToolCall({
        toolCall: {
          name: "begin_identity_verification",
          args: {
            purpose: "callback_contact",
            method: "sms_otp",
            target: { kind: "claimed_contact", phone: alternatePhone },
          },
        },
        trustedContext: h.makeTrustedContext(sessionB),
      });
      expect(beginVerify.outcome).toBe("ok");
      const challengeRef = String(beginVerify.data.challenge_ref);

      const completeVerify = await gwB.executeToolCall({
        toolCall: {
          name: "complete_identity_verification",
          args: { challenge_ref: challengeRef, code: "246810" },
        },
        trustedContext: h.makeTrustedContext(sessionB),
      });
      expect(completeVerify.outcome).toBe("ok");
      expect(completeVerify.data.purpose).toBe("callback_contact");
      expect(completeVerify.data.account_verified).toBe(false);
      const contactRef = String(completeVerify.data.contact_ref);
      const grantRef = String(completeVerify.data.grant_ref);

      // Prior consent for this same number must not authorize the new callback.
      const alternate = await h.contactService.updateContactRole({
        voiceSessionId: sessionB.voiceSessionId,
        role: "callbackRecipient",
        phone: alternatePhone,
        name: "王測試備用門號",
        consentRef: `consent-cb-${grantRef}`,
        reason: "caller_confirmed_alternate_callback_number",
      });

      const winStart = new Date(Date.now() + 2 * 3_600_000).toISOString();
      const winEnd = new Date(Date.now() + 4 * 3_600_000).toISOString();
      const prepCb = await gwB.executeToolCall({
        toolCall: {
          name: "prepare_callback",
          args: {
            contact_ref: contactRef,
            callback_window: `${winStart}..${winEnd}`,
            pending_goal: "專員協助處理未完成需求",
          },
        },
        trustedContext: h.makeTrustedContext(sessionB),
      });
      expect(prepCb.outcome).toBe("ok");
      const cbProposalRef = String(prepCb.data.proposal_ref);

      const presentCb = await gwB.executeToolCall({
        toolCall: {
          name: "present_confirmation",
          args: { proposal_ref: cbProposalRef },
        },
        trustedContext: h.makeTrustedContext(sessionB),
      });
      expect(presentCb.outcome).toBe("ok");
      const alternateAnswer = await captureAnswer(
        sessionB.voiceSessionId,
        String(presentCb.data.confirmation_id),
      );

      const confirmCb = await gwB.executeToolCall({
        toolCall: {
          name: "respond_to_confirmation",
          args: { proposal_ref: cbProposalRef, decision: "confirm" },
        },
        trustedContext: h.makeTrustedContext(sessionB, alternateAnswer),
      });
      expect(confirmCb.outcome).toBe("ok");
      expect(confirmCb.data.effect).toBe("schedule_callback");
      const callbackIdB = String(confirmCb.data.callback_ref);

      // Independent SQL readback for Subcase B.
      const grantRow = await h.pool.query<{
        purpose: string;
        actor_role: string;
        account_verified: boolean;
        allowed_resource_refs: string[];
      }>(
        `SELECT purpose, actor_role, account_verified, allowed_resource_refs
         FROM voice.identity_grant WHERE grant_ref = $1`,
        [grantRef],
      );
      expect(grantRow.rows[0]).toEqual({
        purpose: "callback_contact",
        actor_role: "callback_recipient",
        account_verified: false,
        allowed_resource_refs: [],
      });

      const cbRowB = await h.pool.query<{
        task_id: string;
        status: string;
        scheduled_at: Date | null;
        due_at: Date | null;
        create_action_key: string | null;
      }>(
        `SELECT task_id, status, scheduled_at, due_at, create_action_key
         FROM voice.callback_task WHERE task_id = $1`,
        [callbackIdB],
      );
      expect(cbRowB.rows[0]?.status).toBe("pending");
      expect(cbRowB.rows[0]?.scheduled_at?.toISOString()).toBe(winStart);
      expect(cbRowB.rows[0]?.due_at?.toISOString()).toBe(winEnd);
      expect(cbRowB.rows[0]?.create_action_key).toContain(":create_callback:");

      const cbBinding = await h.pool.query<{
        task_id: string;
        revision_number: number;
        replaced_revision: number;
        role_source: string;
        consent_ref: string;
      }>(
        `SELECT b.task_id, b.revision_number, r.replaced_revision, r.role_source, r.consent_ref
         FROM voice.callback_task_contact_binding b
         JOIN voice.contact_role_revision r
           ON r.voice_session_id = b.voice_session_id AND r.revision_number = b.revision_number
         WHERE b.task_id = $1 AND b.voice_session_id = $2
           AND b.role = 'callbackRecipient' AND r.role = 'callbackRecipient'`,
        [callbackIdB, sessionB.voiceSessionId],
      );
      expect(cbBinding.rows).toEqual([
        {
          task_id: callbackIdB,
          revision_number: alternate.newRevision.revision + 1,
          replaced_revision: alternate.newRevision.revision,
          role_source: "explicit",
          consent_ref: presentCb.data.confirmation_id,
        },
      ]);
      expect(await h.callbackService.getTaskForRead(callbackIdB)).toMatchObject(
        {
          contactPhone: alternatePhone,
          consentRef: presentCb.data.confirmation_id,
        },
      );

      const cbLink = await h.pool.query<{
        resource_type: string;
        resource_ref: string;
      }>(
        `SELECT resource_type, resource_ref FROM voice.call_resource_link
         WHERE voice_session_id = $1 AND resource_type = 'callback'`,
        [sessionB.voiceSessionId],
      );
      expect(cbLink.rows).toEqual([
        { resource_type: "callback", resource_ref: callbackIdB },
      ]);

      // Scope escalation probes: callback_contact grant MUST NOT expose historicalOrder (even in active mode).
      const authorizedAfterCallback =
        await h.authorizationService.listAuthorizedOrderIds(
          sessionB.voiceSessionId,
          sessionB.scopeId,
        );
      expect(authorizedAfterCallback).toEqual([]);

      await expect(
        h.authorizationService.assertAuthorizedOrderAccess(
          sessionB.voiceSessionId,
          sessionB.scopeId,
          historicalOrder.orderId,
        ),
      ).rejects.toMatchObject({ code: "VOICE_RESOURCE_NOT_ACCESSIBLE" });

      // Cancel handoff to leave handoff_wait and probe list_bookings & prepare_refund in active mode.
      const cancelHoB = await gwB.executeToolCall({
        toolCall: {
          name: "cancel_handoff",
          args: { handoff_ref: String(hoB.data.handoff_ref) },
        },
        trustedContext: h.makeTrustedContext(sessionB),
      });
      expect(cancelHoB.outcome).toBe("ok");

      const listBookingsProbe = await gwB.executeToolCall({
        toolCall: { name: "list_bookings", args: {} },
        trustedContext: h.makeTrustedContext(sessionB),
      });
      expect(listBookingsProbe.outcome).toBe("needs_identity");
      expect(listBookingsProbe.error_code).toBe("IDENTITY_REQUIRED");
      expect(listBookingsProbe.data.bookings).toEqual([]);

      const refundProbe = await gwB.executeToolCall({
        toolCall: {
          name: "prepare_refund",
          args: {
            booking_ref: historicalOrder.orderId,
            reason: "嘗試以 callback grant 越權申請退款",
          },
        },
        trustedContext: h.makeTrustedContext(sessionB),
      });
      expect(refundProbe.outcome).toBe("rejected");
      expect(["RESOURCE_NOT_ACCESSIBLE", "IDENTITY_REQUIRED"]).toContain(
        refundProbe.error_code,
      );

      // Subcase A: original ANI callback task persisted cleanly under its own session & contact revision.
      const sessionA = await h.seedSession({ callerPhone: sharedCallerPhone });
      const initialAni = await h.contactService.initializeContacts({
        voiceSessionId: sessionA.voiceSessionId,
        callerPhone: sharedCallerPhone,
        bookerName: "原號碼乘客",
        consentRef: "consent-ani-h10-a",
      });
      const gwA = h.createGatewayForSession(sessionA, { leaseEpoch: 1 });
      await gwA.executeToolCall({
        toolCall: {
          name: "request_handoff",
          args: {
            initiated_by: "customer_request",
            reason_summary: "無人可接回撥原號碼",
            customer_goal: "請回撥原門號",
          },
        },
        trustedContext: h.makeTrustedContext(sessionA),
      });
      const beginAni = await gwA.executeToolCall({
        toolCall: {
          name: "begin_identity_verification",
          args: {
            purpose: "callback_contact",
            method: "sms_otp",
            target: { kind: "claimed_contact", phone: sharedCallerPhone },
          },
        },
        trustedContext: h.makeTrustedContext(sessionA),
      });
      const completeAni = await gwA.executeToolCall({
        toolCall: {
          name: "complete_identity_verification",
          args: {
            challenge_ref: String(beginAni.data.challenge_ref),
            code: "246810",
          },
        },
        trustedContext: h.makeTrustedContext(sessionA),
      });
      const prepAni = await gwA.executeToolCall({
        toolCall: {
          name: "prepare_callback",
          args: {
            contact_ref: String(completeAni.data.contact_ref),
            callback_window: `${winStart}..${winEnd}`,
            pending_goal: "下午兩點到四點回撥原門號",
          },
        },
        trustedContext: h.makeTrustedContext(sessionA),
      });
      const presentAni = await gwA.executeToolCall({
        toolCall: {
          name: "present_confirmation",
          args: { proposal_ref: String(prepAni.data.proposal_ref) },
        },
        trustedContext: h.makeTrustedContext(sessionA),
      });
      const aniAnswer = await captureAnswer(
        sessionA.voiceSessionId,
        String(presentAni.data.confirmation_id),
      );
      const confirmAni = await gwA.executeToolCall({
        toolCall: {
          name: "respond_to_confirmation",
          args: {
            proposal_ref: String(prepAni.data.proposal_ref),
            decision: "confirm",
          },
        },
        trustedContext: h.makeTrustedContext(sessionA, aniAnswer),
      });
      expect(confirmAni.outcome).toBe("ok");
      const callbackIdA = String(confirmAni.data.callback_ref);

      const cbRowA = await h.pool.query<{
        status: string;
        revision_number: number;
        replaced_revision: number;
        role_source: string;
        consent_ref: string;
      }>(
        `SELECT t.status, b.revision_number, r.replaced_revision, r.role_source, r.consent_ref
         FROM voice.callback_task t
         JOIN voice.callback_task_contact_binding b
           ON b.task_id = t.task_id AND b.voice_session_id = t.voice_session_id
         JOIN voice.contact_role_revision r
           ON r.voice_session_id = b.voice_session_id AND r.revision_number = b.revision_number
         WHERE t.task_id = $1 AND t.voice_session_id = $2
           AND b.role = 'callbackRecipient' AND r.role = 'callbackRecipient'`,
        [callbackIdA, sessionA.voiceSessionId],
      );
      expect(cbRowA.rows).toEqual([
        {
          status: "pending",
          revision_number: initialAni.latestRevisionNumber + 1,
          replaced_revision: initialAni.revisions.find(
            (r) => r.role === "callbackRecipient",
          )!.revision,
          role_source: "explicit",
          consent_ref: presentAni.data.confirmation_id,
        },
      ]);
      expect(await h.callbackService.getTaskForRead(callbackIdA)).toMatchObject(
        {
          contactPhone: sharedCallerPhone,
          consentRef: presentAni.data.confirmation_id,
        },
      );
      expect(
        await h.authorizationService.listAuthorizedOrderIds(
          sessionA.voiceSessionId,
          sessionA.scopeId,
        ),
      ).toEqual([]);

      recordCase("VA-H10", {
        historicalOrderId: historicalOrder.orderId,
        originalAniCallbackId: callbackIdA,
        alternateNumberCallbackId: callbackIdB,
        alternateRevision: cbBinding.rows[0]?.revision_number,
        originalAniRevision: cbRowA.rows[0]?.revision_number,
        grant: grantRow.rows[0],
        escalationDenied: {
          listBookings: listBookingsProbe.error_code,
          prepareRefund: refundProbe.error_code,
        },
      });
    });

    it("VA-H11: schedule_callback(replace_handoff_ref) vs beginTakeover never leaves both active/connecting handoff and scheduled replacement callback", async () => {
      const setupArmedCallbackReplace = async (phone: string) => {
        const session = await h.seedSession({ callerPhone: phone });
        await h.contactService.initializeContacts({
          voiceSessionId: session.voiceSessionId,
          callerPhone: phone,
          bookerName: "回撥取代測試",
          consentRef: `consent-h11-${session.voiceSessionId.slice(0, 8)}`,
        });
        const gw = h.createGatewayForSession(session, { leaseEpoch: 1 });
        const ho = await gw.executeToolCall({
          toolCall: {
            name: "request_handoff",
            args: {
              initiated_by: "customer_request",
              reason_summary: "VA-H11 排隊中改回撥",
              customer_goal: "等候專員或改回撥",
            },
          },
          trustedContext: h.makeTrustedContext(session),
        });
        const handoffRef = String(ho.data.handoff_ref);
        const beginV = await gw.executeToolCall({
          toolCall: {
            name: "begin_identity_verification",
            args: {
              purpose: "callback_contact",
              method: "sms_otp",
              target: { kind: "claimed_contact", phone },
            },
          },
          trustedContext: h.makeTrustedContext(session),
        });
        const compV = await gw.executeToolCall({
          toolCall: {
            name: "complete_identity_verification",
            args: {
              challenge_ref: String(beginV.data.challenge_ref),
              code: "246810",
            },
          },
          trustedContext: h.makeTrustedContext(session),
        });
        const winStart = new Date(Date.now() + 2 * 3_600_000).toISOString();
        const winEnd = new Date(Date.now() + 3 * 3_600_000).toISOString();
        const prep = await gw.executeToolCall({
          toolCall: {
            name: "prepare_callback",
            args: {
              contact_ref: String(compV.data.contact_ref),
              callback_window: `${winStart}..${winEnd}`,
              pending_goal: "改約回撥取代排隊",
              replace_handoff_ref: handoffRef,
            },
          },
          trustedContext: h.makeTrustedContext(session),
        });
        const proposalRef = String(prep.data.proposal_ref);
        const pres = await gw.executeToolCall({
          toolCall: {
            name: "present_confirmation",
            args: { proposal_ref: proposalRef },
          },
          trustedContext: h.makeTrustedContext(session),
        });
        // Finish capturing before either contender can acquire the session lock.
        const answer = await captureAnswer(
          session.voiceSessionId,
          String(pres.data.confirmation_id),
        );
        return { session, gw, handoffRef, proposalRef, answer };
      };

      // Subcase A: takeover commits first -> replacement callback MUST be rejected with ZERO voice.callback_task persisted.
      const subA = await setupArmedCallbackReplace("0900000111");
      await h.handoffService.beginTakeover({
        voiceSessionId: subA.session.voiceSessionId,
        handoffRef: subA.handoffRef,
        agentId: "agent-w7-01",
        expectedLeaseEpoch: 1,
      });
      await expect(
        subA.gw.executeToolCall({
          toolCall: {
            name: "respond_to_confirmation",
            args: { proposal_ref: subA.proposalRef, decision: "confirm" },
          },
          trustedContext: h.makeTrustedContext(subA.session, subA.answer),
        }),
      ).rejects.toMatchObject({ code: "VOICE_SESSION_NOT_OWNER" });

      // Even if a caller bypasses the capability guard and invokes confirmation directly at leaseEpoch=2,
      // VoiceConfirmationService rejects because controlOwner='coordinator' (OWNER_CHANGED).
      const subADirect =
        await h.confirmationService.respondToProposalConfirmation({
          voiceSessionId: subA.session.voiceSessionId,
          proposalRef: subA.proposalRef,
          decision: "confirm",
          trustedContext: h.makeTrustedContext(subA.session, {
            ...subA.answer,
            leaseEpoch: 2,
          }),
        });
      expect(subADirect).toMatchObject({
        ok: false,
        errorCode: "OWNER_CHANGED",
      });

      const subACbCount = await h.pool.query<{ cnt: number }>(
        "SELECT count(*)::int AS cnt FROM voice.callback_task WHERE voice_session_id = $1",
        [subA.session.voiceSessionId],
      );
      expect(subACbCount.rows[0]?.cnt).toBe(0);

      // Subcase B: replacement callback commits first -> handoff cancelled & callback persisted, late takeover rejected.
      const subB = await setupArmedCallbackReplace("0900000211");
      const confirmB = await subB.gw.executeToolCall({
        toolCall: {
          name: "respond_to_confirmation",
          args: { proposal_ref: subB.proposalRef, decision: "confirm" },
        },
        trustedContext: h.makeTrustedContext(subB.session, subB.answer),
      });
      expect(confirmB.outcome).toBe("ok");
      expect(confirmB.data.callback_ref).toBeTruthy();

      await expect(
        h.handoffService.beginTakeover({
          voiceSessionId: subB.session.voiceSessionId,
          handoffRef: subB.handoffRef,
          agentId: "agent-w7-01",
          expectedLeaseEpoch: 1,
        }),
      ).rejects.toMatchObject({ code: "VOICE_HANDOFF_INVALID_STATE" });

      const subBReadback = await h.pool.query<{
        handoff_status: string;
        cb_count: number;
      }>(
        `SELECT h.handoff_status,
                (SELECT count(*)::int FROM voice.callback_task c WHERE c.voice_session_id = h.voice_session_id) AS cb_count
         FROM voice.handoff h WHERE h.handoff_id = $1`,
        [subB.handoffRef],
      );
      expect(subBReadback.rows[0]).toEqual({
        handoff_status: "cancelled",
        cb_count: 1,
      });

      // Subcase C: true concurrent Promise.allSettled([confirmCallbackReplace, beginTakeover]) against PG.
      const subC = await setupArmedCallbackReplace("0900000311");
      const [cbSettled, toSettled] = await Promise.allSettled([
        subC.gw.executeToolCall({
          toolCall: {
            name: "respond_to_confirmation",
            args: { proposal_ref: subC.proposalRef, decision: "confirm" },
          },
          trustedContext: h.makeTrustedContext(subC.session, subC.answer),
        }),
        h.handoffService.beginTakeover({
          voiceSessionId: subC.session.voiceSessionId,
          handoffRef: subC.handoffRef,
          agentId: "agent-w7-01",
          expectedLeaseEpoch: 1,
        }),
      ]);
      const cbCommitted =
        cbSettled.status === "fulfilled" && cbSettled.value.outcome === "ok";
      const toCommitted = toSettled.status === "fulfilled";
      expect(cbCommitted !== toCommitted).toBe(true);

      const subCReadback = await h.pool.query<{
        handoff_status: string;
        cb_count: number;
      }>(
        `SELECT h.handoff_status,
                (SELECT count(*)::int FROM voice.callback_task c WHERE c.voice_session_id = h.voice_session_id) AS cb_count
         FROM voice.handoff h WHERE h.handoff_id = $1`,
        [subC.handoffRef],
      );
      const finalC = subCReadback.rows[0]!;
      // Core F07/F08 invariant: NEVER simultaneous connecting/active handoff AND scheduled callback.
      expect(finalC).toEqual(
        cbCommitted
          ? { handoff_status: "cancelled", cb_count: 1 }
          : { handoff_status: "connecting", cb_count: 0 },
      );

      recordCase("VA-H11", {
        takeoverFirstCallbackCount: subACbCount.rows[0]?.cnt,
        callbackFirstReadback: subBReadback.rows[0],
        concurrentRaceReadback: finalC,
      });
    });

    it("VA-H12: pending booking handoff and provider-outage system_recovery handoff preserve single pending receipt without fabricating assistant_judgment or duplicating orders", async () => {
      // Subcase A: caller requests handoff while booking command is durable pending.
      const sessionA = await h.seedSession({ callerPhone: "0900000112" });
      const cmdA = await h.prepareFormalBookingCommand(sessionA, {
        taskRef: "task_h12_a",
        operationRef: "op_h12_a",
      });
      const acceptedA = await cmdA.accept();
      expect(acceptedA.status).toBe("pending");

      const gwA = h.createGatewayForSession(sessionA, { leaseEpoch: 1 });
      const hoA = await gwA.executeToolCall({
        toolCall: {
          name: "request_handoff",
          args: {
            initiated_by: "customer_request",
            reason_summary: "建單處理中要求專員接手",
            customer_goal: "確認 pending 訂單",
          },
        },
        trustedContext: h.makeTrustedContext(sessionA),
      });
      expect(hoA.outcome).toBe("ok");

      const opPending = await gwA.executeToolCall({
        toolCall: {
          name: "get_operation_status",
          args: { operation_ref: cmdA.operationRef },
        },
        trustedContext: h.makeTrustedContext(sessionA),
      });
      expect(opPending.outcome).toBe("ok");
      expect(opPending.data.status).toBe("pending");

      // Retrying accept with the same action key returns the exact same commandId (zero duplicate).
      const replayA = await cmdA.accept();
      expect(replayA.commandId).toBe(acceptedA.commandId);

      // Subcase B: provider outage -> runtime invokes initiateHandoff with system_recovery reason
      // (NOT fabricating LLM request_handoff(assistant_judgment)), carrying exact unknownReceipt.
      const sessionB = await h.seedSession({ callerPhone: "0900000212" });
      const cmdB = await h.prepareFormalBookingCommand(sessionB, {
        taskRef: "task_h12_b",
        operationRef: "op_h12_b",
      });
      const acceptedB = await cmdB.accept();
      expect(acceptedB.status).toBe("pending");

      const loadedB = await h.sessionRepo.findSessionById(
        sessionB.voiceSessionId,
      );
      const recoveryHo = await h.handoffService.initiateHandoff({
        voiceSessionId: sessionB.voiceSessionId,
        expectedSessionVersion: loadedB!.sessionVersion,
        expectedLeaseEpoch: loadedB!.leaseEpoch,
        reason: "system_recovery:provider_ws_drop",
        priority: "urgent",
      });
      expect(recoveryHo.session.controlOwner).toBe("coordinator");
      expect(recoveryHo.session.dialogState).toBe("handoff_pending");
      expect(recoveryHo.coordinatorClaims.scopes).not.toContain(
        "order_create_bound",
      );
      expect(recoveryHo.summary.unknownReceipt).toMatchObject({
        commandId: acceptedB.commandId,
        intentId: cmdB.intentId,
        status: "pending",
      });

      // Independent SQL readback on voice.handoff: system_recovery reason preserved, no fabricated assistant_judgment.
      const hoBRow = await h.pool.query<{
        reason: string;
        summary: {
          initiatedBy?: string;
          unknownReceipt?: { commandId?: string; status?: string };
        };
      }>("SELECT reason, summary FROM voice.handoff WHERE handoff_id = $1", [
        recoveryHo.handoffId,
      ]);
      expect(hoBRow.rows[0]?.reason).toBe("system_recovery:provider_ws_drop");
      expect(hoBRow.rows[0]?.summary?.initiatedBy).toBeUndefined();
      expect(hoBRow.rows[0]?.summary?.unknownReceipt?.commandId).toBe(
        acceptedB.commandId,
      );

      // Converging the single pending command produces exactly 1 order and 1 receipt (zero duplicates).
      const execB = await cmdB.runner.execute(acceptedB.commandId);
      const execBReplay = await cmdB.runner.execute(acceptedB.commandId);
      expect(execBReplay.orderId).toBe(execB.orderId);

      const bCounts = await h.pool.query<{ orders: number; receipts: number }>(
        `SELECT
           (SELECT count(*)::int FROM ops.phase1_owned_orders WHERE call_id = $1) AS orders,
           (SELECT count(*)::int FROM voice.command_receipt WHERE call_id = $1) AS receipts`,
        [sessionB.callId],
      );
      expect(bCounts.rows[0]).toEqual({ orders: 1, receipts: 1 });

      recordCase("VA-H12", {
        pendingHandoffId: String(hoA.data.handoff_ref),
        systemRecoveryHandoffId: recoveryHo.handoffId,
        systemRecoveryReason: hoBRow.rows[0]?.reason,
        singleOrderCounts: bCounts.rows[0],
      });
    });

    it("VA-R06: provider reconnect restores authoritative snapshot & completed receipt on same voiceSessionId, rejects expired gen-1 proposal, and commits revalidated gen-2 work without duplicating Task 1", async () => {
      const session = await h.seedSession({ callerPhone: "0900000116" });

      // Task 1: committed order under providerConnectionGeneration=1.
      const task1 = await h.prepareFormalBookingCommand(session, {
        taskRef: "task_r06_1",
        operationRef: "op_r06_1",
      });
      const accepted1 = await task1.accept();
      const executed1 = await task1.runner.execute(accepted1.commandId);
      const order1Id = executed1.orderId!;

      const taskRef = "task_r06_2";
      const operationRef = "op_r06_2";
      const task2Intent = await h.bookingRepo.createOrGetTaskIntent({
        voiceSessionId: session.voiceSessionId,
        taskRef,
        operationRef,
        action: "create_owned_order",
        effect: "create_booking",
        targetResourceType: "order",
      });
      const createTask2Proposal = async (proposalVersion: 1 | 2) => {
        const {
          bookingQualification: q,
          bookingRequirements: r,
          scopeOwner,
        } = buildW7BookingSnapshot(session);
        const locationEvidenceRefs = await Promise.all(
          (["pickup", "dropoff"] as const).map(async (field) => {
            const location = q[field];
            const locationRef = `loc_r06_${field}_${randomUUID()}`;
            const evidence = await h.bookingRepo.upsertLocationTask({
              locationTaskRef: `loctask_r06_${field}_${session.voiceSessionId}`,
              voiceSessionId: session.voiceSessionId,
              taskRef,
              field,
              resolutionState: "operationally_validated",
              currentClues: [],
              rejectedCandidateRefs: [],
              candidates: [],
              selectedCandidateRef: location.selectedCandidateId,
              locationRef,
              locationKind: "street_address",
              resolvedLocation: { ...location },
              pickupPlan: null,
              operationalStatus: "eligible",
              expiresAt: location.validUntil,
            });
            expect(evidence).toMatchObject({
              resolutionVersion: proposalVersion,
              locationRef,
              operationalStatus: "eligible",
            });
            return locationRef;
          }),
        );
        const payload = {
          taskRef,
          qualificationScope: {
            resourceScopeId: q.resourceScopeId,
            scopeVersion: q.scopeVersion,
          },
          scopeOwner,
          pickupLocation: q.pickup,
          dropoffLocation: q.dropoff,
          timing: { mode: q.timingMode },
          passengerCount: r.passengerCount,
          luggageCount: r.luggageCount,
          luggageSize: r.luggageSize,
          requiredCapabilities: r.requiredCapabilities,
          productPreference: q.runtimeProfileCode,
          passengerInstructions: null,
          // As prepare_booking stores it for an immediate ride by the meter.
          fareBasis: {
            defaultBillingMode: "meter",
            meterRequired: true,
            fixedFareAllowed: false,
            allowedLicenseTypes: ["multi_purpose_taxi", "taxi"],
            priced: false,
          },
        };
        return h.bookingRepo.createProposal({
          proposalRef: `prop_r06_v${proposalVersion}_${randomUUID()}`,
          voiceSessionId: session.voiceSessionId,
          intentId: task2Intent.intentId,
          taskRef,
          operationRef,
          proposalVersion,
          effect: "create_booking",
          resourceRefs: [],
          payload,
          payloadHash: computePayloadHash(payload),
          resourceVersions: {},
          policyVersion: `scope-v${q.scopeVersion}`,
          locationEvidenceRefs,
          authoritativeReadback: `請確認第二筆叫車：${q.pickup.address.address}至${q.dropoff.address.address}，預估費率依跳表計費。`,
          readbackVersion: `v${proposalVersion}`,
          confirmationPurpose: "create_booking",
          expiresAt: new Date(Date.now() + 180_000).toISOString(),
        });
      };
      const propV1 = await createTask2Proposal(1);

      const presentedV1 =
        await h.confirmationService.presentProposalConfirmation({
          voiceSessionId: session.voiceSessionId,
          proposalRef: propV1.proposalRef,
          trustedContext: h.makeTrustedContext(session, {
            providerConnectionGeneration: 1,
          }),
        });
      expect(presentedV1.ok).toBe(true);
      if (!presentedV1.ok) throw new Error("expected present V1 ok");
      expect(
        await h.confirmationService.markProposalReadbackCompleted({
          voiceSessionId: session.voiceSessionId,
          confirmationId: presentedV1.confirmationId,
          playbackSequence: 10,
          playbackGeneration: 1,
        }),
      ).toBe(true);

      // Persist encrypted authoritative dialogue snapshot before WS drop.
      const loadedBeforeDrop = await h.sessionRepo.findSessionById(
        session.voiceSessionId,
      );
      await h.sessionService.persistDialogueSnapshot({
        voiceSessionId: session.voiceSessionId,
        expectedSessionVersion: loadedBeforeDrop!.sessionVersion,
        expectedResourceScopeId: session.scopeId,
        expectedRouteProfileVersion: 1,
        expectedLeaseEpoch: loadedBeforeDrop!.leaseEpoch,
        inputEpoch: loadedBeforeDrop!.inputEpoch,
        mediaEpoch: 0,
        turnId: "turn-r06-before-drop",
        content: h.makeDialogueSnapshot({
          activeTaskRef: "task_r06_2",
          tasks: [
            {
              taskRef: "task_r06_1",
              kind: "booking",
              status: "succeeded",
              operationRef: "op_r06_1",
              resourceRefs: [order1Id],
            },
            {
              taskRef: "task_r06_2",
              kind: "booking",
              status: "awaiting_confirmation",
              activeProposalRef: propV1.proposalRef,
              operationRef: "op_r06_2",
            },
          ],
        }),
      });

      // Move only the deadline after arming. The real confirmation service
      // must detect expiry and write the status, even on a slow hosted runner.
      const elapsed = await h.pool.query(
        `UPDATE voice.proposal SET expires_at = clock_timestamp() - interval '1 minute'
         WHERE proposal_id = $1 AND voice_session_id = $2 AND status = 'awaiting_confirmation'`,
        [propV1.proposalId, session.voiceSessionId],
      );
      expect(elapsed.rowCount).toBe(1);

      // Reconnect under providerConnectionGeneration=2 on the SAME voiceSessionId.
      const restored = await h.sessionService.getDialogueSnapshotRestoration(
        session.voiceSessionId,
      );
      expect(restored.snapshot).not.toBeNull();
      expect(restored.snapshot?.content.activeTaskRef).toBe("task_r06_2");
      expect(restored.snapshot?.content.tasks).toHaveLength(2);
      expect(restored.snapshot?.content.tasks?.[0]?.resourceRefs).toEqual([
        order1Id,
      ]);

      // Existing Task 1 receipt & order are immediately visible via formal tools (no second world).
      const gwGen2 = h.createGatewayForSession(session, { leaseEpoch: 1 });
      const op1AfterReconnect = await gwGen2.executeToolCall({
        toolCall: {
          name: "get_operation_status",
          args: { operation_ref: "op_r06_1" },
        },
        trustedContext: h.makeTrustedContext(session, {
          providerConnectionGeneration: 2,
        }),
      });
      expect(op1AfterReconnect.outcome).toBe("ok");
      expect(op1AfterReconnect.data.status).toBe("succeeded");
      expect(op1AfterReconnect.data.resource_ref).toBe(order1Id);

      // Expired gen-1 proposal MUST be rejected with PROPOSAL_EXPIRED on reconnect.
      const expiredAttempt =
        await h.confirmationService.respondToProposalConfirmation({
          voiceSessionId: session.voiceSessionId,
          proposalRef: propV1.proposalRef,
          decision: "confirm",
          trustedContext: h.makeTrustedContext(session, {
            providerConnectionGeneration: 2,
            sourceUtteranceRefs: ["utt_r06_stale_confirm"],
          }),
        });
      expect(expiredAttempt).toMatchObject({
        ok: false,
        errorCode: "PROPOSAL_EXPIRED",
      });

      const propV1Row = await h.pool.query<{ status: string }>(
        "SELECT status FROM voice.proposal WHERE proposal_ref = $1",
        [propV1.proposalRef],
      );
      expect(propV1Row.rows[0]?.status).toBe("expired");

      // Replace the synthetic location evidence for the same task before
      // arming proposal version 2 under provider generation 2.
      const propV2 = await createTask2Proposal(2);
      expect(propV2.locationEvidenceRefs).not.toEqual(
        propV1.locationEvidenceRefs,
      );
      const presentedV2 =
        await h.confirmationService.presentProposalConfirmation({
          voiceSessionId: session.voiceSessionId,
          proposalRef: propV2.proposalRef,
          trustedContext: h.makeTrustedContext(session, {
            providerConnectionGeneration: 2,
          }),
        });
      expect(presentedV2.ok).toBe(true);
      if (!presentedV2.ok) throw new Error("expected present V2 ok");
      const answerV2 = await captureAnswer(
        session.voiceSessionId,
        presentedV2.confirmationId,
      );
      expect(answerV2.confirmationUtterance?.playbackGeneration).toBe(2);
      // Confirming through the gateway must execute this exact proposal,
      // not a separate legacy command that would compete for the CRM link.
      const confirmTask2 = () =>
        gwGen2.executeToolCall({
          toolCall: {
            name: "respond_to_confirmation",
            args: { proposal_ref: propV2.proposalRef, decision: "confirm" },
          },
          trustedContext: h.makeTrustedContext(session, {
            providerConnectionGeneration: 2,
            ...answerV2,
          }),
        });
      const confirmedV2 = await confirmTask2();
      expect(confirmedV2).toMatchObject({
        outcome: "ok",
        data: {
          effect: "create_booking",
          task_ref: taskRef,
          operation_ref: operationRef,
          receipt_status: "succeeded",
        },
      });
      expect(confirmedV2.data.booking_ref).toBeTruthy();
      const order2Id = String(confirmedV2.data.booking_ref);
      expect(order2Id).not.toBe(order1Id);
      const replayV2 = await confirmTask2();
      expect(replayV2.outcome).toBe("ok");
      expect(replayV2.data).toMatchObject({
        booking_ref: order2Id,
        operation_ref: operationRef,
        idempotent_replay: true,
      });

      const gen2ConfRow = await h.pool.query<{
        state: string;
        playback_generation: number;
        order_id: string;
        status: string;
      }>(
        `SELECT c.state, c.playback_generation, o.order_id, r.status
         FROM voice.confirmation c
         JOIN voice.proposal p ON p.proposal_id = c.proposal_id AND p.intent_id = c.intent_id
         JOIN voice.intent i ON i.intent_id = p.intent_id AND i.voice_session_id = c.voice_session_id
         JOIN voice.command_receipt r ON r.intent_id = i.intent_id AND r.order_id = i.bound_order_id
         JOIN ops.phase1_owned_orders o ON o.order_id = r.order_id AND o.call_id = r.call_id
         JOIN voice.call_resource_link l ON l.intent_id = i.intent_id AND l.resource_ref = r.order_id
           AND l.voice_session_id = i.voice_session_id AND l.resource_type = 'order'
         WHERE c.confirmation_id = $1 AND c.voice_session_id = $2
           AND p.proposal_id = $3 AND p.proposal_version = 2 AND p.status = 'consumed'
           AND i.intent_id = $4 AND i.task_ref = $5 AND i.operation_ref = $6
           AND o.record->>'customerConfirmationId' = c.confirmation_id::text`,
        [
          presentedV2.confirmationId,
          session.voiceSessionId,
          propV2.proposalId,
          task2Intent.intentId,
          taskRef,
          operationRef,
        ],
      );
      expect(gen2ConfRow.rows).toEqual([
        {
          state: "consumed",
          playback_generation: 2,
          order_id: order2Id,
          status: "succeeded",
        },
      ]);

      const orderRows = await h.pool.query<{
        order_id: string;
        intent_id: string;
      }>(
        `SELECT o.order_id, r.intent_id
         FROM ops.phase1_owned_orders o
         LEFT JOIN voice.command_receipt r ON r.order_id = o.order_id AND r.call_id = o.call_id
         WHERE o.call_id = $1 ORDER BY o.created_at ASC, o.order_id ASC`,
        [session.callId],
      );
      expect(orderRows.rows).toHaveLength(2);
      expect(orderRows.rows).toEqual(
        expect.arrayContaining([
          { order_id: order1Id, intent_id: task1.intentId },
          { order_id: order2Id, intent_id: task2Intent.intentId },
        ]),
      );
      const crm = await h.pool.query<{ linked_order_id: string }>(
        "SELECT linked_order_id FROM crm.phase1_call_sessions WHERE call_id = $1",
        [session.callId],
      );
      expect(crm.rows).toEqual([{ linked_order_id: order1Id }]);

      recordCase("VA-R06", {
        restoredTaskCount: restored.snapshot?.content.tasks?.length,
        expiredProposalStatus: propV1Row.rows[0]?.status,
        gen2PlaybackGeneration: gen2ConfRow.rows[0]?.playback_generation,
        gen2Receipt: gen2ConfRow.rows[0],
        originalCrmOrder: crm.rows[0]?.linked_order_id,
        finalOrderIds: orderRows.rows.map((r) => r.order_id),
      });
    });

    it("VA-R09: caller hangup closes session and enqueues finalize_recording while durable accepted operation converges to terminal receipt and tracking work items", async () => {
      const session = await h.seedSession({ callerPhone: "0900000119" });

      // Step 1: booking command is durable accepted (pending receipt) BEFORE caller hangs up.
      const cmd = await h.prepareFormalBookingCommand(session, {
        taskRef: "task_r09_01",
        operationRef: "op_r09_01",
      });
      const accepted = await cmd.accept();
      expect(accepted.status).toBe("pending");

      // Step 2: caller hangs up (SIP BYE) -> closeSessionWithFinalizeRecording closes session & enqueues finalize_recording.
      const checkpoint = await h.bookingRepo.findRecordingCheckpointById(
        cmd.checkpointId,
      );
      expect(checkpoint?.callId).toBe(session.callId);
      expect(checkpoint?.recordingId).toBeTruthy();
      const recordingId = checkpoint!.recordingId!;
      const loadedBeforeClose = await h.sessionRepo.findSessionById(
        session.voiceSessionId,
      );
      const closed = await h.sessionService.closeSessionWithFinalizeRecording({
        voiceSessionId: session.voiceSessionId,
        expectedSessionVersion: loadedBeforeClose!.sessionVersion,
        expectedLeaseEpoch: loadedBeforeClose!.leaseEpoch,
        recordingId,
        closeEvent: {
          eventType: "call.ended",
          source: "media_worker",
          payload: { reason: "caller_sip_bye" },
        },
      });
      expect(closed.session.dialogState).toBe("closed");
      expect(closed.session.mediaState).toBe("ended");
      expect(closed.workItemEnqueued).toBe(true);

      // Idempotent replay of closeSessionWithFinalizeRecording must not duplicate finalize_recording.
      const closedReplay =
        await h.sessionService.closeSessionWithFinalizeRecording({
          voiceSessionId: session.voiceSessionId,
          expectedSessionVersion: loadedBeforeClose!.sessionVersion,
          expectedLeaseEpoch: loadedBeforeClose!.leaseEpoch,
          recordingId,
          closeEvent: {
            eventType: "call.ended",
            source: "media_worker",
            payload: { reason: "caller_sip_bye" },
          },
        });
      expect(closedReplay.deduped).toBe(true);

      // Negative guard: hangup MUST NOT roll back or cancel the already-accepted command receipt.
      const receiptAfterHangup = await h.pool.query<{ status: string }>(
        "SELECT status FROM voice.command_receipt WHERE command_id = $1",
        [accepted.commandId],
      );
      expect(receiptAfterHangup.rows[0]?.status).toBe("pending");

      // Step 3: backend convergence executes the accepted command AFTER session is closed.
      const converged = await cmd.runner.execute(accepted.commandId);
      expect(converged.orderId).toBeTruthy();

      // Independent SQL readback:
      //  - session remains cleanly closed (media_state='ended', recording_state='finalizing')
      //  - call.ended event recorded in voice.session_event
      //  - command_receipt converged to 'succeeded' with matching order_id
      //  - ops.phase1_owned_orders has exactly 1 committed order
      //  - voice.booking_audit_intent has 1 immutable audit record
      //  - voice.work_item contains finalize_recording + post-commit dispatch/notify/audit tracking items
      const sessionAfter = await h.pool.query<{
        dialog_state: string;
        media_state: string;
        recording_state: string;
      }>(
        `SELECT dialog_state, media_state, recording_state
         FROM voice.session WHERE voice_session_id = $1`,
        [session.voiceSessionId],
      );
      expect(sessionAfter.rows[0]).toEqual({
        dialog_state: "closed",
        media_state: "ended",
        recording_state: "finalizing",
      });

      const receiptAfter = await h.pool.query<{
        status: string;
        order_id: string;
      }>(
        "SELECT status, order_id FROM voice.command_receipt WHERE command_id = $1",
        [accepted.commandId],
      );
      expect(receiptAfter.rows[0]).toEqual({
        status: "succeeded",
        order_id: converged.orderId,
      });

      const tracking = await h.pool.query<{
        close_events: number;
        orders: number;
        audit_intents: number;
      }>(
        `SELECT
           (SELECT count(*)::int FROM voice.session_event WHERE voice_session_id = $1
              AND event_type = 'call.ended' AND payload->>'reason' = 'caller_sip_bye') AS close_events,
           (SELECT count(*)::int FROM ops.phase1_owned_orders WHERE call_id = $2) AS orders,
           (SELECT count(*)::int FROM voice.booking_audit_intent
              WHERE command_id = $3 AND order_id = $4) AS audit_intents`,
        [
          session.voiceSessionId,
          session.callId,
          accepted.commandId,
          converged.orderId,
        ],
      );
      expect(tracking.rows[0]).toEqual({
        close_events: 1,
        orders: 1,
        audit_intents: 1,
      });

      const workItems = await h.pool.query<{
        work_type: string;
        payload_ref: string | null;
      }>(
        "SELECT work_type, payload_ref FROM voice.work_item WHERE voice_session_id = $1 ORDER BY work_type ASC",
        [session.voiceSessionId],
      );
      const workTypes = workItems.rows.map((r) => r.work_type);
      expect(workTypes).toContain("finalize_recording");
      expect(workTypes).toContain("request_dispatch");
      expect(workTypes).toContain("notify_booking_result");
      expect(workTypes).toContain("publish_booking_audit");
      expect(workTypes.filter((w) => w === "finalize_recording")).toHaveLength(
        1,
      );
      const finalize = workItems.rows.find(
        (item) => item.work_type === "finalize_recording",
      );
      expect(JSON.parse(finalize!.payload_ref!)).toMatchObject({
        voiceSessionId: session.voiceSessionId,
        callId: session.callId,
        recordingId,
      });

      const opReceipt = await h.bookingRepo.findOperationReceiptByExecutionRef(
        session.voiceSessionId,
        cmd.operationRef,
      );
      expect(opReceipt?.state).toBe("succeeded");
      expect(opReceipt?.resourceRef).toBe(converged.orderId);

      recordCase("VA-R09", {
        commandId: accepted.commandId,
        convergedOrderId: converged.orderId,
        sessionStateAfter: sessionAfter.rows[0],
        tracking: tracking.rows[0],
        workTypes,
      });
    });

    // DEV-FIX-2D75E0D230DB1B1A, for VCS-JOURNEYQA-001. The PBX's own check
    // that the channel is gone runs in the gateway and is covered by
    // `tests/unit/voice-handoff-wait-hangup-20261224`.
    describe("a PBX caller hangs up before or while waiting for a human", () => {
      const seedCaller = async (callerPhone: string) => {
        const session = await h.seedSession({
          callerPhone,
          withCarrierLeg: true,
        });
        const leg = await h.pool.query<{ leg_id: string }>(
          "SELECT leg_id FROM voice.call_leg WHERE voice_session_id = $1",
          [session.voiceSessionId],
        );
        return {
          session,
          hangup: {
            voiceSessionId: session.voiceSessionId,
            resourceScopeId: session.scopeId,
            routeProfileVersion: 1,
            leaseEpoch: 1,
            carrierChannelId: session.providerCallId,
            carrierLegId: leg.rows[0]!.leg_id,
            occurredAt: new Date(Date.now() + 1_000).toISOString(),
          },
          requestHuman: () =>
            h.handoffService.enqueueWaitingHandoff({
              voiceSessionId: session.voiceSessionId,
              initiatedBy: "customer_request",
              reasonSummary: "乘客要求真人",
              customerGoal: "找真人客服",
              expectedLeaseEpoch: 1,
            }),
        };
      };
      const saveAsConnecting = (voiceSessionId: string) =>
        h.pool.query(
          "UPDATE voice.session SET media_state = 'connecting' WHERE voice_session_id = $1",
          [voiceSessionId],
        );
      const readBack = async (voiceSessionId: string) =>
        (
          await h.pool.query<Record<string, unknown>>(
            `SELECT s.dialog_state, s.media_state, s.session_version,
                    (SELECT leg.ended_at FROM voice.call_leg leg
                       WHERE leg.voice_session_id = s.voice_session_id) AS leg_ended_at,
                    (SELECT json_agg(json_build_array(ho.state, ho.queue_status))
                       FROM voice.handoff ho WHERE ho.voice_session_id = s.voice_session_id) AS handoffs,
                    (SELECT json_agg(json_build_array(e.source, e.leg_id, e.payload))
                       FROM voice.session_event e WHERE e.voice_session_id = s.voice_session_id
                         AND e.event_type = 'call.ended') AS close_events,
                    (SELECT count(*)::int FROM voice.work_item w WHERE w.voice_session_id = s.voice_session_id
                       AND w.work_type = 'finalize_recording') AS finalize_items
             FROM voice.session s WHERE s.voice_session_id = $1`,
            [voiceSessionId],
          )
        ).rows[0]!;
      type Hangup = Awaited<ReturnType<typeof seedCaller>>["hangup"];
      const expectClosed = async (
        hangup: Hangup,
        left: Record<string, unknown> = {
          handoffs: [["abandoned", "caller_dropped"]],
          finalize_items: 1,
        },
      ) => {
        const row = await readBack(hangup.voiceSessionId);
        const { carrierChannelId, carrierLegId, occurredAt } = hangup;
        expect(row).toMatchObject({
          dialog_state: "closed",
          media_state: "ended",
          leg_ended_at: new Date(occurredAt),
          close_events: [
            ["pbx_handoff", carrierLegId, { carrierChannelId, carrierLegId }],
          ],
          ...left,
        });
        return row;
      };
      /** Nobody was queued: the recorder starts the finalization itself. */
      const expectClosedAlone = (hangup: Hangup) =>
        expectClosed(hangup, { handoffs: null, finalize_items: 0 });

      it("leaves the queue and closes once, and keeps the accepted order and callback", async () => {
        const { session, hangup, requestHuman } =
          await seedCaller("0900000401");
        const { voiceSessionId } = session;
        const consentRef = `consent-${voiceSessionId}`;
        const contacts = await h.contactService.initializeContacts({
          voiceSessionId,
          callerPhone: session.callerPhone,
          callbackRecipientRole: "custom",
          customCallbackRecipient: { name: "聯絡人", phone: "0900000402" },
          consentRef,
        });
        const callback = await h.callbackService.createCallbackDurable({
          voiceSessionId,
          resourceScopeId: session.scopeId,
          contactRevisionNumber: contacts.latestRevisionNumber,
          consentRef,
        });
        const booking = await h.prepareFormalBookingCommand(session);
        const accepted = await booking.accept();
        expect(accepted.status).toBe("pending");
        // As admission saves the call. The request marks the media active.
        await saveAsConnecting(voiceSessionId);
        await requestHuman();
        expect(await readBack(voiceSessionId)).toMatchObject({
          dialog_state: "handoff_wait",
          media_state: "active",
          leg_ended_at: null,
          handoffs: [["queued", "queued"]],
          close_events: null,
        });

        const acceptedWork = async () =>
          (
            await h.pool.query<{ receipt: unknown; callback: unknown }>(
              `SELECT (SELECT to_jsonb(r) FROM voice.command_receipt r WHERE r.command_id = $1) AS receipt,
                      (SELECT to_jsonb(c) FROM voice.callback_task c WHERE c.task_id = $2) AS callback`,
              [accepted.commandId, callback.task.taskId],
            )
          ).rows[0]!;
        const before = await acceptedWork();
        expect(before).toMatchObject({
          receipt: { status: "pending" },
          callback: { status: "pending" },
        });

        await expect(
          h.handoffService.closePbxHandoffCarrier(hangup),
        ).resolves.toEqual({ sessionClosed: true });
        const closed = await expectClosed(hangup);
        expect(await acceptedWork()).toEqual(before);

        // The same hangup again changes nothing.
        await expect(
          h.handoffService.closePbxHandoffCarrier(hangup),
        ).resolves.toEqual({ sessionClosed: false });
        expect(await readBack(voiceSessionId)).toEqual(closed);

        // The accepted order still completes after the call has ended.
        const executed = await booking.runner.execute(accepted.commandId);
        expect(executed.orderId).toBeTruthy();
        expect(await acceptedWork()).toMatchObject({
          receipt: { status: "succeeded", order_id: executed.orderId },
          callback: { status: "pending" },
        });
      });

      it("refuses a tool call or a key press that arrives after the hangup was handled", async () => {
        for (const [phone, byKeyPress] of [
          ["0900000403", false],
          ["0900000404", true],
        ] as const) {
          const { session, hangup, requestHuman } = await seedCaller(phone);
          const { voiceSessionId } = session;
          await saveAsConnecting(voiceSessionId);
          const before = await readBack(voiceSessionId);

          await expect(
            h.handoffService.closePbxHandoffCarrier(hangup),
          ).resolves.toEqual({ sessionClosed: true });
          const closed = await expectClosedAlone(hangup);
          await expect(
            h.handoffService.closePbxHandoffCarrier({
              ...hangup,
              occurredAt: new Date(Date.now() + 60_000).toISOString(),
            }),
          ).resolves.toEqual({ sessionClosed: false });
          expect(await readBack(voiceSessionId)).toEqual(closed);

          await expect(
            byKeyPress
              ? h.handoffService.initiateHandoff({
                  voiceSessionId,
                  expectedSessionVersion: Number(before.session_version),
                  expectedLeaseEpoch: 1,
                  reason: "customer_requested",
                })
              : requestHuman(),
          ).rejects.toMatchObject({ code: "VOICE_SESSION_NOT_FOUND" });
          expect(await readBack(voiceSessionId)).toEqual(closed);
          expect(
            (await h.handoffQueueService.listQueuedItems()).map(
              (item) => item.voiceSessionId,
            ),
          ).not.toContain(voiceSessionId);
        }
      });

      it.each([
        ["hangup", "0900000405"],
        ["request", "0900000406"],
      ] as const)(
        "closes the call when both wait for the session row and the %s gets it first",
        async (first, phone) => {
          const { session, hangup, requestHuman } = await seedCaller(phone);
          const holder = await h.pool.connect();
          const waiting = (count: number) =>
            expect
              .poll(
                async () =>
                  (
                    await h.pool.query<{ waiting: number }>(
                      `SELECT count(*)::int AS waiting FROM pg_stat_activity
                       WHERE datname = current_database() AND wait_event_type = 'Lock'`,
                    )
                  ).rows[0]?.waiting,
                { interval: 20, timeout: 2_000 },
              )
              .toBe(count);
          const start = {
            hangup: () => h.handoffService.closePbxHandoffCarrier(hangup),
            request: requestHuman,
          };
          const second = first === "hangup" ? "request" : "hangup";
          const running = new Map<string, Promise<unknown>>();
          const run = (side: "hangup" | "request") => {
            const work: Promise<unknown> = start[side]();
            work.catch(() => undefined);
            running.set(side, work);
          };
          try {
            await holder.query("BEGIN");
            await holder.query(
              "SELECT 1 FROM voice.session WHERE voice_session_id = $1 FOR UPDATE",
              [session.voiceSessionId],
            );
            run(first);
            await waiting(1);
            run(second);
            await waiting(2);
          } finally {
            await holder.query("ROLLBACK");
            holder.release();
          }
          const [hungUp, requested] = await Promise.allSettled([
            running.get("hangup"),
            running.get("request"),
          ]);
          expect(hungUp).toEqual({
            status: "fulfilled",
            value: { sessionClosed: true },
          });
          if (first === "request") {
            expect(requested.status).toBe("fulfilled");
            await expectClosed(hangup);
          } else {
            expect(requested).toMatchObject({
              status: "rejected",
              reason: { code: "VOICE_SESSION_NOT_FOUND" },
            });
            await expectClosedAlone(hangup);
          }
        },
      );

      it("refuses other legs, leases and scopes, and closes a wait saved as connecting before #4418", async () => {
        const { session, hangup, requestHuman } =
          await seedCaller("0900000407");
        const { voiceSessionId } = session;
        const refuseMismatches = async () => {
          const before = await readBack(voiceSessionId);
          for (const mismatch of [
            { carrierLegId: randomUUID() },
            { carrierChannelId: `${session.providerCallId}-other` },
            { leaseEpoch: 0 },
            { leaseEpoch: 2 },
            { resourceScopeId: randomUUID() },
            { routeProfileVersion: 2 },
          ])
            await expect(
              h.handoffService.closePbxHandoffCarrier({
                ...hangup,
                ...mismatch,
              }),
              JSON.stringify(mismatch),
            ).rejects.toMatchObject({ code: "VOICE_SESSION_NOT_OWNER" });
          expect(await readBack(voiceSessionId)).toEqual(before);
        };
        await refuseMismatches();
        await requestHuman();
        await refuseMismatches();
        await saveAsConnecting(voiceSessionId);
        await refuseMismatches();

        await expect(
          h.handoffService.closePbxHandoffCarrier(hangup),
        ).resolves.toEqual({ sessionClosed: true });
        await expectClosed(hangup);
      });
    });
  },
);
