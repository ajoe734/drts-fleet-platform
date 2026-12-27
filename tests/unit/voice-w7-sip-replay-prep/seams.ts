/** Memory boundaries only. No SQL emulator, network, order writer or provider client. */
import { randomUUID } from "node:crypto";
import type {
  OwnedOrderRecord,
  PreparedProposal,
  VoiceAgentToolCall,
  VoiceConfirmationSlot,
  VoiceOperationReceiptView,
  VoiceProposalEffect,
  VoiceToolExecutionResult,
  VoiceUtteranceEvidence,
} from "@drts/contracts";
import { VoiceHandoffQueueService } from "../../../apps/api/src/modules/callcenter/voice-handoff-queue.service";
import { VoiceHandoffService } from "../../../apps/api/src/modules/voice-booking/voice-handoff.service";
import { VoiceHandoffToolPorts } from "../../../apps/api/src/modules/voice-booking/voice-handoff-tool-ports";
import { VoiceDomainToolPorts } from "../../../apps/api/src/modules/voice-booking/voice-domain-tool-ports";
import {
  VoiceBookingRepository,
  type VoiceApplicationEventRecord,
} from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import { VoiceConfirmationService } from "../../../apps/api/src/modules/voice-booking/voice-confirmation.service";
import { PaymentRefundService } from "../../../apps/api/src/modules/passenger-app/payment/payment-refund.service";
import type { PaymentRefundRepository } from "../../../apps/api/src/modules/passenger-app/payment/payment-refund.repository";
import { FakePaymentProvider } from "../../../apps/api/src/modules/passenger-app/payment/fake-payment-provider";
import type { VoiceVerifiedExecutionContext } from "../../../apps/api/src/modules/voice-booking/voice-customer-service-ports";

export const SID = "synthetic-replay-session";
export function context(ref = "utt-synthetic"): VoiceVerifiedExecutionContext {
  return {
    trusted: {
      voiceSessionId: SID,
      resourceScopeId: "synthetic-scope",
      routeProfileVersion: 1,
      controlOwner: "ai",
      leaseEpoch: 1,
      sessionVersion: 1,
      providerConnectionGeneration: 1,
      providerResponseId: "synthetic-response",
      providerCallId: "synthetic-call",
      executionRef: ref,
      sourceUtteranceRefs: [ref],
      confirmationEvidenceRef: ref,
      inputEpoch: 1,
      lastProcessedInputSequence: 100,
    },
    conversationMode: "active",
    grant: null,
    activeTaskRef: "synthetic-task",
  };
}
export type Observation = {
  tool: string;
  input: unknown;
  output: unknown;
  effects: unknown[];
};
export function confirmationSeam() {
  type Row = Record<string, unknown>;
  let now = Date.now();
  const receipts = new Map<string, VoiceOperationReceiptView>();
  const evidences = new Map<string, VoiceUtteranceEvidence>();
  let sessions = new Map<string, Row>();
  let intents = new Map<string, Row>();
  let proposals = new Map<string, Row>();
  let confirmations: Row[] = [];
  let receiptRows = new Map<string, Row>();
  let txSnapshot: {
    sessions: Map<string, Row>;
    intents: Map<string, Row>;
    proposals: Map<string, Row>;
    confirmations: Row[];
    receiptRows: Map<string, Row>;
  } | null = null;

  const seedSession = (voiceSessionId: string, leaseEpoch = 1) => {
    const nowIso = new Date(now).toISOString();
    const existing = sessions.get(voiceSessionId);
    sessions.set(voiceSessionId, {
      voice_session_id: voiceSessionId,
      call_id: `call_${voiceSessionId}`,
      provider_account_id: "synthetic-acct",
      provider_call_id: "synthetic-call",
      resource_scope_id: "synthetic-scope",
      line_binding_id: "synthetic-line",
      route_profile_id: "synthetic-profile",
      route_profile_version: 1,
      dialog_state: "confirming",
      media_state: "active",
      control_owner: "ai",
      lease_epoch: leaseEpoch,
      session_version: Number(existing?.session_version ?? 1),
      commit_status: "none",
      recording_state: "none",
      confirmation_state: String(existing?.confirmation_state ?? "none"),
      outcome: null,
      input_epoch: 1,
      pending_input: false,
      last_resolved_input_epoch: 1,
      last_applied_control_sequence: 100,
      dialogue_snapshot_fence_version: 1,
      dialogue_snapshot_history_unavailable_floor: 0,
      conversation_mode: "active",
      active_confirmation_id: existing?.active_confirmation_id ?? null,
      created_at: existing?.created_at ?? nowIso,
      updated_at: nowIso,
    });
  };
  seedSession(SID, 1);

  const sqlResult = (command: string, rows: Row[]) => ({
    command,
    rowCount: rows.length,
    oid: 0,
    fields: [],
    rows,
  });

  const client = {
    async query(sql: string, values: readonly unknown[] = []) {
      const trimmed = sql.trim();
      if (trimmed === "BEGIN") {
        txSnapshot = structuredClone({
          sessions,
          intents,
          proposals,
          confirmations,
          receiptRows,
        });
        return sqlResult("BEGIN", []);
      }
      if (trimmed === "COMMIT") {
        txSnapshot = null;
        return sqlResult("COMMIT", []);
      }
      if (trimmed === "ROLLBACK") {
        if (txSnapshot) {
          sessions = txSnapshot.sessions;
          intents = txSnapshot.intents;
          proposals = txSnapshot.proposals;
          confirmations = txSnapshot.confirmations;
          receiptRows = txSnapshot.receiptRows;
          txSnapshot = null;
        }
        return sqlResult("ROLLBACK", []);
      }
      if (
        sql.includes(
          "FROM voice.session WHERE voice_session_id = $1 FOR UPDATE",
        )
      ) {
        const s = sessions.get(String(values[0]));
        return sqlResult(
          "SELECT",
          s ? [{ voice_session_id: s.voice_session_id }] : [],
        );
      }
      if (
        sql.includes("FROM voice.session WHERE voice_session_id = $1") &&
        !sql.includes("UPDATE voice.confirmation")
      ) {
        const s = sessions.get(String(values[0]));
        return sqlResult("SELECT", s ? [s] : []);
      }
      if (sql.includes("FROM voice.intent WHERE intent_id = $1")) {
        const i = intents.get(String(values[0]));
        return sqlResult("SELECT", i ? [i] : []);
      }
      if (sql.includes("FROM voice.proposal WHERE proposal_ref = $1")) {
        const p = proposals.get(String(values[0]));
        return sqlResult("SELECT", p ? [p] : []);
      }
      if (
        sql.includes("FROM voice.intent AS i") &&
        sql.includes("i.operation_ref = $2")
      ) {
        const r = receiptRows.get(`${String(values[0])}:${String(values[1])}`);
        return sqlResult("SELECT", r ? [r] : []);
      }
      if (
        sql.includes("UPDATE voice.confirmation") &&
        sql.includes("SET state = 'invalidated'") &&
        sql.includes("WHERE voice_session_id = $1")
      ) {
        for (const c of confirmations) {
          if (
            c.voice_session_id === values[0] &&
            (c.state === "readback_playing" || c.state === "awaiting_answer")
          ) {
            c.state = "invalidated";
          }
        }
        return sqlResult("UPDATE", []);
      }
      if (
        sql.includes("UPDATE voice.confirmation") &&
        sql.includes("SET state = 'invalidated'") &&
        sql.includes("WHERE confirmation_id = $1")
      ) {
        for (const c of confirmations) {
          if (c.confirmation_id === values[0]) {
            c.state = "invalidated";
            c.decision = values[1];
          }
        }
        return sqlResult("UPDATE", []);
      }
      if (sql.includes("INSERT INTO voice.confirmation")) {
        const row: Row = {
          confirmation_id: values[0],
          voice_session_id: values[1],
          intent_id: values[2],
          draft_version: values[3],
          action: values[4],
          confirmation_method: "speech_llm",
          snapshot_hash: values[5],
          readback_playback_id: values[6],
          readback_completed_event_id: null,
          input_epoch: values[7],
          media_epoch: 0,
          control_sequence: values[8],
          lease_epoch: values[9],
          recording_checkpoint_id: null,
          evidence: JSON.parse(String(values[10])),
          state: "readback_playing",
          consumed_command_id: null,
          confirmed_at: null,
          expires_at: values[11],
          proposal_id: values[12],
          confirmation_purpose: values[13],
          playback_generation: values[14],
          armed_after_playback_seq: null,
          created_at: new Date(now).toISOString(),
        };
        confirmations.push(row);
        return sqlResult("INSERT", [row]);
      }
      if (
        sql.includes("UPDATE voice.confirmation") &&
        sql.includes("SET state = 'awaiting_answer'")
      ) {
        const c = confirmations.find(
          (row) =>
            row.confirmation_id === values[0] &&
            row.voice_session_id === values[1] &&
            row.state === "readback_playing",
        );
        if (!c) return sqlResult("UPDATE", []);
        const s = sessions.get(String(values[1]));
        c.state = "awaiting_answer";
        c.armed_after_playback_seq = Number(values[2]);
        c.playback_generation = Number(values[3]);
        c.evidence = {
          ...(c.evidence as Row),
          armedAtInputEpoch: s?.input_epoch ?? 1,
        };
        return sqlResult("UPDATE", [{ confirmation_id: c.confirmation_id }]);
      }
      if (
        sql.includes("UPDATE voice.confirmation") &&
        sql.includes("SET state = 'consumed'")
      ) {
        const c = confirmations.find(
          (row) => row.confirmation_id === values[0],
        );
        if (c) {
          c.state = "consumed";
          c.decision = "confirm";
          c.confirmed_at = values[2];
        }
        return sqlResult("UPDATE", []);
      }
      if (
        sql.includes("SELECT confirmation_id") &&
        sql.includes("FROM voice.confirmation") &&
        sql.includes("proposal_id = $2")
      ) {
        const c = confirmations
          .filter(
            (row) =>
              row.voice_session_id === values[0] &&
              row.proposal_id === values[1],
          )
          .at(-1);
        return sqlResult(
          "SELECT",
          c ? [{ confirmation_id: c.confirmation_id }] : [],
        );
      }
      if (
        sql.includes("FROM voice.confirmation") &&
        sql.includes(
          "state IN ('readback_playing', 'awaiting_answer', 'accepted')",
        )
      ) {
        const active = confirmations
          .filter(
            (row) =>
              row.voice_session_id === values[0] &&
              ["readback_playing", "awaiting_answer", "accepted"].includes(
                String(row.state),
              ),
          )
          .at(-1);
        return sqlResult("SELECT", active ? [active] : []);
      }
      if (sql.includes("UPDATE voice.proposal SET status = $2")) {
        for (const p of proposals.values()) {
          if (p.proposal_id === values[0]) p.status = String(values[1]);
        }
        return sqlResult("UPDATE", []);
      }
      if (sql.includes("UPDATE voice.session")) {
        const s = sessions.get(String(values[0]));
        if (s) {
          const stateMatch = sql.match(/confirmation_state = '([a-z_]+)'/);
          if (stateMatch) s.confirmation_state = stateMatch[1];
          if (sql.includes("active_confirmation_id = NULL")) {
            s.active_confirmation_id = null;
          } else if (sql.includes("active_confirmation_id = $2")) {
            s.active_confirmation_id = values[1];
          }
          s.session_version = Number(s.session_version) + 1;
        }
        return sqlResult("UPDATE", []);
      }
      if (sql.includes("FROM voice.line_binding")) {
        return sqlResult("SELECT", [
          {
            line_binding_id: String(values[0] ?? "synthetic-line"),
            dnis: "0255501001",
            brand_id: "synthetic-brand",
          },
        ]);
      }
      if (sql.includes("FROM admin.feature_flags")) {
        return sql.includes("ANY($1")
          ? sqlResult("SELECT", [])
          : sqlResult("SELECT", [{ enabled: false }]);
      }
      return sqlResult("SELECT", []);
    },
    release: () => {},
  };

  const repository = new VoiceBookingRepository({
    isEnabled: () => true,
    query: client.query.bind(client),
    connect: async () => client,
  } as never);
  const service = new VoiceConfirmationService(
    repository,
    {} as never,
    {} as never,
  );

  const toSlotView = (row: Row): VoiceConfirmationSlot => ({
    slotId: String(row.confirmation_id),
    voiceSessionId: String(row.voice_session_id),
    operationRef: [...proposals.values()].find(
      (p) => p.proposal_id === row.proposal_id,
    )?.operation_ref
      ? String(
          [...proposals.values()].find(
            (p) => p.proposal_id === row.proposal_id,
          )!.operation_ref,
        )
      : "",
    proposalRef: [...proposals.values()].find(
      (p) => p.proposal_id === row.proposal_id,
    )?.proposal_ref
      ? String(
          [...proposals.values()].find(
            (p) => p.proposal_id === row.proposal_id,
          )!.proposal_ref,
        )
      : "",
    proposalVersion: Number(
      [...proposals.values()].find((p) => p.proposal_id === row.proposal_id)
        ?.proposal_version ?? 1,
    ),
    effect: String(row.action) as VoiceProposalEffect,
    purpose: String(row.confirmation_purpose ?? row.action),
    readbackPlaybackId: String(row.readback_playback_id),
    playbackGeneration: Number(row.playback_generation ?? 1),
    leaseEpoch: Number(row.lease_epoch ?? 1),
    armedAfterPlaybackSeq:
      row.armed_after_playback_seq === null ||
      row.armed_after_playback_seq === undefined
        ? null
        : Number(row.armed_after_playback_seq),
    state:
      row.state === "awaiting_answer"
        ? "armed"
        : (String(row.state) as VoiceConfirmationSlot["state"]),
    expiresAt: String(row.expires_at),
  });

  const store = {
    receipts,
    seedSession,
    seedProposal(
      voiceSessionId: string,
      proposal: PreparedProposal,
      expiresAt: string,
    ) {
      const nowIso = new Date(now).toISOString();
      const existing = proposals.get(proposal.proposalRef);
      const intentId = existing
        ? String(existing.intent_id)
        : `intent_${proposal.proposalRef}`;
      const proposalId = existing
        ? String(existing.proposal_id)
        : `prop_id_${proposal.proposalRef}`;
      intents.set(intentId, {
        intent_id: intentId,
        voice_session_id: voiceSessionId,
        action: proposal.effect,
        task_ref: proposal.taskRef,
        operation_ref: proposal.operationRef,
        effect: proposal.effect,
        target_resource_type:
          proposal.effect === "schedule_callback" ? "callback" : "order",
        target_resource_ref: null,
        bound_order_id: null,
        status: "drafting",
        current_draft_version: 0,
        created_at: existing?.created_at ?? nowIso,
        updated_at: nowIso,
      });
      proposals.set(proposal.proposalRef, {
        proposal_id: proposalId,
        proposal_ref: proposal.proposalRef,
        voice_session_id: voiceSessionId,
        intent_id: intentId,
        task_ref: proposal.taskRef,
        operation_ref: proposal.operationRef,
        proposal_version: proposal.proposalVersion,
        effect: proposal.effect,
        resource_refs: proposal.resourceRefs,
        payload: {},
        payload_hash: proposal.payloadHash,
        resource_versions: proposal.resourceVersions,
        policy_version: proposal.policyVersion,
        identity_grant_ref: null,
        location_evidence_refs: proposal.locationEvidenceRefs,
        amount_minor: null,
        currency: null,
        amount_basis: null,
        authoritative_readback: proposal.authoritativeReadback,
        readback_version: proposal.readbackVersion,
        confirmation_purpose: proposal.confirmationPurpose,
        status: "prepared",
        expires_at: expiresAt,
        created_at: existing?.created_at ?? nowIso,
        updated_at: nowIso,
      });
    },
    async getProposal(voiceSessionId: string, proposalRef: string) {
      const p = proposals.get(proposalRef);
      if (!p || p.voice_session_id !== voiceSessionId) return null;
      return {
        voiceSessionId,
        proposal: {
          proposalRef: String(p.proposal_ref),
          proposalVersion: Number(p.proposal_version),
          taskRef: String(p.task_ref),
          operationRef: String(p.operation_ref),
          effect: String(p.effect) as VoiceProposalEffect,
          resourceRefs: (p.resource_refs as string[]) ?? [],
          payloadHash: String(p.payload_hash),
          resourceVersions:
            (p.resource_versions as Record<string, string>) ?? {},
          policyVersion: String(p.policy_version),
          locationEvidenceRefs: (p.location_evidence_refs as string[]) ?? [],
          authoritativeReadback: String(p.authoritative_readback),
          readbackVersion: String(p.readback_version),
          confirmationPurpose: String(p.confirmation_purpose),
          expiresAt: String(p.expires_at),
        } satisfies PreparedProposal,
        status: String(p.status),
        expiresAt: String(p.expires_at),
      };
    },
    seedUtteranceEvidence(evidence: VoiceUtteranceEvidence) {
      evidences.set(
        `${evidence.voiceSessionId}:${evidence.evidenceRef}`,
        evidence,
      );
    },
    async getActiveSlot(
      voiceSessionId: string,
    ): Promise<VoiceConfirmationSlot | null> {
      const active = confirmations
        .filter(
          (row) =>
            row.voice_session_id === voiceSessionId &&
            ["readback_playing", "awaiting_answer", "accepted"].includes(
              String(row.state),
            ),
        )
        .at(-1);
      return active ? toSlotView(active) : null;
    },
    async getReceiptByOperation(
      operationRef: string,
    ): Promise<VoiceOperationReceiptView | null> {
      return receipts.get(operationRef) ?? null;
    },
  };

  const effects: {
    effect: VoiceProposalEffect;
    proposalRef: string;
    resourceRef: string;
  }[] = [];
  let current: PreparedProposal | undefined;
  let lastConfirmationId: string | undefined;

  function seed(
    effect: VoiceProposalEffect,
    ref: string,
    readback: string,
    ttl = 120_000,
  ) {
    current = {
      proposalRef: ref,
      proposalVersion: 1,
      taskRef: "synthetic-task",
      operationRef: `op-${ref}`,
      effect,
      resourceRefs: [],
      payloadHash: "synthetic-payload-hash",
      resourceVersions: {},
      policyVersion: "synthetic-policy-v1",
      locationEvidenceRefs: [],
      authoritativeReadback: readback,
      readbackVersion: "v1",
      confirmationPurpose: effect,
      expiresAt: new Date(Date.now() + ttl).toISOString(),
    };
    store.seedProposal(SID, current, current.expiresAt);
    return current;
  }

  async function present(
    proposal = current!,
  ): Promise<VoiceToolExecutionResult> {
    const trusted = context().trusted;
    const res = await service.presentProposalConfirmation({
      voiceSessionId: SID,
      proposalRef: proposal.proposalRef,
      trustedContext: trusted,
    });
    const corr = `conf_${trusted.executionRef}`;
    if (!res.ok) {
      return {
        tool: "present_confirmation",
        outcome: "rejected",
        error_code: res.errorCode,
        error_message: res.message,
        data: {},
        correlation_ref: corr,
      };
    }
    lastConfirmationId = res.confirmationId;
    return {
      tool: "present_confirmation",
      outcome: "ok",
      data: {
        confirmation_id: res.confirmationId,
        readback_playback_id: res.readbackPlaybackId,
        authoritative_readback: res.proposal.authoritativeReadback,
      },
      correlation_ref: corr,
    };
  }

  async function playback(sequence: number): Promise<VoiceConfirmationSlot> {
    const active = await store.getActiveSlot(SID);
    const confirmationId = active?.slotId ?? lastConfirmationId;
    if (!confirmationId) {
      throw new Error("No active confirmation to mark readback completed");
    }
    const playbackSequence = Math.max(1, sequence);
    const updated = await service.markProposalReadbackCompleted({
      voiceSessionId: SID,
      confirmationId,
      playbackSequence,
      playbackGeneration: 1,
    });
    if (!updated) {
      throw new Error("Failed to mark readback completed");
    }
    const armed = await store.getActiveSlot(SID);
    if (!armed) {
      throw new Error("Armed confirmation slot missing after playback");
    }
    return armed;
  }

  async function respond(
    ref: string,
    sequence: number,
    decision: "confirm" | "correct" | "unclear" | "reject",
    opts: {
      echoFiltered?: boolean;
      startedAfter?: number;
      evidence?: boolean;
      proposal?: PreparedProposal;
    } = {},
  ): Promise<VoiceToolExecutionResult> {
    const proposal = opts.proposal ?? current!;
    const active = await store.getActiveSlot(SID);
    const trusted = context(ref).trusted;
    const storedEvidence = evidences.get(`${SID}:${ref}`);
    const corr = `conf_${ref}`;
    const confirmationId =
      active?.proposalRef === proposal.proposalRef
        ? active.slotId
        : (active?.slotId ?? lastConfirmationId ?? "synthetic-none");
    const trustedWithEvidence =
      opts.evidence === false
        ? trusted
        : {
            ...trusted,
            confirmationUtterance: {
              requestId: randomUUID(),
              providerResponseId: trusted.providerResponseId,
              providerItemId: storedEvidence?.inputItemId ?? ref,
              providerCallId: trusted.providerCallId,
              sourceUtteranceRef: ref,
              callerLegId: SID,
              confirmationId,
              startedAfterPlaybackSeq:
                opts.startedAfter ??
                active?.armedAfterPlaybackSeq ??
                Math.max(1, sequence),
              playbackGeneration: 1,
              echoFiltered: opts.echoFiltered ?? true,
            },
          };

    const res = await service.respondToProposalConfirmation({
      voiceSessionId: SID,
      proposalRef: proposal.proposalRef,
      decision,
      trustedContext: trustedWithEvidence,
      onConfirmed: async () => {
        // This is the external effect boundary of the production confirmation contract,
        // NOT createVoiceOrder, a DB receipt, refund execution or a successful journey.
        const effect = {
          effect: proposal.effect,
          proposalRef: proposal.proposalRef,
          resourceRef: `synthetic-boundary-${effects.length + 1}`,
        };
        effects.push(effect);
        const receipt: VoiceOperationReceiptView = {
          operationRef: proposal.operationRef,
          taskRef: proposal.taskRef,
          actionKey: proposal.operationRef,
          effect: proposal.effect,
          state: "succeeded",
          resourceType: "synthetic_confirmation_boundary",
          resourceRef: effect.resourceRef,
          receiptVersion: 1,
          updatedAt: new Date(now).toISOString(),
        };
        receipts.set(proposal.operationRef, receipt);
        const pRow = proposals.get(proposal.proposalRef);
        receiptRows.set(`${SID}:${proposal.operationRef}`, {
          intent_id: pRow?.intent_id ?? `intent_${proposal.proposalRef}`,
          task_ref: proposal.taskRef,
          operation_ref: proposal.operationRef,
          action: proposal.effect,
          effect: proposal.effect,
          target_resource_type: receipt.resourceType,
          target_resource_ref: receipt.resourceRef,
          bound_order_id: receipt.resourceRef,
          intent_status: "committed",
          intent_updated_at: receipt.updatedAt,
          command_id: `cmd_${effects.length}`,
          brand_id: null,
          call_id: `call_${SID}`,
          receipt_status: "succeeded",
          order_id: receipt.resourceRef,
          result_version: receipt.receiptVersion,
          error_code: null,
          receipt_updated_at: receipt.updatedAt,
        });
        return receipt;
      },
    });

    if (!res.ok) {
      return {
        tool: "respond_to_confirmation",
        outcome: "rejected",
        error_code: res.errorCode,
        error_message: res.message,
        data: {},
        correlation_ref: corr,
      };
    }
    if (res.status === "unclear") {
      return {
        tool: "respond_to_confirmation",
        outcome: "needs_confirmation",
        data: {
          status: "unclear",
          confirmation_id: res.confirmationId,
        },
        correlation_ref: corr,
      };
    }
    const receipt = res.recoveredReceipt ?? res.executionResult;
    return {
      tool: "respond_to_confirmation",
      outcome: "ok",
      data: {
        status: res.status,
        ...(res.idempotentReplay ? { idempotent_replay: true } : {}),
        confirmation_id: res.confirmationId,
        ...(receipt ? { receipt } : {}),
      },
      correlation_ref: corr,
    };
  }

  return {
    store,
    service,
    effects,
    seed,
    present,
    playback,
    respond,
    advance: (ms: number) => {
      now += ms;
      for (const p of proposals.values()) {
        p.expires_at = new Date(
          Date.parse(String(p.expires_at)) - ms,
        ).toISOString();
      }
      for (const c of confirmations) {
        c.expires_at = new Date(
          Date.parse(String(c.expires_at)) - ms,
        ).toISOString();
      }
    },
    current: () => current,
  };
}

export function domainSeam(verified: boolean) {
  const proposals: Record<string, unknown>[] = [];
  const cases = new Map<string, Record<string, unknown>>();
  const orders = new Map<string, OwnedOrderRecord>();
  const locations = new Map<string, Record<string, unknown>>();
  let sequence = 0;
  const grants: Record<string, unknown>[] = [];
  const reads: string[] = [];
  const eligibilityReads: string[] = [];
  const charge = {
    status: "captured",
    amountMinor: 5000,
    currency: "TWD",
    provider: "fake",
  };
  const payment = new PaymentRefundService(
    {
      withRefundOrder: async (
        id: string,
        work: (session: unknown) => Promise<unknown>,
      ) => {
        eligibilityReads.push(id);
        return work({
          load: async () => ({ ...charge }),
          loadRefund: async () => null,
        });
      },
    } as unknown as PaymentRefundRepository,
    { provider: new FakePaymentProvider({ DRTS_ENV: "test" }), cipher: null },
  );
  let session = {
    voiceSessionId: SID,
    callId: "synthetic-call",
    resourceScopeId: "synthetic-scope",
    controlOwner: "ai",
    conversationMode: "active",
    dialogState: "collecting",
    leaseEpoch: 1,
    sessionVersion: 1,
  };
  const intents = new Map<string, Record<string, unknown>>();
  const receipts = new Map<string, Record<string, unknown>>();
  const events: VoiceApplicationEventRecord[] = [];
  const journal: Pick<
    VoiceBookingRepository,
    "appendApplicationEvent" | "listApplicationEvents"
  > = {
    async appendApplicationEvent(input) {
      const existing = events.find((e) => e.eventRef === input.eventRef);
      if (existing) return structuredClone(existing);
      const event = {
        ...structuredClone(input),
        applicationEventId: `synthetic-event-${events.length + 1}`,
        eventSequence:
          events.filter((e) => e.voiceSessionId === input.voiceSessionId)
            .length + 1,
        taskRef: input.taskRef ?? null,
        operationRef: input.operationRef ?? null,
        handoffRef: input.handoffRef ?? null,
        resourceVersion: input.resourceVersion ?? null,
        causationRef: input.causationRef ?? null,
        occurredAt: new Date(input.occurredAt).toISOString(),
        createdAt: new Date().toISOString(),
      };
      events.push(event);
      return structuredClone(event);
    },
    async listApplicationEvents(voiceSessionId, afterSequence = 0) {
      return structuredClone(
        events.filter(
          (e) =>
            e.voiceSessionId === voiceSessionId &&
            e.eventSequence > afterSequence,
        ),
      );
    },
  };
  const repository = {
    ...journal,
    findSessionById: async () => ({ ...session }),
    findResourceScopeById: async (
      scopeId: string,
    ): ReturnType<VoiceBookingRepository["findResourceScopeById"]> => {
      if (scopeId !== session.resourceScopeId) return null;
      return {
        scopeId,
        brandId: "synthetic-brand",
        operatingUnitId: null,
        runtimeMapping: {
          runtimeProfileCode: "ordinary_taxi",
          serviceProductCode: "taxi_realtime",
        },
        grantedBy: "synthetic-fixture",
        status: "active",
        version: 1,
      };
    },
    findResolvedLocationByRef: async (_sid: string, ref: string) => {
      const found = locations.get(ref);
      if (found) return found;
      if (ref === "synthetic-location-alt") {
        const dropoff = locations.get("synthetic-location-dropoff");
        if (dropoff) return { ...dropoff, locationRef: ref };
      }
      return null;
    },
    createOrGetTaskIntent: async (input: Record<string, unknown>) => {
      const intent = { ...input, intentId: `synthetic-intent-${++sequence}` };
      intents.set(String(input.operationRef), intent);
      return intent;
    },
    findIntentByOperationRef: async (_sid: string, ref: string) =>
      intents.get(ref) ?? null,
    findOperationReceiptByExecutionRef: async (_sid: string, ref: string) =>
      receipts.get(ref) ?? null,
    findReceiptByActionKey: async () => null,
    createProposal: async (input: Record<string, unknown>) => {
      const p = {
        ...input,
        proposalId: `synthetic-proposal-${sequence}`,
        status: "prepared",
      };
      proposals.push(p);
      return p;
    },
    listActiveIdentityGrants: async (_sid: string, purpose?: string) =>
      grants.filter((g) => !purpose || purpose === g.purpose),
    listCallResourceLinks: async () => [],
  };
  const queue = new VoiceHandoffQueueService();
  const sessionRepository = {
    findSessionById: async () => ({ ...session }),
    invalidateActiveConfirmationForSession: async () => undefined,
    casUpdateSessionControl: async (
      _sid: string,
      version: number,
      patch: Partial<typeof session>,
    ) => {
      if (version !== session.sessionVersion) return null;
      session = { ...session, ...patch, sessionVersion: version + 1 };
      return { ...session };
    },
  };
  const handoff = new VoiceHandoffService(
    sessionRepository as never,
    { getDialogueSnapshotRestoration: async () => null } as never,
    repository as unknown as VoiceBookingRepository,
    queue,
  );
  const ports = new VoiceDomainToolPorts(
    new VoiceHandoffToolPorts(
      repository as unknown as VoiceBookingRepository,
      handoff,
    ),
    undefined,
    undefined,
    {
      repository: repository as unknown as VoiceBookingRepository,
      sessions: {} as never,
      contacts: {} as never,
      drafts: {} as never,
      confirmation: {} as never,
      credential: "synthetic",
    },
    undefined,
    undefined,
    {
      ownedMobility: {
        getOrderForRead: async (ref: string) => {
          reads.push(ref);
          return orders.get(ref) ?? null;
        },
      } as never,
      paymentRefund: payment,
      complaints: {
        getComplaintCaseForOps: async (ref: string) => cases.get(ref) ?? null,
      } as never,
    },
  );
  function addOrder(ref: string, overrides: Partial<OwnedOrderRecord> = {}) {
    const order = {
      orderId: ref,
      orderNo: ref,
      orderDomain: "owned",
      orderSource: "phone",
      status: "created",
      aggregateVersion: 1,
      runtimeProfileCode: "ordinary_taxi",
      serviceBucket: "standard_taxi",
      pickup: { address: "synthetic pickup", lat: 25.04, lng: 121.51 },
      dropoff: { address: "synthetic dropoff", lat: 25.05, lng: 121.52 },
      createdAt: new Date().toISOString(),
      ...overrides,
    } as OwnedOrderRecord;
    orders.set(ref, order);
    return order;
  }
  async function call(
    call: VoiceAgentToolCall,
    authorized = verified ? [...orders.keys()] : [],
    autoLimit = 0,
  ): Promise<VoiceToolExecutionResult> {
    const trusted = context(`synthetic-exec-${++sequence}`).trusted;
    return ports.executeToolCall(call, {
      claims: {
        iss: "drts_voice_capability_issuer",
        aud: "voice-tool-gateway",
        exp: Math.floor(Date.now() / 1000) + 300,
        iat: Math.floor(Date.now() / 1000),
        servicePrincipalId: "synthetic-worker",
        voiceSessionId: SID,
        resourceScopeId: "synthetic-scope",
        routeProfileVersion: 1,
        leaseEpoch: 1,
        scopes: ["session_execute"],
      },
      trustedContext: trusted,
      authorizedOrderIds: authorized,
      signal: new AbortController().signal,
      verifiedCallScope: {
        lineBindingId: "synthetic-line",
        resourceScope: {
          brandId: "synthetic-brand",
          runtimeMapping: { voiceAutoRefundMaxMinor: autoLimit },
        },
      },
    });
  }
  function seedOperation(
    ref: string,
    resourceRef: string,
    effect = "create_booking",
  ) {
    intents.set(ref, {
      intentId: "synthetic-accepted-intent",
      taskRef: "synthetic-task",
      effect,
      action: effect,
      status: "accepted",
      targetResourceRef: resourceRef,
    });
    receipts.set(ref, {
      operationRef: ref,
      state: "succeeded",
      resourceRef,
      synthetic: true,
    });
  }
  return {
    call,
    addOrder,
    seedOperation,
    receipts,
    cases,
    locations,
    orders,
    proposals,
    grants,
    reads,
    eligibilityReads,
    charge,
    session: () => structuredClone(session),
  };
}
