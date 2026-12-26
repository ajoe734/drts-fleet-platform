/**
 * DEV-FIX-2F622F45761AA8DE: Real PostgreSQL regression tests verifying that
 * voice-created and voice-changed scheduled reservations carry valid
 * `reservationHoldStatus`, `reservationHoldId`, `reservationHoldExpiresAt`, and
 * reservation windows across all three entry points:
 *   1. `prepareVoiceOrder` (via `VoiceCommandRunnerService`)
 *   2. `create_booking` (via `VoiceDomainToolPorts.executeToolCall`, including rebooking)
 *   3. `change_booking` (via `VoiceDomainToolPorts.executeToolCall`)
 *
 * Also verifies:
 *   - Confirmation retry idempotency (1 order row, 1 reservationHoldId)
 *   - Supply assignment (`released`) with `taxi_reservation` enabled and default rejection when disabled
 *   - No-supply before confirmation window (`redispatch_queue`), at/inside 30m window (`exception_hold`)
 *   - Scheduler sweep escalates `redispatch_queue` -> `exception_hold` once only
 *   - Cancellation (`released`) and refusal of subsequent dispatch
 *   - Dispatched/underway order timing change never reverts hold status to `requested`
 *   - `RESERVATION_HOLD_VALID_TRANSITIONS` matches origin/dev (including `a83b829c`)
 *
 * External boundaries mocked (per AI_COLLABORATION_GUIDE.md §0.7):
 *   - Supply lookup in `RegulatoryRegistryService` (synthetic candidate or empty list)
 *   - Geo service-area evaluator (deterministic serviceable result via W7 harness)
 *   - Telephony / readback audio playback (synthetic caller evidence via `captureR03CallerEvidence`)
 *
 * Requires explicit `UV_BOOKING_TEST_DATABASE_URL` (never falls back to
 * `DATABASE_URL`).
 */
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import {
  RESERVATION_HOLD_VALID_TRANSITIONS,
  VoiceCapabilityTokenClaimsSchema,
  type OwnedOrderRecord,
  type VoiceAgentToolCall,
} from "@drts/contracts";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { AuditNotificationService } from "../../../apps/api/src/modules/audit-notification/audit-notification.service";
import { OwnedMobilityRepository } from "../../../apps/api/src/modules/owned-mobility/owned-mobility.repository";
import { OwnedMobilityService } from "../../../apps/api/src/modules/owned-mobility/owned-mobility.service";
import { OwnedMobilityTaskEventsService } from "../../../apps/api/src/modules/owned-mobility/owned-mobility-task-events.service";
import { prepareVoiceOrder } from "../../../apps/api/src/modules/owned-mobility/voice-order-preparation";
import { ServiceAreaService } from "../../../apps/api/src/modules/service-area/service-area.service";
import { ServiceProductService } from "../../../apps/api/src/modules/service-product/service-product.service";
import { EligibilityContextResolver } from "../../../apps/api/src/modules/vehicle-eligibility/eligibility-context-resolver.service";
import { RuntimeEligibilityEvaluator } from "../../../apps/api/src/modules/vehicle-eligibility/runtime-eligibility-evaluator.service";
import { VehicleEligibilityService } from "../../../apps/api/src/modules/vehicle-eligibility/vehicle-eligibility.service";
import { buildVoiceBookingResultSmsBody } from "../../../apps/api/src/modules/voice-booking/voice-booking-result-sms";
import { captureR03CallerEvidence } from "../../unit/voice-r03-confirm-utterance-evidence-20261210/bridge-fixture";
import { createRebookLeg } from "./w7-rebook/caller-leg";
import {
  createW7PgHarness,
  type SeededSession,
  type W7PgHarness,
} from "./w7-handoff-recovery/harness";

const connectionString = process.env.UV_BOOKING_TEST_DATABASE_URL;

type ToolContext = Parameters<
  W7PgHarness["domainPorts"]["executeToolCall"]
>[1];

type Candidate = {
  driverId: string;
  vehicleId: string;
  etaMinutes: number;
  operatingArea: string;
  serviceBuckets: string[];
};

function requiredRef(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`Expected non-empty ref, got ${String(value)}`);
  }
  return value;
}

describe.skipIf(!connectionString)(
  "DEV-FIX-2F622F45761AA8DE: voice scheduled reservation hold on PostgreSQL",
  () => {
    let h: W7PgHarness;
    let regSchemaReady = false;
    const assignedVehicleLicenses = new Map<string, "taxi" | "multi_purpose_taxi">();
    let licenseLookupPatched = false;

    beforeAll(async () => {
      h = await createW7PgHarness(connectionString!);
    }, 180_000);

    afterAll(async () => {
      await h?.close();
    }, 30_000);

    afterEach(() => {
      vi.useRealTimers();
    });

    async function makeQualifiedDispatchInstance(
      orderId: string,
      supply: Candidate[],
      options: { enableTaxiReservation: boolean },
    ) {
      const nowIso = new Date().toISOString();
      const repo = new OwnedMobilityRepository(h.database);
      const auditService = new AuditNotificationService();
      const serviceProductService = new ServiceProductService(
        auditService,
        undefined,
      );
      serviceProductService.upsertRuntimeProfilePolicy({
        runtimeProfileCode: "ordinary_taxi",
        serviceProductCode: "taxi_realtime",
        active: true,
        effectiveFrom: "2026-01-01T00:00:00.000Z",
        effectiveUntil: null,
      });
      if (options.enableTaxiReservation) {
        serviceProductService.createServiceProduct({
          serviceProductId: "seed-taxi-reservation",
          serviceProductType: "taxi_reservation",
          displayName: "Taxi Reservation",
          timing: "reservation",
          active: true,
          allowedLicenseTypes: ["taxi", "multi_purpose_taxi"],
          meterRequired: true,
          fixedFareAllowed: false,
          defaultBillingMode: "meter",
          defaultProofRequirements: [],
        });
        serviceProductService.upsertRuntimeProfilePolicy({
          runtimeProfileCode: "ordinary_taxi",
          serviceProductCode: "taxi_reservation",
          active: true,
          effectiveFrom: "2026-01-01T00:00:00.000Z",
          effectiveUntil: null,
        });
      }
      const drivers = supply.map((c) => ({
        driverId: c.driverId,
        name: "PG Qualified Driver",
        supportedServiceBuckets: c.serviceBuckets,
        workState: "available",
        licensesValid: true,
        lifecycleStatus: "active",
        eligibilityBlockedReasons: [],
        dispatchEligible: true,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: nowIso,
        activatedAt: "2026-01-01T00:00:00.000Z",
        suspendedAt: null,
        retiredAt: null,
        profileUpdatedAt: "2026-01-01T00:00:00.000Z",
        deviceBindings: [],
      }));
      const vehicles = supply.map((c) => ({
        vehicleId: c.vehicleId,
        plateNo: "TPG-0001",
        licenseType: "multi_purpose_taxi" as const,
        operatingArea: c.operatingArea,
        supportedServiceBuckets: c.serviceBuckets,
        dispatchableFlag: true,
        exclusivityApproved: true,
        insuranceStatus: "valid",
        updatedAt: nowIso,
        supplyLifecycle: {
          contract: {
            contractId: `c-${c.vehicleId}`,
            lifecycleStatus: "active",
            startAt: "2026-01-01T00:00:00.000Z",
            endAt: null,
            updatedAt: nowIso,
          },
          insurance: {
            policyId: `p-${c.vehicleId}`,
            lifecycleStatus: "active",
            startAt: "2026-01-01T00:00:00.000Z",
            endAt: null,
            updatedAt: nowIso,
          },
          exclusivity: {
            lifecycleStatus: "approved",
            declarationStatus: "submitted",
            declarationFileId: `d-${c.vehicleId}`,
            reviewStatus: "approved",
            providerName: "DRTS",
            effectiveStart: "2026-01-01T00:00:00.000Z",
            effectiveEnd: null,
            reviewedAt: nowIso,
            updatedAt: nowIso,
          },
          dispatch: {
            eligible: true,
            blockedReasons: [],
            evaluatedAt: nowIso,
          },
          offboarding: {
            status: "none",
            reason: null,
            requestedAt: null,
            effectiveAt: null,
            completedAt: null,
            requestedBy: null,
            debrandingRequired: false,
            debrandingStatus: "not_required",
            debrandingDueAt: null,
            debrandingCompletedAt: null,
            debrandingTicketId: null,
            notes: null,
          },
          lastTrace: null,
        },
      }));
      const locations = supply.map((c) => ({
        driverId: c.driverId,
        lat: 25.055,
        lng: 121.525,
        accuracyM: 15,
        recordedAt: nowIso,
        updatedAt: nowIso,
      }));
      const registry = {
        prepareMatchingSuppressions: () => undefined,
        assertCurrentMatchingSuppressionClear: () => undefined,
        hasActiveMatchingSuppression: () => false,
        getEligibleCandidates: () =>
          supply.map((c, idx) => ({
            ...c,
            currentLocation: locations[idx]!,
          })),
        getVehicleDispatchability: () => true,
        getDriverAvailability: () => true,
        getVehicleLicenseType: (id: string) =>
          vehicles.find((v) => v.vehicleId === id)?.licenseType ?? null,
        getVehiclePassengerDisclosureProfile: () => null,
        getDriverPublicRegistrationCredential: () => null,
        listVehicles: () => vehicles,
        listDrivers: () => drivers,
        listLatestDriverLocations: () => locations,
      };
      const vehicleEligibilityService = new VehicleEligibilityService(
        registry as never,
        auditService,
        undefined,
        serviceProductService,
      );
      if (options.enableTaxiReservation) {
        vehicleEligibilityService.updateMatrix(
          {
            items: vehicleEligibilityService.listMatrix().map((item) =>
              item.licenseType === "multi_purpose_taxi"
                ? {
                    ...item,
                    supportedProducts: [
                      ...item.supportedProducts,
                      "taxi_reservation",
                    ],
                  }
                : item,
            ),
          },
          { actorId: "admin-pg-test", actorType: "platform_admin", tenantId: null },
        );
      }
      const contextResolver = new EligibilityContextResolver(
        registry as never,
        serviceProductService,
        vehicleEligibilityService,
      );
      const runtimeEligibilityEvaluator = new RuntimeEligibilityEvaluator(
        contextResolver,
        auditService,
        undefined,
      );
      const serviceAreaService = new ServiceAreaService(undefined, auditService);
      const service = new OwnedMobilityService(
        registry as never,
        auditService,
        {
          registerRecordingAttachmentListener: () => undefined,
          registerRecordingStateChangeListener: () => undefined,
        } as never,
        new OwnedMobilityTaskEventsService(new EventEmitter() as never),
        undefined,
        repo,
        undefined,
        vehicleEligibilityService,
        serviceProductService,
        undefined,
        runtimeEligibilityEvaluator,
        undefined,
        undefined,
        serviceAreaService,
      );
      await service.prepareOrderAction({ orderId });
      return service;
    }

    async function persistPreparedScheduledOrder(
      session: SeededSession,
      requestedAtIso: string,
      tag: string,
    ) {
      const nowIso = new Date().toISOString();
      const prepared = prepareVoiceOrder({
        commandId: randomUUID(),
        callId: session.callId,
        intentId: randomUUID(),
        resourceScopeId: session.scopeId,
        confirmationId: randomUUID(),
        recordingId: randomUUID(),
        checkpointId: randomUUID(),
        actorId: "actor_pg_hold",
        snapshotHash: `hash_${tag}_${randomUUID().slice(0, 8)}`,
        snapshot: {
          bookingQualification: {
            resourceScopeId: session.scopeId,
            scopeVersion: 1,
            runtimeProfileCode: "ordinary_taxi",
            serviceProductCode: "taxi_reservation",
            requestedAt: requestedAtIso,
            timeZone: "Asia/Taipei",
            timingMode: "scheduled",
            pickup: {
              address: {
                address: "台北市中山區測試上車點",
                lat: 25.055,
                lng: 121.525,
              },
            } as NonNullable<OwnedOrderRecord["bookingQualification"]>["pickup"],
            dropoff: {
              address: {
                address: "台北市信義區市府路1號",
                lat: 25.0375,
                lng: 121.5637,
              },
            } as NonNullable<OwnedOrderRecord["bookingQualification"]>["dropoff"],
            serviceArea: {
              decision: "serviceable",
              serviceProductType: "taxi_reservation",
              evaluatedAt: nowIso,
              stops: [
                {
                  kind: "pickup",
                  location: { lat: 25.055, lng: 121.525 },
                  serviceAreaCodes: ["TAIPEI_CORE"],
                  policyCodes: [],
                  geometryVersionRefs: ["service_area:TAIPEI_CORE:v1"],
                  decision: "serviceable",
                  reasonCodes: [],
                  reasonMessages: [],
                },
                {
                  kind: "dropoff",
                  location: { lat: 25.0375, lng: 121.5637 },
                  serviceAreaCodes: ["TAIPEI_CORE"],
                  policyCodes: [],
                  geometryVersionRefs: ["service_area:TAIPEI_CORE:v1"],
                  decision: "serviceable",
                  reasonCodes: [],
                  reasonMessages: [],
                },
              ],
              serviceAreaCodes: ["TAIPEI_CORE"],
              geometryVersionRefs: ["service_area:TAIPEI_CORE:v1"],
              reasonCodes: [],
              reasonMessages: [],
            } as NonNullable<OwnedOrderRecord["bookingQualification"]>["serviceArea"],
            validatedAt: nowIso,
            validUntil: new Date(Date.now() + 180_000).toISOString(),
          },
          bookingRequirements: {
            passengerCount: 1,
            luggageCount: 0,
            luggageSize: "standard",
            requiredCapabilities: [],
            bookerContact: { name: "Voice Caller", phone: "0912345678" },
            passengerContact: { name: "Voice Caller", phone: "0912345678" },
            driverContactRole: "passenger",
            policyVersion: "scope-v1",
            validationReference: `prop_${tag}`,
          },
        },
      });
      await h.ownedMobility.createVoiceOrder(prepared, `pg-seed-${tag}`);
      return prepared.orderId;
    }

    async function makeDispatchInstance(orderId: string, supply: Candidate[]) {
      const repo = new OwnedMobilityRepository(h.database);
      const service = new OwnedMobilityService(
        {
          prepareMatchingSuppressions: () => undefined,
          assertCurrentMatchingSuppressionClear: () => undefined,
          getEligibleCandidates: () => [...supply],
          getVehicleDispatchability: () => true,
          getDriverAvailability: () => true,
          getVehicleLicenseType: () => null,
          getVehiclePassengerDisclosureProfile: () => null,
          getDriverPublicRegistrationCredential: () => null,
          listVehicles: () => [],
          listDrivers: () => [],
        } as never,
        new AuditNotificationService(),
        {
          registerRecordingAttachmentListener: () => undefined,
          registerRecordingStateChangeListener: () => undefined,
        } as never,
        new OwnedMobilityTaskEventsService(new EventEmitter() as never),
        undefined,
        repo,
      );
      await service.prepareOrderAction({ orderId });
      return service;
    }

    async function buildContext(
      session: SeededSession,
      answer?: Awaited<ReturnType<typeof captureR03CallerEvidence>>,
    ): Promise<ToolContext> {
      const current = await h.sessionRepo.findSessionById(
        session.voiceSessionId,
      );
      if (!current) throw new Error("Missing seeded session");
      const scope = await h.bookingRepo.findResourceScopeById(session.scopeId);
      if (!scope) throw new Error("Missing seeded resource scope");
      const controlOwner =
        current.controlOwner === "ai" ||
        current.controlOwner === "human" ||
        current.controlOwner === "coordinator"
          ? current.controlOwner
          : (() => {
              throw new Error(
                `Unexpected controlOwner in test session: ${current.controlOwner}`,
              );
            })();
      const nowSec = Math.floor(Date.now() / 1000);
      return {
        claims: VoiceCapabilityTokenClaimsSchema.parse({
          voiceSessionId: session.voiceSessionId,
          resourceScopeId: scope.scopeId,
          routeProfileVersion: current.routeProfileVersion,
          leaseEpoch: current.leaseEpoch,
          servicePrincipalId: "ai-principal-hold-test",
          iss: "r03-voice-scheduled-hold",
          aud: "voice-tool-gateway",
          iat: nowSec,
          exp: nowSec + 600,
          scopes: ["session_execute", "order_create_bound", "order_read_bound"],
        }),
        trustedContext: h.makeTrustedContext(session, {
          sessionVersion: current.sessionVersion,
          inputEpoch: current.inputEpoch,
          leaseEpoch: current.leaseEpoch,
          lastProcessedInputSequence: current.lastAppliedControlSequence,
          routeProfileVersion: current.routeProfileVersion,
          controlOwner,
          ...(answer ?? {}),
        }),
        authorizedOrderIds: await h.authorizationService.listAuthorizedOrderIds(
          session.voiceSessionId,
          scope.scopeId,
        ),
        signal: new AbortController().signal,
        verifiedCallScope: {
          lineBindingId: current.lineBindingId,
          resourceScope: scope,
        },
      };
    }

    async function seedEligibleStops(session: SeededSession, taskRef: string) {
      const makeStop = async (
        field: "pickup" | "dropoff",
        address: string,
        lat: number,
        lng: number,
      ) => {
        const locationRef = `loc_${field}_${randomUUID()}`;
        const validUntil = new Date(Date.now() + 180_000).toISOString();
        const saved = await h.bookingRepo.upsertLocationTask({
          voiceSessionId: session.voiceSessionId,
          taskRef,
          field,
          locationTaskRef: `lt_${field}_${randomUUID()}`,
          resolutionState: "operationally_validated",
          currentClues: [],
          rejectedCandidateRefs: [],
          candidates: [],
          selectedCandidateRef: `cand_${field}`,
          locationRef,
          locationKind: "street_address",
          resolvedLocation: {
            rawText: address,
            selectedCandidateId: `cand_${field}`,
            entranceId: null,
            address: {
              address,
              lat,
              lng,
              resolvedAt: new Date().toISOString(),
              coordinateSource: "provider_candidate",
              geocodeConfidence: "exact",
            },
            resolutionVersion: "provider:hold-test",
            validUntil,
          },
          pickupPlan: { pickupPointRef: null },
          operationalStatus: "eligible",
          expiresAt: validUntil,
        });
        return requiredRef(saved?.locationRef);
      };
      return {
        pickup_location_ref: await makeStop(
          "pickup",
          "台北市中山區測試上車點",
          25.055,
          121.525,
        ),
        dropoff_location_ref: await makeStop(
          "dropoff",
          "台北市信義區市府路1號",
          25.0375,
          121.5637,
        ),
      };
    }

    async function confirmProposal(
      session: SeededSession,
      proposalRef: string,
    ) {
      const presented = await h.domainPorts.executeToolCall(
        { name: "present_confirmation", args: { proposal_ref: proposalRef } },
        await buildContext(session),
      );
      expect(presented.outcome, presented.error_message).toBe("ok");
      const confirmationId = requiredRef(presented.data.confirmation_id);
      const answer = await captureR03CallerEvidence(
        session.voiceSessionId,
        confirmationId,
        (playback) =>
          h.confirmationService.markProposalReadbackCompleted({
            voiceSessionId: session.voiceSessionId,
            confirmationId,
            ...playback,
          }),
      );
      const confirmed = await h.domainPorts.executeToolCall(
        {
          name: "respond_to_confirmation",
          args: { proposal_ref: proposalRef, decision: "confirm" },
        },
        await buildContext(session, answer),
      );
      return { confirmed, answer, confirmationId };
    }

    async function readRawOrder(orderId: string): Promise<OwnedOrderRecord> {
      const { rows } = await h.pool.query<{ record: OwnedOrderRecord }>(
        "SELECT record FROM ops.phase1_owned_orders WHERE order_id = $1",
        [orderId],
      );
      expect(rows).toHaveLength(1);
      return rows[0]!.record;
    }

    /** A phone reservation stored before orders carried a cancel deadline. */
    async function clearCancelDeadline(orderId: string) {
      await h.pool.query(
        `UPDATE ops.phase1_owned_orders
         SET record = record || '{"modifiableUntil":null,"cancelableUntil":null}'::jsonb
         WHERE order_id = $1`,
        [orderId],
      );
    }

    async function bindCallRecording(session: SeededSession) {
      await h.pool.query(
        `UPDATE crm.phase1_call_sessions
         SET record = record || $2::jsonb
         WHERE call_id = $1`,
        [
          session.callId,
          JSON.stringify({
            recordingState: "bound",
            recordingId: `rec-${session.callId}`,
            recordingEvidenceRef: `chk-${session.callId}`,
          }),
        ],
      );
    }

    async function assignTaxi(
      orderId: string,
      licenseType: "taxi" | "multi_purpose_taxi" = "taxi",
    ) {
      if (!regSchemaReady) {
        await h.pool.query(
          "CREATE SCHEMA IF NOT EXISTS reg; CREATE SCHEMA IF NOT EXISTS billing;",
        );
        await h.pool.query(
          readFileSync(
            new URL(
              "../../../infra/migrations/V0012__phase1_remaining_runtime_snapshots.sql",
              import.meta.url,
            ),
            "utf8",
          ),
        );
        regSchemaReady = true;
      }
      const vehicleId = randomUUID();
      const driverId = randomUUID();
      await h.pool.query(
        `INSERT INTO reg.phase1_registry_vehicles
         (vehicle_id, plate_no, operating_area, dispatchable_flag, insurance_status, updated_at, record)
         VALUES ($1, $3, 'test', true, 'valid', now(), $2::jsonb)`,
        [
          vehicleId,
          JSON.stringify({ vehicleId, licenseType }),
          `S-${vehicleId.slice(0, 8)}`,
        ],
      );
      assignedVehicleLicenses.set(vehicleId, licenseType);
      if (!licenseLookupPatched) {
        const eligibility = (
          h.domainPorts as unknown as {
            domain: {
              vehicleEligibility: {
                regulatoryRegistryService: {
                  getVehicleLicenseType?: (id: string) => string | null;
                };
              };
            };
          }
        ).domain.vehicleEligibility;
        const previousLookup =
          eligibility.regulatoryRegistryService.getVehicleLicenseType?.bind(
            eligibility.regulatoryRegistryService,
          );
        eligibility.regulatoryRegistryService.getVehicleLicenseType = (
          id: string,
        ) => assignedVehicleLicenses.get(id) ?? previousLookup?.(id) ?? null;
        licenseLookupPatched = true;
      }
      return h.ordersRepo.withTransaction(async (tx) => {
        const { order, assignment } =
          await h.ordersRepo.loadOrderCancellationForUpdate(tx, orderId);
        expect(assignment).toBeNull();
        const bundle = await (
          h.ownedMobility as unknown as {
            buildDispatchAssignmentBundle: (
              job: Record<string, unknown>,
              order: OwnedOrderRecord,
              vehicleId: string,
              driverId: string,
            ) => Promise<{
              order: OwnedOrderRecord;
              dispatchJob: unknown;
              assignment: {
                assignmentId: string;
                acceptanceDeadline?: string | null;
              };
              task: { taskId: string };
              dispatchAttempt: unknown;
              traceLogs: unknown[];
            }>;
          }
        ).buildDispatchAssignmentBundle(
          {
            dispatchJobId: randomUUID(),
            orderId,
            mode: "auto",
            status: "matching",
            createdAt: order.createdAt,
            updatedAt: order.updatedAt,
            latestEtaMinutes: null,
          },
          order,
          vehicleId,
          driverId,
        );
        await h.ordersRepo.persistOrderWorkflow(tx, {
          orders: [bundle.order],
          dispatchJobs: [bundle.dispatchJob as never],
          dispatchAssignments: [bundle.assignment as never],
          driverTasks: [bundle.task as never],
          dispatchAttempts: [bundle.dispatchAttempt as never],
          dispatchTraceLogs: bundle.traceLogs as never[],
        });
        const held = await h.ordersRepo.reserveDispatchResources(tx, {
          orderId,
          assignmentId: bundle.assignment.assignmentId,
          driverId,
          vehicleId,
          expiresAt: bundle.assignment.acceptanceDeadline ?? null,
        });
        expect(held).toHaveLength(2);
        return {
          assignmentId: bundle.assignment.assignmentId,
          taskId: bundle.task.taskId,
          driverId,
          vehicleId,
        };
      });
    }

    async function createViaTool(
      session: SeededSession,
      timing: Extract<
        VoiceAgentToolCall,
        { name: "prepare_booking" }
      >["args"]["timing"],
    ) {
      const taskRef = `task_${randomUUID()}`;
      const stops = await seedEligibleStops(session, taskRef);
      const prepared = await h.domainPorts.executeToolCall(
        {
          name: "prepare_booking",
          args: {
            task_ref: taskRef,
            ...stops,
            timing,
            passenger_count: 1,
            product_preference: "ordinary_taxi",
          },
        },
        await buildContext(session),
      );
      expect(prepared.outcome, prepared.error_message).toBe("ok");
      const proposalRef = requiredRef(prepared.data.proposal_ref);
      const { confirmed, answer } = await confirmProposal(session, proposalRef);
      expect(confirmed.outcome, confirmed.error_message).toBe("ok");
      const orderId = requiredRef(confirmed.data.booking_ref);
      return { orderId, proposalRef, answer, stops, taskRef };
    }

    it("keeps RESERVATION_HOLD_VALID_TRANSITIONS matching origin/dev (including a83b829c)", () => {
      expect(RESERVATION_HOLD_VALID_TRANSITIONS).toEqual({
        none: ["requested"],
        requested: ["released", "redispatch_queue", "exception_hold"],
        released: ["redispatch_queue", "exception_hold"],
        redispatch_queue: ["requested", "released", "exception_hold"],
        exception_hold: ["requested", "released"],
      });
    });

    it("prepareVoiceOrder persists requested hold and +30m window for scheduled bookings, none/nulls for on_demand", async () => {
      const scheduledSession = await h.seedSession();
      const requestedAtIso = new Date(
        Date.now() + 3 * 60 * 60_000,
      ).toISOString();
      const scheduledCmd = await h.prepareFormalBookingCommand(
        scheduledSession,
        { timingMode: "scheduled", requestedAtIso },
      );
      const scheduledAccepted = await scheduledCmd.accept();
      const scheduledExec = await scheduledCmd.runner
        .execute(scheduledAccepted.commandId)
        .catch(() => null);
      const scheduledOrderId =
        scheduledExec?.orderId ??
        (
          await h.pool.query<{ order_id: string }>(
            "SELECT order_id FROM ops.phase1_owned_orders WHERE call_id = $1",
            [scheduledSession.callId],
          )
        ).rows[0]?.order_id;
      expect(scheduledOrderId).toBeTruthy();
      const scheduled = await readRawOrder(scheduledOrderId!);
      expect(scheduled.dispatchSemantics).toBe("reservation");
      expect(scheduled.timingMode).toBe("scheduled");
      expect(scheduled.reservationHoldStatus).toBe("requested");
      expect(scheduled.reservationHoldId).toEqual(expect.any(String));
      expect(scheduled.reservationWindowStart).toBe(requestedAtIso);
      expect(scheduled.reservationWindowEnd).toBe(
        new Date(Date.parse(requestedAtIso) + 30 * 60_000).toISOString(),
      );
      expect(scheduled.reservationHoldExpiresAt).toBe(
        scheduled.reservationWindowEnd,
      );
      expect(
        buildVoiceBookingResultSmsBody({
          bookingStatus: "succeeded",
          orderId: scheduled.orderId,
          errorCode: null,
          order: scheduled,
        }),
      ).toContain("預約時間 ");

      const realtimeSession = await h.seedSession();
      const realtimeCmd = await h.prepareFormalBookingCommand(realtimeSession, {
        timingMode: "on_demand",
      });
      const realtimeAccepted = await realtimeCmd.accept();
      const realtimeExec = await realtimeCmd.runner
        .execute(realtimeAccepted.commandId)
        .catch(() => null);
      const realtimeOrderId =
        realtimeExec?.orderId ??
        (
          await h.pool.query<{ order_id: string }>(
            "SELECT order_id FROM ops.phase1_owned_orders WHERE call_id = $1",
            [realtimeSession.callId],
          )
        ).rows[0]?.order_id;
      expect(realtimeOrderId).toBeTruthy();
      const realtime = await readRawOrder(realtimeOrderId!);
      expect(realtime.dispatchSemantics).toBe("realtime");
      expect(realtime.timingMode).toBe("on_demand");
      expect(realtime.reservationHoldStatus).toBe("none");
      expect(realtime.reservationHoldId).toBeNull();
      expect(realtime.reservationHoldExpiresAt).toBeNull();
      expect(realtime.reservationWindowStart).toBeNull();
      expect(realtime.reservationWindowEnd).toBeNull();
    });

    it("create_booking creates requested hold for scheduled, none for on_demand, and retry returns same order & holdId", async () => {
      const scheduledSession = await h.seedSession();
      const pickupAt = new Date(Date.now() + 2 * 60 * 60_000).toISOString();
      const { orderId, proposalRef, answer } = await createViaTool(
        scheduledSession,
        {
          mode: "scheduled",
          pickup_at: pickupAt,
          time_zone: "Asia/Taipei",
        },
      );
      const first = await readRawOrder(orderId);
      expect(first.dispatchSemantics).toBe("reservation");
      expect(first.reservationHoldStatus).toBe("requested");
      expect(first.reservationHoldId).toEqual(expect.any(String));
      expect(first.reservationWindowStart).toBe(pickupAt);
      expect(first.reservationWindowEnd).toBe(
        new Date(Date.parse(pickupAt) + 30 * 60_000).toISOString(),
      );
      expect(first.reservationHoldExpiresAt).toBe(first.reservationWindowEnd);

      // Re-sending the exact same confirmation must not create a second order or holdId
      const replay = await h.domainPorts.executeToolCall(
        {
          name: "respond_to_confirmation",
          args: { proposal_ref: proposalRef, decision: "confirm" },
        },
        await buildContext(scheduledSession, answer),
      );
      expect(replay.outcome, replay.error_message).toBe("ok");
      expect(replay.data.booking_ref).toBe(orderId);
      const { rows: countRows } = await h.pool.query<{ cnt: number }>(
        "SELECT count(*)::int AS cnt FROM ops.phase1_owned_orders WHERE call_id = $1",
        [scheduledSession.callId],
      );
      expect(countRows[0]!.cnt).toBe(1);
      const afterReplay = await readRawOrder(orderId);
      expect(afterReplay.reservationHoldId).toBe(first.reservationHoldId);

      const realtimeSession = await h.seedSession();
      const rt = await createViaTool(realtimeSession, { mode: "on_demand" });
      const realtime = await readRawOrder(rt.orderId);
      expect(realtime.dispatchSemantics).toBe("realtime");
      expect(realtime.reservationHoldStatus).toBe("none");
      expect(realtime.reservationHoldId).toBeNull();
      expect(realtime.reservationHoldExpiresAt).toBeNull();
    });

    it("change_booking populates hold on on_demand->scheduled, preserves on notes-only edit, and clears on scheduled->on_demand", async () => {
      const session = await h.seedSession();
      const { orderId } = await createViaTool(session, { mode: "on_demand" });
      expect((await readRawOrder(orderId)).reservationHoldStatus).toBe("none");

      const pickupAt = new Date(Date.now() + 2 * 60 * 60_000).toISOString();
      const toScheduled = await h.domainPorts.executeToolCall(
        {
          name: "prepare_booking_change",
          args: {
            booking_ref: orderId,
            changes: {
              timing: {
                mode: "scheduled",
                pickup_at: pickupAt,
                time_zone: "Asia/Taipei",
              },
            },
          },
        },
        await buildContext(session),
      );
      expect(toScheduled.outcome, toScheduled.error_message).toBe("ok");
      expect(
        (await confirmProposal(session, requiredRef(toScheduled.data.proposal_ref)))
          .confirmed.outcome,
      ).toBe("ok");

      const scheduled = await readRawOrder(orderId);
      expect(scheduled.dispatchSemantics).toBe("reservation");
      expect(scheduled.reservationHoldStatus).toBe("requested");
      expect(scheduled.reservationHoldId).toEqual(expect.any(String));
      expect(scheduled.reservationWindowStart).toBe(pickupAt);
      expect(scheduled.reservationWindowEnd).toBe(
        new Date(Date.parse(pickupAt) + 30 * 60_000).toISOString(),
      );
      expect(scheduled.reservationHoldExpiresAt).toBe(
        scheduled.reservationWindowEnd,
      );

      // Notes-only edit must leave hold fields completely untouched
      const notesOnly = await h.domainPorts.executeToolCall(
        {
          name: "prepare_booking_change",
          args: {
            booking_ref: orderId,
            changes: { passenger_instructions: "請在東門等" },
          },
        },
        await buildContext(session),
      );
      expect(notesOnly.outcome, notesOnly.error_message).toBe("ok");
      expect(
        (await confirmProposal(session, requiredRef(notesOnly.data.proposal_ref)))
          .confirmed.outcome,
      ).toBe("ok");

      const afterNotes = await readRawOrder(orderId);
      expect(afterNotes.notes).toBe("請在東門等");
      expect(afterNotes.reservationHoldStatus).toBe("requested");
      expect(afterNotes.reservationHoldId).toBe(scheduled.reservationHoldId);
      expect(afterNotes.reservationHoldExpiresAt).toBe(
        scheduled.reservationHoldExpiresAt,
      );

      // Converting undispatched scheduled -> on_demand clears hold and windows
      const toRealtime = await h.domainPorts.executeToolCall(
        {
          name: "prepare_booking_change",
          args: {
            booking_ref: orderId,
            changes: { timing: { mode: "on_demand" } },
          },
        },
        await buildContext(session),
      );
      expect(toRealtime.outcome, toRealtime.error_message).toBe("ok");
      expect(
        (await confirmProposal(session, requiredRef(toRealtime.data.proposal_ref)))
          .confirmed.outcome,
      ).toBe("ok");

      const cleared = await readRawOrder(orderId);
      expect(cleared.dispatchSemantics).toBe("realtime");
      expect(cleared.reservationHoldStatus).toBe("none");
      expect(cleared.reservationHoldId).toBeNull();
      expect(cleared.reservationHoldExpiresAt).toBeNull();
      expect(cleared.reservationWindowStart).toBeNull();
      expect(cleared.reservationWindowEnd).toBeNull();
    });

    it("moves scheduled voice reservation to redispatch_queue without supply, releases on cancel, and refuses timing reversion on underway/assigned orders", async () => {
      const candidate: Candidate = {
        driverId: `drv-${randomUUID()}`,
        vehicleId: `veh-${randomUUID()}`,
        etaMinutes: 5,
        operatingArea: "taipei",
        serviceBuckets: ["standard_taxi"],
      };

      // 1. No supply before confirmation window -> redispatch_queue (no INVALID_HOLD_TRANSITION)
      // Use prepareFormalBookingCommand (prepareVoiceOrder) so the order carries
      // a genuine verified recording checkpoint (`recording_bound`) and clears
      // dispatch compliance gates without any mocking.
      const noSupplySession = await h.seedSession();
      const pickupAt2 = new Date(Date.now() + 3 * 60 * 60_000).toISOString();
      const noSupplyCmd = await h.prepareFormalBookingCommand(noSupplySession, {
        timingMode: "scheduled",
        requestedAtIso: pickupAt2,
      });
      const noSupplyAccepted = await noSupplyCmd.accept();
      const noSupplyExec = await noSupplyCmd.runner
        .execute(noSupplyAccepted.commandId)
        .catch(() => null);
      const queueId =
        noSupplyExec?.orderId ??
        (
          await h.pool.query<{ order_id: string }>(
            "SELECT order_id FROM ops.phase1_owned_orders WHERE call_id = $1",
            [noSupplySession.callId],
          )
        ).rows[0]?.order_id;
      expect(queueId).toBeTruthy();
      const noSupplySvc = await makeDispatchInstance(queueId!, []);
      try {
        const result = await noSupplySvc.executeAutoDispatch(queueId!);
        expect(result.status).toBe("no_supply");
        const queued = await readRawOrder(queueId!);
        expect(queued.status).toBe("redispatch_required");
        expect(queued.reservationHoldStatus).toBe("redispatch_queue");
      } finally {
        await noSupplySvc.onModuleDestroy();
      }

      // 2. Cancel scheduled reservation -> released & refuses subsequent dispatch
      const cancelSession = await h.seedSession();
      const pickupAt3 = new Date(Date.now() + 3 * 60 * 60_000).toISOString();
      const { orderId: cancelId } = await createViaTool(cancelSession, {
        mode: "scheduled",
        pickup_at: pickupAt3,
        time_zone: "Asia/Taipei",
      });
      const cancelSvc = await makeDispatchInstance(cancelId, [candidate]);
      try {
        await cancelSvc.cancelOwnedOrder(cancelId, {
          reason: "caller cancelled reservation",
        });
        const cancelled = await readRawOrder(cancelId);
        expect(cancelled.status).toBe("cancelled");
        expect(cancelled.reservationHoldStatus).toBe("released");
        await expect(async () =>
          cancelSvc.dispatchOrder(cancelId, { mode: "auto" }),
        ).rejects.toMatchObject({ code: "ORDER_NOT_READY_FOR_DISPATCH" });
      } finally {
        await cancelSvc.onModuleDestroy();
      }

      // 3. Underway (enroute_pickup) scheduled reservation rejects timing change and keeps released hold
      const underwaySession = await h.seedSession();
      const pickupAt4 = new Date(Date.now() + 3 * 60 * 60_000).toISOString();
      const { orderId: underwayId } = await createViaTool(underwaySession, {
        mode: "scheduled",
        pickup_at: pickupAt4,
        time_zone: "Asia/Taipei",
      });
      const beforeUnderway = await readRawOrder(underwayId);
      await h.pool.query(
        `UPDATE ops.phase1_owned_orders
         SET status = 'enroute_pickup',
             record = jsonb_set(
               jsonb_set(record, '{status}', '"enroute_pickup"'),
               '{reservationHoldStatus}', '"released"'
             )
         WHERE order_id = $1`,
        [underwayId],
      );
      const underwayChange = await h.domainPorts.executeToolCall(
        {
          name: "prepare_booking_change",
          args: {
            booking_ref: underwayId,
            changes: {
              timing: {
                mode: "scheduled",
                pickup_at: new Date(Date.now() + 5 * 60 * 60_000).toISOString(),
                time_zone: "Asia/Taipei",
              },
            },
          },
        },
        await buildContext(underwaySession),
      );
      expect(underwayChange.outcome).toBe("rejected");
      expect(underwayChange.error_code).toBe("ORDER_VERSION_CHANGED");
      const afterUnderway = await readRawOrder(underwayId);
      expect(afterUnderway.reservationHoldStatus).toBe("released");
      expect(afterUnderway.reservationHoldId).toBe(
        beforeUnderway.reservationHoldId,
      );

      // 4. Assigned scheduled reservation with released hold never reverts to requested on timing change
      const assignedSession = await h.seedSession();
      await bindCallRecording(assignedSession);
      const pickupAt5 = new Date(Date.now() + 3 * 60 * 60_000).toISOString();
      const { orderId: assignedId } = await createViaTool(assignedSession, {
        mode: "scheduled",
        pickup_at: pickupAt5,
        time_zone: "Asia/Taipei",
      });
      const assignedRecord = await assignTaxi(assignedId);
      const beforeAssigned = await readRawOrder(assignedId);
      expect(beforeAssigned.status).toBe("assigned");
      expect(beforeAssigned.reservationHoldStatus).toBe("released");
      expect(beforeAssigned.reservationHoldId).toEqual(expect.any(String));

      const movedPickupAt = new Date(Date.now() + 5 * 60 * 60_000).toISOString();
      const assignedChange = await h.domainPorts.executeToolCall(
        {
          name: "prepare_booking_change",
          args: {
            booking_ref: assignedId,
            changes: {
              timing: {
                mode: "scheduled",
                pickup_at: movedPickupAt,
                time_zone: "Asia/Taipei",
              },
            },
          },
        },
        await buildContext(assignedSession),
      );
      expect(assignedChange.outcome, assignedChange.error_message).toBe("ok");
      const { confirmed: assignedConfirmed } = await confirmProposal(
        assignedSession,
        requiredRef(assignedChange.data.proposal_ref),
      );
      expect(assignedConfirmed.outcome, assignedConfirmed.error_message).toBe(
        "ok",
      );
      const afterAssigned = await readRawOrder(assignedId);
      expect(afterAssigned.status).toBe("assigned");
      expect(afterAssigned.reservationHoldStatus).toBe("released");
      expect(afterAssigned.reservationHoldId).toBe(
        beforeAssigned.reservationHoldId,
      );
      expect(afterAssigned.reservationWindowStart).toBe(movedPickupAt);
      expect(afterAssigned.reservationWindowEnd).toBe(
        new Date(Date.parse(movedPickupAt) + 30 * 60_000).toISOString(),
      );

      // Driver rejection followed by no-supply redispatch moves hold to redispatch_queue
      const rejectSvc = await makeDispatchInstance(assignedId, []);
      try {
        await rejectSvc.applyDriverRejection(assignedRecord.taskId, {
          reasonCode: "too_far",
        });
        expect((await readRawOrder(assignedId)).reservationHoldStatus).toBe(
          "released",
        );
      } finally {
        await rejectSvc.onModuleDestroy();
      }
      const redispatchSvc = await makeDispatchInstance(assignedId, []);
      try {
        const res = await redispatchSvc.executeAutoDispatch(assignedId);
        expect(res.status).toBe("no_supply");
        expect(await readRawOrder(assignedId)).toMatchObject({
          status: "redispatch_required",
          reservationHoldStatus: "redispatch_queue",
          reservationHoldId: beforeAssigned.reservationHoldId,
        });
      } finally {
        await redispatchSvc.onModuleDestroy();
      }
    });

    it("assigned on_demand changed to scheduled receives a released hold and supports both no-supply and with-supply redispatch after rejection", async () => {
      // Sub-case 1a: no supply after rejection -> redispatch_queue (no INVALID_HOLD_TRANSITION)
      const noSupplySession = await h.seedSession();
      await bindCallRecording(noSupplySession);
      const { orderId: noSupplyId } = await createViaTool(noSupplySession, {
        mode: "on_demand",
      });
      const assigned1 = await assignTaxi(noSupplyId);
      const before1 = await readRawOrder(noSupplyId);
      expect(before1).toMatchObject({
        status: "assigned",
        dispatchSemantics: "realtime",
        reservationHoldStatus: "none",
        reservationHoldId: null,
        reservationHoldExpiresAt: null,
      });

      const pickup1 = new Date(Date.now() + 3 * 60 * 60_000).toISOString();
      const prep1 = await h.domainPorts.executeToolCall(
        {
          name: "prepare_booking_change",
          args: {
            booking_ref: noSupplyId,
            changes: {
              timing: {
                mode: "scheduled",
                pickup_at: pickup1,
                time_zone: "Asia/Taipei",
              },
            },
          },
        },
        await buildContext(noSupplySession),
      );
      expect(prep1.outcome, prep1.error_message).toBe("ok");
      const { confirmed: confirmed1 } = await confirmProposal(
        noSupplySession,
        requiredRef(prep1.data.proposal_ref),
      );
      expect(confirmed1.outcome, confirmed1.error_message).toBe("ok");

      const after1 = await readRawOrder(noSupplyId);
      expect(after1).toMatchObject({
        status: "assigned",
        dispatchSemantics: "reservation",
        serviceProductCode: "taxi_reservation",
        reservationHoldStatus: "released",
        reservationWindowStart: pickup1,
        reservationWindowEnd: new Date(
          Date.parse(pickup1) + 30 * 60_000,
        ).toISOString(),
      });
      expect(after1.reservationHoldId).toEqual(expect.any(String));
      expect(after1.reservationHoldExpiresAt).toEqual(expect.any(String));

      const reject1 = await makeDispatchInstance(noSupplyId, []);
      try {
        await reject1.applyDriverRejection(assigned1.taskId, {
          reasonCode: "too_far",
        });
        expect(await readRawOrder(noSupplyId)).toMatchObject({
          status: "redispatch_required",
          reservationHoldStatus: "released",
          reservationHoldId: after1.reservationHoldId,
        });
      } finally {
        await reject1.onModuleDestroy();
      }
      const redispatch1 = await makeDispatchInstance(noSupplyId, []);
      try {
        const res1 = await redispatch1.executeAutoDispatch(noSupplyId);
        expect(res1.status).toBe("no_supply");
        expect(await readRawOrder(noSupplyId)).toMatchObject({
          status: "redispatch_required",
          reservationHoldStatus: "redispatch_queue",
          reservationHoldId: after1.reservationHoldId,
        });
      } finally {
        await redispatch1.onModuleDestroy();
      }

      // Sub-case 1b: eligible supply after rejection -> offered / assigned with released hold preserved
      const supplySession = await h.seedSession();
      await bindCallRecording(supplySession);
      const { orderId: supplyId } = await createViaTool(supplySession, {
        mode: "on_demand",
      });
      const assigned2 = await assignTaxi(supplyId);
      const pickup2 = new Date(Date.now() + 3 * 60 * 60_000).toISOString();
      const prep2 = await h.domainPorts.executeToolCall(
        {
          name: "prepare_booking_change",
          args: {
            booking_ref: supplyId,
            changes: {
              timing: {
                mode: "scheduled",
                pickup_at: pickup2,
                time_zone: "Asia/Taipei",
              },
            },
          },
        },
        await buildContext(supplySession),
      );
      expect(prep2.outcome, prep2.error_message).toBe("ok");
      const { confirmed: confirmed2 } = await confirmProposal(
        supplySession,
        requiredRef(prep2.data.proposal_ref),
      );
      expect(confirmed2.outcome, confirmed2.error_message).toBe("ok");

      const after2 = await readRawOrder(supplyId);
      expect(after2.reservationHoldStatus).toBe("released");
      expect(after2.reservationHoldId).toEqual(expect.any(String));

      const reject2 = await makeDispatchInstance(supplyId, []);
      try {
        await reject2.applyDriverRejection(assigned2.taskId, {
          reasonCode: "too_far",
        });
      } finally {
        await reject2.onModuleDestroy();
      }
      const replacementCandidate: Candidate = {
        driverId: `drv-pg-repl-${randomUUID().slice(0, 8)}`,
        vehicleId: `veh-pg-repl-${randomUUID().slice(0, 8)}`,
        etaMinutes: 5,
        operatingArea: "taipei",
        serviceBuckets: ["standard_taxi"],
      };
      const redispatch2 = await makeQualifiedDispatchInstance(
        supplyId,
        [replacementCandidate],
        { enableTaxiReservation: true },
      );
      try {
        const res2 = await redispatch2.executeAutoDispatch(supplyId);
        expect(res2.status).toBe("offered");
        expect(res2.driverId).toBe(replacementCandidate.driverId);
        expect(await readRawOrder(supplyId)).toMatchObject({
          status: "assigned",
          reservationHoldStatus: "released",
          reservationHoldId: after2.reservationHoldId,
        });
      } finally {
        await redispatch2.onModuleDestroy();
      }
    });

    it("rejects change_booking on exception_hold reservations with handoff while keeping ops resolution and cancellation intact", async () => {
      const opsIdentity = {
        actorId: "ops-1",
        actorType: "ops_user",
        roles: ["ops_user"],
        roleFamilies: ["ops"],
        scopes: [],
        realm: "ops",
        tenantId: null,
      } as never;
      const releaseCmd = {
        resolution: "release_to_dispatch",
        operatorId: "ops-1",
        reason: "manual release after rejected change",
        traceId: "trace-f2-release",
      } as never;

      // 1. Pre-confirmation rejection on exception_hold order + ops release -> assign
      const session1 = await h.seedSession();
      await bindCallRecording(session1);
      const soonPickup1 = new Date(Date.now() + 10 * 60_000).toISOString();
      const { orderId: id1 } = await createViaTool(session1, {
        mode: "scheduled",
        pickup_at: soonPickup1,
        time_zone: "Asia/Taipei",
      });
      const holdSvc1 = await makeDispatchInstance(id1, []);
      try {
        await holdSvc1.executeAutoDispatch(id1);
      } finally {
        await holdSvc1.onModuleDestroy();
      }
      const held1 = await readRawOrder(id1);
      expect(held1).toMatchObject({
        status: "exception_hold",
        reservationHoldStatus: "exception_hold",
      });
      expect(held1.exceptionHold).not.toBeNull();

      const rejectedPrep = await h.domainPorts.executeToolCall(
        {
          name: "prepare_booking_change",
          args: {
            booking_ref: id1,
            changes: { timing: { mode: "on_demand" } },
          },
        },
        await buildContext(session1),
      );
      expect(rejectedPrep.outcome).toBe("rejected");
      expect(rejectedPrep.error_code).toBe("ORDER_VERSION_CHANGED");
      expect(rejectedPrep.suggested_next_actions).toContain("request_handoff");
      expect(await readRawOrder(id1)).toMatchObject({
        status: "exception_hold",
        dispatchSemantics: "reservation",
        reservationHoldStatus: "exception_hold",
        reservationHoldId: held1.reservationHoldId,
      });

      const opsCandidate: Candidate = {
        driverId: `drv-pg-ops-${randomUUID().slice(0, 8)}`,
        vehicleId: `veh-pg-ops-${randomUUID().slice(0, 8)}`,
        etaMinutes: 5,
        operatingArea: "taipei",
        serviceBuckets: ["standard_taxi"],
      };
      const opsSvc = await makeQualifiedDispatchInstance(id1, [opsCandidate], {
        enableTaxiReservation: true,
      });
      try {
        const released = opsSvc.resolveExceptionHold(
          id1,
          releaseCmd,
          opsIdentity,
        );
        expect(released).toMatchObject({
          status: "ready_for_dispatch",
          reservationHoldStatus: "requested",
        });
        const assigned = await opsSvc.executeAutoDispatch(id1);
        expect(assigned.status).toBe("offered");
        expect(await readRawOrder(id1)).toMatchObject({
          status: "assigned",
          reservationHoldStatus: "released",
        });
      } finally {
        await opsSvc.onModuleDestroy();
      }

      // 2. Commit-time guard if order escalates to exception_hold after prepare_booking_change
      const session2 = await h.seedSession();
      await bindCallRecording(session2);
      const soonPickup2 = new Date(Date.now() + 10 * 60_000).toISOString();
      const { orderId: id2 } = await createViaTool(session2, {
        mode: "scheduled",
        pickup_at: soonPickup2,
        time_zone: "Asia/Taipei",
      });
      const earlyPrep = await h.domainPorts.executeToolCall(
        {
          name: "prepare_booking_change",
          args: {
            booking_ref: id2,
            changes: { timing: { mode: "on_demand" } },
          },
        },
        await buildContext(session2),
      );
      expect(earlyPrep.outcome, earlyPrep.error_message).toBe("ok");

      const holdSvc2 = await makeDispatchInstance(id2, []);
      try {
        await holdSvc2.executeAutoDispatch(id2);
      } finally {
        await holdSvc2.onModuleDestroy();
      }
      const { confirmed: rejectedConfirm } = await confirmProposal(
        session2,
        requiredRef(earlyPrep.data.proposal_ref),
      );
      expect(rejectedConfirm.outcome).toBe("rejected");
      expect(rejectedConfirm.error_code).toBe("ORDER_VERSION_CHANGED");
      expect(rejectedConfirm.suggested_next_actions).toContain(
        "request_handoff",
      );
      expect(await readRawOrder(id2)).toMatchObject({
        status: "exception_hold",
        dispatchSemantics: "reservation",
        reservationHoldStatus: "exception_hold",
      });

      // 3. This pickup is ten minutes away, so its 30-minute cancel deadline
      // has passed: neither path cancels it and the hold stays.
      const lateSvc = await makeDispatchInstance(id2, []);
      try {
        await expect(
          lateSvc.cancelOwnedOrder(id2, {
            reason: "caller cancelled in exception_hold",
          }),
        ).rejects.toMatchObject({ code: "ORDER_NOT_CANCELABLE" });
      } finally {
        await lateSvc.onModuleDestroy();
      }
      expect(await readRawOrder(id2)).toMatchObject({
        status: "exception_hold",
        reservationHoldStatus: "exception_hold",
      });

      // Cancelling an exception_hold reservation without a deadline (direct service + voice cancel) releases hold & leaves exception_hold_queue
      await clearCancelDeadline(id2);
      const cancelDirectSvc = await makeDispatchInstance(id2, []);
      try {
        await cancelDirectSvc.cancelOwnedOrder(id2, {
          reason: "caller cancelled in exception_hold",
        });
        expect(await readRawOrder(id2)).toMatchObject({
          status: "cancelled",
          reservationHoldStatus: "released",
        });
        expect(cancelDirectSvc.getOrder(id2).queueFamily).toBeNull();
        await expect(async () =>
          cancelDirectSvc.dispatchOrder(id2, { mode: "auto" }),
        ).rejects.toMatchObject({ code: "ORDER_NOT_READY_FOR_DISPATCH" });
        await expect(async () =>
          cancelDirectSvc.redispatchOrder(id2, {
            reasonCode: "retry_after_cancel",
          }),
        ).rejects.toMatchObject({ code: "ORDER_NOT_READY_FOR_DISPATCH" });
      } finally {
        await cancelDirectSvc.onModuleDestroy();
      }

      const session3 = await h.seedSession();
      await bindCallRecording(session3);
      const soonPickup3 = new Date(Date.now() + 10 * 60_000).toISOString();
      const { orderId: id3 } = await createViaTool(session3, {
        mode: "scheduled",
        pickup_at: soonPickup3,
        time_zone: "Asia/Taipei",
      });
      const holdSvc3 = await makeDispatchInstance(id3, []);
      try {
        await holdSvc3.executeAutoDispatch(id3);
      } finally {
        await holdSvc3.onModuleDestroy();
      }
      const latePrep = await h.domainPorts.executeToolCall(
        {
          name: "prepare_booking_cancellation",
          args: { booking_ref: id3 },
        },
        await buildContext(session3),
      );
      expect(latePrep.outcome).toBe("rejected");
      expect(latePrep.error_message).toContain("須由客服協調");
      expect((await readRawOrder(id3)).status).toBe("exception_hold");

      await clearCancelDeadline(id3);
      const cancelPrep = await h.domainPorts.executeToolCall(
        {
          name: "prepare_booking_cancellation",
          args: { booking_ref: id3 },
        },
        await buildContext(session3),
      );
      expect(cancelPrep.outcome, cancelPrep.error_message).toBe("ok");
      const { confirmed: cancelConfirmed } = await confirmProposal(
        session3,
        requiredRef(cancelPrep.data.proposal_ref),
      );
      expect(cancelConfirmed.outcome, cancelConfirmed.error_message).toBe("ok");
      expect(await readRawOrder(id3)).toMatchObject({
        status: "cancelled",
        reservationHoldStatus: "released",
      });
      const checkSvc3 = await makeDispatchInstance(id3, []);
      try {
        expect(checkSvc3.getOrder(id3).queueFamily).toBeNull();
        await expect(async () =>
          checkSvc3.dispatchOrder(id3, { mode: "auto" }),
        ).rejects.toMatchObject({ code: "ORDER_NOT_READY_FOR_DISPATCH" });
        await expect(async () =>
          checkSvc3.redispatchOrder(id3, {
            reasonCode: "retry_after_voice_cancel",
          }),
        ).rejects.toMatchObject({ code: "ORDER_NOT_READY_FOR_DISPATCH" });
      } finally {
        await checkSvc3.onModuleDestroy();
      }
    });

    it("rebooking via create_booking produces a scheduled replacement order with requested hold and window", async () => {
      // Mirrors w7-rebook/assigned-taxi.ts: an assigned taxi order whose
      // vehicle fits the original trip but not the requested 3-piece load
      // must rebook into `taxi_reservation` via `create_booking`.
      const session = await h.seedSession();
      const original = await createViaTool(session, { mode: "on_demand" });
      await assignTaxi(original.orderId, "taxi");

      const lookup = await h.domainPorts.executeToolCall(
        { name: "get_booking", args: { booking_ref: original.orderId } },
        await buildContext(session),
      );
      expect(lookup.outcome, lookup.error_message).toBe("ok");
      const replacementTaskRef = requiredRef(lookup.data.replacement_task_ref);
      const pickupAt = new Date(Date.now() + 2 * 60 * 60_000).toISOString();
      const changes = {
        timing: {
          mode: "scheduled" as const,
          pickup_at: pickupAt,
          time_zone: "Asia/Taipei" as const,
        },
        luggage_count: 3,
      };

      const changePrep = await h.domainPorts.executeToolCall(
        {
          name: "prepare_booking_change",
          args: {
            booking_ref: original.orderId,
            task_ref: replacementTaskRef,
            changes,
          },
        },
        await buildContext(session),
      );
      expect(changePrep.outcome, changePrep.error_message).toBe("ok");
      expect(changePrep.data.requires_rebooking).toBe(true);

      const newBooking = await h.domainPorts.executeToolCall(
        {
          name: "prepare_booking",
          args: {
            task_ref: replacementTaskRef,
            ...original.stops,
            ...changes,
            passenger_count: 1,
            product_preference: "taxi_reservation",
          },
        },
        await buildContext(session),
      );
      expect(newBooking.outcome, newBooking.error_message).toBe("ok");
      const replacementProposalRef = requiredRef(newBooking.data.proposal_ref);

      const cancelPrep = await h.domainPorts.executeToolCall(
        {
          name: "prepare_booking_cancellation",
          args: {
            booking_ref: original.orderId,
            task_ref: replacementTaskRef,
          },
        },
        await buildContext(session),
      );
      expect(cancelPrep.outcome, cancelPrep.error_message).toBe("ok");
      const cancelProposalRef = requiredRef(cancelPrep.data.proposal_ref);

      const leg = createRebookLeg(
        session.voiceSessionId,
        async () => (await buildContext(session)).trustedContext,
        (confirmationId, meta) =>
          h.confirmationService.markProposalReadbackCompleted({
            voiceSessionId: session.voiceSessionId,
            confirmationId,
            ...meta,
          }),
      );
      try {
        const presentCancel = await h.domainPorts.executeToolCall(
          {
            name: "present_confirmation",
            args: { proposal_ref: cancelProposalRef },
          },
          await buildContext(session),
        );
        expect(presentCancel.outcome, presentCancel.error_message).toBe("ok");
        const cancelAnswer = await leg.listen(presentCancel);
        const cancelConfirmed = await h.domainPorts.executeToolCall(
          {
            name: "respond_to_confirmation",
            args: { proposal_ref: cancelProposalRef, decision: "confirm" },
          },
          await buildContext(session, cancelAnswer),
        );
        expect(cancelConfirmed.outcome, cancelConfirmed.error_message).toBe(
          "ok",
        );

        const presentReplacement = await h.domainPorts.executeToolCall(
          {
            name: "present_confirmation",
            args: { proposal_ref: replacementProposalRef },
          },
          await buildContext(session),
        );
        expect(
          presentReplacement.outcome,
          presentReplacement.error_message,
        ).toBe("ok");
        const replacementAnswer = await leg.listen(presentReplacement);
        const replacementConfirmed = await h.domainPorts.executeToolCall(
          {
            name: "respond_to_confirmation",
            args: {
              proposal_ref: replacementProposalRef,
              decision: "confirm",
            },
          },
          await buildContext(session, replacementAnswer),
        );
        expect(
          replacementConfirmed.outcome,
          replacementConfirmed.error_message,
        ).toBe("ok");
        const newOrderId = requiredRef(replacementConfirmed.data.booking_ref);
        expect(newOrderId).not.toBe(original.orderId);
        const rebooked = await readRawOrder(newOrderId);
        expect(rebooked.dispatchSemantics).toBe("reservation");
        expect(rebooked.serviceProductCode).toBe("taxi_reservation");
        expect(rebooked.reservationHoldStatus).toBe("requested");
        expect(rebooked.reservationHoldId).toEqual(expect.any(String));
        expect(rebooked.reservationWindowStart).toBe(pickupAt);
        expect(rebooked.reservationWindowEnd).toBe(
          new Date(Date.parse(pickupAt) + 30 * 60_000).toISOString(),
        );
        expect(rebooked.reservationHoldExpiresAt).toBe(
          rebooked.reservationWindowEnd,
        );
      } finally {
        await leg.close();
      }
    });

    it("assigns eligible supply on PostgreSQL when taxi_reservation is enabled and releases hold; rejects when default inactive", async () => {
      const candidate: Candidate = {
        driverId: `drv-pg-ok-${randomUUID().slice(0, 8)}`,
        vehicleId: `veh-pg-ok-${randomUUID().slice(0, 8)}`,
        etaMinutes: 5,
        operatingArea: "taipei",
        serviceBuckets: ["standard_taxi"],
      };

      const enabledSession = await h.seedSession();
      const pickupEnabled = new Date(Date.now() + 2 * 3600_000).toISOString();
      const enabledOrderId = await persistPreparedScheduledOrder(
        enabledSession,
        pickupEnabled,
        "assign_ok",
      );
      const enabledSvc = await makeQualifiedDispatchInstance(
        enabledOrderId,
        [candidate],
        { enableTaxiReservation: true },
      );
      try {
        const result = await enabledSvc.executeAutoDispatch(enabledOrderId);
        expect(result.status).toBe("offered");
        expect(result.driverId).toBe(candidate.driverId);
        const persisted = await readRawOrder(enabledOrderId);
        expect(persisted.status).toBe("assigned");
        expect(persisted.reservationHoldStatus).toBe("released");
      } finally {
        await enabledSvc.onModuleDestroy();
      }

      const disabledSession = await h.seedSession();
      const pickupDisabled = new Date(Date.now() + 2 * 3600_000).toISOString();
      const disabledOrderId = await persistPreparedScheduledOrder(
        disabledSession,
        pickupDisabled,
        "assign_off",
      );
      const disabledSvc = await makeQualifiedDispatchInstance(
        disabledOrderId,
        [candidate],
        { enableTaxiReservation: false },
      );
      try {
        await expect(
          disabledSvc.executeAutoDispatch(disabledOrderId),
        ).rejects.toMatchObject({ code: "SERVICE_PRODUCT_INACTIVE" });
        const persisted = await readRawOrder(disabledOrderId);
        expect(persisted.status).toBe("ready_for_dispatch");
        expect(persisted.reservationHoldStatus).toBe("requested");
      } finally {
        await disabledSvc.onModuleDestroy();
      }
    });

    it("persists 30-minute confirmation window boundary outcomes and escalates redispatch_queue once via scheduler sweep on PostgreSQL", async () => {
      const baseNow = new Date("2026-12-26T08:00:00.000Z");
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(baseNow);

      const outSession = await h.seedSession();
      const outPickup = new Date(
        baseNow.getTime() + 30 * 60_000 + 1_000,
      ).toISOString();
      const outOrderId = await persistPreparedScheduledOrder(
        outSession,
        outPickup,
        "win_out",
      );
      const exactSession = await h.seedSession();
      const exactPickup = new Date(baseNow.getTime() + 30 * 60_000).toISOString();
      const exactOrderId = await persistPreparedScheduledOrder(
        exactSession,
        exactPickup,
        "win_exact",
      );
      const inSession = await h.seedSession();
      const inPickup = new Date(baseNow.getTime() + 10 * 60_000).toISOString();
      const inOrderId = await persistPreparedScheduledOrder(
        inSession,
        inPickup,
        "win_in",
      );

      const svc = await makeQualifiedDispatchInstance(outOrderId, [], {
        enableTaxiReservation: true,
      });
      try {
        await svc.prepareOrderAction({ orderId: exactOrderId });
        await svc.prepareOrderAction({ orderId: inOrderId });

        await svc.executeAutoDispatch(outOrderId);
        expect(await readRawOrder(outOrderId)).toMatchObject({
          status: "redispatch_required",
          reservationHoldStatus: "redispatch_queue",
          exceptionHold: null,
        });

        await svc.executeAutoDispatch(exactOrderId);
        expect(await readRawOrder(exactOrderId)).toMatchObject({
          status: "exception_hold",
          reservationHoldStatus: "exception_hold",
          exceptionHold: expect.objectContaining({
            reasonCode: "no_eligible_supply",
          }),
        });

        await svc.executeAutoDispatch(inOrderId);
        expect(await readRawOrder(inOrderId)).toMatchObject({
          status: "exception_hold",
          reservationHoldStatus: "exception_hold",
          exceptionHold: expect.objectContaining({
            reasonCode: "no_eligible_supply",
          }),
        });

        // Advance clock to exact 30m before `outPickup` -> escalate once only
        vi.setSystemTime(Date.parse(outPickup) - 30 * 60_000);
        const sweep1 = await svc.runDispatchSchedulerSweep();
        expect(sweep1.reservationHoldEscalations).toBe(1);
        expect(sweep1.failures).toBe(0);
        const afterSweep1 = await readRawOrder(outOrderId);
        expect(afterSweep1).toMatchObject({
          status: "exception_hold",
          reservationHoldStatus: "exception_hold",
          exceptionHold: expect.objectContaining({
            reasonCode: "confirmation_window_expired",
          }),
        });

        const sweep2 = await svc.runDispatchSchedulerSweep();
        expect(sweep2.reservationHoldEscalations).toBe(0);
        expect(sweep2.failures).toBe(0);
        const afterSweep2 = await readRawOrder(outOrderId);
        expect(afterSweep2.exceptionHold).toEqual(afterSweep1.exceptionHold);
      } finally {
        await svc.onModuleDestroy();
        vi.useRealTimers();
      }
    });
  },
);
