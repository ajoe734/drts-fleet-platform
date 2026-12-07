import { describe, expect, it, vi } from "vitest";
import type { BootstrapRequestIdentity } from "../../../apps/api/src/common/auth";
import { VoiceGovernanceController } from "../../../apps/api/src/modules/voice-booking/voice-governance.controller";
import {
  VoicePolicyService,
  parseVoiceKillSwitchFlagKey,
  voiceKillSwitchFlagKey,
} from "../../../apps/api/src/modules/voice-booking/voice-policy.service";
import { VoiceRetentionService } from "../../../apps/api/src/modules/voice-booking/voice-retention.service";
import type { VoiceBookingRepository } from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";

function identity(
  realm: "platform" | "ops",
  actorId: string,
): BootstrapRequestIdentity {
  return {
    authMode: "jwt_bearer",
    actorType: realm === "platform" ? "platform_admin" : "ops_user",
    actorId,
    principalId: actorId,
    subject: actorId,
    realm,
    tenantId: null,
    roleFamilies: [realm],
    roles: [realm === "platform" ? "platform_admin" : "ops_user"],
    scopes: [],
    requestId: "req-test",
  };
}

describe("VOICE-ARCH-COMPLETION-20261207: Voice Governance Control Plane", () => {
  it("persists scoped and global kill switches in admin.feature_flags and enforces scoped stops", async () => {
    expect(voiceKillSwitchFlagKey("global")).toBe("voice.admissionStopped");
    expect(voiceKillSwitchFlagKey("brand", "brand-alpha")).toBe(
      "voice.killSwitch.brand.brand-alpha",
    );
    expect(
      parseVoiceKillSwitchFlagKey("voice.killSwitch.language.hak-TW"),
    ).toEqual({
      scope: "language",
      scopeId: "hak-TW",
    });

    const flagRows = new Map<
      string,
      {
        flag_key: string;
        enabled: boolean;
        description: string;
        updated_at: Date;
      }
    >();
    const tx = {
      query: vi.fn(async (sql: string, values: unknown[] = []) => {
        if (sql.includes("INSERT INTO admin.feature_flags")) {
          const [flagKey, enabled, description] = values as [
            string,
            boolean,
            string,
          ];
          const row = {
            flag_key: flagKey,
            enabled,
            description,
            updated_at: new Date("2026-12-07T00:00:00.000Z"),
          };
          flagRows.set(flagKey, row);
          return { rows: [row], rowCount: 1 };
        }
        if (sql.includes("flag_key = ANY")) {
          const keys = (values[0] as string[]) ?? [];
          const rows = keys
            .map((k) => flagRows.get(k))
            .filter((r): r is NonNullable<typeof r> => Boolean(r))
            .map((r) => ({ flag_key: r.flag_key, enabled: r.enabled }));
          return { rows, rowCount: rows.length };
        }
        return {
          rows: Array.from(flagRows.values()),
          rowCount: flagRows.size,
        };
      }),
    };

    const policy = new VoicePolicyService();
    const saved = await policy.setKillSwitchDurable(tx as never, {
      scope: "language",
      scopeId: "hak-TW",
      active: true,
      reason: "ASR degradation on Hakka line",
      actorId: "admin-1",
    });
    expect(saved.active).toBe(true);
    expect(saved.flagKey).toBe("voice.killSwitch.language.hak-TW");

    const listed = await policy.listKillSwitchesDurable(tx as never);
    expect(listed).toHaveLength(1);

    await expect(
      policy.assertScopedKillSwitchesAllowed(tx as never, {
        brandId: "brand-alpha",
        language: "hak-TW",
      }),
    ).rejects.toMatchObject({ code: "VOICE_PBX_ADMISSION_STOPPED" });

    await expect(
      policy.assertScopedKillSwitchesAllowed(tx as never, {
        brandId: "brand-alpha",
        language: "zh-TW",
      }),
    ).resolves.toBeUndefined();

    // Clear in-memory cache and sync from durable store, then disable
    await policy.setKillSwitchDurable(tx as never, {
      scope: "language",
      scopeId: "hak-TW",
      active: false,
      reason: "Recovered",
      actorId: "admin-1",
    });
    await policy.syncScopedKillSwitchesDurable(tx as never);
    await expect(
      policy.assertScopedKillSwitchesAllowed(tx as never, {
        brandId: "brand-alpha",
        language: "hak-TW",
      }),
    ).resolves.toBeUndefined();
  });

  it("places/releases durable legal holds and executes legal-hold-aware retention sweeps with archival session flag", async () => {
    const executedSql: string[] = [];
    const deletedSnapshots: string[] = [];
    const holdRows = [
      {
        hold_id: "hold-1",
        case_number: "CASE-001",
        evidence_family: "voice_transcript",
        subject_ref: "sess-held",
        reason_code: "complaint_escalation",
        notes: "Hold this session",
        status: "active",
        placed_by: "ops-1",
        placed_at: new Date("2026-12-01T00:00:00.000Z"),
        released_by: null,
        released_at: null,
      },
    ];

    const tx = {
      query: vi.fn(async (sql: string, values: unknown[] = []) => {
        executedSql.push(sql.replace(/\s+/g, " ").trim());
        if (sql.includes("FROM voice.legal_hold")) {
          return {
            rows: holdRows.map((h) => ({
              hold_id: h.hold_id,
              case_number: h.case_number,
              subject_ref: h.subject_ref,
            })),
            rowCount: holdRows.length,
          };
        }
        if (
          sql.includes("FROM voice.dialogue_snapshot") &&
          sql.includes("retention_expires_at")
        ) {
          return {
            rows: [
              {
                voice_session_id: "sess-held",
                session_version: 1,
                retention_expires_at: new Date("2026-01-01T00:00:00.000Z"),
              },
              {
                voice_session_id: "sess-expired",
                session_version: 2,
                retention_expires_at: new Date("2026-01-01T00:00:00.000Z"),
              },
            ],
            rowCount: 2,
          };
        }
        if (sql.startsWith("DELETE FROM voice.dialogue_snapshot")) {
          deletedSnapshots.push(`${values[0]}:${values[1]}`);
          return { rows: [], rowCount: 1 };
        }
        if (sql.includes("INSERT INTO voice.retention_execution_log")) {
          return {
            rows: [
              {
                execution_id: "exec-1",
                executed_at: new Date("2026-12-07T00:00:00.000Z"),
              },
            ],
            rowCount: 1,
          };
        }
        return { rows: [], rowCount: 1 };
      }),
    };

    const mockRepo = {
      isEnabled: () => true,
      withTransaction: async <T>(fn: (executor: typeof tx) => Promise<T>) =>
        fn(tx),
      query: tx.query,
    } as unknown as VoiceBookingRepository;

    const retention = new VoiceRetentionService(mockRepo);
    const dryRun = await retention.runRetentionSweepDurable({
      family: "voice_transcript",
      mode: "dry-run",
      operatorId: "admin-1",
      now: new Date("2026-12-07T00:00:00.000Z"),
    });
    expect(dryRun.totalExamined).toBe(2);
    expect(dryRun.purgedCount).toBe(0);
    expect(dryRun.skippedHeldCount).toBe(1);
    expect(deletedSnapshots).toEqual([]);

    const applied = await retention.runRetentionSweepDurable({
      family: "voice_transcript",
      mode: "apply",
      operatorId: "admin-1",
      now: new Date("2026-12-07T00:00:00.000Z"),
    });
    expect(applied.totalExamined).toBe(2);
    expect(applied.purgedCount).toBe(1);
    expect(applied.skippedHeldCount).toBe(1);
    expect(deletedSnapshots).toEqual(["sess-expired:2"]);
    expect(
      executedSql.some((s) =>
        s.includes("SET LOCAL voice.allow_retention_archival = 'on'"),
      ),
    ).toBe(true);
    expect(
      executedSql.some((s) =>
        s.includes("INSERT INTO voice.dialogue_snapshot_purge_receipt"),
      ),
    ).toBe(true);

    // Non-platform role cannot release legal holds
    await expect(
      retention.releaseLegalHoldDurable(
        {
          holdId: "hold-1",
          releasedBy: "ops-1",
          releasedByRole: "ops_user",
        },
        tx as never,
      ),
    ).rejects.toMatchObject({ code: "LEGAL_HOLD_RELEASE_FORBIDDEN" });
  });

  it("gates retention apply and legal hold release on platform realm in VoiceGovernanceController", async () => {
    const repo = {
      isEnabled: () => true,
      listLineBindings: vi.fn(async () => []),
      upsertLineBinding: vi.fn(async (input) => ({
        lineBindingId: "lb-1",
        ...input,
        queueId: input.queueId ?? null,
        enabled: input.enabled ?? true,
        version: 1,
      })),
      setLineBindingEnabled: vi.fn(async () => null),
      listResourceScopes: vi.fn(async () => []),
      listRouteProfiles: vi.fn(async () => []),
    } as unknown as VoiceBookingRepository;
    const policy = new VoicePolicyService();
    const retention = new VoiceRetentionService(repo);
    const controller = new VoiceGovernanceController(repo, policy, retention);

    await expect(
      controller.releaseLegalHold(identity("ops", "ops-1"), "hold-1", {}, "r1"),
    ).rejects.toMatchObject({ code: "LEGAL_HOLD_RELEASE_FORBIDDEN" });

    await expect(
      controller.runRetentionSweep(
        identity("ops", "ops-1"),
        { family: "voice_transcript", mode: "apply" },
        "r2",
      ),
    ).rejects.toMatchObject({ code: "RETENTION_APPLY_FORBIDDEN" });

    await expect(
      controller.toggleLine("missing-id", { enabled: false }, "r3"),
    ).rejects.toMatchObject({ code: "VOICE_LINE_BINDING_NOT_FOUND" });

    const upserted = await controller.upsertLine(
      {
        providerAccountId: "twm-trunk-1",
        dnis: "+886255551234",
        brandId: "brand-alpha",
        operatingProfileId: "profile-default",
      },
      "r4",
    );
    expect(upserted.data.dnis).toBe("+886255551234");
  });
});
