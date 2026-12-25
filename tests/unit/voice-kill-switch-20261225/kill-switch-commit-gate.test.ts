import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { describe, expect, it, vi } from "vitest";

const apiRequire = createRequire(
  new URL("../../../apps/api/package.json", import.meta.url),
);
const { Module } = apiRequire("@nestjs/common") as {
  Module: (metadata: Record<string, unknown>) => ClassDecorator;
};
const { NestFactory } = apiRequire("@nestjs/core") as {
  NestFactory: {
    createApplicationContext: (
      moduleCls: unknown,
      options?: { logger?: boolean; abortOnError?: boolean },
    ) => Promise<{
      get: <T>(token: unknown) => T;
      close: () => Promise<void>;
    }>;
  };
};

import { computePayloadHash } from "../../../apps/api/src/common/idempotency/canonical-json";
import { VoiceBookingDraftService } from "../../../apps/api/src/modules/voice-booking/voice-booking-draft.service";
import { VoiceBookingModule } from "../../../apps/api/src/modules/voice-booking/voice-booking.module";
import {
  VoiceBookingRepository,
  type VoiceQueryExecutor,
} from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import { VoiceConfirmationService } from "../../../apps/api/src/modules/voice-booking/voice-confirmation.service";
import { VoiceEvidenceService } from "../../../apps/api/src/modules/voice-booking/voice-evidence.service";
import {
  VOICE_ADMISSION_STOP_FLAG,
  VoicePolicyService,
} from "../../../apps/api/src/modules/voice-booking/voice-policy.service";
import { rebookRefs } from "../../../apps/api/src/modules/voice-booking/voice-rebook-preflight";
import { captureR03CallerEvidence } from "../voice-r03-confirm-utterance-evidence-20261210/bridge-fixture";
import type {
  TrustedExecutionContext,
  VoiceProposalEffect,
} from "@drts/contracts";

function makeTrustedContext(
  voiceSessionId: string,
  overrides: Partial<TrustedExecutionContext> = {},
): TrustedExecutionContext {
  return {
    voiceSessionId,
    resourceScopeId: "scope-alpha",
    routeProfileVersion: 1,
    controlOwner: "ai",
    leaseEpoch: 1,
    sessionVersion: 2,
    providerConnectionGeneration: 1,
    providerResponseId: "resp-1",
    providerCallId: "pcall-1",
    executionRef: "exec-1",
    sourceUtteranceRefs: ["utt-after-readback"],
    inputEpoch: 1,
    lastProcessedInputSequence: 10,
    confirmationEvidenceRef: "utt-after-readback",
    ...overrides,
  };
}

function makeHarness(options: {
  effect?: VoiceProposalEffect;
  brandId?: string;
  lineBindingId?: string;
  dnis?: string;
  globalStopped?: unknown;
  policy?: VoicePolicyService | null;
  lineBindingMissing?: boolean;
  flagQueryThrows?: boolean;
  scopedQueryThrows?: boolean;
  missingGlobalFlag?: boolean;
  payloadOverride?: Record<string, unknown>;
  proposalStatus?: string;
  resourceRefs?: string[];
  operationRef?: string;
  taskRef?: string;
}) {
  const sid = `sess_${randomUUID().slice(0, 8)}`;
  const brandId = options.brandId ?? "brand-alpha";
  const lineBindingId = options.lineBindingId ?? "line-alpha-1";
  const dnis = options.dnis ?? "0255501001";
  const effect = options.effect ?? "create_booking";
  const now = new Date().toISOString();
  const expiresAt = new Date(Date.now() + 300_000).toISOString();
  const proposalRef = `prop_${randomUUID().slice(0, 8)}`;
  const intentId = `intent_${proposalRef}`;
  const operationRef = options.operationRef ?? `op_${proposalRef}`;
  const taskRef = options.taskRef ?? `task_${proposalRef}`;
  const payload = options.payloadOverride ?? { pickup: "Taipei 101" };

  const flags = new Map<
    string,
    {
      flag_key: string;
      enabled: unknown;
      description: string;
      updated_at: Date;
    }
  >();
  if (!options.missingGlobalFlag) {
    flags.set(VOICE_ADMISSION_STOP_FLAG, {
      flag_key: VOICE_ADMISSION_STOP_FLAG,
      enabled: options.globalStopped ?? false,
      description: "seed",
      updated_at: new Date(),
    });
  }

  const session: Record<string, unknown> = {
    voice_session_id: sid,
    call_id: `call_${sid}`,
    provider_account_id: "acct-1",
    resource_scope_id: "scope-alpha",
    line_binding_id: lineBindingId,
    control_owner: "ai",
    dialog_state: "confirming",
    media_state: "active",
    confirmation_state: "none",
    commit_status: "none",
    conversation_mode: "active",
    active_confirmation_id: null,
    session_version: 2,
    lease_epoch: 1,
    input_epoch: 1,
    last_resolved_input_epoch: 1,
    last_applied_control_sequence: 10,
    pending_input: false,
    created_at: now,
    updated_at: now,
  };

  const proposal: Record<string, unknown> = {
    proposal_id: `prop_id_${proposalRef}`,
    proposal_ref: proposalRef,
    voice_session_id: sid,
    intent_id: intentId,
    task_ref: taskRef,
    operation_ref: operationRef,
    proposal_version: 1,
    effect,
    resource_refs: options.resourceRefs ?? [],
    payload,
    payload_hash: computePayloadHash(payload),
    resource_versions: {},
    policy_version: "v2026.12.25",
    identity_grant_ref: null,
    location_evidence_refs: [],
    amount_minor: null,
    currency: null,
    amount_basis: null,
    authoritative_readback: "請確認本次叫車。",
    readback_version: "zh-TW-v1",
    confirmation_purpose: effect,
    status: options.proposalStatus ?? "prepared",
    expires_at: expiresAt,
    created_at: now,
    updated_at: now,
  };

  const confirmations: Array<Record<string, unknown>> = [];
  const ordersCreated: string[] = [];
  const appEvents: Array<Record<string, unknown>> = [];
  let intentStatus = "drafting";
  const receipts = new Map<string, Record<string, unknown>>();
  const stateFlags = {
    flagQueryThrows: options.flagQueryThrows ?? false,
    scopedQueryThrows: options.scopedQueryThrows ?? false,
    lineBindingMissing: options.lineBindingMissing ?? false,
  };

  const client = {
    query: vi.fn(async (sql: string, values: unknown[] = []) => {
      const text = sql.replace(/\s+/g, " ").trim();
      if (
        text === "BEGIN" ||
        text === "COMMIT" ||
        text === "ROLLBACK" ||
        text.startsWith("SET LOCAL")
      ) {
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
        if (stateFlags.flagQueryThrows) {
          throw new Error("secret-db-connection-string");
        }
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
        if (stateFlags.scopedQueryThrows) {
          throw new Error("secret-scoped-db-connection-string");
        }
        const keys = (values[0] as string[]) ?? [];
        const rows = keys
          .map((key) => flags.get(key))
          .filter((row): row is NonNullable<typeof row> => Boolean(row))
          .map((row) => ({ flag_key: row.flag_key, enabled: row.enabled }));
        return { rows, rowCount: rows.length };
      }
      if (
        text.startsWith("SELECT") &&
        text.includes("FROM voice.resource_scope")
      ) {
        return {
          rows: [
            {
              scope_id: "scope-alpha",
              brand_id: brandId,
              operating_unit_id: null,
              runtime_mapping: {},
              granted_by: "test",
              status: "active",
              version: 1,
            },
          ],
          rowCount: 1,
        };
      }
      if (
        text.startsWith("SELECT") &&
        text.includes("FROM voice.line_binding")
      ) {
        if (stateFlags.lineBindingMissing) {
          return { rows: [], rowCount: 0 };
        }
        return {
          rows: [
            {
              line_binding_id: lineBindingId,
              dnis,
              brand_id: brandId,
            },
          ],
          rowCount: 1,
        };
      }
      if (
        text.startsWith("SELECT") &&
        text.includes("FROM voice.session") &&
        text.includes("FOR UPDATE")
      ) {
        return { rows: [{ voice_session_id: sid }], rowCount: 1 };
      }
      if (text.startsWith("SELECT") && text.includes("FROM voice.session")) {
        return { rows: [session], rowCount: 1 };
      }
      if (text.startsWith("SELECT") && text.includes("FROM voice.proposal")) {
        return { rows: [proposal], rowCount: 1 };
      }
      if (
        text.startsWith("SELECT") &&
        text.includes("FROM voice.confirmation") &&
        text.includes("FOR UPDATE")
      ) {
        const c = confirmations.find((row) => row.state === "awaiting_answer");
        return {
          rows: c ? [{ confirmation_id: c.confirmation_id }] : [],
          rowCount: c ? 1 : 0,
        };
      }
      if (
        text.includes("UPDATE voice.confirmation") &&
        text.includes("SET state = 'awaiting_answer'")
      ) {
        const c = confirmations.find(
          (row) =>
            row.confirmation_id === values[0] &&
            row.state === "readback_playing",
        );
        if (!c) return { rows: [], rowCount: 0 };
        c.state = "awaiting_answer";
        c.armed_after_playback_seq = Number(values[2]);
        c.playback_generation = Number(values[3]);
        c.evidence = {
          ...(c.evidence as Record<string, unknown>),
          armedAtInputEpoch: session.input_epoch,
        };
        return { rows: [{ confirmation_id: c.confirmation_id }], rowCount: 1 };
      }
      if (
        text.includes("UPDATE voice.confirmation") &&
        text.includes("SET state = 'consumed'")
      ) {
        const c = confirmations.find(
          (row) => row.confirmation_id === values[0],
        );
        if (c) {
          c.state = "consumed";
          c.decision = "confirm";
          c.confirmed_at = values[2];
        }
        return { rows: [], rowCount: 1 };
      }
      if (text.includes("INSERT INTO voice.confirmation")) {
        const row: Record<string, unknown> = {
          confirmation_id: values[0],
          voice_session_id: values[1],
          intent_id: values[2],
          draft_version: values[3],
          action: values[4],
          confirmation_method: "speech_llm",
          snapshot_hash: values[5],
          readback_playback_id: values[6],
          input_epoch: values[7],
          media_epoch: 0,
          control_sequence: values[8],
          lease_epoch: values[9],
          evidence: JSON.parse(String(values[10])),
          state: "readback_playing",
          expires_at: values[11],
          proposal_id: values[12],
          confirmation_purpose: values[13],
          playback_generation: values[14],
          armed_after_playback_seq: null,
          created_at: now,
        };
        confirmations.push(row);
        return { rows: [row], rowCount: 1 };
      }
      if (
        text.startsWith("SELECT confirmation_id FROM voice.confirmation") &&
        text.includes("proposal_id = $2")
      ) {
        const c = confirmations.find((row) => row.proposal_id === values[1]);
        return {
          rows: c ? [{ confirmation_id: c.confirmation_id }] : [],
          rowCount: c ? 1 : 0,
        };
      }
      if (
        text.startsWith("SELECT") &&
        text.includes("FROM voice.confirmation") &&
        text.includes(
          "state IN ('readback_playing', 'awaiting_answer', 'accepted')",
        )
      ) {
        const active = confirmations
          .filter((row) =>
            ["readback_playing", "awaiting_answer", "accepted"].includes(
              String(row.state),
            ),
          )
          .at(-1);
        return { rows: active ? [active] : [], rowCount: active ? 1 : 0 };
      }
      if (text.includes("UPDATE voice.proposal SET status = $2")) {
        proposal.status = String(values[1]);
        return { rows: [], rowCount: 1 };
      }
      if (text.includes("UPDATE voice.session")) {
        const stateMatch = text.match(/confirmation_state = '([a-z_]+)'/);
        if (stateMatch) session.confirmation_state = stateMatch[1];
        if (text.includes("active_confirmation_id = NULL")) {
          session.active_confirmation_id = null;
        } else if (text.includes("active_confirmation_id = $2")) {
          session.active_confirmation_id = values[1];
        }
        session.session_version = Number(session.session_version) + 1;
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }),
    release: () => {},
  };

  const tx = { query: client.query } as unknown as VoiceQueryExecutor;
  const repo = new VoiceBookingRepository({
    isEnabled: () => true,
    query: client.query,
    connect: async () => client,
  } as never);
  vi.spyOn(repo, "findOperationReceiptByExecutionRef").mockImplementation(
    async (_sid, ref) => (receipts.get(ref) as never) ?? null,
  );
  vi.spyOn(repo, "bindIntentResource").mockImplementation(async (input) => {
    intentStatus = input.status;
    receipts.set(operationRef, {
      operationRef,
      taskRef,
      effect,
      state: input.status,
      resourceType: "order",
      resourceRef: null,
      receiptVersion: 1,
      actionKey: operationRef,
      updatedAt: now,
    });
    return { intentId, status: intentStatus } as never;
  });
  vi.spyOn(repo, "appendApplicationEvent").mockImplementation(async (input) => {
    const evt = {
      applicationEventId: `aevt_${appEvents.length + 1}`,
      eventSequence: appEvents.length + 1,
      ...input,
      createdAt: now,
    };
    appEvents.push(evt);
    return evt as never;
  });

  const policy =
    options.policy === null
      ? (null as unknown as VoicePolicyService)
      : (options.policy ?? new VoicePolicyService());
  const confirmation = new VoiceConfirmationService(
    repo,
    {} as never,
    {} as never,
    undefined,
    policy,
  );

  async function presentAndArm() {
    const presented = await confirmation.presentProposalConfirmation({
      voiceSessionId: sid,
      proposalRef,
      trustedContext: makeTrustedContext(sid),
    });
    if (!presented.ok)
      throw new Error(`present failed: ${presented.errorCode}`);
    const confirmationId = presented.confirmationId;
    const callerEvidence = await captureR03CallerEvidence(
      sid,
      confirmationId,
      (meta) =>
        confirmation.markProposalReadbackCompleted({
          voiceSessionId: sid,
          confirmationId,
          ...meta,
        }),
    );
    return {
      confirmationId,
      trustedWithEvidence: makeTrustedContext(sid, {
        ...callerEvidence,
        sessionVersion: Number(session.session_version),
      }),
    };
  }

  return {
    sid,
    brandId,
    lineBindingId,
    dnis,
    proposalRef,
    operationRef,
    taskRef,
    tx,
    flags,
    stateFlags,
    policy,
    confirmation,
    proposal,
    confirmations,
    ordersCreated,
    receipts,
    appEvents,
    getIntentStatus: () => intentStatus,
    presentAndArm,
  };
}

describe("UV-EXEC-029-DEV-2 VoiceConfirmationService kill-switch commit gate", () => {
  it("DI assembly: VoiceBookingModule registers and NestFactory requires VoicePolicyService for VoiceConfirmationService", async () => {
    const providers = Reflect.getMetadata(
      "providers",
      VoiceBookingModule,
    ) as unknown[];
    expect(providers).toContain(VoiceConfirmationService);
    expect(providers).toContain(VoicePolicyService);

    @Module({
      providers: [
        VoiceConfirmationService,
        VoicePolicyService,
        { provide: VoiceBookingRepository, useValue: {} },
        { provide: VoiceEvidenceService, useValue: {} },
        { provide: VoiceBookingDraftService, useValue: {} },
      ],
    })
    class ValidAssemblyModule {}

    const app = await NestFactory.createApplicationContext(
      ValidAssemblyModule,
      { logger: false, abortOnError: false },
    );
    try {
      const service = app.get<VoiceConfirmationService>(
        VoiceConfirmationService,
      );
      const injectedPolicy = app.get<VoicePolicyService>(VoicePolicyService);
      expect(service).toBeInstanceOf(VoiceConfirmationService);
      expect(injectedPolicy).toBeInstanceOf(VoicePolicyService);
      expect(
        (service as unknown as { policy: VoicePolicyService }).policy,
      ).toBe(injectedPolicy);
    } finally {
      await app.close();
    }

    @Module({
      providers: [
        VoiceConfirmationService,
        { provide: VoiceBookingRepository, useValue: {} },
        { provide: VoiceEvidenceService, useValue: {} },
        { provide: VoiceBookingDraftService, useValue: {} },
      ],
    })
    class MissingPolicyModule {}

    await expect(
      NestFactory.createApplicationContext(MissingPolicyModule, {
        logger: false,
        abortOnError: false,
      }),
    ).rejects.toThrow(/VoicePolicyService/);
  });

  it("fails closed with CAPABILITY_UNAVAILABLE when policy dependency is missing at runtime", async () => {
    const h = makeHarness({ effect: "create_booking", policy: null });
    const armed = await h.presentAndArm();
    const res = await h.confirmation.respondToProposalConfirmation({
      voiceSessionId: h.sid,
      proposalRef: h.proposalRef,
      decision: "confirm",
      trustedContext: armed.trustedWithEvidence,
      onConfirmed: async () => {
        h.ordersCreated.push("order-should-not-exist");
        return { orderId: "order-should-not-exist" };
      },
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.errorCode).toBe("CAPABILITY_UNAVAILABLE");
      expect(res.message).toMatch(/真人|回撥/);
    }
    expect(h.ordersCreated).toHaveLength(0);
    expect(h.proposal.status).toBe("awaiting_confirmation");
  });

  it.each([
    "create_booking",
    "change_booking",
    "execute_policy_refund",
  ] as const)(
    "blocks %s confirmation after global kill switch is activated without consuming confirmation",
    async (effect) => {
      const h = makeHarness({ effect, globalStopped: false });
      const armed = await h.presentAndArm();

      await h.policy.setKillSwitchDurable(h.tx, {
        scope: "global",
        active: true,
        reason: "global-stop-test",
        actorId: "ops-test",
      });

      const result = await h.confirmation.respondToProposalConfirmation({
        voiceSessionId: h.sid,
        proposalRef: h.proposalRef,
        decision: "confirm",
        trustedContext: armed.trustedWithEvidence,
        onConfirmed: async () => {
          h.ordersCreated.push("order-blocked");
          return { orderId: "order-blocked" };
        },
      });

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errorCode).toBe("CAPABILITY_UNAVAILABLE");
        expect(result.message).toMatch(/真人|回撥/);
      }
      expect(h.ordersCreated).toHaveLength(0);
      expect(h.proposal.status).toBe("awaiting_confirmation");
      expect(h.confirmations[0]?.state).toBe("awaiting_answer");
    },
  );

  it.each([
    "cancel_booking",
    "schedule_callback",
    "create_customer_case",
    "append_customer_case",
    "submit_refund_review",
  ] as const)("allows %s during active global kill switch", async (effect) => {
    const h = makeHarness({ effect, globalStopped: true });
    const armed = await h.presentAndArm();

    const result = await h.confirmation.respondToProposalConfirmation({
      voiceSessionId: h.sid,
      proposalRef: h.proposalRef,
      decision: "confirm",
      trustedContext: armed.trustedWithEvidence,
      onConfirmed: async () => ({ executed: effect }),
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.status).toBe("accepted");
      expect(result.executionResult).toEqual({ executed: effect });
    }
  });

  const guardedEffects = [
    "create_booking",
    "change_booking",
    "execute_policy_refund",
  ] as const;
  const unreadableCases = [
    ["flag query error", { flagQueryThrows: true }],
    ["scoped query error", { scopedQueryThrows: true }],
    ["missing global flag", { missingGlobalFlag: true }],
    ["malformed global flag", { globalStopped: "false" }],
    ["missing line binding", { lineBindingMissing: true }],
  ] as const;

  it.each(
    guardedEffects.flatMap((effect) =>
      unreadableCases.map(
        ([label, overrides]) => [effect, label, overrides] as const,
      ),
    ),
  )(
    "fails closed for %s when kill-switch state is unreadable (%s)",
    async (effect, _label, overrides) => {
      const h = makeHarness({ effect, ...overrides });
      const armed = await h.presentAndArm();
      const result = await h.confirmation.respondToProposalConfirmation({
        voiceSessionId: h.sid,
        proposalRef: h.proposalRef,
        decision: "confirm",
        trustedContext: armed.trustedWithEvidence,
        onConfirmed: async () => {
          h.ordersCreated.push("order-must-fail-closed");
          return { orderId: "order-must-fail-closed" };
        },
      });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errorCode).toBe("CAPABILITY_UNAVAILABLE");
        expect(result.message).not.toContain("secret-");
      }
      expect(h.ordersCreated).toHaveLength(0);
    },
  );

  it.each([
    ["brand", () => "brand-alpha"],
    ["line", () => "line-alpha-1"],
    ["line", () => "0255501001"],
  ] as const)(
    "blocks by %s scope (%s) and recovers immediately when replica B clears it",
    async (scope, getScopeId) => {
      const h = makeHarness({
        effect: "create_booking",
        brandId: "brand-alpha",
        lineBindingId: "line-alpha-1",
        dnis: "0255501001",
      });
      const replicaB = new VoicePolicyService();
      const armed = await h.presentAndArm();
      const scopeId = getScopeId();

      await h.policy.setKillSwitchDurable(h.tx, {
        scope,
        scopeId,
        active: true,
        reason: `stop-${scope}-${scopeId}`,
        actorId: "ops-a",
      });

      const blocked = await h.confirmation.respondToProposalConfirmation({
        voiceSessionId: h.sid,
        proposalRef: h.proposalRef,
        decision: "confirm",
        trustedContext: armed.trustedWithEvidence,
        onConfirmed: async () => {
          h.ordersCreated.push("should-not-create");
          return { orderId: "should-not-create" };
        },
      });
      expect(blocked.ok).toBe(false);
      if (!blocked.ok) {
        expect(blocked.errorCode).toBe("CAPABILITY_UNAVAILABLE");
      }
      expect(h.ordersCreated).toHaveLength(0);

      // Replica B clears -> Replica A recovers immediately without restart
      await replicaB.setKillSwitchDurable(h.tx, {
        scope,
        scopeId,
        active: false,
        reason: `clear-${scope}-${scopeId}`,
        actorId: "ops-b",
      });

      const allowed = await h.confirmation.respondToProposalConfirmation({
        voiceSessionId: h.sid,
        proposalRef: h.proposalRef,
        decision: "confirm",
        trustedContext: armed.trustedWithEvidence,
        onConfirmed: async () => {
          const id = "order-after-clear";
          h.ordersCreated.push(id);
          return { orderId: id };
        },
      });
      expect(allowed.ok).toBe(true);
      expect(h.ordersCreated).toEqual(["order-after-clear"]);
    },
  );

  it("replays already-committed confirmation receipt during kill switch without re-executing onConfirmed", async () => {
    const h = makeHarness({ effect: "create_booking", globalStopped: false });
    const armed = await h.presentAndArm();
    const onConfirmed = vi.fn(async () => {
      h.ordersCreated.push("order-once");
      return { orderId: "order-once" };
    });

    const first = await h.confirmation.respondToProposalConfirmation({
      voiceSessionId: h.sid,
      proposalRef: h.proposalRef,
      decision: "confirm",
      trustedContext: armed.trustedWithEvidence,
      onConfirmed,
    });
    expect(first.ok).toBe(true);
    h.receipts.set(h.operationRef, {
      operationRef: h.operationRef,
      taskRef: h.taskRef,
      effect: "create_booking",
      state: "succeeded",
      resourceType: "order",
      resourceRef: "order-once",
      receiptVersion: 1,
      actionKey: h.operationRef,
      updatedAt: new Date().toISOString(),
    });

    await h.policy.setKillSwitchDurable(h.tx, {
      scope: "global",
      active: true,
      reason: "post-commit-stop",
      actorId: "ops-test",
    });

    const replay = await h.confirmation.respondToProposalConfirmation({
      voiceSessionId: h.sid,
      proposalRef: h.proposalRef,
      decision: "confirm",
      trustedContext: armed.trustedWithEvidence,
      onConfirmed,
    });
    expect(replay.ok).toBe(true);
    if (replay.ok) {
      expect(replay.idempotentReplay).toBe(true);
      expect(replay.recoveredReceipt?.resourceRef).toBe("order-once");
    }
    expect(onConfirmed).toHaveBeenCalledTimes(1);
    expect(h.ordersCreated).toEqual(["order-once"]);
  });

  it("rebook step 1 (cancel_booking with rebook) under kill switch rejects before cancelling original order", async () => {
    const attemptRef = `rebook_${randomUUID().slice(0, 8)}`;
    const refs = rebookRefs(attemptRef);
    const binding = {
      attemptRef,
      bookingRef: "ord-orig-1",
      callId: "unused",
      lease: 1,
      identityGrantRef: "grant-1",
      originalVersion: 1,
      originalStatus: "created",
      originalHash: "h-orig",
      dispatchHash: null,
      qualificationHash: "h-qual",
      product: "taxi_reservation",
      expiresAt: new Date(Date.now() + 300_000).toISOString(),
    };
    const h = makeHarness({
      effect: "cancel_booking",
      globalStopped: true,
      operationRef: refs.cancelOp,
      taskRef: `task_${attemptRef}`,
      payloadOverride: { rebook: binding },
    });
    const rebookConf =
      await import("../../../apps/api/src/modules/voice-booking/voice-rebook-confirmation");
    const spy = vi
      .spyOn(rebookConf, "canConfirmRebookStep")
      .mockResolvedValue(true);
    try {
      const armed = await h.presentAndArm();
      const res = await h.confirmation.respondToProposalConfirmation({
        voiceSessionId: h.sid,
        proposalRef: h.proposalRef,
        decision: "confirm",
        trustedContext: armed.trustedWithEvidence,
        onConfirmed: async () => {
          h.ordersCreated.push("cancelled-should-not-run");
          return { cancelled: true };
        },
      });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.errorCode).toBe("CAPABILITY_UNAVAILABLE");
        expect(res.message).toMatch(/真人|回撥/);
      }
      expect(h.ordersCreated).toHaveLength(0);
      expect(h.proposal.status).toBe("awaiting_confirmation");
      expect(h.confirmations[0]?.state).toBe("awaiting_answer");
    } finally {
      spy.mockRestore();
    }
  });

  it("rebook step 2 under kill switch consumes confirmation without creating new order and records failed intent/event", async () => {
    const attemptRef = `rebook_${randomUUID().slice(0, 8)}`;
    const refs = rebookRefs(attemptRef);
    const binding = {
      attemptRef,
      bookingRef: "ord-orig-1",
      callId: "unused",
      lease: 1,
      identityGrantRef: "grant-1",
      originalVersion: 1,
      originalStatus: "created",
      originalHash: "h-orig",
      dispatchHash: null,
      qualificationHash: "h-qual",
      product: "taxi_reservation",
      expiresAt: new Date(Date.now() + 300_000).toISOString(),
    };
    const h = makeHarness({
      effect: "create_booking",
      globalStopped: true,
      operationRef: refs.createOp,
      taskRef: `task_${attemptRef}`,
      payloadOverride: { rebook: binding },
    });
    // Bypass canConfirmRebookStep's DB lookup in this isolated unit test by
    // spying only on the preflight helpers' DB read queries.
    const rebookConf =
      await import("../../../apps/api/src/modules/voice-booking/voice-rebook-confirmation");
    const spy = vi
      .spyOn(rebookConf, "canConfirmRebookStep")
      .mockResolvedValue(true);
    try {
      const armed = await h.presentAndArm();
      const res = await h.confirmation.respondToProposalConfirmation({
        voiceSessionId: h.sid,
        proposalRef: h.proposalRef,
        decision: "confirm",
        trustedContext: armed.trustedWithEvidence,
        onConfirmed: async () => {
          h.ordersCreated.push("replacement-should-not-exist");
          return { orderId: "replacement-should-not-exist" };
        },
      });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.errorCode).toBe("CAPABILITY_UNAVAILABLE");
        expect(res.failedReplacement?.proposalRef).toBe(h.proposalRef);
        expect(res.message).toMatch(/真人|回撥/);
      }
      expect(h.ordersCreated).toHaveLength(0);
      expect(h.proposal.status).toBe("consumed");
      expect(h.getIntentStatus()).toBe("failed");
      expect(
        h.appEvents.some((evt) => evt.eventType === "create_booking_failed"),
      ).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });
});
