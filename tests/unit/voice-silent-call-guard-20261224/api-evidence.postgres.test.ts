/** Formal worker -> formal API service -> PostgreSQL. Needs
 * UV_BOOKING_TEST_DATABASE_URL, and creates and drops a database of its own.
 * Doubles: the provider socket, Asterisk, the HTTP/capability transport, SMS
 * delivery and its code check. The clock is real. */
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
import { VoiceHandoffQueueRepository } from "../../../apps/api/src/modules/callcenter/voice-handoff-queue.repository";
import { VoiceHandoffQueueService } from "../../../apps/api/src/modules/callcenter/voice-handoff-queue.service";
import { VoiceBookingRepository } from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import { VoiceCallbackService } from "../../../apps/api/src/modules/voice-booking/voice-callback.service";
import { VoiceConfirmationService } from "../../../apps/api/src/modules/voice-booking/voice-confirmation.service";
import { VoiceContactService } from "../../../apps/api/src/modules/voice-booking/voice-contact.service";
import { VoiceDomainToolPorts } from "../../../apps/api/src/modules/voice-booking/voice-domain-tool-ports";
import { VoiceHandoffService } from "../../../apps/api/src/modules/voice-booking/voice-handoff.service";
import { VoiceHandoffToolPorts } from "../../../apps/api/src/modules/voice-booking/voice-handoff-tool-ports";
import { VoiceRetentionService } from "../../../apps/api/src/modules/voice-booking/voice-retention.service";
import { VoiceSessionRepository } from "../../../apps/api/src/modules/voice-booking/voice-session.repository";
import { VoiceSessionService } from "../../../apps/api/src/modules/voice-booking/voice-session.service";
import {
  callbackOtpProvider,
  verifyCallbackContact,
} from "../voice-r03-callback-recipient-20261210/verified-callback";
import {
  failed,
  realClock,
  speechWav,
  startCall,
  type Api,
  type Call,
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
// As in voice-confirm-reject-misheard-20261223, plus the handoff queue.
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
  "V0136__callcenter_ai_assist.sql",
  "V0146__voice_pbx_admission_stop.sql",
  "V0147__voice_continuous_llm_multi_task.sql",
  "V0151__voice_handoff_reason_capacity.sql",
] as const;
type Context = TrustedExecutionContext;

describe.skipIf(!connectionString)(
  "a failed readback and the stored request (real PostgreSQL)",
  { timeout: 40_000 },
  () => {
    const databaseName = `voice_silent_${randomUUID().replaceAll("-", "")}`;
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
    const sessions = new VoiceSessionService(
      sessionRepository,
      undefined,
      undefined,
      retention,
    );
    const confirmation = new VoiceConfirmationService(
      repository,
      {} as never,
      {} as never,
    );
    const ports = new VoiceDomainToolPorts(
      new VoiceHandoffToolPorts(
        repository,
        new VoiceHandoffService(
          sessionRepository,
          sessions,
          repository,
          new VoiceHandoffQueueService(
            new VoiceHandoffQueueRepository(database),
          ),
        ),
      ),
      undefined,
      undefined,
      {
        sessions,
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

    /** A call whose only pending request is a verified callback. Its first
     * `failures` readbacks fail as in run 51474844704: 0 packets, no abort. */
    async function start(
      failures: number,
      hooks: {
        handoff?: () => VoiceToolExecutionResult;
        tamper?: (context: Context) => void;
      } = {},
    ) {
      const [sid, resourceScopeId, callId, lineId, profileId] = Array.from(
        { length: 5 },
        () => randomUUID(),
      ) as [string, string, string, string, string];
      const brandId = `silent-${resourceScopeId}`;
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
      const direct = async (toolCall: VoiceAgentToolCall) => {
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
      const contact_ref = await verifyCallbackContact(direct);
      const prepared = await direct({
        name: "prepare_callback",
        args: {
          contact_ref,
          callback_window: "今天稍後",
          pending_goal: "確認接送地址",
        },
      });
      expect(prepared.outcome).toBe("ok");
      const proposalRef = String(prepared.data.proposal_ref);

      const calls: { name: string; result: VoiceToolExecutionResult }[] = [];
      const contexts: Context[] = [];
      const api = {
        getSession: async () => ({
          session: (await repository.findSessionById(sid))!,
        }),
        issueCapability: async () => ({
          token: "external-worker-capability",
          tokenType: "Bearer",
          expiresIn: 300,
          claims,
        }),
        executeToolCall: async (
          _sid: string,
          _token: string,
          raw: unknown,
          signal?: AbortSignal,
        ) => {
          const { toolCall, trustedContext } =
            voiceToolExecutionRequestSchema.parse(raw);
          if (toolCall.name === "respond_to_confirmation") {
            hooks.tamper?.(trustedContext);
            contexts.push(structuredClone(trustedContext));
          }
          const result =
            (toolCall.name === "request_handoff" && hooks.handoff?.()) ||
            (await execute(toolCall, trustedContext, signal));
          calls.push({ name: toolCall.name, result });
          return result;
        },
        markConfirmationReadbackCompleted: async (
          _sid: string,
          _token: string,
          id: string,
          meta: { playbackSequence: number; playbackGeneration: number },
        ) => ({
          confirmationId: id,
          ...meta,
          armed: await confirmation.markProposalReadbackCompleted({
            voiceSessionId: sid,
            confirmationId: id,
            ...meta,
          }),
        }),
      } as unknown as Api;
      let summaries = 0;
      const current = (call = await startCall(api, {
        sessionId: sid,
        proposalRef,
        clock: realClock,
        recovery: false,
        synthesize: async (text) => {
          const notice = /^(系統連線|已為您登記|很抱歉)/.test(text);
          if (!notice && ++summaries <= failures) return speechWav(33_000);
          return speechWav(600);
        },
      }));
      const f = {
        call: current,
        proposalRef,
        calls,
        contexts,
        direct,
        summaries: () => summaries,
        names: () => calls.map(({ name }) => name),
        /** Presents the summary, and keeps the line open until `done`. */
        async until(done: () => boolean | Promise<boolean>) {
          for (let i = 0; !(await done()); i++) {
            if (i > 100) throw new Error("Timed out");
            await current.caller(100);
          }
        },
        async say(decision: "confirm" | "reject", text: string) {
          const answers = contexts.length;
          await current.caller(500);
          const wire = await current.answer();
          if (!wire) return undefined;
          current.judge(wire, decision, text);
          await f.until(
            () =>
              contexts.length > answers &&
              calls.at(-1)?.name === "respond_to_confirmation",
          );
          return calls.at(-1)!.result;
        },
        /** Everything this call has left in the database. */
        async stored() {
          const [callbacks, confirmations, session] = await Promise.all([
            pool.query(
              "SELECT count(*)::int AS n FROM voice.callback_task WHERE voice_session_id=$1",
              [sid],
            ),
            pool.query(
              "SELECT confirmation_id, state FROM voice.confirmation WHERE voice_session_id=$1 ORDER BY created_at, confirmation_id",
              [sid],
            ),
            pool.query(
              "SELECT confirmation_state, conversation_mode FROM voice.session WHERE voice_session_id=$1",
              [sid],
            ),
          ]);
          return {
            effects: callbacks.rows[0].n as number,
            confirmations: confirmations.rows.map(
              ({ state }) => state as string,
            ),
            ids: confirmations.rows.map(
              ({ confirmation_id }) => confirmation_id as string,
            ),
            session: session.rows[0].confirmation_state as string,
            mode: session.rows[0].conversation_mode as string,
            proposal: (await repository.findProposalByRef(proposalRef))?.status,
          };
        },
      };
      current.present();
      return f;
    }
    type Started = Awaited<ReturnType<typeof start>>;
    const completed = (f: Started) => () =>
      f.call.readbacks().includes("completed");
    /** What a model could try by itself, without any speech of the caller. */
    const confirmUnheard = (f: Started) =>
      f.direct({
        name: "respond_to_confirmation",
        args: { proposal_ref: f.proposalRef, decision: "confirm" },
      });

    it("stores the request once if the second readback succeeds and the caller agrees", async () => {
      const f = await start(1);
      await f.until(completed(f));
      const armed = await f.stored();
      expect(armed).toMatchObject({
        effects: 0,
        confirmations: ["invalidated", "awaiting_answer"],
        session: "awaiting_answer",
        proposal: "awaiting_confirmation",
      });
      expect(f.names()).toEqual([
        "present_confirmation",
        "present_confirmation",
      ]);

      const result = await f.say("confirm", "好，照這樣");
      expect(result).toMatchObject({ outcome: "ok" });
      expect(f.contexts[0]!.confirmationUtterance).toMatchObject({
        confirmationId: armed.ids[1],
        startedAfterPlaybackSeq: 2,
      });
      const once = {
        effects: 1,
        confirmations: ["invalidated", "consumed"],
        proposal: "consumed",
      };
      expect(await f.stored()).toMatchObject(once);

      // Another consent adds nothing. The API only repeats its receipt.
      await f.call.caller(1_500);
      await f.call.answer();
      await confirmUnheard(f);
      expect(await f.stored()).toMatchObject(once);
    });

    it("stores nothing if the caller refuses after the second readback", async () => {
      const f = await start(1);
      await f.until(completed(f));
      expect(await f.say("reject", "不要")).toMatchObject({ outcome: "ok" });
      expect(await f.stored()).toMatchObject({
        effects: 0,
        confirmations: ["invalidated", "invalidated"],
      });
    });

    it.each([
      [
        "the first confirmation",
        (context: Context, ids: string[]) =>
          (context.confirmationUtterance!.confirmationId = ids[0]!),
      ],
      [
        "the first playback",
        (context: Context) =>
          (context.confirmationUtterance!.startedAfterPlaybackSeq = 1),
      ],
    ])("refuses evidence that belongs to %s", async (_name, change) => {
      let ids: string[] = [];
      const f = await start(1, {
        tamper: (context) => {
          if (context.confirmationUtterance) change(context, ids);
        },
      });
      await f.until(completed(f));
      ({ ids } = await f.stored());
      expect((await f.say("confirm", "好"))!.outcome).not.toBe("ok");
      expect((await f.stored()).effects).toBe(0);
    });

    it("stores nothing after two failures, and hands the call over", async () => {
      const f = await start(2);
      await f.until(() => f.names().includes("request_handoff"));
      expect(f.names()).toEqual([
        "present_confirmation",
        "present_confirmation",
        "request_handoff",
      ]);
      expect(f.calls.at(-1)!.result).toMatchObject({ outcome: "ok" });
      const stored = await f.stored();
      expect(stored).toMatchObject({
        effects: 0,
        confirmations: ["invalidated", "invalidated"],
        mode: "handoff_wait",
      });
      expect(stored.session).not.toBe("readback_playing");
      await f.until(
        () =>
          f.call.spoken().at(-1) === "CONFIRMATION_READBACK_HANDOFF_REQUESTED",
      );
      // The caller agrees all the same. Nothing is judged or accepted.
      expect(await f.say("confirm", "好")).toBeUndefined();
      expect((await confirmUnheard(f)).outcome).not.toBe("ok");
      expect((await f.stored()).effects).toBe(0);
    });

    it("leaves no readback pending if the call cannot be handed over either", async () => {
      const f = await start(2, {
        handoff: () => failed("request_handoff", "CAPABILITY_UNAVAILABLE"),
      });
      await f.until(() => f.names().includes("respond_to_confirmation"));
      const stored = await f.stored();
      expect(stored).toMatchObject({
        effects: 0,
        confirmations: ["invalidated", "invalidated"],
        session: "invalidated",
        mode: "active",
      });
      expect(f.contexts[0]).toMatchObject({ sourceUtteranceRefs: [] });
      expect(await f.say("confirm", "好")).toBeUndefined();
      expect((await confirmUnheard(f)).outcome).not.toBe("ok");
      expect((await f.stored()).effects).toBe(0);

      // The request itself is not lost. A readback that plays can confirm it.
      await f.call.caller(1_500);
      f.call.present();
      await f.until(completed(f));
      expect(await f.say("confirm", "好")).toMatchObject({ outcome: "ok" });
      expect(await f.stored()).toMatchObject({
        effects: 1,
        confirmations: ["invalidated", "invalidated", "consumed"],
      });
    });
  },
);
