import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  durableApplicationEventSchema,
  preparedProposalSchema,
  voiceDialogueSnapshotContentSchema,
  voiceOperationReceiptViewSchema,
} from "../../../packages/contracts/src";
import {
  createVoiceStatePersistencePort,
  VoiceBookingRepository,
  type VoiceQueryExecutor,
} from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import { DIALOG_STATE_TRANSITIONS } from "../../../apps/api/src/modules/voice-booking/voice-session.service";
import { deriveExpressedIntent } from "../../../apps/api/src/observability/voice-booking-metrics.service";
import { VoiceDialogueState } from "../../../apps/voice-media-worker/src/dialogue/dialogue-state";

type RecordedQuery = {
  sql: string;
  values: readonly unknown[];
};

function makeFakeExecutor(
  handler: (
    sql: string,
    values: readonly unknown[],
    recorded: RecordedQuery[],
  ) => { rows: Array<Record<string, unknown>> } | Promise<{ rows: Array<Record<string, unknown>> }>,
): { executor: VoiceQueryExecutor; queries: RecordedQuery[] } {
  const queries: RecordedQuery[] = [];
  const executor: VoiceQueryExecutor = {
    async query(sql, values = []) {
      queries.push({ sql, values });
      const res = await handler(sql, values, queries);
      return {
        command: "SELECT",
        rowCount: res.rows.length,
        oid: 0,
        fields: [],
        rows: res.rows as never[],
      };
    },
  };
  return { executor, queries };
}

function makeRepositoryWithExecutor(executor: VoiceQueryExecutor): VoiceBookingRepository {
  const client = {
    query: executor.query.bind(executor),
    release: () => {},
  };
  const fakeDb = {
    isEnabled: () => true,
    query: executor.query.bind(executor),
    connect: async () => client,
  };
  return new VoiceBookingRepository(fakeDb as never);
}

describe("VCS-STATE-001: multi-task persistence, CAS, continuous lifecycle, and V0147 compatibility", () => {
  it("VA-L04/VA-L05/R02/R07: VoiceStatePersistencePort manages multi-task intents, idempotent proposals, and resource links", async () => {
    const intents = new Map<string, Record<string, unknown>>();
    const proposals = new Map<string, Record<string, unknown>>();
    const resourceLinks: Array<Record<string, unknown>> = [];
    const nowIso = "2026-12-08T04:00:00.000Z";
    const expiresIso = "2026-12-08T04:15:00.000Z";

    const { executor, queries } = makeFakeExecutor((sql, values) => {
      if (sql.includes("FROM voice.intent") && sql.includes("operation_ref = $2") && !sql.includes("LEFT JOIN")) {
        const key = `${String(values[0])}:${String(values[1])}`;
        const row = intents.get(key);
        return { rows: row ? [row] : [] };
      }
      if (sql.includes("INSERT INTO voice.intent")) {
        const key = `${String(values[0])}:${String(values[3])}`;
        const row = intents.get(key) ?? {
          intent_id: `intent-${intents.size + 1}`,
          voice_session_id: values[0],
          action: values[1],
          task_ref: values[2],
          operation_ref: values[3],
          effect: values[4],
          target_resource_type: values[5],
          target_resource_ref: values[6],
          current_draft_version: 0,
          bound_order_id: null,
          status: "drafting",
          created_at: nowIso,
          updated_at: nowIso,
        };
        intents.set(key, row);
        return { rows: [row] };
      }
      if (sql.includes("INSERT INTO voice.proposal")) {
        const proposalRef = String(values[0]);
        if (proposals.has(proposalRef)) {
          return { rows: [] };
        }
        const row = {
          proposal_id: `prop-uuid-${proposals.size + 1}`,
          proposal_ref: proposalRef,
          voice_session_id: values[1],
          intent_id: values[2],
          task_ref: values[3],
          operation_ref: values[4],
          proposal_version: values[5],
          effect: values[6],
          resource_refs: JSON.parse(String(values[7])),
          payload: JSON.parse(String(values[8])),
          payload_hash: values[9],
          resource_versions: JSON.parse(String(values[10])),
          policy_version: values[11],
          identity_grant_ref: values[12],
          location_evidence_refs: JSON.parse(String(values[13])),
          amount_minor: values[14],
          currency: values[15],
          amount_basis: values[16],
          authoritative_readback: values[17],
          readback_version: values[18],
          confirmation_purpose: values[19],
          status: "prepared",
          expires_at: values[20],
          created_at: nowIso,
          updated_at: nowIso,
        };
        proposals.set(proposalRef, row);
        return { rows: [row] };
      }
      if (sql.includes("FROM voice.proposal WHERE proposal_ref = $1")) {
        const row = proposals.get(String(values[0]));
        return { rows: row ? [row] : [] };
      }
      if (sql.includes("FROM voice.proposal") && sql.includes("expires_at > now()")) {
        const row = proposals.get(String(values[1]));
        if (row && row.voice_session_id === values[0] && row.status !== "invalidated") {
          return { rows: [row] };
        }
        return { rows: [] };
      }
      if (sql.includes("UPDATE voice.proposal") && sql.includes("status = 'invalidated'")) {
        const invalidated: Array<Record<string, unknown>> = [];
        for (const row of proposals.values()) {
          if (row.voice_session_id === values[0] && row.task_ref === values[1] && row.status === "prepared") {
            row.status = "invalidated";
            invalidated.push({ proposal_id: row.proposal_id });
          }
        }
        return { rows: invalidated };
      }
      if (sql.includes("INSERT INTO voice.call_resource_link")) {
        const row = {
          link_id: `link-${resourceLinks.length + 1}`,
          voice_session_id: values[0],
          call_id: values[1],
          intent_id: values[2],
          resource_type: values[3],
          resource_ref: values[4],
          ownership_source: values[5],
          created_at: nowIso,
        };
        resourceLinks.push(row);
        return { rows: [row] };
      }
      if (sql.includes("FROM voice.call_resource_link")) {
        const matching = resourceLinks.filter(
          (row) =>
            row.voice_session_id === values[0] &&
            (values.length === 1 || row.resource_type === values[1]),
        );
        return { rows: matching };
      }
      return { rows: [] };
    });

    const repo = makeRepositoryWithExecutor(executor);
    const port = createVoiceStatePersistencePort(repo);

    const outbound = await port.getOrCreateSessionTask({
      voiceSessionId: "sess-1",
      taskRef: "task-outbound",
      kind: "booking",
      executionRef: "op-outbound",
    });
    const returnTrip = await port.getOrCreateSessionTask({
      voiceSessionId: "sess-1",
      taskRef: "task-return",
      kind: "booking",
      executionRef: "op-return",
    });
    expect(outbound).toEqual({ taskRef: "task-outbound", created: true });
    expect(returnTrip).toEqual({ taskRef: "task-return", created: true });

    const replayOutbound = await port.getOrCreateSessionTask({
      voiceSessionId: "sess-1",
      taskRef: "task-outbound",
      kind: "booking",
      executionRef: "op-outbound",
    });
    expect(replayOutbound).toEqual({ taskRef: "task-outbound", created: false });

    const proposal = preparedProposalSchema.parse({
      proposalRef: "prop-outbound-1",
      proposalVersion: 1,
      taskRef: "task-outbound",
      operationRef: "op-outbound",
      effect: "create_booking",
      resourceRefs: [],
      payloadHash: "a".repeat(64),
      resourceVersions: {},
      policyVersion: "policy-20261207",
      locationEvidenceRefs: ["loc-1", "loc-2"],
      authoritativeReadback: "去程台北車站到松山機場",
      readbackVersion: "rb-1",
      confirmationPurpose: "create_booking",
      expiresAt: expiresIso,
    });

    const saved = await port.recordProposal({
      voiceSessionId: "sess-1",
      proposal,
      payloadJson: JSON.stringify({ pickup: "loc-1", dropoff: "loc-2" }),
    });
    const replayedProposal = await port.recordProposal({
      voiceSessionId: "sess-1",
      proposal,
      payloadJson: JSON.stringify({ pickup: "loc-1", dropoff: "loc-2" }),
    });
    expect(saved.proposalRef).toBe("prop-outbound-1");
    expect(replayedProposal.proposalRef).toBe("prop-outbound-1");
    expect(await port.getActiveProposal("sess-1", "prop-outbound-1")).not.toBeNull();
    expect(await port.getActiveProposal("sess-other", "prop-outbound-1")).toBeNull();

    const count = await port.invalidateProposalsForTask(
      "sess-1",
      "task-outbound",
      "slot_changed",
    );
    expect(count).toBe(1);
    expect(await port.getActiveProposal("sess-1", "prop-outbound-1")).toBeNull();

    await port.linkCallResource({
      voiceSessionId: "sess-1",
      callId: "call-1",
      taskRef: "task-outbound",
      resourceKind: "booking",
      resourceRef: "ord-1",
      actionKey: "act-1",
    });
    await port.linkCallResource({
      voiceSessionId: "sess-1",
      callId: "call-1",
      taskRef: "task-return",
      resourceKind: "booking",
      resourceRef: "ord-2",
      actionKey: "act-2",
    });
    await port.linkCallResource({
      voiceSessionId: "sess-1",
      callId: "call-1",
      taskRef: "task-lost",
      resourceKind: "case",
      resourceRef: "case-1",
      actionKey: "act-3",
    });

    expect(await port.listCallResourceRefs("sess-1", "booking")).toEqual([
      "ord-1",
      "ord-2",
    ]);
    expect(await port.listCallResourceRefs("sess-1", "case")).toEqual([
      "case-1",
    ]);
    expect(
      queries.some((q) => q.sql.includes("ON CONFLICT (proposal_ref) DO NOTHING")),
    ).toBe(true);
    expect(
      queries.some((q) => q.values[3] === "customer_case"),
    ).toBe(true);
  });

  it("VA-R02/VA-R07: findOperationByExecutionRef, findOperationByActionKey, and appendApplicationEvent serialize sequence and retry 23505", async () => {
    let seqAttempts = 0;
    const { executor, queries } = makeFakeExecutor((sql, values) => {
      if (sql.includes("FROM voice.intent AS i") && sql.includes("i.operation_ref = $2")) {
        return {
          rows: [
            {
              intent_id: "int-1",
              task_ref: "task-1",
              operation_ref: values[1],
              action: "create_owned_order",
              effect: "create_booking",
              target_resource_type: "order",
              target_resource_ref: "ord-1",
              bound_order_id: "ord-1",
              intent_status: "committed",
              intent_updated_at: "2026-12-08T04:01:00.000Z",
              command_id: "cmd-1",
              brand_id: "brand-1",
              call_id: "call-1",
              receipt_status: "succeeded",
              order_id: "ord-1",
              result_version: 2,
              error_code: null,
              receipt_updated_at: "2026-12-08T04:01:05.000Z",
            },
          ],
        };
      }
      if (sql.includes("FROM voice.command_receipt AS r")) {
        return {
          rows: [
            {
              intent_id: values[2],
              task_ref: "task-1",
              operation_ref: "op-1",
              action: values[3],
              effect: "create_booking",
              target_resource_type: "order",
              target_resource_ref: "ord-1",
              bound_order_id: "ord-1",
              intent_status: "committed",
              intent_updated_at: "2026-12-08T04:01:00.000Z",
              command_id: "cmd-1",
              brand_id: values[0],
              call_id: values[1],
              receipt_status: "succeeded",
              order_id: "ord-1",
              result_version: 2,
              error_code: null,
              receipt_updated_at: "2026-12-08T04:01:05.000Z",
            },
          ],
        };
      }
      if (sql.includes("INSERT INTO voice.application_event")) {
        seqAttempts += 1;
        if (seqAttempts === 1) {
          const err = new Error("duplicate sequence") as Error & { code: string };
          err.code = "23505";
          throw err;
        }
        return {
          rows: [
            {
              application_event_id: "ae-1",
              event_ref: values[0],
              voice_session_id: values[1],
              event_sequence: 4,
              task_ref: values[2],
              operation_ref: values[3],
              handoff_ref: values[4],
              resource_version: values[5],
              causation_ref: values[6],
              event_type: values[7],
              public_projection: JSON.parse(String(values[8])),
              occurred_at: values[9],
              created_at: "2026-12-08T04:02:00.000Z",
            },
          ],
        };
      }
      return { rows: [{ voice_session_id: values[0] }] };
    });

    const repo = makeRepositoryWithExecutor(executor);
    const port = createVoiceStatePersistencePort(repo);

    const byExec = await port.findOperationByExecutionRef("sess-1", "op-1");
    expect(voiceOperationReceiptViewSchema.parse(byExec)).toMatchObject({
      operationRef: "op-1",
      state: "succeeded",
      receiptVersion: 2,
      resourceRef: "ord-1",
    });

    const byAction = await port.findOperationByActionKey(
      "brand-1:call-1:int-1:create_owned_order",
    );
    expect(voiceOperationReceiptViewSchema.parse(byAction)).toMatchObject({
      actionKey: "brand-1:call-1:int-1:create_owned_order",
      state: "succeeded",
    });

    const event = durableApplicationEventSchema.parse({
      event_ref: "evt-1",
      event_sequence: 0,
      session_ref: "sess-1",
      task_ref: "task-1",
      operation_ref: "op-1",
      occurred_at: "2026-12-08T04:02:00.000Z",
      event_type: "booking.created",
      public_projection: { resource_ref: "ord-1" },
    });
    await port.appendApplicationEvent(event);

    expect(seqAttempts).toBe(2);
    expect(
      queries.filter((q) =>
        q.sql.includes("FROM voice.session WHERE voice_session_id = $1 FOR UPDATE"),
      ),
    ).toHaveLength(2);
  });

  it("VA-R08: upsertLocationTask fences CAS updates by resolution_version and voice_session_id", async () => {
    const { executor, queries } = makeFakeExecutor(() => ({ rows: [] }));
    const repo = makeRepositoryWithExecutor(executor);

    const updated = await repo.upsertLocationTask({
      locationTaskRef: "loc-task-1",
      voiceSessionId: "sess-1",
      taskRef: "task-1",
      field: "pickup",
      expectedVersion: 3,
      resolutionState: "candidates",
      currentClues: [],
      rejectedCandidateRefs: [],
      candidates: [],
      selectedCandidateRef: null,
      locationRef: null,
      locationKind: null,
      resolvedLocation: null,
      pickupPlan: null,
      operationalStatus: "not_checked",
      expiresAt: null,
    });

    expect(updated).toBeNull();
    expect(queries[0]?.sql).toContain("WHERE location_task_ref = $1");
    expect(queries[0]?.sql).toContain("AND resolution_version = $2");
    expect(queries[0]?.sql).toContain("AND voice_session_id = $14");
    expect(queries[0]?.values[13]).toBe("sess-1");
  });

  it("VA-L09/I12: continuous call and cancelled handoff transitions resume AI service while closed stays terminal", () => {
    expect(DIALOG_STATE_TRANSITIONS.greeting).toContain("reporting");
    expect(DIALOG_STATE_TRANSITIONS.reporting).toEqual(
      expect.arrayContaining([
        "collecting",
        "resolving",
        "confirming",
        "handoff_wait",
        "handoff_pending",
        "closed",
      ]),
    );
    expect(DIALOG_STATE_TRANSITIONS.handoff_pending).toEqual(
      expect.arrayContaining([
        "collecting",
        "resolving",
        "confirming",
        "reporting",
      ]),
    );
    expect(DIALOG_STATE_TRANSITIONS.handoff_wait).toEqual(
      expect.arrayContaining(["collecting", "resolving", "confirming"]),
    );
    expect(DIALOG_STATE_TRANSITIONS.closed).toEqual([]);
  });

  it("VA-L04/VA-L05/I07/VA-R09: VoiceDialogueState pauses/resumes concurrent tasks, supports unlimited location revisions, and survives structuredClone", () => {
    const emptySnapshot = new VoiceDialogueState().toSnapshotContent();
    expect(emptySnapshot).not.toHaveProperty("unclearTurns");
    expect(emptySnapshot).not.toHaveProperty("activeTaskRef");
    expect(emptySnapshot).not.toHaveProperty("tasks");

    const state = new VoiceDialogueState();
    state.focusTask("task-amend-tomorrow", "booking_change");
    state.recordLocationRevision("task-amend-tomorrow", "pickup", 1, [
      { placeId: "p1", label: "A", region: "TPE" },
    ]);
    state.recordLocationRevision("task-amend-tomorrow", "pickup", 2, [
      { placeId: "p2", label: "B", region: "TPE" },
    ]);
    state.recordLocationRevision("task-amend-tomorrow", "pickup", 3, [
      { placeId: "p3", label: "C", region: "TPE" },
    ]);
    // Must not trigger legacy 2-turn handoff cliff
    expect(state.handoff).toBeNull();
    expect(state.tasks["task-amend-tomorrow"]?.locationRevisions).toHaveLength(3);

    // Interrupt with yesterday lost-property case, then resume tomorrow amend
    state.focusTask("task-lost-yesterday", "customer_case");
    expect(state.focusedTaskRef).toBe("task-lost-yesterday");
    expect(state.tasks["task-amend-tomorrow"]?.paused).toBe(true);
    state.recordOperationReceipt("task-lost-yesterday", "op-case-1", "case-1");

    const resumed = state.resumeTask("task-amend-tomorrow");
    expect(resumed.paused).toBe(false);
    expect(state.tasks["task-lost-yesterday"]?.paused).toBe(true);
    expect(state.tasks["task-lost-yesterday"]?.resourceRefs).toEqual(["case-1"]);

    const cloned = structuredClone(state);
    expect(cloned.focusedTaskRef).toBe("task-amend-tomorrow");

    const snapshot = voiceDialogueSnapshotContentSchema.parse(
      state.toSnapshotContent(),
    );
    const restored = new VoiceDialogueState();
    restored.restoreFromSnapshotContent(snapshot);
    expect(restored.focusedTaskRef).toBe("task-amend-tomorrow");
    expect(restored.tasks["task-lost-yesterday"]?.operationRef).toBe("op-case-1");
    expect(restored.tasks["task-lost-yesterday"]?.paused).toBe(true);
    expect(restored.tasks["task-amend-tomorrow"]?.paused).toBe(false);
  });

  it("I18: deriveExpressedIntent avoids labeling non-booking customer service intents as new_booking", () => {
    expect(deriveExpressedIntent([{ action: "create_customer_case", effect: "create_customer_case" }], null)).toBe("other");
    expect(deriveExpressedIntent([{ action: "service_inquiry" }], null)).toBe("query");
    expect(
      deriveExpressedIntent(
        [
          { action: "create_customer_case" },
          { action: "create_owned_order", effect: "create_booking" },
        ],
        null,
      ),
    ).toBe("new_booking");
  });

  it("VA-A06/I17: V0147 drops single-order-per-call constraints while preserving per-action uniqueness and backfilling links", () => {
    const root = resolve(__dirname, "../../..");
    const v0147 = readFileSync(
      resolve(root, "infra/migrations/V0147__voice_continuous_llm_multi_task.sql"),
      "utf8",
    );
    expect(v0147).toContain("DROP INDEX IF EXISTS ops.ops_orders_call_id_unique");
    expect(v0147).toContain("DROP INDEX IF EXISTS ops.uq_phase1_owned_orders_call_id");
    expect(v0147).toContain("DROP INDEX IF EXISTS crm.uq_phase1_call_sessions_linked_order");
    expect(v0147).toContain("DROP INDEX IF EXISTS voice.uq_voice_intent_session_create");
    expect(v0147).toContain("uq_voice_intent_session_operation_ref");
    expect(v0147).toContain("INSERT INTO voice.call_resource_link");
    expect(v0147).toContain("uq_voice_confirmation_session_active_slot");
    expect(v0147).toContain("CREATE TABLE IF NOT EXISTS voice.application_event");
  });
});
