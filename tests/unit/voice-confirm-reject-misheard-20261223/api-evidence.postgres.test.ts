/** Formal worker -> formal API service -> PostgreSQL, through the same Gemini
 * session, route and executor as a call. Needs UV_BOOKING_TEST_DATABASE_URL.
 * It creates and drops a database of its own. Doubles: the provider socket,
 * the PBX leg, the HTTP/capability transport, SMS delivery and its code check. */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  voiceToolExecutionRequestSchema,
  type TrustedExecutionContext,
  type VoiceAgentToolCall,
  type VoiceCapabilityTokenClaims,
  type VoiceToolExecutionResult,
} from "@drts/contracts";
import type { DatabaseService } from "../../../apps/api/src/common/db";
import { VoiceBookingRepository } from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import { VoiceCallbackService } from "../../../apps/api/src/modules/voice-booking/voice-callback.service";
import { VoiceConfirmationService } from "../../../apps/api/src/modules/voice-booking/voice-confirmation.service";
import { VoiceContactService } from "../../../apps/api/src/modules/voice-booking/voice-contact.service";
import { VoiceDomainToolPorts } from "../../../apps/api/src/modules/voice-booking/voice-domain-tool-ports";
import { VoiceHandoffToolPorts } from "../../../apps/api/src/modules/voice-booking/voice-handoff-tool-ports";
import { VoiceRetentionService } from "../../../apps/api/src/modules/voice-booking/voice-retention.service";
import { VoiceSessionRepository } from "../../../apps/api/src/modules/voice-booking/voice-session.repository";
import { VoiceSessionService } from "../../../apps/api/src/modules/voice-booking/voice-session.service";
import {
  callbackOtpProvider,
  verifyCallbackContact,
} from "../voice-r03-callback-recipient-20261210/verified-callback";
import {
  callerFrame,
  callerFrames,
  echoLine,
  echoTail,
  frameLevels,
  heard,
  judged,
  judgedAudio,
  promptFrames,
  spokenFrames,
  spokenPrompt,
  startCall,
  turnComplete,
  type Api,
  type Call,
  type CallOptions,
} from "./harness";

const require = createRequire(
  new URL("../../../apps/api/package.json", import.meta.url),
);
const { Pool } = require("pg") as typeof import("pg");
const connectionString = process.env.UV_BOOKING_TEST_DATABASE_URL;
const migration = (name: string) =>
  readFileSync(
    new URL(`../../../infra/migrations/${name}`, import.meta.url),
    "utf8",
  );
// As in r03-confirm-utterance-evidence.integration.test.ts.
const MIGRATIONS = [
  "V0014__feature_flags.sql",
  "V0031__feature_flags_tenant_override_constraint_fix.sql",
  "V0086__voice_persistence_domain_schema.sql",
  "V0087__dispatch_resource_reservations.sql",
  "V0088__voice_runtime_identity_linkage.sql",
  "V0089__owned_order_aggregate_version.sql",
  "V0090__dispatch_assignment_reservation_fence.sql",
  "V0091__dispatch_reservation_commit_invariant.sql",
  "V0092__voice_booking_command_proof.sql",
  "V0093__voice_retention_and_legal_hold.sql",
  "V0106__voice_dialogue_snapshot.sql",
  "V0120__voice_callback_attempt_details.sql",
  "V0121__voice_callback_create_receipt.sql",
  "V0122__voice_contact_role_revision.sql",
  "V0125__voice_recording_continuation_event.sql",
  "V0146__voice_pbx_admission_stop.sql",
  "V0147__voice_continuous_llm_multi_task.sql",
] as const;

const REASK = "CONFIRMATION_ANSWER_DISCARDED";
const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));
type Context = TrustedExecutionContext;
type Evidence = NonNullable<Context["confirmationUtterance"]>;

describe.skipIf(!connectionString)(
  "confirmation evidence from the formal worker (real PostgreSQL)",
  { timeout: 30_000 },
  () => {
    const databaseName = `voice_misheard_${randomUUID().replaceAll("-", "")}`;
    const originalEnv = { ...process.env };
    const admin = new Pool({ connectionString });
    let pool: InstanceType<typeof Pool>;
    let created = false;
    const database = {
      isEnabled: () => true,
      query: (sql: string, values?: unknown[]) => pool.query(sql, values),
      connect: () => pool.connect(),
    } as unknown as DatabaseService;
    const repository = new VoiceBookingRepository(database);
    const sessionRepository = new VoiceSessionRepository(database);
    const retention = new VoiceRetentionService();
    const contacts = new VoiceContactService(sessionRepository, retention);
    const confirmation = new VoiceConfirmationService(
      repository,
      {} as never,
      {} as never,
    );
    const ports = new VoiceDomainToolPorts(
      new VoiceHandoffToolPorts(repository, {} as never),
      undefined,
      undefined,
      {
        sessions: new VoiceSessionService(
          sessionRepository,
          undefined,
          undefined,
          retention,
        ),
        sessionRepository,
        repository,
        contacts,
        confirmation,
        drafts: {} as never,
        credential: "external-worker",
      },
      undefined,
      undefined,
      {
        callbacks: new VoiceCallbackService(
          sessionRepository,
          database,
          contacts,
        ),
        otp: callbackOtpProvider() as never,
      },
    );

    beforeAll(async () => {
      process.env.VOICE_DIALOGUE_SNAPSHOT_KEY_VERSION = "v1";
      process.env.VOICE_DIALOGUE_SNAPSHOT_ENCRYPTION_KEY = Buffer.alloc(
        32,
        9,
      ).toString("base64");
      await admin.query(`CREATE DATABASE ${databaseName}`);
      created = true;
      const url = new URL(connectionString!);
      url.pathname = `/${databaseName}`;
      pool = new Pool({
        connectionString: url.toString(),
        statement_timeout: 5_000,
        query_timeout: 8_000,
      });
      await pool.query(`CREATE SCHEMA ops; CREATE SCHEMA crm; CREATE SCHEMA admin;
        CREATE FUNCTION admin.touch_updated_at() RETURNS trigger LANGUAGE plpgsql AS
        $$ BEGIN NEW.updated_at = now(); RETURN NEW; END $$;`);
      await pool.query(migration("V0011__phase1_runtime_snapshots.sql"));
      const runtime = migration(
        "V0056__multi_taxi_runtime_compliance_closure.sql",
      );
      await pool.query(
        runtime.slice(
          runtime.indexOf("ALTER TABLE ops.phase1_owned_orders"),
          runtime.indexOf("CREATE INDEX"),
        ),
      );
      for (const name of MIGRATIONS) await pool.query(migration(name));
      await pool.query(
        "UPDATE admin.feature_flags SET enabled = false WHERE flag_key = 'voice.admissionStopped'",
      );
    }, 60_000);

    let call: Call | undefined;
    afterEach(() => {
      call?.close();
      call = undefined;
    });
    afterAll(async () => {
      process.env = originalEnv;
      if (pool) await pool.end();
      if (created) await admin.query(`DROP DATABASE IF EXISTS ${databaseName}`);
      await admin.end();
    }, 30_000);

    /** A call whose only pending request is a verified callback. */
    async function start(options: CallOptions = {}) {
      const sid = randomUUID();
      const resourceScopeId = randomUUID();
      const callId = randomUUID();
      const lineId = randomUUID();
      const profileId = randomUUID();
      const brandId = `misheard-${resourceScopeId}`;
      const callerPhone = "0912345678";
      await pool.query(
        "INSERT INTO crm.phase1_call_sessions VALUES ($1,'active',now(),now(),$2::jsonb)",
        [callId, JSON.stringify({ callId, callerPhone })],
      );
      await pool.query(
        "INSERT INTO voice.resource_scope (scope_id,brand_id,granted_by,runtime_mapping) VALUES ($1,$2,'test','{}')",
        [resourceScopeId, brandId],
      );
      await pool.query(
        "INSERT INTO voice.line_binding (line_binding_id,provider_account_id,dnis,brand_id,operating_profile_id) VALUES ($1,'test',$2,$3,'test')",
        [lineId, callId, brandId],
      );
      await pool.query(
        "INSERT INTO voice.route_profile (profile_id,version,models,languages) VALUES ($1,1,'{}','[]')",
        [profileId],
      );
      await pool.query(
        `INSERT INTO voice.session (voice_session_id,call_id,provider_account_id,provider_call_id,resource_scope_id,line_binding_id,route_profile_id,route_profile_version,dialog_state,media_state,lease_epoch,input_epoch)
         VALUES ($1,$2,'test',$2,$3,$4,$5,1,'collecting','active',1,0)`,
        [sid, callId, resourceScopeId, lineId, profileId],
      );
      const claims: VoiceCapabilityTokenClaims = {
        iss: "drts_voice_capability_issuer",
        aud: "voice-tool-gateway",
        exp: Math.floor(Date.now() / 1000) + 300,
        servicePrincipalId: "external-worker",
        voiceSessionId: sid,
        resourceScopeId,
        routeProfileVersion: 1,
        leaseEpoch: 1,
        scopes: ["session_execute"],
      };
      const execute = (
        toolCall: VoiceAgentToolCall,
        trustedContext: Context,
        signal = AbortSignal.timeout(10_000),
      ) =>
        ports.executeToolCall(toolCall, {
          claims,
          trustedContext,
          signal,
          authorizedOrderIds: [],
          verifiedCallScope: {
            lineBindingId: lineId,
            resourceScope: { brandId, runtimeMapping: {} },
          },
        });
      await contacts.initializeContacts({ voiceSessionId: sid, callerPhone });
      const prepare = async (toolCall: VoiceAgentToolCall) => {
        const session = (await repository.findSessionById(sid))!;
        return execute(toolCall, {
          voiceSessionId: sid,
          resourceScopeId,
          routeProfileVersion: 1,
          leaseEpoch: 1,
          sessionVersion: session.sessionVersion,
          controlOwner: "ai",
          inputEpoch: session.inputEpoch,
          lastProcessedInputSequence: 0,
          providerCallId: session.providerCallId,
          providerResponseId: randomUUID(),
          providerConnectionGeneration: 1,
          executionRef: randomUUID(),
          sourceUtteranceRefs: [randomUUID()],
        });
      };
      const contact_ref = await verifyCallbackContact(prepare);
      const prepared = await prepare({
        name: "prepare_callback",
        args: {
          contact_ref,
          callback_window: "今天稍後",
          pending_goal: "確認接送地址",
        },
      });
      expect(prepared.outcome).toBe("ok");
      const proposalRef = String(prepared.data.proposal_ref);

      const contexts: Context[] = [];
      const results: VoiceToolExecutionResult[] = [];
      const hook: { tamper?: (context: Context) => void } = {};
      const api: Api = {
        getSession: async () =>
          ({ session: (await repository.findSessionById(sid))! }) as never,
        issueCapability: async () => ({
          token: "external-worker-capability",
          tokenType: "Bearer",
          expiresIn: 300,
          claims,
        }),
        executeToolCall: async (_sid, _token, raw, signal) => {
          const request = voiceToolExecutionRequestSchema.parse(raw);
          const answer = request.toolCall.name === "respond_to_confirmation";
          if (answer) {
            contexts.push(structuredClone(request.trustedContext));
            hook.tamper?.(request.trustedContext);
          }
          const result = await execute(
            request.toolCall,
            request.trustedContext,
            signal,
          );
          if (answer) results.push(result);
          return result;
        },
        markConfirmationReadbackCompleted: async (_sid, _token, id, meta) => ({
          confirmationId: id,
          ...meta,
          armed: await confirmation.markProposalReadbackCompleted({
            voiceSessionId: sid,
            confirmationId: id,
            ...meta,
          }),
        }),
      };
      const current = (call = startCall(api, {
        // 600 ms of summary. The clock is real here.
        prompt: promptFrames(30),
        ...options,
        sessionId: sid,
        proposalRef,
      }));
      await current.present();
      const row = (await repository.findActiveSessionConfirmation(sid))!;
      expect(row.state).toBe("awaiting_answer");

      return {
        call: current,
        proposalRef,
        /** The main model asks again and the caller hears all of it. */
        async repeatQuestion() {
          current.speak(200);
          await wait(1_000);
        },
        contexts,
        results,
        hook,
        confirmationId: row.confirmationId,
        async answer(
          decision: "confirm" | "reject" | "correct" | "unclear",
          text: string | ((sent: number[]) => string),
          levels = [150, 300, ...Array(14).fill(2_000)],
        ) {
          const count = results.length;
          const prompts = current.spoken().length;
          current.inbound(callerFrames(levels));
          current.silence();
          const wire = await current.judge();
          const said =
            typeof text === "string"
              ? text
              : text(frameLevels(judgedAudio(wire)));
          wire.message(judged(decision, proposalRef));
          wire.message(turnComplete);
          wire.message(heard(said, true));
          await expect
            .poll(() => results.length, { timeout: 5_000 })
            .toBe(count + 1);
          await expect
            .poll(() => current.spoken().length, { timeout: 5_000 })
            .toBeGreaterThan(prompts);
          return results.at(-1)!;
        },
        async stored() {
          const [callbacks, confirmations] = await Promise.all([
            pool.query(
              "SELECT count(*)::int AS n FROM voice.callback_task WHERE voice_session_id=$1",
              [sid],
            ),
            pool.query(
              "SELECT count(*)::int AS n FROM voice.confirmation WHERE voice_session_id=$1 AND state='consumed'",
              [sid],
            ),
          ]);
          return {
            effects: callbacks.rows[0].n as number,
            consumed: confirmations.rows[0].n as number,
            proposal: (await repository.findProposalByRef(proposalRef))?.status,
          };
        },
      };
    }

    const untouched = {
      effects: 0,
      consumed: 0,
      proposal: "awaiting_confirmation",
    };
    const confirmed = { effects: 1, consumed: 1, proposal: "consumed" };

    it("accepts a real answer after the summary although the provider ends its turn first, exactly once", async () => {
      const f = await start();
      const result = await f.answer("confirm", "好，照這樣");
      const context = f.contexts[0]!;
      expect({
        error: result.error_code,
        refs: context.sourceUtteranceRefs.length,
        evidence: !!context.confirmationUtterance,
      }).toEqual({ error: undefined, refs: 1, evidence: true });
      expect(result.outcome).toBe("ok");
      expect(context.confirmationUtterance).toMatchObject({
        confirmationId: f.confirmationId,
        callerLegId: context.voiceSessionId,
        providerCallId: context.providerCallId,
        providerResponseId: context.providerResponseId,
        sourceUtteranceRef: context.sourceUtteranceRefs[0],
        startedAfterPlaybackSeq: 1,
        echoFiltered: true,
      });
      expect(f.call.spoken()).toEqual(["CONFIRMATION_RESULT"]);
      expect(await f.stored()).toEqual(confirmed);
      f.call.inbound(callerFrames(Array(14).fill(2_000)));
      f.call.silence();
      expect(f.call.wires.filter((wire) => !wire.closed)).toHaveLength(1);
      expect(await f.stored()).toEqual(confirmed);
    });

    it.each(["不要，先不用", "不要", "不用", "先不要", "取消", "不對"])(
      "stores no confirmation when the model misjudges 「%s」 as consent",
      async (text) => {
        const f = await start();
        const result = await f.answer("confirm", text);
        expect(result).toMatchObject({
          outcome: "ok",
          data: { decision_status: "unclear" },
        });
        expect(f.call.spoken()).toEqual([REASK]);
        expect(await f.stored()).toEqual(untouched);
        // The caller is asked again, and only the second answer counts.
        expect((await f.answer("reject", "不要")).outcome).toBe("ok");
        const stored = await f.stored();
        expect(stored).toMatchObject({ effects: 0, consumed: 0 });
        expect(stored.proposal).not.toBe("awaiting_confirmation");
      },
    );

    // Review of e78083b0a: 3 % and 5 % stored a callback here. The clock is
    // real, so the later answer really comes 1 s after the summary.
    describe.each([0.03, 0.05, 0.1])(
      "on a line that returns %f of the summary",
      (gain) => {
        const prompt = promptFrames(100);
        const quietOnset = [
          ...[110, 180, 260, 310, 240, 120, 20, 10, 15, 900, 1_500, 1_200],
          ...Array(8).fill(1_000),
        ];
        const echoing = () =>
          start({
            prompt,
            line: echoLine(prompt, gain),
            beforeArm: () => wait(2_000).then(() => undefined),
          });
        it.each([
          ["right after it", 0],
          ["1 s later", 1_000],
        ])(
          "stores nothing when a quiet 不 opens 不對 %s",
          async (_when, delay) => {
            const f = await echoing();
            f.call.inbound(echoTail(prompt, gain));
            f.call.silence(delay / 20);
            await wait(delay);
            // The transcription double hears 不 only if it was sent.
            const result = await f.answer(
              "confirm",
              (sent) => (sent.length === quietOnset.length ? "不對" : "對"),
              quietOnset,
            );
            expect(result).toMatchObject({
              outcome: "ok",
              data: { decision_status: "unclear" },
            });
            expect(f.contexts[0]!.confirmationUtterance).toBeUndefined();
            expect(f.call.spoken()).toEqual([REASK]);
            expect(await f.stored()).toEqual(untouched);
          },
        );
        it("still accepts a quiet but clear consent 1 s later", async () => {
          const f = await echoing();
          f.call.inbound(echoTail(prompt, gain));
          f.call.silence(50);
          await wait(1_000);
          expect((await f.answer("confirm", "好")).outcome).toBe("ok");
          expect(await f.stored()).toEqual(confirmed);
        });
      },
    );

    it("confirms after an unclear answer once the caller agrees", async () => {
      const f = await start();
      await f.answer("confirm", "要");
      expect(await f.stored()).toEqual(untouched);
      await f.repeatQuestion();
      expect((await f.answer("confirm", "好")).outcome).toBe("ok");
      expect(await f.stored()).toEqual(confirmed);
    });

    // Review of a0129f5b5: each of these stored a callback.
    describe("a refusal without a result, then 「好，謝謝」", () => {
      type Started = Awaited<ReturnType<typeof start>>;
      const refuse = ({ call }: Started, rms = 2_000, packets = 20) => {
        call.inbound(callerFrames(Array(packets).fill(rms)));
        call.silence();
      };
      it.each<[string, number, (f: Started) => Promise<void> | void]>([
        ["is still being judged", 400, (f) => refuse(f)],
        ["is still being judged", 1_500, (f) => refuse(f)],
        [
          "was lowered to unclear",
          400,
          async (f) => {
            refuse(f);
            const wire = await f.call.judge();
            wire.message(judged("confirm", f.proposalRef));
            wire.message(heard("不要，先不用", true));
            wire.message(turnComplete);
            await expect.poll(() => f.call.spoken()).toEqual([REASK]);
          },
        ],
        ["stayed at 250 RMS", 400, (f) => refuse(f, 250, 12)],
        ["stayed at 250 RMS", 1_500, (f) => refuse(f, 250, 12)],
        ["took longer than 8 s", 400, (f) => refuse(f, 2_000, 450)],
        [
          "lost its judgment",
          400,
          async (f) => {
            refuse(f);
            const wire = await f.call.judge();
            wire.message(heard("不要", true));
            wire.close();
          },
        ],
      ])(
        "stores nothing if it %s, %i ms later, until the question was repeated",
        async (_state, gap, act) => {
          const f = await start();
          await act(f);
          await wait(gap);
          expect(await f.answer("confirm", "好，謝謝")).toMatchObject({
            outcome: "ok",
            data: { decision_status: "unclear" },
          });
          expect(f.contexts.some((c) => c.confirmationUtterance)).toBe(false);
          expect(f.call.spoken().at(-1)).toBe(REASK);
          expect(await f.stored()).toEqual(untouched);

          await f.repeatQuestion();
          expect((await f.answer("confirm", "好，謝謝")).outcome).toBe("ok");
          expect(await f.stored()).toEqual(confirmed);
        },
      );

      // Review of 111728229: 300 ms of quiet recorded speech resembled the
      // summary by chance, was dropped as our echo, and 好 stored a callback.
      it.each([
        ["r05-barge-in", 150, "b04-cancel", 0],
        ["b02-reservation", 100, "h05-withdraw-handoff", 515],
      ] as const)(
        "stores nothing if our waveform check takes it for a copy: %s (%i packets), %s from packet %i",
        async (summary, max, speech, from) => {
          const prompt = spokenPrompt(summary, max);
          const f = await start({
            prompt,
            beforeArm: () => wait(prompt.length * 20).then(() => undefined),
          });
          await wait(200);
          for (const frame of spokenFrames(speech, from, 15, 250)) {
            f.call.inbound([frame]);
            await wait(18);
          }
          f.call.silence(20);
          await wait(400);
          expect(await f.answer("confirm", "好，謝謝")).toMatchObject({
            outcome: "ok",
            data: { decision_status: "unclear" },
          });
          expect(f.contexts.some((c) => c.confirmationUtterance)).toBe(false);
          expect(f.call.spoken()).toEqual([REASK]);
          expect(await f.stored()).toEqual(untouched);

          await f.repeatQuestion();
          expect((await f.answer("confirm", "好，謝謝")).outcome).toBe("ok");
          expect(await f.stored()).toEqual(confirmed);
        },
      );
    });

    it("accepts the first consent although the line was noisy before the summary started", async () => {
      const prompt = promptFrames(50);
      const noise = (count: number) =>
        Array.from({ length: count }, () => callerFrame(90, 611));
      const f = await start({
        prompt,
        async playAudio(_input, _signal, onTransmitted) {
          call!.inbound(noise(15));
          for (const frame of prompt) onTransmitted?.(frame);
          call!.inbound(noise(prompt.length));
          await wait(prompt.length * 20);
          return true;
        },
      });
      f.call.inbound(noise(10));
      const loud = Array(14).fill(2_000);
      expect((await f.answer("confirm", "好", loud)).outcome).toBe("ok");
      expect(await f.stored()).toEqual(confirmed);
    });

    const AMBIGUOUS = "CONFIRMATION_SOURCE_AMBIGUOUS";
    const evidence =
      (change: (value: Evidence) => void) =>
      ({ confirmationUtterance }: Context) =>
        change(confirmationUtterance!);
    it.each<[string, string, (context: Context) => void]>([
      ["source missing", AMBIGUOUS, (c) => (c.sourceUtteranceRefs = [])],
      [
        "a second source",
        AMBIGUOUS,
        (c) => c.sourceUtteranceRefs.push("utt_other"),
      ],
      ["another source", AMBIGUOUS, (c) => (c.sourceUtteranceRefs = ["utt_x"])],
      [
        "evidence for another source",
        AMBIGUOUS,
        evidence((e) => (e.sourceUtteranceRef = "utt_x")),
      ],
      [
        "evidence missing",
        AMBIGUOUS,
        (c) =>
          delete (c as { confirmationUtterance?: Evidence })
            .confirmationUtterance,
      ],
      [
        "speech not cleared of echo",
        AMBIGUOUS,
        evidence((e) => (e.echoFiltered = false)),
      ],
      [
        "an earlier playback",
        AMBIGUOUS,
        evidence((e) => (e.startedAfterPlaybackSeq -= 1)),
      ],
      [
        "a later playback",
        AMBIGUOUS,
        evidence((e) => (e.startedAfterPlaybackSeq += 1)),
      ],
      [
        "an earlier generation",
        AMBIGUOUS,
        evidence((e) => (e.playbackGeneration -= 1)),
      ],
      [
        "a later generation",
        AMBIGUOUS,
        evidence((e) => (e.playbackGeneration += 1)),
      ],
      [
        "another caller leg",
        AMBIGUOUS,
        evidence((e) => (e.callerLegId = randomUUID())),
      ],
      [
        "another confirmation",
        AMBIGUOUS,
        evidence((e) => (e.confirmationId = randomUUID())),
      ],
      [
        "another response",
        AMBIGUOUS,
        evidence((e) => (e.providerResponseId = "other")),
      ],
      [
        "another tool call",
        AMBIGUOUS,
        evidence((e) => (e.providerCallId = "other")),
      ],
      ["no request", AMBIGUOUS, evidence((e) => (e.requestId = ""))],
      [
        "a later input epoch",
        "NEWER_INPUT_PENDING",
        (c) => (c.inputEpoch += 1),
      ],
    ])(
      "refuses %s without consuming, asks again and accepts the next clean answer",
      async (_name, code, tamper) => {
        const f = await start();
        f.hook.tamper = tamper;
        expect(await f.answer("confirm", "好")).toMatchObject({
          outcome: "rejected",
          error_code: code,
        });
        expect(f.contexts[0]!.confirmationUtterance).toBeDefined();
        expect(f.call.spoken()).toEqual([REASK]);
        expect(await f.stored()).toEqual(untouched);
        delete f.hook.tamper;
        await f.repeatQuestion();
        expect((await f.answer("confirm", "好")).outcome).toBe("ok");
        expect(await f.stored()).toEqual(confirmed);
      },
    );

    it.each([undefined, null, -1, 0.5, "0", 1])(
      "refuses an answer to a summary armed at input epoch %s",
      async (armedAtInputEpoch) => {
        const f = await start();
        await pool.query(
          "UPDATE voice.confirmation SET evidence=$2::jsonb WHERE confirmation_id=$1",
          [f.confirmationId, JSON.stringify({ armedAtInputEpoch })],
        );
        expect(await f.answer("confirm", "好")).toMatchObject({
          outcome: "rejected",
          error_code: AMBIGUOUS,
        });
        expect(f.call.spoken()).toEqual([REASK]);
        expect(await f.stored()).toEqual(untouched);
      },
    );

    it("stops asking after a bounded number of refused answers", async () => {
      const f = await start();
      f.hook.tamper = evidence((e) => (e.echoFiltered = false));
      for (let i = 0; i < 3; i++) {
        if (i) await f.repeatQuestion();
        await f.answer("confirm", "好");
      }
      expect(f.call.spoken()).toEqual([
        REASK,
        REASK,
        "CONFIRMATION_ANSWER_RETRY_LIMIT",
      ]);
      delete f.hook.tamper;
      // Agreeing to the offered transfer is not consent to the summary.
      expect((await f.answer("confirm", "好")).data).toMatchObject({
        decision_status: "unclear",
      });
      expect(f.call.spoken()).toHaveLength(4);
      expect(f.call.spoken().at(-1)).toMatch(/^CONFIRMATION_HANDOFF_/u);
      expect(await f.stored()).toMatchObject({ effects: 0, consumed: 0 });
    });
  },
);
