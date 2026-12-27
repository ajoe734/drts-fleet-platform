import { createHash, randomBytes, randomUUID } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { VoiceAgentToolCall } from "@drts/contracts";
import {
  VoiceCapabilityGuard,
  VoiceCapabilityService,
} from "../../../../apps/api/src/common/auth";
import { computePayloadHash } from "../../../../apps/api/src/common/idempotency/canonical-json";
import { AuditNotificationService } from "../../../../apps/api/src/modules/audit-notification/audit-notification.service";
import { VoiceHandoffQueueRepository } from "../../../../apps/api/src/modules/callcenter/voice-handoff-queue.repository";
import { VoiceHandoffQueueService } from "../../../../apps/api/src/modules/callcenter/voice-handoff-queue.service";
import { GeoService } from "../../../../apps/api/src/modules/geo/geo.service";
import { MockGeoProvider } from "../../../../apps/api/src/modules/geo/mock-geo.provider";
import { VoiceLocationService } from "../../../../apps/api/src/modules/geo/voice-location.service";
import { ServiceAreaRepository } from "../../../../apps/api/src/modules/service-area/service-area.repository";
import { ServiceAreaService } from "../../../../apps/api/src/modules/service-area/service-area.service";
import { ServiceProductRepository } from "../../../../apps/api/src/modules/service-product/service-product.repository";
import { ServiceProductService } from "../../../../apps/api/src/modules/service-product/service-product.service";
import { VoiceBookingAuthorizationService } from "../../../../apps/api/src/modules/voice-booking/voice-booking-authorization.service";
import {
  createVoiceBookingCommandAccess,
  VoiceCommandCheckpointAuthority,
} from "../../../../apps/api/src/modules/voice-booking/voice-booking-command-access";
import { VoiceBookingCommandService } from "../../../../apps/api/src/modules/voice-booking/voice-booking-command.service";
import { VoiceBookingDraftService } from "../../../../apps/api/src/modules/voice-booking/voice-booking-draft.service";
import { VoiceBookingRepository } from "../../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import { VoiceCheckpointRepository } from "../../../../apps/api/src/modules/voice-booking/voice-checkpoint.repository";
import { VoiceConfirmationService } from "../../../../apps/api/src/modules/voice-booking/voice-confirmation.service";
import { VoiceContactService } from "../../../../apps/api/src/modules/voice-booking/voice-contact.service";
import { VoiceDomainToolPorts } from "../../../../apps/api/src/modules/voice-booking/voice-domain-tool-ports";
import { VoiceEvidenceService } from "../../../../apps/api/src/modules/voice-booking/voice-evidence.service";
import { VoiceHandoffService } from "../../../../apps/api/src/modules/voice-booking/voice-handoff.service";
import { VoiceHandoffToolPorts } from "../../../../apps/api/src/modules/voice-booking/voice-handoff-tool-ports";
import { VoiceLineScopeService } from "../../../../apps/api/src/modules/voice-booking/voice-line-scope.service";
import { VoicePbxAdmissionService } from "../../../../apps/api/src/modules/voice-booking/voice-pbx-admission.service";
import { VoiceSessionRepository } from "../../../../apps/api/src/modules/voice-booking/voice-session.repository";
import { VoiceSessionService } from "../../../../apps/api/src/modules/voice-booking/voice-session.service";
import { VoiceToolGatewayService } from "../../../../apps/api/src/modules/voice-booking/voice-tool-gateway.service";
import { captureR03CallerEvidence } from "../../../unit/voice-r03-confirm-utterance-evidence-20261210/bridge-fixture";
import { verifyBooking } from "./booking-probe";
import {
  DISPATCH_ISOLATION_SQL,
  assertDispatchIsolationAcceptance,
  assertDispatchIsolationPassed,
  createComposeDispatchIsolationHook,
  freezePreCallAllowlist,
  verifyPostCallDispatchIsolation,
  withReadOnlyTransaction,
  // @ts-expect-error -- untyped ESM harness module
} from "./dispatch-isolation.mjs";
import {
  withVoiceAudioDatabase,
  type VoiceAudioDatabaseRun,
} from "./postgres-run";
import { seedVoiceAudioRun, type VoiceAudioFixture } from "./run-fixture";

const CANDIDATE_SHA = "c".repeat(40);
const tempDirs: string[] = [];
const readOnlyFiles: string[] = [];

function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), "dispatch-iso-pg-"));
  tempDirs.push(dir);
  return dir;
}

function trackReadOnly(path: string) {
  readOnlyFiles.push(path);
  return path;
}

function sha256(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

function stubAdmissionEnv(fixture: VoiceAudioFixture, keyHex: string) {
  vi.stubEnv("VOICE_PBX_ROUTE_PROFILE_ID", fixture.routeProfileId);
  vi.stubEnv(
    "VOICE_PBX_ROUTE_PROFILE_VERSION",
    String(fixture.routeProfileVersion),
  );
  vi.stubEnv(
    "JWT_KEY_RING_JSON",
    JSON.stringify([
      {
        kid: "dispatch-isolation-pg",
        status: "active",
        algorithm: "HS256",
        privateKey: keyHex,
      },
    ]),
  );
}

async function admitSyntheticCall(
  run: VoiceAudioDatabaseRun,
  fixture: VoiceAudioFixture,
  providerCallId: string,
) {
  const voice = new VoiceBookingRepository(run.database);
  const admission = new VoicePbxAdmissionService(
    new VoiceLineScopeService(voice),
    voice,
    new VoiceCapabilityService(),
  );
  return admission.admitCall(
    {
      authMode: "bootstrap_headers" as const,
      actorType: "system" as const,
      realm: "system" as const,
      actorId: fixture.providerAccountId,
      principalId: fixture.providerAccountId,
      tenantId: null,
      roleFamilies: [],
      roles: [],
      scopes: ["voice:capability:issue"],
      requestId: null,
    },
    {
      providerAccountId: fixture.providerAccountId,
      dnis: fixture.dnis,
      providerCallId,
    },
  );
}

/** Execute a formal confirmation rejection via production gateway/services. */
async function runFormalRefusal(
  run: VoiceAudioDatabaseRun,
  fixture: VoiceAudioFixture,
  admission: Awaited<ReturnType<typeof admitSyntheticCall>>,
  options?: {
    beforeClose?: (
      session: Awaited<ReturnType<VoiceSessionService["getSession"]>>,
    ) => Promise<void>;
  },
) {
  const { database } = run;
  const { sessionId } = admission;
  const voice = new VoiceBookingRepository(database);
  const sessions = new VoiceSessionRepository(database);
  const sessionService = new VoiceSessionService(sessions);
  const session = await sessionService.getSession(sessionId);
  const auth = new VoiceBookingAuthorizationService(voice);
  const guard = new VoiceCapabilityGuard(new VoiceCapabilityService(), voice);
  const headers = { authorization: `Bearer ${admission.lineCapability.token}` };
  const area = new ServiceAreaService(new ServiceAreaRepository(database));
  await area.onModuleInit();
  const products = new ServiceProductService(
    new AuditNotificationService(),
    new ServiceProductRepository(database),
  );
  await products.onModuleInit();
  const drafts = new VoiceBookingDraftService(
    voice,
    new VoiceLocationService(new GeoService(new MockGeoProvider())),
    area,
    products,
  );
  const evidence = new VoiceEvidenceService(
    new VoiceCheckpointRepository(database),
    voice,
  );
  const confirmation = new VoiceConfirmationService(voice, evidence, drafts);
  const commands = new VoiceBookingCommandService(
    voice,
    evidence,
    products,
    area,
    createVoiceBookingCommandAccess(
      new VoiceCapabilityService(),
      guard,
      voice,
      new VoiceCommandCheckpointAuthority(voice),
    ),
  );
  const ports = new VoiceDomainToolPorts(
    new VoiceHandoffToolPorts(
      voice,
      new VoiceHandoffService(
        sessions,
        sessionService,
        voice,
        new VoiceHandoffQueueService(new VoiceHandoffQueueRepository(database)),
      ),
    ),
    undefined,
    undefined,
    {
      sessions: sessionService,
      sessionRepository: sessions,
      contacts: new VoiceContactService(sessions),
      repository: voice,
      drafts,
      confirmation,
      credential: headers.authorization,
      commands,
    },
  );
  const callTool = async (
    toolCall: VoiceAgentToolCall,
    answer?: Awaited<ReturnType<typeof captureR03CallerEvidence>>,
  ) => {
    const current = await sessionService.getSession(sessionId);
    const gateway = new VoiceToolGatewayService(guard, voice, auth, ports, {
      headers,
      deadline: Date.now() + 25_000,
      signal: new AbortController().signal,
    });
    return gateway.executeToolCall({
      toolCall,
      trustedContext: {
        voiceSessionId: sessionId,
        resourceScopeId: fixture.scopeId,
        routeProfileVersion: fixture.routeProfileVersion,
        controlOwner: current.controlOwner,
        leaseEpoch: current.leaseEpoch,
        sessionVersion: current.sessionVersion,
        providerConnectionGeneration:
          answer?.confirmationUtterance?.playbackGeneration ?? 1,
        ...(answer ?? {
          providerResponseId: randomUUID(),
          providerCallId: session.providerCallId,
          sourceUtteranceRefs: [randomUUID()],
        }),
        executionRef: randomUUID(),
        inputEpoch: current.inputEpoch,
        lastProcessedInputSequence: current.lastAppliedControlSequence,
      },
    });
  };

  const scope = await voice.findResourceScopeById(session.resourceScopeId);
  const { record: product, policy } = await new ServiceProductRepository(
    database,
  ).findRuntimeContext("ordinary_taxi", "taxi_realtime");
  if (!scope || !product || !policy) {
    throw new Error("Missing refusal booking scope or product policy");
  }

  const taskRef = randomUUID();
  const operationRef = `op_${randomUUID()}`;
  const expiresAt = new Date(Date.now() + 120_000).toISOString();
  const now = new Date().toISOString();
  const storeStop = async (field: "pickup" | "dropoff") => {
    const locationRef = `locref_${randomUUID()}`;
    const resolvedLocation = {
      rawText: `Synthetic ${field}`,
      selectedCandidateId: randomUUID(),
      entranceId: null,
      resolutionVersion: "v1",
      validUntil: expiresAt,
      locationRef,
      address: {
        ...fixture[field],
        address: `Synthetic ${field}`,
        normalizedAddress: `Synthetic ${field}`,
        geocodeConfidence: "exact",
        resolvedAt: now,
        coordinateSource: "provider_candidate",
      },
    };
    await voice.upsertLocationTask({
      voiceSessionId: sessionId,
      taskRef,
      field,
      locationTaskRef: `loctask_${randomUUID()}`,
      resolutionState: "operationally_validated",
      currentClues: [],
      rejectedCandidateRefs: [],
      candidates: [],
      selectedCandidateRef: resolvedLocation.selectedCandidateId,
      locationRef,
      locationKind: "street_address",
      resolvedLocation,
      pickupPlan: null,
      operationalStatus: "eligible",
      expiresAt,
    });
    const snapshot = await voice.findResolvedLocationByRef(
      sessionId,
      locationRef,
    );
    return { locationRef, snapshot };
  };
  const pickup = await storeStop("pickup");
  const dropoff = await storeStop("dropoff");
  const payload = {
    qualificationScope: {
      resourceScopeId: scope.scopeId,
      scopeVersion: scope.version,
    },
    scopeOwner: {
      brandId: scope.brandId,
      operatingUnitId: scope.operatingUnitId,
    },
    runtimePolicyUpdatedAt: policy.updatedAt,
    serviceProductUpdatedAt: product.updatedAt,
    pickupLocation: pickup.snapshot,
    dropoffLocation: dropoff.snapshot,
    timing: { mode: "on_demand" },
    passengerCount: 1,
    luggageCount: 0,
  };
  const intent = await voice.createOrGetTaskIntent({
    voiceSessionId: sessionId,
    taskRef,
    operationRef,
    action: "create_owned_order",
    effect: "create_booking",
  });
  const proposal = await voice.createProposal({
    voiceSessionId: sessionId,
    taskRef,
    operationRef,
    intentId: intent.intentId,
    proposalRef: `prop_${randomUUID()}`,
    proposalVersion: 1,
    effect: "create_booking",
    resourceRefs: [],
    payload,
    payloadHash: computePayloadHash(payload),
    resourceVersions: {},
    policyVersion: `scope-v${scope.version}`,
    locationEvidenceRefs: [pickup.locationRef, dropoff.locationRef],
    authoritativeReadback: "Synthetic pickup and dropoff",
    readbackVersion: "v1",
    confirmationPurpose: "create_booking",
    expiresAt,
  });
  const presented = await callTool({
    name: "present_confirmation",
    args: { proposal_ref: proposal.proposalRef },
  });
  const confirmationId = String(presented.data.confirmation_id);
  const answer = await captureR03CallerEvidence(
    sessionId,
    confirmationId,
    async (meta) =>
      confirmation.markProposalReadbackCompleted({
        voiceSessionId: sessionId,
        confirmationId,
        ...meta,
      }),
  );
  const rejected = await callTool(
    {
      name: "respond_to_confirmation",
      args: { proposal_ref: proposal.proposalRef, decision: "reject" },
    },
    answer,
  );
  expect(rejected.outcome).toBe("ok");
  expect(rejected.data.decision_status).toBe("rejected");
  const persisted = await voice.findConfirmationById(confirmationId);
  expect(persisted).toMatchObject({
    state: "invalidated",
    decision: "reject",
  });

  const current = await sessionService.getSession(sessionId);
  if (options?.beforeClose) {
    await options.beforeClose(current);
  }
  const legId = admission.carrierLegId;
  if (!legId) throw new Error("Admission did not create a carrier leg");
  await sessionService.closeSessionWithFinalizeRecording({
    voiceSessionId: sessionId,
    expectedSessionVersion: current.sessionVersion,
    expectedLeaseEpoch: current.leaseEpoch,
    pbxCarrierLegId: legId,
    recordingId: `recording-${session.callId}`,
    closeEvent: {
      source: "media_worker",
      sourceEventId: randomUUID(),
      occurredAt: new Date().toISOString(),
      sequence: current.lastAppliedControlSequence + 1,
      eventType: "call.ended",
      payload: { reason: "caller_hangup" },
    },
  });
  return session;
}

async function readCommittedConsentLinkage(run: VoiceAudioDatabaseRun) {
  const { rows } = await run.database.query<{
    voice_session_id: string;
    call_id: string;
    provider_call_id: string;
    order_id: string;
    dispatch_job_id: string;
  }>(
    `SELECT s.voice_session_id::text AS voice_session_id,
            s.call_id,
            s.provider_call_id,
            r.order_id,
            j.dispatch_job_id
       FROM voice.session s
       JOIN voice.command_receipt r ON r.call_id = s.call_id AND r.action = 'create_owned_order'
       JOIN ops.phase1_dispatch_jobs j ON j.order_id = r.order_id`,
  );
  expect(rows).toHaveLength(1);
  return rows[0]!;
}

function assertDeidentified(receipt: unknown, rawIds: string[]) {
  const text = JSON.stringify(receipt);
  for (const id of rawIds) {
    expect(text.includes(id), `raw identifier leaked: ${id}`).toBe(false);
  }
}

describe.skipIf(process.env.VOICE_AUDIO_HOSTED_PG !== "1")(
  "dispatch isolation verifier on real migrated PostGIS",
  () => {
    afterEach(() => {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      while (readOnlyFiles.length > 0) {
        const path = readOnlyFiles.pop()!;
        try {
          chmodSync(path, 0o600);
        } catch {
          // Already removed or absent.
        }
      }
      while (tempDirs.length > 0) {
        rmSync(tempDirs.pop()!, { recursive: true, force: true });
      }
    });

    it("checks the actual carrier end after ordinary hangup, including an open session", async () => {
      const dir = makeTempDir();
      await withVoiceAudioDatabase(process.env, async (accept) => {
        const a = await seedVoiceAudioRun(accept);
        await withVoiceAudioDatabase(process.env, async (decline) => {
          const b = await seedVoiceAudioRun(decline);
          for (const [expectedOutcome, run, fixture, otherFixture] of [
            ["consent", accept, a, b],
            ["refusal", decline, b, a],
          ] as const) {
            stubAdmissionEnv(fixture, randomBytes(32).toString("hex"));
            const callBinding = `sip-${randomUUID()}@isolated`;
            const { handle } = await freezePreCallAllowlist({
              run,
              fixture,
              candidateSha: CANDIDATE_SHA,
              callBinding,
              allowlistPath: trackReadOnly(
                join(dir, expectedOutcome + ".json"),
              ),
            });
            const admission = await admitSyntheticCall(
              run,
              fixture,
              `ch-${randomUUID()}`,
            );
            // Reach the committed decision without the probe's normal explicit
            // session finalization. Use the production gateway hangup path below.
            const boundary = new Error("Stop before explicit close");
            if (expectedOutcome === "consent") {
              const guard = vi
                .spyOn(
                  VoiceSessionService.prototype,
                  "closeSessionWithFinalizeRecording",
                )
                .mockRejectedValueOnce(boundary);
              try {
                await expect(
                  verifyBooking(run, fixture, admission),
                ).rejects.toBe(boundary);
              } finally {
                guard.mockRestore();
              }
            } else {
              await expect(
                runFormalRefusal(run, fixture, admission, {
                  beforeClose: async () => {
                    throw boundary;
                  },
                }),
              ).rejects.toBe(boundary);
            }
            const sessions = new VoiceSessionRepository(run.database);
            const service = new VoiceSessionService(sessions);
            const current = await service.getSession(admission.sessionId);
            const linked =
              expectedOutcome === "consent"
                ? await readCommittedConsentLinkage(run)
                : undefined;
            const call = {
              callBinding,
              voiceSessionId: current.voiceSessionId,
              callId: current.callId,
              providerCallId: current.providerCallId,
              ...(linked
                ? {
                    orderId: linked.order_id,
                    dispatchJobId: linked.dispatch_job_id,
                  }
                : {}),
            };
            const read = () =>
              verifyPostCallDispatchIsolation({
                run,
                handle,
                candidateSha: CANDIDATE_SHA,
                call,
                expectedOutcome,
                otherFixture,
              });
            const rejectLive = async () => {
              const check = await read();
              expect(check.passed).toBe(false);
              expect(check.callEnded).toBe(false);
              expect(check.dispatchAcceptanceEligible).toBe(false);
              expect(check.reasons).toContain("call_not_ended");
            };
            await rejectLive();
            const handoff = new VoiceHandoffService(
              sessions,
              service,
              new VoiceBookingRepository(run.database),
              new VoiceHandoffQueueService(
                new VoiceHandoffQueueRepository(run.database),
              ),
            );
            const legId = admission.carrierLegId;
            if (!legId) throw new Error("Missing carrier");
            const end = await handoff.closePbxHandoffCarrier({
              voiceSessionId: current.voiceSessionId,
              resourceScopeId: fixture.scopeId,
              routeProfileVersion: fixture.routeProfileVersion,
              leaseEpoch: current.leaseEpoch,
              carrierChannelId: current.providerCallId,
              carrierLegId: legId,
              occurredAt: new Date().toISOString(),
            });
            expect(end.sessionClosed).toBe(false);
            const post = await read();
            expect(post.passed).toBe(true);
            expect(post.callEnded).toBe(true);
            expect(post.controlsVerified).toBe(true);
            expect(post.dispatchAcceptanceEligible).toBe(
              expectedOutcome === "consent",
            );
            if (expectedOutcome === "consent")
              assertDispatchIsolationAcceptance(post);
            // Fault injection only in this disposable DB. A closed session
            // must never substitute for an end marker on the inbound leg.
            await run.database.query(
              "UPDATE voice.session SET dialog_state='closed', media_state='ended' WHERE voice_session_id=$1",
              [current.voiceSessionId],
            );
            expect((await read()).passed).toBe(true);
            await run.database.query(
              "UPDATE voice.call_leg SET ended_at=NULL WHERE leg_id=$1",
              [legId],
            );
            await rejectLive();
          }
        });
      });
    }, 480_000);

    it("verifies consent + refusal twin DBs, full control matrix, cross-DB/tamper/backfill refusal, and COMPOSE hook", async () => {
      const dir = makeTempDir();
      const keyHex = randomBytes(32).toString("hex");

      await withVoiceAudioDatabase(process.env, async (consentRun) => {
        const consentFixture = await seedVoiceAudioRun(consentRun);

        await withVoiceAudioDatabase(process.env, async (refusalRun) => {
          const refusalFixture = await seedVoiceAudioRun(refusalRun);

          // Prove the two runs have strictly disjoint seeds.
          expect(consentFixture.runId).not.toBe(refusalFixture.runId);
          expect(consentFixture.scopeId).not.toBe(refusalFixture.scopeId);
          expect(consentFixture.driverId).not.toBe(refusalFixture.driverId);
          expect(consentFixture.vehicleId).not.toBe(refusalFixture.vehicleId);

          // --- Consent call via COMPOSE hook + formal verifyBooking ---
          stubAdmissionEnv(consentFixture, keyHex);
          const consentAllowlist = trackReadOnly(
            join(dir, "consent-allowlist.json"),
          );
          const consentCallBinding = `sip-consent-${randomUUID()}@isolated`;
          const hook = createComposeDispatchIsolationHook({
            run: consentRun,
            fixture: consentFixture,
            candidateSha: CANDIDATE_SHA,
            allowlistPath: consentAllowlist,
            preCallReceiptPath: join(dir, "consent-precall.json"),
            postCallReceiptPath: join(dir, "consent-postcall.json"),
            otherFixture: refusalFixture,
          });

          const wrapped = hook.wrapDriveCall({
            callBinding: consentCallBinding,
            expectedOutcome: "consent",
            driveCall: async () => {
              const admission = await admitSyntheticCall(
                consentRun,
                consentFixture,
                `ch-consent-${randomUUID()}`,
              );
              const booking = await verifyBooking(
                consentRun,
                consentFixture,
                admission,
              );
              return { status: "passed", booking };
            },
            resolveCallEvidence: async () => {
              const linked = await readCommittedConsentLinkage(consentRun);
              return {
                call: {
                  callBinding: consentCallBinding,
                  voiceSessionId: linked.voice_session_id,
                  callId: linked.call_id,
                  providerCallId: linked.provider_call_id,
                  orderId: linked.order_id,
                  dispatchJobId: linked.dispatch_job_id,
                },
              };
            },
          });

          const consentOutcome = await wrapped({
            candidateSha: CANDIDATE_SHA,
            step: { id: "booking_happy_path", order: 2 },
          });
          expect(consentOutcome.driveResult.status).toBe("passed");
          expect(consentOutcome.postCall.passed).toBe(true);
          expect(consentOutcome.postCall.verdict).toBe(
            "verified_dispatch_isolated",
          );
          expect(consentOutcome.postCall.dispatchAcceptanceEligible).toBe(true);
          expect(consentOutcome.postCall.savedBeforeSession).toBe(true);
          expect(consentOutcome.postCall.sessionMatched).toBe(true);
          expect(consentOutcome.postCall.callEnded).toBe(true);
          expect(consentOutcome.postCall.controlsVerified).toBe(true);
          expect(consentOutcome.postCall.reasons).toEqual([]);
          expect(consentOutcome.postCall.controls).toEqual({
            own: {
              orders: 1,
              jobs: 1,
              assignments: 1,
              tasks: 1,
              outsideScope: 0,
              outsideDriver: 0,
              outsideVehicle: 0,
              otherScopes: 0,
              otherDrivers: 0,
              otherVehicles: 0,
            },
            swapScope: {
              orders: 1,
              jobs: 1,
              assignments: 1,
              tasks: 1,
              outsideScope: 4,
              outsideDriver: 0,
              outsideVehicle: 0,
              otherScopes: 1,
              otherDrivers: 0,
              otherVehicles: 0,
            },
            swapDriver: {
              orders: 1,
              jobs: 1,
              assignments: 1,
              tasks: 1,
              outsideScope: 0,
              outsideDriver: 2,
              outsideVehicle: 0,
              otherScopes: 0,
              otherDrivers: 1,
              otherVehicles: 0,
            },
            swapVehicle: {
              orders: 1,
              jobs: 1,
              assignments: 1,
              tasks: 1,
              outsideScope: 0,
              outsideDriver: 0,
              outsideVehicle: 2,
              otherScopes: 0,
              otherDrivers: 0,
              otherVehicles: 1,
            },
            swapAll: {
              orders: 1,
              jobs: 1,
              assignments: 1,
              tasks: 1,
              outsideScope: 4,
              outsideDriver: 2,
              outsideVehicle: 2,
              otherScopes: 1,
              otherDrivers: 1,
              otherVehicles: 1,
            },
          });
          assertDispatchIsolationAcceptance(consentOutcome.postCall);

          const consentLinked = await readCommittedConsentLinkage(consentRun);
          assertDeidentified(consentOutcome.preCall, [
            consentRun.runId,
            consentFixture.scopeId,
            consentFixture.driverId,
            consentFixture.vehicleId,
            consentCallBinding,
            `voice_audio_${consentRun.runId.replaceAll("-", "")}`,
          ]);
          assertDeidentified(consentOutcome.postCall, [
            consentRun.runId,
            refusalRun.runId,
            consentFixture.scopeId,
            consentFixture.driverId,
            consentFixture.vehicleId,
            refusalFixture.scopeId,
            refusalFixture.driverId,
            refusalFixture.vehicleId,
            consentCallBinding,
            consentLinked.voice_session_id,
            consentLinked.call_id,
            consentLinked.provider_call_id,
            consentLinked.order_id,
            consentLinked.dispatch_job_id,
          ]);

          // --- Refusal call via formal gateway rejection ---
          stubAdmissionEnv(refusalFixture, keyHex);
          const refusalAllowlist = trackReadOnly(
            join(dir, "refusal-allowlist.json"),
          );
          const refusalCallBinding = `sip-refusal-${randomUUID()}@isolated`;
          const refusalPre = await freezePreCallAllowlist({
            run: refusalRun,
            fixture: refusalFixture,
            candidateSha: CANDIDATE_SHA,
            callBinding: refusalCallBinding,
            allowlistPath: refusalAllowlist,
            publicReceiptPath: join(dir, "refusal-precall.json"),
          });

          const refusalAdmission = await admitSyntheticCall(
            refusalRun,
            refusalFixture,
            `ch-refusal-${randomUUID()}`,
          );
          const refusalSession = await runFormalRefusal(
            refusalRun,
            refusalFixture,
            refusalAdmission,
            {
              beforeClose: async (openSession) => {
                // Finding (2): verifying before the carrier ends must fail with call_not_ended.
                const midCall = await verifyPostCallDispatchIsolation({
                  run: refusalRun,
                  handle: refusalPre.handle,
                  candidateSha: CANDIDATE_SHA,
                  call: {
                    callBinding: refusalCallBinding,
                    voiceSessionId: openSession.voiceSessionId,
                    callId: openSession.callId,
                    providerCallId: openSession.providerCallId,
                  },
                  expectedOutcome: "refusal",
                  otherFixture: consentFixture,
                });
                expect(midCall.passed).toBe(false);
                expect(midCall.callEnded).toBe(false);
                expect(midCall.dispatchAcceptanceEligible).toBe(false);
                expect(midCall.reasons).toContain("call_not_ended");
              },
            },
          );
          const refusalPost = await verifyPostCallDispatchIsolation({
            run: refusalRun,
            handle: refusalPre.handle,
            candidateSha: CANDIDATE_SHA,
            call: {
              callBinding: refusalCallBinding,
              voiceSessionId: refusalSession.voiceSessionId,
              callId: refusalSession.callId,
              providerCallId: refusalSession.providerCallId,
            },
            expectedOutcome: "refusal",
            otherFixture: consentFixture,
            publicReceiptPath: join(dir, "refusal-postcall.json"),
          });
          expect(refusalPost.passed).toBe(true);
          expect(refusalPost.callEnded).toBe(true);
          expect(refusalPost.controlsVerified).toBe(true);
          expect(refusalPost.verdict).toBe("verified_refusal_no_dispatch");
          expect(refusalPost.dispatchAcceptanceEligible).toBe(false);
          expect(refusalPost.controls.own).toEqual({
            orders: 0,
            jobs: 0,
            assignments: 0,
            tasks: 0,
            outsideScope: 0,
            outsideDriver: 0,
            outsideVehicle: 0,
            otherScopes: 0,
            otherDrivers: 0,
            otherVehicles: 0,
          });
          expect(refusalPost.controls.swapScope.otherScopes).toBe(1);
          expect(refusalPost.controls.swapDriver.otherDrivers).toBe(1);
          expect(refusalPost.controls.swapVehicle.otherVehicles).toBe(1);
          assertDispatchIsolationPassed(refusalPost);
          expect(() => assertDispatchIsolationAcceptance(refusalPost)).toThrow(
            "zero_dispatch_not_acceptance",
          );

          // Finding (3): refusal with non-null CRM linked_order_id must fail.
          const origRefusalCrm = await refusalRun.database.query<{
            record: unknown;
          }>("SELECT record FROM crm.phase1_call_sessions WHERE call_id = $1", [
            refusalSession.callId,
          ]);
          try {
            await refusalRun.database.query(
              `UPDATE crm.phase1_call_sessions
                  SET record = jsonb_set(record, '{linkedOrderId}', '"unexpected-refusal-order"'::jsonb)
                WHERE call_id = $1`,
              [refusalSession.callId],
            );
            const badRefusalLink = await verifyPostCallDispatchIsolation({
              run: refusalRun,
              handle: refusalPre.handle,
              candidateSha: CANDIDATE_SHA,
              call: {
                callBinding: refusalCallBinding,
                voiceSessionId: refusalSession.voiceSessionId,
                callId: refusalSession.callId,
                providerCallId: refusalSession.providerCallId,
              },
              expectedOutcome: "refusal",
              otherFixture: consentFixture,
            });
            expect(badRefusalLink.passed).toBe(false);
            expect(badRefusalLink.reasons).toContain(
              "crm_order_linkage_mismatch",
            );
          } finally {
            await refusalRun.database.query(
              `UPDATE crm.phase1_call_sessions SET record = $2::jsonb WHERE call_id = $1`,
              [
                refusalSession.callId,
                JSON.stringify(origRefusalCrm.rows[0]!.record),
              ],
            );
          }

          // Treating zero-dispatch refusal DB as consent must fail.
          const zeroAsConsent = await verifyPostCallDispatchIsolation({
            run: refusalRun,
            handle: refusalPre.handle,
            candidateSha: CANDIDATE_SHA,
            call: {
              callBinding: refusalCallBinding,
              voiceSessionId: refusalSession.voiceSessionId,
              callId: refusalSession.callId,
              providerCallId: refusalSession.providerCallId,
              orderId: "nonexistent-order",
              dispatchJobId: "nonexistent-job",
            },
            expectedOutcome: "consent",
            otherFixture: consentFixture,
          });
          expect(zeroAsConsent.passed).toBe(false);
          expect(zeroAsConsent.reasons).toContain(
            "zero_dispatch_not_acceptance",
          );

          // --- Cross-DB swap must be rejected ---
          const swappedDb = await verifyPostCallDispatchIsolation({
            run: refusalRun,
            handle: {
              allowlistPath: consentAllowlist,
              receipt: consentOutcome.preCall,
            },
            candidateSha: CANDIDATE_SHA,
            call: {
              callBinding: consentCallBinding,
              voiceSessionId: consentLinked.voice_session_id,
              callId: consentLinked.call_id,
              providerCallId: consentLinked.provider_call_id,
              orderId: consentLinked.order_id,
              dispatchJobId: consentLinked.dispatch_job_id,
            },
            expectedOutcome: "consent",
            otherFixture: consentFixture,
          });
          expect(swappedDb.passed).toBe(false);
          expect(swappedDb.reasons).toEqual(
            expect.arrayContaining([
              "run_id_mismatch",
              "database_mismatch",
              "database_oid_mismatch",
            ]),
          );

          // --- Backfill after call is strictly rejected ---
          await expect(
            freezePreCallAllowlist({
              run: consentRun,
              fixture: consentFixture,
              candidateSha: CANDIDATE_SHA,
              callBinding: `backfill-${randomUUID()}`,
              allowlistPath: join(dir, "backfill.json"),
            }),
          ).rejects.toThrow("precall_not_blank");

          // --- Tampered allowlist is strictly rejected ---
          const tamperedPath = trackReadOnly(join(dir, "tampered.json"));
          writeFileSync(tamperedPath, JSON.stringify({ tampered: true }), {
            mode: 0o400,
          });
          const tampered = await verifyPostCallDispatchIsolation({
            run: consentRun,
            handle: {
              allowlistPath: tamperedPath,
              receipt: consentOutcome.preCall,
            },
            candidateSha: CANDIDATE_SHA,
            call: {
              callBinding: consentCallBinding,
              voiceSessionId: consentLinked.voice_session_id,
              callId: consentLinked.call_id,
              providerCallId: consentLinked.provider_call_id,
              orderId: consentLinked.order_id,
              dispatchJobId: consentLinked.dispatch_job_id,
            },
            expectedOutcome: "consent",
            otherFixture: refusalFixture,
          });
          expect(tampered.passed).toBe(false);
          expect(tampered.reasons).toContain("allowlist_hash_mismatch");

          // --- Late save timestamp is strictly rejected ---
          const lateResult = await verifyPostCallDispatchIsolation({
            run: consentRun,
            handle: {
              allowlistPath: consentAllowlist,
              receipt: {
                ...consentOutcome.preCall,
                savedAtDbEpochUs: String(
                  BigInt(consentOutcome.postCall.sessionCreatedAtEpochUs!) + 1n,
                ),
              },
            },
            candidateSha: CANDIDATE_SHA,
            call: {
              callBinding: consentCallBinding,
              voiceSessionId: consentLinked.voice_session_id,
              callId: consentLinked.call_id,
              providerCallId: consentLinked.provider_call_id,
              orderId: consentLinked.order_id,
              dispatchJobId: consentLinked.dispatch_job_id,
            },
            expectedOutcome: "consent",
            otherFixture: refusalFixture,
          });
          expect(lateResult.passed).toBe(false);
          expect(lateResult.savedBeforeSession).toBe(false);
          expect(lateResult.reasons).toContain(
            "allowlist_saved_after_session_created",
          );

          // Confirm receipt keeps no raw identifiers even on rejection.
          expect(swappedDb.runIdSha256 === sha256(refusalRun.runId)).toBe(true);

          // --- Read-only SQL enforcement & direct row-edit/anomaly regressions ---
          // Reuse consentRun (already migrated and verified) so the whole suite
          // provisions only two fresh PostGIS databases within hosted timeouts.
          const consentCall = {
            callBinding: consentCallBinding,
            voiceSessionId: consentLinked.voice_session_id,
            callId: consentLinked.call_id,
            providerCallId: consentLinked.provider_call_id,
            orderId: consentLinked.order_id,
            dispatchJobId: consentLinked.dispatch_job_id,
          };

          await expect(
            withReadOnlyTransaction(
              consentRun.database,
              async (tx: { query: (sql: string) => Promise<unknown> }) => {
                await tx.query("DELETE FROM ops.phase1_driver_tasks");
              },
            ),
          ).rejects.toThrow(/read-only/i);

          await withReadOnlyTransaction(
            consentRun.database,
            async (tx: { query: (sql: string) => Promise<unknown> }) => {
              await tx.query(DISPATCH_ISOLATION_SQL.orders);
              await tx.query(DISPATCH_ISOLATION_SQL.jobs);
              await tx.query(DISPATCH_ISOLATION_SQL.assignments);
              await tx.query(DISPATCH_ISOLATION_SQL.tasks);
            },
          );

          const verifyConsent = (otherFixture?: VoiceAudioFixture) =>
            verifyPostCallDispatchIsolation({
              run: consentRun,
              handle: {
                allowlistPath: consentAllowlist,
                receipt: consentOutcome.preCall,
              },
              candidateSha: CANDIDATE_SHA,
              call: consentCall,
              expectedOutcome: "consent",
              ...(otherFixture !== undefined ? { otherFixture } : {}),
            });

          // Baseline clean pass with disjoint peer fixture.
          expect((await verifyConsent(refusalFixture)).passed).toBe(true);

          // Finding (1): omitting peer fixture must reject on real migrated PostGIS.
          const noPeer = await verifyConsent();
          expect(noPeer.passed).toBe(false);
          expect(noPeer.controlsVerified).toBe(false);
          expect(noPeer.controls).toBeNull();
          expect(noPeer.dispatchAcceptanceEligible).toBe(false);
          expect(noPeer.reasons).toContain("missing_peer_fixture");
          expect(() => assertDispatchIsolationAcceptance(noPeer)).toThrow(
            "missing_peer_fixture",
          );

          // Finding (2): a half-closed session or non-contract CRM status must reject.
          try {
            await consentRun.database.query(
              `UPDATE voice.session SET dialog_state = 'closed', media_state = 'active' WHERE voice_session_id = $1`,
              [consentLinked.voice_session_id],
            );
            const activeSession = await verifyConsent(refusalFixture);
            expect(activeSession.passed).toBe(false);
            expect(activeSession.callEnded).toBe(false);
            expect(activeSession.dispatchAcceptanceEligible).toBe(false);
            expect(activeSession.reasons).toContain("call_not_ended");
            expect(() =>
              assertDispatchIsolationAcceptance(activeSession),
            ).toThrow("call_not_ended");
          } finally {
            await consentRun.database.query(
              `UPDATE voice.session SET dialog_state = 'closed', media_state = 'ended' WHERE voice_session_id = $1`,
              [consentLinked.voice_session_id],
            );
          }

          const origConsentCrm = await consentRun.database.query<{
            status: string;
            record: unknown;
          }>(
            "SELECT status, record FROM crm.phase1_call_sessions WHERE call_id = $1",
            [consentLinked.call_id],
          );
          try {
            await consentRun.database.query(
              `UPDATE crm.phase1_call_sessions
                  SET status = 'in_progress',
                      record = jsonb_set(record, '{status}', '"in_progress"'::jsonb)
                WHERE call_id = $1`,
              [consentLinked.call_id],
            );
            const badCrmStatus = await verifyConsent(refusalFixture);
            expect(badCrmStatus.passed).toBe(false);
            expect(badCrmStatus.callEnded).toBe(false);
            expect(badCrmStatus.reasons).toContain("call_not_ended");
          } finally {
            await consentRun.database.query(
              `UPDATE crm.phase1_call_sessions SET status = $2, record = $3::jsonb WHERE call_id = $1`,
              [
                consentLinked.call_id,
                origConsentCrm.rows[0]!.status,
                JSON.stringify(origConsentCrm.rows[0]!.record),
              ],
            );
          }

          // Finding (3): V0088 generated linked_order_id & voice_session_id validation on real PostGIS.
          try {
            // Contradictory generated linked_order_id must fail.
            await consentRun.database.query(
              `UPDATE crm.phase1_call_sessions
                  SET record = jsonb_set(record, '{linkedOrderId}', '"foreign-order-1"'::jsonb)
                WHERE call_id = $1`,
              [consentLinked.call_id],
            );
            const genBadOrder = await consentRun.database.query<{
              linked_order_id: string | null;
            }>(
              "SELECT linked_order_id FROM crm.phase1_call_sessions WHERE call_id = $1",
              [consentLinked.call_id],
            );
            expect(genBadOrder.rows[0]!.linked_order_id).toBe(
              "foreign-order-1",
            );
            const contradictoryOrder = await verifyConsent(refusalFixture);
            expect(contradictoryOrder.passed).toBe(false);
            expect(contradictoryOrder.reasons).toContain(
              "crm_order_linkage_mismatch",
            );

            // Matching generated linked_order_id must pass.
            await consentRun.database.query(
              `UPDATE crm.phase1_call_sessions
                  SET record = jsonb_set(record, '{linkedOrderId}', to_jsonb($2::text))
                WHERE call_id = $1`,
              [consentLinked.call_id, consentLinked.order_id],
            );
            const matchedOrder = await verifyConsent(refusalFixture);
            expect(matchedOrder.passed).toBe(true);
            expect(matchedOrder.dispatchAcceptanceEligible).toBe(true);

            // Clearing record.voiceSessionId sets generated voice_session_id IS NULL (FK-safe) and must fail.
            await consentRun.database.query(
              `UPDATE crm.phase1_call_sessions
                  SET record = record - 'voiceSessionId'
                WHERE call_id = $1`,
              [consentLinked.call_id],
            );
            const genNullSession = await consentRun.database.query<{
              voice_session_id: string | null;
            }>(
              "SELECT voice_session_id::text AS voice_session_id FROM crm.phase1_call_sessions WHERE call_id = $1",
              [consentLinked.call_id],
            );
            expect(genNullSession.rows[0]!.voice_session_id).toBeNull();
            const missingVoiceSession = await verifyConsent(refusalFixture);
            expect(missingVoiceSession.passed).toBe(false);
            expect(missingVoiceSession.sessionMatched).toBe(false);
            expect(missingVoiceSession.reasons).toContain(
              "cross_call_mismatch",
            );
          } finally {
            await consentRun.database.query(
              `UPDATE crm.phase1_call_sessions SET status = $2, record = $3::jsonb WHERE call_id = $1`,
              [
                consentLinked.call_id,
                origConsentCrm.rows[0]!.status,
                JSON.stringify(origConsentCrm.rows[0]!.record),
              ],
            );
          }

          // 1. Direct row edit: task driverId swapped -> outsideDriver === 1.
          const origTask = await consentRun.database.query<{ record: unknown }>(
            "SELECT record FROM ops.phase1_driver_tasks",
          );
          try {
            await consentRun.database.query(
              `UPDATE ops.phase1_driver_tasks
                  SET record = jsonb_set(record, '{driverId}', '"foreign-driver"'::jsonb)`,
            );
            const res = await verifyConsent(refusalFixture);
            expect(res.passed).toBe(false);
            expect(res.counts.outsideDriver).toBe(1);
            expect(res.reasons).toContain("outside_driver_detected");
          } finally {
            await consentRun.database.query(
              `UPDATE ops.phase1_driver_tasks SET record = $1::jsonb`,
              [JSON.stringify(origTask.rows[0]!.record)],
            );
          }

          // 2. Direct row edit: remove resourceScopeId from order -> outsideScope === 2 (order + job).
          const origOrder = await consentRun.database.query<{
            record: unknown;
          }>("SELECT record FROM ops.phase1_owned_orders");
          try {
            await consentRun.database.query(
              `UPDATE ops.phase1_owned_orders
                  SET record = (record - 'resourceScopeId') #- '{bookingQualification,resourceScopeId}'`,
            );
            const res = await verifyConsent(refusalFixture);
            expect(res.passed).toBe(false);
            expect(res.counts.outsideScope).toBe(2);
            expect(res.anomalies.missingOrderScope).toBe(1);
            expect(res.reasons).toContain("missing_field_detected");
          } finally {
            await consentRun.database.query(
              `UPDATE ops.phase1_owned_orders SET record = $1::jsonb`,
              [JSON.stringify(origOrder.rows[0]!.record)],
            );
          }

          // 3. Contradictory order scopes (top-level != bookingQualification).
          try {
            await consentRun.database.query(
              `UPDATE ops.phase1_owned_orders
                  SET record = jsonb_set(record, '{resourceScopeId}', '"conflicting-scope"'::jsonb)`,
            );
            const res = await verifyConsent(refusalFixture);
            expect(res.passed).toBe(false);
            expect(res.counts.outsideScope).toBe(2);
            expect(res.anomalies.conflictingOrderFields).toBe(1);
            expect(res.reasons).toContain("conflicting_field_detected");
          } finally {
            await consentRun.database.query(
              `UPDATE ops.phase1_owned_orders SET record = $1::jsonb`,
              [JSON.stringify(origOrder.rows[0]!.record)],
            );
          }

          // 4. Orphan dispatch job pointing to nonexistent order_id.
          try {
            await consentRun.database.query(
              `INSERT INTO ops.phase1_dispatch_jobs (dispatch_job_id, order_id, status, created_at, updated_at, record)
               VALUES ('orphan-job-1', 'missing-order-1', 'matching', now(), now(), '{"dispatchJobId":"orphan-job-1","orderId":"missing-order-1"}'::jsonb)`,
            );
            const res = await verifyConsent(refusalFixture);
            expect(res.passed).toBe(false);
            expect(res.anomalies.orphanJobs).toBe(1);
            expect(res.counts.outsideScope).toBeGreaterThanOrEqual(1);
            expect(res.reasons).toContain("orphan_record_detected");
          } finally {
            await consentRun.database.query(
              `DELETE FROM ops.phase1_dispatch_jobs WHERE dispatch_job_id = 'orphan-job-1'`,
            );
          }

          // 5. Extra foreign driver in reg.phase1_registry_drivers.
          try {
            await consentRun.database.query(
              `INSERT INTO reg.phase1_registry_drivers (driver_id, full_name, work_state, licenses_valid, updated_at, record)
               VALUES ('foreign-driver-1', 'Foreign', 'offline', false, now(), '{"driverId":"foreign-driver-1"}'::jsonb)`,
            );
            const res = await verifyConsent(refusalFixture);
            expect(res.passed).toBe(false);
            expect(res.counts.totalDrivers).toBe(2);
            expect(res.counts.otherDrivers).toBe(1);
            expect(res.reasons).toContain("registry_driver_mismatch");
          } finally {
            await consentRun.database.query(
              `DELETE FROM reg.phase1_registry_drivers WHERE driver_id = 'foreign-driver-1'`,
            );
          }

          // After all restores, baseline still passes untouched.
          expect((await verifyConsent(refusalFixture)).passed).toBe(true);
        });
      });
    }, 480_000);
  },
);
