/**
 * DEV-FIX-DE2148FBDF2213B8, for VOICE-CONFIRM-REPEAT-AFTER-COMMIT-20261224:
 * the caller waits for a human and agrees to a callback that replaces the
 * wait. Both are stored, and the reply is lost.
 *
 * Real PostgreSQL only (UV_BOOKING_TEST_DATABASE_URL, a PostGIS image). It
 * creates and drops a database of its own. The formal worker (bridge, route,
 * Gemini session, recovery, executor, readback player) talks to the formal
 * gateway, capability guard and services. Doubles: the provider socket,
 * Asterisk, the HTTP transport and the SMS provider. The clock is real, so
 * the calls run side by side.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type {
  VoiceDialogueSnapshotContent,
  VoiceToolExecutionResult,
} from "@drts/contracts";
import { verifyCallbackContact } from "../../unit/voice-r03-callback-recipient-20261210/verified-callback";
import {
  heard,
  judged,
  realClock,
  speechWav,
  startCall,
  turnComplete,
  type Api,
  type ToolRequest,
} from "../../unit/voice-silent-call-guard-20261224/harness";
import {
  createW7PgHarness,
  type W7PgHarness,
} from "./w7-handoff-recovery/harness";

type Result = VoiceToolExecutionResult;
type Data = Record<string, unknown>;
type Loss = "disconnected" | "dropped" | "overtaken" | "timed out";

describe.skipIf(!process.env.UV_BOOKING_TEST_DATABASE_URL)(
  "a callback replaced the wait and its reply was lost (real PostgreSQL)",
  { timeout: 60_000 },
  () => {
    let h: W7PgHarness;
    beforeAll(async () => {
      h = await createW7PgHarness(process.env.UV_BOOKING_TEST_DATABASE_URL!);
    }, 60_000);
    afterAll(() => h?.close(), 60_000);

    /** Every voice row of a call, except the two that follow the dialogue. */
    async function records(sid: string) {
      const tables = await h.pool.query<{ name: string }>(
        `SELECT table_name AS name FROM information_schema.columns
         WHERE table_schema='voice' AND column_name='voice_session_id'
           AND table_name NOT IN ('session', 'dialogue_snapshot')
         ORDER BY 1`,
      );
      const rows: Record<string, Data[]> = {};
      for (const { name } of tables.rows) {
        const found = await h.pool.query<{ row: Data }>(
          `SELECT to_jsonb(t) AS row FROM voice.${name} t
           WHERE voice_session_id::text=$1 ORDER BY to_jsonb(t)::text`,
          [sid],
        );
        if (found.rowCount) rows[name] = found.rows.map(({ row }) => row);
      }
      return rows;
    }

    /** The caller waits for a human, and has heard the summary of a callback. */
    async function waiting({ replaces = true } = {}) {
      const seeded = await h.seedSession();
      const sid = seeded.voiceSessionId;
      await h.contactService.initializeContacts({
        voiceSessionId: sid,
        callerPhone: seeded.callerPhone,
      });
      const state = {
        requests: [] as ToolRequest[],
        loss: undefined as Loss | undefined,
        /** False: the confirm never reaches the API. */
        delivered: true,
        storesAfter: 0,
        lost: 0,
        /** The rows right after the callback was stored. */
        stored: undefined as Awaited<ReturnType<typeof records>> | undefined,
        /** Something else happens to the session then. */
        afterwards: undefined as (() => Promise<unknown>) | undefined,
      };
      const session = async () => ({
        session: (await h.sessionRepo.findSessionById(sid))!,
      });
      const executeToolCall = async (
        toolCall: ToolRequest["toolCall"],
        trustedContext: ToolRequest["context"],
      ) =>
        h
          .createGatewayForSession(seeded, {
            leaseEpoch: trustedContext.leaseEpoch,
          })
          .executeToolCall({ toolCall, trustedContext });
      const api = {
        getSession: session,
        issueCapability: async () => ({ token: "synthetic" }),
        getDialogueSnapshotRestoration: () =>
          h.sessionService.getDialogueSnapshotRestoration(sid),
        resolveInput: async (
          _sid: string,
          _token: string,
          c: {
            expectedSessionVersion: number;
            inputEpoch: number;
            resolution: "relevant";
          },
        ) => ({
          session: await h.sessionService.resolveInput(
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
            content: VoiceDialogueSnapshotContent;
          },
        ) =>
          h.sessionService.persistDialogueSnapshot({
            voiceSessionId: sid,
            expectedLeaseEpoch: 1,
            expectedResourceScopeId: seeded.scopeId,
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
          armed: await h.confirmationService.markProposalReadbackCompleted({
            voiceSessionId: sid,
            confirmationId,
            ...playback,
          }),
        }),
        executeToolCall: async (
          _sid: string,
          _token: string,
          request: {
            toolCall: ToolRequest["toolCall"];
            trustedContext: ToolRequest["context"];
          },
          signal: AbortSignal,
        ) => {
          const { toolCall, trustedContext: context } = request;
          state.requests.push({ at: Date.now(), toolCall, context });
          const { loss } = state;
          if (!loss || toolCall.name !== "respond_to_confirmation")
            return executeToolCall(toolCall, context);
          state.loss = undefined;
          const store = async () => {
            if (!state.delivered) return;
            const result = await executeToolCall(toolCall, context);
            expect(result, JSON.stringify(result)).toMatchObject({
              outcome: "ok",
              data: { receipt_status: "succeeded" },
            });
            await state.afterwards?.();
            state.stored = await records(sid);
          };
          if (state.storesAfter) setTimeout(store, state.storesAfter);
          else await store();
          state.lost++;
          if (loss === "disconnected") line.main.close();
          if (loss === "dropped") throw new Error("socket hang up");
          return new Promise<never>((_, reject) => {
            const abort = () => reject(signal.reason as Error);
            if (signal.aborted) abort();
            else signal.addEventListener("abort", abort, { once: true });
          });
        },
      } as unknown as Api;

      const line = await startCall(api, {
        sessionId: sid,
        clock: realClock,
        synthesize: async () => speechWav(600),
      });
      line.model = "mute";
      const until = async (done: () => boolean, what: string) => {
        for (let i = 0; !done(); i++) {
          if (i > 200) throw new Error(`Timed out: ${what}`);
          await line.caller(100);
        }
      };
      const outputs = (name: string) =>
        line.wires.flatMap((wire) =>
          wire.sent.flatMap((frame) =>
            ((frame.toolResponse?.functionResponses ?? []) as Data[]).flatMap(
              (reply) =>
                reply.name === name ? [reply.response as Result] : [],
            ),
          ),
        );
      /** A tool call of the main model, and what it is told. */
      async function tool(name: string, args: object) {
        const count = outputs(name).length;
        line.tool(name, args);
        await until(() => outputs(name).length > count, name);
        return outputs(name)[count]!;
      }
      const contact_ref = await verifyCallbackContact((toolCall) =>
        executeToolCall(toolCall, h.makeTrustedContext(seeded)),
      );
      const queued = await tool("request_handoff", {
        initiated_by: "customer_request",
        reason_summary: "客服忙線中",
        customer_goal: "請專員協助",
      });
      expect(queued.outcome, JSON.stringify(queued)).toBe("ok");
      const queue = String(queued.data.handoff_ref);
      let proposal_ref = "";
      /** Prepares the callback, and has its summary read out. */
      async function prepare(replaces: boolean, more: object) {
        const prepared = await tool("prepare_callback", {
          contact_ref,
          pending_goal: "請專員回撥",
          ...(replaces ? { replace_handoff_ref: queue } : {}),
          ...more,
        });
        expect(prepared.outcome, JSON.stringify(prepared)).toBe("ok");
        proposal_ref = String(prepared.data.proposal_ref);
        const count = line.readbacks().length;
        line.tool("present_confirmation", { proposal_ref });
        await until(() => line.readbacks().length > count, "readback");
        expect(line.readbacks()[count]).toBe("completed");
        await line.caller(1_200);
        return prepared;
      }
      const prepared = await prepare(replaces, { callback_window: "今天稍後" });

      const f = {
        sid,
        seeded,
        state,
        line,
        tool,
        until,
        queue,
        operation: String(prepared.data.operation_ref),
        task: String(prepared.data.task_ref),
        session: async () => (await session()).session,
        records: () => records(sid),
        async say(decision: "confirm" | "unclear", text: string) {
          const wire = await line.answer();
          expect(wire, "isolated judgment").toBeDefined();
          wire!.message(judged(decision, proposal_ref));
          wire!.message(heard(text, true));
          wire!.message(turnComplete);
        },
        /** The first confirm never arrived. The caller picks another time. */
        async change() {
          expect(await f.status()).toMatchObject({
            data: { status: "collecting", resource_ref: null },
          });
          const { data } = await prepare(true, {
            callback_window: "明天上午",
            task_ref: f.task,
          });
          expect(data.operation_ref).toBe(f.operation);
        },
        /** The caller agrees, and the reply never arrives. */
        async agree(loss: Loss) {
          const count = state.lost;
          state.loss = loss;
          await f.say("confirm", "好");
          await until(() => state.lost > count, "lost reply");
          if (loss === "overtaken") await line.caller(300, 2_000);
          if (loss === "timed out") await line.caller(10_000);
          await line.caller(3_000);
          if (state.delivered)
            await until(() => state.stored !== undefined, "stored callback");
          else expect(state.stored).toBeUndefined();
        },
        /** Not by the callback. */
        async cancelWait() {
          const cancelled = await h.handoffService.cancelHandoff({
            voiceSessionId: sid,
            handoffRef: queue,
            expectedLeaseEpoch: 1,
          });
          expect(cancelled.ok).toBe(true);
          expect(await f.session()).toMatchObject({
            conversationMode: "active",
          });
        },
        async reconnect() {
          await until(() => !line.main.closed, "next connection");
          await line.connect();
          await until(() => f.restored().length > 0, "restored dialogue");
        },
        status: () =>
          tool("get_operation_status", { operation_ref: f.operation }),
        /** Tasks in the dialogue given to the new connection. */
        restored: () =>
          line.main.sent.flatMap((frame) => {
            const text = String(
              frame.clientContent?.turns?.[0]?.parts?.[0]?.text,
            );
            const json = text.split(
              "[APPLICATION_EVENT:dialogue_restored] ",
            )[1];
            return json ? (JSON.parse(json).tasks as Data[]) : [];
          }),
        /** Not the lookups of a stored receipt, which can store nothing. */
        confirms: () =>
          state.requests.filter(
            ({ toolCall }) =>
              toolCall.name === "respond_to_confirmation" &&
              toolCall.args.decision === "confirm",
          ),
        transfers: () =>
          state.requests.filter(
            ({ toolCall }) => toolCall.name === "request_handoff",
          ).length,
        /** The receipts that the model is told to tell the caller. */
        receipts: () =>
          line.main.sent.flatMap((frame) => {
            const text = String(
              frame.clientContent?.turns?.[0]?.parts?.[0]?.text,
            );
            const json = text.split("[CONFIRMATION_RESULT] ")[1];
            const result = json ? (JSON.parse(json) as Result) : undefined;
            return result?.outcome === "ok" ? [result.data] : [];
          }),
        snapshots: async () =>
          (
            await h.pool.query<{ n: number }>(
              "SELECT count(*)::int AS n FROM voice.dialogue_snapshot WHERE voice_session_id=$1",
              [sid],
            )
          ).rows[0]!.n,
        /** The AI dialogue is over, and recovery changed nothing. */
        async expectStopped(confirms = 1) {
          expect(line.main.closed).toBe(true);
          expect(line.route()?.isConnected() ?? false).toBe(false);
          expect(f.restored()).toEqual([]);
          expect(f.confirms()).toHaveLength(confirms);
          expect(await f.snapshots()).toBe(0);
          if (state.stored) expect(await f.records()).toEqual(state.stored);
        },
      };
      return f;
    }
    type Waiting = Awaited<ReturnType<typeof waiting>>;
    const during =
      (
        run: (f: Waiting) => Promise<void>,
        options?: Parameters<typeof waiting>[0],
      ) =>
      async () => {
        const f = await waiting(options);
        try {
          await run(f);
        } finally {
          f.line.close();
        }
      };

    /** One callback with one receipt, and the wait ended once, by it. */
    async function expectStoredOnce(f: Waiting) {
      const rows = await f.records();
      // Recovery only read them.
      expect(rows).toEqual(f.state.stored);
      expect(f.confirms()).toHaveLength(1);
      expect(
        f.state.requests.map(({ toolCall }) => toolCall.name),
      ).not.toContain("cancel_handoff");
      expect(rows.callback_task).toHaveLength(1);
      const callbackRef = String(rows.callback_task![0]!.task_id);
      expect(rows.handoff).toMatchObject([
        { handoff_id: f.queue, queue_status: "cancelled" },
      ]);
      expect(rows.intent).toMatchObject([
        {
          operation_ref: f.operation,
          effect: "schedule_callback",
          status: "committed",
          target_resource_ref: callbackRef,
        },
      ]);
      expect(rows.proposal).toMatchObject([
        {
          status: "consumed",
          operation_ref: f.operation,
          payload: { replaceHandoffRef: f.queue },
        },
      ]);
      expect(rows.confirmation).toMatchObject([{ state: "consumed" }]);
      expect(await f.session()).toMatchObject({
        conversationMode: "active",
        dialogState: "collecting",
        controlOwner: "ai",
        leaseEpoch: 1,
      });
      return callbackRef;
    }
    const restoredCallback = (f: Waiting, resource_ref: string) => ({
      task_ref: f.task,
      kind: "callback",
      operation_ref: f.operation,
      status: "succeeded",
      resource_ref,
      revalidation_required: false,
      receipt_instruction: expect.stringContaining("這筆專人回電已經登記"),
    });

    describe.concurrent("the dialogue goes on", () => {
      it.each([0, 700, 3_000, 7_000])(
        "on a new connection, if the callback is stored after %i ms",
        (storesAfter) =>
          during(async (f) => {
            f.state.storesAfter = storesAfter;
            await f.agree("disconnected");
            await f.reconnect();
            const callbackRef = await expectStoredOnce(f);
            expect(f.restored()).toEqual([restoredCallback(f, callbackRef)]);
            expect(f.line.spoken()).toContain("CONNECTION_RESTORED");
            expect(await f.snapshots()).toBe(1);
            // The caller can ask for a human again. That is a new wait.
            const again = await f.tool("request_handoff", {
              initiated_by: "customer_request",
              reason_summary: "改等專員",
              customer_goal: "請專員協助",
            });
            expect(again, JSON.stringify(again)).toMatchObject({
              outcome: "ok",
              data: { conversation_mode: "handoff_wait" },
            });
            expect(again.data.handoff_ref).not.toBe(f.queue);
            expect((await f.records()).callback_task).toHaveLength(1);
          })(),
      );

      // The caller says nothing more, and neither does the model by itself.
      it.each([
        ["dropped", 0],
        ["dropped", 2_000],
        ["dropped", 6_000],
        ["overtaken", 0],
        ["overtaken", 2_000],
        ["timed out", 0],
        ["timed out", 13_000],
      ] as const)(
        "on the same connection, if the reply was %s and stored after %i ms",
        (loss, storesAfter) =>
          during(async (f) => {
            f.line.model = "speaks";
            f.state.storesAfter = storesAfter;
            const { now } = f.line;
            await f.agree(loss);
            const stored = Date.now();
            await f.until(() => f.receipts().length > 0, "receipt");
            expect(Date.now() - stored).toBeLessThan(4_000);
            const callbackRef = await expectStoredOnce(f);
            expect(f.receipts()).toMatchObject([
              {
                callback_ref: callbackRef,
                operation_ref: f.operation,
                replaced_handoff_ref: f.queue,
                receipt_status: "succeeded",
                receipt_instruction:
                  expect.stringContaining("這筆專人回電已經登記"),
              },
            ]);
            expect(await f.snapshots()).toBe(1);
            await f.line.caller(2_000);
            // Ten seconds for a reply that does not come, then the model.
            expect(f.line.silences(now)[0]).toBeLessThan(12_000);
            expect(await f.status()).toMatchObject({
              outcome: "ok",
              data: { status: "succeeded", resource_ref: callbackRef },
            });
            expect(f.receipts()).toHaveLength(1);
            f.line.main.close();
            await f.reconnect();
            expect(f.restored()).toEqual([restoredCallback(f, callbackRef)]);
            expect(f.transfers()).toBe(1);
            await expectStoredOnce(f);
          })(),
      );

      it(
        "if the caller says 好 again while the callback is being stored",
        during(async (f) => {
          f.state.storesAfter = 7_000;
          f.state.loss = "dropped";
          await f.say("confirm", "好");
          await f.until(() => f.state.lost > 0, "lost reply");
          await f.line.caller(1_500);
          await f.say("confirm", "好");
          await f.line.caller(1_000);
          expect(f.state.stored).toBeUndefined();
          await f.until(() => f.receipts().length > 0, "receipt");
          const callbackRef = await expectStoredOnce(f);
          expect(f.receipts()).toMatchObject([{ callback_ref: callbackRef }]);
          expect(await f.status()).toMatchObject({ outcome: "ok" });
        }),
      );
    });

    describe.concurrent(
      "the caller changes a callback that was not stored",
      () => {
        it(
          "and the dialogue goes on with the last preview",
          during(async (f) => {
            f.state.delivered = false;
            await f.agree("dropped");
            f.state.delivered = true;
            await f.change();
            await f.agree("dropped");
            const rows = await f.records();
            expect(rows).toEqual(f.state.stored);
            expect(rows.callback_task).toHaveLength(1);
            expect(rows.handoff).toMatchObject([{ queue_status: "cancelled" }]);
            expect(await f.status()).toMatchObject({
              data: {
                status: "succeeded",
                resource_ref: rows.callback_task![0]!.task_id,
              },
            });
            expect(f.confirms()).toHaveLength(2);
          }),
        );

        it(
          "and the AI asks for a human if something else then ends the wait",
          during(async (f) => {
            f.state.delivered = false;
            await f.agree("dropped");
            await f.change();
            await f.cancelWait();
            const { length } = f.state.requests;
            f.line.tool("get_operation_status", { operation_ref: f.operation });
            await f.until(() => f.transfers() > 1, "another transfer");
            await f.line.caller(1_000);
            await f.expectStopped();
            // The lost confirm belongs to a preview that no longer counts.
            expect(
              f.state.requests.slice(length).map((r) => r.toolCall.name),
            ).toEqual(["request_handoff"]);
            const rows = await f.records();
            expect(rows.callback_task).toBeUndefined();
            expect(rows.handoff).toHaveLength(2);
            expect(await f.session()).toMatchObject({
              conversationMode: "handoff_wait",
            });
          }),
        );
      },
    );

    describe.concurrent("the AI does not go on", () => {
      it(
        "if the callback was not stored",
        during(async (f) => {
          f.state.delivered = false;
          await f.agree("disconnected");
          await f.line.caller(9_000);
          await f.expectStopped();
          expect(f.transfers()).toBe(1);
          const rows = await f.records();
          expect(rows.callback_task).toBeUndefined();
          expect(rows.handoff).toMatchObject([{ state: "queued" }]);
        }),
      );

      it(
        "if the callback did not replace the wait",
        during(
          async (f) => {
            await f.agree("disconnected");
            await f.expectStopped();
            const rows = await f.records();
            expect(rows.callback_task).toHaveLength(1);
            expect(rows.handoff).toMatchObject([{ state: "queued" }]);
          },
          { replaces: false },
        ),
      );

      it(
        "if something else then ended the wait beside that callback",
        during(
          async (f) => {
            f.state.afterwards = f.cancelWait;
            await f.agree("disconnected");
            await f.expectStopped();
          },
          { replaces: false },
        ),
      );

      it(
        "if the caller already waits in another queue",
        during(async (f) => {
          f.state.afterwards = async () => {
            const next = await h
              .createGatewayForSession(f.seeded)
              .executeToolCall({
                toolCall: {
                  name: "request_handoff",
                  args: {
                    initiated_by: "customer_request",
                    reason_summary: "改等專員",
                    customer_goal: "請專員協助",
                  },
                },
                trustedContext: h.makeTrustedContext(f.seeded),
              });
            expect(next.outcome, JSON.stringify(next)).toBe("ok");
          };
          await f.agree("disconnected");
          await f.expectStopped();
          expect((await f.records()).handoff).toHaveLength(2);
        }),
      );

      it.each(["disconnected", "dropped"] as const)(
        "if a human then took the call (%s)",
        (loss) =>
          during(async (f) => {
            f.state.afterwards = async () => {
              const requested = await h
                .createGatewayForSession(f.seeded)
                .executeToolCall({
                  toolCall: {
                    name: "request_handoff",
                    args: {
                      initiated_by: "customer_request",
                      reason_summary: "改等專員",
                      customer_goal: "請專員協助",
                    },
                  },
                  trustedContext: h.makeTrustedContext(f.seeded),
                });
              await h.handoffService.beginTakeover({
                voiceSessionId: f.sid,
                handoffRef: String(requested.data.handoff_ref),
                agentId: "agent-w7-01",
                expectedLeaseEpoch: 1,
              });
            };
            await f.agree(loss);
            expect(await f.session()).toMatchObject({ leaseEpoch: 2 });
            await f.expectStopped();
            expect(f.transfers()).toBe(1);
          })(),
      );

      it(
        "if another worker holds the lease",
        during(async (f) => {
          f.state.afterwards = () =>
            h.pool.query(
              "UPDATE voice.session SET lease_epoch=2, session_version=session_version+1 WHERE voice_session_id=$1",
              [f.sid],
            );
          await f.agree("disconnected");
          await f.expectStopped();
        }),
      );
    });

    // The receipt of an operation therefore belongs to the last preview that
    // the worker knows, and to the queue named in it.
    it.each([
      ["another preview of a stored callback", true],
      ["another preview that does not replace the wait", false],
    ])("the API refuses %s", async (_, stored) => {
      const f = await waiting();
      try {
        f.state.delivered = stored;
        await f.agree("dropped");
        const { proposal } = await f.records();
        const { contactRef } = proposal![0]!.payload as Data;
        const again = await h
          .createGatewayForSession(f.seeded)
          .executeToolCall({
            toolCall: {
              name: "prepare_callback",
              args: {
                contact_ref: String(contactRef),
                callback_window: "明天上午",
                pending_goal: "請專員回撥",
                task_ref: f.task,
                ...(stored ? { replace_handoff_ref: f.queue } : {}),
              },
            },
            trustedContext: h.makeTrustedContext(f.seeded, {
              executionRef: `exec-${randomUUID()}`,
            }),
          });
        expect(again.outcome, JSON.stringify(again)).toBe("rejected");
        expect((await f.records()).proposal).toEqual(proposal);
      } finally {
        f.line.close();
      }
    });
  },
);
