import { randomBytes, randomUUID } from "node:crypto";
import { expect, onTestFinished, vi } from "vitest";
import type {
  TrustedExecutionContext,
  VoiceAgentToolCall,
  VoiceCapabilityTokenClaims,
} from "@drts/contracts";
import { VoiceBookingRepository } from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import { VoiceCallbackService } from "../../../apps/api/src/modules/voice-booking/voice-callback.service";
import { VoiceConfirmationService } from "../../../apps/api/src/modules/voice-booking/voice-confirmation.service";
import { VoiceDomainToolPorts } from "../../../apps/api/src/modules/voice-booking/voice-domain-tool-ports";
import { VoiceHandoffService } from "../../../apps/api/src/modules/voice-booking/voice-handoff.service";
import { VoiceHandoffToolPorts } from "../../../apps/api/src/modules/voice-booking/voice-handoff-tool-ports";
import { VoiceSessionService } from "../../../apps/api/src/modules/voice-booking/voice-session.service";
import { VoiceHandoffQueueService } from "../../../apps/api/src/modules/callcenter/voice-handoff-queue.service";
import { VoiceHandoffQueueRepository } from "../../../apps/api/src/modules/callcenter/voice-handoff-queue.repository";
import { callbackTransport } from "../audit-voice-application-regression-20261018/callback-transport";
import { captureR03CallerEvidence } from "../voice-r03-confirm-utterance-evidence-20261210/bridge-fixture";
import {
  callbackOtpProvider,
  verifyCallbackContact,
} from "./verified-callback";

type Row = Record<string, unknown>;
type Options = {
  claims: VoiceCapabilityTokenClaims;
  callId: string;
  inputEpoch?: number;
  onLock?: ((sql: string) => Promise<void>) | undefined;
  withoutCallbacks?: boolean;
};

// One session and proposal per unit case. Extend the existing SQL transport
// with rows emitted by the real repositories. PostgreSQL constraints, locking
// and rollback are exercised separately by the hosted integration suite.
function callbackSql(options: Options) {
  const transport = callbackTransport();
  const { db } = transport;
  const queryCallback = db.query;
  const now = new Date().toISOString();
  const { voiceSessionId, resourceScopeId } = options.claims;
  const session = {
    voice_session_id: voiceSessionId,
    resource_scope_id: resourceScopeId,
    call_id: options.callId,
    provider_account_id: "acct-1",
    provider_call_id: options.callId,
    line_binding_id: "line-1",
    route_profile_version: 1,
    session_version: 1,
    lease_epoch: 1,
    control_owner: "ai",
    dialog_state: "collecting",
    media_state: "active",
    conversation_mode: "active",
    confirmation_state: "none",
    active_confirmation_id: null as string | null,
    pending_input: false,
    input_epoch: options.inputEpoch ?? 1,
    last_applied_control_sequence: 0,
    created_at: now,
    updated_at: now,
  };
  const events: Row[] = [];
  const grants: Row[] = [];
  let proposal: Row | undefined;
  let intent: Row | undefined;
  let confirmation: Row | undefined;
  let handoff: Row | undefined;
  function rows(...values: Row[]) {
    return { rows: values, rowCount: values.length };
  }
  db.query = async (sql, args = []) => {
    if (sql.includes("FOR UPDATE") || sql.includes("SET state = 'consumed'"))
      await options.onLock?.(sql);
    const json = (index: number) => JSON.parse(String(args[index]));
    const record = (columns: string): Row => ({
      created_at: now,
      updated_at: now,
      ...Object.fromEntries(
        columns.split(" ").map((key, index) => [key, args[index]]),
      ),
    });
    if (sql.includes("JOIN voice.booking_command_proof")) return rows();
    if (sql.includes("SELECT * FROM voice.session WHERE"))
      return args[0] === voiceSessionId ? rows(session) : rows();
    if (sql.includes("SELECT * FROM voice.resource_scope"))
      return args[0] === resourceScopeId
        ? rows({
            scope_id: resourceScopeId,
            brand_id: "brand-1",
            status: "active",
            runtime_mapping: {},
          })
        : rows();
    if (sql.includes("UPDATE voice.session")) {
      if (sql.includes("dialog_state = COALESCE")) {
        if (session.session_version !== args[1]) return rows();
        session.dialog_state = String(args[2]);
        session.conversation_mode = String(args[14]);
        if (args[8]) session.confirmation_state = String(args[8]);
      } else {
        session.confirmation_state = sql.match(
          /confirmation_state = '([a-z_]+)'/,
        )![1]!;
        if (sql.includes("active_confirmation_id ="))
          session.active_confirmation_id = args[1] ? String(args[1]) : null;
      }
      session.session_version++;
      return rows(session);
    }
    if (sql.includes("INSERT INTO voice.handoff")) {
      handoff = {
        ...record(
          "handoff_id voice_session_id call_id resource_scope_id reason state queue_status agent_id priority target_kind target summary enqueued_at redispatch_count bridge_attempts last_error",
        ),
        summary: json(11),
      };
      return rows(handoff);
    }
    if (sql.includes("SELECT * FROM voice.handoff"))
      return handoff &&
        (handoff.handoff_id === args[0] ||
          (args[0] === voiceSessionId && handoff.state === "queued"))
        ? rows(handoff)
        : rows();
    if (
      sql.includes("UPDATE voice.handoff SET") &&
      handoff &&
      args[0] === handoff.handoff_id
    ) {
      Object.assign(handoff, {
        state: args[1],
        queue_status: args[2],
        handoff_status: args[9],
      });
      return rows(handoff);
    }
    if (sql.includes("INSERT INTO voice.application_event")) {
      const event = {
        ...record(
          "event_ref voice_session_id task_ref operation_ref handoff_ref resource_version causation_ref event_type",
        ),
        application_event_id: randomUUID(),
        event_sequence: events.length + 1,
        public_projection: json(8),
        occurred_at: args[9],
      };
      events.push(event);
      return rows(event);
    }
    if (sql.includes("SELECT * FROM voice.application_event"))
      return rows(
        ...events.filter(
          (e) =>
            e.voice_session_id === args[0] &&
            Number(e.event_sequence) > Number(args[1]),
        ),
      );
    if (sql.includes("INSERT INTO voice.identity_grant")) {
      const grant = {
        ...record(
          "grant_ref voice_session_id purpose subject_ref actor_role contact_ref masked_destination verified_method account_verified allowed_resource_refs expires_at",
        ),
        grant_id: randomUUID(),
        allowed_resource_refs: json(9),
      };
      grants.push(grant);
      return rows(grant);
    }
    if (sql.includes("SELECT * FROM voice.identity_grant"))
      return rows(
        ...grants.filter(
          (g) =>
            g.voice_session_id === args[0] &&
            (!args[1] || g.purpose === args[1]),
        ),
      );
    if (sql.includes("INSERT INTO voice.intent")) {
      intent = {
        ...record(
          "voice_session_id action task_ref operation_ref effect target_resource_type target_resource_ref status",
        ),
        intent_id: randomUUID(),
        current_draft_version: 0,
      };
      return rows(intent);
    }
    if (
      sql.includes("UPDATE voice.intent") &&
      intent &&
      args[0] === intent.intent_id
    ) {
      Object.assign(intent, { target_resource_ref: args[2], status: args[3] });
      return rows(intent);
    }
    if (
      sql.includes("FROM voice.intent AS i") &&
      intent &&
      intent.operation_ref === args[1]
    )
      return rows({
        ...intent,
        intent_status: intent.status,
        intent_updated_at: intent.updated_at,
      });
    if (sql.includes("SELECT * FROM voice.intent"))
      return intent &&
        (args[0] === intent.intent_id || args[0] === voiceSessionId)
        ? rows(intent)
        : rows();
    if (sql.includes("INSERT INTO voice.call_resource_link"))
      return rows({
        ...record(
          "voice_session_id call_id intent_id resource_type resource_ref ownership_source",
        ),
        link_id: randomUUID(),
      });
    if (sql.includes("INSERT INTO voice.proposal")) {
      proposal = {
        ...record(
          "proposal_ref voice_session_id intent_id task_ref operation_ref proposal_version effect resource_refs payload payload_hash resource_versions policy_version identity_grant_ref location_evidence_refs amount_minor currency amount_basis authoritative_readback readback_version confirmation_purpose expires_at",
        ),
        proposal_id: randomUUID(),
        status: "prepared",
        resource_refs: json(7),
        payload: json(8),
        resource_versions: json(10),
        location_evidence_refs: json(13),
      };
      return rows(proposal);
    }
    if (sql.includes("SELECT * FROM voice.proposal"))
      return proposal && proposal.proposal_ref === args[0]
        ? rows(proposal)
        : rows();
    if (
      sql.includes("UPDATE voice.proposal") &&
      proposal &&
      proposal.proposal_id === args[0]
    ) {
      proposal.status = args[1];
      return rows(proposal);
    }
    if (sql.includes("INSERT INTO voice.confirmation")) {
      confirmation = {
        ...record(
          "confirmation_id voice_session_id intent_id draft_version action snapshot_hash readback_playback_id input_epoch control_sequence lease_epoch evidence expires_at proposal_id confirmation_purpose playback_generation",
        ),
        state: "readback_playing",
        evidence: json(10),
        armed_after_playback_seq: null,
      };
      return rows(confirmation);
    }
    if (sql.includes("UPDATE voice.confirmation") && confirmation) {
      if (
        sql.includes("SET state = 'awaiting_answer'") &&
        confirmation.state === "readback_playing" &&
        confirmation.confirmation_id === args[0] &&
        confirmation.voice_session_id === args[1]
      ) {
        Object.assign(confirmation, {
          state: "awaiting_answer",
          armed_after_playback_seq: args[2],
          playback_generation: args[3],
          evidence: {
            ...(confirmation.evidence as Row),
            armedAtInputEpoch: session.input_epoch,
          },
        });
      } else if (
        sql.includes("SET state = 'consumed'") &&
        confirmation.confirmation_id === args[0]
      ) {
        Object.assign(confirmation, {
          state: "consumed",
          decision: "confirm",
          source_utterance_refs: json(1),
          confirmed_at: args[2],
        });
      } else return rows();
      return rows(confirmation);
    }
    if (
      sql.includes("FROM voice.confirmation") &&
      confirmation &&
      args[0] === voiceSessionId
    ) {
      if (args[1])
        return args[1] === confirmation.proposal_id
          ? rows(confirmation)
          : rows();
      return confirmation.state === "awaiting_answer" ||
        confirmation.state === "readback_playing"
        ? rows(confirmation)
        : rows();
    }
    return queryCallback(sql, args);
  };
  return {
    ...transport,
    session,
    getProposal: (ref: string) =>
      proposal?.proposal_ref === ref ? proposal : undefined,
    getConfirmations: () =>
      confirmation
        ? [
            {
              state: confirmation.state,
              confirmationId: String(confirmation.confirmation_id),
            },
          ]
        : [],
  };
}

export async function createCallbackFixture(options: Options) {
  vi.stubEnv("VOICE_DIALOGUE_SNAPSHOT_KEY_VERSION", "v1");
  vi.stubEnv(
    "VOICE_DIALOGUE_SNAPSHOT_ENCRYPTION_KEY",
    randomBytes(32).toString("base64"),
  );
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const sql = callbackSql(options);
  const { db, repo: sessionRepository, contacts, session } = sql;
  const { claims } = options;
  const { voiceSessionId, resourceScopeId, routeProfileVersion, leaseEpoch } =
    claims;
  const repository = new VoiceBookingRepository(db as never);
  const sessions = new VoiceSessionService(sessionRepository);
  const callbacks = new VoiceCallbackService(
    sessionRepository,
    db as never,
    contacts,
  );
  const confirmationService = new VoiceConfirmationService(
    repository,
    {} as never,
    {} as never,
  );
  const queue = new VoiceHandoffQueueService(
    new VoiceHandoffQueueRepository(db as never),
  );
  const handoffService = new VoiceHandoffService(
    sessionRepository,
    sessions,
    repository,
    queue,
  );
  const ports = new VoiceDomainToolPorts(
    new VoiceHandoffToolPorts(repository, handoffService),
    undefined,
    undefined,
    {
      sessions,
      sessionRepository,
      repository,
      contacts,
      confirmation: confirmationService,
      drafts: {} as never,
      credential: "test",
    },
    undefined,
    undefined,
    {
      otp: callbackOtpProvider() as never,
      handoffService,
      ...(options.withoutCallbacks ? {} : { callbacks }),
    },
  );
  await contacts.initializeContacts({
    voiceSessionId,
    callerPhone: "0900000111",
  });
  const ctx = (
    executionRef: string,
    overrides?: Partial<TrustedExecutionContext>,
  ) => ({
    claims,
    signal: new AbortController().signal,
    authorizedOrderIds: [],
    trustedContext: {
      voiceSessionId,
      resourceScopeId,
      routeProfileVersion,
      leaseEpoch,
      sessionVersion: session.session_version,
      controlOwner: "ai" as const,
      inputEpoch: session.input_epoch,
      providerConnectionGeneration: 1,
      providerResponseId: randomUUID(),
      providerCallId: options.callId,
      executionRef,
      lastProcessedInputSequence: 1,
      sourceUtteranceRefs: [randomUUID()],
      ...overrides,
    },
  });
  const execute = (call: VoiceAgentToolCall) =>
    ports.executeToolCall(call, ctx(randomUUID()));
  const verify = (phone?: string) => verifyCallbackContact(execute, phone);
  async function requestHandoff() {
    const result = await execute({
      name: "request_handoff",
      args: {
        initiated_by: "customer_request",
        reason_summary: "客服忙線中，改約回撥",
        customer_goal: "預約明日車趟",
      },
    });
    expect(result).toMatchObject({
      outcome: "ok",
      data: { handoff_ref: expect.any(String) },
    });
    return String(result.data.handoff_ref);
  }
  async function present(proposalRef: string) {
    const result = await execute({
      name: "present_confirmation",
      args: { proposal_ref: proposalRef },
    });
    expect(result).toMatchObject({
      outcome: "ok",
      data: { confirmation_id: expect.any(String) },
    });
    const confirmationId = String(result.data.confirmation_id);
    const answer = await captureR03CallerEvidence(
      voiceSessionId,
      confirmationId,
      (meta) =>
        confirmationService.markProposalReadbackCompleted({
          voiceSessionId,
          confirmationId,
          ...meta,
        }),
    );
    return () =>
      ports.executeToolCall(
        {
          name: "respond_to_confirmation",
          args: { proposal_ref: proposalRef, decision: "confirm" },
        },
        ctx(randomUUID(), answer),
      );
  }
  return {
    ...sql,
    sessionRepository,
    sessions,
    repository,
    callbacks,
    confirmationService,
    handoffService,
    queue,
    ports,
    ctx,
    execute,
    verify,
    requestHandoff,
    present,
  };
}
