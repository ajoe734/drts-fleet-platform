import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";
import type { DatabaseService } from "../../../apps/api/src/common/db";
import {
  IdempotencyRepository,
  IdempotencyService,
} from "../../../apps/api/src/common/idempotency";
import { OpsDispatchEventsService } from "../../../apps/api/src/common/ops-dispatch-events.service";
import { AuditNotificationService } from "../../../apps/api/src/modules/audit-notification/audit-notification.service";
import { AuditLogRepository } from "../../../apps/api/src/modules/audit-notification/audit-log.repository";
import { DriverProfileRepository } from "../../../apps/api/src/modules/driver-profile/driver-profile.repository";
import { DriverProfileService } from "../../../apps/api/src/modules/driver-profile/driver-profile.service";
import { OwnedMobilityRepository } from "../../../apps/api/src/modules/owned-mobility/owned-mobility.repository";
import { OwnedMobilityService } from "../../../apps/api/src/modules/owned-mobility/owned-mobility.service";
import { OwnedMobilityTaskEventsService } from "../../../apps/api/src/modules/owned-mobility/owned-mobility-task-events.service";
import { RegulatoryRegistryRepository } from "../../../apps/api/src/modules/regulatory-registry/regulatory-registry.repository";
import { RegulatoryRegistryService } from "../../../apps/api/src/modules/regulatory-registry/regulatory-registry.service";
import { ServiceProductRepository } from "../../../apps/api/src/modules/service-product/service-product.repository";
import { ServiceProductService } from "../../../apps/api/src/modules/service-product/service-product.service";
import { ServiceAreaRepository } from "../../../apps/api/src/modules/service-area/service-area.repository";
import { ServiceAreaService } from "../../../apps/api/src/modules/service-area/service-area.service";
import { EligibilityContextResolver } from "../../../apps/api/src/modules/vehicle-eligibility/eligibility-context-resolver.service";
import { RuntimeEligibilityEvaluator } from "../../../apps/api/src/modules/vehicle-eligibility/runtime-eligibility-evaluator.service";
import { VehicleEligibilityRepository } from "../../../apps/api/src/modules/vehicle-eligibility/vehicle-eligibility.repository";
import { VehicleEligibilityService } from "../../../apps/api/src/modules/vehicle-eligibility/vehicle-eligibility.service";
import { VoiceBookingCommandService } from "../../../apps/api/src/modules/voice-booking/voice-booking-command.service";
import { VoiceBookingRepository } from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import {
  DEFAULT_VOICE_DISPATCH_RECORDING_FINALIZE_WAIT_MAX_MS,
  DEFAULT_VOICE_DISPATCH_RECORDING_WAIT_MAX_MS,
  VoiceCommandRunnerService,
} from "../../../apps/api/src/modules/voice-booking/voice-command-runner.service";
import { readVerifiedConfirmationCheckpoint } from "../../../apps/api/src/modules/voice-booking/voice-recording-context";
import {
  createVoiceBookingResultDelivery,
  type VoiceBookingResultDelivery,
} from "../../../apps/api/src/modules/voice-booking/voice-booking-result-delivery";
import { VoiceSessionService } from "../../../apps/api/src/modules/voice-booking/voice-session.service";
import { VoiceSessionRepository } from "../../../apps/api/src/modules/voice-booking/voice-session.repository";
import type { VoiceMediaRecordingAdapter } from "../../../apps/api/src/modules/voice-booking/voice-evidence.service";
import { seedVoiceDispatchWorkFixture } from "../../support/voice-dispatch-workitem-postgres-fixture";
import {
  hostedPaymentEnabled,
  PaymentPostgresHarness,
} from "../pax-qa-20261009/payment-postgres-harness";

// Hosted only: all formal migrations and real booking/queue/order/task/ledger
// repositories. Qualification inventory and original voice prerequisite ports
// are synthetic; no PSTN, media, provider or full background-runtime claim.
describe.skipIf(!hostedPaymentEnabled)(
  "committed voice dispatch work on full PostgreSQL schema",
  () => {
    const h = new PaymentPostgresHarness();
    const peers: ReturnType<typeof makePeer>[] = [];
    beforeAll(() => h.open(), 240000);
    beforeEach(() => h.reset(), 30000);
    afterEach(async () => {
      for (const p of peers.splice(0)) {
        await p.owned.onModuleDestroy();
        await p.registry.onModuleDestroy();
        await p.events.onModuleDestroy();
      }
    }, 30000);
    afterAll(() => h.close(), 30000);

    function makePeer(database: DatabaseService) {
      const audit = new AuditNotificationService();
      const products = new ServiceProductService(
        audit,
        new ServiceProductRepository(database),
      );
      const profiles = new DriverProfileService(
        audit,
        new DriverProfileRepository(database),
      );
      const registryStore = new RegulatoryRegistryRepository(database);
      const ops = new OpsDispatchEventsService(
        new EventEmitter() as never,
        database,
      );
      const registry = new RegulatoryRegistryService(
        ops,
        audit,
        profiles,
        registryStore,
      );
      const eligibility = new VehicleEligibilityService(
        registry,
        audit,
        new VehicleEligibilityRepository(database),
        products,
      );
      const areas = new ServiceAreaService(
        new ServiceAreaRepository(database),
        audit,
      );
      const runtime = new RuntimeEligibilityEvaluator(
        new EligibilityContextResolver(registry, products, eligibility),
        audit,
        new VehicleEligibilityRepository(database),
      );
      const events = new OwnedMobilityTaskEventsService(
        new EventEmitter() as never,
        database,
      );
      const repository = new OwnedMobilityRepository(database);
      const voice = new VoiceBookingRepository(database);
      const owned = new OwnedMobilityService(
        registry,
        audit,
        {
          registerRecordingAttachmentListener() {},
          registerRecordingStateChangeListener() {},
        } as never,
        events,
        ops,
        repository,
        undefined,
        eligibility,
        products,
        undefined,
        runtime,
        undefined,
        undefined,
        areas,
        undefined,
        new IdempotencyService(new IdempotencyRepository(database)),
        voice,
      );
      const peer = {
        database,
        products,
        profiles,
        registryStore,
        registry,
        eligibility,
        areas,
        events,
        owned,
        repository,
        voice,
      };
      return peer;
    }

    async function initialize(p: ReturnType<typeof makePeer>) {
      await p.products.onModuleInit();
      await p.profiles.onModuleInit();
      await p.registry.onModuleInit();
      await p.eligibility.onModuleInit();
      await p.areas.onModuleInit();
      await p.owned.onModuleInit();
      await p.events.onModuleInit();
    }

    async function seededPeers() {
      const a = makePeer(h.database);
      const b = makePeer(h.peerDatabase());
      peers.push(a, b);
      await a.registryStore.persistChanges({
        vehicles: a.registry.listVehicles(),
        drivers: a.registry.listDrivers(),
        supplyPairs: a.registry.listSupplyPairs(),
        contracts: a.registry.listContracts(),
        policies: a.registry.listPolicies(),
        exclusivities: a.registry.listExclusivities(),
      });
      // The committed-booking fixture's synthetic product port does not
      // configure the dispatch authority. Persist that prerequisite through
      // its original service before both actual peers load it.
      await a.products.upsertRuntimeProfilePolicy({
        runtimeProfileCode: "ordinary_taxi",
        serviceProductCode: "taxi_realtime",
        active: true,
        effectiveFrom: new Date(Date.now() - 60_000).toISOString(),
        effectiveUntil: null,
      });
      await initialize(a);
      // External GPS is synthetic, but its original registry write and peer
      // readback are real. Retain the actual autonomous freshness/policy gates.
      await a.registry.recordDriverLocation({
        driverId: "drv-demo-001",
        lat: 25.03,
        lng: 121.56,
        accuracyM: 5,
        recordedAt: new Date().toISOString(),
      });
      await initialize(b);
      return { a, b };
    }

    async function commitVoiceOrder(p: ReturnType<typeof makePeer>) {
      // UV-PBX-004-BOOKING-COMMAND-STOP: VoiceBookingCommandService.acceptNew
      // now reads the shared `voice.admissionStopped` flag before writing a
      // new command. The full migration this harness applies seeds it
      // stopped; opt in explicitly against this case's own disposable
      // database only -- every product/cloud environment stays stopped.
      await h.allowVoiceCommandMutations();
      const f = await seedVoiceDispatchWorkFixture(h.pool!);
      const commands = new VoiceBookingCommandService(
        p.voice,
        f.makeEvidence(p.voice) as never,
        f.products as never,
        f.areas as never,
        f.access,
      );
      const accepted = await commands.accept("fixture-provider", f.request);
      const committed = await new VoiceCommandRunnerService(
        commands,
        p.repository,
      ).execute(accepted.commandId);
      expect(committed.status).toBe("succeeded");
      expect(committed.orderId).toBeTruthy();
      return { f, committed };
    }

    function runnerFor(
      p: ReturnType<typeof makePeer>,
      f: Awaited<ReturnType<typeof seedVoiceDispatchWorkFixture>>,
      audit?: AuditNotificationService,
      delivery?: VoiceBookingResultDelivery,
      mediaAdapter?: VoiceMediaRecordingAdapter,
    ) {
      const commands = new VoiceBookingCommandService(
        p.voice,
        f.makeEvidence(p.voice) as never,
        f.products as never,
        f.areas as never,
        f.access,
      );
      return new VoiceCommandRunnerService(
        commands,
        p.repository,
        p.owned.getAutonomousDispatchExecutor(),
        undefined,
        undefined,
        mediaAdapter,
        audit,
        delivery,
      );
    }

    async function linkedRows(orderId: string) {
      return (
        await h.pool!.query(
          `SELECT o.order_id, j.dispatch_job_id, a.assignment_id, t.task_id,
      t.status AS task_status, w.status AS work_status
      FROM ops.phase1_owned_orders o
      JOIN ops.phase1_dispatch_jobs j USING(order_id)
      JOIN ops.phase1_dispatch_assignments a ON a.order_id=o.order_id AND a.dispatch_job_id=j.dispatch_job_id
      JOIN ops.phase1_driver_tasks t ON t.order_id=o.order_id AND t.assignment_id=a.assignment_id
      JOIN voice.command_receipt r ON r.order_id=o.order_id
      JOIN voice.work_item w ON w.command_id=r.command_id AND w.work_type='request_dispatch'
      WHERE o.order_id=$1`,
          [orderId],
        )
      ).rows;
    }

    async function pendingVoiceOrder(p: ReturnType<typeof makePeer>) {
      // UV-PBX-004-BOOKING-COMMAND-STOP: see commitVoiceOrder above.
      await h.allowVoiceCommandMutations();
      const f = await seedVoiceDispatchWorkFixture(h.pool!);
      const commands = new VoiceBookingCommandService(
        p.voice,
        f.makeEvidence(p.voice) as never,
        f.products as never,
        f.areas as never,
        f.access,
      );
      const accepted = await commands.accept("fixture-provider", f.request);
      const store = new VoiceSessionRepository(p.database);
      const session = await store.findSessionById(f.request.voiceSessionId);
      await new VoiceSessionService(store).closeSession(
        f.request.voiceSessionId,
        session!.sessionVersion,
      );
      return { f, commands, accepted };
    }

    // External call-close authority is SIM; journal persistence and its
    // original call-close work identity are the actual production repository.
    async function seedSimulatedRecordingClosure(
      p: ReturnType<typeof makePeer>,
      f: Awaited<ReturnType<typeof seedVoiceDispatchWorkFixture>>,
    ) {
      await p.voice.appendRecordingContinuation(f.request.voiceSessionId, {
        kind: "closure",
        eventKey: "closure",
        scope: {
          brandId: f.authority.brandId,
          callId: f.callId,
          recordingId: `SIM-recording:${f.request.voiceSessionId}`,
          legId: `SIM-leg:${f.request.voiceSessionId}`,
        },
        payload: {
          closedEventId: `SIM-closure:SIM-recording:${f.request.voiceSessionId}`,
          endedAt: new Date(Date.now() - 1000).toISOString(),
          endMs: 1000,
          checkpointRefs: [],
        },
      });
    }

    function simulatedRecorder(
      beforeAck?: (
        params: Parameters<VoiceMediaRecordingAdapter["finalizeRecording"]>[0],
      ) => Promise<void>,
    ): VoiceMediaRecordingAdapter {
      return {
        async finalizeRecording(params) {
          await beforeAck?.(params);
          return {
            recordingId: params.scope.recordingId,
            scope: { ...params.scope, legId: params.scope.legId! },
            manifestRef: {
              objectKey: "simulation/original-call-manifest",
              objectVersion: "simulation-v1",
              checksum: "a".repeat(64),
              byteLength: 128,
              durableAt: new Date().toISOString(),
            },
            coverage: {
              startMs: 0,
              endMs: 1000,
              channels: ["inbound", "outbound"],
              closedEventId: `SIM-closure:${params.scope.recordingId}`,
              endedAt: new Date(Date.now() - 1000).toISOString(),
            },
            verifiedAt: new Date().toISOString(),
          };
        },
      };
    }

    async function expectOriginalRecordingLink(
      orderId: string,
      callId: string,
      evidenceRef: string,
    ) {
      const result = await h.pool!.query(
        `SELECT o.order_id, o.record AS order_record, c.linked_order_id, c.record AS call_record
         FROM ops.phase1_owned_orders o JOIN crm.phase1_call_sessions c ON c.call_id=o.call_id
         WHERE o.order_id=$1 AND c.call_id=$2`,
        [orderId, callId],
      );
      expect(result.rows).toHaveLength(1);
      expect(result.rows[0]).toMatchObject({
        order_id: orderId,
        linked_order_id: orderId,
        order_record: { recordingEvidenceRef: evidenceRef },
        call_record: {
          linkedOrderId: orderId,
          recordingEvidenceRef: evidenceRef,
        },
      });
    }

    it("persists an explicitly simulated notification receipt for the original booking result", async () => {
      const { a, b } = await seededPeers();
      const { f, committed } = await commitVoiceOrder(a);
      const delivery = createVoiceBookingResultDelivery({
        VOICE_BOOKING_RESULT_DELIVERY: "simulation",
      })!;
      const result = await runnerFor(
        b,
        f,
        new AuditNotificationService(new AuditLogRepository(b.database)),
        delivery,
      ).runOnce({ supportedTypes: ["notify_booking_result"] });
      expect(result).toMatchObject({
        success: true,
        result: {
          status: "simulated",
          orderId: committed.orderId,
          provider: "simulation",
        },
      });
      const rows = await h.pool!.query(
        `SELECT a.audit_id, a.resource_id, a.new_value, w.status AS work_status
         FROM admin.audit_logs a JOIN voice.work_item w
         ON w.command_id::text=a.request_id AND w.work_type='notify_booking_result'
         WHERE a.request_id=$1 AND a.action_name='voice.booking.result_notification'`,
        [committed.commandId],
      );
      expect(rows.rows).toHaveLength(1);
      expect(rows.rows[0]).toMatchObject({
        resource_id: committed.orderId,
        work_status: "completed",
        new_value: {
          commandId: committed.commandId,
          orderId: committed.orderId,
          bookingStatus: "succeeded",
          deliveryStatus: "simulated",
          provider: "simulation",
          simulated: true,
        },
      });
      expect(result!.result).toMatchObject({
        auditId: rows.rows[0].audit_id,
        providerMessageId: rows.rows[0].new_value.providerMessageId,
      });
    }, 30000);

    it("a fresh peer replays a lost notification acknowledgement without a duplicate durable receipt", async () => {
      const { a, b } = await seededPeers();
      const { f, committed } = await commitVoiceOrder(a);
      const simulation = () =>
        createVoiceBookingResultDelivery({
          VOICE_BOOKING_RESULT_DELIVERY: "simulation",
        })!;
      const first = runnerFor(
        b,
        f,
        new AuditNotificationService(new AuditLogRepository(b.database)),
        simulation(),
      );
      first.completeWorkItemWithDomainState = async () => {
        throw new Error("injected notification ACK loss");
      };
      expect(
        await first.runOnce({ supportedTypes: ["notify_booking_result"] }),
      ).toMatchObject({ success: false });
      const before = await h.pool!.query(
        `SELECT audit_id, new_value FROM admin.audit_logs WHERE request_id=$1 AND action_name='voice.booking.result_notification'`,
        [committed.commandId],
      );
      expect(before.rows).toHaveLength(1);
      const restarted = makePeer(h.peerDatabase());
      peers.push(restarted);
      await initialize(restarted);
      await new Promise((resolve) => setTimeout(resolve, 2200));
      expect(
        await runnerFor(
          restarted,
          f,
          new AuditNotificationService(
            new AuditLogRepository(restarted.database),
          ),
          simulation(),
        ).runOnce({ supportedTypes: ["notify_booking_result"] }),
      ).toMatchObject({
        success: true,
        result: {
          status: "simulated",
          auditId: before.rows[0].audit_id,
          providerMessageId: before.rows[0].new_value.providerMessageId,
        },
      });
      const after = await h.pool!.query(
        `SELECT audit_id, new_value FROM admin.audit_logs WHERE request_id=$1 AND action_name='voice.booking.result_notification'`,
        [committed.commandId],
      );
      expect(after.rows).toEqual(before.rows);
      const work = await h.pool!.query(
        `SELECT status,attempt FROM voice.work_item WHERE command_id=$1 AND work_type='notify_booking_result'`,
        [committed.commandId],
      );
      expect(work.rows).toEqual([{ status: "completed", attempt: 2 }]);
    }, 30000);

    it("Nest bootstrap continues booking work after a durable call close, without an HTTP listener or manual runOnce", async () => {
      const { a, b } = await seededPeers();
      const { f, committed } = await commitVoiceOrder(a);
      const sessionStore = new VoiceSessionRepository(a.database);
      const session = await sessionStore.findSessionById(
        f.request.voiceSessionId,
      );
      const closed = await new VoiceSessionService(sessionStore).closeSession(
        f.request.voiceSessionId,
        session!.sessionVersion,
      );
      expect(closed.dialogState).toBe("closed");
      expect(closed.mediaState).toBe("ended");
      expect(closed.recordingState).toBe("finalizing");
      const runner = runnerFor(
        b,
        f,
        new AuditNotificationService(new AuditLogRepository(b.database)),
        createVoiceBookingResultDelivery({
          VOICE_BOOKING_RESULT_DELIVERY: "simulation",
        })!,
      );
      const require = createRequire(
        new URL("../../../apps/api/package.json", import.meta.url),
      );
      const { NestFactory } = require("@nestjs/core");
      const previous = process.env.VOICE_BACKGROUND_RUNNER_ENABLED;
      let app: { close(): Promise<void> } | undefined;
      try {
        process.env.VOICE_BACKGROUND_RUNNER_ENABLED = "true";
        app = await NestFactory.createApplicationContext(
          {
            module: class HostedVoiceRunnerLifecycle {},
            providers: [
              { provide: VoiceCommandRunnerService, useValue: runner },
            ],
          },
          { logger: false, abortOnError: false },
        );
        await expect
          .poll(
            async () => {
              const result = await h.pool!.query(
                `SELECT work_type,status FROM voice.work_item WHERE command_id=$1
             AND work_type IN ('request_dispatch','publish_booking_audit','notify_booking_result') ORDER BY work_type`,
                [committed.commandId],
              );
              return result.rows;
            },
            { timeout: 15000, interval: 100 },
          )
          .toEqual([
            { work_type: "notify_booking_result", status: "completed" },
            { work_type: "publish_booking_audit", status: "completed" },
            { work_type: "request_dispatch", status: "completed" },
          ]);
        expect(await linkedRows(committed.orderId!)).toHaveLength(1);
        const notImplemented = await h.pool!.query(
          `SELECT status FROM voice.work_item WHERE voice_session_id=$1 AND work_type='finalize_recording'`,
          [f.request.voiceSessionId],
        );
        expect(notImplemented.rows).toEqual([{ status: "pending" }]);
        const audits = await h.pool!.query(
          `SELECT action_name FROM admin.audit_logs WHERE request_id=$1 ORDER BY action_name`,
          [committed.commandId],
        );
        expect(audits.rows).toEqual([
          { action_name: "voice.booking.created" },
          { action_name: "voice.booking.result_notification" },
        ]);
      } finally {
        await app?.close();
        if (previous === undefined)
          delete process.env.VOICE_BACKGROUND_RUNNER_ENABLED;
        else process.env.VOICE_BACKGROUND_RUNNER_ENABLED = previous;
      }
      expect(runner.running).toBe(false);
      expect(await runner.runOnce()).toBeNull();
    }, 30000);

    it("a simulated recorder acknowledgement persists the canonical finalized voice state without duplicating close work", async () => {
      const { a, b } = await seededPeers();
      const { f, committed } = await commitVoiceOrder(a);
      const sessionStore = new VoiceSessionRepository(a.database);
      const session = await sessionStore.findSessionById(
        f.request.voiceSessionId,
      );
      const service = new VoiceSessionService(sessionStore);
      const closed = await service.closeSession(
        f.request.voiceSessionId,
        session!.sessionVersion,
      );
      expect(closed.recordingState).toBe("finalizing");
      await service.closeSession(
        f.request.voiceSessionId,
        closed.sessionVersion,
      );
      await seedSimulatedRecordingClosure(a, f);
      let calls = 0;
      const recorder: VoiceMediaRecordingAdapter = {
        async finalizeRecording(params) {
          calls += 1;
          expect(params.voiceSessionId).toBe(f.request.voiceSessionId);
          expect(params.scope.callId).toBe(f.callId);
          expect(params.scope.brandId).toBe(f.authority.brandId);
          expect(params.scope.brandId).not.toBe(f.scopeId);
          expect(params.linkedOrderId).toBe(committed.orderId);
          // Only the external recorder acknowledgement is simulated; the
          // original close transaction, work item and state writes are real.
          return {
            recordingId: params.scope.recordingId,
            scope: { ...params.scope, legId: params.scope.legId! },
            manifestRef: {
              objectKey: "simulation/recording-manifest",
              objectVersion: "simulation-v1",
              checksum: "a".repeat(64),
              byteLength: 128,
              durableAt: new Date().toISOString(),
            },
            coverage: {
              startMs: 0,
              endMs: 1000,
              channels: ["inbound", "outbound"],
              closedEventId: `SIM-closure:${params.scope.recordingId}`,
              endedAt: new Date(Date.now() - 1000).toISOString(),
            },
            verifiedAt: new Date().toISOString(),
          };
        },
      };
      expect(
        await runnerFor(b, f, undefined, undefined, recorder).runOnce({
          supportedTypes: ["finalize_recording"],
        }),
      ).toMatchObject({ success: true });
      expect(calls).toBe(1);
      await expectOriginalRecordingLink(
        committed.orderId!,
        f.callId,
        "simulation/recording-manifest",
      );
      const rows = await h.pool!.query(
        `SELECT s.recording_state, w.status AS work_status FROM voice.session s
         JOIN voice.work_item w USING(voice_session_id)
         WHERE s.voice_session_id=$1 AND w.work_type='finalize_recording'`,
        [f.request.voiceSessionId],
      );
      expect(rows.rows).toEqual([
        { recording_state: "finalized", work_status: "completed" },
      ]);
      expect(
        await runnerFor(b, f, undefined, undefined, recorder).runOnce({
          supportedTypes: ["finalize_recording"],
        }),
      ).toBeNull();
      expect(calls).toBe(1);
    }, 30000);

    it("an accepted booking committed after recording finalization retains its original completed manifest", async () => {
      const { a, b } = await seededPeers();
      const { f, commands, accepted } = await pendingVoiceOrder(a);
      await seedSimulatedRecordingClosure(a, f);
      expect(
        await runnerFor(
          b,
          f,
          undefined,
          undefined,
          simulatedRecorder(async (params) => {
            expect(params.scope.brandId).toBe(f.authority.brandId);
            expect(params.linkedOrderId).toBeNull();
          }),
        ).runOnce({ supportedTypes: ["finalize_recording"] }),
      ).toMatchObject({ success: true });
      const committed = await new VoiceCommandRunnerService(
        commands,
        a.repository,
      ).execute(accepted.commandId);
      expect(committed.status).toBe("succeeded");
      await expectOriginalRecordingLink(
        committed.orderId!,
        f.callId,
        "simulation/original-call-manifest",
      );
      const intent = await h.pool!.query(
        `SELECT record FROM voice.booking_audit_intent WHERE command_id=$1`,
        [committed.commandId],
      );
      expect(intent.rows[0].record.checkpointId).toBe(f.checkpointId);
    }, 30000);

    it("acknowledgement binds an order committed while the simulated external recorder was completing", async () => {
      const { a, b } = await seededPeers();
      const { f, commands, accepted } = await pendingVoiceOrder(a);
      await seedSimulatedRecordingClosure(a, f);
      let orderId: string | null = null;
      const recorder = simulatedRecorder(async (params) => {
        expect(params.linkedOrderId).toBeNull();
        const receipt = await new VoiceCommandRunnerService(
          commands,
          a.repository,
        ).execute(accepted.commandId);
        expect(receipt.status).toBe("succeeded");
        orderId = receipt.orderId;
      });
      expect(
        await runnerFor(b, f, undefined, undefined, recorder).runOnce({
          supportedTypes: ["finalize_recording"],
        }),
      ).toMatchObject({ success: true });
      expect(orderId).toBeTruthy();
      await expectOriginalRecordingLink(
        orderId!,
        f.callId,
        "simulation/original-call-manifest",
      );
    }, 30000);

    it("a fresh historical recovery rebuilds the real brand and original-order link in missing close work", async () => {
      const { a } = await seededPeers();
      const { f, committed } = await commitVoiceOrder(a);
      const store = new VoiceSessionRepository(a.database);
      const session = await store.findSessionById(f.request.voiceSessionId);
      await new VoiceSessionService(store).closeSession(
        f.request.voiceSessionId,
        session!.sessionVersion,
      );
      // Model an older deployment that durably closed the session without its
      // queue producer. The original session, intent and order stay intact.
      await h.pool!.query(
        `DELETE FROM voice.work_item WHERE voice_session_id=$1 AND work_type='finalize_recording'`,
        [f.request.voiceSessionId],
      );
      const fresh = new VoiceSessionService(
        new VoiceSessionRepository(h.peerDatabase()),
      );
      expect(await fresh.recoverPendingRecordingSessions()).toEqual({
        scanned: 1,
        enqueued: 1,
      });
      const result = await h.pool!.query(
        `SELECT payload_ref FROM voice.work_item WHERE voice_session_id=$1 AND work_type='finalize_recording'`,
        [f.request.voiceSessionId],
      );
      expect(result.rows).toHaveLength(1);
      expect(JSON.parse(result.rows[0].payload_ref)).toMatchObject({
        voiceSessionId: f.request.voiceSessionId,
        callId: f.callId,
        brandId: f.authority.brandId,
        linkedOrderId: committed.orderId,
      });
    }, 30000);

    it("publishes the original immutable booking audit into the canonical PostgreSQL audit feed", async () => {
      const { a, b } = await seededPeers();
      const { f, committed } = await commitVoiceOrder(a);
      const sink = new AuditNotificationService(
        new AuditLogRepository(b.database),
      );
      const result = await runnerFor(b, f, sink).runOnce({
        supportedTypes: ["publish_booking_audit"],
      });
      expect(result).toMatchObject({
        success: true,
        result: {
          status: "published",
          commandId: committed.commandId,
          orderId: committed.orderId,
        },
      });
      const rows = await h.pool!.query(
        `SELECT a.audit_id, a.resource_id, a.new_value, w.status AS work_status
         FROM admin.audit_logs a
         JOIN voice.work_item w ON w.command_id::text=a.request_id AND w.work_type='publish_booking_audit'
         WHERE a.request_id=$1 AND a.action_name='voice.booking.created'`,
        [committed.commandId],
      );
      expect(rows.rows).toHaveLength(1);
      expect(rows.rows[0]).toMatchObject({
        resource_id: committed.orderId,
        work_status: "completed",
        new_value: {
          actorType: "voice_agent",
          actorId: f.authority.actorId,
          commandId: committed.commandId,
          orderId: committed.orderId,
          resourceScopeId: f.scopeId,
          snapshotHash: f.request.snapshotHash,
        },
      });
      expect(result!.result).toMatchObject({ auditId: rows.rows[0].audit_id });
    }, 30000);

    it("lost audit-work acknowledgement replays on a fresh peer without duplicating the canonical audit", async () => {
      const { a, b } = await seededPeers();
      const { f, committed } = await commitVoiceOrder(a);
      const intentBefore = await h.pool!.query(
        `SELECT record FROM voice.booking_audit_intent WHERE command_id=$1`,
        [committed.commandId],
      );
      const first = runnerFor(
        b,
        f,
        new AuditNotificationService(new AuditLogRepository(b.database)),
      );
      first.completeWorkItemWithDomainState = async () => {
        throw new Error("injected audit-work acknowledgement loss");
      };
      expect(
        await first.runOnce({ supportedTypes: ["publish_booking_audit"] }),
      ).toMatchObject({
        success: false,
        error: "injected audit-work acknowledgement loss",
      });
      const before = await h.pool!.query(
        `SELECT audit_id FROM admin.audit_logs WHERE request_id=$1 AND action_name='voice.booking.created'`,
        [committed.commandId],
      );
      expect(before.rows).toHaveLength(1);
      const restarted = makePeer(h.peerDatabase());
      peers.push(restarted);
      await initialize(restarted);
      await new Promise((resolve) => setTimeout(resolve, 2200));
      expect(
        await runnerFor(
          restarted,
          f,
          new AuditNotificationService(
            new AuditLogRepository(restarted.database),
          ),
        ).runOnce({ supportedTypes: ["publish_booking_audit"] }),
      ).toMatchObject({
        success: true,
        result: { status: "published", auditId: before.rows[0].audit_id },
      });
      const after = await h.pool!.query(
        `SELECT audit_id FROM admin.audit_logs WHERE request_id=$1 AND action_name='voice.booking.created'`,
        [committed.commandId],
      );
      expect(after.rows).toEqual(before.rows);
      const intentAfter = await h.pool!.query(
        `SELECT record FROM voice.booking_audit_intent WHERE command_id=$1`,
        [committed.commandId],
      );
      expect(intentAfter.rows).toEqual(intentBefore.rows);
    }, 30000);

    it("a preinitialized peer consumes the committed work into the same persisted order, offer and task", async () => {
      const { a, b } = await seededPeers();
      const { f, committed } = await commitVoiceOrder(a);
      expect(() => b.owned.getOrder(committed.orderId!)).toThrow();
      const result = await runnerFor(b, f).runOnce({
        supportedTypes: ["request_dispatch"],
      });
      expect(result).toMatchObject({
        success: true,
        commandId: committed.commandId,
        result: { status: "offered", orderId: committed.orderId },
      });
      const rows = await linkedRows(committed.orderId!);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        order_id: committed.orderId,
        task_status: "pending_acceptance",
        work_status: "completed",
      });
      expect(result!.result).toMatchObject({
        taskId: rows[0].task_id,
        assignmentId: rows[0].assignment_id,
        dispatchJobId: rows[0].dispatch_job_id,
      });
      const capacity = await h.pool!.query(
        `SELECT resource_type,status FROM ops.dispatch_resource_reservations
      WHERE assignment_id=$1 ORDER BY resource_type`,
        [rows[0].assignment_id],
      );
      expect(capacity.rows).toEqual([
        { resource_type: "driver", status: "held" },
        { resource_type: "vehicle", status: "held" },
      ]);
    }, 30000);

    it("no-supply work preserves the durable retry queue across fresh-peer replay and supply recovery", async () => {
      const { a } = await seededPeers();
      const { f, committed } = await commitVoiceOrder(a);
      for (const driver of a.registry.listDrivers()) {
        await a.registry.updateDriverWorkStateFromPersistence(driver.driverId, {
          workState: "offline",
        });
      }
      const cold = makePeer(h.peerDatabase());
      peers.push(cold);
      await initialize(cold);
      const result = await runnerFor(cold, f).runOnce({
        supportedTypes: ["request_dispatch"],
      });
      expect(result).toMatchObject({
        success: true,
        result: { status: "no_supply", orderId: committed.orderId },
      });
      const before = await h.pool!.query(
        `SELECT o.record AS order_record, j.dispatch_job_id, j.status AS job_status
         FROM ops.phase1_owned_orders o JOIN ops.phase1_dispatch_jobs j USING(order_id)
         WHERE o.order_id=$1`,
        [committed.orderId],
      );
      expect(before.rows).toHaveLength(1);
      expect(before.rows[0].order_record).toMatchObject({
        status: "delayed_queue",
        queueFamily: "delayed_retry_queue",
        dispatchAttemptCount: 1,
      });
      expect(before.rows[0].job_status).toBe("no_supply");
      await a.registry.updateDriverWorkStateFromPersistence("drv-demo-001", {
        workState: "available",
      });
      const restarted = makePeer(h.peerDatabase());
      peers.push(restarted);
      await initialize(restarted);
      expect(
        await restarted.owned.executeAutoDispatch(committed.orderId!),
      ).toMatchObject({
        status: "no_supply",
        dispatchJobId: before.rows[0].dispatch_job_id,
      });
      const after = await h.pool!.query(
        `SELECT record FROM ops.phase1_owned_orders WHERE order_id=$1`,
        [committed.orderId],
      );
      expect(after.rows[0].record).toEqual(before.rows[0].order_record);
      const tasks = await h.pool!.query(
        `SELECT task_id FROM ops.phase1_driver_tasks WHERE order_id=$1`,
        [committed.orderId],
      );
      expect(tasks.rows).toHaveLength(0);
    }, 30000);

    it("supply exhausted after matching commits the original no-supply policy on the same job before completing work", async () => {
      const { a, b } = await seededPeers();
      const { f, committed } = await commitVoiceOrder(a);
      await b.owned.prepareOrderAction({ orderId: committed.orderId! });
      const job = await b.owned.dispatchOrder(
        committed.orderId!,
        { mode: "auto" },
        undefined,
        "before-supply-disappears",
        { required: true },
      );
      expect(job.status).toBe("matching");
      for (const driver of a.registry.listDrivers()) {
        await a.registry.updateDriverWorkStateFromPersistence(driver.driverId, {
          workState: "offline",
        });
      }
      expect(
        await runnerFor(b, f).runOnce({ supportedTypes: ["request_dispatch"] }),
      ).toMatchObject({
        success: true,
        result: { status: "no_supply", dispatchJobId: job.dispatchJobId },
      });
      const rows = await h.pool!.query(
        `SELECT o.record AS order_record, j.dispatch_job_id, j.status AS job_status, w.status AS work_status
         FROM ops.phase1_owned_orders o JOIN ops.phase1_dispatch_jobs j USING(order_id)
         JOIN voice.command_receipt r ON r.order_id=o.order_id
         JOIN voice.work_item w ON w.command_id=r.command_id AND w.work_type='request_dispatch'
         WHERE o.order_id=$1`,
        [committed.orderId],
      );
      expect(rows.rows).toHaveLength(1);
      expect(rows.rows[0]).toMatchObject({
        dispatch_job_id: job.dispatchJobId,
        job_status: "no_supply",
        work_status: "completed",
        order_record: {
          status: "delayed_queue",
          dispatchAttemptCount: 1,
          noSupplyEscalation: {
            dispatchJobId: job.dispatchJobId,
            escalationAction: "move_to_delayed_queue",
          },
        },
      });
      const restarted = makePeer(h.peerDatabase());
      peers.push(restarted);
      await initialize(restarted);
      expect(restarted.owned.getOrder(committed.orderId!)).toMatchObject({
        status: "delayed_queue",
        dispatchAttemptCount: 1,
      });
    }, 30000);

    it("lost queue acknowledgement resumes on a fresh peer without a second job, assignment or task", async () => {
      const { a, b } = await seededPeers();
      const { f, committed } = await commitVoiceOrder(a);
      const first = runnerFor(b, f);
      // Fault only the queue acknowledgement transaction after the real domain
      // effect committed. No order, assignment, SQL result or clock is replaced.
      first.completeWorkItemWithDomainState = async () => {
        throw new Error(
          "injected queue acknowledgement loss after offer commit",
        );
      };
      expect(
        await first.runOnce({ supportedTypes: ["request_dispatch"] }),
      ).toMatchObject({
        success: false,
        error: "injected queue acknowledgement loss after offer commit",
      });
      const before = await linkedRows(committed.orderId!);
      expect(before).toHaveLength(1);
      expect(before[0].work_status).toBe("pending");
      const restarted = makePeer(h.peerDatabase());
      peers.push(restarted);
      await initialize(restarted);
      // Honour the original attempt-one real retry delay; do not edit run_after.
      await new Promise((resolve) => setTimeout(resolve, 2200));
      const retried = await runnerFor(restarted, f).runOnce({
        supportedTypes: ["request_dispatch"],
      });
      expect(retried).toMatchObject({
        success: true,
        result: {
          status: "offered",
          orderId: committed.orderId,
          taskId: before[0].task_id,
          assignmentId: before[0].assignment_id,
          dispatchJobId: before[0].dispatch_job_id,
        },
      });
      const after = await linkedRows(committed.orderId!);
      expect(after).toHaveLength(1);
      expect(after[0]).toMatchObject({
        ...before[0],
        work_status: "completed",
      });
    }, 30000);
    async function commitVoiceOrderWithoutRecording(
      p: ReturnType<typeof makePeer>,
    ) {
      const { f, committed } = await commitVoiceOrder(p);
      // Model an in-call confirmation-tool order persisted before full-call
      // recording finalization. The synthetic fixture checkpoint created by
      // seedVoiceDispatchWorkFixture is incomplete (empty manifest, non-sha256
      // hash, no scope/receipt), so strict checkpoint verification rejects it.
      await h.pool!.query(
        `UPDATE ops.phase1_owned_orders
         SET status = 'created',
             record = (record - 'recordingEvidenceRef') || jsonb_build_object(
               'recordingId', NULL,
               'complianceFlags', '["recording_pending"]'::jsonb,
               'status', 'created',
               'aggregateVersion', COALESCE(NULLIF(record ->> 'aggregateVersion', '')::int, 1) + 1
             ),
             updated_at = now()
         WHERE order_id = $1`,
        [committed.orderId],
      );
      return { f, committed };
    }

    it("waits on the recording gate without exhausting attempts, wakes on finalize_recording in the same transaction, and dispatches once across peers", async () => {
      const { a, b } = await seededPeers();
      const { f, committed } = await commitVoiceOrderWithoutRecording(a);

      const waiting = await runnerFor(b, f).runOnce({
        supportedTypes: ["request_dispatch"],
      });
      expect(waiting).toMatchObject({
        success: false,
        deferred: true,
        commandId: committed.commandId,
      });
      expect(waiting?.error).toMatch(/^VOICE_DISPATCH_WAITING_FOR_RECORDING/);

      const afterWait = await h.pool!.query(
        `SELECT status, attempt, (run_after > now()) AS delayed, last_error
         FROM voice.work_item
         WHERE command_id = $1 AND work_type = 'request_dispatch'`,
        [committed.commandId],
      );
      expect(afterWait.rows).toEqual([
        {
          status: "pending",
          attempt: 0,
          delayed: true,
          last_error: expect.stringMatching(
            /^VOICE_DISPATCH_WAITING_FOR_RECORDING/,
          ),
        },
      ]);
      expect(
        await runnerFor(b, f).runOnce({ supportedTypes: ["request_dispatch"] }),
      ).toBeNull();
      expect(await linkedRows(committed.orderId!)).toHaveLength(0);

      // Finalize recording via real session close + simulated recorder.
      const sessionStore = new VoiceSessionRepository(a.database);
      const session = await sessionStore.findSessionById(
        f.request.voiceSessionId,
      );
      await new VoiceSessionService(sessionStore).closeSession(
        f.request.voiceSessionId,
        session!.sessionVersion,
      );
      await seedSimulatedRecordingClosure(a, f);
      expect(
        await runnerFor(
          b,
          f,
          undefined,
          undefined,
          simulatedRecorder(),
        ).runOnce({ supportedTypes: ["finalize_recording"] }),
      ).toMatchObject({ success: true });

      const woken = await h.pool!.query(
        `SELECT status, attempt, (run_after <= now()) AS ready_now, last_error
         FROM voice.work_item
         WHERE command_id = $1 AND work_type = 'request_dispatch'`,
        [committed.commandId],
      );
      expect(woken.rows).toEqual([
        { status: "pending", attempt: 0, ready_now: true, last_error: null },
      ]);

      // Fresh peer claims and dispatches immediately with no sleep or run_after edit.
      const fresh = makePeer(h.peerDatabase());
      peers.push(fresh);
      await initialize(fresh);
      expect(
        await runnerFor(fresh, f).runOnce({
          supportedTypes: ["request_dispatch"],
        }),
      ).toMatchObject({
        success: true,
        result: { status: "offered", orderId: committed.orderId },
      });
      expect(await linkedRows(committed.orderId!)).toHaveLength(1);

      // Replay across another fresh peer must not dispatch again.
      const replayPeer = makePeer(h.peerDatabase());
      peers.push(replayPeer);
      await initialize(replayPeer);
      expect(
        await runnerFor(
          replayPeer,
          f,
          undefined,
          undefined,
          simulatedRecorder(),
        ).runOnce({ supportedTypes: ["finalize_recording"] }),
      ).toBeNull();
      expect(
        await runnerFor(replayPeer, f).runOnce({
          supportedTypes: ["request_dispatch"],
        }),
      ).toBeNull();
      expect(await linkedRows(committed.orderId!)).toHaveLength(1);
    }, 30000);

    it("fails waiting request_dispatch when finalize_recording fails and allows audited repairFailedWorkItem recovery", async () => {
      const { a, b } = await seededPeers();
      const { f, committed } = await commitVoiceOrderWithoutRecording(a);

      expect(
        await runnerFor(b, f).runOnce({ supportedTypes: ["request_dispatch"] }),
      ).toMatchObject({ success: false, deferred: true });

      const sessionStore = new VoiceSessionRepository(a.database);
      const session = await sessionStore.findSessionById(
        f.request.voiceSessionId,
      );
      await new VoiceSessionService(sessionStore).closeSession(
        f.request.voiceSessionId,
        session!.sessionVersion,
      );
      await seedSimulatedRecordingClosure(a, f);

      const failingRecorder: VoiceMediaRecordingAdapter = {
        async finalizeRecording() {
          throw new Error("simulated_recorder_failure");
        },
      };
      expect(
        await runnerFor(b, f, undefined, undefined, failingRecorder).runOnce({
          supportedTypes: ["finalize_recording"],
          maxAttempts: 1,
        }),
      ).toMatchObject({ success: false });

      // Honor the real 5s recording-wait poll delay without editing run_after.
      await new Promise((resolve) => setTimeout(resolve, 5200));
      const failed = await runnerFor(b, f).runOnce({
        supportedTypes: ["request_dispatch"],
      });
      expect(failed?.success).toBe(false);
      expect(failed?.error).toMatch(
        /^VOICE_DISPATCH_RECORDING_FINALIZE_FAILED/,
      );

      const workRow = await h.pool!.query(
        `SELECT work_id, status, lease_epoch, last_error
         FROM voice.work_item
         WHERE command_id = $1 AND work_type = 'request_dispatch'`,
        [committed.commandId],
      );
      expect(workRow.rows[0]).toMatchObject({
        status: "failed",
        last_error: expect.stringMatching(
          /^VOICE_DISPATCH_RECORDING_FINALIZE_FAILED/,
        ),
      });

      const repaired = await runnerFor(b, f).repairFailedWorkItem({
        workId: workRow.rows[0].work_id,
        requestId: `repair:${committed.commandId}`,
        actorId: "hosted-ci-ops",
        reason: "Recover dispatch after recording failure investigated",
        expectedLeaseEpoch: workRow.rows[0].lease_epoch,
      });
      expect(repaired.deduped).toBe(false);

      const afterRepair = await h.pool!.query(
        `SELECT w.status, w.attempt, COUNT(a.repair_id)::int AS audit_count
         FROM voice.work_item w
         JOIN voice.phase1_work_item_repair_audits a ON a.work_id = w.work_id
         WHERE w.work_id = $1
         GROUP BY w.status, w.attempt`,
        [workRow.rows[0].work_id],
      );
      expect(afterRepair.rows).toEqual([
        { status: "pending", attempt: 0, audit_count: 1 },
      ]);
    }, 30000);

    it("does not release request_dispatch for an incomplete checkpoint, and binds a verified matching checkpoint pre-dispatch", async () => {
      const { a, b } = await seededPeers();
      const { f, committed } = await commitVoiceOrderWithoutRecording(a);

      // The fixture's seeded checkpoint is incomplete (empty manifest, invalid hash,
      // missing scope/receipt) and must NOT release dispatch.
      expect(
        await runnerFor(b, f).runOnce({ supportedTypes: ["request_dispatch"] }),
      ).toMatchObject({ success: false, deferred: true });
      expect(await linkedRows(committed.orderId!)).toHaveLength(0);

      // Append a valid verified checkpoint for the exact call & confirmation.
      const verifiedCheckpointId = randomUUID();
      const recordingId = `SIM-chk-rec:${f.request.voiceSessionId}`;
      const legId = `SIM-chk-leg:${f.request.voiceSessionId}`;
      const checksum = "c".repeat(64);
      const durableAt = new Date().toISOString();
      const scope = {
        brandId: f.authority.brandId,
        callId: f.callId,
        recordingId,
        legId,
      };
      await h.pool!.query(
        `INSERT INTO voice.recording_checkpoint (
           checkpoint_id, call_id, recording_id, manifest_version, manifest,
           manifest_hash, coverage, policy_version, verified_at
         ) VALUES ($1, $2, $3, 2, $4::jsonb, $5, $6::jsonb, 'uv-policy-20260906-v1', now())`,
        [
          verifiedCheckpointId,
          f.callId,
          recordingId,
          JSON.stringify({
            objectKey: `simulation/checkpoint-${verifiedCheckpointId}`,
            objectVersion: "v1",
            checksum,
            byteLength: 2048,
            durableAt,
          }),
          checksum,
          JSON.stringify({
            scope,
            snapshotHash: f.request.snapshotHash,
            readbackPlaybackId: f.playbackId,
            mediaEpoch: 0,
            startMs: 0,
            endMs: 1500,
            confirmationReceipt: {
              scope,
              snapshotHash: f.request.snapshotHash,
              readbackPlaybackId: f.playbackId,
              mediaEpoch: 0,
              readback: { startMs: 0, endMs: 1000, outcome: "completed" },
              confirmation: { method: "dtmf", digit: "1" },
            },
          }),
        ],
      );
      await h.pool!.query(
        `UPDATE voice.confirmation
         SET recording_checkpoint_id = $2
         WHERE confirmation_id = $1`,
        [f.request.confirmationId, verifiedCheckpointId],
      );

      // Honor the real 5s recording-wait poll delay without editing run_after.
      await new Promise((resolve) => setTimeout(resolve, 5200));
      const dispatched = await runnerFor(b, f).runOnce({
        supportedTypes: ["request_dispatch"],
      });
      expect(dispatched).toMatchObject({
        success: true,
        result: { status: "offered", orderId: committed.orderId },
      });
      const orderCheck = await h.pool!.query(
        `SELECT record ->> 'recordingId' AS recording_id,
                record ->> 'recordingEvidenceRef' AS evidence_ref,
                record -> 'complianceFlags' AS flags
         FROM ops.phase1_owned_orders
         WHERE order_id = $1`,
        [committed.orderId],
      );
      expect(orderCheck.rows).toEqual([
        {
          recording_id: recordingId,
          evidence_ref: verifiedCheckpointId,
          flags: ["recording_bound"],
        },
      ]);
      expect(await linkedRows(committed.orderId!)).toHaveLength(1);
    }, 30000);

    const sleep = (ms: number) =>
      new Promise<void>((resolve) => setTimeout(resolve, ms));

    async function readyToFinalize(
      a: ReturnType<typeof makePeer>,
      f: Awaited<ReturnType<typeof seedVoiceDispatchWorkFixture>>,
    ) {
      const store = new VoiceSessionRepository(a.database);
      const session = await store.findSessionById(f.request.voiceSessionId);
      await new VoiceSessionService(store).closeSession(
        f.request.voiceSessionId,
        session!.sessionVersion,
      );
      await seedSimulatedRecordingClosure(a, f);
    }

    function injectAtHandlerOrderRead(
      b: ReturnType<typeof makePeer>,
      when: "before" | "after",
      fire: () => Promise<unknown>,
    ) {
      const original = b.voice.withTransaction.bind(b.voice);
      let done = false;
      const armed = { on: false };
      (b.voice as { withTransaction: unknown }).withTransaction = (
        work: (tx: unknown) => Promise<unknown>,
      ) =>
        original((tx) =>
          work(
            new Proxy(tx as object, {
              get(target, key) {
                if (key !== "query") {
                  return Reflect.get(target, key);
                }
                return async (sql: string, params?: unknown[]) => {
                  const hit =
                    !done &&
                    armed.on &&
                    /^SELECT status, record, aggregate_version\s+FROM ops\.phase1_owned_orders/.test(
                      sql.trim(),
                    );
                  if (hit && when === "before") {
                    done = true;
                    await fire();
                  }
                  const res = await (
                    target as {
                      query: (s: string, p?: unknown[]) => Promise<unknown>;
                    }
                  ).query(sql, params);
                  if (hit && when === "after") {
                    done = true;
                    await fire();
                  }
                  return res;
                };
              },
            }),
          ),
        );
      return armed;
    }

    async function dispatchSnapshot(commandId: string, orderId: string) {
      const w = await h.pool!.query<{
        status: string;
        attempt: number;
        last_error: string | null;
        ready_now: boolean;
      }>(
        `SELECT status, attempt, last_error, (run_after <= now()) AS ready_now
         FROM voice.work_item
         WHERE command_id = $1 AND work_type = 'request_dispatch'`,
        [commandId],
      );
      const o = await h.pool!.query<{
        status: string;
        rec: string | null;
      }>(
        `SELECT status, record ->> 'recordingId' AS rec
         FROM ops.phase1_owned_orders
         WHERE order_id = $1`,
        [orderId],
      );
      return {
        dispatchWork: w.rows[0],
        order: o.rows[0],
        dispatched: (await linkedRows(orderId)).length,
      };
    }

    for (const when of ["before", "after"] as const) {
      it(`locks the order row so finalize_recording committing ${when} handler read never fails request_dispatch`, async () => {
        const { a, b } = await seededPeers();
        const { f, committed } = await commitVoiceOrderWithoutRecording(a);
        await readyToFinalize(a, f);

        let fin:
          | Promise<Awaited<ReturnType<VoiceCommandRunnerService["runOnce"]>>>
          | undefined;
        const armed = injectAtHandlerOrderRead(b, when, async () => {
          fin = runnerFor(
            a,
            f,
            undefined,
            undefined,
            simulatedRecorder(),
          ).runOnce({ supportedTypes: ["finalize_recording"] });
          await Promise.race([fin, sleep(300)]);
        });

        const executor = b.owned.getAutonomousDispatchExecutor();
        const realRequestDispatch = executor.requestDispatch.bind(executor);
        (
          executor as unknown as {
            requestDispatch: (...args: unknown[]) => Promise<unknown>;
          }
        ).requestDispatch = async (...args: unknown[]) => {
          try {
            return await (
              realRequestDispatch as (...a: unknown[]) => Promise<unknown>
            )(...args);
          } catch (error) {
            armed.on = true;
            throw error;
          }
        };

        const first = await runnerFor(b, f).runOnce({
          supportedTypes: ["request_dispatch"],
        });
        const finResult = await fin;
        (
          executor as unknown as {
            requestDispatch: typeof realRequestDispatch;
          }
        ).requestDispatch = realRequestDispatch;

        expect(finResult?.success).toBe(true);
        expect(first?.deferred).toBe(true);
        const mid = await dispatchSnapshot(
          committed.commandId,
          committed.orderId!,
        );
        expect(mid.order?.rec).toBeTruthy();
        expect(mid.dispatchWork).toEqual({
          status: "pending",
          attempt: 0,
          last_error: null,
          ready_now: true,
        });
        expect(mid.dispatched).toBe(0);

        // Woken row is immediately claimable with no run_after edit and dispatches once.
        const second = await runnerFor(a, f).runOnce({
          supportedTypes: ["request_dispatch"],
        });
        expect(second).toMatchObject({
          success: true,
          result: { status: "offered", orderId: committed.orderId },
        });
        expect(await linkedRows(committed.orderId!)).toHaveLength(1);
      }, 60000);
    }

    it("keeps waiting while call is active past finalize cap and ignores VOICE_PBX_CALL_AUTHORITY_TTL_SECONDS", async () => {
      const { a, b } = await seededPeers();
      const { f, committed } = await commitVoiceOrderWithoutRecording(a);
      const prevTtl = process.env.VOICE_PBX_CALL_AUTHORITY_TTL_SECONDS;
      process.env.VOICE_PBX_CALL_AUTHORITY_TTL_SECONDS = "60";
      try {
        const ageSeconds =
          DEFAULT_VOICE_DISPATCH_RECORDING_FINALIZE_WAIT_MAX_MS / 1000 + 301;
        await h.pool!.query(
          `UPDATE voice.work_item
           SET created_at = now() - make_interval(secs => $2)
           WHERE command_id = $1 AND work_type = 'request_dispatch'`,
          [committed.commandId, ageSeconds],
        );

        const waiting = await runnerFor(b, f).runOnce({
          supportedTypes: ["request_dispatch"],
        });
        expect(waiting).toMatchObject({
          success: false,
          deferred: true,
          commandId: committed.commandId,
        });
        expect(waiting?.error).toMatch(/^VOICE_DISPATCH_WAITING_FOR_RECORDING/);

        const pendingRow = await h.pool!.query<{
          status: string;
          attempt: number;
        }>(
          `SELECT status, attempt
           FROM voice.work_item
           WHERE command_id = $1 AND work_type = 'request_dispatch'`,
          [committed.commandId],
        );
        expect(pendingRow.rows).toEqual([{ status: "pending", attempt: 0 }]);

        await readyToFinalize(a, f);
        expect(
          await runnerFor(
            a,
            f,
            undefined,
            undefined,
            simulatedRecorder(),
          ).runOnce({ supportedTypes: ["finalize_recording"] }),
        ).toMatchObject({ success: true });

        const dispatched = await runnerFor(b, f).runOnce({
          supportedTypes: ["request_dispatch"],
        });
        expect(dispatched).toMatchObject({
          success: true,
          result: { status: "offered", orderId: committed.orderId },
        });
        expect(await linkedRows(committed.orderId!)).toHaveLength(1);
      } finally {
        if (prevTtl === undefined) {
          delete process.env.VOICE_PBX_CALL_AUTHORITY_TTL_SECONDS;
        } else {
          process.env.VOICE_PBX_CALL_AUTHORITY_TTL_SECONDS = prevTtl;
        }
      }
    }, 60000);

    it("fails waiting request_dispatch after finalize wait cap elapses post-call and allows repairFailedWorkItem reset", async () => {
      const { a, b } = await seededPeers();
      const { f, committed } = await commitVoiceOrderWithoutRecording(a);
      await readyToFinalize(a, f);

      const postCallAgeSeconds =
        DEFAULT_VOICE_DISPATCH_RECORDING_FINALIZE_WAIT_MAX_MS / 1000 + 1;
      await h.pool!.query(
        `UPDATE voice.work_item
         SET created_at = now() - make_interval(secs => $2)
         WHERE voice_session_id = $1 AND work_type = 'finalize_recording'`,
        [f.request.voiceSessionId, postCallAgeSeconds],
      );
      await h.pool!.query(
        `UPDATE voice.session
         SET updated_at = now() - make_interval(secs => $2)
         WHERE voice_session_id = $1`,
        [f.request.voiceSessionId, postCallAgeSeconds],
      );

      const timedOut = await runnerFor(b, f).runOnce({
        supportedTypes: ["request_dispatch"],
      });
      expect(timedOut?.success).toBe(false);
      expect(timedOut?.error).toMatch(/^VOICE_DISPATCH_RECORDING_WAIT_TIMEOUT/);
      expect(timedOut?.error).toContain("after call end/finalize start");

      const workRow = await h.pool!.query<{
        work_id: string;
        status: string;
        lease_epoch: number;
      }>(
        `SELECT work_id, status, lease_epoch
         FROM voice.work_item
         WHERE command_id = $1 AND work_type = 'request_dispatch'`,
        [committed.commandId],
      );
      expect(workRow.rows[0]?.status).toBe("failed");

      await runnerFor(b, f).repairFailedWorkItem({
        workId: workRow.rows[0]!.work_id,
        requestId: `repair-finalize-timeout:${committed.commandId}`,
        actorId: "hosted-ci-ops",
        reason: "Reset post-call finalize wait window after ops review",
        expectedLeaseEpoch: workRow.rows[0]!.lease_epoch,
      });

      const reWaiting = await runnerFor(b, f).runOnce({
        supportedTypes: ["request_dispatch"],
      });
      expect(reWaiting).toMatchObject({ success: false, deferred: true });
      expect(await linkedRows(committed.orderId!)).toHaveLength(0);
    }, 60000);

    it("fails waiting request_dispatch when total wait cap is reached on an unclosed call and allows repairFailedWorkItem reset", async () => {
      const { a, b } = await seededPeers();
      const { f, committed } = await commitVoiceOrderWithoutRecording(a);

      const totalAgeSeconds =
        DEFAULT_VOICE_DISPATCH_RECORDING_WAIT_MAX_MS / 1000 + 1;
      await h.pool!.query(
        `UPDATE voice.work_item
         SET created_at = now() - make_interval(secs => $2)
         WHERE command_id = $1 AND work_type = 'request_dispatch'`,
        [committed.commandId, totalAgeSeconds],
      );

      const timedOut = await runnerFor(b, f).runOnce({
        supportedTypes: ["request_dispatch"],
      });
      expect(timedOut?.success).toBe(false);
      expect(timedOut?.error).toMatch(/^VOICE_DISPATCH_RECORDING_WAIT_TIMEOUT/);
      expect(timedOut?.error).toContain("since dispatch work creation");

      const workRow = await h.pool!.query<{
        work_id: string;
        status: string;
        lease_epoch: number;
      }>(
        `SELECT work_id, status, lease_epoch
         FROM voice.work_item
         WHERE command_id = $1 AND work_type = 'request_dispatch'`,
        [committed.commandId],
      );
      expect(workRow.rows[0]?.status).toBe("failed");

      await runnerFor(b, f).repairFailedWorkItem({
        workId: workRow.rows[0]!.work_id,
        requestId: `repair-total-timeout:${committed.commandId}`,
        actorId: "hosted-ci-ops",
        reason: "Reset total wait window after unclosed call investigation",
        expectedLeaseEpoch: workRow.rows[0]!.lease_epoch,
      });

      const reWaiting = await runnerFor(b, f).runOnce({
        supportedTypes: ["request_dispatch"],
      });
      expect(reWaiting).toMatchObject({ success: false, deferred: true });
      expect(await linkedRows(committed.orderId!)).toHaveLength(0);
    }, 60000);

    it("enforces single-field checkpoint verification and pinned no-fallback on real PostgreSQL", async () => {
      const { a } = await seededPeers();
      const { f } = await commitVoiceOrderWithoutRecording(a);
      let manifestVersion = 10;

      interface VariantRow {
        rec: string;
        hash: string;
        verified: string | null;
        manifest: Record<string, unknown>;
        coverage: {
          scope: {
            brandId: string;
            callId: string;
            recordingId: string;
            legId: string;
          };
          snapshotHash: string;
          readbackPlaybackId: string;
          mediaEpoch: number;
          startMs: number;
          endMs: number;
          confirmationReceipt?: {
            scope?: {
              brandId: string;
              callId: string;
              recordingId: string;
              legId: string;
            };
            snapshotHash?: string;
            readbackPlaybackId?: string;
            mediaEpoch?: number;
          };
        };
      }

      const insertCheckpoint = async (
        change: (r: VariantRow) => void,
        pin = true,
      ) => {
        const id = randomUUID();
        const rec = `SIM-v:${id}`;
        const checksum = "c".repeat(64);
        const scope = {
          brandId: f.authority.brandId,
          callId: f.callId,
          recordingId: rec,
          legId: `SIM-leg:${id}`,
        };
        const base = {
          snapshotHash: f.request.snapshotHash,
          readbackPlaybackId: f.playbackId,
          mediaEpoch: 0,
        };
        const r: VariantRow = {
          rec,
          hash: checksum,
          verified: new Date().toISOString(),
          manifest: {
            objectKey: `simulation/${id}`,
            objectVersion: "v1",
            checksum,
            byteLength: 2048,
            durableAt: new Date().toISOString(),
          },
          coverage: {
            scope: { ...scope },
            ...base,
            startMs: 0,
            endMs: 1500,
            confirmationReceipt: { scope: { ...scope }, ...base },
          },
        };
        change(r);
        await h.pool!.query(
          `INSERT INTO voice.recording_checkpoint (
             checkpoint_id, call_id, recording_id, manifest_version, manifest,
             manifest_hash, coverage, policy_version, verified_at
           ) VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7::jsonb,'uv-policy-20260906-v1',$8)`,
          [
            id,
            f.callId,
            r.rec,
            manifestVersion++,
            JSON.stringify(r.manifest),
            r.hash,
            JSON.stringify(r.coverage),
            r.verified,
          ],
        );
        if (pin) {
          await h.pool!.query(
            `UPDATE voice.confirmation SET recording_checkpoint_id = $2 WHERE confirmation_id = $1`,
            [f.request.confirmationId, id],
          );
        }
        return { id, rec };
      };

      const check = (
        arg: Partial<{
          callId: string;
          confirmationId: string;
          brandId: string;
          voiceSessionId: string | null;
        }> = {},
      ) =>
        readVerifiedConfirmationCheckpoint(h.pool! as never, {
          callId: f.callId,
          confirmationId: f.request.confirmationId,
          brandId: f.authority.brandId,
          voiceSessionId: f.request.voiceSessionId,
          ...arg,
        });

      const valid = await insertCheckpoint(() => {});
      expect(await check()).toEqual({
        checkpointId: valid.id,
        recordingId: valid.rec,
        recordingEvidenceRef: valid.id,
      });

      const variants: Array<
        [
          string,
          (r: VariantRow) => void,
          Partial<{
            callId: string;
            confirmationId: string;
            brandId: string;
            voiceSessionId: string | null;
          }>?,
        ]
      > = [
        [
          "unverified",
          (r) => {
            r.verified = null;
          },
        ],
        [
          "empty receipt",
          (r) => {
            r.coverage.confirmationReceipt = {};
          },
        ],
        [
          "missing receipt",
          (r) => {
            delete r.coverage.confirmationReceipt;
          },
        ],
        [
          "other brand in coverage scope only",
          (r) => {
            r.coverage.scope.brandId = "other-brand";
          },
        ],
        [
          "other brand in both scopes",
          (r) => {
            r.coverage.scope.brandId = "other-brand";
            r.coverage.confirmationReceipt!.scope!.brandId = "other-brand";
          },
        ],
        [
          "other recordingId in scope",
          (r) => {
            r.coverage.scope.recordingId = "other-rec";
            r.coverage.confirmationReceipt!.scope!.recordingId = "other-rec";
          },
        ],
        [
          "coverage.mediaEpoch mismatch only",
          (r) => {
            r.coverage.mediaEpoch = 9;
            r.coverage.confirmationReceipt!.mediaEpoch = 0;
          },
        ],
        [
          "confirmationReceipt.mediaEpoch mismatch only",
          (r) => {
            r.coverage.mediaEpoch = 0;
            r.coverage.confirmationReceipt!.mediaEpoch = 9;
          },
        ],
        [
          "coverage.snapshotHash mismatch only",
          (r) => {
            r.coverage.snapshotHash = "x";
          },
        ],
        [
          "coverage.readbackPlaybackId mismatch only",
          (r) => {
            r.coverage.readbackPlaybackId = randomUUID();
          },
        ],
        [
          "manifest_hash mismatch only",
          (r) => {
            r.hash = "d".repeat(64);
          },
        ],
        [
          "empty manifest only",
          (r) => {
            r.manifest = {};
          },
        ],
        [
          "invalid window (endMs <= startMs)",
          (r) => {
            r.coverage.endMs = 0;
          },
        ],
        [
          "valid row, other confirmationId",
          () => {},
          { confirmationId: randomUUID() },
        ],
        ["valid row, other callId", () => {}, { callId: "other-call" }],
      ];

      for (const [name, change, arg] of variants) {
        await insertCheckpoint(change);
        expect(
          await check(arg),
          `variant "${name}" must be rejected`,
        ).toBeNull();
      }

      // Pinned unverified checkpoint must not fall back to a newer valid checkpoint.
      const badPinned = await insertCheckpoint((r) => {
        r.verified = null;
      }, false);
      await insertCheckpoint(() => {}, false);
      await h.pool!.query(
        `UPDATE voice.confirmation SET recording_checkpoint_id = $2 WHERE confirmation_id = $1`,
        [f.request.confirmationId, badPinned.id],
      );
      expect(await check(), "pinned invalid must not fall back").toBeNull();
    }, 60000);
  },
);
