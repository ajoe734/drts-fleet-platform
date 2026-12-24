/**
 * VOICE-CONFIRM-REPEAT-AFTER-COMMIT-20261224: the first yes is stored, its
 * reply is lost, and the caller answers again.
 *
 * Real PostgreSQL only (UV_BOOKING_TEST_DATABASE_URL, a PostGIS image). It
 * creates and drops a database of its own. The formal worker (bridge, route,
 * Gemini session, recovery, executor, readback player) talks to the formal API
 * services. Doubles: the provider socket, Asterisk, the HTTP and capability
 * transport, geo provider. The clock is real.
 */
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";
import {
  voiceToolExecutionRequestSchema,
  type TrustedExecutionContext,
  type VoiceAgentToolCall,
  type VoiceToolExecutionResult,
} from "@drts/contracts";
import { randomUUID } from "node:crypto";
import type { GeoService } from "../../../apps/api/src/modules/geo/geo.service";
import {
  VoiceLocationService,
  type ConversationalLocationStore,
} from "../../../apps/api/src/modules/geo/voice-location.service";
import { VoiceBookingAuthorizationService } from "../../../apps/api/src/modules/voice-booking/voice-booking-authorization.service";
import { VoiceRetentionService } from "../../../apps/api/src/modules/voice-booking/voice-retention.service";
import { VoiceSessionService } from "../../../apps/api/src/modules/voice-booking/voice-session.service";
import {
  judged,
  realClock,
  speechWav,
  startCall,
  turnComplete,
  heard,
  type Api,
  type Call,
} from "../../unit/voice-silent-call-guard-20261224/harness";
import { createJourneyHarness } from "./w7-journey-geo/postgres-harness";

describe.skipIf(!process.env.UV_BOOKING_TEST_DATABASE_URL)(
  "another answer after the order was stored (real PostgreSQL)",
  { timeout: 60_000 },
  () => {
    const h = createJourneyHarness();
    const authorization = new VoiceBookingAuthorizationService(h.repository);
    const sessions = new VoiceSessionService(
      h.sessionRepository,
      undefined,
      undefined,
      new VoiceRetentionService(),
    );
    const originalEnv = { ...process.env };
    let call: Call | undefined;

    beforeAll(async () => {
      process.env.VOICE_DIALOGUE_SNAPSHOT_KEY_VERSION = "v1";
      process.env.VOICE_DIALOGUE_SNAPSHOT_ENCRYPTION_KEY = Buffer.alloc(
        32,
        9,
      ).toString("base64");
      await h.open();
    }, 60_000);
    afterEach(() => {
      call?.close();
      call = undefined;
    });
    afterAll(async () => {
      process.env = originalEnv;
      await h.close();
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

    async function start() {
      const seeded = await h.seedSession();
      const { sid, scopeId, callId } = seeded;
      const task = `trip_${randomUUID().slice(0, 8)}`;
      async function selectStop(field: "pickup" | "dropoff") {
        const resolve = (
          input: Parameters<
            typeof locations.executeConversationalResolve
          >[0]["input"],
        ) =>
          locations.executeConversationalResolve({
            voiceSessionId: sid,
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
      const pickup = await selectStop("pickup");
      const dropoff = await selectStop("dropoff");

      const answers: {
        decision: string;
        context: TrustedExecutionContext;
        result?: VoiceToolExecutionResult;
      }[] = [];
      const loss = { mode: undefined as undefined | "hold" | "drop", held: 0 };
      const deliver = async (
        toolCall: VoiceAgentToolCall,
        trustedContext: TrustedExecutionContext,
        signal?: AbortSignal,
      ) =>
        h.ports.executeToolCall(toolCall, {
          ...h.makeCtx(seeded, trustedContext.executionRef),
          trustedContext,
          ...(signal ? { signal } : {}),
          authorizedOrderIds: await authorization.listAuthorizedOrderIds(
            sid,
            scopeId,
          ),
        });
      const api = {
        getSession: async () => ({
          session: (await h.repository.findSessionById(sid))!,
        }),
        issueCapability: async () => ({ token: "synthetic" }),
        getDialogueSnapshotRestoration: async () =>
          sessions.getDialogueSnapshotRestoration(sid),
        resolveInput: async (
          _sid: string,
          _token: string,
          c: {
            expectedSessionVersion: number;
            inputEpoch: number;
            resolution: "relevant";
          },
        ) => ({
          session: await sessions.resolveInput(
            sid,
            c.expectedSessionVersion,
            c.inputEpoch,
            c.resolution,
          ),
        }),
        persistDialogueSnapshot: async (
          _sid: string,
          _token: string,
          c: {
            expectedSessionVersion: number;
            inputEpoch: number;
            mediaEpoch: number;
            turnId: string;
            content: never;
          },
        ) =>
          sessions.persistDialogueSnapshot({
            voiceSessionId: sid,
            expectedLeaseEpoch: 1,
            expectedResourceScopeId: scopeId,
            expectedRouteProfileVersion: 1,
            ...c,
          }),
        markConfirmationReadbackCompleted: async (
          _sid: string,
          _token: string,
          confirmationId: string,
          playback: { playbackSequence: number; playbackGeneration: number },
        ) => ({
          confirmationId,
          ...playback,
          armed: await h.confirmation.markProposalReadbackCompleted({
            voiceSessionId: sid,
            confirmationId,
            ...playback,
          }),
        }),
        executeToolCall: async (
          _sid: string,
          _token: string,
          raw: unknown,
          signal?: AbortSignal,
        ) => {
          const { toolCall, trustedContext } =
            voiceToolExecutionRequestSchema.parse(raw);
          const mode = loss.mode;
          const answered: (typeof answers)[number] | undefined =
            toolCall.name === "respond_to_confirmation"
              ? {
                  decision: toolCall.args.decision,
                  context: structuredClone(trustedContext),
                }
              : undefined;
          if (answered) answers.push(answered);
          const result = await deliver(toolCall, trustedContext, signal);
          if (answered) answered.result = result;
          if (!answered || !mode) return result;
          loss.mode = undefined;
          loss.held++;
          if (mode === "drop") throw new Error("socket hang up");
          return new Promise<never>((_, reject) => {
            const lost = () => reject(signal!.reason);
            if (signal!.aborted) lost();
            else signal!.addEventListener("abort", lost, { once: true });
          });
        },
      } as unknown as Api;
      const current = (call = await startCall(api, {
        sessionId: sid,
        clock: realClock,
        synthesize: async () => speechWav(600),
      }));
      const until = async (done: () => boolean, what: string) => {
        for (let i = 0; !done(); i++) {
          if (i > 120) throw new Error(`Timed out: ${what}`);
          await current.caller(100);
        }
      };
      const toolResults = () =>
        current.wires.flatMap((wire) =>
          wire.sent.flatMap(
            (frame) => frame.toolResponse?.functionResponses ?? [],
          ),
        ) as { id: string; name: string; response: VoiceToolExecutionResult }[];
      current.tool("prepare_booking", {
        task_ref: task,
        pickup_location_ref: pickup,
        dropoff_location_ref: dropoff,
        timing: { mode: "on_demand" },
        passenger_count: 1,
        luggage_count: 0,
        required_capabilities: [],
      });
      await until(
        () => toolResults().some((r) => r.name === "prepare_booking"),
        "prepare",
      );
      const prepared = toolResults().find((r) => r.name === "prepare_booking")!
        .response;
      expect(prepared.outcome, JSON.stringify(prepared)).toBe("ok");
      const proposalRef = String(prepared.data.proposal_ref);
      return { current, until, toolResults, proposalRef, answers, loss, callId, sid, deliver };
    }

    it("probe", async () => {
      for (const mode of ["hold", "drop"] as const) {
        for (const second of ["confirm", "unclear", "lost", "reject", "correct"] as const) {
          const f = await start();
          f.current.tool("present_confirmation", { proposal_ref: f.proposalRef });
          await f.until(() => f.current.readbacks().includes("completed"), "readback");
          f.current.model = "mute"; await f.current.caller(1200);
          f.loss.mode = mode;
          const one = (await f.current.answer())!;
          one.message(judged("confirm", f.proposalRef));
          one.message(heard("好", true));
          one.message(turnComplete);
          await f.until(() => f.loss.held === 1, "commit");
          if (mode === "drop") await f.current.caller(2500);
          const from = f.answers.length;
          const two = await f.current.answer();
          if (two) {
            two.message(judged(second === "lost" ? "confirm" : second, f.proposalRef));
            two.message(heard(second === "reject" ? "不要" : "好", true));
            two.message(second === "lost" ? { goAway: {} } : turnComplete);
          }
          await f.current.caller(2500);
          const texts = f.current.wires.flatMap((w) => w.sent.flatMap((x) => x.clientContent?.turns?.[0]?.parts?.[0]?.text ?? [])).filter((t: string) => !t.startsWith("[APPLICATION_EVENT"));
          console.log("ROW " + JSON.stringify({ mode, second, judged: !!two, sent: f.answers.slice(from).map((a) => [a.decision, !!a.context.confirmationUtterance, a.result?.outcome, a.result?.error_code, a.result?.data]), texts, orders: (await h.read().query("SELECT count(*)::int n FROM ops.phase1_owned_orders WHERE call_id=$1", [f.callId])).rows[0].n }, null, 1));
          call!.close(); call = undefined;
        }
      }
    }, 200_000);
  },
);
