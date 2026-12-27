/**
 * Full Audio-Bridge (`attachNativeVoiceCallBridge` / `NativeVoiceCallRoute`)
 * <-> Real Localhost HTTP `apps/api` (`VoiceBookingController` +
 * `SnakeCaseInterceptor`) <-> Real PostGIS 16 E2E Suite.
 *
 * Exercises the FULL worker audio-routing stack end-to-end:
 *   - Real `attachNativeVoiceCallBridge` (output fence, VAD/echo gate,
 *     `ConfirmationEchoReference`, `handoff_wait` / active mode tracking)
 *   - Real `createPbxConfirmationReadbackAudioPlayer` (WAV -> 8 kHz G.711
 *     μ-law 20ms carrier frames sent via `pbx.sendAudio`)
 *   - Real `createNativeConfirmationReadbackPlayer` (HTTP
 *     `markConfirmationReadbackCompleted` arming)
 *   - Real `createNativeToolCallExecutor` + `VoiceApiClient` over real TCP
 *     HTTP `fetch` (`deepToSnakeCase` wire contract)
 *   - Real `VoiceBookingController`, `VoiceCapabilityService`/`Guard`,
 *     `VoiceToolGatewayService`, `VoiceDomainToolPorts`,
 *     `VoiceHandoffService`, `VoiceConfirmationService`,
 *     `VoiceLocationService`, `OwnedMobilityService`, and PostGIS 16.
 *
 * Scenarios:
 *   Audio-1: Ambiguous pickup disambiguation -> prepare -> real WAV-to-μ-law
 *            readback -> spoken caller frames -> confirm -> order in PostGIS.
 *   Audio-2: Echo-only reflection negative control -> only `reflectReadback`
 *            on inbound leg -> confirm never accepted -> 0 orders in PostGIS.
 *   Audio-3: Scheduled `taxi_reservation` + >2m aged B03 time change through
 *            real audio bridge -> order, assignment & task synced.
 *   Audio-4: Cancel fee preview (fee-known 85, zero mutation) -> real
 *            WAV-to-μ-law readback + spoken confirm -> order cancelled.
 *   Audio-5: `request_handoff` through bridge -> simulated takeover & ACK ->
 *            AI fenced -> HTTP `return-to-ai` (`simulated: true`) ->
 *            `get_handoff_status` -> AI resumes `prepare_booking` + readback
 *            + spoken confirm on the SAME live audio bridge.
 *   Audio-6: `contact_driver` through bridge -> real `VoiceApiClient`
 *            (`handoff_request` scope) -> fail-closed
 *            `UnavailableMaskedCallPort` AND simulated `MaskedCallPort`
 *            (DB event + zero raw driver phone leak on HTTP wire).
 *
 * Requires explicit `UV_BOOKING_TEST_DATABASE_URL`.
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type {
  GeocodeCandidate,
  OwnedOrderRecord,
  VoiceToolExecutionRequest,
} from "@drts/contracts";
import { Reflector } from "../../../../apps/api/node_modules/@nestjs/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ApiRequestError } from "../../../../apps/api/src/common/api-envelope";
import type { BootstrapRequestIdentity } from "../../../../apps/api/src/common/auth/auth.types";
import { BootstrapAuthGuard } from "../../../../apps/api/src/common/auth/bootstrap-auth.guard";
import { deepToSnakeCase } from "../../../../apps/api/src/common/snake-case.interceptor";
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
import { VoiceBookingCommandService } from "../../../../apps/api/src/modules/voice-booking/voice-booking-command.service";
import { VoiceBookingDraftService } from "../../../../apps/api/src/modules/voice-booking/voice-booking-draft.service";
import { VoiceBookingController } from "../../../../apps/api/src/modules/voice-booking/voice-booking.controller";
import { createPbxConfirmationReadbackAudioPlayer } from "../../../../apps/voice-media-worker/src/server/native-confirmation-wiring";
import {
  scopeForVoiceTool,
  VoiceApiClient,
} from "../../../../apps/voice-media-worker/src/server/voice-api-client";
import {
  createR03Bridge,
  makeSpeechMuLawFrame,
  makeValidAsteriskWav,
  reflectReadback,
} from "../../../unit/voice-r03-confirm-utterance-evidence-20261210/bridge-fixture";
import {
  createW7PgHarness,
  WORKLOAD_IDENTITY,
  type SeededSession,
  type W7PgHarness,
} from "../../../integration/voice-customer-service/w7-handoff-recovery/harness";

const connectionString = process.env.UV_BOOKING_TEST_DATABASE_URL;
const HOUR = 60 * 60_000;
const RAW_DRIVER_PHONE = "0988123456";
const MASKED_PROXY_URI = "tel:+886285559900,,9912";
const WORKLOAD_TOKEN = "e2e-audio-bridge-workload-token";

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

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw ? JSON.parse(raw) : undefined;
}

function headersRecord(
  headers: IncomingMessage["headers"],
): Record<string, string | string[] | undefined> {
  return Object.fromEntries(Object.entries(headers));
}

function errorToHttp(err: unknown): {
  status: number;
  code: string;
  message: string;
} {
  if (err instanceof ApiRequestError) {
    const response = err.getResponse() as {
      error?: { code?: string; message?: string };
    };
    return {
      status: err.getStatus(),
      code: response?.error?.code ?? "API_REQUEST_ERROR",
      message: response?.error?.message ?? err.message,
    };
  }
  const anyErr = err as {
    status?: number;
    code?: string;
    message?: string;
    getStatus?: () => number;
  };
  if (typeof anyErr?.getStatus === "function") {
    return {
      status: anyErr.getStatus(),
      code: anyErr.code ?? "HTTP_ERROR",
      message: anyErr.message ?? "HTTP error",
    };
  }
  return {
    status: 500,
    code: anyErr?.code ?? "INTERNAL_ERROR",
    message: err instanceof Error ? err.message : String(err),
  };
}

describe.skipIf(!connectionString)(
  "AI Voice CS Full Audio-Bridge (NativeVoiceCallRoute) <-> HTTP apps/api <-> PostGIS 16 E2E",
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

    let activeMaskedCallPort: MaskedCallPort = new UnavailableMaskedCallPort();
    let server: Server;
    let baseUrl: string;
    let apiClient: VoiceApiClient;
    let lastRawToolWireBody = "";

    beforeAll(async () => {
      h = await createW7PgHarness(connectionString!);
      await h.pool.query(
        "CREATE SCHEMA IF NOT EXISTS reg; CREATE SCHEMA IF NOT EXISTS billing;",
      );
      await h.pool.query(
        migration("V0012__phase1_remaining_runtime_snapshots.sql"),
      );
      await h.pool.query(migration("V0123__complaint_command_identity.sql"));

      complaints = new ComplaintService(
        h.auditService,
        new ComplaintRepository(h.database),
      );
      await complaints.onModuleInit();

      geoStub = makeAmbiguousGeoStub();
      locationService = new VoiceLocationService(geoStub);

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
            geometryVersionRefs: ["geo-audio-e2e-v1"],
            policyCodes: ["policy-audio-e2e-v1"],
            reasonCodes: [],
            reasonMessages: [],
          })),
          serviceAreaCodes: ["TAIPEI_METRO"],
          geometryVersionRefs: ["geo-audio-e2e-v1"],
          reasonCodes: [],
          reasonMessages: [],
        }),
      } as unknown as Pick<ServiceAreaService, "evaluate">;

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

      const passThroughIdempotency = {
        execute: async <T>(args: {
          execute: () => Promise<{ data: T }>;
        }): Promise<{ data: T }> => args.execute(),
      };

      const delegatingMaskedCallPort: MaskedCallPort = {
        isAvailable: () => activeMaskedCallPort.isAvailable(),
        createSession: (input, options) =>
          activeMaskedCallPort.createSession(input, options),
      };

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
        passThroughIdempotency as never,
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
        delegatingMaskedCallPort,
      );

      const authGuard = new BootstrapAuthGuard(new Reflector());
      server = createServer(async (req, res) => {
        const requestId = `req-${randomUUID().slice(0, 8)}`;
        const sendJson = (status: number, payload: unknown) => {
          const body = JSON.stringify(deepToSnakeCase(payload));
          res.writeHead(status, {
            "content-type": "application/json",
            "x-request-id": requestId,
          });
          res.end(body);
        };

        try {
          const method = req.method ?? "GET";
          const url = new URL(req.url ?? "/", "http://127.0.0.1");
          const pathname = url.pathname;
          const headers = headersRecord(req.headers);

          const requireWorkload = () => {
            if (req.headers.authorization !== `Bearer ${WORKLOAD_TOKEN}`) {
              throw new ApiRequestError(
                401,
                "AUTH_REQUIRED",
                "Missing workload bearer token.",
              );
            }
            return WORKLOAD_IDENTITY;
          };

          if (
            method === "POST" &&
            pathname === "/callcenter/voice/capabilities"
          ) {
            const identity = requireWorkload();
            const body = (await readJsonBody(req)) as Parameters<
              VoiceBookingController["issueCapability"]
            >[1];
            sendJson(
              200,
              await controller.issueCapability(
                identity,
                body,
                req.headers["idempotency-key"] as string | undefined,
                requestId,
              ),
            );
            return;
          }

          const getSessionMatch =
            /^\/callcenter\/voice\/sessions\/([^/]+)$/.exec(pathname);
          if (method === "GET" && getSessionMatch) {
            requireWorkload();
            sendJson(
              200,
              await controller.getSession(
                decodeURIComponent(getSessionMatch[1]!),
                requestId,
              ),
            );
            return;
          }

          const toolExecMatch =
            /^\/callcenter\/voice\/sessions\/([^/]+)\/tool-executions$/.exec(
              pathname,
            );
          if (method === "POST" && toolExecMatch) {
            const body = (await readJsonBody(req)) as VoiceToolExecutionRequest;
            sendJson(
              200,
              await controller.executeToolCall(
                decodeURIComponent(toolExecMatch[1]!),
                headers,
                body,
                requestId,
              ),
            );
            return;
          }

          const readbackMatch =
            /^\/callcenter\/voice\/sessions\/([^/]+)\/confirmations\/([^/]+)\/readback-completed$/.exec(
              pathname,
            );
          if (method === "POST" && readbackMatch) {
            const body = (await readJsonBody(req)) as {
              playbackSequence?: unknown;
              playbackGeneration?: unknown;
            };
            sendJson(
              200,
              await controller.markConfirmationReadbackCompleted(
                decodeURIComponent(readbackMatch[1]!),
                decodeURIComponent(readbackMatch[2]!),
                headers,
                body,
                requestId,
              ),
            );
            return;
          }

          const returnToAiMatch =
            /^\/callcenter\/voice\/sessions\/([^/]+)\/handoffs\/([^/]+)\/return-to-ai$/.exec(
              pathname,
            );
          if (method === "POST" && returnToAiMatch) {
            const requestLike: {
              headers: Record<string, string | string[] | undefined>;
              method: string;
              url: string;
              originalUrl: string;
              identity?: BootstrapRequestIdentity | null;
            } = {
              headers,
              method,
              url: pathname,
              originalUrl: req.url ?? pathname,
            };
            await authGuard.canActivate({
              switchToHttp: () => ({ getRequest: () => requestLike }),
              getHandler: () =>
                VoiceBookingController.prototype.returnHandoffToAi,
              getClass: () => VoiceBookingController,
            } as never);
            const body = (await readJsonBody(req)) as Parameters<
              VoiceBookingController["returnHandoffToAi"]
            >[3];
            sendJson(
              200,
              await controller.returnHandoffToAi(
                decodeURIComponent(returnToAiMatch[1]!),
                decodeURIComponent(returnToAiMatch[2]!),
                requestLike.identity ?? null,
                body,
                requestId,
              ),
            );
            return;
          }

          sendJson(404, {
            success: false,
            error: { code: "NOT_FOUND", message: `Unknown route ${pathname}` },
          });
        } catch (err) {
          const mapped = errorToHttp(err);
          sendJson(mapped.status, {
            success: false,
            error: { code: mapped.code, message: mapped.message },
          });
        }
      });

      await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", resolve),
      );
      baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

      apiClient = new VoiceApiClient(
        {
          baseUrl,
          fetchImpl: async (input, init) => {
            const resp = await fetch(input, init);
            if (String(input).includes("/tool-executions")) {
              lastRawToolWireBody = await resp.clone().text();
            }
            return resp;
          },
        },
        {
          getToken: async () => WORKLOAD_TOKEN,
        },
      );
    }, 180_000);

    afterAll(async () => {
      if (server) {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
      await h?.close();
    }, 30_000);

    /**
     * Mounts the real production `attachNativeVoiceCallBridge` wired to:
     *   - real `VoiceApiClient` over localhost HTTP
     *   - real `createPbxConfirmationReadbackAudioPlayer` (WAV -> G.711 μ-law
     *     carrier frames recorded in `readbackFrames`)
     */
    function openAudioBridge(session: SeededSession) {
      const readbackFrames: Uint8Array[] = [];
      const playAudio = createPbxConfirmationReadbackAudioPlayer(
        {
          sendAudio: (_id, chunk, onTransmitted) => {
            readbackFrames.push(chunk.slice());
            onTransmitted?.();
          },
        },
        async () => makeValidAsteriskWav(1600),
      );
      const bridge = createR03Bridge(
        session.voiceSessionId,
        apiClient,
        playAudio,
      );
      return { bridge, readbackFrames };
    }

    async function waitReadbackCount(
      bridge: ReturnType<typeof createR03Bridge>,
      expected: number,
    ) {
      await bridge.played(expected);
      expect(bridge.events[expected - 1]?.event_type).toBe(
        "confirmation_readback_completed",
      );
    }

    async function confirmWithSpokenAudio(
      bridge: ReturnType<typeof createR03Bridge>,
      proposalRef: string,
      playedCount: number,
      decision: "confirm" | "reject" = "confirm",
    ) {
      const presented = await bridge.tool({
        name: "present_confirmation",
        args: { proposal_ref: proposalRef },
      });
      expect(presented.outcome, presented.error_message).toBe("ok");
      await waitReadbackCount(bridge, playedCount);

      // Distinct caller speech frames (not echo) followed by silence so VAD
      // closes the utterance and attaches canonical evidence on the bridge.
      bridge.speech();
      bridge.silence();

      return bridge.tool({
        name: "respond_to_confirmation",
        args: { proposal_ref: proposalRef, decision },
      });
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
          `AUD-${vehicleId.slice(0, 5)}`,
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
              dispatchJob: { dispatchJobId: string };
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
            latestEtaMinutes: 4,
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
        await tx.query(
          `INSERT INTO ops.passenger_dispatch_disclosure_snapshots
             (snapshot_id, order_id, dispatch_job_id, assignment_id, assignment_version, record, created_at, superseded_at)
           VALUES ($1, $2, $3, $4, 1, $5::jsonb, now(), NULL)`,
          [
            randomUUID(),
            orderId,
            bundle.dispatchJob.dispatchJobId,
            bundle.assignment.assignmentId,
            JSON.stringify({
              snapshotId: `snap_${bundle.assignment.assignmentId}`,
              orderId,
              dispatchJobId: bundle.dispatchJob.dispatchJobId,
              assignmentId: bundle.assignment.assignmentId,
              assignmentVersion: 1,
              supersededAt: null,
              driver: {
                driverId,
                displayName: "陳司機",
                registrationNumber: "AUD-REG-001",
                rawPhoneHint: RAW_DRIVER_PHONE,
              },
              vehicle: {
                vehicleId,
                plateNumber: `AUD-${vehicleId.slice(0, 5)}`,
                model: "Toyota Camry",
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
        await h.bookingRepo.upsertLocationTask({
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
        return locationRef;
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

    it("Audio-1: ambiguous pickup -> WAV-to-μ-law readback -> spoken caller frames -> confirmed booking", async () => {
      const session = await h.seedSession({ withCarrierLeg: true });
      await bindCallRecording(session);
      const { bridge, readbackFrames } = openAudioBridge(session);
      try {
        const search1 = await bridge.tool({
          name: "resolve_location",
          args: {
            mode: "search",
            field: "pickup",
            description: "台北車站附近",
            clues: { landmark: "台北車站" },
          },
        });
        expect(search1.outcome).toBe("needs_input");
        const taskRef = requiredRef(search1.data.task_ref);
        const locTaskRef = requiredRef(search1.data.location_task_ref);
        const cands1 =
          (search1.data.candidates as Array<Record<string, unknown>>) ?? [];

        const refined = await bridge.tool({
          name: "resolve_location",
          args: {
            mode: "refine",
            field: "pickup",
            location_task_ref: locTaskRef,
            expected_resolution_version: Number(
              search1.data.resolution_version,
            ),
            description: "台北車站東三門 北平西路",
            clue_updates: [
              { op: "set", field: "entrance_description", value: "東三門" },
            ],
            reject_candidate_refs: [requiredRef(cands1[1]!.candidate_ref)],
          },
        });
        let pickupLocationRef: string;
        if (
          refined.outcome === "ok" &&
          typeof refined.data.location_ref === "string"
        ) {
          pickupLocationRef = refined.data.location_ref;
        } else {
          const refinedCands =
            (refined.data.candidates as Array<Record<string, unknown>>) ?? [];
          const selected = await bridge.tool({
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
          pickupLocationRef = requiredRef(selected.data.location_ref);
        }

        const dropSearch = await bridge.tool({
          name: "resolve_location",
          args: {
            mode: "search",
            task_ref: taskRef,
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
            (dropSearch.data.candidates as Array<Record<string, unknown>>) ??
            [];
          const selDrop = await bridge.tool({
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
          expect(selDrop.outcome, selDrop.error_message).toBe("ok");
          dropoffLocationRef = requiredRef(selDrop.data.location_ref);
        }

        const prep = await bridge.tool({
          name: "prepare_booking",
          args: {
            task_ref: taskRef,
            pickup_location_ref: pickupLocationRef,
            dropoff_location_ref: dropoffLocationRef,
            timing: { mode: "on_demand" },
            passenger_count: 1,
          },
        });
        expect(prep.outcome, prep.error_message).toBe("ok");

        const booked = await confirmWithSpokenAudio(
          bridge,
          requiredRef(prep.data.proposal_ref),
          1,
        );
        expect(booked.outcome, booked.error_message).toBe("ok");
        expect(readbackFrames.length).toBeGreaterThanOrEqual(10);
        const orderId = requiredRef(booked.data.booking_ref);

        const row = await h.pool.query(
          "SELECT order_id FROM ops.phase1_owned_orders WHERE order_id = $1",
          [orderId],
        );
        expect(row.rowCount).toBe(1);
      } finally {
        bridge.close();
      }
    });

    it("Audio-2: echo-only reflection on inbound leg must never confirm booking (0 orders created)", async () => {
      const session = await h.seedSession({ withCarrierLeg: true });
      await bindCallRecording(session);
      const { bridge, readbackFrames } = openAudioBridge(session);
      try {
        const taskRef = `task_aud_echo_${randomUUID().slice(0, 8)}`;
        const stops = await seedResolvedStops(session, taskRef);
        const prep = await bridge.tool({
          name: "prepare_booking",
          args: {
            task_ref: taskRef,
            ...stops,
            timing: { mode: "on_demand" },
            passenger_count: 1,
          },
        });
        expect(prep.outcome, prep.error_message).toBe("ok");
        const proposalRef = requiredRef(prep.data.proposal_ref);

        const presented = await bridge.tool({
          name: "present_confirmation",
          args: { proposal_ref: proposalRef },
        });
        expect(presented.outcome, presented.error_message).toBe("ok");
        await waitReadbackCount(bridge, 1);
        expect(readbackFrames.length).toBeGreaterThanOrEqual(10);

        // Feed ONLY a delayed, attenuated reflection of the real transmitted
        // readback frames (no distinct caller utterance).
        const echoed = reflectReadback(readbackFrames, 0.45, 160);
        bridge.inbound(echoed);
        bridge.silence();

        const beforeOrders = await h.pool.query<{ cnt: string }>(
          "SELECT COUNT(*)::text AS cnt FROM ops.phase1_owned_orders WHERE record->>'voiceSessionId' = $1",
          [session.voiceSessionId],
        );
        const attempt = await bridge.tool({
          name: "respond_to_confirmation",
          args: { proposal_ref: proposalRef, decision: "confirm" },
        });
        expect(attempt.outcome).not.toBe("ok");
        expect(bridge.requests.length).toBe(0);

        const afterOrders = await h.pool.query<{ cnt: string }>(
          "SELECT COUNT(*)::text AS cnt FROM ops.phase1_owned_orders WHERE record->>'voiceSessionId' = $1",
          [session.voiceSessionId],
        );
        expect(Number(afterOrders.rows[0]!.cnt)).toBe(
          Number(beforeOrders.rows[0]!.cnt),
        );
      } finally {
        bridge.close();
      }
    });

    it("Audio-3: scheduled taxi_reservation + >2m aged B03 time change through real audio bridge", async () => {
      const session = await h.seedSession({ withCarrierLeg: true });
      await bindCallRecording(session);
      const { bridge } = openAudioBridge(session);
      try {
        const taskRef = `task_aud_res_${randomUUID().slice(0, 8)}`;
        const stops = await seedResolvedStops(session, taskRef);
        const t1 = taipeiTomorrowIso(8, 30);

        const prep = await bridge.tool({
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
          },
        });
        expect(prep.outcome, prep.error_message).toBe("ok");
        const booked = await confirmWithSpokenAudio(
          bridge,
          requiredRef(prep.data.proposal_ref),
          1,
        );
        expect(booked.outcome, booked.error_message).toBe("ok");
        const orderId = requiredRef(booked.data.booking_ref);
        const assigned = await assignRealDriver(orderId);

        const expiredIso = new Date(Date.now() - 5 * 60_000).toISOString();
        const backdateSql = (table: string, pk: string) => `
          UPDATE ${table}
          SET record = jsonb_set(
            jsonb_set(
              record,
              '{bookingQualification,pickup,validUntil}',
              to_jsonb($2::text)
            ),
            '{bookingQualification,dropoff,validUntil}',
            to_jsonb($2::text)
          )
          WHERE ${pk} = $1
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

        const t2 = taipeiTomorrowIso(10, 0);
        const changePrep = await bridge.tool({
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
        const changed = await confirmWithSpokenAudio(
          bridge,
          requiredRef(changePrep.data.proposal_ref),
          2,
        );
        expect(changed.outcome, changed.error_message).toBe("ok");

        const expectedUtc = new Date(t2).toISOString();
        const [orderAfter, assignAfter, taskAfter] = await Promise.all([
          h.pool.query<{ req_at: string }>(
            "SELECT record->'bookingQualification'->>'requestedAt' AS req_at FROM ops.phase1_owned_orders WHERE order_id = $1",
            [orderId],
          ),
          h.pool.query<{ req_at: string }>(
            "SELECT record->'bookingQualification'->>'requestedAt' AS req_at FROM ops.phase1_dispatch_assignments WHERE assignment_id = $1",
            [assigned.assignmentId],
          ),
          h.pool.query<{ req_at: string }>(
            "SELECT record->'bookingQualification'->>'requestedAt' AS req_at FROM ops.phase1_driver_tasks WHERE task_id = $1",
            [assigned.taskId],
          ),
        ]);
        expect(new Date(orderAfter.rows[0]!.req_at).toISOString()).toBe(
          expectedUtc,
        );
        expect(new Date(assignAfter.rows[0]!.req_at).toISOString()).toBe(
          expectedUtc,
        );
        expect(new Date(taskAfter.rows[0]!.req_at).toISOString()).toBe(
          expectedUtc,
        );
      } finally {
        bridge.close();
      }
    });

    it("Audio-4: cancel fee preview (fee-known 85, zero mutation) -> real readback + spoken confirm -> cancelled", async () => {
      const session = await h.seedSession({ withCarrierLeg: true });
      await bindCallRecording(session);
      const { bridge } = openAudioBridge(session);
      try {
        const taskRef = `task_aud_cxl_${randomUUID().slice(0, 8)}`;
        const stops = await seedResolvedStops(session, taskRef);
        const prep = await bridge.tool({
          name: "prepare_booking",
          args: {
            task_ref: taskRef,
            ...stops,
            timing: { mode: "on_demand" },
            passenger_count: 1,
          },
        });
        const booked = await confirmWithSpokenAudio(
          bridge,
          requiredRef(prep.data.proposal_ref),
          1,
        );
        const orderId = requiredRef(booked.data.booking_ref);
        await assignRealDriver(orderId);
        await h.pool.query(
          `UPDATE ops.phase1_owned_orders
           SET record = record || '{"cancellationFeeMinor": 85}'::jsonb
           WHERE order_id = $1`,
          [orderId],
        );

        const preview = await bridge.tool({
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

        const cancelled = await confirmWithSpokenAudio(
          bridge,
          requiredRef(preview.data.proposal_ref),
          2,
        );
        expect(cancelled.outcome, cancelled.error_message).toBe("ok");
        const afterCancel = await h.pool.query<{ status: string }>(
          "SELECT record->>'status' AS status FROM ops.phase1_owned_orders WHERE order_id = $1",
          [orderId],
        );
        expect(afterCancel.rows[0]!.status).toBe("cancelled");
      } finally {
        bridge.close();
      }
    });

    it("Audio-5: handoff -> takeover -> return-to-ai -> SAME live audio bridge resumes booking + readback", async () => {
      const session = await h.seedSession({ withCarrierLeg: true });
      await bindCallRecording(session);
      const { bridge } = openAudioBridge(session);
      try {
        const taskRef = `task_aud_ho_${randomUUID().slice(0, 8)}`;
        const stops = await seedResolvedStops(session, taskRef);

        const hoRes = await bridge.tool({
          name: "request_handoff",
          args: {
            initiated_by: "customer_request",
            reason_summary: "音訊橋接轉人工演練",
            customer_goal: "人工核對後交還同通 AI 通話繼續叫車",
          },
        });
        expect(hoRes.outcome, hoRes.error_message).toBe("ok");
        const handoffRef = requiredRef(hoRes.data.handoff_ref);

        const agentId = `aud-agent-${randomUUID().slice(0, 8)}`;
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
        const acked = await h.handoffService.recordMediaActivationAck({
          voiceSessionId: session.voiceSessionId,
          handoffRef,
          expectedLeaseEpoch: bridged.leaseEpoch,
          mediaAckVersion: 1,
        });

        // While human owns session, bridge's tool call is fenced (never succeeds).
        const fencedRes = await bridge.tool({
          name: "prepare_booking",
          args: {
            task_ref: taskRef,
            ...stops,
            timing: { mode: "on_demand" },
            passenger_count: 1,
          },
        });
        expect(fencedRes.outcome).not.toBe("ok");

        // Simulated human seat resolves via real HTTP return-to-ai endpoint
        const summary = "人工已處理完成並交還同一通音訊橋接 AI";
        const returnUrl = `${baseUrl}/callcenter/voice/sessions/${encodeURIComponent(session.voiceSessionId)}/handoffs/${encodeURIComponent(handoffRef)}/return-to-ai`;
        const returnPayload = JSON.stringify({
          agentId,
          expectedLeaseEpoch: acked.session.leaseEpoch,
          expectedSessionVersion: acked.session.sessionVersion,
          resolutionSummary: summary,
          resolutionOutcome: "resolved",
          handledActions: ["audio_bridge_verified"],
          simulated: true,
        });
        const systemResp = await fetch(returnUrl, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-actor-type": "system",
            "x-realm": "system",
            "x-actor-id": agentId,
          },
          body: returnPayload,
        });
        expect(systemResp.status).toBe(403);

        const returnResp = await fetch(returnUrl, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-actor-type": "ops_user",
            "x-realm": "ops",
            "x-actor-id": agentId,
            "x-tenant-id": session.brandId,
          },
          body: returnPayload,
        });
        expect(returnResp.status).toBe(200);

        const statusRes = await bridge.tool({
          name: "get_handoff_status",
          args: { handoff_ref: handoffRef },
        });
        expect(statusRes.outcome, statusRes.error_message).toBe("ok");
        expect(statusRes.data.returned_to_ai).toBe(true);
        expect(statusRes.data.conversation_mode).toBe("active");
        expect(statusRes.data.simulated_resolution).toBe(true);
        expect(statusRes.data.resolution_summary).toBe(summary);

        // SAME live audio bridge seamlessly books with real WAV readback & speech!
        const resumedPrep = await bridge.tool({
          name: "prepare_booking",
          args: {
            task_ref: taskRef,
            ...stops,
            timing: { mode: "on_demand" },
            passenger_count: 1,
          },
        });
        expect(resumedPrep.outcome, resumedPrep.error_message).toBe("ok");
        const booked = await confirmWithSpokenAudio(
          bridge,
          requiredRef(resumedPrep.data.proposal_ref),
          1,
        );
        expect(booked.outcome, booked.error_message).toBe("ok");
        const orderId = requiredRef(booked.data.booking_ref);
        const row = await h.pool.query(
          "SELECT order_id FROM ops.phase1_owned_orders WHERE order_id = $1",
          [orderId],
        );
        expect(row.rowCount).toBe(1);
      } finally {
        bridge.close();
      }
    });

    it("Audio-6: contact_driver through real audio bridge (fail-closed + simulated masked call, zero raw phone leak)", async () => {
      expect(scopeForVoiceTool("contact_driver")).toBe("handoff_request");
      const session = await h.seedSession({ withCarrierLeg: true });
      await bindCallRecording(session);
      const { bridge } = openAudioBridge(session);
      try {
        const taskRef = `task_aud_drv_${randomUUID().slice(0, 8)}`;
        const stops = await seedResolvedStops(session, taskRef);
        const prep = await bridge.tool({
          name: "prepare_booking",
          args: {
            task_ref: taskRef,
            ...stops,
            timing: { mode: "on_demand" },
            passenger_count: 1,
          },
        });
        const booked = await confirmWithSpokenAudio(
          bridge,
          requiredRef(prep.data.proposal_ref),
          1,
        );
        const orderId = requiredRef(booked.data.booking_ref);
        await assignRealDriver(orderId);

        activeMaskedCallPort = new UnavailableMaskedCallPort();
        const unavailRes = await bridge.tool({
          name: "contact_driver",
          args: { booking_ref: orderId, reason: "confirm_pickup" },
        });
        expect(unavailRes.outcome).toBe("unavailable");
        expect(unavailRes.error_code).toBe("CAPABILITY_UNAVAILABLE");
        expect(lastRawToolWireBody).not.toContain(RAW_DRIVER_PHONE);

        activeMaskedCallPort = {
          isAvailable: () => true,
          createSession: async (input) => {
            expect(JSON.stringify(input)).not.toContain(RAW_DRIVER_PHONE);
            return {
              contactUri: MASKED_PROXY_URI,
              expiresAt: new Date(Date.now() + 600_000).toISOString(),
              providerName: "simulated-masked-call-audio-e2e",
            };
          },
        };
        const okRes = await bridge.tool({
          name: "contact_driver",
          args: { booking_ref: orderId, reason: "confirm_gate" },
        });
        expect(okRes.outcome, okRes.error_message).toBe("ok");
        expect(okRes.data.contact_status).toBe("masked_session_ready");
        expect(okRes.data.masked_contact_uri).toBe(MASKED_PROXY_URI);
        expect(lastRawToolWireBody).not.toContain(RAW_DRIVER_PHONE);

        const evt = await h.pool.query<{ cnt: string }>(
          `SELECT COUNT(*)::text AS cnt
           FROM voice.application_event
           WHERE voice_session_id = $1 AND event_type = 'driver_contact_session_created'`,
          [session.voiceSessionId],
        );
        expect(Number(evt.rows[0]!.cnt)).toBe(1);
        // Sanity check unused import stays purposeful if needed:
        expect(makeSpeechMuLawFrame().byteLength).toBe(160);
      } finally {
        bridge.close();
      }
    });
  },
);
