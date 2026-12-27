import { createHash, randomUUID, randomBytes } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { VoiceCapabilityService } from "../../../../apps/api/src/common/auth";
import { VoiceBookingRepository } from "../../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import { VoiceLineScopeService } from "../../../../apps/api/src/modules/voice-booking/voice-line-scope.service";
import { VoicePbxAdmissionService } from "../../../../apps/api/src/modules/voice-booking/voice-pbx-admission.service";
import { effects } from "../provider/full-booking/database";
import { verifyBooking } from "./booking-probe";
import { withVoiceAudioDatabase } from "./postgres-run";
import { seedVoiceAudioRun } from "./run-fixture";
// @ts-expect-error -- untyped ESM harness module
import { readConcurrentCall } from "./concurrent-calls.mjs";
const hash = (v: string) => createHash("sha256").update(v).digest("hex");
afterEach(() => {
  vi.unstubAllEnvs();
});
it.skipIf(process.env.VOICE_AUDIO_HOSTED_PG !== "1")(
  "joins a single committed booking in a read-only snapshot and rejects a cross-call recording even with the same totals",
  async () => {
    await withVoiceAudioDatabase(process.env, async (run) => {
      const db = run.database;
      const fixture = await seedVoiceAudioRun(run);
      const snapshot = () =>
        db.withTransaction(async (tx) => {
          await tx.query(
            "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY",
          );
          return readConcurrentCall(tx, effects);
        });
      await expect(snapshot()).rejects.toThrow("not_single_linked_session");
      vi.stubEnv("VOICE_PBX_ROUTE_PROFILE_ID", fixture.routeProfileId);
      vi.stubEnv(
        "VOICE_PBX_ROUTE_PROFILE_VERSION",
        String(fixture.routeProfileVersion),
      );
      vi.stubEnv(
        "JWT_KEY_RING_JSON",
        JSON.stringify([
          {
            kid: "local-concurrency",
            status: "active",
            algorithm: "HS256",
            privateKey: randomBytes(32).toString("hex"),
          },
        ]),
      );
      const voice = new VoiceBookingRepository(db);
      const providerCallId = "concurrent-test-" + randomUUID();
      const admission = await new VoicePbxAdmissionService(
        new VoiceLineScopeService(voice),
        voice,
        new VoiceCapabilityService(),
      ).admitCall(
        {
          authMode: "bootstrap_headers",
          actorType: "system",
          realm: "system",
          actorId: fixture.providerAccountId,
          principalId: fixture.providerAccountId,
          tenantId: null,
          roleFamilies: [],
          roles: [],
          scopes: ["voice:capability:issue"],
          requestId: null,
        },
        {
          providerAccountId: fixture.providerAccountId,
          dnis: fixture.dnis,
          providerCallId,
        },
      );
      await verifyBooking(run, fixture, admission);
      const { rows } = await db.query<{
        call_id: string;
        order_id: string;
        dispatch_job_id: string;
      }>(
        "SELECT o.call_id, o.order_id, j.dispatch_job_id FROM ops.phase1_owned_orders o JOIN ops.phase1_dispatch_jobs j ON j.order_id=o.order_id",
      );
      expect(rows).toHaveLength(1);
      const identity = rows[0]!;
      const expected = await effects(run);
      expect(Object.values(expected)).toEqual(Array(7).fill(1));
      const actual = await snapshot();
      expect(actual).toMatchObject({
        effects: expected,
        providerCallIdSha256: hash(providerCallId),
        callIdSha256: hash(identity.call_id),
        voiceSessionIdSha256: hash(admission.sessionId),
        orderIdSha256: hash(identity.order_id),
        dispatchJobIdSha256: hash(identity.dispatch_job_id),
        recordingIdSha256: hash("recording-" + identity.call_id),
        callEnds: 1,
        // verifyBooking uses a pre-booking recorder job AND a separate close job.
        // It cannot be used as a successful single-recorder SIP observation.
        recordingJobs: 2,
        finalizations: 0,
      });
      // Leave all seven counts and the completed call event untouched. Vary only
      // the leg on the private run DB, including an unrelated second carrier.
      const leg = await db.query<{
        leg_id: string;
        ended: string | null;
        ended_valid: boolean;
      }>(`
       SELECT leg_id,ended_at::text AS ended, ended_at IS NOT NULL AND ended_at>=started_at AS ended_valid
       FROM voice.call_leg WHERE leg_role='inbound_carrier'`);
      expect(leg.rows).toHaveLength(1);
      const original = leg.rows[0]!;
      expect(actual.carrierEnded).toBe(original.ended_valid);
      const update = async (value: string | null) => {
        await db.query(
          "UPDATE voice.call_leg SET ended_at=started_at+$2::interval WHERE leg_id=$1",
          [original.leg_id, value],
        );
      };
      const verifyLeg = async (expectedEnd: boolean) => {
        expect(await snapshot()).toMatchObject({
          carrierEnded: expectedEnd,
          callEnds: 1,
          effects: expected,
        });
      };
      await update("1 second");
      await verifyLeg(true);
      await update(null);
      await verifyLeg(false);
      await update("-1 second");
      await verifyLeg(false);
      await update("1 second");
      await db.query(
        "UPDATE voice.call_leg SET provider_leg_id=$2 WHERE leg_id=$1",
        [original.leg_id, "different-" + randomUUID()],
      );
      await verifyLeg(false);
      await db.query(
        "UPDATE voice.call_leg SET provider_leg_id=$2 WHERE leg_id=$1",
        [original.leg_id, providerCallId],
      );
      const extra = randomUUID();
      await db.query(
        `INSERT INTO voice.call_leg(leg_id,voice_session_id,provider_account_id,provider_leg_id,leg_role,started_at,ended_at)
        SELECT $2, voice_session_id,provider_account_id,$3,leg_role,started_at,ended_at FROM voice.call_leg WHERE leg_id=$1`,
        [original.leg_id, extra, "extra-" + randomUUID()],
      );
      await verifyLeg(false);
      await db.query("DELETE FROM voice.call_leg WHERE leg_id=$1", [extra]);
      await verifyLeg(true);
      await db.query(
        "UPDATE voice.call_leg SET ended_at=$2::timestamptz WHERE leg_id=$1",
        [original.leg_id, original.ended],
      );
      const serialized = JSON.stringify(actual);
      for (const value of [
        admission.sessionId,
        providerCallId,
        ...Object.values(identity),
      ])
        expect(serialized.includes(value)).toBe(false);
      await expect(
        db.withTransaction((tx) => readConcurrentCall(tx, effects)),
      ).rejects.toThrow("read_only_snapshot_required");
      await db.query(
        "UPDATE ops.phase1_owned_orders SET record=jsonb_set(record,'{recordingId}',to_jsonb($1::text)) WHERE order_id=$2",
        ["other-" + randomUUID(), identity.order_id],
      );
      expect(await effects(run)).toEqual(expected);
      await expect(snapshot()).rejects.toThrow("unlinked_dispatch");
    });
  },
  240000,
);
