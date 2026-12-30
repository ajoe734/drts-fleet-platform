import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  VoiceControlOwnerSchema,
  VoiceDialogStateSchema,
  VoiceMediaStateSchema,
  type VoiceAgentToolCall,
  type VoiceCapabilityTokenClaims,
  type VoiceToolExecutionResult,
} from "@drts/contracts";
import type { VoiceCapabilityGuard } from "../../../apps/api/src/common/auth/voice-capability.guard";
import { VoiceLocationService } from "../../../apps/api/src/modules/geo/voice-location.service";
import { VoiceBookingAuthorizationService } from "../../../apps/api/src/modules/voice-booking/voice-booking-authorization.service";
import { VoiceRetentionService } from "../../../apps/api/src/modules/voice-booking/voice-retention.service";
import { VoiceSessionService } from "../../../apps/api/src/modules/voice-booking/voice-session.service";
import { VoiceToolGatewayService } from "../../../apps/api/src/modules/voice-booking/voice-tool-gateway.service";
import { NativeVoiceCallRoute } from "../../../apps/voice-media-worker/src/server/native-voice-route";
import { SyntheticGeo } from "../../unit/voice-location-select-missed-20261223/postgres-call";
import {
  heard,
  judged,
  realClock,
  speechWav,
  startCall,
  turnComplete,
  type Api,
} from "../../unit/voice-silent-call-guard-20261224/harness";
import { createJourneyHarness } from "../voice-customer-service/w7-journey-geo/postgres-harness";

describe.skipIf(!process.env.UV_BOOKING_TEST_DATABASE_URL)(
  "passenger correction through the native call route and PostgreSQL",
  { timeout: 40_000 },
  () => {
    const h = createJourneyHarness();
    const sessions = new VoiceSessionService(
      h.sessionRepository,
      undefined,
      undefined,
      new VoiceRetentionService(),
    );

    beforeAll(async () => {
      vi.stubEnv("VOICE_DIALOGUE_SNAPSHOT_KEY_VERSION", "count-v1");
      vi.stubEnv(
        "VOICE_DIALOGUE_SNAPSHOT_ENCRYPTION_KEY",
        randomBytes(32).toString("base64"),
      );
      await h.open();
      h.ports["booking"]!.sessions = sessions;
      h.ports["domain"]!.locationService = new VoiceLocationService(
        new SyntheticGeo().service,
      );
    }, 60_000);

    afterAll(async () => {
      vi.unstubAllEnvs();
      await h.close();
    }, 60_000);

    // In-process HTTP transport and synthetic capability signatures. Forward
    // the worker's actual scopes, trusted context and tool arguments unchanged.
    function client(dispatched: VoiceAgentToolCall[]): Api {
      const tokens = new Map<string, VoiceCapabilityTokenClaims>();
      // The repository returns strings for these three worker enums.
      function workerSession(
        row: Awaited<ReturnType<typeof sessions.getSession>>,
      ) {
        return {
          ...row,
          controlOwner: VoiceControlOwnerSchema.parse(row.controlOwner),
          dialogState: VoiceDialogStateSchema.parse(row.dialogState),
          mediaState: VoiceMediaStateSchema.parse(row.mediaState),
        };
      }
      return {
        getSession: async (sid) => ({
          session: workerSession(await sessions.getSession(sid)),
        }),
        issueCapability: async (request) => {
          const token = randomUUID();
          const claims: VoiceCapabilityTokenClaims = {
            ...request,
            scopes: [...request.scopes],
            iss: "test",
            aud: "voice-tool-gateway",
            servicePrincipalId: "svc-voice-media-worker",
            exp: Math.floor(Date.now() / 1000) + 300,
          };
          tokens.set(token, claims);
          return { token, claims, tokenType: "Bearer", expiresIn: 300 };
        },
        getDialogueSnapshotRestoration: async (sid) => {
          const { session, snapshot } =
            await sessions.getDialogueSnapshotRestoration(sid);
          return { session: workerSession(session), snapshot };
        },
        resolveInput: async (sid, _token, c) => ({
          session: workerSession(
            await sessions.resolveInput(
              sid,
              c.expectedSessionVersion,
              c.inputEpoch,
              c.resolution,
            ),
          ),
        }),
        persistDialogueSnapshot: (sid, token, c) => {
          const claims = tokens.get(token)!;
          return sessions.persistDialogueSnapshot({
            ...c,
            voiceSessionId: sid,
            expectedLeaseEpoch: claims.leaseEpoch,
            expectedResourceScopeId: claims.resourceScopeId,
            expectedRouteProfileVersion: claims.routeProfileVersion,
          });
        },
        markConfirmationReadbackCompleted: async (
          sid,
          _token,
          confirmationId,
          playback,
        ) => ({
          confirmationId,
          ...playback,
          armed: await h.confirmation.markProposalReadbackCompleted({
            voiceSessionId: sid,
            confirmationId,
            ...playback,
          }),
        }),
        executeToolCall: async (_sid, token, request, signal) => {
          dispatched.push(request.toolCall);
          const gateway = new VoiceToolGatewayService(
            {
              authenticate: async () => tokens.get(token),
            } as unknown as VoiceCapabilityGuard,
            h.repository,
            new VoiceBookingAuthorizationService(h.repository, h.orders),
            h.ports,
            { headers: {}, deadline: Date.now() + 10_000, signal: signal! },
          );
          return gateway.executeToolCall(request);
        },
      };
    }

    it.each([
      { decision: "reject", repeat: false },
      { decision: "correct", repeat: false },
      { decision: "correct", repeat: true },
    ] as const)(
      "after $decision (main session repeats answer: $repeat) sends just the new count and plays version 2 without creating an order",
      async ({ decision, repeat }) => {
        const { sid, callId } = await h.seedSession();
        await h
          .read()
          .query(
            "UPDATE voice.session SET dialog_state='collecting', confirmation_state='absent' WHERE voice_session_id=$1",
            [sid],
          );
        const dispatched: VoiceAgentToolCall[] = [];
        const call = await startCall(client(dispatched), {
          sessionId: sid,
          clock: realClock,
          synthesize: async () => speechWav(600),
        });
        call.model = "mute";
        async function until(done: () => boolean, event: string) {
          const deadline = Date.now() + 10_000;
          while (!done()) {
            if (Date.now() >= deadline) throw new Error("Missing " + event);
            await call.caller(60);
          }
        }
        const responses = () =>
          call.main.sent.flatMap(
            (frame) =>
              (frame.toolResponse?.functionResponses ?? []) as {
                response: VoiceToolExecutionResult;
              }[],
          );
        async function tool(name: VoiceAgentToolCall["name"], args: object) {
          const count = responses().length;
          call.tool(name, args);
          await until(() => responses().length > count, name);
          return responses()[count]!.response;
        }
        async function select(field: "pickup" | "dropoff") {
          const found = await tool("resolve_location", {
            mode: "search",
            field,
            description: field === "pickup" ? "上車地點" : "下車地點",
          });
          expect(found.outcome, JSON.stringify(found)).toBe("needs_input");
          const { location_task_ref, resolution_version, candidates } =
            found.data;
          const selected = await tool("resolve_location", {
            mode: "select",
            field,
            location_task_ref,
            expected_resolution_version: resolution_version,
            candidate_ref: (candidates as { candidate_ref: string }[])[0]!
              .candidate_ref,
          });
          expect(selected.outcome, JSON.stringify(selected)).toBe("ok");
          return String(selected.data.location_ref);
        }
        async function present(proposal_ref: string, passengers: number) {
          const count = call.readbacks().length;
          const result = await tool("present_confirmation", { proposal_ref });
          expect(result.outcome, JSON.stringify(result)).toBe("ok");
          await until(() => call.readbacks().length > count, "readback");
          expect(call.readbacks().at(-1)).toBe("completed");
          expect(call.syntheses.at(-1)?.text).toContain(
            `乘客 ${passengers} 位`,
          );
          return result.data.confirmation_id;
        }
        try {
          expect(call.route()).toBeInstanceOf(NativeVoiceCallRoute);
          const trip = {
            pickup_location_ref: await select("pickup"),
            dropoff_location_ref: await select("dropoff"),
            timing: { mode: "on_demand" },
          };
          const book = (passenger_count: number) =>
            tool("prepare_booking", { ...trip, passenger_count });
          const prepares = () =>
            dispatched.filter((c) => c.name === "prepare_booking");
          const first = await book(1);
          expect(first.outcome, JSON.stringify(first)).toBe("ok");
          expect(await book(2)).toMatchObject({
            outcome: "rejected",
            error_code: "RESOURCE_NOT_ACCESSIBLE",
          });
          expect(prepares()).toHaveLength(1);
          const original = String(first.data.proposal_ref);
          const confirmation = await present(original, 1);
          await call.caller(1_200);
          const wire = await call.answer();
          expect(wire).toBeDefined();
          wire!.message(judged(decision, original));
          wire!.message(
            heard(decision === "reject" ? "不要" : "改成兩位", true),
          );
          wire!.message(turnComplete);
          await until(
            () => call.spoken().includes("CONFIRMATION_RESULT"),
            "answer",
          );
          expect(dispatched.at(-1)).toMatchObject({
            name: "respond_to_confirmation",
            args: { decision, proposal_ref: original },
          });
          if (repeat) {
            const before = dispatched.length;
            const args = { decision, proposal_ref: original };
            expect(await tool("respond_to_confirmation", args)).toMatchObject({
              outcome: "rejected",
              error_code: "CONFIRMATION_NOT_ARMED",
            });
            expect(dispatched.slice(before)).toEqual([
              { name: "respond_to_confirmation", args },
            ]);
          }
          expect(
            (
              await h
                .read()
                .query(
                  "SELECT state, decision FROM voice.confirmation WHERE confirmation_id=$1",
                  [confirmation],
                )
            ).rows,
          ).toEqual([{ state: "invalidated", decision }]);

          const second = await book(2);
          expect(second, JSON.stringify(second)).toMatchObject({
            outcome: "ok",
            data: {
              task_ref: first.data.task_ref,
              operation_ref: first.data.operation_ref,
            },
          });
          expect(prepares()).toHaveLength(2);
          expect(prepares()[1]!.args).toEqual({
            ...prepares()[0]!.args,
            passenger_count: 2,
          });
          expect(prepares()[1]!.args.task_ref).toBeUndefined();
          const next = String(second.data.proposal_ref);
          expect(next).not.toBe(original);
          const prior = await h.repository.findProposalByRef(original);
          expect(prior).toMatchObject({
            status: "invalidated",
            proposalVersion: 1,
          });
          const revised = await h.repository.findProposalByRef(next);
          expect(revised).toMatchObject({
            intentId: prior!.intentId,
            proposalVersion: 2,
            locationEvidenceRefs: prior!.locationEvidenceRefs,
            payload: { passengerCount: 2, timing: prior!.payload.timing },
          });
          const nextConfirmation = await present(next, 2);
          expect(nextConfirmation).not.toBe(confirmation);
          expect(
            await h.repository.findActiveSessionConfirmation(sid),
          ).toMatchObject({
            confirmationId: nextConfirmation,
            proposalId: revised!.proposalId,
            state: "awaiting_answer",
            consumedCommandId: null,
          });
          expect(await h.repository.listSessionIntents(sid)).toHaveLength(1);
          expect(
            (
              await h
                .read()
                .query(
                  "SELECT order_id FROM ops.phase1_owned_orders WHERE call_id=$1",
                  [callId],
                )
            ).rows,
          ).toHaveLength(0);
        } finally {
          call.close();
        }
      },
    );
  },
);
