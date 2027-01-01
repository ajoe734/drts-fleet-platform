/**
 * VOICE-CONFIRM-REPEAT-AFTER-COMMIT-20261224: the first yes is stored, its
 * reply is lost, and the caller answers again.
 *
 * Real PostgreSQL only (UV_BOOKING_TEST_DATABASE_URL, a PostGIS image). It
 * creates and drops a database of its own. The formal worker (bridge, route,
 * Gemini session, recovery, executor, readback player) talks to the formal API
 * services. Doubles: the provider socket, Asterisk, the HTTP and capability
 * transport, the geo provider. The clock is real, so the calls run side by
 * side.
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  voiceToolExecutionRequestSchema,
  type TrustedExecutionContext,
  type VoiceAgentToolCall,
  type VoiceToolExecutionResult,
} from "@drts/contracts";
import type { GeoService } from "../../../apps/api/src/modules/geo/geo.service";
import {
  VoiceLocationService,
  type ConversationalLocationStore,
} from "../../../apps/api/src/modules/geo/voice-location.service";
import { VoiceBookingAuthorizationService } from "../../../apps/api/src/modules/voice-booking/voice-booking-authorization.service";
import { VoiceRetentionService } from "../../../apps/api/src/modules/voice-booking/voice-retention.service";
import { VoiceSessionService } from "../../../apps/api/src/modules/voice-booking/voice-session.service";
import {
  heard,
  judged,
  realClock,
  speechWav,
  startCall,
  turnComplete,
  type Api,
} from "../../unit/voice-silent-call-guard-20261224/harness";
import { createJourneyHarness } from "./w7-journey-geo/postgres-harness";

/** What happens to the next confirm. `dropped` and `overtaken` store it first:
 * the connection breaks, or the caller speaks before the reply arrives. The
 * other two never reach the API. */
type Loss = "dropped" | "overtaken" | "undelivered" | "overtaken undelivered";
type Decision = "confirm" | "reject" | "correct" | "unclear";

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

    beforeAll(async () => {
      process.env.VOICE_DIALOGUE_SNAPSHOT_KEY_VERSION = "v1";
      process.env.VOICE_DIALOGUE_SNAPSHOT_ENCRYPTION_KEY = Buffer.alloc(
        32,
        9,
      ).toString("base64");
      await h.open();
      // As in production: a later proposal reads the saved dialogue.
      (
        h.ports as unknown as { booking: { sessions: unknown } }
      ).booking.sessions = sessions;
      // The payment status of an order lives here.
      const runtime = readFileSync(
        "infra/migrations/V0056__multi_taxi_runtime_compliance_closure.sql",
        "utf8",
      );
      const from = runtime.indexOf(
        "CREATE TABLE IF NOT EXISTS billing.multi_taxi_passenger_payments",
      );
      await h
        .read()
        .query(
          `CREATE SCHEMA billing; ${runtime.slice(from, runtime.indexOf(";", from))}`,
        );
    }, 60_000);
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

    /** Every row of this database that mentions one of the ids. */
    async function rowsAbout(ids: string[], except: string[] = []) {
      const tables = await h.read().query<{ name: string }>(
        `SELECT format('%I.%I', table_schema, table_name) AS name
         FROM information_schema.tables
         WHERE table_type='BASE TABLE'
           AND table_schema IN ('voice','ops','crm','billing')
         ORDER BY 1`,
      );
      const rows: Record<string, string[]> = {};
      for (const { name } of tables.rows) {
        if (except.includes(name)) continue;
        const found = await h.read().query<{ row: string }>(
          `SELECT row FROM (SELECT to_jsonb(t)::text AS row FROM ${name} t) r
           WHERE row LIKE ANY ($1) ORDER BY row`,
          [ids.map((id) => `%${id}%`)],
        );
        if (found.rows.length) rows[name] = found.rows.map(({ row }) => row);
      }
      return rows;
    }

    /** One call. The main model has prepared a trip, and its summary played. */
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
      const trip = {
        task_ref: task,
        pickup_location_ref: await selectStop("pickup"),
        dropoff_location_ref: await selectStop("dropoff"),
        timing: { mode: "on_demand" as const },
        passenger_count: 1,
        luggage_count: 0,
        required_capabilities: [],
      };

      const answers: {
        decision: Decision;
        context: TrustedExecutionContext;
      }[] = [];
      let prepareExecutions = 0;
      const loss = { next: undefined as Loss | undefined, count: 0 };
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
      const session = async () => ({
        session: (await h.repository.findSessionById(sid))!,
      });
      const api = {
        getSession: session,
        issueCapability: async () => ({ token: "synthetic" }),
        getDialogueSnapshotRestoration: () =>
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
        persistDialogueSnapshot: (
          _sid: string,
          _token: string,
          c: {
            expectedSessionVersion: number;
            inputEpoch: number;
            mediaEpoch: number;
            turnId: string;
            content: unknown;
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
          if (toolCall.name === "prepare_booking") prepareExecutions++;
          if (toolCall.name !== "respond_to_confirmation")
            return deliver(toolCall, trustedContext, signal);
          answers.push({
            decision: toolCall.args.decision,
            context: structuredClone(trustedContext),
          });
          const lost = loss.next;
          loss.next = undefined;
          const result = lost?.includes("undelivered")
            ? undefined
            : await deliver(toolCall, trustedContext, signal);
          if (!lost) return result!;
          if (result) expect(result.outcome, JSON.stringify(result)).toBe("ok");
          loss.count++;
          if (!lost.startsWith("overtaken")) throw new Error("socket hang up");
          return new Promise<never>((_, reject) => {
            const abort = () => reject(signal!.reason as Error);
            if (signal!.aborted) abort();
            else signal!.addEventListener("abort", abort, { once: true });
          });
        },
      } as unknown as Api;

      const call = await startCall(api, {
        sessionId: sid,
        clock: realClock,
        synthesize: async () => speechWav(600),
      });
      call.model = "mute";
      const until = async (done: () => boolean, what: string) => {
        for (let i = 0; !done(); i++) {
          if (i > 200) throw new Error(`Timed out: ${what}`);
          await call.caller(100);
        }
      };
      // The first wire is the main dialogue, the others judge one answer each.
      const toolResults = (name: string) =>
        call.wires[0]!.sent.flatMap((frame) =>
          (
            (frame.toolResponse?.functionResponses ?? []) as {
              name: string;
              response: VoiceToolExecutionResult;
            }[]
          ).flatMap((r) => (r.name === name ? [r.response] : [])),
        );
      /** A tool call of the main model. */
      async function tool(name: string, args: object) {
        const count = toolResults(name).length;
        call.tool(name, args);
        await until(() => toolResults(name).length > count, name);
        return toolResults(name).at(-1)!;
      }
      async function readBack(proposal_ref: string) {
        const count = call.readbacks().length;
        call.tool("present_confirmation", { proposal_ref });
        await until(() => call.readbacks().length > count, "readback");
        expect(call.readbacks().at(-1)).toBe("completed");
        await call.caller(1_200);
      }
      let proposalRef = "";
      async function countProposals() {
        const { rows } = await h.read().query<{
          n: number;
        }>("SELECT count(*)::int AS n FROM voice.proposal WHERE voice_session_id=$1", [sid]);
        return rows[0]!.n;
      }
      async function prepareImmediateBooking(args: typeof trip) {
        const executionsBefore = prepareExecutions;
        const proposalsBefore = await countProposals();
        const first = await tool("prepare_booking", args);
        expect(first, JSON.stringify(first)).toMatchObject({
          tool: "prepare_booking",
          outcome: "needs_input",
          data: { reason: "timing_mode_mismatch" },
        });
        expect(first.data).not.toHaveProperty("proposal_ref");
        expect(prepareExecutions).toBe(executionsBefore);
        expect(await countProposals()).toBe(proposalsBefore);
        call.speak(400);
        await call.caller(500);
        const wire = await call.answer();
        if (wire) {
          wire.message(judged("unclear", proposalRef));
          wire.message(heard("現在出發", true));
          wire.message(turnComplete);
          await call.caller(200);
        }
        return tool("prepare_booking", args);
      }
      const prepared = await prepareImmediateBooking(trip);
      expect(prepared.outcome, JSON.stringify(prepared)).toBe("ok");
      expect(typeof prepared.data.proposal_ref).toBe("string");
      proposalRef = String(prepared.data.proposal_ref);
      await readBack(proposalRef);

      const f = {
        call,
        sid,
        callId,
        trip,
        proposalRef,
        answers,
        deliver,
        until,
        tool,
        prepareBooking: prepareImmediateBooking,
        readBack,
        /** Judged results as the main model received them. */
        told: () =>
          call.wires.flatMap((wire) =>
            wire.sent.flatMap((frame) => {
              const text = String(
                frame.clientContent?.turns?.[0]?.parts?.[0]?.text ?? "",
              );
              return text.startsWith("[CONFIRMATION_RESULT] ")
                ? [
                    JSON.parse(
                      text.slice("[CONFIRMATION_RESULT] ".length),
                    ) as VoiceToolExecutionResult,
                  ]
                : [];
            }),
          ),
        /** The caller speaks, and the provider judges it. */
        async say(
          decision: Decision | null,
          text: string,
          end: object = turnComplete,
          ref = proposalRef,
        ) {
          const wire = await call.answer();
          expect(wire, "isolated judgment").toBeDefined();
          if (decision) {
            wire!.message(judged(decision, ref));
            wire!.message(heard(text, true));
          }
          wire!.message(end);
        },
        /** The caller agrees, and that reply never arrives. */
        async agreeAndLose(next: Loss) {
          loss.next = next;
          await f.say("confirm", "好");
          await until(() => loss.count > 0, "lost reply");
          expect(answers).toHaveLength(1);
          expect(answers[0]).toMatchObject({
            decision: "confirm",
            context: { confirmationUtterance: expect.anything() },
          });
          // The model hears of a broken connection, not of a new onset.
          if (!next.startsWith("overtaken"))
            await until(() => f.told().length === 1, "unavailable");
        },
        /** Outside the product: a request of this call, without evidence. */
        async direct(decision: Decision, ref = proposalRef) {
          const executionRef = `direct_${randomUUID()}`;
          return deliver(
            {
              name: "respond_to_confirmation",
              args: { proposal_ref: ref, decision },
            },
            {
              ...answers[0]!.context,
              ...(await session().then(({ session: s }) => ({
                sessionVersion: s.sessionVersion,
                inputEpoch: s.inputEpoch,
              }))),
              executionRef,
              sourceUtteranceRefs: [],
              confirmationUtterance: undefined,
            },
          );
        },
        async order() {
          const { rows } = await h.read().query<{
            order_id: string;
            status: string;
          }>("SELECT order_id, status FROM ops.phase1_owned_orders WHERE call_id=$1", [callId]);
          expect(rows.length).toBeLessThan(2);
          return rows[0];
        },
        /** Everything about this trip, except the two rows that only follow
         * the dialogue. */
        async records() {
          const order = await f.order();
          const commands = await h.read().query<{
            command_id: string;
          }>("SELECT command_id FROM voice.command_receipt WHERE call_id=$1", [callId]);
          return rowsAbout(
            [
              sid,
              callId,
              ...(order ? [order.order_id] : []),
              ...commands.rows.map(({ command_id }) => command_id),
            ],
            ["voice.session", "voice.dialogue_snapshot"],
          );
        },
        close: () => call.close(),
      };
      return f;
    }
    type Started = Awaited<ReturnType<typeof start>>;
    const during = (run: (f: Started) => Promise<void>) => async () => {
      const f = await start();
      try {
        await run(f);
      } finally {
        f.close();
      }
    };

    /** One order, and one of each record that belongs to it. */
    async function expectStoredOnce(f: Started) {
      const order = await f.order();
      expect(order?.status).toBe("created");
      const records = await f.records();
      const count = (table: string) => records[table]?.length ?? 0;
      expect({
        orders: count("ops.phase1_owned_orders"),
        receipts: count("voice.command_receipt"),
        audits: count("voice.booking_audit_intent"),
        confirmations: count("voice.confirmation"),
        // A phone order is paid to the driver, so nothing is charged here.
        payments: count("billing.multi_taxi_passenger_payments"),
      }).toEqual({
        orders: 1,
        receipts: 1,
        audits: 1,
        confirmations: 1,
        payments: 0,
      });
      const work = (records["voice.work_item"] ?? []).map(
        (row) => (JSON.parse(row) as { work_type: string }).work_type,
      );
      expect(work.filter((type) => type.includes("dispatch"))).toHaveLength(1);
      expect(new Set(work).size).toBe(work.length);
      return { bookingRef: order!.order_id, records };
    }
    const receiptOf = (bookingRef: string) => ({
      tool: "respond_to_confirmation",
      outcome: "ok",
      data: {
        effect: "create_booking",
        booking_ref: bookingRef,
        receipt_status: "succeeded",
        receipt_instruction:
          expect.stringContaining("這筆叫車訂單先前已經成立"),
      },
    });
    /** Nothing the model got may suggest that there is no order. */
    function expectNoDenial(f: Started) {
      for (const result of f.told())
        expect(["CONFIRMATION_NOT_ARMED", "PROPOSAL_EXPIRED"]).not.toContain(
          result.error_code,
        );
      expect(
        f.call.spoken().filter((type) => /DISCARDED|LIMIT|HANDOFF/.test(type)),
      ).toEqual([]);
    }

    const SECOND: [string, Decision | null, string, object][] = [
      ["agrees", "confirm", "好", turnComplete],
      ["is unclear", "unclear", "嗯那個", turnComplete],
      ["agrees and the evidence is lost", "confirm", "好", { goAway: {} }],
      ["says no and the evidence is lost", "confirm", "不要", { goAway: {} }],
      ["is never judged", null, "", { goAway: {} }],
      ["says no", "reject", "不要", turnComplete],
      ["corrects something", "correct", "改去機場", turnComplete],
      ["talks too long to be judged", null, "too long", {}],
    ];
    describe.concurrent.each(["dropped", "overtaken"] as const)(
      "reply %s",
      (lost) => {
        it.each(SECOND)(
          "tells a caller who %s that the order exists, and changes no record",
          (_name, decision, text, end) =>
            during(async (f) => {
              await f.agreeAndLose(lost);
              const { bookingRef, records } = await expectStoredOnce(f);
              const heardBefore = f.told().length;

              if (text === "too long") await f.call.caller(9_000, 2_000);
              else await f.say(decision, text, end);
              await f.until(() => f.told().length > heardBefore, "receipt");
              await f.call.caller(500);

              const told = f.told().slice(heardBefore);
              expect(told).toHaveLength(1);
              expect(told[0], JSON.stringify(told[0])).toMatchObject(
                receiptOf(bookingRef),
              );
              const instruction = String(told[0]!.data.receipt_instruction);
              expect(instruction).toContain("prepare_booking_cancellation");
              expect(instruction).toContain("request_handoff");
              if (decision === "reject" || decision === "correct") {
                expect(instruction).toContain(
                  decision === "reject" ? "表示不要" : "表示要更正",
                );
                expect(told[0]!.suggested_next_actions).toEqual([
                  "prepare_booking_cancellation",
                  "prepare_booking_change",
                  "request_handoff",
                ]);
              } else expect(told[0]!.suggested_next_actions).toBeUndefined();
              expectNoDenial(f);
              expect(await f.records()).toEqual(records);
            })(),
        );
      },
    );

    describe.concurrent("after the order was stored", () => {
      it(
        "cancels only through the existing cancellation, once the caller agrees to it",
        during(async (f) => {
          await f.agreeAndLose("overtaken");
          const { bookingRef } = await expectStoredOnce(f);
          await f.say("reject", "不要");
          await f.until(() => f.told().length > 0, "receipt");
          expect((await f.order())?.status).toBe("created");

          const cancellation = await f.tool("prepare_booking_cancellation", {
            booking_ref: bookingRef,
          });
          expect(cancellation.outcome, JSON.stringify(cancellation)).toBe("ok");
          expect((await f.order())?.status).toBe("created");
          const ref = String(cancellation.data.proposal_ref);
          await f.readBack(ref);
          const told = f.told().length;
          await f.say("confirm", "好", turnComplete, ref);
          await f.until(() => f.told().length > told, "cancelled");
          expect(f.told().at(-1)).toMatchObject({
            outcome: "ok",
            data: { effect: "cancel_booking", booking_ref: bookingRef },
          });
          expect(await f.order()).toEqual({
            order_id: bookingRef,
            status: "cancelled",
          });
        }),
      );

      it(
        "asks the API before it says that nothing was confirmed, if the caller stays silent",
        during(async (f) => {
          await f.agreeAndLose("dropped");
          const { bookingRef, records } = await expectStoredOnce(f);
          await f.until(() => f.told().length > 1, "receipt");
          expect(f.told().at(-1)).toMatchObject(receiptOf(bookingRef));
          expectNoDenial(f);
          expect(await f.records()).toEqual(records);
        }),
      );

      it(
        "answers the main dialogue with the receipt, also when the first reply arrived",
        during(async (f) => {
          await f.say("confirm", "好");
          await f.until(() => f.told().length > 0, "accepted");
          expect(f.told()[0]!.data).not.toHaveProperty("receipt_instruction");
          const { bookingRef, records } = await expectStoredOnce(f);
          for (const decision of ["reject", "unclear", "confirm"] as const)
            expect(
              await f.tool("respond_to_confirmation", {
                proposal_ref: f.proposalRef,
                decision,
              }),
            ).toMatchObject(receiptOf(bookingRef));
          expect(await f.records()).toEqual(records);
        }),
      );

      it(
        "saves the order in the dialogue snapshot, so that a new connection does not offer it again",
        during(async (f) => {
          await f.agreeAndLose("dropped");
          const { bookingRef } = await expectStoredOnce(f);
          await f.say("reject", "不要");
          await f.until(() => f.told().length > 1, "receipt");
          const { snapshot } = await sessions.getDialogueSnapshotRestoration(
            f.sid,
          );
          expect(snapshot?.content).toMatchObject({
            tasks: [
              {
                taskRef: f.trip.task_ref,
                status: "succeeded",
                activeProposalRef: null,
                resourceRefs: [bookingRef],
              },
            ],
          });
        }),
      );

      it(
        "keeps the receipt after the proposal's lifetime, and only for its own call",
        during(async (f) => {
          await f.agreeAndLose("overtaken");
          const { bookingRef } = await expectStoredOnce(f);
          await h
            .read()
            .query(
              "UPDATE voice.proposal SET expires_at=now()-interval '1 second' WHERE proposal_ref=$1",
              [f.proposalRef],
            );
          const records = await f.records();
          const other = await start();
          try {
            other.answers.push(f.answers[0]!);
            const own = {
              ...f.answers[0]!.context,
              voiceSessionId: other.sid,
            };
            for (const decision of [
              "confirm",
              "unclear",
              "reject",
              "correct",
            ] as const) {
              expect(await f.direct(decision)).toMatchObject(
                decision === "reject" || decision === "correct"
                  ? {
                      outcome: "rejected",
                      error_code: "CONFIRMATION_NOT_ARMED",
                      error_message:
                        expect.stringContaining("already submitted"),
                    }
                  : {
                      outcome: "ok",
                      data: {
                        booking_ref: bookingRef,
                        receipt_status: "succeeded",
                      },
                    },
              );
              const foreign = await other.deliver(
                {
                  name: "respond_to_confirmation",
                  args: { proposal_ref: f.proposalRef, decision },
                },
                own,
              );
              expect(foreign).toMatchObject({
                outcome: "rejected",
                error_code: "RESOURCE_NOT_ACCESSIBLE",
                data: {},
              });
              expect(JSON.stringify(foreign)).not.toContain(bookingRef);
            }
          } finally {
            other.close();
          }
          expect(await f.records()).toEqual(records);
        }),
      );
    });

    describe.concurrent("a proposal that was never stored", () => {
      const expectNothing = async (f: Started) => {
        expect(await f.order()).toBeUndefined();
        const records = await f.records();
        expect(records["voice.command_receipt"]).toBeUndefined();
        expect(records["voice.work_item"]).toBeUndefined();
      };

      it(
        "still needs evidence: an unproven answer asks again, and one clear answer books once",
        during(async (f) => {
          await f.agreeAndLose("undelivered");
          await expectNothing(f);
          await f.say("confirm", "好", { goAway: {} });
          await f.until(
            () => f.call.spoken().includes("CONFIRMATION_ANSWER_DISCARDED"),
            "question",
          );
          await expectNothing(f);
          expect(await f.direct("confirm")).toMatchObject({
            outcome: "rejected",
            error_code: "CONFIRMATION_SOURCE_AMBIGUOUS",
          });
          await expectNothing(f);
          // The model repeats the question and the caller hears all of it.
          f.call.speak(400);
          await f.call.caller(1_500);
          const told = f.told().length;
          await f.say("confirm", "好");
          await f.until(() => f.told().length > told, "accepted");
          expect(f.told().at(-1)).toMatchObject({
            outcome: "ok",
            data: { effect: "create_booking", receipt_status: "succeeded" },
          });
          expect(f.told().at(-1)!.data).not.toHaveProperty(
            "receipt_instruction",
          );
          await expectStoredOnce(f);
        }),
      );

      it(
        "stays refused if the caller overtook an answer that never arrived",
        during(async (f) => {
          await f.agreeAndLose("overtaken undelivered");
          await f.say("confirm", "好");
          await f.until(() => f.told().length > 0, "refusal");
          expect(f.told()).toMatchObject([
            { outcome: "rejected", error_code: "PROPOSAL_EXPIRED" },
          ]);
          // Asked for a receipt, never for a confirmation.
          expect(f.answers.slice(1)).toMatchObject([
            { decision: "unclear", context: { sourceUtteranceRefs: [] } },
          ]);
          expect(f.answers[1]!.context.confirmationUtterance).toBeUndefined();
          await expectNothing(f);
        }),
      );

      it(
        "expired: no answer reads or creates anything",
        during(async (f) => {
          f.answers.push({
            decision: "unclear",
            context: {
              voiceSessionId: f.sid,
              routeProfileVersion: 1,
              controlOwner: "ai",
              leaseEpoch: 1,
              lastProcessedInputSequence: 1,
              providerCallId: "provider-call",
              providerResponseId: "response",
              providerConnectionGeneration: 1,
            } as TrustedExecutionContext,
          });
          await h
            .read()
            .query(
              "UPDATE voice.proposal SET expires_at=now()-interval '1 second' WHERE proposal_ref=$1",
              [f.proposalRef],
            );
          for (const decision of [
            "unclear",
            "reject",
            "correct",
            "confirm",
          ] as const)
            expect(await f.direct(decision)).toMatchObject({
              outcome: "rejected",
              error_code: "PROPOSAL_EXPIRED",
              data: {},
            });
          await expectNothing(f);
        }),
      );

      it(
        "does not lend its caller the receipt of another proposal, for the same trip or not",
        during(async (f) => {
          const other = {
            ...f.trip,
            task_ref: `trip_${randomUUID().slice(0, 8)}`,
          };
          const waiting = await f.prepareBooking(other);
          // An earlier preview of the trip that is stored next.
          const renewed = await f.prepareBooking({
            ...f.trip,
            luggage_count: 1,
          });
          expect(renewed.outcome, JSON.stringify(renewed)).toBe("ok");
          expect(typeof renewed.data.proposal_ref).toBe("string");
          const ref = String(renewed.data.proposal_ref);
          expect(renewed.data.operation_ref).toBeDefined();
          await f.readBack(ref);
          await f.say("confirm", "好", turnComplete, ref);
          await f.until(() => f.told().length > 0, "accepted");
          const order = (await f.order())!;
          for (const decision of ["unclear", "reject", "confirm"] as const) {
            const superseded = await f.direct(decision);
            expect(superseded.outcome).toBe("rejected");
            expect(JSON.stringify(superseded)).not.toContain(order.order_id);
          }
          if (waiting.outcome === "ok") {
            const unheard = await f.direct(
              "confirm",
              String(waiting.data.proposal_ref),
            );
            expect(unheard).toMatchObject({
              outcome: "rejected",
              error_code: "CONFIRMATION_NOT_ARMED",
              error_message: expect.stringContaining(
                "call present_confirmation",
              ),
            });
            expect(JSON.stringify(unheard)).not.toContain(order.order_id);
          }
          expect((await f.order())?.order_id).toBe(order.order_id);
        }),
      );
    });
  },
);
