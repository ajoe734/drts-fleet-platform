import { randomUUID } from "node:crypto";
import type { VoiceRecordingContinuationEvent } from "@drts/contracts";
import type { Pool } from "pg";
import { expect } from "vitest";
import { DatabaseService } from "../../../../apps/api/src/common/db";
import { AuditNotificationService } from "../../../../apps/api/src/modules/audit-notification/audit-notification.service";
import { VoiceHandoffQueueRepository } from "../../../../apps/api/src/modules/callcenter/voice-handoff-queue.repository";
import { VoiceHandoffQueueService } from "../../../../apps/api/src/modules/callcenter/voice-handoff-queue.service";
import { OwnedMobilityRepository } from "../../../../apps/api/src/modules/owned-mobility/owned-mobility.repository";
import { ServiceAreaService } from "../../../../apps/api/src/modules/service-area/service-area.service";
import { ServiceProductService } from "../../../../apps/api/src/modules/service-product/service-product.service";
import { VoiceBookingCommandService } from "../../../../apps/api/src/modules/voice-booking/voice-booking-command.service";
import { VoiceBookingRepository } from "../../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import { VoiceCheckpointRepository } from "../../../../apps/api/src/modules/voice-booking/voice-checkpoint.repository";
import {
  VOICE_DISPATCH_WAITING_FOR_RECORDING_ERROR_PREFIX,
  VoiceCommandRunnerService,
} from "../../../../apps/api/src/modules/voice-booking/voice-command-runner.service";
import { VoiceEvidenceService } from "../../../../apps/api/src/modules/voice-booking/voice-evidence.service";
import { VoiceHandoffService } from "../../../../apps/api/src/modules/voice-booking/voice-handoff.service";
import { VoiceSessionRepository } from "../../../../apps/api/src/modules/voice-booking/voice-session.repository";
import { VoiceSessionService } from "../../../../apps/api/src/modules/voice-booking/voice-session.service";
import type { VoiceAudioDatabaseRun } from "./postgres-run";
import { bindVoiceAudioReadback } from "./readback";
import type { VoiceAudioFixture } from "./run-fixture";

type Close = NonNullable<
  Parameters<
    ReturnType<typeof bindVoiceAudioReadback>["createdBooking"]
  >[0]["close"]
>;

// Offline only. Extend the booking PG client with rows written by the real
// session service, continuation repository and runner. The recorder supplies
// synthetic evidence. No service or database is started.
export function recordingFixture(
  fixture: VoiceAudioFixture,
  {
    row,
    close,
    query: bookingQuery,
    order,
  }: {
    row: { voice_session_id: string; call_id: string };
    close: Close;
    query: (sql: string, args: unknown[]) => Promise<unknown>;
    order: {
      orderId: string;
      aggregateVersion: number;
      recordingId: string | null;
    };
  },
) {
  const sid = row.voice_session_id;
  const scope = {
    brandId: fixture.brandId,
    callId: row.call_id,
    recordingId: close.recordingId,
    legId: close.pbxCarrierLegId,
  };
  const session = {
    ...row,
    dialog_state: "collecting",
    control_owner: "ai",
    lease_epoch: 1,
    session_version: 4,
    media_state: "active",
    input_epoch: 0,
    last_applied_control_sequence: 0,
    recording_state: order.recordingId ? "finalized" : "capturing",
    provider_call_id: randomUUID(),
  };
  const proof = {
    carrierChannelId: session.provider_call_id,
    agentChannelId: randomUUID(),
    relayChannelId: randomUUID(),
    bridgeId: randomUUID(),
    endpointName: fixture.agentEndpoint,
  };
  const handoff = {
    ...row,
    handoff_id: randomUUID(),
    target_kind: "human_queue",
    target: fixture.handoffQueueTarget,
    agent_id: fixture.agentId,
    state: "active",
    queue_status: "connected",
    handoff_status: "connected",
    media_ack_at: new Date(close.closeEvent.occurredAt),
    media_ack_version: 1,
    rebound_lease_epoch: 2,
    enqueued_at: new Date(close.closeEvent.occurredAt),
    priority: "normal",
    bridge_attempts: 1,
    redispatch_count: 0,
    summary: { pbxBridge: proof },
  };
  const events: { occurred_at: Date }[] = [];
  const jobs: {
    work_id: string;
    work_type: string;
    order_id?: string | null;
    dedupe_key: string;
    payload_ref: string;
    status: string;
    attempt: number;
    lease_epoch: number;
    run_after?: Date;
    last_error?: string | null;
  }[] = [];
  const journal: { payload: VoiceRecordingContinuationEvent }[] = [];
  const audits: unknown[] = [];
  const call = {
    callId: scope.callId,
    recordingId: order.recordingId,
    recordingState: order.recordingId ? "bound" : "pending",
  };
  const patches: unknown[] = [];
  const rows = (...values: unknown[]) => ({
    rows: structuredClone(values),
    rowCount: values.length,
  });
  async function query(text: string, p: unknown[] = []) {
    const sql = text.trim().replace(/\s+/g, " ");
    if (sql.startsWith("SET LOCAL")) return rows();
    if (
      sql.startsWith("SELECT * FROM voice.session ") ||
      sql.startsWith("SELECT voice_session_id FROM voice.session ")
    )
      return rows(session);
    if (sql.startsWith("SELECT s.call_id, scope.brand_id")) {
      expect(p).toEqual([sid]);
      return rows({
        ...row,
        brand_id: scope.brandId,
        bound_order_id: order.orderId,
      });
    }
    if (sql.startsWith("SELECT * FROM voice.handoff")) {
      if (sql.includes("WHERE voice_session_id")) {
        expect(p).toEqual([sid]);
        return handoff.state === "active" ? rows(handoff) : rows();
      }
      expect(p[0]).toBe(handoff.handoff_id);
      return rows(handoff);
    }
    if (sql.startsWith("UPDATE voice.handoff SET")) {
      expect(p[0]).toBe(handoff.handoff_id);
      Object.assign(handoff, {
        state: p[1],
        queue_status: p[2],
        handoff_status: p[9],
      });
      return rows(handoff);
    }
    if (sql.startsWith("SELECT leg_id FROM voice.call_leg")) {
      expect(p).toEqual([
        sid,
        fixture.providerAccountId,
        proof.carrierChannelId,
      ]);
      return rows({ leg_id: scope.legId });
    }
    if (sql.startsWith("SELECT se.media_epoch")) return rows();
    if (sql.startsWith("UPDATE voice.call_leg")) {
      expect(p.slice(0, 4)).toEqual([
        scope.legId,
        sid,
        fixture.providerAccountId,
        session.provider_call_id,
      ]);
      return rows({ leg_id: p[0] });
    }
    if (sql.startsWith("INSERT INTO voice.session_event")) {
      const event = {
        event_id: randomUUID(),
        leg_id: p[1],
        source: p[2],
        provider_account_id: p[3],
        source_event_id: p[4],
        occurred_at: new Date(String(p[5])),
        sequence: String(p[6]),
        event_type: p[10],
        payload: p[11],
      };
      events.push(event);
      return rows();
    }
    if (sql.includes("FROM voice.session_event ")) return rows(...events);
    if (sql.startsWith("UPDATE voice.session SET dialog_state")) {
      expect(p[1]).toEqual(session.session_version);
      Object.assign(session, {
        dialog_state: p[2],
        media_state: p[3],
        recording_state: p[7],
        last_applied_control_sequence: p[13],
      });
      session.session_version++;
      return rows(session);
    }
    if (sql.startsWith("INSERT INTO voice.work_item")) {
      expect(sql).toContain("ON CONFLICT (dedupe_key) DO NOTHING");
      if (!jobs.some((job) => job.dedupe_key === p[1])) {
        const job = {
          work_id: randomUUID(),
          voice_session_id: p[0],
          work_type: "finalize_recording",
          dedupe_key: String(p[1]),
          payload_ref: String(p[2]),
          status: "pending",
          attempt: 0,
          lease_epoch: 0,
        };
        jobs.push(job);
      }
      return rows();
    }
    if (sql.includes("FROM voice.work_item WHERE dedupe_key"))
      return rows(...jobs.filter((job) => job.dedupe_key === p[0]));
    if (sql.includes("work_type = 'finalize_recording'"))
      return rows(
        ...jobs.filter((job) => job.work_type === "finalize_recording"),
      );
    if (sql.startsWith("INSERT INTO voice.recording_continuation_event")) {
      journal.push({ payload: JSON.parse(String(p[5])) });
      return rows(journal.at(-1));
    }
    if (
      sql.startsWith("SELECT payload FROM voice.recording_continuation_event")
    ) {
      expect(p).toEqual([sid]);
      return rows(...journal);
    }
    const job = jobs[0];
    if (sql.startsWith("WITH candidate AS") && job) {
      expect(job.status).toBe("pending");
      Object.assign(job, { status: "leased", attempt: 1, lease_epoch: 1 });
      return rows(job);
    }
    if (sql.includes("to_regclass")) return rows({ exists: true });
    if (
      sql.startsWith("INSERT INTO voice.phase1_work_item_attempt_audits") &&
      job
    ) {
      if (sql.includes("'terminal', 'completed'")) {
        expect(p).toEqual([job.work_id, job.attempt, job.lease_epoch]);
        audits.push({
          attempt_audit_id: randomUUID(),
          work_id: p[0],
          attempt_no: p[1],
          lease_epoch: p[2],
        });
      }
      return rows();
    }
    if (sql.includes("FROM voice.phase1_work_item_attempt_audits"))
      return rows(...audits);
    if (
      sql.startsWith("UPDATE voice.work_item SET status = 'completed'") &&
      job
    ) {
      expect(p).toEqual([job.work_id, job.lease_epoch]);
      expect(job.status).toBe("leased");
      job.status = "completed";
      return rows(job);
    }
    if (
      sql.startsWith(
        "SELECT record FROM crm.phase1_call_sessions WHERE call_id = $1",
      )
    ) {
      expect(p).toEqual([scope.callId]);
      return rows({ record: call });
    }
    if (sql.startsWith("UPDATE crm.phase1_call_sessions c")) {
      expect(p).toEqual([scope.callId, sid, scope.legId]);
      return rows();
    }
    if (sql.startsWith("UPDATE crm.phase1_call_sessions")) {
      Object.assign(call, JSON.parse(String(p[1])));
      return rows();
    }
    if (
      sql.startsWith("UPDATE voice.session SET recording_state = 'finalized'")
    ) {
      expect(p).toEqual([sid]);
      expect(sql).toContain("session_version = session_version + 1");
      session.recording_state = "finalized";
      session.session_version++;
      return rows();
    }
    if (
      sql.startsWith(
        "SELECT record, aggregate_version FROM ops.phase1_owned_orders",
      )
    ) {
      expect(p.slice(0, 2)).toEqual([order.orderId, scope.callId]);
      return rows({ record: order, aggregate_version: order.aggregateVersion });
    }
    if (sql.startsWith("UPDATE ops.phase1_owned_orders")) {
      expect(p[0]).toBe(order.orderId);
      const patch = JSON.parse(String(p[1]));
      patches.push(patch);
      Object.assign(order, patch);
      return rows();
    }
    if (
      sql.startsWith("UPDATE voice.work_item w SET run_after = now(),") &&
      sql.includes("WHEN w.last_error LIKE $2 THEN NULL") &&
      sql.includes("FROM voice.command_receipt r") &&
      sql.includes("WHERE w.command_id = r.command_id") &&
      sql.includes("AND r.order_id = $1") &&
      sql.includes("AND w.work_type = 'request_dispatch'") &&
      sql.includes("AND w.status = 'pending'")
    ) {
      expect(p).toEqual([
        order.orderId,
        `${VOICE_DISPATCH_WAITING_FOR_RECORDING_ERROR_PREFIX}%`,
      ]);
      const prefix = String(p[1]).replace(/%$/, "");
      let woken = 0;
      for (const item of jobs) {
        if (
          item.work_type === "request_dispatch" &&
          item.status === "pending" &&
          item.order_id === p[0]
        ) {
          item.run_after = new Date();
          if (item.last_error?.startsWith(prefix)) {
            item.last_error = null;
          }
          woken++;
        }
      }
      return { rows: [], rowCount: woken };
    }
    return bookingQuery(text, p);
  }
  const db = new DatabaseService({
    query,
    connect: async () => ({ query, release() {} }),
  } as unknown as Pool);
  const voice = new VoiceBookingRepository(db);
  const sessions = new VoiceSessionRepository(db);
  const commands = new VoiceBookingCommandService(
    voice,
    new VoiceEvidenceService(new VoiceCheckpointRepository(db), voice),
    new ServiceProductService(new AuditNotificationService()),
    new ServiceAreaService(),
  );
  const coverage = {
    closedEventId: "ended",
    endedAt: close.closeEvent.occurredAt,
    endMs: 1000,
  };
  const runner = new VoiceCommandRunnerService(
    commands,
    new OwnedMobilityRepository(db),
    undefined,
    undefined,
    undefined,
    {
      async finalizeRecording(args) {
        expect(args.scope).toEqual(scope);
        return {
          scope,
          recordingId: scope.recordingId,
          verifiedAt: coverage.endedAt,
          coverage: {
            ...coverage,
            startMs: 0,
            channels: ["inbound", "outbound"],
          },
          manifestRef: {
            objectKey: "synthetic/manifest",
            objectVersion: "1",
            checksum: "a".repeat(64),
            byteLength: 64,
            durableAt: coverage.endedAt,
          },
        };
      },
    },
  );
  const reader = bindVoiceAudioReadback(
    { runId: fixture.runId, database: db } as VoiceAudioDatabaseRun,
    fixture,
  );
  const service = new VoiceSessionService(sessions);
  const transfer = new VoiceHandoffService(
    sessions,
    service,
    voice,
    new VoiceHandoffQueueService(new VoiceHandoffQueueRepository(db)),
  );
  return {
    reader,
    service,
    handoff,
    events,
    jobs,
    journal,
    patches,
    call,
    pendingBridge() {
      Object.assign(session, {
        control_owner: "coordinator",
        dialog_state: "handoff_pending",
        conversation_mode: "connecting",
        lease_epoch: 2,
      });
      Object.assign(handoff, {
        queue_status: "bridging",
        handoff_status: "connecting",
        media_ack_version: null,
        media_ack_at: null,
        summary: {},
      });
      const carrier = {
        carrierChannelId: proof.carrierChannelId,
        carrierLegId: scope.legId,
      };
      return {
        carrier,
        drop: () =>
          transfer.closePbxHandoffCarrier({
            ...carrier,
            voiceSessionId: sid,
            resourceScopeId: fixture.scopeId,
            routeProfileVersion: fixture.routeProfileVersion,
            leaseEpoch: session.lease_epoch,
            occurredAt: close.closeEvent.occurredAt,
          }),
      };
    },
    async acknowledgedBridge() {
      Object.assign(session, {
        control_owner: "human",
        dialog_state: "human_controlled",
        conversation_mode: "human",
        lease_epoch: 3,
      });
      const handoffId = handoff.handoff_id;
      const ack = await reader.handoff({
        sessionId: sid,
        handoffId,
        phase: "acknowledged",
        initialLease: 1,
        lease: 3,
        mediaAckVersion: 1,
      });
      expect(ack.publicStatus).toBe("connected");
      return () =>
        transfer.handlePostBridgeDrop({
          voiceSessionId: sid,
          handoffId,
          agentId: fixture.agentId,
          resourceScopeId: fixture.scopeId,
          expectedSessionVersion: undefined,
          expectedLeaseEpoch: ack.lease,
          expectedBridgeAttempt: 1,
          pbx: { proof, routeProfileVersion: fixture.routeProfileVersion },
          callerStillConnected: false,
          hangupReason: "caller_hangup",
        });
    },
    appendClosure: () =>
      voice.appendRecordingContinuation(sid, {
        kind: "closure",
        eventKey: "closure",
        scope,
        payload: { ...coverage, checkpointRefs: [] },
      }),
    async complete() {
      expect(
        await runner.runOnce({ supportedTypes: ["finalize_recording"] }),
      ).toMatchObject({ success: true, workId: jobs[0]?.work_id });
      expect(jobs[0]?.status).toBe("completed");
      expect(audits).toHaveLength(1);
    },
  };
}
