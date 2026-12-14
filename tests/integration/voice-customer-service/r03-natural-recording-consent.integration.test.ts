/**
 * VOICE-R03-NATURAL-RECORDING-CONSENT-20261210-DEV
 * D1 API/PG coverage for VOICE-R03-NATURAL-RECORDING-CONSENT-20261210.
 * The exported W7 harness runs the dbqa-v0147 migrations (including V0125)
 * in a disposable database. Only the PBX/media provider and HTTP transport
 * are simulated. The parent task owns live bridge wiring and speech grants.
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
const nextDtmfId = () => `asterisk-dtmf:${randomBytes(32).toString("hex")}`;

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
      },
    ) {
      const { appliedThroughSequence } = notice.receipt;
      const input: NaturalRecordingConsentInput = {
        voiceSessionId: call.sessionId,
        capabilityToken: call.lineCapability.token,
        purpose: options.purpose ?? "recording_disclosure",
        noticeSourceEventId: notice.command.sourceEventId,
        granted: options.granted,
        sequence: appliedThroughSequence + 1,
        mediaEpoch: notice.command.mediaEpoch,
        utterance: {
          voiceSessionId: call.sessionId,
          callerLegId: options.callerLegId ?? call.carrierLegId,
          evidenceRef: randomUUID(),
          inputItemId: randomUUID(),
          inputSequence: appliedThroughSequence + 1,
          startedAfterPlaybackSeq: appliedThroughSequence,
          echoFiltered: options.echoFiltered ?? true,
          capturedAt: call.at(1500),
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
        sequence: 2,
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

    it("persists an affirmative speech_llm answer and reports the separate issuer decision", async () => {
      const call = await admit();
      const { notice } = await playNotice(call);
      const { command, receipt } = await recordSpeech(call, notice, {
        granted: true,
      });
      // At f7812209 readScopedRecordingConsent only recognizes asterisk-dtmf.
      // Compare the API with a fresh issuer read, leaving the future valid
      // speech grant to the parent task. Never log the token or utterance.
      const issued = await issue(call, command);
      const returned = receipt.recordingAuthorityToken;
      expect(returned !== undefined).toBe(issued !== undefined);
      if (issued !== undefined) {
        verify(call, issued);
        verify(call, returned);
      }
      console.info("R03 speech_llm consent", {
        appliedThroughSequence: receipt.appliedThroughSequence,
        authorityIssued: issued !== undefined,
        authorityReturned: returned !== undefined,
      });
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
  },
);
