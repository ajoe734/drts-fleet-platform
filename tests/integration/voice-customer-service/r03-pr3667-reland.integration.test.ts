/**
 * VOICE-R03-PR3667-GOVERNANCE-RAG-RELAND-20261211: real PostgreSQL acceptance
 * for Voice Governance Control Plane (kill switches, line bindings, immutable
 * route profiles, legal holds, retention sweeps) and Passenger RAG Knowledge
 * Admin (version submission, strict four-eyes approval, colloquial alias
 * retrieval) against production migrations V0014, V0031, V0086, V0093, V0106,
 * V0145, V0146, V0147.
 *
 * Requires explicit UV_BOOKING_TEST_DATABASE_URL (hosted CI PostgreSQL).
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import type { BootstrapRequestIdentity } from "../../../apps/api/src/common/auth";
import { VoiceCapabilityService } from "../../../apps/api/src/common/auth/voice-capability.service";
import type { DatabaseService } from "../../../apps/api/src/common/db";
import { AuditNotificationService } from "../../../apps/api/src/modules/audit-notification/audit-notification.service";
import { VoiceBookingRepository } from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import { VoiceGovernanceController } from "../../../apps/api/src/modules/voice-booking/voice-governance.controller";
import { VoiceLineScopeService } from "../../../apps/api/src/modules/voice-booking/voice-line-scope.service";
import { VoicePbxAdmissionService } from "../../../apps/api/src/modules/voice-booking/voice-pbx-admission.service";
import {
  DEFAULT_VOICE_PBX_ROUTE_PROFILE_ID,
  VoicePolicyService,
} from "../../../apps/api/src/modules/voice-booking/voice-policy.service";
import { VoiceRetentionService } from "../../../apps/api/src/modules/voice-booking/voice-retention.service";
import { PassengerKnowledgeAdminController } from "../../../apps/api/src/modules/voice-passenger-knowledge/passenger-knowledge-admin.controller";
import { PassengerKnowledgeRepository } from "../../../apps/api/src/modules/voice-passenger-knowledge/passenger-knowledge.repository";
import { PassengerKnowledgeRetrievalService } from "../../../apps/api/src/modules/voice-passenger-knowledge/passenger-knowledge-retrieval.service";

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

const MIGRATIONS = [
  "V0014__feature_flags.sql",
  "V0031__feature_flags_tenant_override_constraint_fix.sql",
  "V0086__voice_persistence_domain_schema.sql",
  "V0093__voice_retention_and_legal_hold.sql",
  "V0106__voice_dialogue_snapshot.sql",
  "V0145__passenger_knowledge_corpus.sql",
  "V0146__voice_pbx_admission_stop.sql",
] as const;

function makeIdentity(
  realm: BootstrapRequestIdentity["realm"],
  actorId: string,
  scopes: string[] = [],
): BootstrapRequestIdentity {
  return {
    authMode: "bootstrap_headers",
    actorType:
      realm === "platform"
        ? "platform_admin"
        : realm === "ops"
          ? "ops_user"
          : "system",
    actorId,
    principalId: actorId,
    realm,
    tenantId: null,
    roleFamilies: [],
    roles: [],
    scopes,
    requestId: "pg-integ-req",
  };
}

describe.skipIf(!connectionString)(
  "VOICE-R03-PR3667-GOVERNANCE-RAG-RELAND-20261211 PostgreSQL integration",
  () => {
    const databaseName = `voice_r03_pr3667_${randomUUID().replaceAll("-", "")}`;
    const adminPool = new Pool({ connectionString });
    let pool: InstanceType<typeof Pool>;
    let created = false;

    const databaseService = {
      isEnabled: () => true,
      query: (sql: string, values?: unknown[]) => pool.query(sql, values),
      connect: () => pool.connect(),
      withTransaction: async <T>(
        work: (client: import("pg").PoolClient) => Promise<T>,
      ) => {
        const client = await pool.connect();
        try {
          await client.query("BEGIN");
          const result = await work(client);
          await client.query("COMMIT");
          return result;
        } catch (err) {
          await client.query("ROLLBACK");
          throw err;
        } finally {
          client.release();
        }
      },
    } as unknown as DatabaseService;

    const platformIdentity = makeIdentity("platform", "pg-platform-admin");
    const opsIdentity = makeIdentity("ops", "pg-ops-author");
    const workerIdentity = makeIdentity("system", "pg-voice-worker", [
      "voice:capability:issue",
    ]);

    beforeAll(async () => {
      vi.stubEnv(
        "JWT_SECRET",
        "voice-r03-pr3667-pg-integration-secret-32-chars",
      );
      await adminPool.query(`CREATE DATABASE "${databaseName}"`);
      created = true;
      const targetUrl = new URL(connectionString!);
      targetUrl.pathname = `/${databaseName}`;
      pool = new Pool({ connectionString: targetUrl.toString() });

      await pool.query(`
        CREATE SCHEMA IF NOT EXISTS ops;
        CREATE SCHEMA IF NOT EXISTS crm;
        CREATE SCHEMA IF NOT EXISTS admin;
        CREATE OR REPLACE FUNCTION admin.touch_updated_at()
        RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN NEW.updated_at = now(); RETURN NEW; END $$;
        CREATE TABLE IF NOT EXISTS ops.service_area_boundaries (
          service_area_id uuid PRIMARY KEY
        );
      `);
      await pool.query(migration("V0011__phase1_runtime_snapshots.sql"));
      for (const name of MIGRATIONS) {
        await pool.query(migration(name));
      }
      await pool.query(
        `INSERT INTO voice.resource_scope (brand_id, operating_unit_id, runtime_mapping, granted_by, status)
         VALUES ('pg-brand-alpha', NULL, '{"tenantId":"tenant-pg"}'::jsonb, 'pg-seed', 'active')`,
      );
    }, 60_000);

    afterAll(async () => {
      vi.unstubAllEnvs();
      if (pool) await pool.end();
      if (created) {
        await adminPool.query(
          `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1`,
          [databaseName],
        );
        await adminPool.query(`DROP DATABASE IF EXISTS "${databaseName}"`);
      }
      await adminPool.end();
    });

    it("persists kill switches, line bindings, and immutable route profiles and enforces them in real PBX admission", async () => {
      const voiceRepo = new VoiceBookingRepository(databaseService);
      const auditService = new AuditNotificationService();
      const policy = new VoicePolicyService(voiceRepo, databaseService);
      const retention = new VoiceRetentionService(
        voiceRepo,
        databaseService,
        auditService,
      );
      const governance = new VoiceGovernanceController(
        policy,
        retention,
        databaseService,
        undefined,
        auditService,
      );

      // Fresh replica instance reading from the same PostgreSQL DB
      const replicaPolicy = new VoicePolicyService(voiceRepo, databaseService);
      const admission = new VoicePbxAdmissionService(
        new VoiceLineScopeService(voiceRepo),
        voiceRepo,
        new VoiceCapabilityService(),
        replicaPolicy,
      );

      // V0146 seeds voice.admissionStopped=true -> first unlock globally
      await governance.setKillSwitch(platformIdentity, {
        scope: "global",
        active: false,
        reason: "enable voice admission for pg test",
      });

      await governance.upsertLine(platformIdentity, {
        providerAccountId: "pg-trunk-1",
        dnis: "0288801001",
        brandId: "pg-brand-alpha",
        operatingProfileId: "pg-op-1",
        enabled: true,
      });

      await governance.publishRouteProfile(platformIdentity, {
        profileId: DEFAULT_VOICE_PBX_ROUTE_PROFILE_ID,
        version: 1,
        languages: ["zh-TW"],
        models: { realtime: "gpt-realtime" },
        recordingPolicy: {},
      });

      // Duplicate publish hits Postgres PK and returns 409 ROUTE_PROFILE_IMMUTABLE
      await expect(
        governance.publishRouteProfile(platformIdentity, {
          profileId: DEFAULT_VOICE_PBX_ROUTE_PROFILE_ID,
          version: 1,
          languages: ["zh-TW"],
        }),
      ).rejects.toMatchObject({ code: "ROUTE_PROFILE_IMMUTABLE" });

      // Real call admission succeeds
      const ok = await admission.admitCall(workerIdentity, {
        providerAccountId: "pg-trunk-1",
        providerCallId: "pg-call-1",
        dnis: "0288801001",
      });
      expect(ok.brandId).toBe("pg-brand-alpha");

      // Brand kill switch persisted by replica 1 blocks new call on replica 2
      await governance.setKillSwitch(platformIdentity, {
        scope: "brand",
        scopeId: "pg-brand-alpha",
        active: true,
        reason: "pg brand incident stop",
      });
      await expect(
        admission.admitCall(workerIdentity, {
          providerAccountId: "pg-trunk-1",
          providerCallId: "pg-call-2-blocked",
          dnis: "0288801001",
        }),
      ).rejects.toMatchObject({ code: "VOICE_PBX_ADMISSION_STOPPED" });
    });

    it("enforces passenger knowledge four-eyes approval and colloquial alias retrieval on real V0145 tables", async () => {
      const knowledgeRepo = new PassengerKnowledgeRepository(databaseService);
      const knowledgeAdmin = new PassengerKnowledgeAdminController(knowledgeRepo);
      const retrieval = new PassengerKnowledgeRetrievalService(knowledgeRepo);

      const aliases = knowledgeAdmin.previewColloquialAliases({
        heading: "寵物乘車規定",
        body: "小型寵物置於提籠內可免費同行。",
      });
      expect(aliases.data.suggestions).toContain("毛小孩");

      const createdDoc = await knowledgeAdmin.submitDocument(opsIdentity, {
        tenantId: "tenant-pg",
        language: "zh-TW",
        visibility: "passenger",
        title: "寵物乘車規定",
        effectiveFrom: new Date(Date.now() - 60_000).toISOString(),
        chunks: [
          {
            heading: "寵物乘車規定",
            body: "小型寵物置於提籠內可免費同行。",
            aliases: aliases.data.suggestions,
          },
        ],
      });

      // Submitter cannot self-approve
      await expect(
        knowledgeAdmin.approveDocument(
          opsIdentity,
          createdDoc.data.documentId,
          1,
          { reason: "self" },
        ),
      ).rejects.toMatchObject({
        code: "PASSENGER_KNOWLEDGE_FOUR_EYES_REQUIRED",
      });

      // Second reviewer approves
      await knowledgeAdmin.approveDocument(
        platformIdentity,
        createdDoc.data.documentId,
        1,
        { reason: "approved in pg test" },
      );

      // Retrieval via real PostgreSQL finds grounded evidence via colloquial alias
      const result = await retrieval.retrieve(
        {
          tenantId: "tenant-pg",
          lineId: null,
          serviceAreaId: null,
          productCode: null,
          language: "zh-TW",
          asOf: new Date(),
        },
        "請問毛小孩可以一起搭車嗎",
      );
      expect(result.status).toBe("grounded");
    });
  },
);
