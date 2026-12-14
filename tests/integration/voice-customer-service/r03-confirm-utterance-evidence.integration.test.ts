/** R03 F02/F1-F3: real V0147 PostgreSQL + formal PBX bridge/executor/domain.
 * UV_BOOKING_TEST_DATABASE_URL only; no local PG, phone, SMS or product server.
 * Callback proposals exercise the shared confirmation gate and a real durable
 * effect without substituting booking qualification, ownership or repositories.
 * Schema harness follows dbqa-v0147.integration.test.ts verbatim.
 */
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  voiceToolExecutionRequestSchema,
  type TrustedExecutionContext,
  type VoiceAgentToolCall,
  type VoiceCapabilityTokenClaims,
  type VoiceToolExecutionRequest,
} from "@drts/contracts";
import type { DatabaseService } from "../../../apps/api/src/common/db";
import type { VoiceCapabilityGuard } from "../../../apps/api/src/common/auth/voice-capability.guard";
import { VoiceBookingAuthorizationService } from "../../../apps/api/src/modules/voice-booking/voice-booking-authorization.service";
import { VoiceBookingController } from "../../../apps/api/src/modules/voice-booking/voice-booking.controller";
import { VoiceBookingRepository } from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import { VoiceSessionRepository } from "../../../apps/api/src/modules/voice-booking/voice-session.repository";
import { VoiceSessionService } from "../../../apps/api/src/modules/voice-booking/voice-session.service";
import { VoiceRetentionService } from "../../../apps/api/src/modules/voice-booking/voice-retention.service";
import { VoiceConfirmationService } from "../../../apps/api/src/modules/voice-booking/voice-confirmation.service";
import { VoiceContactService } from "../../../apps/api/src/modules/voice-booking/voice-contact.service";
import { VoiceCallbackService } from "../../../apps/api/src/modules/voice-booking/voice-callback.service";
import { VoiceDomainToolPorts } from "../../../apps/api/src/modules/voice-booking/voice-domain-tool-ports";
import { VoiceHandoffToolPorts } from "../../../apps/api/src/modules/voice-booking/voice-handoff-tool-ports";
import { VoiceApiClient } from "../../../apps/voice-media-worker/src/server/voice-api-client";
import {
  muLawToPcm16,
  pcm16ToMuLaw,
} from "../../../apps/voice-media-worker/src/media/audio-codec";
import {
  createPbxConfirmationReadbackAudioPlayer,
  type NativeConfirmationReadbackAudioPlayer,
} from "../../../apps/voice-media-worker/src/server/native-confirmation-wiring";
import {
  createR03Bridge,
  differentReadbackRenderings,
  followUpAudio,
  longReadback,
  longReflectionCases,
  mandarinReadback,
  cancellingEchoCases,
  threePathCases,
  threePathEcho,
  makeValidAsteriskWav,
  reflectReadback,
  transmitReadback,
} from "../../unit/voice-r03-confirm-utterance-evidence-20261210/bridge-fixture";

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

const PRE_V0147_MIGRATIONS = [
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
] as const;

async function applyBaseSchemasAndMigrations(
  targetPool: InstanceType<typeof Pool>,
  migrations: readonly string[],
) {
  await targetPool.query(`CREATE SCHEMA ops; CREATE SCHEMA crm; CREATE SCHEMA admin;
    CREATE FUNCTION admin.touch_updated_at() RETURNS trigger LANGUAGE plpgsql AS
    $$ BEGIN NEW.updated_at = now(); RETURN NEW; END $$;`);
  await targetPool.query(migration("V0011__phase1_runtime_snapshots.sql"));
  const runtimeColumns = migration(
    "V0056__multi_taxi_runtime_compliance_closure.sql",
  );
  await targetPool.query(
    runtimeColumns.slice(
      runtimeColumns.indexOf("ALTER TABLE ops.phase1_owned_orders"),
      runtimeColumns.indexOf("CREATE INDEX"),
    ),
  );
  for (const name of migrations) {
    await targetPool.query(migration(name));
  }
  await targetPool.query(
    "UPDATE admin.feature_flags SET enabled = false WHERE flag_key = 'voice.admissionStopped'",
  );
}

describe.skipIf(!connectionString)(
  "R03 trusted caller evidence (real PostgreSQL)",
  { timeout: 15_000 },
  () => {
    const databaseName = `voice_r03_${randomUUID().replaceAll("-", "")}`;
    const admin = new Pool({ connectionString });
    let pool: InstanceType<typeof Pool>;
    let created = false;
    const originalEnv = { ...process.env };
    const bridges: ReturnType<typeof createR03Bridge>[] = [];
    const database = {
      isEnabled: () => true,
      query: (sql: string, values?: unknown[]) => pool.query(sql, values),
      connect: () => pool.connect(),
    } as unknown as DatabaseService;
    const repository = new VoiceBookingRepository(database);
    const sessionRepository = new VoiceSessionRepository(database);
    const retention = new VoiceRetentionService();
    const contacts = new VoiceContactService(sessionRepository, retention);
    const callbacks = new VoiceCallbackService(
      sessionRepository,
      database,
      contacts,
    );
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
      { callbacks },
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
      await applyBaseSchemasAndMigrations(pool, [
        ...PRE_V0147_MIGRATIONS,
        "V0147__voice_continuous_llm_multi_task.sql",
      ]);
    }, 30_000);
    afterEach(() => {
      for (const bridge of bridges.splice(0)) bridge.close();
    });
    afterAll(async () => {
      process.env = originalEnv;
      if (pool) await pool.end();
      if (created) await admin.query(`DROP DATABASE IF EXISTS ${databaseName}`);
      await admin.end();
    }, 30_000);

    async function fixture(
      playAudio?: NativeConfirmationReadbackAudioPlayer,
      transcript = false,
      fetchImpl?: (
        req: VoiceToolExecutionRequest,
        signal: AbortSignal | undefined,
        deliver: () => ReturnType<VoiceDomainToolPorts["executeToolCall"]>,
      ) => Promise<Response>,
    ) {
      const sid = randomUUID(),
        scopeId = randomUUID(),
        brandId = `r03-${scopeId}`,
        callId = randomUUID(),
        lineId = randomUUID(),
        profileId = randomUUID();
      await pool.query(
        "INSERT INTO crm.phase1_call_sessions VALUES ($1,'active',now(),now(),$2::jsonb)",
        [callId, JSON.stringify({ callId, callerPhone: "0912345678" })],
      );
      await pool.query(
        "INSERT INTO voice.resource_scope (scope_id,brand_id,granted_by,runtime_mapping) VALUES ($1,$2,'test','{}')",
        [scopeId, brandId],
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
        [sid, callId, scopeId, lineId, profileId],
      );
      // Real durable caller/contact initialization, unrelated to utterance evidence.
      await contacts.initializeContacts({
        voiceSessionId: sid,
        callerPhone: "0912345678",
        consentRef: "callback-contact-consent",
      });
      async function proposal() {
        const operationRef = `op_${randomUUID()}`,
          taskRef = `task_${randomUUID()}`;
        const intent = await repository.createOrGetTaskIntent({
          voiceSessionId: sid,
          taskRef,
          operationRef,
          action: "schedule_callback",
          effect: "schedule_callback",
          targetResourceType: "callback",
        });
        return repository.createProposal({
          proposalRef: `prop_${randomUUID()}`,
          voiceSessionId: sid,
          intentId: intent.intentId,
          taskRef,
          operationRef,
          proposalVersion: 1,
          effect: "schedule_callback",
          resourceRefs: [],
          payload: { callbackWindow: "今天稍後", pendingGoal: "確認接送地址" },
          payloadHash: createHash("sha256")
            .update(
              JSON.stringify({
                callbackWindow: "今天稍後",
                pendingGoal: "確認接送地址",
              }),
            )
            .digest("hex"),
          resourceVersions: {},
          policyVersion: "callback-v1",
          locationEvidenceRefs: [],
          authoritativeReadback: "請確認安排回撥以更正接送地址。",
          readbackVersion: "v1",
          confirmationPurpose: "schedule_callback",
          expiresAt: new Date(Date.now() + 180_000).toISOString(),
        });
      }
      const p = await proposal();
      const claims: VoiceCapabilityTokenClaims = {
        iss: "drts_voice_capability_issuer",
        aud: "voice-tool-gateway",
        exp: Math.floor(Date.now() / 1000) + 300,
        servicePrincipalId: "external-worker",
        voiceSessionId: sid,
        resourceScopeId: scopeId,
        routeProfileVersion: 1,
        leaseEpoch: 1,
        scopes: ["session_execute"],
      };
      const contexts: TrustedExecutionContext[] = [];
      let mutate: ((request: VoiceToolExecutionRequest) => void) | undefined;
      // Only authenticated worker HTTP/capability transport is replaced. The
      // shared strict request contract and production domain ports still run.
      const api: Pick<
        VoiceApiClient,
        | "getSession"
        | "issueCapability"
        | "executeToolCall"
        | "markConfirmationReadbackCompleted"
      > = {
        getSession: async () =>
          ({ session: (await repository.findSessionById(sid))! }) as never,
        issueCapability: async () => ({
          token: "external-worker-capability",
          tokenType: "Bearer",
          expiresIn: 300,
          claims,
        }),
        executeToolCall: async (_sid, _token, raw, signal) => {
          const req = voiceToolExecutionRequestSchema.parse(raw);
          contexts.push(structuredClone(req.trustedContext));
          mutate?.(req);
          return ports.executeToolCall(req.toolCall, {
            claims,
            signal: signal ?? AbortSignal.timeout(10_000),
            trustedContext: req.trustedContext,
            authorizedOrderIds: [],
            verifiedCallScope: {
              lineBindingId: lineId,
              resourceScope: { brandId, runtimeMapping: {} },
            },
          });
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
      if (fetchImpl) {
        const directExecute = api.executeToolCall;
        const httpClient = new VoiceApiClient(
          {
            baseUrl: "https://fake.invalid",
            fetchImpl: async (_url, init) => {
              const req = voiceToolExecutionRequestSchema.parse(
                JSON.parse(String(init?.body ?? "{}")),
              );
              return fetchImpl(
                req,
                init?.signal as AbortSignal | undefined,
                () =>
                  directExecute(
                    sid,
                    "external-worker-capability",
                    req,
                    init?.signal as AbortSignal | undefined,
                  ),
              );
            },
          },
          { getToken: async () => "fixture" },
        );
        api.executeToolCall = httpClient.executeToolCall.bind(httpClient);
      }
      const bridge = createR03Bridge(sid, api, playAudio, transcript);
      bridges.push(bridge);
      return {
        sid,
        p,
        proposal,
        bridge,
        contexts,
        mutate: (fn?: typeof mutate) => {
          mutate = fn;
        },
        present: async (ref = p.proposalRef) => {
          const count = bridge.events.length;
          const result = await bridge.tool({
            name: "present_confirmation",
            args: { proposal_ref: ref },
          });
          expect(result.outcome).toBe("ok");
          await bridge.played(count + 1);
          return result;
        },
        respond: (
          ref = p.proposalRef,
          decision: "confirm" | "correct" = "confirm",
        ) =>
          bridge.tool({
            name: "respond_to_confirmation",
            args: { proposal_ref: ref, decision },
          }),
        count: async () =>
          Number(
            (
              await pool.query(
                "SELECT count(*) AS count FROM voice.callback_task WHERE voice_session_id=$1",
                [sid],
              )
            ).rows[0].count,
          ),
      };
    }

    it.each([false, true])(
      "rejects stale pre-readback speech without consuming, then accepts real post-readback speech at inputEpoch=0 (provider transcript=%s)",
      async (transcript) => {
        const f = await fixture(undefined, transcript);
        f.bridge.speech();
        f.bridge.silence();
        await f.present();
        expect(await f.respond()).toMatchObject({
          outcome: "rejected",
          error_code: "CONFIRMATION_SOURCE_AMBIGUOUS",
        });
        expect(
          (await repository.findProposalByRef(f.p.proposalRef))?.status,
        ).toBe("awaiting_confirmation");
        expect(await f.count()).toBe(0);
        f.bridge.speech();
        f.bridge.silence();
        expect(await f.respond()).toMatchObject({ outcome: "ok" });
        expect(f.contexts.at(-1)?.inputEpoch).toBe(0);
        expect((await repository.findSessionById(f.sid))?.inputEpoch).toBe(0);
        expect(
          (await repository.findProposalByRef(f.p.proposalRef))?.status,
        ).toBe("consumed");
        expect(await f.count()).toBe(1);
      },
    );

    it.each(["before", "during", "after", "transcript-only"])(
      "rejects uncorrelated provider/echo input (%s), then accepts local caller",
      async (timing) => {
        let release!: (ok: boolean) => void;
        const f = await fixture(async (_input, _signal, onTransmitted) => {
          transmitReadback(onTransmitted);
          return new Promise<boolean>((resolve) => {
            release = resolve;
          });
        }, true);
        if (timing === "before")
          f.bridge.emit({ kind: "input_speech_started", itemId: "echo" });
        const presenting = f.present();
        await expect.poll(() => typeof release).toBe("function");
        if (timing === "during")
          f.bridge.emit({ kind: "input_speech_started", itemId: "echo" });
        release(true);
        await presenting;
        if (timing === "after")
          f.bridge.emit({ kind: "input_speech_started", itemId: "echo" });
        f.bridge.emit({
          kind: "input_transcript",
          itemId: "echo",
          transcript: "好",
        });
        expect(await f.respond()).toMatchObject({
          outcome: "rejected",
          error_code: "CONFIRMATION_SOURCE_AMBIGUOUS",
        });
        expect(await f.count()).toBe(0);
        f.bridge.speech();
        f.bridge.silence();
        expect(await f.respond()).toMatchObject({ outcome: "ok" });
        expect(await f.count()).toBe(1);
      },
    );

    it("rejects the old answer after an unrelated post-readback onset and dispatches only the fresh answer", async () => {
      const f = await fixture(undefined, true);
      f.bridge.speech();
      f.bridge.emit({ kind: "input_speech_started", itemId: "earlier-answer" });
      f.bridge.silence();
      f.bridge.emit({ kind: "input_speech_stopped", itemId: "earlier-answer" });
      await f.present();
      f.bridge.speech();
      f.bridge.silence();
      f.bridge.emit({
        kind: "input_transcript",
        itemId: "earlier-answer",
        transcript: "好",
      });
      f.bridge.emit({ kind: "response_started", responseId: "resp_2" });
      const old = await f.bridge.tool(
        {
          name: "respond_to_confirmation",
          args: { proposal_ref: f.p.proposalRef, decision: "confirm" },
        },
        null,
      );
      expect(old).toMatchObject({
        outcome: "rejected",
        error_code: "CONFIRMATION_SOURCE_AMBIGUOUS",
      });
      expect(f.contexts.at(-1)?.sourceUtteranceRefs).toEqual([]);
      expect(
        (await repository.findProposalByRef(f.p.proposalRef))?.status,
      ).toBe("awaiting_confirmation");
      expect(await f.count()).toBe(0);
      f.bridge.speech();
      f.bridge.silence();
      expect((await f.respond()).outcome).toBe("ok");
      expect(
        (await repository.findProposalByRef(f.p.proposalRef))?.status,
      ).toBe("consumed");
      expect(await f.count()).toBe(1);
    });

    it.each(["across playback", "echo", "indeterminate"])(
      "rejects a truncated utterance (%s) and dispatches only the next complete answer",
      async (scenario) => {
        const wire: Uint8Array[] = [];
        const quiet = new Uint8Array(160).fill(0xff);
        const f = await fixture(async (_input, _signal, sent) => {
          transmitReadback((frame) => {
            wire.push(frame.slice());
            sent?.(frame);
          });
          if (scenario === "across playback") {
            f.bridge.speech();
            f.bridge.speech();
            f.bridge.inbound(quiet);
          }
          return true;
        });
        if (scenario === "across playback") f.bridge.speech();
        await f.present();
        if (scenario !== "across playback") {
          f.bridge.speech();
          if (scenario === "echo") f.bridge.inbound(wire[0]!);
          else {
            f.bridge.inbound(new Uint8Array(160).fill(0x1e));
            f.bridge.inbound(quiet);
          }
        }
        for (let i = 0; i < 5; i++) f.bridge.speech(329);
        await assertEchoRejectedThenSingleCallback(f, 329);
      },
    );

    it.each([
      { gain: 0.45, frames: 1, samples: 320 },
      { gain: 0.7, frames: 1, samples: 320 },
      { gain: 0.7, frames: 10, samples: 1920 },
    ])(
      "rejects reflected TTS (gain $gain, $frames frames) without consuming, then accepts a distinct caller",
      async ({ gain, frames, samples }) => {
        const sent: Uint8Array[] = [];
        const player = createPbxConfirmationReadbackAudioPlayer(
          {
            sendAudio: (_sessionId, frame, onTransmitted) => {
              sent.push(frame.slice());
              onTransmitted?.();
            },
          },
          async () => makeValidAsteriskWav(samples),
        );
        const f = await fixture(player);
        await f.present();
        expect(sent).toHaveLength(samples / 160);
        const echo = reflectReadback(sent, gain, frames * 160);
        for (let i = 0; i < echo.length; i += 160)
          f.bridge.inbound(echo.subarray(i, i + 160));
        await assertEchoRejectedThenSingleCallback(f);
      },
    );

    it("rejects PBX feedback of system speech sent after arming and dispatches only the next caller answer", async () => {
      const f = await fixture();
      await f.present();
      const audio = followUpAudio();
      f.bridge.followUp(
        Array.from({ length: 10 }, (_, i) =>
          audio.slice(i * 160, (i + 1) * 160),
        ),
      );
      expect(f.bridge.sentFrames).toHaveLength(10);
      for (const frame of f.bridge.sentFrames) f.bridge.inbound(frame);
      await assertEchoRejectedThenSingleCallback(f, 329);
    });

    it("rejects PBX feedback of system speech sent immediately before presentation", async () => {
      const f = await fixture();
      const audio = followUpAudio();
      f.bridge.followUp(
        Array.from({ length: 10 }, (_, i) =>
          audio.slice(i * 160, (i + 1) * 160),
        ),
      );
      expect(f.bridge.sentFrames).toHaveLength(10);
      await f.present();
      for (const frame of f.bridge.sentFrames) f.bridge.inbound(frame);
      await assertEchoRejectedThenSingleCallback(f, 329);
    });

    it("rejects the previous rendering after replaying the same proposal with a new waveform", async () => {
      const { player, sent } = differentReadbackRenderings();
      const f = await fixture(player);
      await f.present();
      expect(sent).toHaveLength(10);
      await f.present();
      expect(sent).toHaveLength(20);
      expect(sent.slice(0, 10)).not.toEqual(sent.slice(10));
      for (const frame of sent.slice(0, 10)) f.bridge.inbound(frame);
      await assertEchoRejectedThenSingleCallback(f, 329);
    });

    async function assertEchoRejectedThenSingleCallback(
      f: Awaited<ReturnType<typeof fixture>>,
      frequency?: number,
    ) {
      f.bridge.silence();

      expect(await f.respond()).toMatchObject({
        outcome: "rejected",
        error_code: "CONFIRMATION_SOURCE_AMBIGUOUS",
      });
      expect(f.bridge.requests).toHaveLength(0);
      expect(f.contexts.at(-1)?.confirmationUtterance).toBeUndefined();
      expect(f.contexts.at(-1)?.sourceUtteranceRefs).toEqual([]);
      expect(
        (await repository.findActiveSessionConfirmation(f.sid))?.state,
      ).toBe("awaiting_answer");
      expect(
        (await repository.findProposalByRef(f.p.proposalRef))?.status,
      ).toBe("awaiting_confirmation");
      expect(await f.count()).toBe(0);

      f.bridge.speech(frequency);
      f.bridge.silence();
      expect(await f.respond()).toMatchObject({ outcome: "ok" });
      expect(
        (await repository.findProposalByRef(f.p.proposalRef))?.status,
      ).toBe("consumed");
      expect(f.bridge.requests).toHaveLength(1);
      expect(await f.count()).toBe(1);
      await f.respond();
      expect(f.contexts.at(-1)?.confirmationUtterance).toBeUndefined();
      expect(await f.count()).toBe(1);
    }

    it.each([undefined, null, -1, 0.5, "0", "1", "invalid"])(
      "rejects legacy/invalid arming epoch %s and recovers by replaying for new evidence",
      async (watermark) => {
        const f = await fixture();
        await f.present();
        f.bridge.speech();
        f.bridge.silence();
        const row = await repository.findActiveSessionConfirmation(f.sid);
        await pool.query(
          "UPDATE voice.confirmation SET evidence=$2::jsonb WHERE confirmation_id=$1",
          [
            row!.confirmationId,
            JSON.stringify(
              watermark === undefined ? {} : { armedAtInputEpoch: watermark },
            ),
          ],
        );
        expect(await f.respond()).toMatchObject({
          outcome: "rejected",
          error_code: "CONFIRMATION_SOURCE_AMBIGUOUS",
        });
        expect(
          (await repository.findProposalByRef(f.p.proposalRef))?.status,
        ).toBe("awaiting_confirmation");
        expect(await f.count()).toBe(0);
        await f.present();
        expect(await f.respond()).toMatchObject({
          outcome: "rejected",
          error_code: "CONFIRMATION_SOURCE_AMBIGUOUS",
        });
        f.bridge.speech();
        f.bridge.silence();
        expect(await f.respond()).toMatchObject({ outcome: "ok" });
        expect(await f.count()).toBe(1);
        const epoch = (
          await pool.query(
            "SELECT evidence->'armedAtInputEpoch' AS epoch FROM voice.confirmation WHERE voice_session_id=$1 AND state='consumed'",
            [f.sid],
          )
        ).rows[0].epoch;
        expect(epoch).toBe(0);
      },
    );

    it.each([
      "absent",
      "invalid",
      "wrong-call",
      "wrong-confirmation",
      "old-seq",
      "wrong-generation",
      "echo",
      "no-request",
      "other-response",
      "other-call",
      "multiple-refs",
      "unbound-ref",
      "future-epoch",
    ])(
      "fails closed for %s evidence without consuming; fresh worker evidence succeeds",
      async (failure) => {
        const f = await fixture();
        await f.present();
        f.bridge.speech();
        f.bridge.silence();
        f.mutate(({ trustedContext: ctx }) => {
          const e = ctx.confirmationUtterance!;
          if (failure === "absent") delete ctx.confirmationUtterance;
          if (failure === "invalid") e.startedAfterPlaybackSeq = Number.NaN;
          if (failure === "wrong-call") e.callerLegId = randomUUID();
          if (failure === "wrong-confirmation") e.confirmationId = randomUUID();
          if (failure === "old-seq") e.startedAfterPlaybackSeq -= 1;
          if (failure === "wrong-generation") e.playbackGeneration += 1;
          if (failure === "echo") e.echoFiltered = false;
          if (failure === "no-request") e.requestId = "";
          if (failure === "other-response")
            e.providerResponseId = "different-response";
          if (failure === "other-call") e.providerCallId = "different-call";
          if (failure === "multiple-refs")
            ctx.sourceUtteranceRefs.push("unrelated");
          if (failure === "unbound-ref")
            e.sourceUtteranceRef = "never-observed";
          if (failure === "future-epoch") ctx.inputEpoch += 1;
        });
        expect((await f.respond()).outcome).toBe("rejected");
        expect(await f.count()).toBe(0);
        expect(
          (await repository.findProposalByRef(f.p.proposalRef))?.status,
        ).toBe("awaiting_confirmation");
        f.mutate();
        f.bridge.speech();
        f.bridge.silence();
        expect((await f.respond()).outcome).toBe("ok");
        expect(await f.count()).toBe(1);
      },
    );

    it("rejects evidence replayed from a previous proposal and accepts a new local onset", async () => {
      const f = await fixture();
      await f.present();
      f.bridge.speech();
      f.bridge.silence();
      expect((await f.respond()).outcome).toBe("ok");
      const previous = f.contexts.at(-1)!;
      // V0086 allows one nonterminal callback per session. Finish the
      // first request through the durable service before testing a new one.
      const first = await pool.query<{ task_id: string; version: number }>(
        "SELECT task_id, version FROM voice.callback_task WHERE voice_session_id=$1 AND status='pending'",
        [f.sid],
      );
      expect(first.rows).toHaveLength(1);
      const cancelled = await callbacks.cancelCallbackDurable({
        taskId: first.rows[0]!.task_id,
        expectedVersion: first.rows[0]!.version,
        reason: "First callback withdrawn before a separate request",
      });
      expect(cancelled.status).toBe("cancelled");
      const next = await f.proposal();
      await f.present(next.proposalRef);
      f.mutate(({ trustedContext: ctx }) => {
        ctx.confirmationUtterance = previous.confirmationUtterance;
        ctx.sourceUtteranceRefs = previous.sourceUtteranceRefs;
      });
      expect((await f.respond(next.proposalRef)).outcome).toBe("rejected");
      expect(await f.count()).toBe(1);
      f.mutate();
      f.bridge.speech();
      f.bridge.silence();
      expect((await f.respond(next.proposalRef)).outcome).toBe("ok");
      expect(await f.count()).toBe(2);
    });

    it("mid-readback caller correction cancels playback; old confirmation cannot consume; replay recovers", async () => {
      let release!: (ok: boolean) => void;
      let signal: AbortSignal | undefined;
      let hold = true;
      const f = await fixture(async (_input, s, onTransmitted) => {
        transmitReadback(onTransmitted);
        signal = s;
        return hold
          ? new Promise<boolean>((resolve) => {
              release = resolve;
            })
          : true;
      });
      const presenting = f.present();
      await expect.poll(() => typeof release).toBe("function");
      f.bridge.speech();
      f.bridge.silence();
      expect(signal?.aborted).toBe(true);
      release(true);
      await presenting;
      expect(f.bridge.events[0]?.event_type).toBe(
        "confirmation_readback_interrupted",
      );
      expect(await f.respond()).toMatchObject({
        outcome: "rejected",
        error_code: "CONFIRMATION_NOT_ARMED",
      });
      expect(await f.count()).toBe(0);
      const old = await repository.findActiveSessionConfirmation(f.sid);
      expect((await f.respond(f.p.proposalRef, "correct")).outcome).toBe("ok");
      expect(
        (
          await pool.query(
            "SELECT state FROM voice.confirmation WHERE confirmation_id=$1",
            [old!.confirmationId],
          )
        ).rows[0].state,
      ).toBe("invalidated");
      const corrected = await f.proposal();
      hold = false;
      await f.present(corrected.proposalRef);
      expect((await f.respond(corrected.proposalRef)).outcome).toBe("rejected");
      f.bridge.speech();
      f.bridge.silence();
      expect((await f.respond(corrected.proposalRef)).outcome).toBe("ok");
      expect(await f.count()).toBe(1);
    });

    it.each([
      "onset",
      "provider onset",
      "ended",
      "replay",
      "request_handoff",
      "unrelated confirm",
    ] as const)(
      "revokes in-flight confirmation before API acceptance on %s with zero DB mutations, then executes fresh answer once",
      async (trigger) => {
        let intercepted = false;
        let httpAborted = false;
        let decisionAborted = false;
        let deliveredConfirmCalls = 0;
        const f = await fixture(
          undefined,
          false,
          async (req, signal, deliver) => {
            if (
              req.toolCall.name === "respond_to_confirmation" &&
              req.toolCall.args.proposal_ref === f.p.proposalRef
            ) {
              if (!intercepted) {
                intercepted = true;
                if (trigger === "onset") {
                  f.bridge.speech(329);
                  f.bridge.silence();
                } else if (trigger === "provider onset") {
                  f.bridge.emit({
                    kind: "input_speech_started",
                    itemId: "pg_prov_onset",
                  });
                } else if (trigger === "ended") {
                  f.bridge.emit({
                    kind: "ended",
                    reason: "closed_by_provider",
                  });
                } else if (trigger === "replay") {
                  f.bridge.emit({
                    kind: "tool_proposal",
                    callId: "pg_replay_present",
                    itemId: "pg_item_replay",
                    responseId: "pg_resp_replay",
                    proposal: {
                      name: "present_confirmation",
                      args: { proposal_ref: f.p.proposalRef },
                    },
                  });
                } else if (trigger === "request_handoff") {
                  f.bridge.emit({
                    kind: "tool_proposal",
                    callId: "pg_handoff",
                    itemId: "pg_item_handoff",
                    responseId: "pg_resp_handoff",
                    proposal: {
                      name: "request_handoff",
                      args: {
                        initiated_by: "customer_request",
                        reason_summary: "caller_requested_agent",
                        customer_goal: "speak_with_agent",
                      },
                    },
                  });
                } else if (trigger === "unrelated confirm") {
                  f.bridge.emit({
                    kind: "tool_proposal",
                    callId: "pg_unrelated",
                    itemId: "pg_item_unrelated",
                    responseId: "pg_resp_unrelated",
                    proposal: {
                      name: "respond_to_confirmation",
                      args: {
                        proposal_ref: "prop_unrelated",
                        decision: "confirm",
                      },
                    },
                  });
                }
                decisionAborted = f.bridge.requests[0]!.signal.aborted;
                httpAborted = signal?.aborted ?? false;
                signal?.throwIfAborted();
              }
              deliveredConfirmCalls += 1;
            }
            return Response.json({ data: await deliver() });
          },
        );
        await f.present();
        f.bridge.speech();
        f.bridge.silence();

        const first = await f.respond();
        expect(decisionAborted).toBe(true);
        expect(httpAborted).toBe(true);
        expect(deliveredConfirmCalls).toBe(0);
        expect(first).toMatchObject({
          outcome: "pending",
          error_code: "OPERATION_PENDING",
        });
        if (trigger === "replay") {
          await f.bridge.played(2);
        }
        expect(
          (await repository.findActiveSessionConfirmation(f.sid))?.state,
        ).toBe("awaiting_answer");
        expect(
          (await repository.findProposalByRef(f.p.proposalRef))?.status,
        ).toBe("awaiting_confirmation");
        expect(await f.count()).toBe(0);

        if (trigger === "onset") {
          expect(f.bridge.requests).toHaveLength(2);
          const second = await f.bridge.tool(
            {
              name: "respond_to_confirmation",
              args: { proposal_ref: f.p.proposalRef, decision: "confirm" },
            } satisfies VoiceAgentToolCall,
            f.bridge.requests[1]!.requestId,
          );
          expect(second.outcome).toBe("ok");
          expect(
            (await repository.findProposalByRef(f.p.proposalRef))?.status,
          ).toBe("consumed");
          expect(await f.count()).toBe(1);
          const replay = await f.respond();
          expect(replay).toMatchObject({
            outcome: "ok",
            data: { idempotent_replay: true },
          });
          expect(await f.count()).toBe(1);
        }
        if (trigger === "replay") {
          expect(f.bridge.events[1]?.event_type).toBe(
            "confirmation_readback_completed",
          );
          expect(
            (await repository.findActiveSessionConfirmation(f.sid))
              ?.armedAfterPlaybackSeq,
          ).toBe(2);
          f.bridge.speech(329);
          f.bridge.silence();
          expect(f.bridge.requests).toHaveLength(2);
          const second = await f.bridge.tool(
            {
              name: "respond_to_confirmation",
              args: { proposal_ref: f.p.proposalRef, decision: "confirm" },
            } satisfies VoiceAgentToolCall,
            f.bridge.requests[1]!.requestId,
          );
          expect(second.outcome).toBe("ok");
          expect(
            (await repository.findProposalByRef(f.p.proposalRef))?.status,
          ).toBe("consumed");
          expect(await f.count()).toBe(1);
        }
      },
    );

    it("preserves durable PG receipt when HTTP aborts after API commit without rolling back", async () => {
      let abortedOnce = false;
      const f = await fixture(
        undefined,
        false,
        async (req, signal, deliver) => {
          const data = await deliver();
          if (req.toolCall.name === "respond_to_confirmation" && !abortedOnce) {
            abortedOnce = true;
            f.bridge.speech(329);
            f.bridge.silence();
            signal?.throwIfAborted();
          }
          return Response.json({ data });
        },
      );
      await f.present();
      f.bridge.speech();
      f.bridge.silence();

      const res = await f.respond();
      expect(res).toMatchObject({
        outcome: "pending",
        error_code: "OPERATION_PENDING",
      });
      expect(
        (await repository.findProposalByRef(f.p.proposalRef))?.status,
      ).toBe("consumed");
      expect(await f.count()).toBe(1);

      const replay = await f.respond();
      expect(replay).toMatchObject({
        outcome: "ok",
        data: { idempotent_replay: true },
      });
      expect(await f.count()).toBe(1);
    });

    it.each([0.85, 1])(
      "rejects 40-sample (5ms) Mandarin WAV reflection at gain %s without consuming or creating callbacks, then accepts fresh caller once",
      async (gain) => {
        const transmitted: Uint8Array[] = [];
        const seedPcm = muLawToPcm16(
          readFileSync(
            "tests/fixtures/voice-audio-e2e/seeds/r05-barge-in.ulaw",
          ),
        );
        const wav = makeValidAsteriskWav(4800);
        for (let i = 0; i < 4800; i += 1) {
          new DataView(wav.buffer).setInt16(44 + 2 * i, seedPcm[i]!, true);
        }
        const player = createPbxConfirmationReadbackAudioPlayer(
          {
            sendAudio: (_id, frame, onTransmitted) => {
              transmitted.push(frame.slice());
              onTransmitted?.();
            },
          },
          async () => wav,
        );
        const f = await fixture(player);
        await f.present();
        const playedPcm = muLawToPcm16(Buffer.concat(transmitted));
        for (let j = 960; j < 1760; j += 160) {
          f.bridge.inbound(
            pcm16ToMuLaw(
              Int16Array.from({ length: 160 }, (_, i) =>
                Math.round(
                  0.55 * (playedPcm[j + i]! + gain * playedPcm[j + i - 40]!),
                ),
              ),
            ),
          );
        }
        await assertEchoRejectedThenSingleCallback(f, 329);
      },
    );

    it.each([
      [2945, 40, 1],
      [3360, 96, 0.85],
      [3200, 80, -1],
    ] as const)(
      "rejects single-packet Mandarin WAV reflection at j=%i delay=%i gain=%s without consuming or creating callbacks, then accepts fresh caller once",
      async (j, delay, gain) => {
        const transmitted: Uint8Array[] = [];
        const seedPcm = muLawToPcm16(
          readFileSync(
            "tests/fixtures/voice-audio-e2e/seeds/r05-barge-in.ulaw",
          ),
        );
        const wav = makeValidAsteriskWav(4800);
        for (let i = 0; i < 4800; i += 1) {
          new DataView(wav.buffer).setInt16(44 + 2 * i, seedPcm[i]!, true);
        }
        const player = createPbxConfirmationReadbackAudioPlayer(
          {
            sendAudio: (_id, frame, onTransmitted) => {
              transmitted.push(frame.slice());
              onTransmitted?.();
            },
          },
          async () => wav,
        );
        const f = await fixture(player);
        await f.present();
        const playedPcm = muLawToPcm16(Buffer.concat(transmitted));
        f.bridge.inbound(
          pcm16ToMuLaw(
            Int16Array.from({ length: 160 }, (_, i) =>
              Math.round(
                0.55 * (playedPcm[j + i]! + gain * playedPcm[j + i - delay]!),
              ),
            ),
          ),
        );
        await assertEchoRejectedThenSingleCallback(f, 329);
      },
    );

    it.each(threePathCases)(
      "rejects only three-path TTS via %s (%i samples in %i) with zero requests or effects before fresh speech",
      async (kind, samples, total) => {
        const { sent, player } = mandarinReadback(kind, samples, total);
        const f = await fixture(player);
        await f.present();
        expect(sent).toHaveLength(total / 160);
        for (const frame of threePathEcho(sent, samples))
          f.bridge.inbound(frame);
        await assertEchoRejectedThenSingleCallback(f, 329);
      },
    );

    it.each(cancellingEchoCases)(
      "rejects cancelling three-path TTS via %s (%i samples in %i) at %i for %i packet(s) before fresh speech",
      async (kind, samples, total, start, packets) => {
        const { sent, player } = mandarinReadback(kind, samples, total);
        const f = await fixture(player);
        await f.present();
        expect(sent).toHaveLength(total / 160);
        for (const frame of threePathEcho(sent, samples, {
          start,
          packets,
          first: 12,
          second: 48,
        }))
          f.bridge.inbound(frame);
        await assertEchoRejectedThenSingleCallback(f, 329);
      },
    );

    it.each(["wav", "native"] as const)(
      "rejects reflected speech after a repeated 52000-sample %s readback and accepts one fresh short answer",
      async (kind) => {
        const { sent, player } = mandarinReadback(kind, 52000, 52000);
        const f = await fixture(player);
        await f.present();
        await f.present();
        expect(sent).toHaveLength(650);
        expect(
          (await repository.findActiveSessionConfirmation(f.sid))
            ?.armedAfterPlaybackSeq,
        ).toBe(2);
        for (const frame of threePathEcho(sent, 52000, {
          start: 4160,
          packets: 1,
          first: 12,
          second: 48,
        }))
          f.bridge.inbound(frame);
        await assertEchoRejectedThenSingleCallback(f, 329);
      },
    );

    it.each(longReflectionCases)(
      "rejects a reflected packet after an 8s readback at j=%i delay=%i gain=%s samples=%i, then creates exactly one callback for fresh speech",
      async (j, delay, gain, samples) => {
        const { sent, player, reflection } = longReadback(samples);
        const f = await fixture(player);
        await f.present();
        expect(sent).toHaveLength(400);
        f.bridge.inbound(reflection(j, delay, gain));
        await assertEchoRejectedThenSingleCallback(f, 329);
      },
    );

    async function controllerFixture(
      fetchHandler?: (ctx: {
        reqBody: VoiceToolExecutionRequest;
        signal: AbortSignal | undefined;
        req: EventEmitter & {
          aborted: boolean;
          complete: boolean;
          destroyed: boolean;
        };
        res: EventEmitter & {
          writableEnded: boolean;
          writableFinished: boolean;
          finished: boolean;
          destroyed: boolean;
          closed: boolean;
        };
        deliver: () => ReturnType<VoiceBookingController["executeToolCall"]>;
      }) => Promise<Response>,
    ) {
      const sid = randomUUID(),
        scopeId = randomUUID(),
        brandId = `r03-${scopeId}`,
        callId = randomUUID(),
        lineId = randomUUID(),
        profileId = randomUUID();
      await pool.query(
        "INSERT INTO crm.phase1_call_sessions VALUES ($1,'active',now(),now(),$2::jsonb)",
        [callId, JSON.stringify({ callId, callerPhone: "0912345678" })],
      );
      await pool.query(
        "INSERT INTO voice.resource_scope (scope_id,brand_id,granted_by,runtime_mapping) VALUES ($1,$2,'test','{}')",
        [scopeId, brandId],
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
        [sid, callId, scopeId, lineId, profileId],
      );
      await contacts.initializeContacts({
        voiceSessionId: sid,
        callerPhone: "0912345678",
        consentRef: "callback-contact-consent",
      });
      const operationRef = `op_${randomUUID()}`,
        taskRef = `task_${randomUUID()}`;
      const intent = await repository.createOrGetTaskIntent({
        voiceSessionId: sid,
        taskRef,
        operationRef,
        action: "schedule_callback",
        effect: "schedule_callback",
        targetResourceType: "callback",
      });
      const p = await repository.createProposal({
        proposalRef: `prop_${randomUUID()}`,
        voiceSessionId: sid,
        intentId: intent.intentId,
        taskRef,
        operationRef,
        proposalVersion: 1,
        effect: "schedule_callback",
        resourceRefs: [],
        payload: { callbackWindow: "今天稍後", pendingGoal: "確認接送地址" },
        payloadHash: createHash("sha256")
          .update(
            JSON.stringify({
              callbackWindow: "今天稍後",
              pendingGoal: "確認接送地址",
            }),
          )
          .digest("hex"),
        resourceVersions: {},
        policyVersion: "callback-v1",
        locationEvidenceRefs: [],
        authoritativeReadback: "請確認安排回撥以更正接送地址。",
        readbackVersion: "v1",
        confirmationPurpose: "schedule_callback",
        expiresAt: new Date(Date.now() + 180_000).toISOString(),
      });
      const claims: VoiceCapabilityTokenClaims = {
        iss: "drts_voice_capability_issuer",
        aud: "voice-tool-gateway",
        exp: Math.floor(Date.now() / 1000) + 300,
        servicePrincipalId: "external-worker",
        voiceSessionId: sid,
        resourceScopeId: scopeId,
        routeProfileVersion: 1,
        leaseEpoch: 1,
        scopes: ["session_execute"],
      };
      const controller = new VoiceBookingController(
        {} as never,
        {} as never,
        undefined,
        undefined,
        { authenticate: async () => claims } as unknown as VoiceCapabilityGuard,
        new VoiceSessionService(
          sessionRepository,
          undefined,
          undefined,
          retention,
        ),
        repository,
        new VoiceBookingAuthorizationService(repository),
        {} as never,
        undefined,
        undefined,
        undefined,
        contacts,
        sessionRepository,
        {} as never,
        confirmation,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        callbacks,
      );
      const trackedControls: Array<{
        req: EventEmitter;
        res: EventEmitter;
      }> = [];
      const httpClient = new VoiceApiClient(
        {
          baseUrl: "https://fake.invalid",
          fetchImpl: async (_url, init) => {
            const reqBody = voiceToolExecutionRequestSchema.parse(
              JSON.parse(String(init?.body ?? "{}")),
            );
            const req = Object.assign(new EventEmitter(), {
              aborted: false,
              complete: true,
              destroyed: false,
            });
            const res = Object.assign(new EventEmitter(), {
              writableEnded: false,
              writableFinished: false,
              finished: false,
              destroyed: false,
              closed: false,
            });
            trackedControls.push({ req, res });
            const signal = init?.signal as AbortSignal | undefined;
            const onAbort = () => {
              if (!res.writableEnded) {
                res.emit("close");
              }
            };
            signal?.addEventListener("abort", onAbort, { once: true });
            const deliver = () =>
              controller.executeToolCall(
                sid,
                { authorization: "Bearer external-worker-capability" },
                reqBody,
                `req_${randomUUID()}`,
                req,
                res,
              );
            try {
              if (fetchHandler) {
                return await fetchHandler({
                  reqBody,
                  signal,
                  req,
                  res,
                  deliver,
                });
              }
              const envelope = await deliver();
              res.writableEnded = true;
              res.emit("close");
              return Response.json(envelope);
            } finally {
              signal?.removeEventListener("abort", onAbort);
            }
          },
        },
        { getToken: async () => "fixture" },
      );
      const api: Pick<
        VoiceApiClient,
        | "getSession"
        | "issueCapability"
        | "executeToolCall"
        | "markConfirmationReadbackCompleted"
      > = {
        getSession: async () =>
          ({ session: (await repository.findSessionById(sid))! }) as never,
        issueCapability: async () => ({
          token: "external-worker-capability",
          tokenType: "Bearer",
          expiresIn: 300,
          claims,
        }),
        executeToolCall: httpClient.executeToolCall.bind(httpClient),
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
      const bridge = createR03Bridge(sid, api);
      bridges.push(bridge);
      return {
        sid,
        p,
        bridge,
        present: async () => {
          const count = bridge.events.length;
          const result = await bridge.tool({
            name: "present_confirmation",
            args: { proposal_ref: p.proposalRef },
          });
          expect(result.outcome).toBe("ok");
          await bridge.played(count + 1);
          return result;
        },
        respond: (
          ref = p.proposalRef,
          decision: "confirm" | "correct" = "confirm",
        ) =>
          bridge.tool({
            name: "respond_to_confirmation",
            args: { proposal_ref: ref, decision },
          }),
        count: async () =>
          Number(
            (
              await pool.query(
                "SELECT count(*) AS count FROM voice.callback_task WHERE voice_session_id=$1",
                [sid],
              )
            ).rows[0].count,
          ),
        listenerTotal: () =>
          trackedControls.reduce(
            (sum, { req, res }) =>
              sum +
              req.listenerCount("aborted") +
              req.listenerCount("close") +
              res.listenerCount("close"),
            0,
          ),
      };
    }

    it("completes normally through VoiceBookingController despite post-body req close (complete=true) and cleans up listeners in PG", async () => {
      const f = await controllerFixture(async ({ req, res, deliver }) => {
        req.complete = true;
        req.emit("close");
        const envelope = await deliver();
        res.writableEnded = true;
        res.emit("close");
        return Response.json(envelope);
      });
      await f.present();
      f.bridge.speech();
      f.bridge.silence();
      const res = await f.respond();
      expect(res.outcome).toBe("ok");
      expect(
        (await repository.findProposalByRef(f.p.proposalRef))?.status,
      ).toBe("consumed");
      expect(await f.count()).toBe(1);
      expect(f.listenerTotal()).toBe(0);
    });

    it("revokes in-flight confirmation through VoiceBookingController when fetch delivers after new speech onset in PG, then executes fresh answer once", async () => {
      let intercepted = false;
      let deliveryPromise:
        | ReturnType<VoiceBookingController["executeToolCall"]>
        | undefined;
      const f = await controllerFixture(
        async ({ reqBody, signal, deliver }) => {
          if (
            reqBody.toolCall.name === "respond_to_confirmation" &&
            !intercepted
          ) {
            intercepted = true;
            deliveryPromise = deliver();
            deliveryPromise.catch(() => undefined);
            f.bridge.speech(329);
            f.bridge.silence();
            signal?.throwIfAborted();
          }
          return Response.json(await deliver());
        },
      );
      await f.present();
      f.bridge.speech();
      f.bridge.silence();

      const first = await f.respond();
      expect(first).toMatchObject({
        outcome: "pending",
        error_code: "OPERATION_PENDING",
      });
      await expect(deliveryPromise).rejects.toThrow("voice_aborted");
      await pool.query(
        "SELECT voice_session_id FROM voice.session WHERE voice_session_id = $1 FOR UPDATE",
        [f.sid],
      );
      expect(
        (await repository.findActiveSessionConfirmation(f.sid))?.state,
      ).toBe("awaiting_answer");
      expect(
        (await repository.findProposalByRef(f.p.proposalRef))?.status,
      ).toBe("awaiting_confirmation");
      expect(await f.count()).toBe(0);
      expect(f.listenerTotal()).toBe(0);

      expect(f.bridge.requests).toHaveLength(2);
      const second = await f.bridge.tool(
        {
          name: "respond_to_confirmation",
          args: { proposal_ref: f.p.proposalRef, decision: "confirm" },
        } satisfies VoiceAgentToolCall,
        f.bridge.requests[1]!.requestId,
      );
      expect(second.outcome).toBe("ok");
      expect(
        (await repository.findProposalByRef(f.p.proposalRef))?.status,
      ).toBe("consumed");
      expect(await f.count()).toBe(1);
      expect(f.listenerTotal()).toBe(0);
    });

    async function waitForBlockedTransaction(holder: number, target: string) {
      const deadline = Date.now() + 4_000;
      while (Date.now() < deadline) {
        const waiting = await pool.query<{
          pid: number;
          query: string;
          started: string;
        }>(
          `SELECT pid, query, xact_start::text AS started FROM pg_stat_activity
           WHERE datname = current_database()
             AND wait_event_type = 'Lock'
             AND $1::int = ANY(pg_blocking_pids(pid))
             AND query LIKE $2`,
          [holder, `%voice.${target}%`],
        );
        if (waiting.rows[0]) return waiting.rows[0];
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error(`No transaction blocked by ${holder} on voice.${target}`);
    }

    it("rechecks the active confirmation after a competing writer invalidates the locked row without any HTTP abort", async () => {
      const f = await controllerFixture();
      await f.present();
      f.bridge.speech();
      f.bridge.silence();
      const writer = await pool.connect();
      let committed = false;
      try {
        await writer.query("BEGIN");
        const locked = await writer.query<{ holder: number }>(
          `UPDATE voice.confirmation SET state = 'invalidated'
           WHERE voice_session_id = $1 AND state = 'awaiting_answer'
           RETURNING pg_backend_pid() AS holder`,
          [f.sid],
        );
        expect(locked.rowCount).toBe(1);
        const pending = f.respond();
        const waiter = await waitForBlockedTransaction(
          locked.rows[0]!.holder,
          "confirmation",
        );
        await writer.query("COMMIT");
        committed = true;
        expect(await pending).toMatchObject({
          outcome: "rejected",
          error_code: "CONFIRMATION_NOT_ARMED",
        });
        expect(waiter.query).toContain("FOR UPDATE");
        expect(
          await repository.findActiveSessionConfirmation(f.sid),
        ).toBeNull();
        expect(
          (await repository.findProposalByRef(f.p.proposalRef))?.status,
        ).toBe("awaiting_confirmation");
        expect(await f.count()).toBe(0);
      } finally {
        if (!committed) await writer.query("ROLLBACK").catch(() => undefined);
        writer.release();
      }
    });

    it.each(
      ["onset", "provider_onset", "ended"].flatMap((trigger) => [
        [trigger, "session"],
        [trigger, "confirmation"],
      ]),
    )(
      "revokes confirmation blocked on real PG SELECT ... FOR UPDATE when %s disconnects HTTP lifecycle, with zero mutations (voice.%s)",
      async (trigger, target) => {
        let httpSignal: AbortSignal | undefined;
        const f = await controllerFixture(
          async ({ reqBody, signal, deliver }) => {
            if (reqBody.toolCall.name === "respond_to_confirmation")
              httpSignal = signal;
            return Response.json(await deliver());
          },
        );
        await f.present();
        f.bridge.speech();
        f.bridge.silence();

        const lockClient = await pool.connect();
        let rolledBack = false;
        let waiter: Awaited<ReturnType<typeof waitForBlockedTransaction>>;
        try {
          await lockClient.query("BEGIN");
          const locked = await lockClient.query<{ holder: number }>(
            target === "session"
              ? "SELECT pg_backend_pid() AS holder FROM voice.session WHERE voice_session_id = $1 FOR UPDATE"
              : "SELECT pg_backend_pid() AS holder FROM voice.confirmation WHERE voice_session_id = $1 AND state = 'awaiting_answer' FOR UPDATE",
            [f.sid],
          );
          expect(locked.rowCount).toBe(1);
          const pendingRespond = f.respond();

          waiter = await waitForBlockedTransaction(
            locked.rows[0]!.holder,
            target,
          );
          expect(
            (await repository.findActiveSessionConfirmation(f.sid))?.state,
          ).toBe("awaiting_answer");
          expect(
            (await repository.findProposalByRef(f.p.proposalRef))?.status,
          ).toBe("awaiting_confirmation");
          expect(await f.count()).toBe(0);

          if (trigger === "onset") {
            f.bridge.speech(329);
            f.bridge.silence();
          } else if (trigger === "provider_onset") {
            f.bridge.emit({
              kind: "input_speech_started",
              itemId: "pg_ctrl_prov_onset",
            });
          } else {
            f.bridge.emit({
              kind: "ended",
              reason: "closed_by_provider",
            });
          }

          const first = await pendingRespond;
          expect(first).toMatchObject({
            outcome: "pending",
            error_code: "OPERATION_PENDING",
          });

          expect(f.bridge.requests[0]?.signal.aborted).toBe(true);
          expect(httpSignal?.aborted).toBe(true);
          await lockClient.query("ROLLBACK");
          rolledBack = true;
        } finally {
          if (!rolledBack) {
            await lockClient.query("ROLLBACK").catch(() => undefined);
          }
          lockClient.release();
        }

        // HTTP may settle before the service releases its locks. Observe
        // this exact transaction from another connection through completion.
        const deadline = Date.now() + 5_000;
        while (true) {
          const active = await pool.query(
            "SELECT 1 FROM pg_stat_activity WHERE pid = $1 AND xact_start = $2::timestamptz",
            [waiter.pid, waiter.started],
          );
          if (!active.rowCount) break;
          expect(Date.now()).toBeLessThan(deadline);
          await new Promise((r) => setTimeout(r, 25));
        }
        expect(waiter.query).toContain("FOR UPDATE");

        expect(
          (await repository.findActiveSessionConfirmation(f.sid))?.state,
        ).toBe("awaiting_answer");
        expect(
          (await repository.findProposalByRef(f.p.proposalRef))?.status,
        ).toBe("awaiting_confirmation");
        expect(await f.count()).toBe(0);
        expect(f.listenerTotal()).toBe(0);

        if (trigger === "onset") {
          expect(f.bridge.requests).toHaveLength(2);
          const second = await f.bridge.tool(
            {
              name: "respond_to_confirmation",
              args: { proposal_ref: f.p.proposalRef, decision: "confirm" },
            } satisfies VoiceAgentToolCall,
            f.bridge.requests[1]!.requestId,
          );
          expect(second.outcome).toBe("ok");
          expect(
            (await repository.findProposalByRef(f.p.proposalRef))?.status,
          ).toBe("consumed");
          expect(await f.count()).toBe(1);
        } else if (trigger === "provider_onset") {
          f.bridge.speech(329);
          f.bridge.silence();
          expect(f.bridge.requests).toHaveLength(2);
          const second = await f.bridge.tool(
            {
              name: "respond_to_confirmation",
              args: { proposal_ref: f.p.proposalRef, decision: "confirm" },
            } satisfies VoiceAgentToolCall,
            f.bridge.requests[1]!.requestId,
          );
          expect(second.outcome).toBe("ok");
          expect(
            (await repository.findProposalByRef(f.p.proposalRef))?.status,
          ).toBe("consumed");
          expect(await f.count()).toBe(1);
        }
      },
    );

    it("preserves durable PG receipt through VoiceBookingController when HTTP disconnects after API commit, and replays idempotently", async () => {
      let abortedOnce = false;
      const f = await controllerFixture(
        async ({ reqBody, signal, res, deliver }) => {
          const envelope = await deliver();
          if (
            reqBody.toolCall.name === "respond_to_confirmation" &&
            !abortedOnce
          ) {
            abortedOnce = true;
            f.bridge.speech(329);
            f.bridge.silence();
            res.emit("close");
            signal?.throwIfAborted();
          }
          res.writableEnded = true;
          res.emit("close");
          return Response.json(envelope);
        },
      );
      await f.present();
      f.bridge.speech();
      f.bridge.silence();

      const res = await f.respond();
      expect(res).toMatchObject({
        outcome: "pending",
        error_code: "OPERATION_PENDING",
      });
      expect(
        (await repository.findProposalByRef(f.p.proposalRef))?.status,
      ).toBe("consumed");
      expect(await f.count()).toBe(1);
      expect(f.listenerTotal()).toBe(0);

      const replay = await f.respond();
      expect(replay).toMatchObject({
        outcome: "ok",
        data: { idempotent_replay: true },
      });
      expect(await f.count()).toBe(1);
      expect(f.listenerTotal()).toBe(0);
    });
  },
);
