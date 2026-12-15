/**
 * Hosted VOICE-R03 gate. The W7 harness applies production migrations to an
 * isolated PostgreSQL database. Only the line/catalog, provider locations,
 * workload identity and caller audio are fixtures. Admission creates all
 * call/session data. No CRM patch, seeded proposal, receipt or order.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { VoiceAgentToolCall } from "@drts/contracts";
import { ServiceAreaService } from "../../../apps/api/src/modules/service-area/service-area.service";
import { ServiceProductService } from "../../../apps/api/src/modules/service-product/service-product.service";
import { VoiceBookingController } from "../../../apps/api/src/modules/voice-booking/voice-booking.controller";
import { VoiceBookingCommandService } from "../../../apps/api/src/modules/voice-booking/voice-booking-command.service";
import { VoiceBookingDraftService } from "../../../apps/api/src/modules/voice-booking/voice-booking-draft.service";
import { VoiceCheckpointRepository } from "../../../apps/api/src/modules/voice-booking/voice-checkpoint.repository";
import { VoiceEvidenceService } from "../../../apps/api/src/modules/voice-booking/voice-evidence.service";
import { VoiceLineScopeService } from "../../../apps/api/src/modules/voice-booking/voice-line-scope.service";
import { VoicePbxAdmissionService } from "../../../apps/api/src/modules/voice-booking/voice-pbx-admission.service";
import { VoicePolicyService } from "../../../apps/api/src/modules/voice-booking/voice-policy.service";
import { VoiceUsageService } from "../../../apps/api/src/modules/voice-booking/voice-usage.service";
import { VoiceBookingMetricsService } from "../../../apps/api/src/observability/voice-booking-metrics.service";
import { buildTrustedExecutionContext } from "../../../apps/voice-media-worker/src/server/voice-api-client";
import { captureR03CallerEvidence } from "../../unit/voice-r03-confirm-utterance-evidence-20261210/bridge-fixture";
import {
  createW7PgHarness,
  WORKLOAD_IDENTITY,
  type W7PgHarness,
} from "./w7-handoff-recovery/harness";

const databaseUrl = process.env.UV_BOOKING_TEST_DATABASE_URL;
const line = { providerAccountId: "fixture-trunk", dnis: "1001" };
const brandId = "fixture-brand";
const caller = "+12025550123";
const other = "+12025550124";

describe.skipIf(!databaseUrl)(
  "R03 caller-number admission (PostgreSQL)",
  () => {
    let pg: W7PgHarness;
    let api: VoiceBookingController;
    const readCase = vi.fn();
    const evaluateRefund = vi.fn();

    beforeAll(async () => {
      pg = await createW7PgHarness(databaseUrl!);
      const profileId = randomUUID();
      vi.stubEnv("VOICE_PBX_ROUTE_PROFILE_ID", profileId);
      vi.stubEnv("VOICE_PBX_ROUTE_PROFILE_VERSION", "1");
      await pg.pool.query(
        "INSERT INTO voice.resource_scope (brand_id, granted_by, runtime_mapping) VALUES ($1, 'fixture', $2::jsonb)",
        [
          brandId,
          JSON.stringify({
            runtimeProfileCode: "ordinary_taxi",
            serviceProductCode: "taxi_realtime",
          }),
        ],
      );
      const policy = new VoicePolicyService(pg.bookingRepo, pg.database);
      await policy.upsertLineBindingDurable(undefined, {
        ...line,
        brandId,
        operatingProfileId: "fixture",
      });
      await policy.publishRouteProfileDurable(undefined, {
        profileId,
        version: 1,
        languages: ["zh-TW"],
        models: {},
        capabilities: {},
        retryPolicy: {},
        humanFallback: {},
        recordingPolicy: {},
      });
      const admission = new VoicePbxAdmissionService(
        new VoiceLineScopeService(pg.bookingRepo),
        pg.bookingRepo,
        pg.capabilityService,
        policy,
      );
      const areas = new ServiceAreaService();
      const products = new ServiceProductService(pg.auditService);
      products.createServiceProduct({
        serviceProductType: "taxi_realtime",
        displayName: "Taxi",
        timing: "realtime",
        active: true,
        defaultBillingMode: "meter",
      });
      products.upsertRuntimeProfilePolicy({
        runtimeProfileCode: "ordinary_taxi",
        serviceProductCode: "taxi_realtime",
        active: true,
        effectiveFrom: "2026-01-01T00:00:00.000Z",
      });
      const drafts = new VoiceBookingDraftService(
        pg.bookingRepo,
        {} as never,
        areas,
        products,
      );
      const evidence = new VoiceEvidenceService(
        new VoiceCheckpointRepository(pg.database),
        pg.bookingRepo,
      );
      const commands = new VoiceBookingCommandService(
        pg.bookingRepo,
        evidence,
        products,
        areas,
      );
      api = new VoiceBookingController(
        new VoiceBookingMetricsService(),
        new VoiceUsageService(pg.bookingRepo),
        undefined,
        pg.capabilityService,
        pg.capabilityGuard,
        pg.sessionService,
        pg.bookingRepo,
        pg.authorizationService,
        pg.handoffService,
        undefined,
        undefined,
        undefined,
        pg.contactService,
        pg.sessionRepo,
        drafts,
        pg.confirmationService,
        undefined,
        admission,
        undefined,
        policy,
        evidence,
        commands,
        undefined,
        pg.ownedMobility,
        { getComplaintCaseForOps: readCase } as never,
        { evaluateVoiceRefundEligibility: evaluateRefund } as never,
      );
    }, 60_000);

    afterAll(async () => {
      vi.unstubAllEnvs();
      await pg?.close();
    }, 60_000);

    async function admit(phone?: string, providerCallId = randomUUID()) {
      return (
        await api.admitPbxCall(WORKLOAD_IDENTITY, {
          ...line,
          providerCallId,
          ...(phone === undefined ? {} : { assertedCallerPhone: phone }),
        })
      ).data;
    }

    type Call = Awaited<ReturnType<typeof admit>>;
    type Answer = Awaited<ReturnType<typeof captureR03CallerEvidence>>;

    async function execute(
      call: Call,
      toolCall: VoiceAgentToolCall,
      answer?: Answer,
    ) {
      const session = await pg.sessionService.getSession(call.sessionId);
      const {
        voiceSessionId,
        resourceScopeId,
        routeProfileVersion,
        leaseEpoch,
      } = session;
      const capability =
        toolCall.name === "list_bookings" || toolCall.name === "get_booking"
          ? pg.capabilityService.issue(WORKLOAD_IDENTITY, {
              voiceSessionId,
              resourceScopeId,
              routeProfileVersion,
              leaseEpoch,
              scopes: ["order_read_bound"],
            })
          : call.lineCapability;
      const trustedContext = buildTrustedExecutionContext({
        voiceSessionId,
        resourceScopeId,
        routeProfileVersion,
        leaseEpoch,
        sessionVersion: session.sessionVersion,
        providerCallId: session.providerCallId,
        executionRef: randomUUID(),
        inputEpoch: session.inputEpoch,
        lastProcessedInputSequence: session.lastAppliedControlSequence,
        providerConnectionGeneration:
          answer?.confirmationUtterance?.playbackGeneration ?? 1,
        ...answer,
      });
      const result = (
        await api.executeToolCall(
          voiceSessionId,
          { authorization: "Bearer " + capability.token },
          { toolCall, trustedContext },
        )
      ).data;
      expect(JSON.stringify(result).includes(caller)).toBe(false);
      return result;
    }

    async function confirmBooking(call: Call) {
      const voiceSessionId = call.sessionId;
      const taskRef = randomUUID();
      const expiresAt = new Date(Date.now() + 120_000).toISOString();
      async function stop(
        field: "pickup" | "dropoff",
        lat: number,
        lng: number,
      ) {
        const locationRef = randomUUID();
        const selectedCandidateRef = randomUUID();
        const label = "Synthetic " + field;
        await pg.bookingRepo.upsertLocationTask({
          voiceSessionId,
          taskRef,
          field,
          locationTaskRef: randomUUID(),
          resolutionState: "operationally_validated",
          currentClues: [],
          rejectedCandidateRefs: [],
          candidates: [],
          selectedCandidateRef,
          locationRef,
          locationKind: "street_address",
          operationalStatus: "eligible",
          pickupPlan: null,
          expiresAt,
          resolvedLocation: {
            rawText: label,
            selectedCandidateId: selectedCandidateRef,
            entranceId: null,
            resolutionVersion: "provider:now",
            validUntil: expiresAt,
            address: {
              address: label,
              normalizedAddress: label,
              lat,
              lng,
              coordinateSource: "provider_candidate",
              geocodeConfidence: "exact",
              resolvedAt: new Date().toISOString(),
            },
          },
        });
        return locationRef;
      }
      const prepared = await execute(call, {
        name: "prepare_booking",
        args: {
          task_ref: taskRef,
          timing: { mode: "on_demand" },
          passenger_count: 1,
          pickup_location_ref: await stop("pickup", 25.055, 121.525),
          dropoff_location_ref: await stop("dropoff", 25.0375, 121.5637),
        },
      });
      expect(prepared.outcome, prepared.error_code).toBe("ok");
      const proposal_ref = String(prepared.data.proposal_ref);
      const presented = await execute(call, {
        name: "present_confirmation",
        args: { proposal_ref },
      });
      expect(presented.outcome, presented.error_code).toBe("ok");
      const confirmationId = String(presented.data.confirmation_id);
      const answer = await captureR03CallerEvidence(
        voiceSessionId,
        confirmationId,
        async (playback) =>
          (
            await api.markConfirmationReadbackCompleted(
              voiceSessionId,
              confirmationId,
              { authorization: "Bearer " + call.lineCapability.token },
              playback,
            )
          ).data.armed,
      );
      return execute(
        call,
        {
          name: "respond_to_confirmation",
          args: { proposal_ref, decision: "confirm" },
        },
        answer,
      );
    }

    async function orderIds(callId: string) {
      const result = await pg.pool.query<{ order_id: string }>(
        "SELECT order_id FROM ops.phase1_owned_orders WHERE call_id = $1",
        [callId],
      );
      return result.rows.map((row) => row.order_id);
    }

    it("retains the first number, creates a confirmed order and denies another call from that number access to history", async () => {
      const id = randomUUID();
      const call = await admit(caller, id);
      const replay = await admit(other, id);
      expect(replay.sessionId).toBe(call.sessionId);
      expect(replay.lineBindingId).toBe(call.lineBindingId);
      expect(replay.brandId).toBe(brandId);
      expect(
        (await pg.sessionRepo.findAssertedCallerPhone(call.sessionId)) ===
          caller,
      ).toBe(true);
      const { session } = (await api.getSession(call.sessionId)).data;
      const contacts = await pg.contactService.getEffectiveContactsDurable(
        call.sessionId,
      );
      expect(contacts?.assertedCallerPhone === caller).toBe(true);
      expect(await orderIds(session.callId)).toEqual([]);
      const confirmed = await confirmBooking(call);
      expect(confirmed.outcome, confirmed.error_code).toBe("ok");
      expect(confirmed.data.receipt_status).toBe("succeeded");
      const booking_ref = String(confirmed.data.booking_ref);
      expect(await orderIds(session.callId)).toEqual([booking_ref]);
      const order = await pg.ordersRepo.findOrderById(booking_ref);
      expect(order?.passenger.phone === caller).toBe(true);
      expect(order?.bookingRequirements?.bookerContact.phone === caller).toBe(
        true,
      );
      expect(
        order?.bookingRequirements?.passengerContact.phone === caller,
      ).toBe(true);
      expect(
        (await execute(call, { name: "get_booking", args: { booking_ref } }))
          .outcome,
      ).toBe("ok");

      const next = await admit(caller);
      await api.getSession(next.sessionId);
      expect(next.sessionId).not.toBe(call.sessionId);
      const list = await execute(next, { name: "list_bookings", args: {} });
      expect(list.error_code).toBe("IDENTITY_REQUIRED");
      expect(list.data.bookings).toEqual([]);
      const attempts: VoiceAgentToolCall[] = [
        { name: "get_booking", args: { booking_ref } },
        {
          name: "prepare_booking_change",
          args: { booking_ref, changes: { passenger_count: 2 } },
        },
        { name: "prepare_booking_cancellation", args: { booking_ref } },
        { name: "prepare_refund", args: { booking_ref, reason: "fixture" } },
        { name: "get_customer_case", args: { case_ref: "foreign-case" } },
      ];
      for (const attempt of attempts) {
        const denied = await execute(next, attempt);
        expect(denied.error_code, attempt.name).toBe("RESOURCE_NOT_ACCESSIBLE");
        expect(Object.keys(denied.data)).toEqual([]);
      }
      expect(readCase).not.toHaveBeenCalled();
      expect(evaluateRefund).not.toHaveBeenCalled();
    }, 30_000);

    it("keeps a legacy missing caller unknown on retry and refuses confirmation with zero orders", async () => {
      const id = randomUUID();
      const call = await admit(undefined, id);
      const replay = await admit(caller, id);
      expect(replay.sessionId).toBe(call.sessionId);
      expect(
        (await pg.sessionRepo.findAssertedCallerPhone(call.sessionId)) === null,
      ).toBe(true);
      const { session } = (await api.getSession(call.sessionId)).data;
      const rejected = await confirmBooking(replay);
      expect(rejected.error_code).toBe("IDENTITY_REQUIRED");
      expect(await orderIds(session.callId)).toEqual([]);
    }, 30_000);

    it("does not persist contact revisions without the configured encryption key", async () => {
      const call = await admit(caller);
      const key = process.env.VOICE_DIALOGUE_SNAPSHOT_ENCRYPTION_KEY;
      try {
        delete process.env.VOICE_DIALOGUE_SNAPSHOT_ENCRYPTION_KEY;
        await expect(api.getSession(call.sessionId)).rejects.toMatchObject({
          code: "VOICE_CONTACT_REVISION_ENCRYPTION_UNCONFIGURED",
        });
        expect(
          await pg.sessionRepo.listContactRoleRevisions(call.sessionId),
        ).toHaveLength(0);
      } finally {
        process.env.VOICE_DIALOGUE_SNAPSHOT_ENCRYPTION_KEY = key!;
      }
    });
  },
);
