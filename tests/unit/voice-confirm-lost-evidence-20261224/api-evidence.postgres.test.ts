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
  callerFrames,
  heard,
  judged,
  promptFrames,
  startCall,
  turnComplete,
  type Api,
  type Call,
} from "../voice-confirm-reject-misheard-20261223/harness";
import { LOSSES, REASK } from "./losses";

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

const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));
type Context = TrustedExecutionContext;

describe.skipIf(!connectionString)(
  "a judged confirm that lost its evidence (real PostgreSQL)",
  { timeout: 30_000 },
  () => {
    const databaseName = `voice_lost_evidence_${randomUUID().replaceAll("-", "")}`;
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
    async function start() {
      const sid = randomUUID();
      const resourceScopeId = randomUUID();
      const callId = randomUUID();
      const lineId = randomUUID();
      const profileId = randomUUID();
      const brandId = `lost-evidence-${resourceScopeId}`;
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
      type Session = NonNullable<
        Awaited<ReturnType<typeof repository.findSessionById>>
      >;
      const trusted = (session: Session): Context => ({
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
      const prepare = async (toolCall: VoiceAgentToolCall) => {
        const session = (await repository.findSessionById(sid))!;
        return execute(toolCall, trusted(session));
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

      const sent: { decision: string; context: Context }[] = [];
      const results: VoiceToolExecutionResult[] = [];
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
          const { toolCall, trustedContext } = request;
          if (toolCall.name === "respond_to_confirmation")
            sent.push({
              decision: toolCall.args.decision,
              context: trustedContext,
            });
          const result = await execute(toolCall, trustedContext, signal);
          if (toolCall.name === "respond_to_confirmation") results.push(result);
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
        sessionId: sid,
        proposalRef,
      }));
      await current.present();
      expect((await repository.findActiveSessionConfirmation(sid))?.state).toBe(
        "awaiting_answer",
      );

      return {
        call: current,
        /** The main model asks again and the caller hears all of it. */
        async repeatQuestion() {
          current.speak(200);
          await wait(1_000);
        },
        sent,
        /** The request the unfixed worker sent: a confirm without a source. */
        async sendUnproven() {
          const session = (await repository.findSessionById(sid))!;
          return execute(
            {
              name: "respond_to_confirmation",
              args: { proposal_ref: proposalRef, decision: "confirm" },
            },
            { ...trusted(session), sourceUtteranceRefs: [] },
          );
        },
        /** One spoken answer, and what the provider sends about it. */
        async answer(text: string, after: readonly object[]) {
          const count = results.length;
          current.inbound(callerFrames(Array(14).fill(2_000)));
          current.silence();
          const wire = await current.judge();
          wire.message(heard(text, true));
          wire.message(judged("confirm", proposalRef));
          for (const frame of after) wire.message(frame);
          await expect
            .poll(() => results.length, { timeout: 8_000 })
            .toBe(count + 1);
          // Long enough for a second prompt, if there wrongly were one.
          await wait(300);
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

    it.each(LOSSES)(
      "stores nothing for a refusal followed by %s, and asks again once",
      async (_name, after) => {
        const f = await start();
        const result = await f.answer("不要，先不用", after);
        expect(f.sent.map(({ decision }) => decision)).toEqual(["unclear"]);
        expect(f.sent[0]!.context.confirmationUtterance).toBeUndefined();
        expect(result).toMatchObject({
          outcome: "ok",
          data: { decision_status: "unclear" },
        });
        expect(f.call.spoken()).toEqual([REASK]);
        expect(await f.stored()).toEqual(untouched);

        // The repeated question can still be answered, exactly once.
        await f.repeatQuestion();
        await f.answer("好，照這樣", [turnComplete]);
        expect(await f.stored()).toEqual(confirmed);
      },
    );

    it("stores a clear consent that keeps its evidence", async () => {
      const f = await start();
      const result = await f.answer("好，照這樣", [turnComplete]);
      expect(result.outcome).toBe("ok");
      expect(f.sent.map(({ decision }) => decision)).toEqual(["confirm"]);
      expect(f.call.spoken()).toEqual(["CONFIRMATION_RESULT"]);
      expect(await f.stored()).toEqual(confirmed);
    });

    // The worker no longer sends this. The check in the API stays.
    it("is still refused by the API if it is sent as confirm", async () => {
      const f = await start();
      const result = await f.sendUnproven();
      expect(result).toMatchObject({
        outcome: "rejected",
        error_code: "CONFIRMATION_SOURCE_AMBIGUOUS",
      });
      expect(await f.stored()).toEqual(untouched);
    });
  },
);
