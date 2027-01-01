import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const apiRequire = createRequire(
  new URL("../../../apps/api/package.json", import.meta.url),
);
const { Reflector } = apiRequire("@nestjs/core");

import {
  AUTH_ALLOWED_REALMS_KEY,
  BootstrapAuthGuard,
  type BootstrapRequestIdentity,
} from "../../../apps/api/src/common/auth";
import { VoiceCapabilityService } from "../../../apps/api/src/common/auth/voice-capability.service";
import type { DatabaseService } from "../../../apps/api/src/common/db";
import { AuditNotificationService } from "../../../apps/api/src/modules/audit-notification/audit-notification.service";
import type {
  VoiceBookingRepository,
  VoiceQueryExecutor,
} from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import { VoiceGovernanceController } from "../../../apps/api/src/modules/voice-booking/voice-governance.controller";
import { VoiceLineScopeService } from "../../../apps/api/src/modules/voice-booking/voice-line-scope.service";
import { VoicePbxAdmissionService } from "../../../apps/api/src/modules/voice-booking/voice-pbx-admission.service";
import {
  DEFAULT_VOICE_PBX_ROUTE_PROFILE_ID,
  VOICE_ADMISSION_STOP_FLAG,
  VoicePolicyService,
} from "../../../apps/api/src/modules/voice-booking/voice-policy.service";
import { VoiceRetentionService } from "../../../apps/api/src/modules/voice-booking/voice-retention.service";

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
          : realm === "system"
            ? "system"
            : "tenant_admin",
    actorId,
    principalId: actorId,
    realm,
    tenantId: realm === "tenant" ? "tenant-alpha" : null,
    roleFamilies: [],
    roles: [],
    scopes,
    requestId: "req-test-001",
  };
}

const platformIdentity = makeIdentity("platform", "platform-op-1");
const opsIdentity = makeIdentity("ops", "ops-user-1");
const workerIdentity = makeIdentity("system", "voice-worker-1", [
  "voice:capability:issue",
]);

/**
 * In-process SQL state double replacing ONLY the database execution boundary.
 * Every service/controller/policy/retention/admission method executes its real
 * production code path.
 */
function createGovernanceDbHarness() {
  const flags = new Map<
    string,
    {
      flag_key: string;
      enabled: boolean;
      description: string;
      updated_at: Date;
    }
  >([
    [
      VOICE_ADMISSION_STOP_FLAG,
      {
        flag_key: VOICE_ADMISSION_STOP_FLAG,
        enabled: false,
        description: "seed allowed",
        updated_at: new Date(),
      },
    ],
  ]);

  const lineBindings = new Map<
    string,
    {
      line_binding_id: string;
      provider_account_id: string;
      dnis: string;
      brand_id: string;
      operating_profile_id: string;
      queue_id: string | null;
      enabled: boolean;
      version: number;
      updated_at: Date;
    }
  >();

  const resourceScopes = new Map<
    string,
    {
      scope_id: string;
      brand_id: string;
      operating_unit_id: string | null;
      runtime_mapping: Record<string, unknown>;
      granted_by: string;
      status: string;
      version: number;
      created_at: Date;
    }
  >([
    [
      "brand-alpha",
      {
        scope_id: "22222222-2222-4222-8222-222222222221",
        brand_id: "brand-alpha",
        operating_unit_id: null,
        runtime_mapping: { tenantId: "tenant-alpha" },
        granted_by: "platform-seed",
        status: "active",
        version: 1,
        created_at: new Date(),
      },
    ],
    [
      "brand-beta",
      {
        scope_id: "22222222-2222-4222-8222-222222222222",
        brand_id: "brand-beta",
        operating_unit_id: null,
        runtime_mapping: { tenantId: "tenant-beta" },
        granted_by: "platform-seed",
        status: "active",
        version: 1,
        created_at: new Date(),
      },
    ],
  ]);

  const routeProfiles = new Map<
    string,
    {
      profile_id: string;
      version: number;
      models: Record<string, unknown>;
      languages: string[];
      retry_policy: Record<string, unknown>;
      capabilities: Record<string, unknown>;
      recording_policy: Record<string, unknown>;
      human_fallback: Record<string, unknown>;
      created_at: Date;
    }
  >();

  const legalHolds = new Map<
    string,
    {
      hold_id: string;
      case_number: string;
      evidence_family: string;
      subject_ref: string;
      reason_code: string;
      notes: string | null;
      status: string;
      placed_by: string;
      placed_at: Date;
      released_by: string | null;
      released_at: Date | null;
    }
  >();

  const dialogueSnapshots = new Map<
    string,
    {
      snapshot_id: string;
      voice_session_id: string;
      session_version: number;
      input_epoch: number;
      media_epoch: number;
      turn_id: string;
      retention_expires_at: Date;
    }
  >();

  const purgeReceipts = new Map<string, Record<string, unknown>>();
  const retentionExecutions: Array<Record<string, unknown>> = [];
  const sessions = new Map<string, Record<string, unknown>>();
  const legs = new Map<string, Record<string, unknown>>();
  const admissions = new Map<string, Record<string, unknown>>();

  const query = vi.fn(async (sql: string, values: unknown[] = []) => {
    const text = sql.replace(/\s+/g, " ").trim();

    if (text.startsWith("SET LOCAL")) {
      return { rows: [], rowCount: 0 };
    }

    if (text.startsWith("INSERT INTO admin.feature_flags")) {
      const [flagKey, enabled, description] = values as [
        string,
        boolean,
        string,
      ];
      const row = {
        flag_key: flagKey,
        enabled,
        description,
        updated_at: new Date(),
      };
      flags.set(flagKey, row);
      return { rows: [row], rowCount: 1 };
    }

    if (
      text.includes("FROM admin.feature_flags") &&
      text.includes("flag_key = $1 AND tenant_id IS NULL FOR SHARE")
    ) {
      const row = flags.get(String(values[0]));
      return {
        rows: row ? [{ enabled: row.enabled }] : [],
        rowCount: row ? 1 : 0,
      };
    }

    if (
      text.includes("FROM admin.feature_flags") &&
      text.includes("flag_key = ANY($1::text[])")
    ) {
      const keys = (values[0] as string[]) ?? [];
      const rows = keys
        .map((key) => flags.get(key))
        .filter((row): row is NonNullable<typeof row> => Boolean(row))
        .map((row) => ({ flag_key: row.flag_key, enabled: row.enabled }));
      return { rows, rowCount: rows.length };
    }

    if (
      text.includes("FROM admin.feature_flags") &&
      text.includes("flag_key LIKE $2")
    ) {
      const exactKey = String(values[0]);
      const prefix = String(values[1]).replace(/%$/, "");
      const rows = Array.from(flags.values())
        .filter(
          (row) => row.flag_key === exactKey || row.flag_key.startsWith(prefix),
        )
        .sort((a, b) => a.flag_key.localeCompare(b.flag_key));
      return { rows, rowCount: rows.length };
    }

    if (text.startsWith("INSERT INTO voice.line_binding")) {
      const [
        providerAccountId,
        dnis,
        brandId,
        operatingProfileId,
        queueId,
        enabled,
      ] = values as [string, string, string, string, string | null, boolean];
      const existing = Array.from(lineBindings.values()).find(
        (b) =>
          b.provider_account_id === providerAccountId &&
          b.dnis === dnis &&
          b.enabled,
      );
      if (existing && enabled) {
        existing.brand_id = brandId;
        existing.operating_profile_id = operatingProfileId;
        existing.queue_id = queueId;
        existing.enabled = enabled;
        existing.version += 1;
        existing.updated_at = new Date();
        return { rows: [existing], rowCount: 1 };
      }
      const row = {
        line_binding_id: randomUUID(),
        provider_account_id: providerAccountId,
        dnis,
        brand_id: brandId,
        operating_profile_id: operatingProfileId,
        queue_id: queueId,
        enabled,
        version: 1,
        updated_at: new Date(),
      };
      lineBindings.set(row.line_binding_id, row);
      return { rows: [row], rowCount: 1 };
    }

    if (text.startsWith("UPDATE voice.line_binding")) {
      const [lineBindingId, enabled] = values as [string, boolean];
      const row = lineBindings.get(lineBindingId);
      if (!row) return { rows: [], rowCount: 0 };
      row.enabled = enabled;
      row.version += 1;
      row.updated_at = new Date();
      return { rows: [row], rowCount: 1 };
    }

    if (text.includes("FROM voice.line_binding")) {
      const rows = Array.from(lineBindings.values());
      return { rows, rowCount: rows.length };
    }

    if (text.includes("FROM voice.resource_scope")) {
      const rows = Array.from(resourceScopes.values());
      return { rows, rowCount: rows.length };
    }

    if (text.startsWith("INSERT INTO voice.route_profile")) {
      const [
        profileId,
        version,
        models,
        languages,
        retryPolicy,
        capabilities,
        recordingPolicy,
        humanFallback,
      ] = values as [
        string,
        number,
        string,
        string,
        string,
        string,
        string,
        string,
      ];
      const key = `${profileId}:${version}`;
      if (routeProfiles.has(key)) {
        const err = new Error("duplicate key value violates unique constraint");
        (err as { code?: string }).code = "23505";
        throw err;
      }
      const row = {
        profile_id: profileId,
        version,
        models: JSON.parse(models),
        languages: JSON.parse(languages),
        retry_policy: JSON.parse(retryPolicy),
        capabilities: JSON.parse(capabilities),
        recording_policy: JSON.parse(recordingPolicy),
        human_fallback: JSON.parse(humanFallback),
        created_at: new Date(),
      };
      routeProfiles.set(key, row);
      return { rows: [row], rowCount: 1 };
    }

    if (
      text.includes("FROM voice.route_profile") &&
      text.includes("WHERE profile_id = $1 AND version = $2")
    ) {
      const row = routeProfiles.get(`${values[0]}:${values[1]}`);
      return {
        rows: row ? [{ profile_id: row.profile_id, version: row.version }] : [],
        rowCount: row ? 1 : 0,
      };
    }

    if (text.includes("FROM voice.route_profile")) {
      const rows = Array.from(routeProfiles.values());
      return { rows, rowCount: rows.length };
    }

    if (text.startsWith("SELECT profile.recording_policy")) {
      const session = Array.from(sessions.values()).find(
        (s) => s.voice_session_id === values[0],
      );
      const profile = session
        ? routeProfiles.get(
            `${session.route_profile_id}:${session.route_profile_version}`,
          )
        : undefined;
      return {
        rows: profile ? [{ recording_policy: profile.recording_policy }] : [],
        rowCount: profile ? 1 : 0,
      };
    }

    if (text.startsWith("INSERT INTO voice.legal_hold")) {
      const [
        caseNumber,
        evidenceFamily,
        subjectRef,
        reasonCode,
        notes,
        placedBy,
      ] = values as [string, string, string, string, string | null, string];
      const row = {
        hold_id: randomUUID(),
        case_number: caseNumber,
        evidence_family: evidenceFamily,
        subject_ref: subjectRef,
        reason_code: reasonCode,
        notes,
        status: "active",
        placed_by: placedBy,
        placed_at: new Date(),
        released_by: null,
        released_at: null,
      };
      legalHolds.set(row.hold_id, row);
      return { rows: [row], rowCount: 1 };
    }

    if (text.startsWith("UPDATE voice.legal_hold")) {
      const [holdId, releasedBy, notes] = values as [
        string,
        string,
        string | null,
      ];
      const row = legalHolds.get(holdId);
      if (!row || row.status !== "active") return { rows: [], rowCount: 0 };
      row.status = "released";
      row.released_by = releasedBy;
      row.released_at = new Date();
      row.notes = notes;
      return { rows: [row], rowCount: 1 };
    }

    if (text.includes("FROM voice.legal_hold")) {
      let rows = Array.from(legalHolds.values());
      if (text.includes("WHERE hold_id = $1")) {
        const match = legalHolds.get(String(values[0]));
        rows = match ? [match] : [];
      } else if (
        text.includes(
          "WHERE evidence_family = $1 AND subject_ref = $2 AND status = 'active'",
        )
      ) {
        rows = rows.filter(
          (r) =>
            r.evidence_family === values[0] &&
            r.subject_ref === values[1] &&
            r.status === "active",
        );
      } else if (
        text.includes("WHERE evidence_family = $1 AND status = 'active'")
      ) {
        rows = rows.filter(
          (r) => r.evidence_family === values[0] && r.status === "active",
        );
      }
      return { rows, rowCount: rows.length };
    }

    if (
      text.includes("FROM voice.dialogue_snapshot WHERE retention_expires_at")
    ) {
      const cutoff = new Date(String(values[0])).getTime();
      const rows = Array.from(dialogueSnapshots.values()).filter(
        (s) => s.retention_expires_at.getTime() <= cutoff,
      );
      return { rows, rowCount: rows.length };
    }

    if (text.startsWith("INSERT INTO voice.dialogue_snapshot_purge_receipt")) {
      const key = `${values[0]}:${values[1]}`;
      const snap = dialogueSnapshots.get(key);
      if (snap && !purgeReceipts.has(key)) {
        purgeReceipts.set(key, {
          voice_session_id: snap.voice_session_id,
          session_version: snap.session_version,
          turn_id: snap.turn_id,
        });
      }
      return { rows: [], rowCount: 1 };
    }

    if (text.startsWith("DELETE FROM voice.dialogue_snapshot")) {
      const key = `${values[0]}:${values[1]}`;
      const existed = dialogueSnapshots.delete(key);
      return { rows: [], rowCount: existed ? 1 : 0 };
    }

    if (text.startsWith("INSERT INTO voice.retention_execution_log")) {
      const [
        evidenceFamily,
        mode,
        retentionDays,
        candidatesCount,
        purgedCount,
        skippedHeldCount,
        operatorId,
        detailsJson,
      ] = values as [
        string,
        string,
        number,
        number,
        number,
        number,
        string,
        string,
      ];
      const row = {
        execution_id: randomUUID(),
        evidence_family: evidenceFamily,
        mode,
        retention_days: retentionDays,
        candidates_count: candidatesCount,
        purged_count: purgedCount,
        skipped_held_count: skippedHeldCount,
        operator_id: operatorId,
        executed_at: new Date(),
        details: JSON.parse(detailsJson),
      };
      retentionExecutions.unshift(row);
      return { rows: [row], rowCount: 1 };
    }

    if (text.includes("FROM voice.retention_execution_log")) {
      return {
        rows: retentionExecutions.slice(0, Number(values[0] ?? 50)),
        rowCount: retentionExecutions.length,
      };
    }

    if (text.startsWith("INSERT INTO crm.phase1_call_sessions")) {
      return { rows: [{ call_id: values[0] }], rowCount: 1 };
    }
    if (text.startsWith("UPDATE crm.phase1_call_sessions")) {
      return { rows: [], rowCount: 1 };
    }
    if (text.startsWith("INSERT INTO voice.session")) {
      const row = {
        voice_session_id: values[0],
        call_id: values[1],
        provider_account_id: values[2],
        provider_call_id: values[3],
        resource_scope_id: values[4],
        line_binding_id: values[5],
        route_profile_id: values[6],
        route_profile_version: values[7],
        lease_epoch: 0,
      };
      sessions.set(`${values[2]}:${values[3]}`, row);
      return { rows: [row], rowCount: 1 };
    }
    if (text.includes("FROM voice.session")) {
      const row = sessions.get(`${values[0]}:${values[1]}`);
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (text.startsWith("INSERT INTO voice.call_leg")) {
      const row = { leg_id: randomUUID() };
      legs.set(`${values[0]}:${values[1]}`, row);
      return { rows: [row], rowCount: 1 };
    }
    if (text.includes("FROM voice.call_leg")) {
      const row = legs.get(`${values[0]}:${values[1]}`);
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (text.startsWith("INSERT INTO voice.call_admission")) {
      const row = {
        admission_id: values[0],
        provider_account_id: values[1],
        provider_call_id: values[2],
        line_binding_id: values[3],
        brand_id: values[4],
        outcome: "admitted",
        voice_session_id: values[5],
      };
      admissions.set(`${values[1]}:${values[2]}`, row);
      return { rows: [{ admission_id: values[0] }], rowCount: 1 };
    }
    if (text.includes("FROM voice.call_admission")) {
      const row = admissions.get(`${values[0]}:${values[1]}`);
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }

    throw new Error(`Unexpected SQL in governance harness: ${text}`);
  });

  const executor = { query } as unknown as VoiceQueryExecutor;
  const databaseService = {
    isEnabled: () => true,
    query,
    withTransaction: async <T>(work: (tx: VoiceQueryExecutor) => Promise<T>) =>
      work(executor),
  } as unknown as DatabaseService;

  const repository = {
    isEnabled: () => true,
    withTransaction: async <T>(work: (tx: VoiceQueryExecutor) => Promise<T>) =>
      work(executor),
    findEnabledLineBindings: async (providerAccountId: string, dnis: string) =>
      Array.from(lineBindings.values())
        .filter(
          (row) =>
            row.provider_account_id === providerAccountId &&
            row.dnis === dnis &&
            row.enabled,
        )
        .map((row) => ({
          lineBindingId: row.line_binding_id,
          providerAccountId: row.provider_account_id,
          dnis: row.dnis,
          brandId: row.brand_id,
          operatingProfileId: row.operating_profile_id,
          queueId: row.queue_id,
          enabled: row.enabled,
          version: row.version,
        })),
    findActiveResourceScopeForBrand: async (brandId: string) => {
      const row = resourceScopes.get(brandId);
      if (!row || row.status !== "active") return null;
      return {
        scopeId: row.scope_id,
        brandId: row.brand_id,
        operatingUnitId: row.operating_unit_id,
        runtimeMapping: row.runtime_mapping,
        grantedBy: row.granted_by,
        status: row.status,
        version: row.version,
      };
    },
  } as unknown as VoiceBookingRepository;

  const auditService = new AuditNotificationService();
  const policyService = new VoicePolicyService(repository, databaseService);
  const retentionService = new VoiceRetentionService(
    repository,
    databaseService,
    auditService,
  );
  const controller = new VoiceGovernanceController(
    policyService,
    retentionService,
    databaseService,
    undefined,
    auditService,
  );

  // Separate second replica (fresh in-memory maps, same shared DB) to prove
  // durable cross-replica enforcement on the real PBX admission path.
  const createAdmissionReplica = () => {
    const replicaPolicy = new VoicePolicyService(repository, databaseService);
    const capabilityIssuer = new VoiceCapabilityService();
    const admissionService = new VoicePbxAdmissionService(
      new VoiceLineScopeService(repository),
      repository,
      capabilityIssuer,
      replicaPolicy,
    );
    return { replicaPolicy, admissionService };
  };

  return {
    controller,
    policyService,
    retentionService,
    auditService,
    databaseService,
    executor,
    dialogueSnapshots,
    purgeReceipts,
    createAdmissionReplica,
  };
}

beforeEach(() => {
  vi.stubEnv(
    "JWT_SECRET",
    "voice-governance-reland-unit-secret-at-least-32-chars",
  );
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("VOICE-R03-PR3667 VoiceGovernanceController & Runtime Enforcement", () => {
  it("enforces @RequireRealms('platform', 'ops') and rejects non-platform/ops realms via BootstrapAuthGuard", () => {
    const allowedRealms = Reflect.getMetadata(
      AUTH_ALLOWED_REALMS_KEY,
      VoiceGovernanceController,
    );
    expect(allowedRealms).toEqual(["platform", "ops"]);

    const guard = new BootstrapAuthGuard(new Reflector());
    type GuardExecutionContext = Parameters<
      BootstrapAuthGuard["canActivate"]
    >[0];
    const makeContext = (
      headers: Record<string, string>,
    ): GuardExecutionContext =>
      ({
        getHandler: () => VoiceGovernanceController.prototype.listKillSwitches,
        getClass: () => VoiceGovernanceController,
        switchToHttp: () => ({
          getRequest: () => ({
            method: "GET",
            url: "/api/admin/voice/governance/kill-switches",
            headers,
          }),
        }),
      }) as unknown as GuardExecutionContext;

    for (const forbiddenRealm of [
      "tenant",
      "driver",
      "passenger",
      "partner",
      "agency",
    ]) {
      expect(() =>
        guard.canActivate(
          makeContext({
            "x-drts-realm": forbiddenRealm,
            "x-drts-actor-type": "tenant_admin",
            "x-drts-actor-id": "actor-forbidden",
            "x-drts-tenant-id": "tenant-alpha",
          }),
        ),
      ).toThrow();
    }
  });

  it("enforces global, brand, and line kill switches on a separate PBX admission replica and rejects non-runtime language scope", async () => {
    const h = createGovernanceDbHarness();

    // Publish default route profile and two enabled lines
    await h.controller.publishRouteProfile(platformIdentity, {
      profileId: DEFAULT_VOICE_PBX_ROUTE_PROFILE_ID,
      version: 1,
      languages: ["zh-TW", "nan"],
      models: { realtime: "gpt-realtime" },
      recordingPolicy: {},
    });
    const lineA = await h.controller.upsertLine(platformIdentity, {
      providerAccountId: "twm-sip-1",
      dnis: "0255501001",
      brandId: "brand-alpha",
      operatingProfileId: "op-alpha",
      enabled: true,
    });
    await h.controller.upsertLine(platformIdentity, {
      providerAccountId: "twm-sip-1",
      dnis: "0255501002",
      brandId: "brand-beta",
      operatingProfileId: "op-beta",
      enabled: true,
    });

    // Reject language kill switch (no production PBX runtime reader)
    await expect(
      h.controller.setKillSwitch(platformIdentity, {
        scope: "language",
        scopeId: "nan",
        active: true,
        reason: "unsupported scope test",
      }),
    ).rejects.toMatchObject({
      code: "VOICE_KILL_SWITCH_SCOPE_NOT_RUNTIME_ENFORCED",
    });

    // Reject unauthenticated call (missing identity)
    await expect(
      h.controller.setKillSwitch(null, {
        scope: "global",
        active: true,
        reason: "missing actor",
      }),
    ).rejects.toMatchObject({ code: "VOICE_GOVERNANCE_ACTOR_REQUIRED" });

    // 1. Brand kill switch blocks brand-alpha on a SEPARATE replica while brand-beta still admits
    await h.controller.setKillSwitch(opsIdentity, {
      scope: "brand",
      scopeId: "brand-alpha",
      active: true,
      reason: "brand alpha incident",
    });
    const replica2 = h.createAdmissionReplica();
    await expect(
      replica2.admissionService.admitCall(workerIdentity, {
        providerAccountId: "twm-sip-1",
        providerCallId: "call-alpha-blocked",
        dnis: "0255501001",
      }),
    ).rejects.toMatchObject({ code: "VOICE_PBX_ADMISSION_STOPPED" });

    // Brand kill switch also blocks new booking command mutations on replica2
    await expect(
      replica2.replicaPolicy.assertCommandMutationAllowed(h.executor, {
        brandId: "brand-alpha",
      }),
    ).rejects.toMatchObject({ code: "VOICE_COMMAND_MUTATION_STOPPED" });

    // brand-beta is unaffected and admits cleanly
    const betaAdmitted = await replica2.admissionService.admitCall(
      workerIdentity,
      {
        providerAccountId: "twm-sip-1",
        providerCallId: "call-beta-allowed",
        dnis: "0255501002",
      },
    );
    expect(betaAdmitted.brandId).toBe("brand-beta");

    // Resume brand-alpha, then stop specifically by lineBindingId
    await h.controller.setKillSwitch(platformIdentity, {
      scope: "brand",
      scopeId: "brand-alpha",
      active: false,
      reason: "incident mitigated",
    });
    await h.controller.setKillSwitch(platformIdentity, {
      scope: "line",
      scopeId: lineA.data.lineBindingId,
      active: true,
      reason: "line maintenance",
    });
    const replica3 = h.createAdmissionReplica();
    await expect(
      replica3.admissionService.admitCall(workerIdentity, {
        providerAccountId: "twm-sip-1",
        providerCallId: "call-line-blocked",
        dnis: "0255501001",
      }),
    ).rejects.toMatchObject({ code: "VOICE_PBX_ADMISSION_STOPPED" });

    // Clear line switch, then activate GLOBAL kill switch
    await h.controller.setKillSwitch(platformIdentity, {
      scope: "line",
      scopeId: lineA.data.lineBindingId,
      active: false,
      reason: "line restored",
    });
    await h.controller.setKillSwitch(platformIdentity, {
      scope: "global",
      active: true,
      reason: "global emergency stop",
    });
    const replica4 = h.createAdmissionReplica();
    await expect(
      replica4.admissionService.admitCall(workerIdentity, {
        providerAccountId: "twm-sip-1",
        providerCallId: "call-global-blocked",
        dnis: "0255501002",
      }),
    ).rejects.toMatchObject({ code: "VOICE_PBX_ADMISSION_STOPPED" });

    // Cross-replica immediate recovery: replica B clears brand/line/DNIS stops set by replica A
    const replicaA = h.createAdmissionReplica();
    const replicaB = h.createAdmissionReplica();
    await h.controller.setKillSwitch(platformIdentity, {
      scope: "global",
      active: false,
      reason: "global restored",
    });

    await replicaA.replicaPolicy.setKillSwitchDurable(h.executor, {
      scope: "brand",
      scopeId: "brand-alpha",
      active: true,
      reason: "replicaA brand stop",
      actorId: "platform-op-1",
    });
    await expect(
      replicaA.replicaPolicy.assertCommandMutationAllowed(h.executor, {
        brandId: "brand-alpha",
        lineId: lineA.data.lineBindingId,
        dnis: "0255501001",
      }),
    ).rejects.toMatchObject({ code: "VOICE_COMMAND_MUTATION_STOPPED" });

    await replicaB.replicaPolicy.setKillSwitchDurable(h.executor, {
      scope: "brand",
      scopeId: "brand-alpha",
      active: false,
      reason: "replicaB brand clear",
      actorId: "ops-user-1",
    });
    await expect(
      replicaA.replicaPolicy.assertCommandMutationAllowed(h.executor, {
        brandId: "brand-alpha",
        lineId: lineA.data.lineBindingId,
        dnis: "0255501001",
      }),
    ).resolves.toBeUndefined();
    await expect(
      replicaA.admissionService.admitCall(workerIdentity, {
        providerAccountId: "twm-sip-1",
        providerCallId: "call-alpha-recovered",
        dnis: "0255501001",
      }),
    ).resolves.toMatchObject({ brandId: "brand-alpha" });

    await replicaA.replicaPolicy.setKillSwitchDurable(h.executor, {
      scope: "line",
      scopeId: "0255501001",
      active: true,
      reason: "replicaA dnis stop",
      actorId: "platform-op-1",
    });
    await expect(
      replicaA.replicaPolicy.assertCommandMutationAllowed(h.executor, {
        brandId: "brand-alpha",
        lineId: lineA.data.lineBindingId,
        dnis: "0255501001",
      }),
    ).rejects.toMatchObject({ code: "VOICE_COMMAND_MUTATION_STOPPED" });
    await expect(
      replicaA.replicaPolicy.assertCommandMutationAllowed(h.executor, {
        brandId: "brand-beta",
        lineId: "line-beta",
        dnis: "0255501002",
      }),
    ).resolves.toBeUndefined();

    await replicaB.replicaPolicy.setKillSwitchDurable(h.executor, {
      scope: "line",
      scopeId: "0255501001",
      active: false,
      reason: "replicaB dnis clear",
      actorId: "ops-user-1",
    });
    await expect(
      replicaA.replicaPolicy.assertCommandMutationAllowed(h.executor, {
        brandId: "brand-alpha",
        lineId: lineA.data.lineBindingId,
        dnis: "0255501001",
      }),
    ).resolves.toBeUndefined();
  });

  it("enforces line binding enable/disable and immutable route profile publication on real PBX admission", async () => {
    const h = createGovernanceDbHarness();

    const line = await h.controller.upsertLine(platformIdentity, {
      providerAccountId: "twm-sip-2",
      dnis: "0255502001",
      brandId: "brand-alpha",
      operatingProfileId: "op-alpha",
      enabled: true,
    });

    // Without published route profile, real PBX admission fails closed
    const replica = h.createAdmissionReplica();
    await expect(
      replica.admissionService.admitCall(workerIdentity, {
        providerAccountId: "twm-sip-2",
        providerCallId: "call-no-profile",
        dnis: "0255502001",
      }),
    ).rejects.toMatchObject({ code: "VOICE_PBX_ROUTE_PROFILE_NOT_PUBLISHED" });

    // Listing route profiles accurately shows active target not yet published
    const beforeProfiles = await h.controller.listRouteProfiles();
    expect(beforeProfiles.data.activeRuntimeTarget.published).toBe(false);
    expect(beforeProfiles.data.activeRuntimeTarget.readOnlySelector).toBe(true);

    // Publish immutable route profile -> unblocks real PBX admission
    await h.controller.publishRouteProfile(platformIdentity, {
      profileId: DEFAULT_VOICE_PBX_ROUTE_PROFILE_ID,
      version: 1,
      languages: ["zh-TW"],
      models: { realtime: "gpt-realtime" },
      recordingPolicy: {},
    });

    // Duplicate (profileId, version) is rejected with 409 immutable
    await expect(
      h.controller.publishRouteProfile(platformIdentity, {
        profileId: DEFAULT_VOICE_PBX_ROUTE_PROFILE_ID,
        version: 1,
        languages: ["zh-TW"],
      }),
    ).rejects.toMatchObject({ code: "ROUTE_PROFILE_IMMUTABLE" });

    const afterProfiles = await h.controller.listRouteProfiles();
    expect(afterProfiles.data.activeRuntimeTarget.published).toBe(true);

    const admitted = await replica.admissionService.admitCall(workerIdentity, {
      providerAccountId: "twm-sip-2",
      providerCallId: "call-after-profile",
      dnis: "0255502001",
    });
    expect(admitted.brandId).toBe("brand-alpha");

    // Disable line binding -> immediate runtime rejection with VOICE_LINE_NOT_BOUND
    await h.controller.toggleLine(platformIdentity, line.data.lineBindingId, {
      enabled: false,
    });
    await expect(
      replica.admissionService.admitCall(workerIdentity, {
        providerAccountId: "twm-sip-2",
        providerCallId: "call-after-disable",
        dnis: "0255502001",
      }),
    ).rejects.toMatchObject({ code: "VOICE_LINE_NOT_BOUND" });

    // Resource scopes are returned explicitly as readOnly
    const scopes = await h.controller.listResourceScopes();
    expect(scopes.data.readOnly).toBe(true);
    expect(scopes.data.items.length).toBeGreaterThanOrEqual(2);
  });

  it("enforces legal hold RBAC, legal-hold-aware retention sweep, and queryable audit logs", async () => {
    const h = createGovernanceDbHarness();

    const heldSessionId = randomUUID();
    const expiredSessionId = randomUUID();
    const pastExpiry = new Date(Date.now() - 86_400_000);
    h.dialogueSnapshots.set(`${heldSessionId}:1`, {
      snapshot_id: randomUUID(),
      voice_session_id: heldSessionId,
      session_version: 1,
      input_epoch: 1,
      media_epoch: 1,
      turn_id: "turn-held",
      retention_expires_at: pastExpiry,
    });
    h.dialogueSnapshots.set(`${expiredSessionId}:1`, {
      snapshot_id: randomUUID(),
      voice_session_id: expiredSessionId,
      session_version: 1,
      input_epoch: 1,
      media_epoch: 1,
      turn_id: "turn-expired",
      retention_expires_at: pastExpiry,
    });

    // ops can place legal hold
    const holdRes = await h.controller.placeLegalHold(opsIdentity, {
      caseNumber: "CASE-2026-001",
      evidenceFamily: "voice_transcript",
      subjectRef: heldSessionId,
      reasonCode: "complaint_escalation",
      notes: "Disputed fare complaint",
    });
    expect(holdRes.data.status).toBe("active");
    expect(holdRes.data.placedBy).toBe("ops-user-1");

    // ops cannot release legal hold or execute mode='apply' retention sweep
    await expect(
      h.controller.releaseLegalHold(opsIdentity, holdRes.data.holdId, {}),
    ).rejects.toMatchObject({ code: "LEGAL_HOLD_RELEASE_FORBIDDEN" });
    await expect(
      h.controller.runRetentionSweep(opsIdentity, {
        family: "voice_transcript",
        mode: "apply",
      }),
    ).rejects.toMatchObject({ code: "RETENTION_APPLY_FORBIDDEN" });

    // ops CAN execute dry-run
    const dryRun = await h.controller.runRetentionSweep(opsIdentity, {
      family: "voice_transcript",
      mode: "dry-run",
    });
    expect(dryRun.data.totalExamined).toBe(2);
    expect(dryRun.data.skippedHeldCount).toBe(1);
    expect(dryRun.data.purgedCount).toBe(0);

    // platform executes apply -> purges unheld snapshot with receipt, skips held snapshot
    const applied = await h.controller.runRetentionSweep(platformIdentity, {
      family: "voice_transcript",
      mode: "apply",
    });
    expect(applied.data.totalExamined).toBe(2);
    expect(applied.data.skippedHeldCount).toBe(1);
    expect(applied.data.purgedCount).toBe(1);
    expect(h.dialogueSnapshots.has(`${heldSessionId}:1`)).toBe(true);
    expect(h.dialogueSnapshots.has(`${expiredSessionId}:1`)).toBe(false);
    expect(h.purgeReceipts.has(`${expiredSessionId}:1`)).toBe(true);

    // platform releases legal hold
    const released = await h.controller.releaseLegalHold(
      platformIdentity,
      holdRes.data.holdId,
      { notes: "Case closed" },
    );
    expect(released.data.status).toBe("released");
    expect(released.data.releasedBy).toBe("platform-op-1");

    // Verify both retention execution log and governance audit records are queryable back
    const executions = await h.controller.listRetentionExecutions("10");
    expect(executions.data.items).toHaveLength(2);

    const audit = h.controller.listGovernanceAudit("20");
    const actions = audit.data.items.map((a) => a.actionName);
    expect(actions).toContain("voice_legal_hold_placed");
    expect(actions).toContain("voice_retention_sweep_executed");
    expect(actions).toContain("voice_legal_hold_released");
  });
});
