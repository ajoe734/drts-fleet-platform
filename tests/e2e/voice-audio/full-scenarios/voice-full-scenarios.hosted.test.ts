/**
 * Full-Scenario Real-PostgreSQL/PostGIS E2E Rehearsal Suite for AI Voice CS.
 *
 * Covers all 6 core inbound customer scenarios through the REAL
 * `VoiceToolGatewayService` (signed capability tokens, ownership/leaseEpoch
 * fencing, handoff_wait/human mode barriers), REAL `VoiceDomainToolPorts`,
 * REAL `VoiceLocationService`, REAL `VoiceConfirmationService`,
 * REAL `VoiceHandoffService`, REAL `ComplaintService`, REAL
 * `OwnedMobilityService`, and REAL PostGIS 16 migrations:
 *
 *   1. Ambiguous pickup location multi-turn disambiguation (search -> refine ->
 *      select + cross-task candidate reuse rejection VA-G11) + immediate
 *      booking (VA-B01 + VA-C02) + dispatch assignment SQL readback.
 *   2. Scheduled taxi_reservation (VA-B02) + early past-time rejection +
 *      booking time change (VA-B03) syncing order, assignment & driver task.
 *   3. Cancellation fee preview (VA-C01, zero mutation) on both fee-known and
 *      fee-unknown orders + confirmed cancellation (VA-B04) releasing all
 *      dispatch resources.
 *   4. Human handoff (VA-H01) -> handoff_wait blocks mutations (VA-H04) ->
 *      simulated agent takeover & media ACK (VA-H08) -> AI fenced ->
 *      simulated human resolves & returns control to AI -> durable event &
 *      enriched get_handoff_status -> AI seamlessly resumes full service!
 *   5. Direct contact driver (`contact_driver`, all 5 branches):
 *      unauthorized, no driver assigned, default UnavailableMaskedCallPort,
 *      simulated available MaskedCallPort (zero raw phone leak + DB event),
 *      closed order.
 *   6. Customer case creation (VA-B07), list_bookings/get_booking (VA-B06),
 *      and booking reject control (VA-C03, zero new order).
 *
 * Explicit test boundaries:
 *   - No live PSTN / Asterisk SIP / real human agent seat.
 *   - No live OpenAI / Gemini realtime WebSocket audio.
 *   - Geo HTTP responses are deterministic in-process stubs fed into the real
 *     `VoiceLocationService`.
 *   - Masked-call provider uses default `UnavailableMaskedCallPort` for branch
 *     5c and an explicit simulated `MaskedCallPort` for branch 5d.
 *
 * Requires explicit `UV_BOOKING_TEST_DATABASE_URL`.
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type {
  GeocodeCandidate,
  OwnedOrderRecord,
  TrustedExecutionContext,
  VoiceAgentToolCall,
  VoiceCapabilityScope,
  VoiceToolExecutionResult,
} from "@drts/contracts";
import { Reflector } from "../../../../apps/api/node_modules/@nestjs/core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { AUTH_ALLOWED_REALMS_KEY } from "../../../../apps/api/src/common/auth/auth.constants";
import type { BootstrapRequestIdentity } from "../../../../apps/api/src/common/auth/auth.types";
import { BootstrapAuthGuard } from "../../../../apps/api/src/common/auth/bootstrap-auth.guard";
import { ComplaintRepository } from "../../../../apps/api/src/modules/complaint/complaint.repository";
import { ComplaintService } from "../../../../apps/api/src/modules/complaint/complaint.service";
import type { GeoService } from "../../../../apps/api/src/modules/geo/geo.service";
import { VoiceLocationService } from "../../../../apps/api/src/modules/geo/voice-location.service";
import {
  UnavailableMaskedCallPort,
  type MaskedCallPort,
} from "../../../../apps/api/src/modules/multi-taxi/masked-call.port";
import { ServiceAreaService } from "../../../../apps/api/src/modules/service-area/service-area.service";
import { ServiceProductService } from "../../../../apps/api/src/modules/service-product/service-product.service";
import { VehicleEligibilityRepository } from "../../../../apps/api/src/modules/vehicle-eligibility/vehicle-eligibility.repository";
import { VehicleEligibilityService } from "../../../../apps/api/src/modules/vehicle-eligibility/vehicle-eligibility.service";
import { VoiceBookingDraftService } from "../../../../apps/api/src/modules/voice-booking/voice-booking-draft.service";
import { VoiceBookingCommandService } from "../../../../apps/api/src/modules/voice-booking/voice-booking-command.service";
import { VoiceBookingController } from "../../../../apps/api/src/modules/voice-booking/voice-booking.controller";
import { VoiceDomainToolPorts } from "../../../../apps/api/src/modules/voice-booking/voice-domain-tool-ports";
import type { PbxHandoffBridgeProof } from "../../../../apps/api/src/modules/voice-booking/voice-handoff.service";
import { VoiceToolGatewayService } from "../../../../apps/api/src/modules/voice-booking/voice-tool-gateway.service";
import type { AriChannel } from "../../../../apps/voice-media-worker/src/pbx/ari-events";
import { AriHttpClient } from "../../../../apps/voice-media-worker/src/pbx/ari-http-client";
import { PbxGateway } from "../../../../apps/voice-media-worker/src/pbx/pbx-gateway";
import type {
  PbxWebSocketEvent,
  PbxWebSocketLike,
} from "../../../../apps/voice-media-worker/src/pbx/pbx-websocket-transport";
import { captureR03CallerEvidence } from "../../../unit/voice-r03-confirm-utterance-evidence-20261210/bridge-fixture";
import {
  createW7PgHarness,
  DEFAULT_VOICE_CAPABILITY_SCOPES,
  WORKLOAD_IDENTITY,
  type SeededSession,
  type W7PgHarness,
} from "../../../integration/voice-customer-service/w7-handoff-recovery/harness";

const connectionString = process.env.UV_BOOKING_TEST_DATABASE_URL;
const HOUR = 60 * 60_000;
const RAW_DRIVER_PHONE = "0988123456";
const MASKED_PROXY_URI = "tel:+886285559900,,7742";

function requiredRef(value: unknown, label = "ref"): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`Expected non-empty ${label}, got ${String(value)}`);
  }
  return value;
}

const migration = (name: string) =>
  readFileSync(
    new URL(`../../../../infra/migrations/${name}`, import.meta.url),
    "utf8",
  );

function makeAmbiguousGeoStub(): GeoService {
  const east3: GeocodeCandidate = {
    candidateId: "cand-tpe-east3",
    providerCandidateId: "prov-tpe-east3",
    placeId: "place-tpe-east3",
    provider: "google",
    displayName: "台北車站東三門",
    address: "台北市中正區北平西路3號東三門",
    district: "中正區",
    location: { lat: 25.0478, lng: 121.518 },
    confidence: "exact",
    metadata: { entranceId: "east-3" },
  };
  const west3: GeocodeCandidate = {
    candidateId: "cand-tpe-west3",
    providerCandidateId: "prov-tpe-west3",
    placeId: "place-tpe-west3",
    provider: "google",
    displayName: "台北車站西三門",
    address: "台北市中正區忠孝西路一段49號西三門",
    district: "中正區",
    location: { lat: 25.0476, lng: 121.5162 },
    confidence: "exact",
    metadata: { entranceId: "west-3" },
  };
  const cityHall: GeocodeCandidate = {
    candidateId: "cand-city-hall",
    providerCandidateId: "prov-city-hall",
    placeId: "place-city-hall",
    provider: "google",
    displayName: "台北市政府市府路1號",
    address: "台北市信義區市府路1號",
    district: "信義區",
    location: { lat: 25.0375, lng: 121.5637 },
    confidence: "exact",
    metadata: { entranceId: "main" },
  };
  const all = [east3, west3, cityHall];

  return {
    health: () => ({ status: "healthy", failClosed: false, mode: "external" }),
    search: async (req: { query?: string; text?: string }) => {
      const q = `${req.query ?? ""} ${req.text ?? ""}`;
      if (q.includes("市府") || q.includes("市政府")) {
        return { degraded: false, candidates: [cityHall] };
      }
      if (q.includes("東三門") || q.includes("北平西路")) {
        return { degraded: false, candidates: [east3] };
      }
      return { degraded: false, candidates: [east3, west3] };
    },
    resolve: async (req: {
      candidateId?: string;
      providerCandidateId?: string | null;
      placeId?: string | null;
    }) => {
      const resolvedAt = new Date().toISOString();
      const matched =
        all.find(
          (c) =>
            (req.candidateId &&
              (c.candidateId === req.candidateId ||
                c.providerCandidateId === req.candidateId)) ||
            (req.providerCandidateId &&
              c.providerCandidateId === req.providerCandidateId) ||
            (req.placeId && c.placeId === req.placeId),
        ) ?? east3;
      return {
        provider: matched.provider,
        resolvedAt,
        address: {
          address: matched.address,
          normalizedAddress: matched.address,
          lat: matched.location!.lat,
          lng: matched.location!.lng,
          placeId: matched.placeId ?? null,
          providerCandidateId: matched.providerCandidateId ?? null,
          geocodeProvider: matched.provider,
          resolvedAt,
          coordinateSource: "provider_candidate" as const,
          geocodeConfidence: "exact" as const,
        },
      };
    },
  } as unknown as GeoService;
}

function taipeiTomorrowIso(hour: number, minute = 0): string {
  const nowTaipei = new Date(Date.now() + 8 * HOUR);
  nowTaipei.setUTCDate(nowTaipei.getUTCDate() + 1);
  const y = nowTaipei.getUTCFullYear();
  const m = String(nowTaipei.getUTCMonth() + 1).padStart(2, "0");
  const d = String(nowTaipei.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}T${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}:00+08:00`;
}

describe.skipIf(!connectionString)(
  "AI Voice CS Full-Scenario Real-PostGIS E2E Suite (6 inbound scenarios)",
  () => {
    let h: W7PgHarness;
    let complaints: ComplaintService;
    let locationService: VoiceLocationService;
    let geoStub: GeoService;
    let products: ServiceProductService;
    let vehicleEligibility: VehicleEligibilityService;
    let vehicleMatrix: VehicleEligibilityRepository;
    let bookingAreas: Pick<ServiceAreaService, "evaluate">;
    const assignedVehicleLicenses = new Map<
      string,
      "taxi" | "multi_purpose_taxi"
    >();

    beforeAll(async () => {
      h = await createW7PgHarness(connectionString!);

      // Ensure auxiliary schemas/migrations required for real driver assignment & complaints
      await h.pool.query(
        "CREATE SCHEMA IF NOT EXISTS reg; CREATE SCHEMA IF NOT EXISTS billing;",
      );
      await h.pool.query(
        migration("V0012__phase1_remaining_runtime_snapshots.sql"),
      );
      await h.pool.query(migration("V0123__complaint_command_identity.sql"));

      // Real complaints repository & service backed by Postgres
      complaints = new ComplaintService(
        h.auditService,
        new ComplaintRepository(h.database),
      );
      await complaints.onModuleInit();

      // Real VoiceLocationService with deterministic multi-candidate Geo HTTP boundary
      geoStub = makeAmbiguousGeoStub();
      locationService = new VoiceLocationService(geoStub);

      // Explicit product & eligibility setup (mirroring launch precondition:
      // taxi_reservation must be activated + enabled on vehicle supply)
      products = new ServiceProductService(h.auditService);
      for (const code of ["taxi_realtime", "taxi_reservation"] as const) {
        products.createServiceProduct({
          serviceProductType: code,
          displayName: code,
          timing: code === "taxi_reservation" ? "reservation" : "realtime",
          active: true,
          defaultBillingMode: "meter",
        });
        products.upsertRuntimeProfilePolicy({
          runtimeProfileCode: "ordinary_taxi",
          serviceProductCode: code,
          active: true,
          effectiveFrom: "2026-01-01T00:00:00.000Z",
        });
      }
      vehicleMatrix = new VehicleEligibilityRepository(h.database);
      vehicleEligibility = new VehicleEligibilityService(
        {
          getVehicleLicenseType: (id: string) =>
            assignedVehicleLicenses.get(id) ?? null,
        } as never,
        h.auditService,
        vehicleMatrix,
        products,
      );
      const capabilities = vehicleEligibility.listMatrix();
      for (const { supportedProducts } of capabilities) {
        if (
          supportedProducts.includes("taxi_realtime") &&
          !supportedProducts.includes("taxi_reservation")
        ) {
          supportedProducts.push("taxi_reservation");
        }
      }
      await vehicleMatrix.replaceAll(capabilities);

      bookingAreas = {
        evaluate: ({
          serviceProductType,
        }: Parameters<ServiceAreaService["evaluate"]>[0]) => ({
          decision: "serviceable",
          serviceProductType,
          evaluatedAt: new Date().toISOString(),
          stops: (["pickup", "dropoff"] as const).map((kind) => ({
            kind,
            location:
              kind === "pickup"
                ? { lat: 25.0478, lng: 121.518 }
                : { lat: 25.0375, lng: 121.5637 },
            decision: "serviceable",
            serviceAreaCodes: ["TAIPEI_METRO"],
            geometryVersionRefs: ["geo-e2e-v1"],
            policyCodes: ["policy-e2e-v1"],
            reasonCodes: [],
            reasonMessages: [],
          })),
          serviceAreaCodes: ["TAIPEI_METRO"],
          geometryVersionRefs: ["geo-e2e-v1"],
          reasonCodes: [],
          reasonMessages: [],
        }),
      } as unknown as Pick<ServiceAreaService, "evaluate">;
    }, 180_000);

    afterAll(async () => {
      await h?.close();
    }, 30_000);

    function buildPorts(
      maskedCallPort?: MaskedCallPort,
      ownedMobilityOverride?: typeof h.ownedMobility,
    ): VoiceDomainToolPorts {
      const drafts = new VoiceBookingDraftService(
        h.bookingRepo,
        locationService,
        bookingAreas as ServiceAreaService,
        products,
      );
      const commands = (
        h.domainPorts as unknown as {
          booking?: { commands?: VoiceBookingCommandService };
        }
      ).booking?.commands;
      return new VoiceDomainToolPorts(
        h.handoffToolPorts,
        geoStub,
        undefined,
        {
          sessions: h.sessionService,
          sessionRepository: h.sessionRepo,
          contacts: h.contactService,
          repository: h.bookingRepo,
          drafts,
          confirmation: h.confirmationService,
          credential: "e2e-full-scenarios-cred",
          ...(commands ? { commands } : {}),
        },
        undefined,
        undefined,
        {
          locationService,
          ownedMobility: ownedMobilityOverride ?? h.ownedMobility,
          ownedMobilityRepository: h.ordersRepo,
          complaints,
          products,
          vehicleEligibility,
          vehicleMatrix,
          otp: h.otpStub as never,
          callbacks: h.callbackService,
          handoffService: h.handoffService,
          ...(maskedCallPort ? { maskedCallPort } : {}),
        },
      );
    }

    async function callThroughGateway(
      session: SeededSession,
      ports: VoiceDomainToolPorts,
      toolCall: VoiceAgentToolCall,
      overrides?: Partial<TrustedExecutionContext>,
      scopes: readonly VoiceCapabilityScope[] = DEFAULT_VOICE_CAPABILITY_SCOPES,
    ): Promise<VoiceToolExecutionResult> {
      const current = await h.sessionRepo.findSessionById(
        session.voiceSessionId,
      );
      if (!current) throw new Error("Missing seeded session");
      const leaseEpoch = overrides?.leaseEpoch ?? current.leaseEpoch;
      const sessionVersion =
        overrides?.sessionVersion ?? current.sessionVersion;
      const inputEpoch = overrides?.inputEpoch ?? current.inputEpoch;
      const issued = h.capabilityService.issue(WORKLOAD_IDENTITY, {
        voiceSessionId: session.voiceSessionId,
        resourceScopeId: session.scopeId,
        routeProfileVersion: 1,
        leaseEpoch,
        scopes,
        ttlSeconds: 300,
      });
      const gateway = new VoiceToolGatewayService(
        h.capabilityGuard,
        h.bookingRepo,
        h.authorizationService,
        ports,
        {
          headers: { authorization: `Bearer ${issued.token}` },
          deadline: Date.now() + 25_000,
          signal: new AbortController().signal,
        },
      );
      return gateway.executeToolCall({
        toolCall,
        trustedContext: h.makeTrustedContext(session, {
          leaseEpoch,
          sessionVersion,
          inputEpoch,
          ...overrides,
        }),
      });
    }

    async function confirmProposal(
      session: SeededSession,
      ports: VoiceDomainToolPorts,
      proposalRef: string,
      decision: "confirm" | "reject" = "confirm",
    ) {
      const presented = await callThroughGateway(session, ports, {
        name: "present_confirmation",
        args: { proposal_ref: proposalRef },
      });
      expect(presented.outcome, presented.error_message).toBe("ok");
      const confirmationId = requiredRef(
        presented.data.confirmation_id,
        "confirmation_id",
      );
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
      const result = await callThroughGateway(
        session,
        ports,
        {
          name: "respond_to_confirmation",
          args: { proposal_ref: proposalRef, decision },
        },
        answer,
      );
      return { presented, confirmationId, answer, result };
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

    async function assignRealDriver(
      orderId: string,
      licenseType: "taxi" | "multi_purpose_taxi" = "taxi",
    ) {
      const vehicleId = randomUUID();
      const driverId = randomUUID();
      await h.pool.query(
        `INSERT INTO reg.phase1_registry_vehicles
         (vehicle_id, plate_no, operating_area, dispatchable_flag, insurance_status, updated_at, record)
         VALUES ($1, $2, 'taipei', true, 'valid', now(), $3::jsonb)`,
        [
          vehicleId,
          `E2E-${vehicleId.slice(0, 6)}`,
          JSON.stringify({ vehicleId, licenseType }),
        ],
      );
      assignedVehicleLicenses.set(vehicleId, licenseType);
      return h.ordersRepo.withTransaction(async (tx) => {
        const { order } = await h.ordersRepo.loadOrderCancellationForUpdate(
          tx,
          orderId,
        );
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
                driverId?: string;
                vehicleId?: string;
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
            latestEtaMinutes: 5,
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
        await h.ordersRepo.reserveDispatchResources(tx, {
          orderId,
          assignmentId: bundle.assignment.assignmentId,
          driverId,
          vehicleId,
          expiresAt: bundle.assignment.acceptanceDeadline ?? null,
        });
        const dispatchJobId = (bundle.dispatchJob as { dispatchJobId: string })
          .dispatchJobId;
        // Persist passenger assignment disclosure snapshot so resolvePersistedPassengerAssignmentDisclosure returns it
        await tx.query(
          `INSERT INTO ops.passenger_dispatch_disclosure_snapshots
             (snapshot_id, order_id, dispatch_job_id, assignment_id, assignment_version, record, created_at, superseded_at)
           VALUES ($1, $2, $3, $4, 1, $5::jsonb, now(), NULL)`,
          [
            randomUUID(),
            orderId,
            dispatchJobId,
            bundle.assignment.assignmentId,
            JSON.stringify({
              snapshotId: `snap_${bundle.assignment.assignmentId}`,
              orderId,
              dispatchJobId,
              assignmentId: bundle.assignment.assignmentId,
              assignmentVersion: 1,
              supersededAt: null,
              driver: {
                driverId,
                displayName: "王大明",
                registrationNumber: "E2E-REG-001",
                // Deliberately stored only inside internal snapshot, never exposed by contact_driver
                rawPhoneHint: RAW_DRIVER_PHONE,
              },
              vehicle: {
                vehicleId,
                plateNumber: `E2E-${vehicleId.slice(0, 6)}`,
                model: "Toyota Corolla Altis",
                color: "Yellow",
              },
            }),
          ],
        );
        return {
          driverId,
          vehicleId,
          assignmentId: bundle.assignment.assignmentId,
          taskId: bundle.task.taskId,
        };
      });
    }

    async function seedResolvedStops(
      session: SeededSession,
      taskRef: string,
    ): Promise<{ pickup_location_ref: string; dropoff_location_ref: string }> {
      const resolvedAt = new Date().toISOString();
      const validUntil = new Date(Date.now() + 30 * 60_000).toISOString();
      const makeStop = async (
        field: "pickup" | "dropoff",
        stop: {
          candidateId: string;
          providerCandidateId: string;
          placeId: string;
          entranceId: string;
          address: string;
          lat: number;
          lng: number;
        },
      ) => {
        const locationRef = `loc_${field}_${randomUUID().slice(0, 8)}`;
        const saved = await h.bookingRepo.upsertLocationTask({
          locationTaskRef: `lt_${field}_${randomUUID().slice(0, 8)}`,
          voiceSessionId: session.voiceSessionId,
          taskRef,
          field,
          resolutionState: "operationally_validated",
          currentClues: [],
          rejectedCandidateRefs: [],
          candidates: [],
          selectedCandidateRef: stop.candidateId,
          locationRef,
          locationKind: "street_address",
          resolvedLocation: {
            rawText: stop.address,
            selectedCandidateId: stop.candidateId,
            entranceId: stop.entranceId,
            address: {
              address: stop.address,
              normalizedAddress: stop.address,
              lat: stop.lat,
              lng: stop.lng,
              placeId: stop.placeId,
              providerCandidateId: stop.providerCandidateId,
              geocodeProvider: "google",
              resolvedAt,
              coordinateSource: "provider_candidate",
              geocodeConfidence: "exact",
            },
            resolutionVersion: `google:${resolvedAt}`,
            validUntil,
          },
          pickupPlan: { pickupPointRef: null },
          operationalStatus: "eligible",
          expiresAt: validUntil,
        });
        return requiredRef(saved?.locationRef, "locationRef");
      };
      return {
        pickup_location_ref: await makeStop("pickup", {
          candidateId: "cand-tpe-east3",
          providerCandidateId: "prov-tpe-east3",
          placeId: "place-tpe-east3",
          entranceId: "east-3",
          address: "台北市中正區北平西路3號東三門",
          lat: 25.0478,
          lng: 121.518,
        }),
        dropoff_location_ref: await makeStop("dropoff", {
          candidateId: "cand-city-hall",
          providerCandidateId: "prov-city-hall",
          placeId: "place-city-hall",
          entranceId: "main",
          address: "台北市信義區市府路1號",
          lat: 25.0375,
          lng: 121.5637,
        }),
      };
    }

    it("Scenario 1: ambiguous pickup disambiguation (search -> refine -> select + cross-task VA-G11) + immediate booking (VA-B01/VA-C02)", async () => {
      const session = await h.seedSession({ withCarrierLeg: true });
      await bindCallRecording(session);
      const ports = buildPorts();

      // Step 1a: vague pickup returns needs_input with multiple candidates
      const search1 = await callThroughGateway(session, ports, {
        name: "resolve_location",
        args: {
          mode: "search",
          field: "pickup",
          description: "台北車站附近",
          clues: { landmark: "台北車站" },
        },
      });
      expect(search1.outcome).toBe("needs_input");
      const pickupTaskRef = requiredRef(search1.data.task_ref, "task_ref");
      const locTaskRef = requiredRef(
        search1.data.location_task_ref,
        "location_task_ref",
      );
      const candidates1 =
        (search1.data.candidates as Array<Record<string, unknown>>) ?? [];
      expect(candidates1.length).toBeGreaterThanOrEqual(2);
      const version1 = Number(search1.data.resolution_version);

      // Step 1b: refine narrows down to East Gate 3
      const refined = await callThroughGateway(session, ports, {
        name: "resolve_location",
        args: {
          mode: "refine",
          field: "pickup",
          location_task_ref: locTaskRef,
          expected_resolution_version: version1,
          description: "台北車站東三門 北平西路",
          clue_updates: [
            { op: "set", field: "entrance_description", value: "東三門" },
          ],
          reject_candidate_refs: [requiredRef(candidates1[1]!.candidate_ref)],
        },
      });
      expect(["ok", "needs_input"]).toContain(refined.outcome);

      let pickupLocationRef: string;
      if (
        refined.outcome === "ok" &&
        typeof refined.data.location_ref === "string"
      ) {
        pickupLocationRef = refined.data.location_ref;
      } else {
        const refinedCands =
          (refined.data.candidates as Array<Record<string, unknown>>) ?? [];
        const selected = await callThroughGateway(session, ports, {
          name: "resolve_location",
          args: {
            mode: "select",
            field: "pickup",
            location_task_ref: locTaskRef,
            expected_resolution_version: Number(
              refined.data.resolution_version,
            ),
            candidate_ref: requiredRef(refinedCands[0]!.candidate_ref),
          },
        });
        expect(selected.outcome, selected.error_message).toBe("ok");
        pickupLocationRef = requiredRef(
          selected.data.location_ref,
          "pickup location_ref",
        );
      }

      // Step 1c: dropoff search on SAME task_ref
      const dropSearch = await callThroughGateway(session, ports, {
        name: "resolve_location",
        args: {
          mode: "search",
          task_ref: pickupTaskRef,
          field: "dropoff",
          description: "台北市政府市府路1號",
        },
      });
      let dropoffLocationRef: string;
      if (
        dropSearch.outcome === "ok" &&
        typeof dropSearch.data.location_ref === "string"
      ) {
        dropoffLocationRef = dropSearch.data.location_ref;
      } else {
        const dropCands =
          (dropSearch.data.candidates as Array<Record<string, unknown>>) ?? [];
        const selectedDrop = await callThroughGateway(session, ports, {
          name: "resolve_location",
          args: {
            mode: "select",
            field: "dropoff",
            location_task_ref: requiredRef(dropSearch.data.location_task_ref),
            expected_resolution_version: Number(
              dropSearch.data.resolution_version,
            ),
            candidate_ref: requiredRef(dropCands[0]!.candidate_ref),
          },
        });
        expect(selectedDrop.outcome, selectedDrop.error_message).toBe("ok");
        dropoffLocationRef = requiredRef(
          selectedDrop.data.location_ref,
          "dropoff location_ref",
        );
      }

      // Step 1d: VA-G11 cross-task rejection — reusing task1's pickup candidate on a different task_ref fails
      const crossTask = await callThroughGateway(session, ports, {
        name: "prepare_booking",
        args: {
          task_ref: `task_other_${randomUUID().slice(0, 8)}`,
          pickup_location_ref: pickupLocationRef,
          dropoff_location_ref: dropoffLocationRef,
          timing: { mode: "on_demand" },
          passenger_count: 1,
        },
      });
      expect(crossTask.outcome).toBe("rejected");

      // Step 1e: prepare + present + arm + confirm immediate booking
      const prep = await callThroughGateway(session, ports, {
        name: "prepare_booking",
        args: {
          task_ref: pickupTaskRef,
          pickup_location_ref: pickupLocationRef,
          dropoff_location_ref: dropoffLocationRef,
          timing: { mode: "on_demand" },
          passenger_count: 1,
        },
      });
      expect(prep.outcome, prep.error_message).toBe("ok");
      const proposalRef = requiredRef(prep.data.proposal_ref, "proposal_ref");
      const { result: confirmed } = await confirmProposal(
        session,
        ports,
        proposalRef,
      );
      expect(confirmed.outcome, confirmed.error_message).toBe("ok");
      const orderId = requiredRef(confirmed.data.booking_ref, "booking_ref");

      // Assign driver via real dispatch bundle & verify SQL readbacks
      const assigned = await assignRealDriver(orderId);
      const orderRows = await h.pool.query(
        "SELECT order_id, record->>'status' AS status FROM ops.phase1_owned_orders WHERE order_id = $1",
        [orderId],
      );
      const jobRows = await h.pool.query(
        "SELECT dispatch_job_id FROM ops.phase1_dispatch_jobs WHERE order_id = $1",
        [orderId],
      );
      const assignRows = await h.pool.query(
        "SELECT assignment_id FROM ops.phase1_dispatch_assignments WHERE assignment_id = $1",
        [assigned.assignmentId],
      );
      const taskRows = await h.pool.query(
        "SELECT task_id FROM ops.phase1_driver_tasks WHERE task_id = $1",
        [assigned.taskId],
      );
      expect(orderRows.rowCount).toBe(1);
      expect(jobRows.rowCount).toBe(1);
      expect(assignRows.rowCount).toBe(1);
      expect(taskRows.rowCount).toBe(1);
    });

    it("Scenario 2: scheduled reservation (VA-B02), early past-time reject, and time change sync (VA-B03)", async () => {
      const session = await h.seedSession({ withCarrierLeg: true });
      await bindCallRecording(session);
      const ports = buildPorts();
      const taskRef = `task_sched_${randomUUID().slice(0, 8)}`;
      const stops = await seedResolvedStops(session, taskRef);

      // Early past-time rejection in prepare_booking
      const pastPrep = await callThroughGateway(session, ports, {
        name: "prepare_booking",
        args: {
          task_ref: taskRef,
          ...stops,
          timing: {
            mode: "scheduled",
            pickup_at: "2024-06-01T06:30:00+08:00",
            time_zone: "Asia/Taipei",
          },
          passenger_count: 1,
        },
      });
      expect(pastPrep.outcome).toBe("rejected");
      expect(pastPrep.error_code).toBe("PICKUP_NOT_SERVICEABLE");

      // Create scheduled taxi_reservation for tomorrow 06:30 Asia/Taipei
      const t1 = taipeiTomorrowIso(6, 30);
      const prep = await callThroughGateway(session, ports, {
        name: "prepare_booking",
        args: {
          task_ref: taskRef,
          ...stops,
          timing: {
            mode: "scheduled",
            pickup_at: t1,
            time_zone: "Asia/Taipei",
          },
          passenger_count: 1,
          product_preference: "taxi_reservation",
        },
      });
      expect(prep.outcome, prep.error_message).toBe("ok");
      const { result: confirmed } = await confirmProposal(
        session,
        ports,
        requiredRef(prep.data.proposal_ref),
      );
      expect(confirmed.outcome, confirmed.error_message).toBe("ok");
      const orderId = requiredRef(confirmed.data.booking_ref);

      const assigned = await assignRealDriver(orderId);

      // Change pickup time to tomorrow 09:00 Asia/Taipei
      const t2 = taipeiTomorrowIso(9, 0);
      const beforeOrder = await h.pool.query<{ v: number }>(
        "SELECT aggregate_version AS v FROM ops.phase1_owned_orders WHERE order_id = $1",
        [orderId],
      );
      const changePrep = await callThroughGateway(session, ports, {
        name: "prepare_booking_change",
        args: {
          booking_ref: orderId,
          changes: {
            timing: {
              mode: "scheduled",
              pickup_at: t2,
              time_zone: "Asia/Taipei",
            },
          },
        },
      });
      expect(changePrep.outcome, changePrep.error_message).toBe("ok");
      const { result: changed } = await confirmProposal(
        session,
        ports,
        requiredRef(changePrep.data.proposal_ref),
      );
      expect(changed.outcome, changed.error_message).toBe("ok");

      // SQL readback: version incremented AND order/assignment/task requestedAt synced
      const expectedUtc = new Date(t2).toISOString();
      const orderAfter = await h.pool.query<{
        v: number;
        req_at: string;
      }>(
        "SELECT aggregate_version AS v, record->'bookingQualification'->>'requestedAt' AS req_at FROM ops.phase1_owned_orders WHERE order_id = $1",
        [orderId],
      );
      const assignAfter = await h.pool.query<{ req_at: string }>(
        "SELECT record->'bookingQualification'->>'requestedAt' AS req_at FROM ops.phase1_dispatch_assignments WHERE assignment_id = $1",
        [assigned.assignmentId],
      );
      const taskAfter = await h.pool.query<{ req_at: string }>(
        "SELECT record->'bookingQualification'->>'requestedAt' AS req_at FROM ops.phase1_driver_tasks WHERE task_id = $1",
        [assigned.taskId],
      );
      expect(orderAfter.rows[0]!.v).toBeGreaterThan(beforeOrder.rows[0]!.v);
      expect(new Date(orderAfter.rows[0]!.req_at).toISOString()).toBe(
        expectedUtc,
      );
      expect(new Date(assignAfter.rows[0]!.req_at).toISOString()).toBe(
        expectedUtc,
      );
      expect(new Date(taskAfter.rows[0]!.req_at).toISOString()).toBe(
        expectedUtc,
      );
    });

    it("Scenario 3: cancellation fee preview (VA-C01, zero mutation) and confirm cancel (VA-B04)", async () => {
      const session = await h.seedSession({ withCarrierLeg: true });
      await bindCallRecording(session);
      const ports = buildPorts();
      const taskRef = `task_cancel_${randomUUID().slice(0, 8)}`;
      const stops = await seedResolvedStops(session, taskRef);

      const prep = await callThroughGateway(session, ports, {
        name: "prepare_booking",
        args: {
          task_ref: taskRef,
          ...stops,
          timing: { mode: "on_demand" },
          passenger_count: 1,
        },
      });
      const { result: booked } = await confirmProposal(
        session,
        ports,
        requiredRef(prep.data.proposal_ref),
      );
      const orderId = requiredRef(booked.data.booking_ref);
      const assigned = await assignRealDriver(orderId);

      // Seed explicit cancellation fee snapshot for fee-known branch check
      await h.pool.query(
        `UPDATE ops.phase1_owned_orders
         SET record = record || '{"cancellationFeeMinor": 85}'::jsonb
         WHERE order_id = $1`,
        [orderId],
      );

      // Fee preview must NOT mutate order or assignment
      const preview = await callThroughGateway(session, ports, {
        name: "prepare_booking_cancellation",
        args: { booking_ref: orderId, reason: "plan_changed" },
      });
      expect(preview.outcome, preview.error_message).toBe("ok");
      expect(preview.data.fee_known).toBe(true);
      expect(preview.data.fee_minor).toBe(85);
      const stillActive = await h.pool.query<{ status: string }>(
        "SELECT record->>'status' AS status FROM ops.phase1_owned_orders WHERE order_id = $1",
        [orderId],
      );
      expect(stillActive.rows[0]!.status).not.toBe("cancelled");

      // Also verify fee-unknown preview works honestly on a second order
      const taskRef2 = `task_cancel_unk_${randomUUID().slice(0, 8)}`;
      const stops2 = await seedResolvedStops(session, taskRef2);
      const prep2 = await callThroughGateway(session, ports, {
        name: "prepare_booking",
        args: {
          task_ref: taskRef2,
          ...stops2,
          timing: { mode: "on_demand" },
          passenger_count: 1,
        },
      });
      const { result: booked2 } = await confirmProposal(
        session,
        ports,
        requiredRef(prep2.data.proposal_ref),
      );
      const orderId2 = requiredRef(booked2.data.booking_ref);
      const previewUnknown = await callThroughGateway(session, ports, {
        name: "prepare_booking_cancellation",
        args: { booking_ref: orderId2, reason: "asking_fee" },
      });
      expect(previewUnknown.outcome, previewUnknown.error_message).toBe("ok");
      expect(previewUnknown.data.fee_known).toBe(false);
      expect(previewUnknown.data.fee_minor).toBeNull();

      // Confirm cancellation on orderId and verify all resources released in SQL
      const { result: cancelled } = await confirmProposal(
        session,
        ports,
        requiredRef(preview.data.proposal_ref),
      );
      expect(cancelled.outcome, cancelled.error_message).toBe("ok");

      const orderAfter = await h.pool.query<{ status: string }>(
        "SELECT record->>'status' AS status FROM ops.phase1_owned_orders WHERE order_id = $1",
        [orderId],
      );
      const assignAfter = await h.pool.query<{ status: string }>(
        "SELECT status FROM ops.phase1_dispatch_assignments WHERE assignment_id = $1",
        [assigned.assignmentId],
      );
      const taskAfter = await h.pool.query<{ status: string }>(
        "SELECT status FROM ops.phase1_driver_tasks WHERE task_id = $1",
        [assigned.taskId],
      );
      const jobAfter = await h.pool.query<{ status: string }>(
        "SELECT status FROM ops.phase1_dispatch_jobs WHERE order_id = $1",
        [orderId],
      );
      expect(orderAfter.rows[0]!.status).toBe("cancelled");
      expect(assignAfter.rows[0]!.status).toBe("cancelled");
      expect(taskAfter.rows[0]!.status).toBe("cancelled");
      expect(jobAfter.rows[0]!.status).toBe("closed");
    });

    it("Scenario 4: human handoff -> simulated agent takeover -> simulated human resolves & returns control to AI -> AI resumes", async () => {
      const session = await h.seedSession({ withCarrierLeg: true });
      await bindCallRecording(session);
      const ports = buildPorts();

      // Step 4a: caller asks for human -> request_handoff enters handoff_wait
      const reqHandoff = await callThroughGateway(session, ports, {
        name: "request_handoff",
        args: {
          initiated_by: "customer_request",
          reason_summary: "需要人工協助確認特殊無障礙乘車需求",
          customer_goal: "確認輪椅與大件行李加派車型",
        },
      });
      expect(reqHandoff.outcome, reqHandoff.error_message).toBe("ok");
      const handoffRef = requiredRef(
        reqHandoff.data.handoff_ref,
        "handoff_ref",
      );

      // Step 4b: while in handoff_wait, mutations blocked while get_handoff_status allowed (VA-H04)
      const taskRef = `task_wait_${randomUUID().slice(0, 8)}`;
      const stops = await seedResolvedStops(session, taskRef);
      const blockedDuringWait = await callThroughGateway(session, ports, {
        name: "prepare_booking",
        args: {
          task_ref: taskRef,
          ...stops,
          timing: { mode: "on_demand" },
          passenger_count: 1,
        },
      });
      expect(blockedDuringWait.outcome).toBe("rejected");
      expect(blockedDuringWait.error_code).toBe("HANDOFF_WAIT_ACTIVE");

      const statusWhileWaiting = await callThroughGateway(session, ports, {
        name: "get_handoff_status",
        args: { handoff_ref: handoffRef },
      });
      expect(statusWhileWaiting.outcome).toBe("ok");
      expect(statusWhileWaiting.data.conversation_mode).toBe("handoff_wait");

      // Step 4c: simulated human seat takes over, completes bridge & media ACK (VA-H08)
      const agentId = `sim-agent-${randomUUID().slice(0, 8)}`;
      const sessionBeforeTakeover = await h.sessionRepo.findSessionById(
        session.voiceSessionId,
      );
      const takeover = await h.handoffService.beginTakeover({
        voiceSessionId: session.voiceSessionId,
        handoffRef,
        agentId,
        expectedLeaseEpoch: sessionBeforeTakeover!.leaseEpoch,
      });
      const bridged = await h.handoffService.completeHandoffToHuman({
        voiceSessionId: session.voiceSessionId,
        handoffId: handoffRef,
        resourceScopeId: session.scopeId,
        agentId,
        expectedBridgeAttempt: takeover.expectedBridgeAttempt,
        expectedLeaseEpoch: takeover.reboundLeaseEpoch,
        expectedSessionVersion: takeover.expectedSessionVersion,
      });
      const acked = await h.handoffService.recordMediaActivationAck({
        voiceSessionId: session.voiceSessionId,
        handoffRef,
        expectedLeaseEpoch: bridged.leaseEpoch,
        mediaAckVersion: 1,
      });
      expect(acked.session.controlOwner).toBe("human");
      expect(acked.session.conversationMode).toBe("human");

      // AI is fenced while human holds control
      await expect(
        callThroughGateway(session, ports, {
          name: "get_handoff_status",
          args: { handoff_ref: handoffRef },
        }),
      ).rejects.toThrow("voice_session_not_owner");

      // Step 4d: simulated human finishes handling and returns control to AI
      const resolutionSummary = "人工客服已核對特殊乘車需求並核准加派大型車";
      const returned =
        await h.handoffService.completeHumanResolutionAndReturnToAi({
          voiceSessionId: session.voiceSessionId,
          handoffId: handoffRef,
          operator: {
            actorId: agentId,
            actorType: "ops_user",
            realm: "ops",
            tenantId: session.brandId,
            scopes: ["callcenter:read", "callcenter:write"],
          },
          agentId,
          expectedLeaseEpoch: acked.session.leaseEpoch,
          expectedSessionVersion: acked.session.sessionVersion,
          resolutionSummary,
          resolutionOutcome: "resolved",
          handledActions: [
            "verified_special_requirement",
            "approved_large_vehicle",
          ],
          simulated: true,
        });
      expect(returned.session.controlOwner).toBe("ai");
      expect(returned.session.conversationMode).toBe("active");
      expect(returned.session.leaseEpoch).toBe(acked.session.leaseEpoch + 1);
      expect(returned.handoff.status).toBe("completed");

      // SQL readback: queue row completed, returnedToAi & simulated persisted, durable event created
      const handoffRow = await h.pool.query<{
        queue_status: string;
        state: string;
        summary: Record<string, unknown>;
      }>(
        "SELECT queue_status, state, summary FROM voice.handoff WHERE handoff_id = $1",
        [handoffRef],
      );
      expect(handoffRow.rows[0]!.queue_status).toBe("completed");
      expect(handoffRow.rows[0]!.state).toBe("completed");
      expect(handoffRow.rows[0]!.summary.returnedToAi).toBe(true);
      expect(handoffRow.rows[0]!.summary.simulated).toBe(true);
      expect(handoffRow.rows[0]!.summary.resolutionSummary).toBe(
        resolutionSummary,
      );

      const eventRow = await h.pool.query<{
        event_type: string;
        public_projection: Record<string, unknown>;
      }>(
        "SELECT event_type, public_projection FROM voice.application_event WHERE voice_session_id = $1 AND event_type = 'human_handoff_resolved'",
        [session.voiceSessionId],
      );
      expect(eventRow.rowCount).toBe(1);
      expect(eventRow.rows[0]!.public_projection.returned_to_ai).toBe(true);
      expect(eventRow.rows[0]!.public_projection.simulated).toBe(true);
      expect(eventRow.rows[0]!.public_projection.operator_actor_id).toBe(
        agentId,
      );
      expect(eventRow.rows[0]!.public_projection.operator_actor_type).toBe(
        "ops_user",
      );

      // Step 4e: AI resumes with re-issued leaseEpoch capability token & reads human resolution
      const statusAfterReturn = await callThroughGateway(session, ports, {
        name: "get_handoff_status",
        args: { handoff_ref: handoffRef },
      });
      expect(statusAfterReturn.outcome).toBe("ok");
      expect(statusAfterReturn.data.returned_to_ai).toBe(true);
      expect(statusAfterReturn.data.simulated_resolution).toBe(true);
      expect(statusAfterReturn.data.resolution_summary).toBe(resolutionSummary);
      expect(statusAfterReturn.data.handoff_queue_status).toBe("completed");

      const resumedPrep = await callThroughGateway(session, ports, {
        name: "prepare_booking",
        args: {
          task_ref: taskRef,
          ...stops,
          timing: { mode: "on_demand" },
          passenger_count: 1,
        },
      });
      expect(resumedPrep.outcome, resumedPrep.error_message).toBe("ok");
    });

    it("Scenario 5: contact_driver covers all 5 branches (unauth, no driver, unprovisioned, simulated masked call, closed)", async () => {
      const session = await h.seedSession({ withCarrierLeg: true });
      await bindCallRecording(session);
      const unavailablePorts = buildPorts(new UnavailableMaskedCallPort());

      // 5a: unauthorized booking_ref
      const unauth = await callThroughGateway(session, unavailablePorts, {
        name: "contact_driver",
        args: { booking_ref: randomUUID() },
      });
      expect(unauth.outcome).toBe("rejected");
      expect(unauth.error_code).toBe("RESOURCE_NOT_ACCESSIBLE");

      // Create an active order without driver assigned yet
      const taskRef = `task_cd_${randomUUID().slice(0, 8)}`;
      const stops = await seedResolvedStops(session, taskRef);
      const prep = await callThroughGateway(session, unavailablePorts, {
        name: "prepare_booking",
        args: {
          task_ref: taskRef,
          ...stops,
          timing: { mode: "on_demand" },
          passenger_count: 1,
        },
      });
      const { result: booked } = await confirmProposal(
        session,
        unavailablePorts,
        requiredRef(prep.data.proposal_ref),
      );
      const orderId = requiredRef(booked.data.booking_ref);

      // 5b: no driver assigned yet (confirmed empty assignment)
      const noDriver = await callThroughGateway(session, unavailablePorts, {
        name: "contact_driver",
        args: { booking_ref: orderId },
      });
      expect(noDriver.outcome).toBe("unavailable");
      expect(noDriver.data.contact_status).toBe("no_driver_assigned");
      expect(noDriver.data.driver_assigned).toBe(false);

      // 5b-err (Codex Finding 3 regression): assignment disclosure read error
      // must NOT be conflated with confirmed unassigned (`no_driver_assigned`).
      const failingAssignmentMobility = new Proxy(h.ownedMobility, {
        get(target, prop, receiver) {
          if (prop === "resolvePersistedPassengerAssignmentDisclosure") {
            return async () => {
              throw new Error("simulated_pg_read_timeout");
            };
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      const lookupErrPorts = buildPorts(
        new UnavailableMaskedCallPort(),
        failingAssignmentMobility,
      );
      const lookupErr = await callThroughGateway(session, lookupErrPorts, {
        name: "contact_driver",
        args: { booking_ref: orderId },
      });
      expect(lookupErr.outcome).toBe("unavailable");
      expect(lookupErr.error_code).toBe("CAPABILITY_UNAVAILABLE");
      expect(lookupErr.retryable).toBe(true);
      expect(lookupErr.data.contact_status).toBe("assignment_lookup_failed");
      expect(lookupErr.data.driver_assigned).toBeNull();
      expect(lookupErr.suggested_next_actions).toContain("request_handoff");
      expect(lookupErr.error_message ?? "").not.toContain("尚未指派司機");

      // Assign driver (disclosure snapshot holds RAW_DRIVER_PHONE internally)
      const assigned = await assignRealDriver(orderId);

      // 5c: default UnavailableMaskedCallPort reports honest unavailable, zero raw phone leak
      const unprovisioned = await callThroughGateway(
        session,
        unavailablePorts,
        {
          name: "contact_driver",
          args: { booking_ref: orderId },
        },
      );
      expect(unprovisioned.outcome).toBe("unavailable");
      expect(unprovisioned.data.contact_status).toBe(
        "masked_call_not_provisioned",
      );
      expect(unprovisioned.data.driver_assigned).toBe(true);
      expect(JSON.stringify(unprovisioned)).not.toContain(RAW_DRIVER_PHONE);

      // 5d: simulated available MaskedCallPort succeeds with identifier-only call + durable DB event
      let capturedSubject: Record<string, unknown> | null = null;
      const simulatedMaskedPort: MaskedCallPort = {
        isAvailable: () => true,
        createSession: async (subject) => {
          capturedSubject = { ...subject };
          return {
            contactUri: MASKED_PROXY_URI,
            expiresAt: new Date(Date.now() + 600_000).toISOString(),
            providerName: "simulated-masked-call-e2e",
          };
        },
      };
      const maskedPorts = buildPorts(simulatedMaskedPort);
      const connected = await callThroughGateway(session, maskedPorts, {
        name: "contact_driver",
        args: { booking_ref: orderId, reason: "confirm_pickup_entrance" },
      });
      expect(connected.outcome, connected.error_message).toBe("ok");
      expect(connected.data.contact_status).toBe("masked_session_ready");
      expect(connected.data.masked_contact_uri).toBe(MASKED_PROXY_URI);
      expect(connected.data.provider_name).toBe("simulated-masked-call-e2e");
      expect(JSON.stringify(connected)).not.toContain(RAW_DRIVER_PHONE);
      expect(capturedSubject).toMatchObject({
        orderId,
        assignmentId: assigned.assignmentId,
        driverId: assigned.driverId,
        passengerSubjectRef: session.voiceSessionId,
      });

      const evtRow = await h.pool.query<{
        event_type: string;
        public_projection: Record<string, unknown>;
      }>(
        "SELECT event_type, public_projection FROM voice.application_event WHERE voice_session_id = $1 AND event_type = 'driver_contact_session_created'",
        [session.voiceSessionId],
      );
      expect(evtRow.rowCount).toBe(1);
      expect(JSON.stringify(evtRow.rows[0]!.public_projection)).not.toContain(
        RAW_DRIVER_PHONE,
      );

      // 5e: closed/cancelled order rejected
      const cancelPrep = await callThroughGateway(session, maskedPorts, {
        name: "prepare_booking_cancellation",
        args: { booking_ref: orderId, reason: "done" },
      });
      await confirmProposal(
        session,
        maskedPorts,
        requiredRef(cancelPrep.data.proposal_ref),
      );
      const afterCancel = await callThroughGateway(session, maskedPorts, {
        name: "contact_driver",
        args: { booking_ref: orderId },
      });
      expect(afterCancel.outcome).toBe("rejected");
      expect(afterCancel.error_code).toBe("ORDER_VERSION_CHANGED");
    });

    it("Scenario 6: customer case creation (VA-B07), list/get bookings (VA-B06), and booking reject control (VA-C03)", async () => {
      const session = await h.seedSession({ withCarrierLeg: true });
      await bindCallRecording(session);
      const ports = buildPorts();

      // Reject control: prepare booking -> present -> reject -> 0 orders created
      const rejectTaskRef = `task_rej_${randomUUID().slice(0, 8)}`;
      const rejectStops = await seedResolvedStops(session, rejectTaskRef);
      const rejectPrep = await callThroughGateway(session, ports, {
        name: "prepare_booking",
        args: {
          task_ref: rejectTaskRef,
          ...rejectStops,
          timing: { mode: "on_demand" },
          passenger_count: 1,
        },
      });
      expect(rejectPrep.outcome).toBe("ok");
      const { result: rejected } = await confirmProposal(
        session,
        ports,
        requiredRef(rejectPrep.data.proposal_ref),
        "reject",
      );
      expect(["ok", "rejected"]).toContain(rejected.outcome);
      const ordersForSession = await h.pool
        .query(
          "SELECT order_id FROM voice.call_order_link WHERE voice_session_id = $1",
          [session.voiceSessionId],
        )
        .catch(() => ({ rowCount: 0 }));
      expect(ordersForSession.rowCount).toBe(0);

      // Real booking so list_bookings, get_booking, and customer case can reference it
      const taskRef = `task_case_${randomUUID().slice(0, 8)}`;
      const stops = await seedResolvedStops(session, taskRef);
      const prep = await callThroughGateway(session, ports, {
        name: "prepare_booking",
        args: {
          task_ref: taskRef,
          ...stops,
          timing: { mode: "on_demand" },
          passenger_count: 1,
        },
      });
      const { result: booked } = await confirmProposal(
        session,
        ports,
        requiredRef(prep.data.proposal_ref),
      );
      const orderId = requiredRef(booked.data.booking_ref);

      // list_bookings & get_booking
      const listed = await callThroughGateway(session, ports, {
        name: "list_bookings",
        args: {},
      });
      expect(listed.outcome).toBe("ok");
      const got = await callThroughGateway(session, ports, {
        name: "get_booking",
        args: { booking_ref: orderId },
      });
      expect(got.outcome).toBe("ok");
      expect(got.data.booking_ref).toBe(orderId);

      // Lost property case creation
      const casePrep = await callThroughGateway(session, ports, {
        name: "prepare_customer_case",
        args: {
          mode: "create",
          category: "lost_property",
          booking_ref: orderId,
          description: "黑色折疊雨傘遺落在後座",
        },
      });
      expect(casePrep.outcome, casePrep.error_message).toBe("ok");
      const { result: caseConfirmed } = await confirmProposal(
        session,
        ports,
        requiredRef(casePrep.data.proposal_ref),
      );
      expect(caseConfirmed.outcome, caseConfirmed.error_message).toBe("ok");
      const caseRef = requiredRef(caseConfirmed.data.case_ref, "case_ref");

      const caseRow = await h.pool.query(
        "SELECT case_no FROM crm.phase1_complaint_cases WHERE case_no = $1",
        [caseRef],
      );
      expect(caseRow.rowCount).toBe(1);
    });

    it("Scenario 7 (DEV-5 Round 2 regression): B03 time-only change succeeds >2m after booking while stale new locations still fail closed", async () => {
      const session = await h.seedSession({ withCarrierLeg: true });
      await bindCallRecording(session);
      const ports = buildPorts();
      const taskRef = `task_stale_b03_${randomUUID().slice(0, 8)}`;
      const stops = await seedResolvedStops(session, taskRef);

      const t1 = taipeiTomorrowIso(6, 30);
      const prep = await callThroughGateway(session, ports, {
        name: "prepare_booking",
        args: {
          task_ref: taskRef,
          ...stops,
          timing: {
            mode: "scheduled",
            pickup_at: t1,
            time_zone: "Asia/Taipei",
          },
          passenger_count: 1,
          product_preference: "taxi_reservation",
        },
      });
      expect(prep.outcome, prep.error_message).toBe("ok");
      const { result: confirmed } = await confirmProposal(
        session,
        ports,
        requiredRef(prep.data.proposal_ref),
      );
      expect(confirmed.outcome, confirmed.error_message).toBe("ok");
      const orderId = requiredRef(confirmed.data.booking_ref);
      const assigned = await assignRealDriver(orderId);

      // Simulate >2 minutes passing since geocoding resolution: backdate
      // qualification + pickup + dropoff validUntil identically across order,
      // assignment, and driver task (matching a real aged dispatched order).
      const expiredIso = new Date(Date.now() - 5 * 60_000).toISOString();
      const backdateSql = (table: string, pkCol: string) => `
        UPDATE ${table}
        SET record = jsonb_set(
          jsonb_set(
            jsonb_set(
              record,
              '{bookingQualification,validUntil}',
              to_jsonb($2::text)
            ),
            '{bookingQualification,pickup,validUntil}',
            to_jsonb($2::text)
          ),
          '{bookingQualification,dropoff,validUntil}',
          to_jsonb($2::text)
        )
        WHERE ${pkCol} = $1
      `;
      await h.pool.query(backdateSql("ops.phase1_owned_orders", "order_id"), [
        orderId,
        expiredIso,
      ]);
      await h.pool.query(
        backdateSql("ops.phase1_dispatch_assignments", "assignment_id"),
        [assigned.assignmentId, expiredIso],
      );
      await h.pool.query(backdateSql("ops.phase1_driver_tasks", "task_id"), [
        assigned.taskId,
        expiredIso,
      ]);

      // Time-only change MUST succeed and sync order, assignment & driver task.
      const before = await h.pool.query<{ v: number }>(
        "SELECT aggregate_version AS v FROM ops.phase1_owned_orders WHERE order_id = $1",
        [orderId],
      );
      const t2 = taipeiTomorrowIso(9, 15);
      const changePrep = await callThroughGateway(session, ports, {
        name: "prepare_booking_change",
        args: {
          booking_ref: orderId,
          changes: {
            timing: {
              mode: "scheduled",
              pickup_at: t2,
              time_zone: "Asia/Taipei",
            },
          },
        },
      });
      expect(changePrep.outcome, changePrep.error_message).toBe("ok");
      const { result: changed } = await confirmProposal(
        session,
        ports,
        requiredRef(changePrep.data.proposal_ref),
      );
      expect(changed.outcome, changed.error_message).toBe("ok");

      const expectedUtc = new Date(t2).toISOString();
      const orderAfter = await h.pool.query<{
        v: number;
        req_at: string;
        pickup_valid_until: string;
        dropoff_valid_until: string;
        pickup_res_ver: string;
        dropoff_res_ver: string;
      }>(
        `SELECT aggregate_version AS v,
                record->'bookingQualification'->>'requestedAt' AS req_at,
                record->'bookingQualification'->'pickup'->>'validUntil' AS pickup_valid_until,
                record->'bookingQualification'->'dropoff'->>'validUntil' AS dropoff_valid_until,
                record->'bookingQualification'->'pickup'->>'resolutionVersion' AS pickup_res_ver,
                record->'bookingQualification'->'dropoff'->>'resolutionVersion' AS dropoff_res_ver
         FROM ops.phase1_owned_orders WHERE order_id = $1`,
        [orderId],
      );
      const assignAfter = await h.pool.query<{ req_at: string }>(
        "SELECT record->'bookingQualification'->>'requestedAt' AS req_at FROM ops.phase1_dispatch_assignments WHERE assignment_id = $1",
        [assigned.assignmentId],
      );
      const taskAfter = await h.pool.query<{ req_at: string }>(
        "SELECT record->'bookingQualification'->>'requestedAt' AS req_at FROM ops.phase1_driver_tasks WHERE task_id = $1",
        [assigned.taskId],
      );
      expect(orderAfter.rows[0]!.v).toBeGreaterThan(before.rows[0]!.v);
      expect(new Date(orderAfter.rows[0]!.req_at).toISOString()).toBe(
        expectedUtc,
      );
      expect(
        Date.parse(orderAfter.rows[0]!.pickup_valid_until),
      ).toBeGreaterThan(Date.parse(expiredIso));
      expect(
        Date.parse(orderAfter.rows[0]!.dropoff_valid_until),
      ).toBeGreaterThan(Date.parse(expiredIso));
      expect(orderAfter.rows[0]!.pickup_res_ver).toMatch(/^google:/);
      expect(orderAfter.rows[0]!.dropoff_res_ver).toMatch(/^google:/);
      expect(new Date(assignAfter.rows[0]!.req_at).toISOString()).toBe(
        expectedUtc,
      );
      expect(new Date(taskAfter.rows[0]!.req_at).toISOString()).toBe(
        expectedUtc,
      );

      // Negative control: a NEW pickup location with an expired validUntil must
      // still fail closed at prepare/commit time (TTL is NOT bypassed for new stops).
      const staleTaskRef = `task_stale_new_${randomUUID().slice(0, 8)}`;
      const staleLocRef = `loc_stale_new_${randomUUID().slice(0, 8)}`;
      await h.bookingRepo.upsertLocationTask({
        locationTaskRef: `lt_stale_${randomUUID().slice(0, 8)}`,
        voiceSessionId: session.voiceSessionId,
        taskRef: staleTaskRef,
        field: "pickup",
        resolutionState: "operationally_validated",
        currentClues: [],
        rejectedCandidateRefs: [],
        candidates: [],
        selectedCandidateRef: "cand_stale",
        locationRef: staleLocRef,
        locationKind: "street_address",
        resolvedLocation: {
          rawText: "台北市大安區信義路三段1號",
          selectedCandidateId: "cand_stale",
          entranceId: null,
          address: {
            address: "台北市大安區信義路三段1號",
            lat: 25.0338,
            lng: 121.5364,
            resolvedAt: expiredIso,
            coordinateSource: "provider_candidate",
            geocodeConfidence: "exact",
          },
          resolutionVersion: "provider:e2e-stale",
          validUntil: expiredIso,
        },
        pickupPlan: { pickupPointRef: null },
        operationalStatus: "eligible",
        expiresAt: expiredIso,
      });
      const staleNewPrep = await callThroughGateway(session, ports, {
        name: "prepare_booking_change",
        args: {
          booking_ref: orderId,
          task_ref: staleTaskRef,
          changes: { pickup_location_ref: staleLocRef },
        },
      });
      expect(staleNewPrep.outcome).toBe("rejected");
    });

    it("Scenario 8: real VoiceBookingController routes cover contact_driver and return-to-ai handoff completion", async () => {
      const session = await h.seedSession({ withCarrierLeg: true });
      await bindCallRecording(session);
      const ports = buildPorts();

      const taskRef = `task_ctrl_${randomUUID().slice(0, 8)}`;
      const stops = await seedResolvedStops(session, taskRef);
      const prep = await callThroughGateway(session, ports, {
        name: "prepare_booking",
        args: {
          task_ref: taskRef,
          ...stops,
          timing: { mode: "on_demand" },
          passenger_count: 1,
        },
      });
      const { result: booked } = await confirmProposal(
        session,
        ports,
        requiredRef(prep.data.proposal_ref),
      );
      const orderId = requiredRef(booked.data.booking_ref);
      await assignRealDriver(orderId);

      const simulatedMaskedPort: MaskedCallPort = {
        isAvailable: () => true,
        createSession: async () => ({
          contactUri: MASKED_PROXY_URI,
          expiresAt: new Date(Date.now() + 600_000).toISOString(),
          providerName: "simulated-masked-call-ctrl-e2e",
        }),
      };
      const drafts = new VoiceBookingDraftService(
        h.bookingRepo,
        locationService,
        bookingAreas as ServiceAreaService,
        products,
      );
      const commands = (
        h.domainPorts as unknown as {
          booking?: { commands?: VoiceBookingCommandService };
        }
      ).booking?.commands;

      const controller = new VoiceBookingController(
        {} as never,
        {} as never,
        undefined,
        h.capabilityService,
        h.capabilityGuard,
        h.sessionService,
        h.bookingRepo,
        h.authorizationService,
        h.handoffService,
        undefined,
        geoStub,
        undefined,
        h.contactService,
        h.sessionRepo,
        drafts,
        h.confirmationService,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        commands,
        locationService,
        h.ownedMobility,
        complaints,
        undefined,
        h.otpStub as never,
        h.callbackService,
        vehicleEligibility,
        vehicleMatrix,
        h.ordersRepo,
        products,
        simulatedMaskedPort,
      );

      const invokeTool = async (toolCall: VoiceAgentToolCall) => {
        const current = await h.sessionRepo.findSessionById(
          session.voiceSessionId,
        );
        const issued = h.capabilityService.issue(WORKLOAD_IDENTITY, {
          voiceSessionId: session.voiceSessionId,
          resourceScopeId: session.scopeId,
          routeProfileVersion: 1,
          leaseEpoch: current!.leaseEpoch,
          scopes: DEFAULT_VOICE_CAPABILITY_SCOPES,
          ttlSeconds: 300,
        });
        const env = await controller.executeToolCall(
          session.voiceSessionId,
          { authorization: `Bearer ${issued.token}` },
          {
            toolCall,
            trustedContext: h.makeTrustedContext(session, {
              leaseEpoch: current!.leaseEpoch,
              sessionVersion: current!.sessionVersion,
              inputEpoch: current!.inputEpoch,
            }),
          },
          `req-${randomUUID().slice(0, 8)}`,
        );
        return env.data;
      };

      // 8a: contact_driver through real VoiceBookingController route
      const contactRes = await invokeTool({
        name: "contact_driver",
        args: { booking_ref: orderId, reason: "confirm_gate" },
      });
      expect(contactRes.outcome, contactRes.error_message).toBe("ok");
      expect(contactRes.data.contact_status).toBe("masked_session_ready");
      expect(contactRes.data.masked_contact_uri).toBe(MASKED_PROXY_URI);
      expect(JSON.stringify(contactRes)).not.toContain(RAW_DRIVER_PHONE);

      // 8b: request_handoff -> simulated takeover + media ACK -> controller.returnHandoffToAi
      const handoffRes = await invokeTool({
        name: "request_handoff",
        args: {
          initiated_by: "customer_request",
          reason_summary: "控制器端到端轉接演練",
          customer_goal: "確認特殊需求後交還 AI",
        },
      });
      expect(handoffRes.outcome, handoffRes.error_message).toBe("ok");
      const handoffRef = requiredRef(handoffRes.data.handoff_ref);

      const reflector = new Reflector();
      const authGuard = new BootstrapAuthGuard(reflector);
      expect(
        reflector.getAllAndOverride<string[]>(AUTH_ALLOWED_REALMS_KEY, [
          VoiceBookingController.prototype.returnHandoffToAi,
          VoiceBookingController,
        ]),
      ).toEqual(["ops", "platform"]);

      const invokeReturnToAiThroughGuard = async (
        targetHandoffId: string,
        headers: Record<string, string>,
        body: Parameters<VoiceBookingController["returnHandoffToAi"]>[3],
      ) => {
        const requestUrl = `/api/callcenter/voice/sessions/${encodeURIComponent(session.voiceSessionId)}/handoffs/${encodeURIComponent(targetHandoffId)}/return-to-ai`;
        const request: {
          headers: Record<string, string>;
          method: string;
          url: string;
          originalUrl: string;
          identity?: BootstrapRequestIdentity | null;
        } = {
          headers,
          method: "POST",
          url: requestUrl,
          originalUrl: requestUrl,
        };
        const execContext = {
          switchToHttp: () => ({ getRequest: () => request }),
          getHandler: () => VoiceBookingController.prototype.returnHandoffToAi,
          getClass: () => VoiceBookingController,
        };
        await authGuard.canActivate(execContext as never);
        return controller.returnHandoffToAi(
          session.voiceSessionId,
          targetHandoffId,
          request.identity ?? null,
          body,
          `req-${randomUUID().slice(0, 8)}`,
        );
      };

      const countResolvedEvents = async (targetHandoffId: string) => {
        const res = await h.pool.query<{ c: string }>(
          `SELECT COUNT(*)::text AS c
           FROM voice.application_event
           WHERE voice_session_id = $1
             AND handoff_ref = $2
             AND event_type = 'human_handoff_resolved'`,
          [session.voiceSessionId, targetHandoffId],
        );
        return Number(res.rows[0]!.c);
      };

      const agentId = `ctrl-agent-${randomUUID().slice(0, 8)}`;
      const authorizedOpsHeaders = {
        "x-actor-type": "ops_user",
        "x-realm": "ops",
        "x-actor-id": agentId,
        "x-tenant-id": session.brandId,
      };
      const beforeTakeover = await h.sessionRepo.findSessionById(
        session.voiceSessionId,
      );
      const takeover = await h.handoffService.beginTakeover({
        voiceSessionId: session.voiceSessionId,
        handoffRef,
        agentId,
        expectedLeaseEpoch: beforeTakeover!.leaseEpoch,
      });
      const bridged = await h.handoffService.completeHandoffToHuman({
        voiceSessionId: session.voiceSessionId,
        handoffId: handoffRef,
        resourceScopeId: session.scopeId,
        agentId,
        expectedBridgeAttempt: takeover.expectedBridgeAttempt,
        expectedLeaseEpoch: takeover.reboundLeaseEpoch,
        expectedSessionVersion: takeover.expectedSessionVersion,
      });

      // Finding 1 regression: BEFORE recordMediaActivationAck, status is
      // connecting / queue connected / mediaAcked=false. Both stale epoch and
      // current epoch MUST reject with 409 and leave session/queue/events intact.
      const unackedStatus = await h.handoffService.getHandoffStatus(
        session.voiceSessionId,
        handoffRef,
      );
      expect(unackedStatus).toMatchObject({
        status: "connecting",
        handoffQueueStatus: "connected",
        mediaAcked: false,
      });
      await expect(
        invokeReturnToAiThroughGuard(handoffRef, authorizedOpsHeaders, {
          agentId,
          expectedLeaseEpoch: bridged.leaseEpoch - 1,
          expectedSessionVersion: bridged.sessionVersion,
          resolutionSummary: "舊 epoch 不可交還",
          simulated: true,
        }),
      ).rejects.toMatchObject({
        status: 409,
        response: { error: { code: "VOICE_SESSION_NOT_OWNER" } },
      });
      await expect(
        invokeReturnToAiThroughGuard(handoffRef, authorizedOpsHeaders, {
          agentId,
          expectedLeaseEpoch: bridged.leaseEpoch,
          expectedSessionVersion: bridged.sessionVersion,
          resolutionSummary: "媒體未確認不可交還 AI",
          simulated: true,
        }),
      ).rejects.toMatchObject({
        status: 409,
        response: { error: { code: "VOICE_HANDOFF_MEDIA_NOT_CONFIRMED" } },
      });
      const afterUnackedAttempt = await h.sessionRepo.findSessionById(
        session.voiceSessionId,
      );
      expect(afterUnackedAttempt?.controlOwner).toBe("human");
      expect(afterUnackedAttempt?.leaseEpoch).toBe(bridged.leaseEpoch);
      expect(afterUnackedAttempt?.sessionVersion).toBe(bridged.sessionVersion);
      const unackedRow = await h.pool.query<{
        queue_status: string;
        media_ack_at: string | null;
        summary: Record<string, unknown>;
      }>(
        "SELECT queue_status, media_ack_at, summary FROM voice.handoff WHERE handoff_id = $1",
        [handoffRef],
      );
      expect(unackedRow.rows[0]!.queue_status).toBe("connected");
      expect(unackedRow.rows[0]!.media_ack_at).toBeNull();
      expect(unackedRow.rows[0]!.summary.returnedToAi).not.toBe(true);
      expect(await countResolvedEvents(handoffRef)).toBe(0);

      // Now persist media activation ACK and verify `connected`
      const acked = await h.handoffService.recordMediaActivationAck({
        voiceSessionId: session.voiceSessionId,
        handoffRef,
        expectedLeaseEpoch: bridged.leaseEpoch,
        mediaAckVersion: 1,
      });
      const ackedStatus = await h.handoffService.getHandoffStatus(
        session.voiceSessionId,
        handoffRef,
      );
      expect(ackedStatus).toMatchObject({
        status: "connected",
        mediaAcked: true,
      });

      // Finding 2 regression: real BootstrapAuthGuard + VoiceBookingController
      // rejects anonymous, non-ops, read-only ops, platform, system, missing
      // callcenter:write, unauthorized seat (spoofed or omitted body.agentId),
      // and cross-scope callers with ZERO side effects.
      const summary = "人工客服已透過控制器完成核對並交還 AI 繼續服務";
      const validBody = {
        agentId,
        expectedLeaseEpoch: acked.session.leaseEpoch,
        expectedSessionVersion: acked.session.sessionVersion,
        resolutionSummary: summary,
        resolutionOutcome: "resolved" as const,
        handledActions: ["controller_verified_request"],
        simulated: true,
      };
      const rejectionCases: Array<{
        label: string;
        headers: Record<string, string>;
        body?: Parameters<VoiceBookingController["returnHandoffToAi"]>[3];
        status: number;
        code: string;
      }> = [
        { label: "anonymous", headers: {}, status: 401, code: "AUTH_REQUIRED" },
        {
          label: "driver realm",
          headers: {
            "x-actor-type": "driver_user",
            "x-realm": "driver",
            "x-actor-id": agentId,
          },
          status: 403,
          code: "AUTH_REALM_DENIED",
        },
        {
          label: "partner realm",
          headers: {
            "x-actor-type": "partner_api_key",
            "x-realm": "partner",
            "x-actor-id": agentId,
          },
          status: 403,
          code: "AUTH_REALM_DENIED",
        },
        {
          label: "tenant realm",
          headers: {
            "x-actor-type": "tenant_admin",
            "x-realm": "tenant",
            "x-actor-id": agentId,
            "x-tenant-id": session.brandId,
          },
          status: 403,
          code: "AUTH_REALM_DENIED",
        },
        {
          label: "ops_observer read-only",
          headers: {
            "x-actor-type": "ops_observer",
            "x-realm": "ops",
            "x-actor-id": agentId,
            "x-tenant-id": session.brandId,
          },
          status: 403,
          code: "AUTH_SCOPE_DENIED",
        },
        {
          label: "platform_admin default preset",
          headers: {
            "x-actor-type": "platform_admin",
            "x-realm": "platform",
            "x-actor-id": agentId,
          },
          status: 403,
          code: "AUTH_SCOPE_DENIED",
        },
        {
          label: "platform_admin with callcenter:write",
          headers: {
            "x-actor-type": "platform_admin",
            "x-realm": "platform",
            "x-actor-id": agentId,
            "x-scopes": "callcenter:write",
          },
          status: 403,
          code: "VOICE_HANDOFF_OPERATOR_FORBIDDEN",
        },
        {
          label: "system default preset (passes guard, denied by controller)",
          headers: {
            "x-actor-type": "system",
            "x-realm": "system",
            "x-actor-id": agentId,
          },
          status: 403,
          code: "VOICE_HANDOFF_OPERATOR_FORBIDDEN",
        },
        {
          label: "ops_user missing callcenter:write",
          headers: {
            ...authorizedOpsHeaders,
            "x-scopes": "callcenter:read",
          },
          status: 403,
          code: "AUTH_SCOPE_DENIED",
        },
        {
          label: "unauthorized seat spoofing body.agentId",
          headers: {
            ...authorizedOpsHeaders,
            "x-actor-id": "other-ops-agent",
          },
          status: 403,
          code: "VOICE_HANDOFF_OPERATOR_FORBIDDEN",
        },
        {
          label: "unauthorized seat omitting body.agentId",
          headers: {
            ...authorizedOpsHeaders,
            "x-actor-id": "other-ops-agent",
          },
          body: {
            expectedLeaseEpoch: acked.session.leaseEpoch,
            expectedSessionVersion: acked.session.sessionVersion,
            resolutionSummary: summary,
            simulated: true,
          },
          status: 403,
          code: "VOICE_HANDOFF_OPERATOR_FORBIDDEN",
        },
        {
          label: "cross-scope ops_user",
          headers: {
            ...authorizedOpsHeaders,
            "x-tenant-id": "other-brand-denied",
          },
          status: 403,
          code: "UNAUTHORIZED_BRAND",
        },
        {
          label: "stale expectedSessionVersion",
          headers: authorizedOpsHeaders,
          body: {
            ...validBody,
            expectedSessionVersion: acked.session.sessionVersion - 1,
          },
          status: 409,
          code: "VOICE_DRAFT_STALE",
        },
        {
          label: "stale expectedLeaseEpoch",
          headers: authorizedOpsHeaders,
          body: {
            ...validBody,
            expectedLeaseEpoch: acked.session.leaseEpoch - 1,
          },
          status: 409,
          code: "VOICE_SESSION_NOT_OWNER",
        },
      ];
      for (const tc of rejectionCases) {
        await expect(
          invokeReturnToAiThroughGuard(
            handoffRef,
            tc.headers,
            tc.body ?? validBody,
          ),
          tc.label,
        ).rejects.toMatchObject({
          status: tc.status,
          response: { error: { code: tc.code } },
        });
      }
      const afterAuthRejections = await h.sessionRepo.findSessionById(
        session.voiceSessionId,
      );
      expect(afterAuthRejections?.controlOwner).toBe("human");
      expect(afterAuthRejections?.leaseEpoch).toBe(acked.session.leaseEpoch);
      expect(afterAuthRejections?.sessionVersion).toBe(
        acked.session.sessionVersion,
      );
      const stillConnectedRow = await h.pool.query<{ queue_status: string }>(
        "SELECT queue_status FROM voice.handoff WHERE handoff_id = $1",
        [handoffRef],
      );
      expect(stillConnectedRow.rows[0]!.queue_status).toBe("connected");
      expect(await countResolvedEvents(handoffRef)).toBe(0);

      // Authorized assigned ops_user succeeds using its real IAM scope preset
      const returnEnv = await invokeReturnToAiThroughGuard(
        handoffRef,
        authorizedOpsHeaders,
        validBody,
      );
      expect(returnEnv.data.session.controlOwner).toBe("ai");
      expect(returnEnv.data.session.conversationMode).toBe("active");
      expect(returnEnv.data.handoff.status).toBe("completed");
      const resolvedEventRow = await h.pool.query<{
        public_projection: Record<string, unknown>;
      }>(
        `SELECT public_projection
         FROM voice.application_event
         WHERE voice_session_id = $1
           AND handoff_ref = $2
           AND event_type = 'human_handoff_resolved'`,
        [session.voiceSessionId, handoffRef],
      );
      expect(resolvedEventRow.rowCount).toBe(1);
      expect(resolvedEventRow.rows[0]!.public_projection).toMatchObject({
        agent_id: agentId,
        operator_actor_id: agentId,
        operator_actor_type: "ops_user",
        operator_realm: "ops",
        operator_tenant_id: session.brandId,
        brand_id: session.brandId,
      });

      const statusRes = await invokeTool({
        name: "get_handoff_status",
        args: { handoff_ref: handoffRef },
      });
      expect(statusRes.outcome).toBe("ok");
      expect(statusRes.data.returned_to_ai).toBe(true);
      expect(statusRes.data.simulated_resolution).toBe(true);
      expect(statusRes.data.resolution_summary).toBe(summary);

      // Negative control 1: replaying the completed return-to-ai must reject
      // with 409 and produce zero session/event side effects.
      const leaseAfterReturn = returnEnv.data.session.leaseEpoch;
      await expect(
        invokeReturnToAiThroughGuard(handoffRef, authorizedOpsHeaders, {
          agentId,
          expectedLeaseEpoch: acked.session.leaseEpoch,
          expectedSessionVersion: acked.session.sessionVersion,
          resolutionSummary: "重送不應產生副作用",
          resolutionOutcome: "resolved",
          handledActions: ["replay_attempt"],
          simulated: true,
        }),
      ).rejects.toMatchObject({ status: 409 });

      const afterReplaySession = await h.sessionRepo.findSessionById(
        session.voiceSessionId,
      );
      expect(afterReplaySession?.controlOwner).toBe("ai");
      expect(afterReplaySession?.leaseEpoch).toBe(leaseAfterReturn);
      expect(afterReplaySession?.sessionVersion).toBe(
        returnEnv.data.session.sessionVersion,
      );
      const afterReplayHandoffRow = await h.pool.query<{
        queue_status: string;
      }>("SELECT queue_status FROM voice.handoff WHERE handoff_id = $1", [
        handoffRef,
      ]);
      expect(afterReplayHandoffRow.rows[0]!.queue_status).toBe("completed");
      expect(await countResolvedEvents(handoffRef)).toBe(1);

      // Negative control 2: attempting return-to-ai on a non-connected
      // (cancelled/queued) handoff must reject with 409 and zero side effects.
      const secondHandoffRes = await invokeTool({
        name: "request_handoff",
        args: {
          initiated_by: "customer_request",
          reason_summary: "未接手交接防呆驗證",
          customer_goal: "確認未接手不可交還 AI",
        },
      });
      expect(secondHandoffRes.outcome, secondHandoffRes.error_message).toBe(
        "ok",
      );
      const secondHandoffRef = requiredRef(secondHandoffRes.data.handoff_ref);
      const beforeNonConnected = await h.sessionRepo.findSessionById(
        session.voiceSessionId,
      );
      await expect(
        invokeReturnToAiThroughGuard(secondHandoffRef, authorizedOpsHeaders, {
          agentId,
          expectedLeaseEpoch: beforeNonConnected!.leaseEpoch,
          expectedSessionVersion: beforeNonConnected!.sessionVersion,
          resolutionSummary: "尚未接手的交接不應允許 return-to-ai",
          resolutionOutcome: "resolved",
          simulated: true,
        }),
      ).rejects.toMatchObject({ status: 409 });
      const afterNonConnected = await h.sessionRepo.findSessionById(
        session.voiceSessionId,
      );
      expect(afterNonConnected?.leaseEpoch).toBe(
        beforeNonConnected?.leaseEpoch,
      );
      expect(await countResolvedEvents(secondHandoffRef)).toBe(0);
    });

    it("Scenario 9: active PBX two-way relay refuses return-to-ai for both simulated=false and simulated=true with zero side effects; non-PBX simulated ACK still succeeds", async () => {
      type SocketEvent = Parameters<PbxWebSocketLike["addEventListener"]>[0];
      const createSocketStandIn = () => {
        const listeners = new Map<
          SocketEvent,
          (event: PbxWebSocketEvent) => void
        >();
        return {
          send: vi.fn(),
          close: vi.fn(),
          addEventListener(
            event: SocketEvent,
            listen: (event: PbxWebSocketEvent) => void,
          ) {
            listeners.set(event, listen);
          },
          open: () => listeners.get("open")?.({}),
          receive: (data: NonNullable<PbxWebSocketEvent["data"]>) =>
            listeners.get("message")?.({ data }),
        };
      };
      const audioSent = (socket?: ReturnType<typeof createSocketStandIn>) =>
        (socket?.send.mock.calls ?? [])
          .map(([data]) => data)
          .filter((data) => data instanceof Uint8Array);

      const createAnsweredPbxRelay = async (opts: {
        sessionId: string;
        carrierChannelId: string;
        endpointName: string;
        verifyPbxHandoffOwner: () => Promise<{ sessionVersion: number }>;
      }) => {
        const appName = "fixture-voice";
        const carrierMediaId = "carrier-media";
        const relayMediaId = "agent-relay";
        const callerFrame = new Uint8Array(160).fill(11);
        const agentFrame = new Uint8Array(160).fill(22);
        const carrier: AriChannel = {
          id: opts.carrierChannelId,
          name: "PJSIP/fixture-trunk-00000001",
          creationtime: "2026-05-01T12:00:00Z",
        };
        const deleted: string[] = [];
        const members = new Map<string, Set<string>>();
        const sockets = new Map<
          string,
          ReturnType<typeof createSocketStandIn>
        >();
        const ariEvents = createSocketStandIn();
        let agent: AriChannel | undefined;
        let relay: AriChannel | undefined;
        let relayArgs: string[] = [];
        let inboundCount = 0;

        const emitAriEvent = (fields: Record<string, unknown>) =>
          ariEvents.receive(
            JSON.stringify({ application: appName, ...fields }),
          );

        const ari = new AriHttpClient({
          baseUrl: "http://ari.invalid",
          ariUsername: "fixture-user",
          ariPassword: "fixture-password",
          async fetchImpl(input, init) {
            const url = new URL(String(input));
            const path = url.pathname.replace("/ari", "");
            const query = url.searchParams;
            const done = () => new Response(null, { status: 204 });
            if (init?.method === "DELETE") {
              deleted.push(path);
              return done();
            }
            if (path === "/bridges") {
              const id = query.get("bridgeId")!;
              members.set(id, new Set());
              return Response.json({ id, bridge_type: "mixing" });
            }
            if (path.endsWith("/addChannel")) {
              const channel = query.get("channel")!;
              members.get(path.split("/")[2]!)?.add(channel);
              return done();
            }
            if (path === "/channels/externalMedia") {
              const data = query.get("data")!;
              const id = query.get("channelId") ?? "carrier-media-channel";
              if (data === opts.sessionId) {
                return Response.json({
                  id,
                  name: `WebSocket/${carrierMediaId}/1`,
                  channelvars: {
                    MEDIA_WEBSOCKET_CONNECTION_ID: carrierMediaId,
                  },
                });
              }
              relayArgs = [data];
              relay = {
                id,
                name: `WebSocket/${relayMediaId}/2`,
                creationtime: "2026-05-01T12:00:02Z",
                channelvars: { MEDIA_WEBSOCKET_CONNECTION_ID: relayMediaId },
              };
              return Response.json(relay);
            }
            if (init?.method === "POST" && query.has("endpoint")) {
              agent = {
                id: path.split("/").at(-1)!,
                name: `${query.get("endpoint")}-00000002`,
                creationtime: "2026-05-01T12:00:01Z",
                state: "Up",
              };
              return Response.json(agent);
            }
            if (init?.method === "GET" && path.startsWith("/bridges/")) {
              const id = path.split("/").at(-1)!;
              const channels = [...(members.get(id) ?? [])];
              return Response.json({ id, bridge_type: "mixing", channels });
            }
            if (init?.method === "GET") {
              const live = [
                agent,
                relay,
                { ...carrier, state: "Up" },
                {
                  id: "carrier-media-channel",
                  name: `WebSocket/${carrierMediaId}/1`,
                },
              ].find((channel) => path === `/channels/${channel?.id}`);
              return live && !deleted.includes(path)
                ? Response.json(live)
                : new Response(null, { status: 404 });
            }
            return done();
          },
        });

        const gateway = new PbxGateway(
          {
            stasisAppName: appName,
            carrierEndpointName: "fixture-trunk",
            negotiatedFormat: "ulaw",
            handoffAgentEndpointName: opts.endpointName,
            ariHttpBaseUrl: "http://ari.invalid",
            ariWsBaseUrl: "ws://ari.invalid",
            ariUsername: "fixture-user",
            ariPassword: "fixture-password",
          },
          ari,
          {
            admitCall: async () => ({
              sessionId: opts.sessionId,
              callAuthorityToken: "fixture-token",
              lineCapability: { token: "fixture-line" } as never,
              recordingEligible: false,
              carrierLegId: "fixture-leg",
            }),
          },
          (address) => {
            const id = new URL(address).pathname.replace("/media/", "");
            const socket = createSocketStandIn();
            sockets.set(id, socket);
            setImmediate(() => {
              socket.open();
              const isRelay = id === relayMediaId;
              const fields = {
                connection_id: id,
                channel: `WebSocket/${id}/${isRelay ? 2 : 1}`,
                channel_id: "1798052089.1",
                format: "ulaw",
                optimal_frame_size: "160",
                ptime: "20",
                passthrough: "false",
                unbuffered: "false",
              };
              socket.receive(
                `MEDIA_START ${Object.entries(fields)
                  .map(([name, value]) => `${name}:${value}`)
                  .join(" ")}`,
              );
              if (!isRelay) {
                emitAriEvent({
                  type: "StasisStart",
                  channel: {
                    id: "carrier-media-channel",
                    name: `WebSocket/${carrierMediaId}/1`,
                  },
                  args: [opts.sessionId],
                });
              } else {
                emitAriEvent({
                  type: "StasisStart",
                  channel: { ...relay },
                  args: relayArgs,
                });
              }
            });
            return socket;
          },
          () => ariEvents,
          undefined,
          { verifyPbxHandoffOwner: opts.verifyPbxHandoffOwner },
        );
        gateway.on("audio.inbound", () => {
          inboundCount += 1;
        });

        const attached = new Promise((resolve) =>
          gateway.once("call.media_attached", resolve),
        );
        gateway.start();
        ariEvents.open();
        emitAriEvent({
          type: "StasisStart",
          channel: carrier,
          args: ["fixture-did"],
        });
        await attached;

        const dial = gateway.dialHumanHandoff(
          opts.sessionId,
          new AbortController().signal,
        );
        await vi.waitFor(() => expect(agent).toBeDefined());
        emitAriEvent({
          type: "StasisStart",
          channel: agent,
          args: ["drts-handoff", opts.sessionId, agent!.id],
        });
        const answer = await dial;
        if (answer.status !== "answered") {
          gateway.stop();
          throw new Error("fixture agent no answer");
        }

        return {
          gateway,
          leg: answer.leg,
          prepare: (signal = AbortSignal.timeout(1_500)) =>
            gateway.prepareHumanHandoffMedia(answer.leg, signal),
          activate: (
            prepared: NonNullable<
              Awaited<ReturnType<PbxGateway["prepareHumanHandoffMedia"]>>
            >,
            binding: {
              handoffId: string;
              agentId: string;
              expectedBridgeAttempt: number;
              capabilityToken: string;
            },
            signal = AbortSignal.timeout(1_500),
          ) =>
            gateway.activateHumanHandoffMedia(
              answer.leg,
              prepared,
              binding,
              signal,
            ),
          talk() {
            sockets.get(carrierMediaId)?.receive(callerFrame);
            sockets.get(relayMediaId)?.receive(agentFrame);
          },
          exchanged: () => ({
            toAgent: audioSent(sockets.get(relayMediaId)),
            toCaller: audioSent(sockets.get(carrierMediaId)),
          }),
          inboundCount: () => inboundCount,
          stop: () => gateway.stop(),
        };
      };

      const agentId = "agent-w7-01";
      const endpointName = "PJSIP_agent_w7_01";
      const carrierChannelId = "carrier-1";
      const prevEndpoints = process.env.VOICE_PBX_HANDOFF_OPERATOR_ENDPOINTS;

      const session = await h.seedSession({
        withCarrierLeg: true,
        providerCallId: carrierChannelId,
      });
      await bindCallRecording(session);
      process.env.VOICE_PBX_HANDOFF_OPERATOR_ENDPOINTS = JSON.stringify([
        { brandId: session.brandId, operatorId: agentId, endpointName },
      ]);

      let pbx: Awaited<ReturnType<typeof createAnsweredPbxRelay>> | undefined;
      try {
        const beforeEnqueue = await h.sessionRepo.findSessionById(
          session.voiceSessionId,
        );
        const enqueued = await h.handoffService.enqueueWaitingHandoff({
          voiceSessionId: session.voiceSessionId,
          initiatedBy: "customer_request",
          reasonSummary: "PBX 雙向轉送未釋放防護測試",
          customerGoal: "確認轉接後不可提前交還 AI",
          expectedLeaseEpoch: beforeEnqueue!.leaseEpoch,
        });
        const handoffRef = enqueued.handoffRef;
        await h.handoffQueueService.assignAgent(handoffRef, agentId);
        const beforeTakeover = await h.sessionRepo.findSessionById(
          session.voiceSessionId,
        );
        const takeover = await h.handoffService.beginTakeover({
          voiceSessionId: session.voiceSessionId,
          handoffRef,
          agentId,
          expectedLeaseEpoch: beforeTakeover!.leaseEpoch,
        });

        const ownerProofRef: { current?: PbxHandoffBridgeProof } = {};
        let ownerLeaseEpoch = 0;
        pbx = await createAnsweredPbxRelay({
          sessionId: session.voiceSessionId,
          carrierChannelId,
          endpointName,
          verifyPbxHandoffOwner: () =>
            h.handoffService.verifyPbxHandoffOwner({
              voiceSessionId: session.voiceSessionId,
              handoffId: handoffRef,
              resourceScopeId: session.scopeId,
              routeProfileVersion: 1,
              leaseEpoch: ownerLeaseEpoch,
              agentId,
              carrierChannelId,
              expectedBridgeAttempt: takeover.expectedBridgeAttempt,
              proof: ownerProofRef.current,
            }),
        });

        const prepared = await pbx.prepare();
        expect(prepared).toBeDefined();
        const proof: PbxHandoffBridgeProof = {
          carrierChannelId,
          agentChannelId: pbx.leg.agentChannelId,
          relayChannelId: prepared!.relayChannelId,
          bridgeId: prepared!.bridgeId,
          endpointName,
        };
        ownerProofRef.current = proof;

        await h.handoffService.preparePbxHandoffCompletion({
          voiceSessionId: session.voiceSessionId,
          handoffId: handoffRef,
          resourceScopeId: session.scopeId,
          expectedLeaseEpoch: takeover.reboundLeaseEpoch,
          expectedSessionVersion: takeover.expectedSessionVersion,
          expectedBridgeAttempt: takeover.expectedBridgeAttempt,
          agentId,
          pbx: { routeProfileVersion: 1, proof },
        });
        const bridged = await h.handoffService.completeHandoffToHuman({
          voiceSessionId: session.voiceSessionId,
          handoffId: handoffRef,
          resourceScopeId: session.scopeId,
          expectedLeaseEpoch: takeover.reboundLeaseEpoch,
          expectedSessionVersion: takeover.expectedSessionVersion,
          expectedBridgeAttempt: takeover.expectedBridgeAttempt,
          agentId,
          pbx: { routeProfileVersion: 1, proof },
        });
        ownerLeaseEpoch = bridged.leaseEpoch;

        const activated = await pbx.activate(prepared!, {
          handoffId: handoffRef,
          agentId,
          expectedBridgeAttempt: takeover.expectedBridgeAttempt,
          capabilityToken: "pbx-e2e-cap",
        });
        expect(activated).toEqual({ sessionVersion: bridged.sessionVersion });

        const acked = await h.handoffService.recordMediaActivationAck({
          voiceSessionId: session.voiceSessionId,
          handoffRef,
          expectedLeaseEpoch: bridged.leaseEpoch,
          mediaAckVersion: 1,
        });
        expect(acked.session.controlOwner).toBe("human");
        expect(acked.session.conversationMode).toBe("human");

        // Confirm live two-way PBX relay before attempting return-to-ai.
        pbx.talk();
        expect(pbx.exchanged().toAgent).toHaveLength(1);
        expect(pbx.exchanged().toCaller).toHaveLength(1);
        expect(pbx.inboundCount()).toBe(0);
        let discarded = 0;
        pbx.gateway.sendAudio(
          session.voiceSessionId,
          new Uint8Array(160).fill(33),
          undefined,
          () => {
            discarded += 1;
          },
        );
        expect(discarded).toBe(1);
        expect(pbx.gateway.reopenWaitingCallAudio(session.voiceSessionId)).toBe(
          false,
        );

        const drafts = new VoiceBookingDraftService(
          h.bookingRepo,
          locationService,
          bookingAreas as ServiceAreaService,
          products,
        );
        const commands = (
          h.domainPorts as unknown as {
            booking?: { commands?: VoiceBookingCommandService };
          }
        ).booking?.commands;
        const controller = new VoiceBookingController(
          {} as never,
          {} as never,
          undefined,
          h.capabilityService,
          h.capabilityGuard,
          h.sessionService,
          h.bookingRepo,
          h.authorizationService,
          h.handoffService,
          undefined,
          geoStub,
          undefined,
          h.contactService,
          h.sessionRepo,
          drafts,
          h.confirmationService,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          commands,
          locationService,
          h.ownedMobility,
          complaints,
          undefined,
          h.otpStub as never,
          h.callbackService,
          vehicleEligibility,
          vehicleMatrix,
          h.ordersRepo,
          products,
          new UnavailableMaskedCallPort(),
        );
        const reflector = new Reflector();
        const authGuard = new BootstrapAuthGuard(reflector);
        const invokeReturnToAi = async (
          targetSessionId: string,
          targetHandoffId: string,
          headers: Record<string, string>,
          body: Parameters<VoiceBookingController["returnHandoffToAi"]>[3],
        ) => {
          const requestUrl = `/api/callcenter/voice/sessions/${encodeURIComponent(targetSessionId)}/handoffs/${encodeURIComponent(targetHandoffId)}/return-to-ai`;
          const request: {
            headers: Record<string, string>;
            method: string;
            url: string;
            originalUrl: string;
            identity?: BootstrapRequestIdentity | null;
          } = {
            headers,
            method: "POST",
            url: requestUrl,
            originalUrl: requestUrl,
          };
          await authGuard.canActivate({
            switchToHttp: () => ({ getRequest: () => request }),
            getHandler: () =>
              VoiceBookingController.prototype.returnHandoffToAi,
            getClass: () => VoiceBookingController,
          } as never);
          return controller.returnHandoffToAi(
            targetSessionId,
            targetHandoffId,
            request.identity ?? null,
            body,
            `req-${randomUUID().slice(0, 8)}`,
          );
        };
        const opsHeaders = {
          "x-actor-type": "ops_user",
          "x-realm": "ops",
          "x-actor-id": agentId,
          "x-tenant-id": session.brandId,
        };

        // Both simulated=false and simulated=true MUST be rejected while PBX bridge is unretired.
        await expect(
          invokeReturnToAi(session.voiceSessionId, handoffRef, opsHeaders, {
            agentId,
            expectedLeaseEpoch: acked.session.leaseEpoch,
            expectedSessionVersion: acked.session.sessionVersion,
            resolutionSummary: "PBX 轉送未釋放不可交還 (simulated=false)",
            simulated: false,
          }),
        ).rejects.toMatchObject({
          status: 409,
          response: { error: { code: "VOICE_HANDOFF_PBX_MEDIA_ACTIVE" } },
        });
        await expect(
          invokeReturnToAi(session.voiceSessionId, handoffRef, opsHeaders, {
            agentId,
            expectedLeaseEpoch: acked.session.leaseEpoch,
            expectedSessionVersion: acked.session.sessionVersion,
            resolutionSummary: "PBX 轉送未釋放不可交還 (simulated=true)",
            simulated: true,
          }),
        ).rejects.toMatchObject({
          status: 409,
          response: { error: { code: "VOICE_HANDOFF_PBX_MEDIA_ACTIVE" } },
        });
        await expect(
          invokeReturnToAi(session.voiceSessionId, handoffRef, opsHeaders, {
            agentId,
            expectedLeaseEpoch: acked.session.leaseEpoch,
            expectedSessionVersion: acked.session.sessionVersion,
            resolutionSummary: "非布林 simulated 應回 400",
            simulated: "true" as unknown as boolean,
          }),
        ).rejects.toMatchObject({
          status: 400,
          response: { error: { code: "VOICE_HANDOFF_RESOLUTION_INVALID" } },
        });

        // Verify ZERO DB / event / audit side effects and PBX relay remains intact.
        const afterSession = await h.sessionRepo.findSessionById(
          session.voiceSessionId,
        );
        expect(afterSession?.controlOwner).toBe("human");
        expect(afterSession?.dialogState).toBe("human_controlled");
        expect(afterSession?.conversationMode).toBe("human");
        expect(afterSession?.leaseEpoch).toBe(acked.session.leaseEpoch);
        expect(afterSession?.sessionVersion).toBe(acked.session.sessionVersion);

        const afterHandoff = await h.pool.query<{
          queue_status: string;
          handoff_status: string;
          summary: Record<string, unknown>;
        }>(
          "SELECT queue_status, handoff_status, summary FROM voice.handoff WHERE handoff_id = $1",
          [handoffRef],
        );
        expect(afterHandoff.rows[0]!.queue_status).toBe("connected");
        expect(afterHandoff.rows[0]!.handoff_status).toBe("connected");
        expect(afterHandoff.rows[0]!.summary.returnedToAi).not.toBe(true);
        expect(afterHandoff.rows[0]!.summary.pbxBridge).toEqual(proof);

        const eventCount = await h.pool.query<{ c: string }>(
          `SELECT COUNT(*)::text AS c
           FROM voice.application_event
           WHERE voice_session_id = $1
             AND handoff_ref = $2
             AND event_type = 'human_handoff_resolved'`,
          [session.voiceSessionId, handoffRef],
        );
        expect(Number(eventCount.rows[0]!.c)).toBe(0);

        const auditCount = await h.pool.query<{ c: string }>(
          `SELECT COUNT(*)::text AS c
           FROM admin.audit_logs
           WHERE action_name = 'return_handoff_to_ai'
             AND resource_id = $1`,
          [handoffRef],
        );
        expect(Number(auditCount.rows[0]!.c)).toBe(0);

        pbx.talk();
        expect(pbx.exchanged().toAgent).toHaveLength(2);
        expect(pbx.exchanged().toCaller).toHaveLength(2);
        expect(pbx.inboundCount()).toBe(0);
        pbx.gateway.sendAudio(
          session.voiceSessionId,
          new Uint8Array(160).fill(33),
          undefined,
          () => {
            discarded += 1;
          },
        );
        expect(discarded).toBe(2);
        expect(pbx.gateway.reopenWaitingCallAudio(session.voiceSessionId)).toBe(
          false,
        );

        // Positive control: a non-PBX simulated ACK handoff still returns to AI.
        const simSession = await h.seedSession({ withCarrierLeg: true });
        await bindCallRecording(simSession);
        const simBeforeEnqueue = await h.sessionRepo.findSessionById(
          simSession.voiceSessionId,
        );
        const simEnqueued = await h.handoffService.enqueueWaitingHandoff({
          voiceSessionId: simSession.voiceSessionId,
          initiatedBy: "customer_request",
          reasonSummary: "無 PBX relay 模擬交接正向對照",
          customerGoal: "確認純模擬 ACK 後可正常交還 AI",
          expectedLeaseEpoch: simBeforeEnqueue!.leaseEpoch,
        });
        const simAgentId = `sim-agent-${randomUUID().slice(0, 8)}`;
        const simBeforeTakeover = await h.sessionRepo.findSessionById(
          simSession.voiceSessionId,
        );
        const simTakeover = await h.handoffService.beginTakeover({
          voiceSessionId: simSession.voiceSessionId,
          handoffRef: simEnqueued.handoffRef,
          agentId: simAgentId,
          expectedLeaseEpoch: simBeforeTakeover!.leaseEpoch,
        });
        const simBridged = await h.handoffService.completeHandoffToHuman({
          voiceSessionId: simSession.voiceSessionId,
          handoffId: simEnqueued.handoffRef,
          resourceScopeId: simSession.scopeId,
          agentId: simAgentId,
          expectedBridgeAttempt: simTakeover.expectedBridgeAttempt,
          expectedLeaseEpoch: simTakeover.reboundLeaseEpoch,
          expectedSessionVersion: simTakeover.expectedSessionVersion,
        });
        const simAcked = await h.handoffService.recordMediaActivationAck({
          voiceSessionId: simSession.voiceSessionId,
          handoffRef: simEnqueued.handoffRef,
          expectedLeaseEpoch: simBridged.leaseEpoch,
          mediaAckVersion: 1,
        });
        const simReturned = await invokeReturnToAi(
          simSession.voiceSessionId,
          simEnqueued.handoffRef,
          {
            "x-actor-type": "ops_user",
            "x-realm": "ops",
            "x-actor-id": simAgentId,
            "x-tenant-id": simSession.brandId,
          },
          {
            agentId: simAgentId,
            expectedLeaseEpoch: simAcked.session.leaseEpoch,
            expectedSessionVersion: simAcked.session.sessionVersion,
            resolutionSummary: "無實際 PBX relay 之模擬 ACK 可成功交還 AI",
            simulated: true,
          },
        );
        expect(simReturned.data.session.controlOwner).toBe("ai");
        expect(simReturned.data.session.leaseEpoch).toBe(
          simAcked.session.leaseEpoch + 1,
        );
        const simHandoffRow = await h.pool.query<{ queue_status: string }>(
          "SELECT queue_status FROM voice.handoff WHERE handoff_id = $1",
          [simEnqueued.handoffRef],
        );
        expect(simHandoffRow.rows[0]!.queue_status).toBe("completed");
        const simEventCount = await h.pool.query<{ c: string }>(
          `SELECT COUNT(*)::text AS c
           FROM voice.application_event
           WHERE voice_session_id = $1
             AND handoff_ref = $2
             AND event_type = 'human_handoff_resolved'`,
          [simSession.voiceSessionId, simEnqueued.handoffRef],
        );
        expect(Number(simEventCount.rows[0]!.c)).toBe(1);
      } finally {
        pbx?.stop();
        if (prevEndpoints === undefined) {
          delete process.env.VOICE_PBX_HANDOFF_OPERATOR_ENDPOINTS;
        } else {
          process.env.VOICE_PBX_HANDOFF_OPERATOR_ENDPOINTS = prevEndpoints;
        }
      }
    });
  },
);
