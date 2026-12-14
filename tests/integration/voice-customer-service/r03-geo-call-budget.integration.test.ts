/**
 * R03 F13 / VOICE-R03-GEO-PORTS-WIRING-20261211-DEV-2.
 * DBQA V0147 isolated database + V0148, with two single-connection pools.
 * Synthetic admission rows and workload identity, real capability verification,
 * repositories and Google provider. Only Google's HTTP boundary is replaced.
 * The parent task owns the resolve_location port and passenger readback.
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { VoiceCapabilityGuard } from "../../../apps/api/src/common/auth/voice-capability.guard";
import { VoiceCapabilityService } from "../../../apps/api/src/common/auth/voice-capability.service";
import { DatabaseService } from "../../../apps/api/src/common/db";
import {
  GeoCallScope,
  withGeoCallScope,
} from "../../../apps/api/src/modules/geo/geo.provider";
import { GoogleGeoProvider } from "../../../apps/api/src/modules/geo/google-geo.provider";
import { VoiceBookingRepository } from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import { VoiceGeoCallBudget } from "../../../apps/api/src/modules/voice-booking/voice-geo-call-budget";
import { VoiceSessionRepository } from "../../../apps/api/src/modules/voice-booking/voice-session.repository";
import { VoiceSessionService } from "../../../apps/api/src/modules/voice-booking/voice-session.service";

const require = createRequire(
  new URL("../../../apps/api/package.json", import.meta.url),
);
const { Pool } = require("pg") as typeof import("pg");
type ConnectionPool = InstanceType<typeof Pool>;
const connectionString = process.env.UV_BOOKING_TEST_DATABASE_URL;
const migration = (name: string) =>
  readFileSync(
    new URL(`../../../infra/migrations/${name}`, import.meta.url),
    "utf8",
  );

// Same base dependencies and ordered voice migrations as dbqa-v0147.
async function migrateThroughV0147(pool: ConnectionPool) {
  await pool.query(`CREATE SCHEMA ops; CREATE SCHEMA crm; CREATE SCHEMA admin;
    CREATE FUNCTION admin.touch_updated_at() RETURNS trigger LANGUAGE plpgsql AS
    $$ BEGIN NEW.updated_at = now(); RETURN NEW; END $$;`);
  await pool.query(migration("V0011__phase1_runtime_snapshots.sql"));
  const runtime = migration("V0056__multi_taxi_runtime_compliance_closure.sql");
  await pool.query(
    runtime.slice(
      runtime.indexOf("ALTER TABLE ops.phase1_owned_orders"),
      runtime.indexOf("CREATE INDEX"),
    ),
  );
  for (const name of [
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
  ])
    await pool.query(migration(name));
}

describe.skipIf(!connectionString)(
  "R03 Google Destinations per phone call (PostgreSQL)",
  () => {
    const name = `voice_geo_${randomUUID().replaceAll("-", "")}`;
    const admin = new Pool({ connectionString });
    let created = false;
    let first: ConnectionPool;
    let second: ConnectionPool;
    let legacy: { callId: string; id: string; ended: string };
    const scopeId = randomUUID();
    const lineId = randomUUID();
    const profileId = randomUUID();

    beforeAll(async () => {
      vi.stubEnv("JWT_KEY_RING_JSON", undefined);
      vi.stubEnv("JWT_SECRET", randomUUID());
      await admin.query(`CREATE DATABASE ${name}`);
      created = true;
      const url = new URL(connectionString!);
      url.pathname = `/${name}`;
      first = new Pool({ connectionString: url.toString(), max: 1 });
      second = new Pool({ connectionString: url.toString(), max: 1 });
      await migrateThroughV0147(first);
      const pids = await Promise.all(
        [first, second].map(
          async (pool) =>
            (await pool.query("SELECT pg_backend_pid() AS id")).rows[0].id,
        ),
      );
      expect(pids[0]).not.toEqual(pids[1]);
      await first.query(
        "INSERT INTO voice.resource_scope (scope_id,brand_id,granted_by) VALUES ($1,'test','test')",
        [scopeId],
      );
      await first.query(
        `INSERT INTO voice.line_binding
      (line_binding_id,provider_account_id,dnis,brand_id,operating_profile_id)
      VALUES ($1,'test','test','test','test')`,
        [lineId],
      );
      await first.query(
        "INSERT INTO voice.route_profile (profile_id,version,models,languages) VALUES ($1,1,'{}','[]')",
        [profileId],
      );
      const call = await seedCall();
      legacy = { ...call, ended: await addSession(call.callId) };
      await sessions(first).casUpdateSessionControl(legacy.ended, 1, {
        dialogState: "closed",
      });
      await first.query(migration("V0148__voice_geo_call_budget.sql"));
    }, 60000);

    afterAll(async () => {
      vi.unstubAllEnvs();
      try {
        await Promise.all([first?.end(), second?.end()]);
        if (created) await admin.query(`DROP DATABASE ${name}`);
      } finally {
        await admin.end();
      }
    });

    const sessions = (pool: ConnectionPool) =>
      new VoiceSessionRepository(new DatabaseService(pool));

    async function addSession(callId: string) {
      const id = randomUUID();
      await first.query(
        `INSERT INTO voice.session (voice_session_id,call_id,provider_account_id,provider_call_id,
         resource_scope_id,line_binding_id,route_profile_id,route_profile_version,
         dialog_state,media_state,lease_epoch)
       VALUES ($1,$2,'test',$3,$4,$5,$6,1,'resolving','active',1)`,
        [id, callId, randomUUID(), scopeId, lineId, profileId],
      );
      return id;
    }

    async function seedCall() {
      const callId = `geo-${randomUUID()}`;
      await first.query(
        `INSERT INTO crm.phase1_call_sessions (call_id,status,started_at,updated_at,record)
       VALUES ($1,'active',now(),now(),$2::jsonb)`,
        [
          callId,
          JSON.stringify({
            callId,
            status: "active",
            endedAt: null,
            sourceChannel: "voice_agent",
          }),
        ],
      );
      const id = await addSession(callId);
      // Admission's reverse link can name only one of the forward FK owners.
      await first.query(
        `UPDATE crm.phase1_call_sessions
      SET record = record || jsonb_build_object('voiceSessionId', $2::text) WHERE call_id=$1`,
        [callId, id],
      );
      return { callId, id };
    }

    async function contextFor(id: string) {
      const repository = new VoiceBookingRepository(new DatabaseService(first));
      const session = await repository.findSessionById(id);
      if (!session) throw new Error("Missing synthetic session");
      const resourceScope = await repository.findResourceScopeById(
        session.resourceScopeId,
      );
      if (!resourceScope) throw new Error("Missing synthetic scope");
      const service = new VoiceCapabilityService();
      const { token } = service.issue(
        {
          authMode: "jwt_bearer",
          actorId: "test",
          actorType: "system",
          realm: "system",
          tenantId: null,
          roleFamilies: [],
          roles: [],
          scopes: ["voice:capability:issue"],
          requestId: null,
        },
        {
          voiceSessionId: id,
          resourceScopeId: session.resourceScopeId,
          routeProfileVersion: session.routeProfileVersion,
          leaseEpoch: session.leaseEpoch,
          scopes: ["address_resolve"],
        },
      );
      const claims = await new VoiceCapabilityGuard(
        service,
        repository,
      ).authenticate({
        authorization: `Bearer ${token}`,
      });
      return {
        claims,
        verifiedCallScope: {
          lineBindingId: session.lineBindingId,
          resourceScope,
        },
      };
    }

    type Context = Awaited<ReturnType<typeof contextFor>>;
    function reserve(
      pool: ConnectionPool,
      context: Context,
      requested = 1,
      limit = 3,
    ) {
      return new VoiceGeoCallBudget(
        sessions(pool),
        context,
      ).reserveGoogleDestinations(requested, limit);
    }

    async function usage(callId: string) {
      const result = await second.query(
        "SELECT voice_destinations_used AS used, voice_destinations_limit AS cap FROM crm.phase1_call_sessions WHERE call_id=$1",
        [callId],
      );
      return result.rows[0];
    }

    it("preserves a V0147 close after the terminal session is cleaned up", async () => {
      const removed = await first.query(
        "DELETE FROM voice.session WHERE voice_session_id=$1 AND dialog_state='closed'",
        [legacy.ended],
      );
      expect(removed.rowCount).toBe(1);
      expect(await reserve(second, await contextFor(legacy.id))).toBe(0);
      expect(await usage(legacy.callId)).toEqual({ used: 0, cap: 0 });
    });

    it("serializes partial grants across connections and sibling sessions without charging a different call on the same line", async () => {
      const a = await seedCall();
      const sibling = await addSession(a.callId);
      const b = await seedCall();
      const one = await contextFor(a.id);
      const two = await contextFor(sibling);
      const grants = await Promise.all([
        reserve(first, one, 2),
        reserve(second, two, 2),
      ]);
      expect(grants.sort()).toEqual([1, 2]);
      expect(await usage(a.callId)).toEqual({ used: 3, cap: 3 });
      // Stray identifiers from a tool request cannot redirect a reservation.
      const extra = {
        ...(await contextFor(a.id)),
        args: { voiceSessionId: b.id, callId: b.callId },
      };
      expect(await reserve(second, extra)).toBe(0);
      expect(await reserve(first, await contextFor(b.id), 3)).toBe(3);
    });

    it("fails closed on a busy call without blocking another call or leaving a late charge", async () => {
      const a = await seedCall();
      const b = await seedCall();
      const one = await contextFor(a.id);
      const two = await contextFor(b.id);
      await sessions(first).withTransaction(async (tx) => {
        await tx.query(
          "SELECT call_id FROM crm.phase1_call_sessions WHERE call_id=$1 FOR UPDATE",
          [a.callId],
        );
        expect(await reserve(second, two)).toBe(1);
        expect(await reserve(second, one)).toBe(0);
      });
      expect(await usage(a.callId)).toEqual({ used: 0, cap: 3 });
      expect(await reserve(second, one, 3)).toBe(3);
    });

    it("survives reconnect, a new lease, reverse-link replacement and a higher worker limit", async () => {
      const { id, callId } = await seedCall();
      const original = await contextFor(id);
      expect(await reserve(first, original, 1, 2)).toBe(1);
      const repo = sessions(second);
      await repo.casUpdateSessionControl(id, 1, {
        mediaState: "reconnecting",
        leaseEpoch: 2,
      });
      expect(await reserve(first, original)).toBe(0);
      await repo.casUpdateSessionControl(id, 2, { mediaState: "active" });
      const next = await addSession(callId);
      await first.query(
        `UPDATE crm.phase1_call_sessions SET record=record || jsonb_build_object('voiceSessionId',$2::text)
      WHERE call_id=$1`,
        [callId, next],
      );
      expect(await reserve(second, await contextFor(id), 3)).toBe(1);
      expect(await reserve(first, await contextFor(next))).toBe(0);
      expect(await usage(callId)).toEqual({ used: 2, cap: 2 });
    });

    it("rechecks scope, line, route, owner and the CRM association inside the reservation", async () => {
      const { id, callId } = await seedCall();
      const context = await contextFor(id);
      const { claims, verifiedCallScope } = context;
      for (const mismatch of [
        { voiceSessionId: randomUUID() },
        { resourceScopeId: randomUUID() },
        { routeProfileVersion: 2 },
        { leaseEpoch: 2 },
      ]) {
        expect(
          await reserve(first, {
            ...context,
            claims: { ...claims, ...mismatch },
          }),
        ).toBe(0);
      }
      expect(
        await reserve(second, {
          ...context,
          verifiedCallScope: {
            ...verifiedCallScope,
            lineBindingId: randomUUID(),
          },
        }),
      ).toBe(0);
      await first.query(
        "UPDATE voice.resource_scope SET status='revoked' WHERE scope_id=$1",
        [scopeId],
      );
      try {
        expect(await reserve(second, context)).toBe(0);
      } finally {
        await first.query(
          "UPDATE voice.resource_scope SET status='active' WHERE scope_id=$1",
          [scopeId],
        );
      }
      const repo = sessions(first);
      await repo.casUpdateSessionControl(id, 1, { controlOwner: "human" });
      expect(await reserve(second, context)).toBe(0);
      await repo.casUpdateSessionControl(id, 2, { controlOwner: "ai" });
      // This reverse FK is valid in isolation, but points at a different call.
      const other = await seedCall();
      const unrelated = await addSession(other.callId);
      await first.query(
        `UPDATE crm.phase1_call_sessions SET record=record || jsonb_build_object('voiceSessionId',$2::text)
      WHERE call_id=$1`,
        [callId, unrelated],
      );
      expect(await reserve(second, context)).toBe(0);
      expect(await usage(callId)).toEqual({ used: 0, cap: 3 });
      expect(await usage(other.callId)).toEqual({ used: 0, cap: 3 });
    });

    it("seals the call on the real session close even while the CRM snapshot and sibling stay active", async () => {
      const { id, callId } = await seedCall();
      const context = await contextFor(id);
      const sibling = await addSession(callId);
      const other = await contextFor(sibling);
      expect(await reserve(first, context)).toBe(1);
      const service = new VoiceSessionService(sessions(second));
      expect((await service.closeSession(id, 1)).dialogState).toBe("closed");
      expect(await reserve(first, context)).toBe(0);
      expect(await reserve(second, other)).toBe(0);
      expect(await usage(callId)).toEqual({ used: 1, cap: 0 });
    });

    it("keeps the terminal fence after an ended session is purged and replaced", async () => {
      const { id, callId } = await seedCall();
      const ended = await addSession(callId);
      await sessions(first).casUpdateSessionControl(ended, 1, {
        mediaState: "ended",
      });
      const removed = await first.query(
        "DELETE FROM voice.session WHERE voice_session_id=$1",
        [ended],
      );
      expect(removed.rowCount).toBe(1);
      expect(await reserve(second, await contextFor(id))).toBe(0);
      expect(
        await reserve(first, await contextFor(await addSession(callId))),
      ).toBe(0);
      expect(await usage(callId)).toEqual({ used: 0, cap: 0 });
    });

    it.each(["closed", "endedAt"])(
      "seals CRM %s despite a late active snapshot",
      async (reason) => {
        const { id, callId } = await seedCall();
        const context = await contextFor(id);
        await first.query(
          `UPDATE crm.phase1_call_sessions SET status=$2, record=record || $3::jsonb WHERE call_id=$1`,
          [
            callId,
            reason === "closed" ? "closed" : "active",
            reason === "endedAt" ? { endedAt: new Date().toISOString() } : {},
          ],
        );
        expect(await reserve(second, context)).toBe(0);
        await first.query(
          `UPDATE crm.phase1_call_sessions SET status='active', record=record - 'endedAt' WHERE call_id=$1`,
          [callId],
        );
        expect(await reserve(second, context)).toBe(0);
        expect(await usage(callId)).toEqual({ used: 0, cap: 0 });
      },
    );

    it("retains geocodes and charges failed Destinations across reconstructed providers and real DB failures", async () => {
      const { id, callId } = await seedCall();
      const context = await contextFor(id);
      const posts: string[] = [];
      const http: typeof fetch = async (url, init) => {
        if (
          String(url).startsWith(
            "https://maps.googleapis.com/maps/api/geocode/json?",
          )
        ) {
          return Response.json({
            status: "OK",
            results: [
              {
                place_id: "test",
                formatted_address: "測試大樓",
                types: ["premise"],
                geometry: { location: { lat: 25, lng: 121 } },
              },
            ],
          });
        }
        posts.push(String(url));
        if (init?.method !== "POST" || posts.length === 1)
          return Response.json({}, { status: 503 });
        return Response.json({
          destinations: [
            {
              primary: { place: "places/test" },
              entrances: [{ location: { latitude: 25.1, longitude: 121.1 } }],
            },
          ],
        });
      };
      function search(pool: ConnectionPool, identity: Context) {
        const provider = new GoogleGeoProvider(http, {
          GOOGLE_MAPS_GEOCODING_API_KEY: "synthetic",
          GOOGLE_MAPS_DESTINATIONS_ENABLED: "true",
          GOOGLE_MAPS_DESTINATIONS_MAX_REQUESTS_PER_CALL: "2",
        });
        const scope = new GeoCallScope(
          new VoiceGeoCallBudget(sessions(pool), identity),
        );
        return withGeoCallScope(scope, () =>
          provider.search({ q: "測試大樓" }),
        );
      }
      const failed = await search(first, context);
      expect(failed.candidates[0]).toMatchObject({
        placeId: "test",
        location: { lat: 25, lng: 121 },
      });
      expect(
        failed.candidates[0]?.metadata?.pickupPointOptions,
      ).toBeUndefined();
      expect(posts).toHaveLength(1);
      expect(await usage(callId)).toEqual({ used: 1, cap: 2 });

      // Same backend (max: 1). PostgreSQL rejects the lock/write, then a
      // subsequent writable transaction can spend the remaining one attempt.
      await second.query("SET default_transaction_read_only = on");
      try {
        expect((await search(second, context)).candidates).toEqual(
          failed.candidates,
        );
      } finally {
        await second.query("RESET default_transaction_read_only");
      }
      const unknown = {
        ...context,
        claims: { ...context.claims, voiceSessionId: randomUUID() },
      };
      expect((await search(first, unknown)).candidates).toEqual(
        failed.candidates,
      );
      expect(posts).toHaveLength(1);
      const enriched = await search(second, await contextFor(id));
      expect(enriched.candidates[0]?.metadata?.pickupPointOptions).toHaveLength(
        1,
      );
      const exhausted = await search(first, await contextFor(id));
      expect(exhausted.candidates).toEqual(failed.candidates);
      expect(posts).toEqual(
        Array(2).fill("https://geocode.googleapis.com/v4/geocode/destinations"),
      );
      expect(await usage(callId)).toEqual({ used: 2, cap: 2 });
    });
  },
);
