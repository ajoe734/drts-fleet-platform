/**
 * VCS-JOURNEYQA-001-DEV-4: VA-C08 to VA-C11 carried on past the refusal, until
 * the caller confirms again and exactly one effect is committed.
 *
 * D1 real PostgreSQL only (UV_BOOKING_TEST_DATABASE_URL). Every tool call goes
 * from the production worker bridge to VoiceDomainToolPorts. Synthetic: geo
 * provider, voice provider, PBX transport and policy text. SQL seeds the call
 * and moves an expiry into the past. It never writes an order, a receipt or a
 * consumed confirmation.
 */
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  voiceToolExecutionRequestSchema,
  type TrustedExecutionContext,
  type VoiceAgentToolCall,
  type VoiceCapabilityTokenClaims,
} from "@drts/contracts";
import { VoiceCapabilityGuard } from "../../../apps/api/src/common/auth/voice-capability.guard";
import { VoiceCapabilityService } from "../../../apps/api/src/common/auth/voice-capability.service";
import type { GeoService } from "../../../apps/api/src/modules/geo/geo.service";
import {
  VoiceLocationService,
  type ConversationalLocationStore,
} from "../../../apps/api/src/modules/geo/voice-location.service";
import { VoiceBookingAuthorizationService } from "../../../apps/api/src/modules/voice-booking/voice-booking-authorization.service";
import { VoiceBookingController } from "../../../apps/api/src/modules/voice-booking/voice-booking.controller";
import { VoiceLineScopeService } from "../../../apps/api/src/modules/voice-booking/voice-line-scope.service";
import { VoicePbxAdmissionService } from "../../../apps/api/src/modules/voice-booking/voice-pbx-admission.service";
import { VoicePolicyService } from "../../../apps/api/src/modules/voice-booking/voice-policy.service";
import { VoiceRetentionService } from "../../../apps/api/src/modules/voice-booking/voice-retention.service";
import { VoiceSessionService } from "../../../apps/api/src/modules/voice-booking/voice-session.service";
import { VoiceUsageService } from "../../../apps/api/src/modules/voice-booking/voice-usage.service";
import { PassengerKnowledgeRepository } from "../../../apps/api/src/modules/voice-passenger-knowledge/passenger-knowledge.repository";
import type { PassengerKnowledgeAuditEntry } from "../../../apps/api/src/modules/voice-passenger-knowledge/passenger-knowledge-tool";
import { VoiceBookingMetricsService } from "../../../apps/api/src/observability/voice-booking-metrics.service";
import { pcm16ToMuLaw } from "../../../apps/voice-media-worker/src/media/audio-codec";
import type { PbxGateway } from "../../../apps/voice-media-worker/src/pbx/pbx-gateway";
import type {
  NativeAudioDuplexSession,
  NativeVoiceDuplexEvent,
} from "../../../apps/voice-media-worker/src/providers/native-voice/duplex-transport";
import {
  createRecordingConsentConfirmationSlot,
  type RecordingConsentDecision,
} from "../../../apps/voice-media-worker/src/server/native-voice-route";
import { attachPbxRecordingConsent } from "../../../apps/voice-media-worker/src/server/pbx-recording-consent";
import { buildTrustedExecutionContext } from "../../../apps/voice-media-worker/src/server/voice-api-client";
import {
  createR03Bridge,
  makeSpeechMuLawFrame,
  readbackPcm,
} from "../../unit/voice-r03-confirm-utterance-evidence-20261210/bridge-fixture";
import { WORKLOAD_IDENTITY } from "./w7-handoff-recovery/harness";
import { createJourneyHarness } from "./w7-journey-geo/postgres-harness";

interface Call {
  sid: string;
  scopeId: string;
  callId: string;
  brandId: string;
  /** Issued by PBX admission. Seeded calls use the harness claims. */
  claims?: VoiceCapabilityTokenClaims;
}

describe.skipIf(!process.env.UV_BOOKING_TEST_DATABASE_URL)(
  "W7 confirmation continuity (real PostgreSQL)",
  { timeout: 20_000 },
  () => {
    const knowledgeAudit: PassengerKnowledgeAuditEntry[] = [];
    const h = createJourneyHarness(undefined, (entry) => {
      knowledgeAudit.push(entry);
    });
    const authorization = new VoiceBookingAuthorizationService(h.repository);
    const bridges: ReturnType<typeof createR03Bridge>[] = [];
    const readbacks: unknown[] = [];
    const outcomes: unknown[] = [];

    beforeAll(() => h.open(), 60_000);
    afterEach((ctx) => {
      for (const bridge of bridges.splice(0)) bridge.close();
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      outcomes.push({
        test: ctx.task.name,
        status: ctx.task.result?.state ?? "unknown",
        readbacks: readbacks.splice(0),
      });
    });
    afterAll(async () => {
      try {
        const directory = ".artifacts/voice-r03-postgres";
        mkdirSync(directory, { recursive: true });
        writeFileSync(
          join(directory, "w7-confirmation-continuity-readbacks.json"),
          JSON.stringify(
            {
              taskId: "VCS-JOURNEYQA-001-DEV-4",
              sourceSha: execFileSync("git", ["rev-parse", "HEAD"], {
                encoding: "utf8",
              }).trim(),
              runId: process.env.GITHUB_RUN_ID ?? null,
              fullJourneyAcceptance: false,
              outcomes,
            },
            null,
            2,
          ),
        );
      } finally {
        await h.close();
      }
    }, 60_000);

    const stop = { lat: 25.06, lng: 121.52 };
    const locations = new VoiceLocationService({
      health: () => ({
        status: "healthy",
        failClosed: false,
        mode: "external",
      }),
      search: async () => ({
        degraded: false,
        candidates: [
          {
            candidateId: "synthetic-stop",
            providerCandidateId: "synthetic-stop",
            placeId: "synthetic-stop",
            provider: "google",
            displayName: "synthetic stop",
            address: "synthetic stop",
            location: stop,
            confidence: "exact",
            metadata: { curbsideStopAllowed: true },
          },
        ],
      }),
      resolve: async () => ({
        provider: "google",
        resolvedAt: new Date().toISOString(),
        address: {
          address: "synthetic stop",
          normalizedAddress: "synthetic stop",
          ...stop,
          placeId: "synthetic-stop",
          coordinateSource: "provider_candidate",
          geocodeConfidence: "exact",
        },
      }),
    } as unknown as GeoService);

    const created = (order_id: unknown) => ({
      order: { order_id, status: "created", version: 1 },
      receipt: { order_id, action: "create_owned_order", status: "succeeded" },
    });
    const awaiting = (proposal_ref: string, purpose = "create_booking") => ({
      proposal_ref,
      purpose,
      state: "awaiting_answer",
      utterances: [] as string[],
    });
    /** Refused without being used. The slot itself may already be retired. */
    const unused = (proposal_ref: string, purpose?: string) => ({
      ...awaiting(proposal_ref, purpose),
      state: expect.not.stringMatching("consumed"),
    });
    const consumed = (
      proposal_ref: string,
      answer: TrustedExecutionContext,
      purpose = "create_booking",
    ) => ({
      proposal_ref,
      purpose,
      state: "consumed",
      utterances: answer.sourceUtteranceRefs,
    });

    /**
     * One call on one worker bridge, so each utterance keeps its own ref.
     * (captureR03CallerEvidence opens a bridge per answer, and numbering
     * restarts.) The bridge holds back a confirm, so a test decides when, how
     * often and for which proposal that exact request reaches the API.
     */
    function phone(call: Call) {
      async function deliver(request: unknown) {
        const { toolCall, trustedContext } =
          voiceToolExecutionRequestSchema.parse(request);
        const ctx = h.makeCtx(call, trustedContext.executionRef);
        return h.ports.executeToolCall(toolCall, {
          ...ctx,
          claims: call.claims ?? ctx.claims,
          trustedContext,
          authorizedOrderIds: await authorization.listAuthorizedOrderIds(
            call.sid,
            call.scopeId,
          ),
        });
      }
      const held: TrustedExecutionContext[] = [];
      const bridge = createR03Bridge(call.sid, {
        getSession: async () =>
          ({ session: await h.repository.findSessionById(call.sid) }) as never,
        issueCapability: async () => ({ token: "synthetic" }) as never,
        executeToolCall: async (_sid, _token, request) => {
          const { toolCall, trustedContext } = request;
          if (
            toolCall.name !== "respond_to_confirmation" ||
            toolCall.args.decision !== "confirm"
          )
            return deliver(request);
          held.push(structuredClone(trustedContext));
          return {
            tool: toolCall.name,
            outcome: "unavailable",
            data: {},
            correlation_ref: "held",
          };
        },
        markConfirmationReadbackCompleted: async (
          _sid,
          _token,
          confirmationId,
          playback,
        ) => ({
          confirmationId,
          ...playback,
          armed: await h.confirmation.markProposalReadbackCompleted({
            voiceSessionId: call.sid,
            confirmationId,
            ...playback,
          }),
        }),
      });
      bridges.push(bridge);

      const respond = (
        proposal_ref: string,
        decision: "confirm" | "unclear",
      ): VoiceAgentToolCall => ({
        name: "respond_to_confirmation",
        args: { proposal_ref, decision },
      });
      async function ok(toolCall: VoiceAgentToolCall) {
        const result = await bridge.tool(toolCall);
        expect(result.outcome, result.error_message).toBe("ok");
        return result.data;
      }
      const speak = () => {
        bridge.speech();
        bridge.silence();
      };

      /** Plays the authoritative summary to its end, which arms the slot. */
      async function readBack(proposal_ref: string) {
        const played = bridge.events.length + 1;
        await ok({ name: "present_confirmation", args: { proposal_ref } });
        await bridge.played(played);
        expect(bridge.events.at(-1)?.event_type).toBe(
          "confirmation_readback_completed",
        );
      }
      /** The caller agrees aloud. Returns the request context, undelivered. */
      async function agree(proposalRef: string) {
        const sent = held.length;
        speak();
        await bridge.tool(respond(proposalRef, "confirm"));
        expect(held).toHaveLength(sent + 1);
        return held[sent]!;
      }
      const confirm = (
        proposalRef: string,
        trustedContext: TrustedExecutionContext,
      ) =>
        deliver({ toolCall: respond(proposalRef, "confirm"), trustedContext });

      /** Committed rows, read outside every product transaction. */
      async function state() {
        const rows = async (sql: string, id: string) =>
          (await h.read().query(sql, [id])).rows;
        const current = {
          orders: await rows(
            `SELECT order_id, status, aggregate_version::int AS version
             FROM ops.phase1_owned_orders WHERE call_id=$1 ORDER BY created_at`,
            call.callId,
          ),
          receipts: await rows(
            `SELECT order_id, action, status FROM voice.command_receipt
             WHERE call_id=$1 ORDER BY created_at`,
            call.callId,
          ),
          confirmations: await rows(
            `SELECT p.proposal_ref, c.confirmation_purpose AS purpose, c.state,
                    c.source_utterance_refs AS utterances
             FROM voice.confirmation c JOIN voice.proposal p USING (proposal_id)
             WHERE c.voice_session_id=$1 ORDER BY c.created_at`,
            call.sid,
          ),
        };
        readbacks.push(current);
        return current;
      }
      /** The same request again returns the same booking and changes no row. */
      async function expectReplayChangesNothing(
        proposalRef: string,
        answer: TrustedExecutionContext,
        bookingRef: unknown,
      ) {
        const before = await state();
        expect(await confirm(proposalRef, answer)).toMatchObject({
          outcome: "ok",
          data: { booking_ref: bookingRef, receipt_status: "succeeded" },
        });
        expect(await state()).toEqual(before);
      }

      async function selectStop(task: string, field: "pickup" | "dropoff") {
        const resolve = (
          input: Parameters<
            typeof locations.executeConversationalResolve
          >[0]["input"],
        ) =>
          locations.executeConversationalResolve({
            voiceSessionId: call.sid,
            input,
            store: h.repository as unknown as ConversationalLocationStore,
            productKind: "ordinary_taxi",
          });
        const found = await resolve({
          mode: "search",
          task_ref: task,
          field,
          description: "synthetic stop",
        });
        const ref = String(found.data.location_task_ref);
        const row = (await h.repository.findLocationTaskByRef(ref))!;
        const selected = await resolve({
          mode: "select",
          field,
          location_task_ref: ref,
          expected_resolution_version: row.resolutionVersion,
          candidate_ref: String(row.candidates[0]!.candidate_ref),
        });
        expect(selected.outcome, JSON.stringify(selected)).toBe("ok");
        return String(selected.data.location_ref);
      }
      /** Returns `prepare`, so an expired preview can be prepared again. */
      async function trip(task: string) {
        const pickup = await selectStop(task, "pickup");
        const dropoff = await selectStop(task, "dropoff");
        return async () => {
          const prepared = await ok({
            name: "prepare_booking",
            args: {
              task_ref: task,
              pickup_location_ref: pickup,
              dropoff_location_ref: dropoff,
              timing: { mode: "on_demand" },
              passenger_count: 1,
              luggage_count: 2,
              luggage_size: "standard",
              required_capabilities: [],
            },
          });
          return String(prepared.proposal_ref);
        };
      }
      return {
        ok,
        speak,
        unclear: (proposalRef: string) => ok(respond(proposalRef, "unclear")),
        readBack,
        agree,
        confirm,
        state,
        expectReplayChangesNothing,
        trip,
      };
    }

    it("VA-C08: one answer books only the first of two proposals; the second needs its own readback and answer", async () => {
      const p = phone(await h.seedSession());
      const first = await (await p.trip("outbound"))();
      const second = await (await p.trip("return"))();

      await p.readBack(first);
      const firstAnswer = await p.agree(first);
      const booked = await p.confirm(first, firstAnswer);
      expect(booked.outcome, booked.error_message).toBe("ok");
      const one = created(booked.data.booking_ref);
      const onlyFirst = {
        orders: [one.order],
        receipts: [one.receipt],
        confirmations: [consumed(first, firstAnswer)],
      };
      expect(await p.state()).toEqual(onlyFirst);

      // The second proposal has not been read back yet.
      expect(await p.confirm(second, firstAnswer)).toMatchObject({
        outcome: "rejected",
        error_code: "CONFIRMATION_NOT_ARMED",
      });
      expect(await p.state()).toEqual(onlyFirst);
      expect((await h.repository.findProposalByRef(second))?.status).toBe(
        "prepared",
      );

      // Once it is armed, only the answer to its own readback counts.
      await p.readBack(second);
      expect(await p.confirm(second, firstAnswer)).toMatchObject({
        outcome: "rejected",
        error_code: "CONFIRMATION_SOURCE_AMBIGUOUS",
      });
      expect(await p.state()).toEqual({
        ...onlyFirst,
        confirmations: [consumed(first, firstAnswer), awaiting(second)],
      });

      const secondAnswer = await p.agree(second);
      expect(secondAnswer.sourceUtteranceRefs).not.toEqual(
        firstAnswer.sourceUtteranceRefs,
      );
      const returned = await p.confirm(second, secondAnswer);
      expect(returned.outcome, returned.error_message).toBe("ok");
      expect(returned.data.booking_ref).not.toBe(booked.data.booking_ref);
      const two = created(returned.data.booking_ref);
      expect(await p.state()).toEqual({
        orders: [one.order, two.order],
        receipts: [one.receipt, two.receipt],
        confirmations: [
          consumed(first, firstAnswer),
          consumed(second, secondAnswer),
        ],
      });
      await p.expectReplayChangesNothing(
        first,
        firstAnswer,
        booked.data.booking_ref,
      );
      await p.expectReplayChangesNothing(
        second,
        secondAnswer,
        returned.data.booking_ref,
      );
    });

    it.each([
      "after the readback, before the caller answers",
      "inside the confirming transaction, after its first version check",
    ])(
      "VA-C09: an order version committed %s refuses the old cancellation; the new version cancels once",
      async (moment) => {
        const call = await h.seedSession();
        const p = phone(call);
        const booking = await (await p.trip("outbound"))();
        await p.readBack(booking);
        const bookingAnswer = await p.agree(booking);
        const booked = await p.confirm(booking, bookingAnswer);
        const bookingRef = String(booked.data.booking_ref);
        const prepareCancellation = async () => {
          const { proposal_ref } = await p.ok({
            name: "prepare_booking_cancellation",
            args: { booking_ref: bookingRef },
          });
          return (await h.repository.findProposalByRef(String(proposal_ref)))!;
        };
        // A separate connection commits this, as a driver or dispatcher would.
        const advanceVersion = () =>
          h.service.commitVoiceOrderMutation(
            bookingRef,
            "w7-background-change",
            (order) => ({
              order: {
                ...order,
                pickupNotes: "synthetic background change",
                updatedAt: new Date().toISOString(),
              },
              result: undefined,
            }),
          );

        const stale = await prepareCancellation();
        expect(stale.resourceVersions).toEqual({ [bookingRef]: "1" });
        await p.readBack(stale.proposalRef);
        const duringCommit = moment.startsWith("inside");
        if (!duringCommit) await advanceVersion();
        const staleAnswer = await p.agree(stale.proposalRef);
        const cancel = h.service.cancelOwnedOrder.bind(h.service);
        const cancelling = vi.spyOn(h.service, "cancelOwnedOrder");
        if (duringCommit)
          cancelling.mockImplementationOnce((async (
            ...args: Parameters<typeof cancel>
          ) => {
            await advanceVersion();
            return cancel(...args);
          }) as typeof cancel);
        expect(await p.confirm(stale.proposalRef, staleAnswer)).toMatchObject({
          outcome: "rejected",
          error_code: "ORDER_VERSION_CHANGED",
        });
        // Once the order writer is reached, only the locked row can refuse.
        expect(cancelling).toHaveBeenCalledTimes(duringCommit ? 1 : 0);
        const { receipt } = created(bookingRef);
        expect(await p.state()).toEqual({
          orders: [{ order_id: bookingRef, status: "created", version: 2 }],
          receipts: [receipt],
          confirmations: [
            consumed(booking, bookingAnswer),
            unused(stale.proposalRef, "cancel_booking"),
          ],
        });

        const fresh = await prepareCancellation();
        expect(fresh.resourceVersions).toEqual({ [bookingRef]: "2" });
        await p.readBack(fresh.proposalRef);
        const freshAnswer = await p.agree(fresh.proposalRef);
        expect(await p.confirm(fresh.proposalRef, freshAnswer)).toMatchObject({
          outcome: "ok",
          data: { booking_ref: bookingRef, status: "cancelled" },
        });
        expect(await p.state()).toEqual({
          orders: [{ order_id: bookingRef, status: "cancelled", version: 3 }],
          receipts: [receipt],
          confirmations: [
            consumed(booking, bookingAnswer),
            {
              ...awaiting(stale.proposalRef, "cancel_booking"),
              state: "invalidated",
            },
            consumed(fresh.proposalRef, freshAnswer, "cancel_booking"),
          ],
        });
        await p.expectReplayChangesNothing(
          fresh.proposalRef,
          freshAnswer,
          bookingRef,
        );
        // Cancellations have no command_receipt. Their committed intent is
        // the operation receipt.
        const { rows: cancellations } = await h.read().query(
          `SELECT operation_ref, status, bound_order_id FROM voice.intent
           WHERE voice_session_id=$1 AND effect='cancel_booking'
           ORDER BY created_at`,
          [call.sid],
        );
        readbacks.push({ cancellations });
        expect(cancellations).toEqual([
          {
            operation_ref: stale.operationRef,
            status: "failed",
            bound_order_id: null,
          },
          {
            operation_ref: fresh.operationRef,
            status: "committed",
            bound_order_id: bookingRef,
          },
        ]);
      },
    );

    /** Reads a trip back. The caller then asks about luggage before agreeing. */
    async function questionAfterReadback() {
      const call = await h.seedSession();
      const corpus = new PassengerKnowledgeRepository(h.database);
      const body = "一般計程車的後車廂可以放兩件標準行李箱。";
      const { documentId, version } = await corpus.submitDocumentVersion({
        sourceUri: "synthetic://luggage",
        sourceHash: "a".repeat(64),
        contentHash: "b".repeat(64),
        tenantId: call.brandId,
        lineId: null,
        serviceAreaId: null,
        productCode: "taxi_realtime",
        language: "zh-TW",
        title: "行李政策",
        effectiveFrom: new Date(Date.now() - 60_000).toISOString(),
        effectiveTo: null,
        createdBy: "synthetic-author",
        chunks: [
          {
            ordinal: 1,
            heading: "行李件數",
            body,
            aliases: ["兩件行李"],
            contentHash: "c".repeat(64),
          },
        ],
      });
      await corpus.approveDocumentVersion(
        documentId,
        version,
        "synthetic-reviewer",
      );

      const p = phone(call);
      const prepare = await p.trip("outbound");
      const proposalRef = await prepare();
      await p.readBack(proposalRef);
      knowledgeAudit.length = 0;
      p.speak();
      expect(await p.unclear(proposalRef)).toMatchObject({
        decision_status: "unclear",
      });
      expect(
        await p.ok({
          name: "search_service_knowledge",
          args: { query: "一般車可以放兩件行李嗎" },
        }),
      ).toMatchObject({
        status: "grounded",
        evidence: [{ documentId, version, facts: [body] }],
      });
      expect(knowledgeAudit).toMatchObject([
        {
          voiceSessionId: call.sid,
          decision: "grounded",
          sourceVersions: [{ documentId, version }],
        },
      ]);
      expect(await p.state()).toEqual({
        orders: [],
        receipts: [],
        confirmations: [awaiting(proposalRef)],
      });
      const answer = await p.agree(proposalRef);
      return { call, p, prepare, proposalRef, answer };
    }

    it("VA-C10: a policy question leaves the confirmation waiting; a new answer within its lifetime books once", async () => {
      const { p, proposalRef, answer } = await questionAfterReadback();
      const booked = await p.confirm(proposalRef, answer);
      expect(booked.outcome, booked.error_message).toBe("ok");
      const { order, receipt } = created(booked.data.booking_ref);
      expect(await p.state()).toEqual({
        orders: [order],
        receipts: [receipt],
        // The slot which was waiting, not a second readback.
        confirmations: [consumed(proposalRef, answer)],
      });
      await p.expectReplayChangesNothing(
        proposalRef,
        answer,
        booked.data.booking_ref,
      );
    });

    it("VA-C10: the same answer after expiry books nothing; a new preview and readback book once", async () => {
      const { call, p, prepare, proposalRef, answer } =
        await questionAfterReadback();
      for (const table of ["proposal", "confirmation"])
        await h.read().query(
          `UPDATE voice.${table} SET expires_at=now()-interval '1 second'
             WHERE voice_session_id=$1`,
          [call.sid],
        );
      const expired = { outcome: "rejected", error_code: "PROPOSAL_EXPIRED" };
      expect(await p.confirm(proposalRef, answer)).toMatchObject(expired);
      expect(await p.state()).toEqual({
        orders: [],
        receipts: [],
        confirmations: [unused(proposalRef)],
      });
      expect((await h.repository.findProposalByRef(proposalRef))?.status).toBe(
        "expired",
      );

      const renewed = await prepare();
      expect(renewed).not.toBe(proposalRef);
      await p.readBack(renewed);
      const renewedAnswer = await p.agree(renewed);
      const booked = await p.confirm(renewed, renewedAnswer);
      expect(booked.outcome, booked.error_message).toBe("ok");
      const { order, receipt } = created(booked.data.booking_ref);
      const final = {
        orders: [order],
        receipts: [receipt],
        confirmations: [
          { ...awaiting(proposalRef), state: "invalidated" },
          consumed(renewed, renewedAnswer),
        ],
      };
      expect(await p.state()).toEqual(final);
      expect(await p.confirm(proposalRef, answer)).toMatchObject(expired);
      expect(await p.state()).toEqual(final);
      await p.expectReplayChangesNothing(
        renewed,
        renewedAnswer,
        booked.data.booking_ref,
      );
    });

    /**
     * Admits a call on a line which records only with consent, plays the
     * notice and lets the caller agree aloud. Admission, control events,
     * consent storage and the worker's speech capture are production code.
     */
    async function callWithRecordingConsent() {
      const directory = await mkdtemp(join(tmpdir(), "w7-continuity-notice-"));
      try {
        const audio = pcm16ToMuLaw(readbackPcm());
        const sha256 = createHash("sha256").update(audio).digest("hex");
        await writeFile(join(directory, `${sha256}.ulaw`), audio);

        const line = { providerAccountId: "w7-trunk", dnis: randomUUID() };
        const brandId = `brand_${randomUUID()}`;
        const profileId = randomUUID();
        vi.stubEnv("JWT_SECRET", randomUUID());
        vi.stubEnv("VOICE_PBX_ROUTE_PROFILE_ID", profileId);
        vi.stubEnv("VOICE_PBX_ROUTE_PROFILE_VERSION", "1");
        const {
          rows: [scope],
        } = await h.read().query<{ scope_id: string }>(
          `INSERT INTO voice.resource_scope (brand_id,granted_by,runtime_mapping)
           VALUES ($1,'test',$2::jsonb) RETURNING scope_id`,
          [
            brandId,
            JSON.stringify({
              runtimeProfileCode: "ordinary_taxi",
              serviceProductCode: "taxi_realtime",
            }),
          ],
        );
        const policy = new VoicePolicyService(h.repository, h.database);
        const { lineBindingId } = await policy.upsertLineBindingDurable(
          undefined,
          { ...line, brandId, operatingProfileId: "w7" },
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
            consentEvidenceRef: "w7-approval",
            disclosureTextVersion: "w7-v1",
            noticeAudio: { sha256, format: "ulaw", expectedDigit: "1" },
            scope: {
              brandIds: [brandId],
              providerAccountIds: [line.providerAccountId],
              lineBindingIds: [lineBindingId],
            },
            effectiveFrom: "2020-01-01T00:00:00.000Z",
            expiresAt: null,
          },
        });
        const capabilities = new VoiceCapabilityService();
        const admission = new VoicePbxAdmissionService(
          new VoiceLineScopeService(h.repository),
          h.repository,
          capabilities,
          policy,
        );
        const controller = new VoiceBookingController(
          new VoiceBookingMetricsService(),
          new VoiceUsageService(h.repository),
          undefined,
          capabilities,
          new VoiceCapabilityGuard(capabilities, h.repository),
          new VoiceSessionService(
            h.sessionRepository,
            undefined,
            undefined,
            new VoiceRetentionService(),
          ),
          h.repository,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          h.sessionRepository,
          undefined,
          undefined,
          undefined,
          admission,
        );
        const providerCallId = randomUUID();
        const admitted = await admission.admitCall(WORKLOAD_IDENTITY, {
          ...line,
          providerCallId,
          assertedCallerPhone: "0912345678",
        });
        const { sessionId, carrierLegId, lineCapability } = admitted;
        const { callId } = (await h.repository.findSessionById(sessionId))!;

        const pbx = new EventEmitter();
        const carrier = {
          sessionId,
          carrierLegId: carrierLegId!,
          carrierChannelId: providerCallId,
          asteriskId: "w7-pbx",
        };
        const fence = { connectionId: randomUUID(), generation: 1 };
        const gateway = Object.assign(pbx, {
          controller: {
            recordingNoticeContext: () => ({
              ...carrier,
              notice: admitted.recordingNotice!,
              capability: lineCapability,
            }),
          },
          capturePlaybackFence: () => fence,
          isRecordingNoticeCurrent: () => true,
          sendAudio: (_id: string, _frame: Uint8Array, sent?: () => void) =>
            sent?.(),
          awaitRecordingNoticeBoundary: async () => ({
            ...carrier,
            connectionId: fence.connectionId,
            markerId: randomUUID(),
            occurredAt: new Date().toISOString(),
          }),
        });
        // The voice provider hears "好，同意" in whatever the worker sends it.
        const listeners = new Set<(event: NativeVoiceDuplexEvent) => void>();
        let noticeRef = "";
        const provider = {
          connect: async () => {},
          isConnected: () => true,
          isTerminated: () => false,
          terminate: () => {},
          onEvent(listener: (event: NativeVoiceDuplexEvent) => void) {
            listeners.add(listener);
            return () => listeners.delete(listener);
          },
          requestConfirmationDecision({ requestId }: { requestId: string }) {
            for (const listener of [...listeners])
              listener({
                kind: "tool_proposal",
                confirmationRequestId: requestId,
                responseId: "consent-response",
                itemId: "consent-item",
                callId: "consent-call",
                proposal: {
                  name: "respond_to_confirmation",
                  args: {
                    proposal_ref: `recording_consent:${noticeRef}`,
                    decision: "confirm",
                  },
                },
              });
          },
          confirmationTranscript: async () => "好，同意",
        } as unknown as NativeAudioDuplexSession;
        let decision: Promise<RecordingConsentDecision | undefined> | undefined;
        let recordingAuthority: string | undefined;
        const start = attachPbxRecordingConsent(
          gateway as unknown as PbxGateway,
          {
            getSession: async (id) =>
              ({
                session: (await controller.getSession(id)).data.session,
              }) as never,
            recordPbxRecordingEvidence: async (id, token, command) => {
              const { data } = await controller.recordPbxRecordingEvidence(
                id,
                WORKLOAD_IDENTITY,
                `Bearer ${token}`,
                command,
              );
              if ("recordingAuthorityToken" in data)
                recordingAuthority = String(data.recordingAuthorityToken);
              return data as never;
            },
            recordPbxRecordedDisclosure: async () => {
              throw new Error("No paired disclosure configured");
            },
          },
          directory,
          (window, signal) => {
            noticeRef = window.noticeSourceEventId;
            const slot = createRecordingConsentConfirmationSlot(
              () => provider,
              window,
              signal,
            );
            decision = slot.result;
            const pause = Array.from({ length: 16 }, () =>
              new Uint8Array(160).fill(0xff),
            );
            const speech = Array.from({ length: 4 }, () =>
              makeSpeechMuLawFrame(),
            );
            queueMicrotask(() => {
              for (const chunk of [...pause, ...speech, ...pause])
                pbx.emit("audio.inbound", { sessionId, chunk });
            });
            return slot;
          },
        );
        pbx.emit("media.started", {
          sessionId,
          format: "ulaw",
          optimalFrameSize: 160,
        });
        await start(sessionId);
        const consent = await decision;
        expect(consent?.granted).toBe(true);
        // Valid for its own purpose: the API authorized recording with it.
        expect(
          admission.verifyCallAuthorityToken(recordingAuthority!, "admit"),
        ).toMatchObject({ sessionId, scope: { legId: carrierLegId } });
        return {
          call: {
            sid: sessionId,
            scopeId: scope!.scope_id,
            callId,
            brandId,
            claims: lineCapability.claims,
          } satisfies Call,
          noticeRef,
          utterance: consent!.utterance,
        };
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }

    it("VA-C11: spoken recording consent cannot confirm the trip; a separate answer to its readback books once", async () => {
      const { call, noticeRef, utterance } = await callWithRecordingConsent();
      const consentEvents = async () =>
        (await h.repository.listSessionEvents(call.sid)).filter(
          (event) => event.eventType === "recording_consent_received",
        );
      const stored = await consentEvents();
      expect(stored).toMatchObject([
        {
          payload: {
            consentPurpose: "recording_disclosure",
            granted: true,
            sourceUtteranceRef: utterance.evidenceRef,
          },
        },
      ]);
      // The consent in the shape of a booking answer. Every value is its own,
      // so what it answered stays the recording notice.
      const providerCallId = utterance.providerCallId!;
      const providerResponseId = utterance.providerResponseId!;
      const recordingConsent = buildTrustedExecutionContext({
        voiceSessionId: call.sid,
        resourceScopeId: call.scopeId,
        routeProfileVersion: call.claims.routeProfileVersion,
        leaseEpoch: call.claims.leaseEpoch,
        sessionVersion: 1,
        providerCallId,
        providerResponseId,
        sourceUtteranceRefs: [utterance.evidenceRef],
        confirmationUtterance: {
          requestId: randomUUID(),
          providerResponseId,
          providerItemId: utterance.inputItemId,
          providerCallId,
          sourceUtteranceRef: utterance.evidenceRef,
          callerLegId: utterance.callerLegId,
          confirmationId: noticeRef,
          startedAfterPlaybackSeq: utterance.startedAfterPlaybackSeq,
          playbackGeneration: 1,
          echoFiltered: utterance.echoFiltered,
        },
      });

      const p = phone(call);
      const proposalRef = await (await p.trip("outbound"))();
      expect(await p.confirm(proposalRef, recordingConsent)).toMatchObject({
        outcome: "rejected",
        error_code: "CONFIRMATION_NOT_ARMED",
      });
      expect(await p.state()).toEqual({
        orders: [],
        receipts: [],
        confirmations: [],
      });
      await p.readBack(proposalRef);
      expect(await p.confirm(proposalRef, recordingConsent)).toMatchObject({
        outcome: "rejected",
        error_code: "CONFIRMATION_SOURCE_AMBIGUOUS",
      });
      expect(await p.state()).toEqual({
        orders: [],
        receipts: [],
        confirmations: [awaiting(proposalRef)],
      });

      const answer = await p.agree(proposalRef);
      expect(answer.sourceUtteranceRefs).not.toContain(utterance.evidenceRef);
      const booked = await p.confirm(proposalRef, answer);
      expect(booked.outcome, booked.error_message).toBe("ok");
      const { order, receipt } = created(booked.data.booking_ref);
      expect(await p.state()).toEqual({
        orders: [order],
        receipts: [receipt],
        confirmations: [consumed(proposalRef, answer)],
      });
      expect(await consentEvents()).toEqual(stored);
      await p.expectReplayChangesNothing(
        proposalRef,
        answer,
        booked.data.booking_ref,
      );
    });
  },
);
