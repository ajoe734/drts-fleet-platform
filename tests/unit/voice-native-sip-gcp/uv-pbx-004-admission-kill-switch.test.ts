import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BootstrapRequestIdentity } from "../../../apps/api/src/common/auth";
import { VoiceCapabilityService } from "../../../apps/api/src/common/auth/voice-capability.service";
import type { DatabaseService } from "../../../apps/api/src/common/db";
import { FeatureFlagRepository } from "../../../apps/api/src/modules/feature-flags/feature-flag.repository";
import { FeatureFlagsService } from "../../../apps/api/src/modules/feature-flags/feature-flags.service";
import type {
  VoiceBookingRepository,
  VoiceQueryExecutor,
} from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import { VoiceLineScopeService } from "../../../apps/api/src/modules/voice-booking/voice-line-scope.service";
import { VoicePbxAdmissionService } from "../../../apps/api/src/modules/voice-booking/voice-pbx-admission.service";
import { VoicePolicyService } from "../../../apps/api/src/modules/voice-booking/voice-policy.service";

const flagKey = "voice.admissionStopped";
const identity = {
  authMode: "bootstrap_headers",
  actorType: "system",
  actorId: "fixture-worker",
  principalId: "fixture-worker",
  realm: "system",
  tenantId: null,
  roleFamilies: [],
  roles: [],
  scopes: ["voice:capability:issue"],
  requestId: null,
} satisfies BootstrapRequestIdentity;
const call = (id: string) => ({
  providerAccountId: "fixture-provider",
  providerCallId: id,
  dnis: "fixture-did",
});
const binding = {
  lineBindingId: "fixture-line",
  providerAccountId: "fixture-provider",
  dnis: "fixture-did",
  brandId: "fixture-brand",
  operatingProfileId: "fixture-profile",
  queueId: null,
  enabled: true,
  version: 1,
};
const resource = {
  scopeId: "22222222-2222-4222-8222-222222222222",
  brandId: "fixture-brand",
  operatingUnitId: null,
  runtimeMapping: {},
  grantedBy: "fixture-ops",
  status: "active",
  version: 1,
};

/** Real policy, flag administration/repository, line resolver, admission and JWT
 * issuer; only the SQL executor is an in-process double. No listener or DB. */
function harness() {
  const authority = {
    enabled: false as unknown,
    missing: false,
    failing: false,
    duplicates: false,
  };
  const scopedAuthority = {
    failing: false,
  };
  const scopedFlags = new Map<string, unknown>();
  const route = { recordingPolicy: {} as unknown };
  const sessions = new Map<string, Record<string, unknown>>();
  const legs = new Map<
    string,
    { leg_id: string; session_id: unknown; active: boolean; role: string }
  >();
  const ledger = new Map<string, Record<string, unknown>>();
  const mutations: string[] = [];
  const pair = (a: unknown, b: unknown) => JSON.stringify([a, b]);
  const query = vi.fn(async (sql: string, values: unknown[] = []) => {
    const text = sql.replace(/\s+/g, " ").trim();
    if (text.startsWith("UPDATE admin.feature_flags")) {
      expect(values[0]).toBe(flagKey);
      expect(text).toContain("tenant_id IS NULL");
      authority.enabled = values[1];
      return {
        rows: [
          {
            flag_key: flagKey,
            enabled: authority.enabled,
            description: "fixture",
            tenant_id: null,
            updated_at: new Date(),
          },
        ],
        rowCount: 1,
      };
    }
    if (text.startsWith("INSERT INTO admin.feature_flags")) {
      expect(text).toContain("WHERE tenant_id IS NULL");
      const [key, enabled, description] = values as [string, unknown, string];
      if (key === flagKey) {
        authority.enabled = enabled;
      } else {
        scopedFlags.set(key, enabled);
      }
      return {
        rows: [
          {
            flag_key: key,
            enabled,
            description: description ?? "fixture",
            tenant_id: null,
            updated_at: new Date(),
          },
        ],
        rowCount: 1,
      };
    }
    if (text.includes("FROM admin.feature_flags")) {
      expect(text).toContain("tenant_id IS NULL FOR SHARE");
      if (text.includes("flag_key = ANY($1::text[])")) {
        expect(values).toHaveLength(1);
        expect(Array.isArray(values[0])).toBe(true);
        const keys = values[0] as string[];
        for (const key of keys) {
          expect(key.startsWith("voice.killSwitch.")).toBe(true);
        }
        if (authority.failing || scopedAuthority.failing)
          throw new Error("secret-fixture-connection-string");
        const rows = keys
          .filter((key) => scopedFlags.has(key))
          .map((key) => ({ flag_key: key, enabled: scopedFlags.get(key) }));
        return { rows, rowCount: rows.length };
      }
      expect(values).toEqual([flagKey]);
      if (authority.failing)
        throw new Error("secret-fixture-connection-string");
      const rows = authority.missing ? [] : [{ enabled: authority.enabled }];
      if (authority.duplicates) rows.push({ enabled: authority.enabled });
      return { rows, rowCount: rows.length };
    }
    if (text.startsWith("SELECT profile.recording_policy"))
      return {
        rows: [{ recording_policy: route.recordingPolicy }],
        rowCount: 1,
      };
    if (text.startsWith("INSERT INTO voice.call_leg")) {
      const key = pair(values[0], values[1]);
      if (legs.has(key)) return { rows: [], rowCount: 0 };
      const row = {
        leg_id: `fixture-leg-${legs.size + 1}`,
        session_id: values[2],
        active: true,
        role: "inbound_carrier",
      };
      legs.set(key, row);
      mutations.push(text);
      return { rows: [row], rowCount: 1 };
    }
    if (text.includes("FROM voice.call_leg")) {
      expect(text).toContain("voice_session_id = $3");
      expect(text).toContain("leg_role = 'inbound_carrier'");
      expect(text).toContain("ended_at IS NULL FOR SHARE");
      const row = legs.get(pair(values[0], values[1]));
      const rows =
        row &&
        row.session_id === values[2] &&
        row.active &&
        row.role === "inbound_carrier"
          ? [row]
          : [];
      return { rows, rowCount: rows.length };
    }
    if (/^(INSERT|UPDATE|DELETE)/.test(text)) mutations.push(text);
    if (text.includes("FROM voice.route_profile"))
      return {
        rows: [{ profile_id: values[0], version: values[1] }],
        rowCount: 1,
      };
    if (text.startsWith("INSERT INTO crm.phase1_call_sessions"))
      return { rows: [{ call_id: values[0] }], rowCount: 1 };
    if (text.startsWith("UPDATE crm.phase1_call_sessions"))
      return { rows: [], rowCount: 1 };
    if (text.startsWith("INSERT INTO voice.session")) {
      const row = {
        voice_session_id: values[0],
        call_id: values[1],
        resource_scope_id: values[4],
        line_binding_id: values[5],
        route_profile_version: values[7],
        lease_epoch: 0,
      };
      sessions.set(pair(values[2], values[3]), row);
      return { rows: [row], rowCount: 1 };
    }
    if (text.includes("FROM voice.session")) {
      const row = sessions.get(pair(values[0], values[1]));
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
      ledger.set(pair(values[1], values[2]), row);
      return { rows: [{ admission_id: values[0] }], rowCount: 1 };
    }
    if (text.includes("FROM voice.call_admission")) {
      const row = ledger.get(pair(values[0], values[1]));
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    throw new Error(`Unexpected SQL in fixture: ${text}`);
  });
  const tx = { query } as unknown as VoiceQueryExecutor;
  const repository = {
    findEnabledLineBindings: vi.fn(async () => [binding]),
    findActiveResourceScopeForBrand: vi.fn(async () => ({ ...resource })),
    withTransaction: async <T>(
      work: (value: VoiceQueryExecutor) => Promise<T>,
    ) => work(tx),
  } as unknown as VoiceBookingRepository;
  const flags = new FeatureFlagsService(
    new FeatureFlagRepository({
      isEnabled: () => true,
      query,
    } as unknown as DatabaseService),
  );
  const createReplica = () => {
    const policy = new VoicePolicyService();
    const issuer = new VoiceCapabilityService();
    const issue = vi.spyOn(issuer, "issue");
    // Reflect.construct permits the same RED test on the old three-argument
    // service; JS then ignores the policy rather than changing the test gate.
    const service = Reflect.construct(VoicePbxAdmissionService, [
      new VoiceLineScopeService(repository),
      repository,
      issuer,
      policy,
    ]) as VoicePbxAdmissionService;
    return { policy, service, issue };
  };
  return {
    authority,
    scopedAuthority,
    scopedFlags,
    route,
    sessions,
    legs,
    ledger,
    mutations,
    query,
    flags,
    repository,
    createReplica,
  };
}

beforeEach(() =>
  vi.stubEnv(
    "JWT_SECRET",
    "pbx-admission-stop-offline-test-secret-at-least-32",
  ),
);
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("UV-PBX-004 shared admission stop", () => {
  it("uses the existing flag admin path to stop both API replicas without creating any call or credential", async () => {
    const h = harness();
    const replicas = [h.createReplica(), h.createReplica()];
    await h.flags.updateFlag(flagKey, true);
    for (const [index, replica] of replicas.entries()) {
      await expect(
        replica.service.admitCall(identity, call(`stopped-${index}`)),
      ).rejects.toMatchObject({ code: "VOICE_PBX_ADMISSION_STOPPED" });
      expect(replica.issue).not.toHaveBeenCalled();
    }
    expect(h.sessions.size).toBe(0);
    expect(h.legs.size).toBe(0);
    expect(h.ledger.size).toBe(0);
    expect(h.mutations).toEqual([]);
  });

  it("admits after an explicit no-stop update and sees later changes without rebuilding replicas", async () => {
    const h = harness();
    const first = h.createReplica();
    const second = h.createReplica();
    await h.flags.updateFlag(flagKey, false);
    const admitted = await first.service.admitCall(identity, call("allowed"));
    expect(
      first.service.verifyCallAuthorityToken(
        admitted.callAuthorityToken,
        "admit",
      ).sessionId,
    ).toBe(admitted.sessionId);
    await h.flags.updateFlag(flagKey, true);
    await expect(
      second.service.admitCall(identity, call("blocked")),
    ).rejects.toMatchObject({ code: "VOICE_PBX_ADMISSION_STOPPED" });
    await h.flags.updateFlag(flagKey, false);
    await expect(
      second.service.admitCall(identity, call("allowed-again")),
    ).resolves.toMatchObject({ brandId: binding.brandId });
    expect(h.sessions.size).toBe(2);
    expect(h.ledger.size).toBe(2);
  });

  it.each(["failing", "missing", "duplicates", "malformed"] as const)(
    "fails closed on %s shared state before any mutation",
    async (kind) => {
      const h = harness();
      if (kind === "malformed") h.authority.enabled = "false";
      else h.authority[kind] = true;
      const replica = h.createReplica();
      const failure = await replica.service
        .admitCall(identity, call("unavailable"))
        .catch((error: Error) => error);
      expect(failure).toMatchObject({
        code: "VOICE_PBX_STOP_STATE_UNAVAILABLE",
      });
      expect(String(failure)).not.toContain("secret-fixture");
      expect(h.mutations).toEqual([]);
      expect(replica.issue).not.toHaveBeenCalled();
    },
  );

  it.each(["global", "brand", "line"] as const)(
    "blocks admission via durable %s kill switch even across separate replica instances",
    async (scope) => {
      const h = harness();
      const writer = h.createReplica();
      const replica = h.createReplica();
      const tx = { query: h.query } as unknown as VoiceQueryExecutor;
      await writer.policy.setKillSwitchDurable(tx, {
        scope,
        scopeId:
          scope === "global"
            ? undefined
            : scope === "brand"
              ? binding.brandId
              : binding.lineBindingId,
        active: true,
        reason: "fixture-stop",
        actorId: "fixture-operator",
      });
      await expect(
        replica.service.admitCall(identity, call("local-stop")),
      ).rejects.toMatchObject({ code: "VOICE_PBX_ADMISSION_STOPPED" });
      expect(h.mutations).toEqual([]);
      expect(replica.issue).not.toHaveBeenCalled();
    },
  );

  it.each([true, false])(
    "keeps a scoped admitted replay usable when global authority is stopped or unreadable: %s",
    async (stopped) => {
      const h = harness();
      const first = h.createReplica();
      const admitted = await first.service.admitCall(
        identity,
        call("existing"),
      );
      const before = h.mutations.length;
      h.authority.enabled = stopped;
      h.authority.failing = !stopped;
      h.query.mockClear();
      const second = h.createReplica();
      const replay = await second.service.admitCall(identity, call("existing"));
      expect(replay.sessionId).toBe(admitted.sessionId);
      expect(h.mutations.length).toBe(before);
      expect(
        h.query.mock.calls.some(([sql]) => sql.includes("admin.feature_flags")),
      ).toBe(false);
      expect(h.sessions.size).toBe(1);
    },
  );

  it.each([
    ["retired", "stopped"],
    ["foreign", "stopped"],
    ["missing", "stopped"],
    ["retired", "unreadable"],
    ["foreign", "unreadable"],
    ["missing", "unreadable"],
    ["wrong-role", "stopped"],
    ["wrong-role", "unreadable"],
  ] as const)(
    "does not treat a %s carrier leg as an in-flight exemption when control is %s",
    async (legState, control) => {
      const h = harness();
      const replica = h.createReplica();
      const request = call("old-call");
      await replica.service.admitCall(identity, request);
      const key = JSON.stringify([
        request.providerAccountId,
        request.providerCallId,
      ]);
      const leg = h.legs.get(key)!;
      if (legState === "missing") h.legs.delete(key);
      else if (legState === "retired") leg.active = false;
      else if (legState === "wrong-role") leg.role = "human_agent";
      else leg.session_id = "another-session";
      h.authority.enabled = control === "stopped";
      h.authority.failing = control === "unreadable";
      const before = h.mutations.length;
      replica.issue.mockClear();
      await expect(
        replica.service.admitCall(identity, request),
      ).rejects.toMatchObject({
        code:
          control === "stopped"
            ? "VOICE_PBX_ADMISSION_STOPPED"
            : "VOICE_PBX_STOP_STATE_UNAVAILABLE",
      });
      expect(replica.issue).not.toHaveBeenCalled();
      expect(h.mutations.length).toBe(before);
      expect(h.legs.get(key)).toBe(legState === "missing" ? undefined : leg);
    },
  );

  it.each(["retired", "foreign", "wrong-role"] as const)(
    "withholds recording for a %s carrier leg even when new admission is allowed",
    async (legState) => {
      const h = harness();
      h.route.recordingPolicy = {
        enabled: true,
        consentEvidenceRef: "fixture-recording-approval",
        disclosureTextVersion: "fixture-notice-v1",
        noticeAudio: {
          sha256: "a".repeat(64),
          format: "ulaw",
          expectedDigit: "1",
        },
        scope: {
          brandIds: [binding.brandId],
          providerAccountIds: [binding.providerAccountId],
          lineBindingIds: [binding.lineBindingId],
        },
        effectiveFrom: "2020-01-01T00:00:00.000Z",
        expiresAt: null,
      };
      const first = h.createReplica();
      const request = call("cross-replica-replay");
      const admitted = await first.service.admitCall(identity, request);
      expect(admitted.recordingEligible).toBe(true);
      expect(admitted.recordingNotice).toBeDefined();
      const key = JSON.stringify([
        request.providerAccountId,
        request.providerCallId,
      ]);
      const leg = h.legs.get(key)!;
      if (legState === "retired") leg.active = false;
      else if (legState === "foreign") leg.session_id = "different-session";
      else leg.role = "human_agent";

      const second = h.createReplica();
      const before = [...h.mutations];
      const outcome = await second.service.admitCall(identity, request);
      expect(outcome.sessionId).toBe(admitted.sessionId);
      expect(outcome.carrierLegId).toBeUndefined();
      expect(outcome.recordingEligible).toBe(false);
      expect(outcome.recordingNotice).toBeUndefined();
      expect(
        second.service.verifyCallAuthorityToken(
          outcome.callAuthorityToken,
          "admit",
        ).scope,
      ).toBeUndefined();
      expect(second.issue).toHaveBeenCalledTimes(1);
      expect(h.mutations).toEqual(before);
      expect(h.legs.get(key)).toBe(leg);
    },
  );

  it("restores an absent carrier leg under explicit no-stop before issuing authority", async () => {
    const h = harness();
    const first = h.createReplica();
    const request = call("legacy-carrier-binding");
    const admitted = await first.service.admitCall(identity, request);
    h.legs.clear();
    const second = h.createReplica();
    const replay = await second.service.admitCall(identity, request);
    expect(replay.sessionId).toBe(admitted.sessionId);
    expect(replay.carrierLegId).toBeTruthy();
    expect(second.issue).toHaveBeenCalledTimes(1);
    expect(h.sessions.size).toBe(1);
    expect(h.legs.size).toBe(1);
  });

  it("never falls back to no-stop when a legacy constructor omits the policy argument", async () => {
    const h = harness();
    h.authority.enabled = true;
    const issuer = new VoiceCapabilityService();
    const issue = vi.spyOn(issuer, "issue");
    const service = new VoicePbxAdmissionService(
      new VoiceLineScopeService(h.repository),
      h.repository,
      issuer,
    );
    await expect(
      service.admitCall(identity, call("legacy-constructor")),
    ).rejects.toMatchObject({ code: "VOICE_PBX_ADMISSION_STOPPED" });
    expect(h.mutations).toEqual([]);
    expect(issue).not.toHaveBeenCalled();
  });

  it("does not log call identifiers or the free-form stop reason", async () => {
    const log = vi
      .spyOn(process.stdout, "write")
      .mockImplementation(() => true);
    const warn = vi
      .spyOn(process.stderr, "write")
      .mockImplementation(() => true);
    const h = harness();
    const replica = h.createReplica();
    const tx = { query: h.query } as unknown as VoiceQueryExecutor;
    const assertedCallerPhone = "+12025550123";
    const admitted = await replica.service.admitCall(identity, {
      ...call("sensitive-call-id"),
      assertedCallerPhone,
    });
    await replica.policy.setKillSwitchDurable(tx, {
      scope: "line",
      scopeId: "sensitive-line-id",
      active: true,
      reason: "sensitive-stop-reason",
      actorId: "fixture-operator",
    });
    await replica.policy.setKillSwitchDurable(tx, {
      scope: "line",
      scopeId: "sensitive-line-id",
      active: false,
      reason: "sensitive-clear-reason",
      actorId: "fixture-operator",
    });
    const logs = JSON.stringify([log.mock.calls, warn.mock.calls]);
    expect(logs.includes(assertedCallerPhone)).toBe(false);
    expect(JSON.stringify(admitted).includes(assertedCallerPhone)).toBe(false);
    expect(logs).not.toMatch(/sensitive-|fixture-did|fixture-provider/);
  });

  it("does not use a rejected workload or mismatched scope as a stop bypass", async () => {
    const h = harness();
    const replica = h.createReplica();
    await expect(
      replica.service.admitCall(
        { ...identity, scopes: [] },
        call("bad-workload"),
      ),
    ).rejects.toMatchObject({ code: "VOICE_PBX_INVALID_ACTOR" });
    expect(h.query).not.toHaveBeenCalled();
    await replica.service.admitCall(identity, call("existing"));
    vi.mocked(h.repository.findActiveResourceScopeForBrand).mockResolvedValue({
      ...resource,
      scopeId: "33333333-3333-4333-8333-333333333333",
      status: "active",
    });
    const before = h.mutations.length;
    await expect(
      replica.service.admitCall(identity, call("existing")),
    ).rejects.toMatchObject({ code: "VOICE_PBX_SESSION_LEDGER_MISMATCH" });
    expect(h.mutations.length).toBe(before);
  });

  it.each(["brand", "line"] as const)(
    "enforces independent durable %s kill switch deny and revocation across replicas with FOR SHARE reads",
    async (scope) => {
      const h = harness();
      const writer = h.createReplica();
      const reader = h.createReplica();
      const tx = { query: h.query } as unknown as VoiceQueryExecutor;
      const scopeId =
        scope === "brand" ? binding.brandId : binding.lineBindingId;

      await writer.policy.setKillSwitchDurable(tx, {
        scope,
        scopeId,
        active: true,
        reason: "fixture-durable-scoped-stop",
        actorId: "fixture-operator",
      });

      await expect(
        writer.service.admitCall(identity, call(`writer-${scope}-denied`)),
      ).rejects.toMatchObject({ code: "VOICE_PBX_ADMISSION_STOPPED" });
      await expect(
        reader.service.admitCall(identity, call(`durable-${scope}-denied`)),
      ).rejects.toMatchObject({ code: "VOICE_PBX_ADMISSION_STOPPED" });
      expect(reader.issue).not.toHaveBeenCalled();
      expect(h.sessions.size).toBe(0);
      expect(h.mutations).toEqual([]);

      // Cleared by a DIFFERENT replica (reader) -> original writer recovers immediately without restart
      await reader.policy.setKillSwitchDurable(tx, {
        scope,
        scopeId,
        active: false,
        reason: "fixture-durable-scoped-revoke",
        actorId: "fixture-operator",
      });

      await expect(
        writer.service.admitCall(identity, call(`durable-${scope}-allowed`)),
      ).resolves.toMatchObject({ brandId: binding.brandId });
      expect(h.sessions.size).toBe(1);
    },
  );

  it.each(["failing", "malformed"] as const)(
    "fails closed when the scoped kill-switch query is %s without leaking secrets or mutating state",
    async (kind) => {
      const h = harness();
      if (kind === "failing") {
        h.scopedAuthority.failing = true;
      } else {
        h.scopedFlags.set(`voice.killSwitch.brand.${binding.brandId}`, "false");
      }
      const replica = h.createReplica();
      const failure = await replica.service
        .admitCall(identity, call(`scoped-${kind}`))
        .catch((error: Error) => error);
      expect(failure).toMatchObject({
        code: "VOICE_PBX_STOP_STATE_UNAVAILABLE",
      });
      expect(String(failure)).not.toContain("secret-fixture");
      expect(h.mutations).toEqual([]);
      expect(replica.issue).not.toHaveBeenCalled();
    },
  );
});

describe("UV-PBX-004-BOOKING-COMMAND-STOP shared command-mutation stop", () => {
  it("reuses the same FOR SHARE flag read used by admission to stop a new command mutation", async () => {
    const h = harness();
    const policy = new VoicePolicyService();
    const tx = { query: h.query } as unknown as VoiceQueryExecutor;
    await h.flags.updateFlag(flagKey, true);
    await expect(
      policy.assertCommandMutationAllowed(tx, { brandId: binding.brandId }),
    ).rejects.toMatchObject({ code: "VOICE_COMMAND_MUTATION_STOPPED" });
    expect(h.mutations).toEqual([]);
  });

  it("allows a new command mutation once the shared flag is explicitly off", async () => {
    const h = harness();
    const policy = new VoicePolicyService();
    const tx = { query: h.query } as unknown as VoiceQueryExecutor;
    await h.flags.updateFlag(flagKey, false);
    await expect(
      policy.assertCommandMutationAllowed(tx, { brandId: binding.brandId }),
    ).resolves.toBeUndefined();
  });

  it.each(["failing", "missing", "duplicates", "malformed"] as const)(
    "fails closed on %s shared state before any mutation",
    async (kind) => {
      const h = harness();
      if (kind === "malformed") h.authority.enabled = "false";
      else h.authority[kind] = true;
      const policy = new VoicePolicyService();
      const tx = { query: h.query } as unknown as VoiceQueryExecutor;
      const failure = await policy
        .assertCommandMutationAllowed(tx, { brandId: binding.brandId })
        .catch((error: Error) => error);
      expect(failure).toMatchObject({
        code: "VOICE_COMMAND_STOP_STATE_UNAVAILABLE",
      });
      expect(String(failure)).not.toContain("secret-fixture");
      expect(h.mutations).toEqual([]);
    },
  );

  it.each(["global", "brand", "line"] as const)(
    "activates durable %s stop on replica A and immediately recovers after replica B clears it",
    async (scope) => {
      const h = harness();
      const replicaA = new VoicePolicyService();
      const replicaB = new VoicePolicyService();
      const tx = { query: h.query } as unknown as VoiceQueryExecutor;
      await h.flags.updateFlag(flagKey, false);
      const scopeId =
        scope === "global"
          ? undefined
          : scope === "brand"
            ? binding.brandId
            : binding.lineBindingId;
      await replicaA.setKillSwitchDurable(tx, {
        scope,
        scopeId,
        active: true,
        reason: "fixture-stop",
        actorId: "fixture-operator",
      });
      await expect(
        replicaA.assertCommandMutationAllowed(tx, {
          brandId: binding.brandId,
          lineId: binding.lineBindingId,
          dnis: binding.dnis,
        }),
      ).rejects.toMatchObject({ code: "VOICE_COMMAND_MUTATION_STOPPED" });
      await replicaB.setKillSwitchDurable(tx, {
        scope,
        scopeId,
        active: false,
        reason: "fixture-clear",
        actorId: "fixture-operator",
      });
      await expect(
        replicaA.assertCommandMutationAllowed(tx, {
          brandId: binding.brandId,
          lineId: binding.lineBindingId,
          dnis: binding.dnis,
        }),
      ).resolves.toBeUndefined();
      expect(h.mutations).toEqual([]);
    },
  );

  it("blocks command mutations when line kill switch is set by DNIS and leaves other lines unaffected", async () => {
    const h = harness();
    const replicaA = new VoicePolicyService();
    const replicaB = new VoicePolicyService();
    const tx = { query: h.query } as unknown as VoiceQueryExecutor;
    await h.flags.updateFlag(flagKey, false);
    await replicaA.setKillSwitchDurable(tx, {
      scope: "line",
      scopeId: binding.dnis,
      active: true,
      reason: "fixture-dnis-stop",
      actorId: "fixture-operator",
    });
    await expect(
      replicaA.assertCommandMutationAllowed(tx, {
        brandId: binding.brandId,
        lineId: binding.lineBindingId,
        dnis: binding.dnis,
      }),
    ).rejects.toMatchObject({ code: "VOICE_COMMAND_MUTATION_STOPPED" });
    await expect(
      replicaA.assertCommandMutationAllowed(tx, {
        brandId: binding.brandId,
        lineId: "other-line-id",
        dnis: "0299990000",
      }),
    ).resolves.toBeUndefined();
    await replicaB.setKillSwitchDurable(tx, {
      scope: "line",
      scopeId: binding.dnis,
      active: false,
      reason: "fixture-dnis-clear",
      actorId: "fixture-operator",
    });
    await expect(
      replicaA.assertCommandMutationAllowed(tx, {
        brandId: binding.brandId,
        lineId: binding.lineBindingId,
        dnis: binding.dnis,
      }),
    ).resolves.toBeUndefined();
  });

  it("enforces durable brand kill-switch deny, revocation, and fail-closed read on command mutations", async () => {
    const h = harness();
    const writer = new VoicePolicyService();
    const reader = new VoicePolicyService();
    const tx = { query: h.query } as unknown as VoiceQueryExecutor;

    await h.flags.updateFlag(flagKey, false);
    await writer.setKillSwitchDurable(tx, {
      scope: "brand",
      scopeId: binding.brandId,
      active: true,
      reason: "fixture-brand-command-stop",
      actorId: "fixture-operator",
    });

    await expect(
      reader.assertCommandMutationAllowed(tx, { brandId: binding.brandId }),
    ).rejects.toMatchObject({ code: "VOICE_COMMAND_MUTATION_STOPPED" });
    expect(h.mutations).toEqual([]);

    await writer.setKillSwitchDurable(tx, {
      scope: "brand",
      scopeId: binding.brandId,
      active: false,
      reason: "fixture-brand-command-revoke",
      actorId: "fixture-operator",
    });

    await expect(
      reader.assertCommandMutationAllowed(tx, { brandId: binding.brandId }),
    ).resolves.toBeUndefined();

    h.scopedAuthority.failing = true;
    const failure = await reader
      .assertCommandMutationAllowed(tx, { brandId: binding.brandId })
      .catch((error: Error) => error);
    expect(failure).toMatchObject({
      code: "VOICE_COMMAND_STOP_STATE_UNAVAILABLE",
    });
    expect(String(failure)).not.toContain("secret-fixture");
  });
});
