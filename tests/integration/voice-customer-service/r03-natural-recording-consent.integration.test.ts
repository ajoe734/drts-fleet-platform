/**
 * VOICE-R03-NATURAL-RECORDING-CONSENT-20261210-DEV
 * D1 API/PG coverage for VOICE-R03-NATURAL-RECORDING-CONSENT-20261210.
 * The exported W7 harness runs the dbqa-v0147 migrations (including V0125)
 * in a disposable database. Only the PBX/media provider and HTTP transport
 * are simulated. C03 exercises the formal speech grant and finalize queue;
 * live PBX PCM/media ACK and sealed manifest verification belong to C05
 * (VOICE-E2E-ASTERISK-001), not this database journey.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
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

import { CallcenterRepository } from "../../../apps/api/src/modules/callcenter/callcenter.repository";
import { CallcenterService } from "../../../apps/api/src/modules/callcenter/callcenter.service";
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
import {
  attachPbxRecordingConsent,
  createNaturalRecordingConsentRecorder,
  type NaturalRecordingConsentInput,
} from "../../../apps/voice-media-worker/src/server/pbx-recording-consent";
import { VoiceApiClient } from "../../../apps/voice-media-worker/src/server/voice-api-client";
import { attachAuthorizedPbxRecording } from "../../../apps/voice-media-worker/src/server/pbx-recording-attachment";
import { PbxCallAuthorityVerifier } from "../../../apps/voice-media-worker/src/pbx/pbx-call-authority-verifier";
import { RecordingContinuation } from "../../../apps/voice-media-worker/src/recording/recording-continuation";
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
const nextDtmfId = () => `asterisk-dtmf:${randomBytes(32).toString("hex")}`;

describe.skipIf(!connectionString)(
  "R03 PBX recording consent (PostgreSQL)",
  () => {
    let pg: W7PgHarness;
    let admission: VoicePbxAdmissionService;
    let controller: VoiceBookingController;
    let directory: string;
    let policyService: VoicePolicyService;
    let profileId: string;
    let baseRecordingPolicy: VoiceRecordingEligibilityPolicy;

    beforeAll(async () => {
      pg = await createW7PgHarness(connectionString!);
      directory = await mkdtemp(join(tmpdir(), "r03-notice-"));
      await writeFile(join(directory, `${audioSha256}.ulaw`), audio);

      profileId = randomUUID();
      vi.stubEnv("VOICE_PBX_ROUTE_PROFILE_ID", profileId);
      vi.stubEnv("VOICE_PBX_ROUTE_PROFILE_VERSION", "1");
      await pg.pool.query(
        "INSERT INTO voice.resource_scope (brand_id, granted_by) VALUES ($1, 'r03')",
        [brandId],
      );
      policyService = new VoicePolicyService(pg.bookingRepo, pg.database);
      const { lineBindingId } = await policyService.upsertLineBindingDurable(
        undefined,
        {
          ...line,
          brandId,
          operatingProfileId: "r03",
        },
      );
      baseRecordingPolicy = {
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
      };
      await policyService.publishRouteProfileDurable(undefined, {
        profileId,
        version: 1,
        languages: ["zh-TW"],
        models: {},
        capabilities: {},
        retryPolicy: {},
        humanFallback: {},
        recordingPolicy: { ...baseRecordingPolicy },
      });
      admission = new VoicePbxAdmissionService(
        new VoiceLineScopeService(pg.bookingRepo),
        pg.bookingRepo,
        pg.capabilityService,
        policyService,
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
      // Leave a margin for PG's sub-millisecond leg start time.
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
            return {
              session: {
                voiceSessionId: session.voiceSessionId,
                resourceScopeId: session.resourceScopeId,
                routeProfileVersion: session.routeProfileVersion,
                leaseEpoch: session.leaseEpoch,
                sessionVersion: session.sessionVersion,
                lastAppliedControlSequence: session.lastAppliedControlSequence,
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
                    sourceEventId: nextDtmfId(),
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

    // Supply only external utterance facts. The worker validates the input and
    // constructs the speech_llm event which the same controller persists.
    async function recordSpeech(
      call: Call,
      notice: Submission,
      options: {
        granted: boolean;
        callerLegId?: string;
        echoFiltered?: boolean;
        purpose?: NaturalRecordingConsentInput["purpose"];
        capturedAt?: string;
        startedAfterPlaybackSeq?: number;
        noticeSourceEventId?: string;
        mediaEpoch?: number;
        sequence?: number;
        evidenceRef?: string;
      },
    ) {
      const { appliedThroughSequence } = notice.receipt;
      const sequence = options.sequence ?? appliedThroughSequence + 1;
      const input: NaturalRecordingConsentInput = {
        voiceSessionId: call.sessionId,
        capabilityToken: call.lineCapability.token,
        purpose: options.purpose ?? "recording_disclosure",
        noticeSourceEventId:
          options.noticeSourceEventId ?? notice.command.sourceEventId,
        granted: options.granted,
        sequence,
        mediaEpoch: options.mediaEpoch ?? notice.command.mediaEpoch,
        utterance: {
          voiceSessionId: call.sessionId,
          callerLegId: options.callerLegId ?? call.carrierLegId,
          evidenceRef: options.evidenceRef ?? randomUUID(),
          inputItemId: randomUUID(),
          inputSequence: sequence,
          startedAfterPlaybackSeq:
            options.startedAfterPlaybackSeq ?? appliedThroughSequence,
          echoFiltered: options.echoFiltered ?? true,
          capturedAt: options.capturedAt ?? call.at(1500),
        },
      };
      const submitted: Command[] = [];
      const record = createNaturalRecordingConsentRecorder({
        recordPbxRecordingEvidence: (id, token, command) => {
          submitted.push(command);
          return post(id, token, command);
        },
      });
      const receipt = await record(input);
      expect(submitted).toHaveLength(1);
      const command = submitted[0]!;
      const persisted = await call.events();
      expect(persisted).toMatchObject([
        expectApplied(call, notice),
        expectApplied(call, { command, receipt }),
      ]);
      expect(persisted[1]).toMatchObject({
        eventType: PBX_RECORDING_CONSENT,
        sourceEventId: `speech-consent:${input.utterance.evidenceRef}`,
        sequence,
        occurredAt: input.utterance.capturedAt,
        payload: {
          method: "speech_llm",
          consentPurpose: input.purpose,
          noticeSourceEventId: input.noticeSourceEventId,
          granted: options.granted,
          callerLegId: input.utterance.callerLegId,
          sourceUtteranceRef: input.utterance.evidenceRef,
          inputItemId: input.utterance.inputItemId,
          inputSequence: input.utterance.inputSequence,
          startedAfterPlaybackSeq: input.utterance.startedAfterPlaybackSeq,
          echoFiltered: true,
          timingSource: "speech_utterance",
          replay: false,
        },
      });
      return { command, receipt };
    }

    function buildSpeechConsentCommand(
      call: Call,
      notice: Submission,
      overrides: {
        sourceEventId?: string;
        occurredAt?: string;
        sequence?: number;
        mediaEpoch?: number;
        payload?: Record<string, unknown>;
      } = {},
    ): Command {
      const evidenceRef = randomUUID();
      const sequence =
        overrides.sequence ?? notice.receipt.appliedThroughSequence + 1;
      return {
        sourceEventId:
          overrides.sourceEventId ?? `speech-consent:${evidenceRef}`,
        occurredAt: overrides.occurredAt ?? call.at(1500),
        sequence,
        mediaEpoch: overrides.mediaEpoch ?? notice.command.mediaEpoch,
        eventType: PBX_RECORDING_CONSENT,
        payload: {
          noticeSourceEventId: notice.command.sourceEventId,
          method: "speech_llm",
          consentPurpose: "recording_disclosure",
          granted: true,
          sourceUtteranceRef: evidenceRef,
          inputItemId: randomUUID(),
          callerLegId: call.carrierLegId,
          inputSequence: sequence,
          startedAfterPlaybackSeq: notice.receipt.appliedThroughSequence,
          echoFiltered: true,
          timingSource: "speech_utterance",
          replay: false,
          ...overrides.payload,
        },
      };
    }

    async function expectDenied(call: Call, { command, receipt }: Submission) {
      expect(receipt.recordingAuthorityToken).toBeUndefined();
      expect(await issue(call, command)).toBeUndefined();
    }

    async function submitDtmf(
      digit: string,
      alter?: (command: Command) => Command,
    ) {
      const call = await admit();
      const { notice, answer } = await playNotice(call, digit, alter);
      if (!answer) throw new Error("No carrier DTMF submitted");
      const events = await call.events();
      expect(events).toMatchObject([
        expectApplied(call, notice),
        expectApplied(call, answer),
      ]);
      expect(events[1]).toMatchObject({
        sequence: 2,
        eventType: PBX_RECORDING_CONSENT,
        sourceEventId: expect.stringMatching(/^asterisk-dtmf:[a-f0-9]{64}$/),
        payload: { digit, timingSource: "provider" },
      });
      return { call, notice, answer, events };
    }

    it("issues scoped recording authority for the first valid carrier DTMF after completed playback", async () => {
      const { call, notice, answer, events } = await submitDtmf("1");
      expect(events[0]?.payload).toMatchObject({
        outcome: "completed",
        completionSource: "provider_playback",
        audioSha256,
      });
      expect(events[1]?.payload).toMatchObject({
        noticeSourceEventId: notice.command.sourceEventId,
        replay: false,
      });
      verify(call, answer.receipt.recordingAuthorityToken);
      verify(call, await issue(call, answer.command));
      const other = await admit();
      expect(
        await issue(call, answer.command, other.carrierLegId),
      ).toBeUndefined();
    });

    it("does not let a second answer override a DTMF refusal on the same notice", async () => {
      const { call, answer } = await submitDtmf("2");
      await expectDenied(call, answer);
      const command = {
        ...answer.command,
        sourceEventId: nextDtmfId(),
        sequence: answer.receipt.appliedThroughSequence + 1,
        occurredAt: call.at(1700),
        payload: { ...(answer.command.payload as object), digit: "1" },
      };
      const receipt = await post(
        call.sessionId,
        call.lineCapability.token,
        command,
      );
      expect(await call.events()).toMatchObject([
        { eventType: PBX_RECORDING_NOTICE },
        { payload: { digit: "2" } },
        expectApplied(call, { command, receipt }),
      ]);
      await expectDenied(call, { command, receipt });
    });

    // Corrupt one field of the worker request at the transport boundary. All
    // other fields and the control sequence still come from the real opening.
    it.each([
      {
        reason: "incomplete playback",
        type: PBX_RECORDING_NOTICE,
        invalid: { outcome: "interrupted" },
      },
      {
        reason: "unapproved notice audio",
        type: PBX_RECORDING_NOTICE,
        invalid: { audioSha256: "0".repeat(64) },
      },
      {
        reason: "no matching notice",
        type: PBX_RECORDING_CONSENT,
        invalid: { noticeSourceEventId: "asterisk-recording-notice:missing" },
      },
      {
        reason: "replayed input",
        type: PBX_RECORDING_CONSENT,
        invalid: { replay: true },
      },
      {
        reason: "a tone starting before playback finished",
        type: PBX_RECORDING_CONSENT,
        invalid: { durationMs: 400 },
      },
    ])("withholds DTMF authority for $reason", async ({ type, invalid }) => {
      const { call, answer, events } = await submitDtmf("1", (command) =>
        command.eventType === type
          ? {
              ...command,
              payload: { ...(command.payload as object), ...invalid },
            }
          : command,
      );
      expect(
        events.find((event) => event.eventType === type)?.payload,
      ).toMatchObject(invalid);
      await expectDenied(call, answer);
    });

    it("does not apply or grant across a missing control sequence", async () => {
      const call = await admit();
      const { notice, answer } = await playNotice(call, "1", (command) =>
        command.eventType === PBX_RECORDING_CONSENT
          ? { ...command, sequence: command.sequence + 1 }
          : command,
      );
      if (!answer) throw new Error("No carrier DTMF submitted");
      expect(answer.receipt).toMatchObject({
        applied: false,
        gap: true,
        appliedThroughSequence: 1,
      });
      expect(await call.events()).toMatchObject([expectApplied(call, notice)]);
      await expectDenied(call, answer);
    });

    it("cannot revive an earlier grant by replaying the same answer after clear", async () => {
      const { call, answer } = await submitDtmf("1");
      verify(call, answer.receipt.recordingAuthorityToken);
      const clear = await controller.recordControlEvent(
        call.sessionId,
        { authorization: `Bearer ${call.lineCapability.token}` },
        {
          source: "voice_media_worker",
          sourceEventId: randomUUID(),
          occurredAt: call.at(1700),
          eventType: "clear",
          sequence: answer.receipt.appliedThroughSequence + 1,
          mediaEpoch: answer.command.mediaEpoch,
        },
      );
      expect(clear.data).toMatchObject({
        applied: true,
        appliedThroughSequence: 3,
      });
      const receipt = await post(
        call.sessionId,
        call.lineCapability.token,
        answer.command,
      );
      expect(receipt).toMatchObject({
        deduped: true,
        applied: false,
        gap: false,
        appliedThroughSequence: 3,
      });
      expect(await call.events()).toMatchObject([
        { eventType: PBX_RECORDING_NOTICE },
        { sourceEventId: answer.command.sourceEventId },
        { eventType: "clear", sequence: 3 },
      ]);
      await expectDenied(call, { command: answer.command, receipt });
    });

    it("rejects the old capability and consent after control returns to AI on a new lease", async () => {
      const { call, answer, events } = await submitDtmf("1");
      verify(call, answer.receipt.recordingAuthorityToken);
      const human = await pg.sessionService.claimControlOwner(
        call.sessionId,
        answer.receipt.session.sessionVersion,
        call.lineCapability.claims.leaseEpoch,
        "human",
      );
      const current = await pg.sessionService.claimControlOwner(
        call.sessionId,
        human.sessionVersion,
        human.leaseEpoch,
        "ai",
      );
      expect(current.leaseEpoch).toBeGreaterThan(
        call.lineCapability.claims.leaseEpoch,
      );
      await expect(
        post(call.sessionId, call.lineCapability.token, answer.command),
      ).rejects.toMatchObject({ code: "VOICE_SESSION_NOT_OWNER" });
      expect(await issue(call, answer.command)).toBeUndefined();
      const renewed = await admission.admitCall(WORKLOAD_IDENTITY, {
        ...line,
        providerCallId: call.providerCallId,
      });
      expect(renewed.lineCapability.claims).toMatchObject({
        voiceSessionId: call.sessionId,
        leaseEpoch: current.leaseEpoch,
      });
      expect(
        await issue(
          { ...call, lineCapability: renewed.lineCapability },
          answer.command,
        ),
      ).toBeUndefined();
      expect(await call.events()).toEqual(events);
    });

    it("issues scoped recording authority for a valid affirmative speech_llm answer after completed playback", async () => {
      const call = await admit();
      const { notice } = await playNotice(call);
      const { command, receipt } = await recordSpeech(call, notice, {
        granted: true,
      });
      const returned = receipt.recordingAuthorityToken;
      const issued = await issue(call, command);
      expect(returned).toBeTypeOf("string");
      expect(issued).toBeTypeOf("string");
      verify(call, returned);
      verify(call, issued);

      const other = await admit();
      expect(await issue(call, command, other.carrierLegId)).toBeUndefined();
      expect(
        await admission.issueRecordingAuthority(
          other.lineCapability.claims,
          other.carrierLegId,
          command.mediaEpoch,
          command.sourceEventId,
        ),
      ).toBeUndefined();
      expect(
        await admission.issueRecordingAuthority(
          other.lineCapability.claims,
          call.carrierLegId,
          command.mediaEpoch,
          command.sourceEventId,
        ),
      ).toBeUndefined();
      expect(
        await admission.issueRecordingAuthority(
          call.lineCapability.claims,
          call.carrierLegId,
          command.mediaEpoch + 1,
          command.sourceEventId,
        ),
      ).toBeUndefined();
    });

    function callcenterForRead() {
      return new CallcenterService(
        pg.auditService,
        new CallcenterRepository(pg.database),
        pg.bookingRepo,
        undefined,
        pg.handoffQueueService,
      );
    }

    async function expectClosedCall(call: Call, endedAt: string) {
      const read = callcenterForRead();
      const expected = {
        callId: call.callId,
        voiceSessionId: call.sessionId,
        status: "closed",
        endedAt,
        conversationMode: "closed",
      };
      const detail = await read.getCallSessionForRead(call.callId);
      const list = await read.listCallSessionsForRead();
      expect(detail).toMatchObject(expected);
      expect(list.filter((row) => row.callId === call.callId)).toEqual([
        expect.objectContaining(expected),
      ]);
      expect(detail.flags.filter((flag) => flag === "closed")).toEqual([
        "closed",
      ]);
      const { rows } = await pg.pool.query(
        `SELECT c.status, c.record->>'status' AS json_status, c.record->>'endedAt' AS ended_at,
          s.dialog_state, s.media_state, s.conversation_mode
          FROM crm.phase1_call_sessions c JOIN voice.session s
            ON s.call_id=c.call_id AND s.voice_session_id=c.voice_session_id
          WHERE s.voice_session_id=$1`,
        [call.sessionId],
      );
      expect(rows).toEqual([
        {
          status: "closed",
          json_status: "closed",
          ended_at: endedAt,
          dialog_state: "closed",
          media_state: "ended",
          conversation_mode: "closed",
        },
      ]);
    }

    it("closes only the matching PBX call in the callcenter, with the same rollback and replay boundary", async () => {
      const call = await admit();
      const other = await admit();
      const before = await pg.sessionService.getSession(call.sessionId);
      const endedAt = call.at(2000);
      const command = {
        voiceSessionId: call.sessionId,
        expectedSessionVersion: before.sessionVersion,
        expectedLeaseEpoch: before.leaseEpoch,
        pbxCarrierLegId: call.carrierLegId,
        closeEvent: {
          eventType: "call.ended",
          source: "media_worker",
          occurredAt: endedAt,
          payload: { reason: "caller_sip_bye" },
        },
      };
      const close = () =>
        pg.sessionService.closeSessionWithFinalizeRecording(command);
      const read = callcenterForRead();
      const active = {
        status: "active",
        endedAt: null,
        conversationMode: "active",
      };
      expect(await read.getCallSessionForRead(call.callId)).toMatchObject(
        active,
      );
      await expect(
        pg.sessionService.closeSessionWithFinalizeRecording({
          ...command,
          pbxCarrierLegId: other.carrierLegId,
        }),
      ).rejects.toMatchObject({ code: "VOICE_SESSION_NOT_OWNER" });
      await expect(
        pg.sessionService.closeSessionWithFinalizeRecording({
          ...command,
          expectedSessionVersion: before.sessionVersion + 1,
        }),
      ).rejects.toThrow();
      const reports: Array<() => void> = [];
      await expect(
        pg.sessionRepo.withTransaction(async (executor) => {
          await pg.sessionService.closeSessionWithFinalizeRecording(command, {
            executor,
            afterCommit(callback) {
              reports.push(callback);
            },
          });
          throw new Error("synthetic rollback");
        }),
      ).rejects.toThrow("synthetic rollback");
      expect(reports).toHaveLength(1);
      expect(await read.getCallSessionForRead(call.callId)).toMatchObject(
        active,
      );
      expect(
        (
          await pg.pool.query(
            "SELECT 1 FROM voice.work_item WHERE voice_session_id=$1 AND work_type='finalize_recording'",
            [call.sessionId],
          )
        ).rows,
      ).toHaveLength(0);
      expect(await close()).toMatchObject({
        deduped: false,
        workItemEnqueued: true,
      });
      expect(await close()).toMatchObject({
        deduped: true,
        workItemEnqueued: false,
      });
      expect(
        (
          await pg.pool.query(
            "SELECT 1 FROM voice.work_item WHERE voice_session_id=$1 AND work_type='finalize_recording'",
            [call.sessionId],
          )
        ).rows,
      ).toHaveLength(1);
      expect(await read.getCallSessionForRead(other.callId)).toMatchObject(
        active,
      );
      await expectClosedCall(call, endedAt);
    });

    it("preserves an earlier operator close when the carrier hangup arrives", async () => {
      const call = await admit();
      const read = callcenterForRead();
      await read.closeCallSessionForWrite(call.callId, {
        endedAt: call.at(1100),
      });
      const before = await pg.sessionService.getSession(call.sessionId);
      await pg.sessionService.closeSessionWithFinalizeRecording({
        voiceSessionId: call.sessionId,
        expectedSessionVersion: before.sessionVersion,
        expectedLeaseEpoch: before.leaseEpoch,
        pbxCarrierLegId: call.carrierLegId,
        closeEvent: {
          eventType: "call.ended",
          source: "media_worker",
          occurredAt: call.at(1800),
        },
      });
      await expectClosedCall(call, call.at(1100));
    });

    it("keeps a silent notice and subsequent hangup unrecorded in formal session state", async () => {
      const call = await admit();
      const { notice, answer } = await playNotice(call);
      expect(answer).toBeUndefined();
      expect(await call.events()).toMatchObject([expectApplied(call, notice)]);
      const unsent = buildSpeechConsentCommand(call, notice);
      expect(await issue(call, unsent)).toBeUndefined();
      expect(
        await pg.bookingRepo.readRecordingContinuation(call.sessionId),
      ).toEqual([]);
      const before = await pg.sessionService.getSession(call.sessionId);
      const closed = await pg.sessionService.closeSessionWithFinalizeRecording({
        voiceSessionId: call.sessionId,
        expectedSessionVersion: before.sessionVersion,
        expectedLeaseEpoch: before.leaseEpoch,
        pbxCarrierLegId: call.carrierLegId,
        closeEvent: {
          eventType: "call.ended",
          source: "media_worker",
          occurredAt: call.at(2000),
          payload: { reason: "caller_sip_bye" },
        },
      });
      expect(closed.session).toMatchObject({
        dialogState: "closed",
        mediaState: "ended",
      });
      expect(closed.workItemEnqueued).toBe(true);
      await expectClosedCall(call, call.at(2000));
      const unrecorded = await pg.pool.query<{ payload_ref: string }>(
        "SELECT payload_ref FROM voice.work_item WHERE dedupe_key = $1",
        [`finalize_recording:ai:${call.sessionId}`],
      );
      expect(unrecorded.rows).toHaveLength(1);
      expect(JSON.parse(unrecorded.rows[0]!.payload_ref)).toMatchObject({
        voiceSessionId: call.sessionId,
        callId: call.callId,
        brandId,
        recordingId: null,
      });
      await expect(
        admission.issueFinalizeAuthority(call.sessionId, {
          brandId,
          callId: call.callId,
          legId: call.carrierLegId,
          recordingId: "unissued-recording",
        }),
      ).rejects.toMatchObject({
        code: "VOICE_PBX_RECORDING_ADMISSION_UNAVAILABLE",
      });
      expect(await issue(call, unsent)).toBeUndefined();
      expect(
        await pg.bookingRepo.readRecordingContinuation(call.sessionId),
      ).toEqual([]);
      expect(await call.events()).toMatchObject([
        expectApplied(call, notice),
        { eventType: "call.ended", payload: { reason: "caller_sip_bye" } },
      ]);
    });

    /** The caller agrees by voice and the recorder attaches to the call. */
    async function attachBySpeech(call: Call) {
      const { notice } = await playNotice(call);
      const verified = new PbxCallAuthorityVerifier(
        async (token, operation) => {
          const claims = admission.verifyCallAuthorityToken(token, operation);
          return { ...claims, scope: claims.scope };
        },
      );
      // The transport and PBX recorder are external; admission, grant, journal,
      // and close/finalize queue all use the production API and repository.
      const continuation = new RecordingContinuation(
        {} as never,
        {
          append: (id, event) =>
            pg.bookingRepo.appendRecordingContinuation(id, event),
          read: (id, scope) =>
            pg.bookingRepo.readRecordingContinuation(id, scope),
        },
        { subscribe: () => ({ close() {} }) } as never,
      );
      const attached: string[] = [];
      const client = new VoiceApiClient(
        {
          baseUrl: "https://fixture-api.invalid",
          fetchImpl: async (_url, init) => {
            const command = JSON.parse(String(init?.body)) as Command;
            const response = await controller.recordPbxRecordingEvidence(
              call.sessionId,
              WORKLOAD_IDENTITY,
              `Bearer ${call.lineCapability.token}`,
              command,
            );
            return Response.json(response);
          },
          onPbxRecordingAuthority: async (id, token) => {
            const attachment = await attachAuthorizedPbxRecording(
              verified,
              continuation,
              id,
              call.carrierLegId,
              token,
              () => true,
            );
            expect(attachment).toBeDefined();
            attached.push(attachment!.scope!.recordingId);
            attachment!.close();
          },
        },
        { getToken: async () => "fixture-workload" },
      );
      const record = createNaturalRecordingConsentRecorder(client);
      const sequence = notice.receipt.appliedThroughSequence + 1;
      const evidenceRef = randomUUID();
      const receipt = await record({
        voiceSessionId: call.sessionId,
        capabilityToken: call.lineCapability.token,
        purpose: "recording_disclosure",
        noticeSourceEventId: notice.command.sourceEventId,
        granted: true,
        sequence,
        mediaEpoch: 0,
        utterance: {
          voiceSessionId: call.sessionId,
          callerLegId: call.carrierLegId,
          evidenceRef,
          inputItemId: randomUUID(),
          inputSequence: sequence,
          startedAfterPlaybackSeq: notice.receipt.appliedThroughSequence,
          echoFiltered: true,
          capturedAt: call.at(1500),
        },
      });
      const token = receipt.recordingAuthorityToken;
      verify(call, token);
      const scope = admission.verifyCallAuthorityToken(token!, "admit").scope!;
      expect(attached).toEqual([scope.recordingId]);
      expect(
        await pg.bookingRepo.readRecordingContinuation(call.sessionId),
      ).toMatchObject([
        { kind: "admission", scope },
        { kind: "attachment", scope },
      ]);
      return { scope, evidenceRef };
    }

    it("carries the same formal speech grant through API callback, scoped attachment and call close", async () => {
      const call = await admit();
      const { scope, evidenceRef } = await attachBySpeech(call);
      const before = await pg.sessionService.getSession(call.sessionId);
      const closed = await pg.sessionService.closeSessionWithFinalizeRecording({
        voiceSessionId: call.sessionId,
        expectedSessionVersion: before.sessionVersion,
        expectedLeaseEpoch: before.leaseEpoch,
        recordingId: scope.recordingId,
        pbxCarrierLegId: call.carrierLegId,
        closeEvent: {
          eventType: "call.ended",
          source: "media_worker",
          occurredAt: call.at(2000),
          payload: { reason: "caller_sip_bye" },
        },
      });
      expect(closed).toMatchObject({
        workItemEnqueued: true,
        session: {
          dialogState: "closed",
          mediaState: "ended",
          recordingState: "finalizing",
        },
      });
      await expectClosedCall(call, call.at(2000));
      const work = await pg.pool.query<{ payload_ref: string }>(
        "SELECT payload_ref FROM voice.work_item WHERE dedupe_key = $1",
        [`finalize_recording:ai:${call.sessionId}`],
      );
      expect(work.rows).toHaveLength(1);
      expect(JSON.parse(work.rows[0]!.payload_ref)).toMatchObject({
        voiceSessionId: call.sessionId,
        brandId: scope.brandId,
        callId: scope.callId,
        recordingId: scope.recordingId,
      });
      expect(
        await issue(call, {
          eventType: PBX_RECORDING_CONSENT,
          sourceEventId: `speech-consent:${evidenceRef}`,
          mediaEpoch: 0,
        } as Command),
      ).toBeUndefined();
    });

    it("leaves an attached recording to its recorder when the caller hangs up, also if the recovery runs first", async () => {
      const call = await admit();
      const { scope } = await attachBySpeech(call);
      const recover = () => pg.sessionService.recoverPendingRecordingSessions();
      const work = async () =>
        (
          await pg.pool.query<{ status: string; payload_ref: string }>(
            "SELECT status, payload_ref FROM voice.work_item WHERE voice_session_id = $1",
            [call.sessionId],
          )
        ).rows;
      await recover(); // Queues what earlier cases left.
      const session = await pg.sessionService.getSession(call.sessionId);
      await expect(
        pg.handoffService.closePbxHandoffCarrier({
          voiceSessionId: call.sessionId,
          resourceScopeId: session.resourceScopeId,
          routeProfileVersion: session.routeProfileVersion,
          leaseEpoch: session.leaseEpoch,
          carrierChannelId: call.providerCallId,
          carrierLegId: call.carrierLegId,
          occurredAt: call.at(2000),
        }),
      ).resolves.toEqual({ sessionClosed: true });
      await expectClosedCall(call, call.at(2000));
      await expect(recover()).resolves.toMatchObject({ enqueued: 0 });
      expect(await work()).toEqual([]);

      await pg.bookingRepo.appendRecordingContinuation(call.sessionId, {
        kind: "closure",
        eventKey: "closure",
        scope,
        payload: {
          closedEventId: "recorder-closed",
          endedAt: call.at(2000),
          endMs: 1000,
          checkpointRefs: [],
        },
      });
      const queued = await work();
      expect(queued).toMatchObject([{ status: "pending" }]);
      expect(JSON.parse(queued[0]!.payload_ref)).toMatchObject(scope);
      await expect(recover()).resolves.toMatchObject({ enqueued: 0 });
      expect(await work()).toEqual(queued);
    });

    it("does not let a second speech_llm or DTMF answer override a speech_llm refusal on the same notice", async () => {
      const call = await admit();
      const { notice } = await playNotice(call);
      const refusal = await recordSpeech(call, notice, { granted: false });
      await expectDenied(call, refusal);

      const secondSpeech = buildSpeechConsentCommand(call, notice, {
        sequence: refusal.receipt.appliedThroughSequence + 1,
        occurredAt: call.at(1700),
      });
      const secondReceipt = await post(
        call.sessionId,
        call.lineCapability.token,
        secondSpeech,
      );
      expect(await call.events()).toMatchObject([
        { eventType: PBX_RECORDING_NOTICE },
        { payload: { method: "speech_llm", granted: false } },
        expectApplied(call, { command: secondSpeech, receipt: secondReceipt }),
      ]);
      await expectDenied(call, {
        command: secondSpeech,
        receipt: secondReceipt,
      });

      const dtmfCommand: Command = {
        sourceEventId: nextDtmfId(),
        occurredAt: call.at(1800),
        sequence: secondReceipt.appliedThroughSequence + 1,
        mediaEpoch: notice.command.mediaEpoch,
        eventType: PBX_RECORDING_CONSENT,
        payload: {
          noticeSourceEventId: notice.command.sourceEventId,
          digit: "1",
          durationMs: 80,
          asteriskId: "r03-pbx",
          timingSource: "provider",
          replay: false,
        },
      };
      const dtmfReceipt = await post(
        call.sessionId,
        call.lineCapability.token,
        dtmfCommand,
      );
      await expectDenied(call, { command: dtmfCommand, receipt: dtmfReceipt });
    });

    it("preserves a speech_llm refusal against replay with a changed decision", async () => {
      const call = await admit();
      const { notice } = await playNotice(call);
      const answer = await recordSpeech(call, notice, { granted: false });
      await expectDenied(call, answer);
      const before = await call.events();
      await expect(
        post(call.sessionId, call.lineCapability.token, {
          ...answer.command,
          payload: { ...(answer.command.payload as object), granted: true },
        }),
      ).rejects.toMatchObject({ code: "VOICE_ACTION_PAYLOAD_CONFLICT" });
      expect(await call.events()).toEqual(before);
      expect(await issue(call, answer.command)).toBeUndefined();
    });

    it("denies speech_llm consent naming another admitted call's carrier leg", async () => {
      const call = await admit();
      const other = await admit();
      const { notice } = await playNotice(call);
      const answer = await recordSpeech(call, notice, {
        granted: true,
        callerLegId: other.carrierLegId,
      });
      await expectDenied(call, answer);
      expect(
        await issue(call, answer.command, other.carrierLegId),
      ).toBeUndefined();
      expect(await other.events()).toEqual([]);
    });

    it("does not convert callback_contact speech permission into recording authority", async () => {
      const call = await admit();
      const { notice } = await playNotice(call);
      const answer = await recordSpeech(call, notice, {
        granted: true,
        purpose: "callback_contact",
      });
      await expectDenied(call, answer);
    });

    it("denies speech_llm authority if playback was interrupted", async () => {
      const call = await admit();
      const { notice } = await playNotice(call, undefined, (command) => ({
        ...command,
        payload: { ...(command.payload as object), outcome: "interrupted" },
      }));
      const answer = await recordSpeech(call, notice, { granted: true });
      expect((await call.events())[0]?.payload).toMatchObject({
        outcome: "interrupted",
      });
      await expectDenied(call, answer);
    });

    it("rejects unfiltered speech in the recorder before appending a consent event", async () => {
      const call = await admit();
      const { notice } = await playNotice(call);
      await expect(
        recordSpeech(call, notice, { granted: true, echoFiltered: false }),
      ).rejects.toThrow("recording_consent_utterance_not_echo_filtered");
      expect(await call.events()).toMatchObject([expectApplied(call, notice)]);
    });

    it.each([
      {
        reason: "ambiguous granted value",
        build: (call: Call, notice: Submission) =>
          buildSpeechConsentCommand(call, notice, {
            payload: { granted: "unclear" },
          }),
      },
      {
        reason: "omitted granted value",
        build: (call: Call, notice: Submission) => {
          const command = buildSpeechConsentCommand(call, notice);
          delete (command.payload as Record<string, unknown>).granted;
          return command;
        },
      },
      {
        reason: "pre-notice utterance timestamp",
        build: (call: Call, notice: Submission) =>
          buildSpeechConsentCommand(call, notice, {
            occurredAt: call.at(1000),
          }),
      },
      {
        reason: "utterance started before notice playback sequence",
        build: (call: Call, notice: Submission) =>
          buildSpeechConsentCommand(call, notice, {
            payload: { startedAfterPlaybackSeq: 0 },
          }),
      },
      {
        reason: "unfiltered echo at API boundary",
        build: (call: Call, notice: Submission) =>
          buildSpeechConsentCommand(call, notice, {
            payload: { echoFiltered: false },
          }),
      },
      {
        reason: "expired answer window (> 60s after notice)",
        build: (call: Call, notice: Submission) =>
          buildSpeechConsentCommand(call, notice, {
            occurredAt: call.at(62_000),
          }),
      },
      {
        reason: "replayed speech input",
        build: (call: Call, notice: Submission) =>
          buildSpeechConsentCommand(call, notice, {
            payload: { replay: true },
          }),
      },
      {
        reason: "wrong sourceEventId prefix",
        build: (call: Call, notice: Submission) =>
          buildSpeechConsentCommand(call, notice, {
            sourceEventId: `custom-speech:${randomUUID()}`,
          }),
      },
      {
        reason: "mismatched sourceUtteranceRef",
        build: (call: Call, notice: Submission) =>
          buildSpeechConsentCommand(call, notice, {
            payload: { sourceUtteranceRef: randomUUID() },
          }),
      },
      {
        reason: "wrong timingSource",
        build: (call: Call, notice: Submission) =>
          buildSpeechConsentCommand(call, notice, {
            payload: { timingSource: "provider" },
          }),
      },
      {
        reason: "wrong method",
        build: (call: Call, notice: Submission) =>
          buildSpeechConsentCommand(call, notice, {
            payload: { method: "dtmf" },
          }),
      },
      {
        reason: "disallowed booking consentPurpose",
        build: (call: Call, notice: Submission) =>
          buildSpeechConsentCommand(call, notice, {
            payload: { consentPurpose: "create_booking" },
          }),
      },
    ])("withholds speech_llm authority for $reason", async ({ build }) => {
      const call = await admit();
      const { notice } = await playNotice(call);
      const command = build(call, notice);
      const receipt = await post(
        call.sessionId,
        call.lineCapability.token,
        command,
      );
      expect(await call.events()).toMatchObject([
        expectApplied(call, notice),
        expectApplied(call, { command, receipt }),
      ]);
      await expectDenied(call, { command, receipt });
    });

    it("withholds speech_llm authority when the recording policy expires before consent", async () => {
      await policyService.publishRouteProfileDurable(undefined, {
        profileId,
        version: 2,
        languages: ["zh-TW"],
        models: {},
        capabilities: {},
        retryPolicy: {},
        humanFallback: {},
        recordingPolicy: {
          ...baseRecordingPolicy,
          expiresAt: new Date(Date.now() + 30_000).toISOString(),
        },
      });
      vi.stubEnv("VOICE_PBX_ROUTE_PROFILE_VERSION", "2");
      try {
        const call = await admit();
        const { notice } = await playNotice(call);
        const answer = await recordSpeech(call, notice, {
          granted: true,
          capturedAt: call.at(40_000),
        });
        await expectDenied(call, answer);
      } finally {
        vi.stubEnv("VOICE_PBX_ROUTE_PROFILE_VERSION", "1");
      }
    });

    it("denies speech_llm consent persisted under a non-PBX session event source", async () => {
      const call = await admit();
      const { notice } = await playNotice(call);
      const command = buildSpeechConsentCommand(call, notice);
      const controlResult = await controller.recordControlEvent(
        call.sessionId,
        { authorization: `Bearer ${call.lineCapability.token}` },
        {
          source: "voice_media_worker",
          sourceEventId: command.sourceEventId,
          legId: call.carrierLegId,
          occurredAt: command.occurredAt,
          sequence: command.sequence,
          mediaEpoch: command.mediaEpoch,
          eventType: command.eventType,
          payload: command.payload,
        },
      );
      expect(controlResult.data).toMatchObject({
        applied: true,
        appliedThroughSequence: command.sequence,
      });
      expect(await issue(call, command)).toBeUndefined();
    });

    it("cannot revive a speech_llm grant by replaying the same answer after clear", async () => {
      const call = await admit();
      const { notice } = await playNotice(call);
      const answer = await recordSpeech(call, notice, { granted: true });
      verify(call, answer.receipt.recordingAuthorityToken);
      const clear = await controller.recordControlEvent(
        call.sessionId,
        { authorization: `Bearer ${call.lineCapability.token}` },
        {
          source: "voice_media_worker",
          sourceEventId: randomUUID(),
          occurredAt: call.at(1700),
          eventType: "clear",
          sequence: answer.receipt.appliedThroughSequence + 1,
          mediaEpoch: answer.command.mediaEpoch,
        },
      );
      expect(clear.data).toMatchObject({
        applied: true,
        appliedThroughSequence: 3,
      });
      const receipt = await post(
        call.sessionId,
        call.lineCapability.token,
        answer.command,
      );
      expect(receipt).toMatchObject({
        deduped: true,
        applied: false,
        gap: false,
        appliedThroughSequence: 3,
      });
      await expectDenied(call, { command: answer.command, receipt });
    });

    it("rejects old capability and speech_llm consent across lease epochs and media epochs", async () => {
      const call = await admit();
      const { notice } = await playNotice(call);
      const answer = await recordSpeech(call, notice, { granted: true });
      verify(call, answer.receipt.recordingAuthorityToken);
      const events = await call.events();

      const human = await pg.sessionService.claimControlOwner(
        call.sessionId,
        answer.receipt.session.sessionVersion,
        call.lineCapability.claims.leaseEpoch,
        "human",
      );
      const current = await pg.sessionService.claimControlOwner(
        call.sessionId,
        human.sessionVersion,
        human.leaseEpoch,
        "ai",
      );
      expect(current.leaseEpoch).toBeGreaterThan(
        call.lineCapability.claims.leaseEpoch,
      );
      await expect(
        post(call.sessionId, call.lineCapability.token, answer.command),
      ).rejects.toMatchObject({ code: "VOICE_SESSION_NOT_OWNER" });
      expect(await issue(call, answer.command)).toBeUndefined();

      const renewed = await admission.admitCall(WORKLOAD_IDENTITY, {
        ...line,
        providerCallId: call.providerCallId,
      });
      expect(renewed.lineCapability.claims).toMatchObject({
        voiceSessionId: call.sessionId,
        leaseEpoch: current.leaseEpoch,
      });
      expect(
        await issue(
          { ...call, lineCapability: renewed.lineCapability },
          answer.command,
        ),
      ).toBeUndefined();
      expect(await call.events()).toEqual(events);

      const mediaEpochCall = await admit();
      const mediaNotice = await playNotice(mediaEpochCall);
      const mediaAnswer = await recordSpeech(
        mediaEpochCall,
        mediaNotice.notice,
        { granted: true },
      );
      verify(mediaEpochCall, mediaAnswer.receipt.recordingAuthorityToken);
      await pg.pool.query(
        "UPDATE voice.call_leg SET media_epoch = 1 WHERE leg_id = $1",
        [mediaEpochCall.carrierLegId],
      );
      expect(await issue(mediaEpochCall, mediaAnswer.command)).toBeUndefined();
      expect(
        await admission.issueRecordingAuthority(
          mediaEpochCall.lineCapability.claims,
          mediaEpochCall.carrierLegId,
          1,
          mediaAnswer.command.sourceEventId,
        ),
      ).toBeUndefined();
    });
  },
);
