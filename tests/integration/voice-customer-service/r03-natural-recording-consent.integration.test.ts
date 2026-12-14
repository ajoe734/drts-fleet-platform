/**
 * VOICE-R03-NATURAL-RECORDING-CONSENT-20261210-DEV
 * D1 API/PG coverage for VOICE-R03-NATURAL-RECORDING-CONSENT-20261210.
 * The exported W7 harness runs the dbqa-v0147 migrations (including V0125)
 * in a disposable database. Only the PBX/media provider and HTTP transport
 * are simulated. The parent task owns live bridge wiring and speech grants.
 */
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";

import { VoiceBookingController } from "../../../apps/api/src/modules/voice-booking/voice-booking.controller";
import {
  PBX_RECORDING_CONSENT,
  PBX_RECORDING_EVIDENCE_SOURCE,
  PBX_RECORDING_NOTICE,
} from "../../../apps/api/src/modules/voice-booking/voice-evidence.service";
import { VoiceLineScopeService } from "../../../apps/api/src/modules/voice-booking/voice-line-scope.service";
import {
  VoicePbxAdmissionService,
  type VoiceRecordingEligibilityPolicy,
} from "../../../apps/api/src/modules/voice-booking/voice-pbx-admission.service";
import { VoicePolicyService } from "../../../apps/api/src/modules/voice-booking/voice-policy.service";
import { VoiceUsageService } from "../../../apps/api/src/modules/voice-booking/voice-usage.service";
import { VoiceBookingMetricsService } from "../../../apps/api/src/observability/voice-booking-metrics.service";
import type { PbxGateway } from "../../../apps/voice-media-worker/src/pbx/pbx-gateway";
import type { PbxCarrierDtmfEvent } from "../../../apps/voice-media-worker/src/pbx/stasis-call-controller";
import { attachPbxRecordingConsent } from "../../../apps/voice-media-worker/src/server/pbx-recording-consent";
import type { VoiceApiClient } from "../../../apps/voice-media-worker/src/server/voice-api-client";
import {
  createW7PgHarness,
  WORKLOAD_IDENTITY,
  type W7PgHarness,
} from "./w7-handoff-recovery/harness";

type RecordEvidence = VoiceApiClient["recordPbxRecordingEvidence"];
type Command = Parameters<RecordEvidence>[2];
type Receipt = Awaited<ReturnType<RecordEvidence>>;
type Submission = { command: Command; receipt: Receipt };

const connectionString = process.env.UV_BOOKING_TEST_DATABASE_URL;
const line = { providerAccountId: "r03-trunk", dnis: "1001" };
const brandId = "r03-recording";
const audio = Buffer.alloc(160, 0x42);
const audioSha256 = createHash("sha256").update(audio).digest("hex");

describe.skipIf(!connectionString)(
  "R03 PBX recording consent (PostgreSQL)",
  () => {
    let pg: W7PgHarness;
    let admission: VoicePbxAdmissionService;
    let controller: VoiceBookingController;
    let directory: string;

    beforeAll(async () => {
      pg = await createW7PgHarness(connectionString!);
      directory = await mkdtemp(join(tmpdir(), "r03-notice-"));
      await writeFile(join(directory, `${audioSha256}.ulaw`), audio);

      const profileId = randomUUID();
      vi.stubEnv("VOICE_PBX_ROUTE_PROFILE_ID", profileId);
      vi.stubEnv("VOICE_PBX_ROUTE_PROFILE_VERSION", "1");
      await pg.pool.query(
        "INSERT INTO voice.resource_scope (brand_id, granted_by) VALUES ($1, 'r03')",
        [brandId],
      );
      const policy = new VoicePolicyService(pg.bookingRepo, pg.database);
      const { lineBindingId } = await policy.upsertLineBindingDurable(
        undefined,
        {
          ...line,
          brandId,
          operatingProfileId: "r03",
        },
      );
      await policy.publishRouteProfileDurable(undefined, {
        profileId,
        version: 1,
        languages: ["zh-TW"],
        models: {},
        capabilities: {},
        retryPolicy: {},
        humanFallback: {},
        recordingPolicy: {
          enabled: true,
          consentEvidenceRef: "r03-approval",
          disclosureTextVersion: "r03-v1",
          noticeAudio: {
            sha256: audioSha256,
            format: "ulaw",
            expectedDigit: "1",
          },
          scope: {
            brandIds: [brandId],
            providerAccountIds: [line.providerAccountId],
            lineBindingIds: [lineBindingId],
          },
          effectiveFrom: "2020-01-01T00:00:00.000Z",
          expiresAt: null,
        } satisfies VoiceRecordingEligibilityPolicy,
      });
      admission = new VoicePbxAdmissionService(
        new VoiceLineScopeService(pg.bookingRepo),
        pg.bookingRepo,
        pg.capabilityService,
        policy,
      );
      controller = new VoiceBookingController(
        new VoiceBookingMetricsService(),
        new VoiceUsageService(pg.bookingRepo),
        undefined,
        pg.capabilityService,
        pg.capabilityGuard,
        pg.sessionService,
        pg.bookingRepo,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        pg.sessionRepo,
        undefined,
        undefined,
        undefined,
        admission,
      );
    }, 60_000);

    afterAll(async () => {
      vi.unstubAllEnvs();
      try {
        if (directory) await rm(directory, { recursive: true, force: true });
      } finally {
        await pg?.close();
      }
    });

    // Preserve the worker's session id, bearer credential and command across
    // the in-process HTTP boundary. Never supply a leg or lease on its behalf.
    const post: RecordEvidence = async (id, token, command) =>
      (
        await controller.recordPbxRecordingEvidence(
          id,
          WORKLOAD_IDENTITY,
          `Bearer ${token}`,
          command,
        )
      ).data;

    async function admit() {
      const providerCallId = randomUUID();
      const call = await admission.admitCall(WORKLOAD_IDENTITY, {
        ...line,
        providerCallId,
      });
      const { sessionId, carrierLegId, lineCapability, recordingNotice } = call;
      if (!call.recordingEligible || !carrierLegId || !recordingNotice)
        throw new Error(
          "Expected an eligible PBX admission with a carrier leg and notice",
        );
      const session = await pg.sessionService.getSession(sessionId);
      expect(session.lastAppliedControlSequence).toBe(0);
      expect(
        admission.verifyCallAuthorityToken(call.callAuthorityToken, "admit")
          .scope,
      ).toBeUndefined();
      const events = () => pg.bookingRepo.listSessionEvents(sessionId);
      expect(await events()).toEqual([]);
      // Anchor synthetic provider time to the DB clock, including sub-ms PG precision.
      const { rows } = await pg.pool.query<{ started_at: Date }>(
        "SELECT started_at FROM voice.call_leg WHERE leg_id = $1",
        [carrierLegId],
      );
      const at = (offset: number) =>
        new Date(rows[0]!.started_at.getTime() + offset).toISOString();
      return {
        sessionId,
        carrierLegId,
        providerCallId,
        lineCapability,
        recordingNotice,
        callId: session.callId,
        events,
        at,
      };
    }

    type Call = Awaited<ReturnType<typeof admit>>;

    function expectApplied(call: Call, submission: Submission) {
      const { command, receipt } = submission;
      expect(receipt).toMatchObject({
        applied: true,
        gap: false,
        deduped: false,
        appliedThroughSequence: command.sequence,
        session: { voiceSessionId: call.sessionId },
      });
      return {
        ...command,
        voiceSessionId: call.sessionId,
        legId: call.carrierLegId,
        source: PBX_RECORDING_EVIDENCE_SOURCE,
        providerAccountId: line.providerAccountId,
        leaseEpoch: call.lineCapability.claims.leaseEpoch,
      };
    }

    // Exercise the real notice reader, playback boundary, sequence allocation and
    // DTMF recorder. Without a digit the listener stays open until test cleanup.
    async function playNotice(
      call: Call,
      digit?: string,
      alter?: (command: Command) => Command,
    ) {
      const {
        sessionId,
        carrierLegId,
        providerCallId: carrierChannelId,
        at,
      } = call;
      const events = new EventEmitter();
      const fence = { connectionId: randomUUID(), generation: 1 };
      const markerId = randomUUID();
      const carrier = {
        sessionId,
        carrierLegId,
        carrierChannelId,
        asteriskId: "r03-pbx",
      };
      const frames: Uint8Array[] = [];
      const gateway = Object.assign(events, {
        controller: {
          recordingNoticeContext: () => ({
            ...carrier,
            notice: call.recordingNotice,
            capability: call.lineCapability,
          }),
        },
        capturePlaybackFence: () => fence,
        isRecordingNoticeCurrent: (id, captured) =>
          id === sessionId && captured === fence,
        sendAudio: (_id, frame, sent) => {
          frames.push(frame);
          sent?.();
        },
        awaitRecordingNoticeBoundary: async () => ({
          ...carrier,
          connectionId: fence.connectionId,
          markerId,
          occurredAt: at(1000),
        }),
      } satisfies Pick<
        PbxGateway,
        | "capturePlaybackFence"
        | "isRecordingNoticeCurrent"
        | "sendAudio"
        | "awaitRecordingNoticeBoundary"
      > & {
        controller: Pick<PbxGateway["controller"], "recordingNoticeContext">;
      });

      const submissions: Submission[] = [];
      let failure: unknown;
      const start = attachPbxRecordingConsent(
        gateway as unknown as PbxGateway,
        {
          async getSession(id) {
            const { session } = (await controller.getSession(id)).data;
            const {
              voiceSessionId,
              resourceScopeId,
              routeProfileVersion,
              leaseEpoch,
              sessionVersion,
              lastAppliedControlSequence,
            } = session;
            return {
              session: {
                voiceSessionId,
                resourceScopeId,
                routeProfileVersion,
                leaseEpoch,
                sessionVersion,
                lastAppliedControlSequence,
              },
            };
          },
          async recordPbxRecordingEvidence(id, token, original) {
            const command = alter ? alter(original) : original;
            try {
              const receipt = await post(id, token, command);
              submissions.push({ command, receipt });
              if (command.eventType === PBX_RECORDING_NOTICE) {
                events.emit("notice.stored");
                if (digit)
                  events.emit("call.carrier_dtmf", {
                    ...carrier,
                    digit,
                    durationMs: 80,
                    occurredAt: at(1300),
                    sourceEventId: `asterisk-dtmf:${createHash("sha256").update(randomUUID()).digest("hex")}`,
                  } satisfies PbxCarrierDtmfEvent);
              }
              return receipt;
            } catch (error) {
              failure = error;
              throw error;
            }
          },
          async recordPbxRecordedDisclosure() {
            throw new Error("No paired disclosure configured");
          },
        },
        directory,
      );

      const stored = once(events, "notice.stored");
      events.emit("media.started", {
        sessionId,
        format: "ulaw",
        optimalFrameSize: audio.length,
      });
      const finished = start(sessionId);
      if (!finished) throw new Error("PBX opening did not start");
      onTestFinished(async () => {
        events.emit("media.closed", { sessionId });
        await finished;
      });
      await (digit ? finished : Promise.race([stored, finished]));
      if (failure) throw failure;
      expect(Buffer.concat(frames)).toEqual(audio);
      expect(submissions).toHaveLength(digit ? 2 : 1);
      const notice = submissions[0]!;
      expect(notice.command).toMatchObject({
        eventType: PBX_RECORDING_NOTICE,
        sequence: 1,
        mediaEpoch: 0,
        sourceEventId: `asterisk-recording-notice:${markerId}`,
      });
      expect(notice.receipt.recordingAuthorityToken).toBeUndefined();
      return { notice, answer: submissions[1] };
    }

    function issue(call: Call, command: Command, legId = call.carrierLegId) {
      return admission.issueRecordingAuthority(
        call.lineCapability.claims,
        legId,
        command.mediaEpoch,
        command.sourceEventId,
      );
    }

    function verify(call: Call, token: string | undefined) {
      if (!token) throw new Error("Missing recording authority");
      expect(admission.verifyCallAuthorityToken(token, "admit")).toMatchObject({
        principalId: WORKLOAD_IDENTITY.principalId,
        sessionId: call.sessionId,
        scope: {
          brandId,
          callId: call.callId,
          legId: call.carrierLegId,
          recordingId: expect.stringMatching(/^[a-f0-9]{64}$/),
        },
      });
    }

    it("issues scoped recording authority for the first valid carrier DTMF after completed playback", async () => {
      const call = await admit();
      const { notice, answer } = await playNotice(call, "1");
      const events = await call.events();
      expect(events).toMatchObject([
        expectApplied(call, notice),
        expectApplied(call, answer!),
      ]);
      expect(events[0]?.payload).toMatchObject({
        outcome: "completed",
        completionSource: "provider_playback",
        audioSha256,
      });
      expect(events[1]).toMatchObject({
        sequence: 2,
        eventType: PBX_RECORDING_CONSENT,
        payload: {
          digit: "1",
          noticeSourceEventId: notice.command.sourceEventId,
          replay: false,
        },
      });
      verify(call, answer!.receipt.recordingAuthorityToken);
      verify(call, await issue(call, answer!.command));
      const other = await admit();
      expect(
        await issue(call, answer!.command, other.carrierLegId),
      ).toBeUndefined();
    });
  },
);
