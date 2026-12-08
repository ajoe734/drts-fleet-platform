import { randomUUID } from "node:crypto";

import { HttpStatus, Injectable, OnModuleInit, Optional } from "@nestjs/common";

import type {
  AnnounceCallAgentIdentityCommand,
  AuditLogRecord,
  AttachCallRecordingCommand,
  CallRecordingState,
  CallbackTaskRecord,
  CallSessionRecord,
  CallType,
  CloseCallSessionCommand,
  CompleteCallbackTaskCommand,
  CreateCallbackTaskCommand,
  LinkCallOrderCommand,
  OpenCallSessionCommand,
  QuoteCallEtaCommand,
} from "@drts/contracts";

import { ApiRequestError } from "../../common/api-envelope";
import {
  assertEvidenceAccess,
  buildEvidenceAccessAuditSummary,
  type EvidenceAccessIdentity,
} from "../../common/evidence-governance";
import { AuditNotificationService } from "../audit-notification/audit-notification.service";
import { VoiceBookingRepository } from "../voice-booking/voice-booking.repository";
import { VoiceCallbackService } from "../voice-booking/voice-callback.service";
import { resolveVoiceOrderFence } from "../voice-booking/voice-order-fence";
import {
  CallcenterRepository,
  type CallcenterQueryExecutor,
} from "./callcenter.repository";
import { VoiceHandoffQueueService } from "./voice-handoff-queue.service";
import {
  loadVoiceCallResources,
  mergeUniqueStrings,
} from "./voice-call-resources";

export type PhoneSessionWrite = {
  executor: CallcenterQueryExecutor;
  current: CallSessionRecord | null;
  afterCommit: Array<() => void>;
  notify: Array<() => void | Promise<void>>;
  session?: CallSessionRecord;
};

type RecordingAttachmentEvent = {
  callId: string;
  recordingId: string;
  providerRecordingRef: string | null;
  recordingUrl: string | null;
  startedAt: string | null;
  endedAt: string | null;
  agentId: string | null;
  requestId?: string;
  write?: PhoneSessionWrite;
};

type RecordingStateChangeEvent = {
  callId: string;
  linkedOrderId: string;
  recordingState: CallRecordingState;
  recordingId: string | null;
  providerRecordingRef: string | null;
  recordingUrl: string | null;
  startedAt: string | null;
  endedAt: string | null;
  agentId: string | null;
  requestId?: string;
  write?: PhoneSessionWrite;
};

type PhoneOrderSessionInput = {
  callId: string;
  callType: CallType;
  callerPhone: string;
  agentId: string | null;
  linkedOrderId: string;
  allowAdditionalOrder?: boolean;
  recordingId: string | null;
  providerRecordingRef?: string | null;
  recordingUrl?: string | null;
};

type ExternalCallSessionInput = {
  callId: string;
  callType?: CallType;
  callerPhone?: string | null;
  agentId?: string | null;
  startedAt?: string | null;
  endedAt?: string | null;
};

type RecordingPendingCommand = {
  agentId?: string | null;
  startedAt?: string | null;
  endedAt?: string | null;
};

type RecordingFailedCommand = RecordingPendingCommand;

export type CallcenterCallbackTaskRecord = CallbackTaskRecord & {
  assignedOperatorId?: string | null;
  attemptCount?: number;
  lastOutcome?: string | null;
  brandId?: string | null;
  contactRole?: string | null;
  contactName?: string | null;
  consentRef?: string | null;
};

@Injectable()
export class CallcenterService implements OnModuleInit {
  private callSequence = 1;

  private callSessions: CallSessionRecord[] = [];

  private readonly recordingAttachmentListeners: Array<
    (event: RecordingAttachmentEvent) => void | Promise<void>
  > = [];

  private readonly recordingStateChangeListeners: Array<
    (event: RecordingStateChangeEvent) => void | Promise<void>
  > = [];

  constructor(
    private readonly auditNotificationService: AuditNotificationService,
    @Optional() private readonly callcenterRepository?: CallcenterRepository,
    @Optional()
    private readonly voiceBookingRepository?: VoiceBookingRepository,
    @Optional() private readonly voiceCallbackService?: VoiceCallbackService,
    @Optional()
    private readonly voiceHandoffQueueService?: VoiceHandoffQueueService,
  ) {}

  async onModuleInit() {
    if (!this.callcenterRepository) {
      return;
    }

    try {
      const persistedSessions = await this.callcenterRepository.loadSessions();
      if (persistedSessions.length === 0) {
        return;
      }

      this.callSessions = persistedSessions.map((session) =>
        this.cloneSession(session),
      );
      this.callSequence = this.deriveNextCallSequence(persistedSessions);
    } catch (error) {
      this.callcenterRepository.reportPersistenceFailure(error, "module init");
    }
  }

  registerRecordingAttachmentListener(
    listener: (event: RecordingAttachmentEvent) => void | Promise<void>,
  ) {
    this.recordingAttachmentListeners.push(listener);
  }

  registerRecordingStateChangeListener(
    listener: (event: RecordingStateChangeEvent) => void | Promise<void>,
  ) {
    this.recordingStateChangeListeners.push(listener);
  }

  async getCallSessionForRead(
    callId: string,
    requestId?: string,
    identity?: (EvidenceAccessIdentity & { roles?: string[] }) | null,
  ) {
    if (!this.callcenterRepository?.isEnabled()) {
      return this.enrichCallSessionWithVoiceResources(
        this.getCallSession(callId, requestId, identity),
      );
    }
    const session = await this.callcenterRepository.findSession(callId);
    if (!session)
      throw new ApiRequestError(
        404,
        "CALL_SESSION_NOT_FOUND",
        "Call session was not found.",
      );
    return this.enrichCallSessionWithVoiceResources(
      this.getCallSession(callId, requestId, identity, session),
    );
  }

  openCallSessionForWrite(command: OpenCallSessionCommand, requestId?: string) {
    return this.runPhoneSessionWrite(null, (write) => {
      if (!write) return this.openCallSession(command, requestId);
      // A cold peer must not upsert its first local sequence over an existing
      // call and erase that call's committed order/recording linkage.
      return this.callcenterRepository!.lockCall(
        "session-sequence",
        write.executor,
      )
        .then(() => this.callcenterRepository!.loadSessions(write.executor))
        .then((sessions) => {
          this.callSequence = Math.max(
            this.callSequence,
            this.deriveNextCallSequence(sessions),
          );
          return this.openCallSession(command, requestId, write);
        });
    });
  }

  announceAgentIdentityForWrite(
    callId: string,
    command: AnnounceCallAgentIdentityCommand,
    requestId?: string,
  ) {
    return this.runPhoneSessionWrite(callId, (write) =>
      this.announceAgentIdentity(callId, command, requestId, write),
    );
  }

  quoteEtaForWrite(
    callId: string,
    command: QuoteCallEtaCommand,
    requestId?: string,
  ) {
    this.assertPositiveEta(command.etaMinutes);
    return this.runPhoneSessionWrite(callId, (write) =>
      this.quoteEta(callId, command, requestId, write),
    );
  }

  attachRecordingCallbackForWrite(
    callId: string,
    command: AttachCallRecordingCommand,
    requestId?: string,
  ) {
    return this.runPhoneSessionWrite(callId, (write) =>
      this.attachRecordingCallback(callId, command, requestId, write),
    );
  }

  upsertExternalSessionForWrite(
    input: ExternalCallSessionInput,
    requestId?: string,
  ) {
    return this.runPhoneSessionWrite(input.callId.trim(), (write) =>
      this.upsertExternalSession(input, requestId, write),
    );
  }

  closeCallSessionForWrite(
    callId: string,
    command: CloseCallSessionCommand = {},
    requestId?: string,
  ) {
    return this.runPhoneSessionWrite(callId, (write) =>
      this.closeCallSession(callId, command, requestId, write),
    );
  }

  markRecordingPendingForWrite(
    callId: string,
    command: RecordingPendingCommand = {},
    requestId?: string,
  ) {
    return this.runPhoneSessionWrite(callId, (write) =>
      this.markRecordingPending(callId, command, requestId, write),
    );
  }

  markRecordingFailedForWrite(
    callId: string,
    command: RecordingFailedCommand = {},
    requestId?: string,
  ) {
    return this.runPhoneSessionWrite(callId, (write) =>
      this.markRecordingFailed(callId, command, requestId, write),
    );
  }

  withPhoneOrderSession<T>(
    input: PhoneOrderSessionInput,
    persistOrder: (
      session: CallSessionRecord,
      write?: PhoneSessionWrite,
    ) => T | Promise<T>,
  ) {
    return this.runPhoneSessionWrite(input.callId, (write) =>
      persistOrder(this.linkOrderToCallSession(input, write), write),
    );
  }

  private runPhoneSessionWrite<T>(
    callId: string | null,
    mutate: (write?: PhoneSessionWrite) => T | Promise<T>,
  ): T | Promise<T> {
    const repository = this.callcenterRepository;
    if (!repository?.isEnabled()) return mutate();
    const afterCommit: Array<() => void> = [];
    return repository
      .withTransaction(async (executor) => {
        if (callId) await repository.lockCall(callId, executor);
        const write: PhoneSessionWrite = {
          executor,
          current: callId
            ? await repository.findSession(callId, executor)
            : null,
          afterCommit,
          notify: [],
        };
        const result = await mutate(write);
        if (write.session)
          await repository.upsertSession(
            this.cloneSession(write.session),
            executor,
          );
        for (const notify of write.notify) await notify();
        return result;
      })
      .then((result) => {
        for (const finish of afterCommit) finish();
        return result;
      });
  }

  private requireWriteSession(callId: string, write: PhoneSessionWrite) {
    if (!write.current)
      throw new ApiRequestError(
        404,
        "CALL_SESSION_NOT_FOUND",
        "Call session was not found.",
      );
    return write.current;
  }

  private finishPhoneSessionMutation(
    session: CallSessionRecord,
    write: PhoneSessionWrite | undefined,
    context: string,
    audit: () => void,
    notify: () => void | Promise<void>,
  ) {
    const publish = () => {
      this.callSessions = [
        this.cloneSession(session),
        ...this.callSessions.filter(
          (current) => current.callId !== session.callId,
        ),
      ];
      audit();
    };
    if (write) {
      write.session = this.cloneSession(session);
      write.afterCommit.push(publish);
      write.notify.push(notify);
    } else {
      publish();
      this.persistSessions([session], context);
      const pending = notify();
      if (pending)
        void pending.catch((error) =>
          this.callcenterRepository?.reportPersistenceFailure(error, context),
        );
    }
    return this.cloneSession(session);
  }

  private runRecordingListeners<T>(
    listeners: Array<(event: T) => void | Promise<void>>,
    event: T,
  ) {
    let pending: void | Promise<void> = undefined;
    for (const listener of listeners) {
      if (pending) pending = pending.then(() => listener(event));
      else pending = listener(event);
    }
    return pending;
  }

  private notifyRecordingAttachment(
    event: RecordingAttachmentEvent,
    session: CallSessionRecord,
    requestId?: string,
    write?: PhoneSessionWrite,
  ) {
    const attached = this.runRecordingListeners(
      this.recordingAttachmentListeners,
      { ...event, ...(write ? { write } : {}) },
    );
    return attached
      ? attached.then(() =>
          this.notifyRecordingStateChange(session, requestId, write),
        )
      : this.notifyRecordingStateChange(session, requestId, write);
  }

  openCallSession(
    command: OpenCallSessionCommand,
    requestId?: string,
    write?: PhoneSessionWrite,
  ) {
    this.assertCallerPhone(command.callerPhone);

    const now = new Date().toISOString();
    const session: any = {
      callId: this.nextCallId(),
      callType: command.callType,
      callerPhone: command.callerPhone,
      agentId: command.agentId ?? null,
      agentIdentityAnnounced: Boolean(command.agentIdentityAnnounced),
      agentIdentityAnnouncedAt: command.agentIdentityAnnounced ? now : null,
      brandId: (command as any).brandId ?? null,
      aiMetadata: (command as any).aiMetadata ?? null,
      status: "active",
      startedAt: now,
      endedAt: null,
      recordingId: null,
      providerRecordingRef: null,
      recordingUrl: null,
      linkedOrderId: null,
      linkedCaseNo: null,
      lastEtaQuotedMinutes: null,
      lastEtaQuotedAt: null,
      callbackTask: null,
      recordingState: "pending",
      flags: ["recording_pending"],
    };

    return this.finishPhoneSessionMutation(
      session,
      write,
      "open_call_session",
      () => {
        this.recordAudit(
          {
            actorId: command.agentId ?? null,
            actorType: "ops_user",
            tenantId: null,
            moduleName: "callcenter",
            actionName: "open_call_session",
            resourceType: "call_session",
            resourceId: session.callId,
            newValuesSummary: {
              callType: session.callType,
              callerPhone: session.callerPhone,
              status: session.status,
            },
          },
          requestId,
        );
      },
      () => undefined,
    );
  }

  upsertExternalSession(
    input: ExternalCallSessionInput,
    requestId?: string,
    write?: PhoneSessionWrite,
  ) {
    const callId = input.callId.trim();
    if (!callId) {
      throw new ApiRequestError(
        HttpStatus.BAD_REQUEST,
        "CALL_ID_REQUIRED",
        "Call ID is required.",
      );
    }

    const now = new Date().toISOString();
    const startedAt = input.startedAt ?? now;
    const endedAt = input.endedAt ?? null;
    const current = write
      ? write.current
      : this.callSessions.find((session) => session.callId === callId);
    const existingSession = current ? this.cloneSession(current) : null;

    if (!existingSession) {
      const session: CallSessionRecord = {
        callId,
        callType: input.callType ?? "booking",
        callerPhone: input.callerPhone?.trim() || "unknown",
        agentId: input.agentId?.trim() || null,
        agentIdentityAnnounced: false,
        agentIdentityAnnouncedAt: null,
        status: endedAt ? "closed" : "active",
        startedAt,
        endedAt,
        recordingId: null,
        providerRecordingRef: null,
        recordingUrl: null,
        linkedOrderId: null,
        linkedCaseNo: null,
        lastEtaQuotedMinutes: null,
        lastEtaQuotedAt: null,
        callbackTask: null,
        recordingState: "pending",
        flags: endedAt ? ["closed"] : ["recording_pending"],
      };
      return this.finishPhoneSessionMutation(
        session,
        write,
        "upsert_external_call_session",
        () =>
          this.recordAudit(
            {
              actorId: session.agentId,
              actorType: "system",
              tenantId: null,
              moduleName: "callcenter",
              actionName: "upsert_external_call_session",
              resourceType: "call_session",
              resourceId: session.callId,
              newValuesSummary: {
                callType: session.callType,
                callerPhone: session.callerPhone,
                status: session.status,
              },
            },
            requestId,
          ),
        () => undefined,
      );
    }

    existingSession.callType = input.callType ?? existingSession.callType;
    existingSession.callerPhone =
      input.callerPhone?.trim() || existingSession.callerPhone;
    existingSession.agentId = input.agentId?.trim() || existingSession.agentId;
    existingSession.startedAt = input.startedAt ?? existingSession.startedAt;
    if (endedAt) {
      existingSession.endedAt = endedAt;
      existingSession.status = "closed";
      this.addFlag(existingSession, "closed");
    }
    if (!existingSession.recordingId && !endedAt) {
      this.removeFlag(existingSession, "recording_missing");
      this.addFlag(existingSession, "recording_pending");
    }
    return this.finishPhoneSessionMutation(
      existingSession,
      write,
      "upsert_external_call_session",
      () => undefined,
      () => undefined,
    );
  }

  getCallSession(
    callId: string,
    requestId?: string,
    identity?: (EvidenceAccessIdentity & { roles?: string[] }) | null,
    persistedSession?: CallSessionRecord,
  ) {
    const rawSession = persistedSession ?? this.requireSession(callId);
    this.assertCallSessionBrand(rawSession, identity);

    const isTenant =
      identity?.realm === "tenant" ||
      (identity?.actorType as string) === "tenant_admin" ||
      (identity?.actorType as string) === "tenant_user";

    if (isTenant) {
      assertEvidenceAccess({
        family: "call_recording",
        identity,
      });
    }

    const session = this.cloneSession(rawSession);
    let policy: ReturnType<typeof assertEvidenceAccess> | null = null;
    const isRecordingUnauthorized = Boolean(
      (identity as any)?.roles?.includes("guest_viewer"),
    );

    if (isRecordingUnauthorized) {
      session.recordingId = null;
      session.providerRecordingRef = null;
      session.recordingUrl = null;
      session.recordingState = "missing";
    } else {
      try {
        policy = assertEvidenceAccess({
          family: "call_recording",
          identity,
        });
      } catch {
        // Mask recording details if identity does not have call_recording evidence access
        session.recordingId = null;
        session.providerRecordingRef = null;
        session.recordingUrl = null;
        session.recordingState = "missing";
      }
    }

    if (policy) {
      this.recordAudit(
        {
          actorId: identity?.actorId ?? null,
          actorType:
            (identity?.actorType as AuditLogRecord["actorType"] | undefined) ??
            "system",
          tenantId: identity?.tenantId ?? null,
          moduleName: "callcenter",
          actionName: policy.auditAction,
          resourceType: "call_session",
          resourceId: session.callId,
          newValuesSummary: buildEvidenceAccessAuditSummary(policy, "read", {
            linkedOrderId: session.linkedOrderId,
            hasRecordingId: Boolean(session.recordingId),
            hasRecordingUrl: Boolean(session.recordingUrl),
          }),
        },
        requestId,
      );
    }
    return session;
  }

  async listCallSessionsForRead(
    requestId?: string,
    identity?: (EvidenceAccessIdentity & { roles?: string[] }) | null,
  ) {
    const sessions = this.callcenterRepository?.isEnabled()
      ? await this.callcenterRepository.loadSessions()
      : undefined;
    const listed = this.listCallSessions(requestId, identity, sessions);
    if (!this.voiceBookingRepository?.isEnabled()) {
      return listed;
    }
    return Promise.all(
      listed.map((session) => this.enrichCallSessionWithVoiceResources(session)),
    );
  }

  listCallSessions(
    requestId?: string,
    identity?: (EvidenceAccessIdentity & { roles?: string[] }) | null,
    persistedSessions?: readonly CallSessionRecord[],
  ) {
    let sourceSessions = persistedSessions ?? this.callSessions;
    if (identity?.tenantId) {
      sourceSessions = sourceSessions.filter(
        (session) =>
          !(session as any).brandId ||
          (session as any).brandId === identity.tenantId,
      );
    }

    let policy: ReturnType<typeof assertEvidenceAccess> | null = null;
    let recordingAuthorized = true;
    try {
      policy = assertEvidenceAccess({
        family: "call_recording",
        identity,
      });
    } catch {
      recordingAuthorized = false;
    }

    const items = sourceSessions.map((session) => {
      const cloned = this.cloneSession(session);
      if (!recordingAuthorized) {
        cloned.recordingId = null;
        cloned.providerRecordingRef = null;
        cloned.recordingUrl = null;
        cloned.recordingState = "missing";
      }
      return cloned;
    });

    if (policy) {
      this.recordAudit(
        {
          actorId: identity?.actorId ?? null,
          actorType:
            (identity?.actorType as AuditLogRecord["actorType"] | undefined) ??
            "system",
          tenantId: identity?.tenantId ?? null,
          moduleName: "callcenter",
          actionName: "list_call_recording_evidence",
          resourceType: "call_session",
          resourceId: null,
          newValuesSummary: buildEvidenceAccessAuditSummary(policy, "list", {
            itemCount: items.length,
          }),
        },
        requestId,
      );
    }
    return items;
  }

  announceAgentIdentity(
    callId: string,
    command: AnnounceCallAgentIdentityCommand,
    requestId?: string,
    write?: PhoneSessionWrite,
  ) {
    const session = write
      ? this.cloneSession(this.requireWriteSession(callId, write))
      : this.requireSession(callId);
    const announcedAt = command.announcedAt ?? new Date().toISOString();
    session.agentId = command.agentId?.trim() || session.agentId;
    session.agentIdentityAnnounced = true;
    session.agentIdentityAnnouncedAt = announcedAt;
    const audit = () =>
      this.recordAudit(
        {
          actorId: session.agentId,
          actorType: "ops_user",
          tenantId: null,
          moduleName: "callcenter",
          actionName: "announce_agent_identity",
          resourceType: "call_session",
          resourceId: session.callId,
          newValuesSummary: {
            agentId: session.agentId,
            agentIdentityAnnouncedAt: announcedAt,
          },
        },
        requestId,
      );

    if (write)
      return this.finishPhoneSessionMutation(
        session,
        write,
        "announce_agent_identity",
        audit,
        () => undefined,
      );
    this.persistSessions([session], "announce_agent_identity");
    audit();

    return this.cloneSession(session);
  }

  closeCallSession(
    callId: string,
    command: CloseCallSessionCommand = {},
    requestId?: string,
    write?: PhoneSessionWrite,
  ) {
    const session = write
      ? this.cloneSession(this.requireWriteSession(callId, write))
      : this.requireSession(callId);
    const endedAt =
      command.endedAt ?? session.endedAt ?? new Date().toISOString();
    session.status = "closed";
    session.endedAt = endedAt;
    this.addFlag(session, "closed");
    if (session.linkedOrderId && !session.recordingId) {
      this.syncRecordingFlagsWithoutAttachment(session);
    }
    if (write) this.enqueueFinalizeRecordingWorkItem(session, write);
    return this.finishPhoneSessionMutation(
      session,
      write,
      "close_call_session",
      () => {
        if (!write) this.enqueueFinalizeRecordingWorkItem(session);
        this.recordAudit(
          {
            actorId: session.agentId,
            actorType: "ops_user",
            tenantId: null,
            moduleName: "callcenter",
            actionName: "close_call_session",
            resourceType: "call_session",
            resourceId: session.callId,
            newValuesSummary: {
              status: session.status,
              endedAt: session.endedAt,
            },
          },
          requestId,
        );
      },
      () => this.notifyRecordingStateChange(session, requestId, write),
    );
  }

  quoteEta(
    callId: string,
    command: QuoteCallEtaCommand,
    requestId?: string,
    write?: PhoneSessionWrite,
  ) {
    this.assertPositiveEta(command.etaMinutes);
    const session = write
      ? this.cloneSession(this.requireWriteSession(callId, write))
      : this.requireSession(callId);
    session.lastEtaQuotedMinutes = command.etaMinutes;
    session.lastEtaQuotedAt = command.quotedAt ?? new Date().toISOString();
    const audit = () =>
      this.recordAudit(
        {
          actorId: session.agentId,
          actorType: "ops_user",
          tenantId: null,
          moduleName: "callcenter",
          actionName: "quote_call_eta",
          resourceType: "call_session",
          resourceId: session.callId,
          newValuesSummary: {
            linkedOrderId: session.linkedOrderId,
            etaMinutes: session.lastEtaQuotedMinutes,
            quotedAt: session.lastEtaQuotedAt,
          },
        },
        requestId,
      );

    if (write)
      return this.finishPhoneSessionMutation(
        session,
        write,
        "quote_call_eta",
        audit,
        () => undefined,
      );
    this.persistSessions([session], "quote_call_eta");
    audit();

    return this.cloneSession(session);
  }

  linkOrderToExistingSession(
    callId: string,
    command: LinkCallOrderCommand,
    requestId?: string,
  ): CallSessionRecord | Promise<CallSessionRecord> {
    const orderId = command.orderId.trim();
    if (!orderId) {
      throw new ApiRequestError(
        HttpStatus.BAD_REQUEST,
        "ORDER_ID_REQUIRED",
        "Order ID is required.",
      );
    }

    const requestedMultiOrder = Boolean(command.allowAdditionalOrder);

    // Ensures the session exists before any DB round trip (matches prior
    // synchronous NOT_FOUND behavior).
    if (!this.callcenterRepository?.isEnabled()) this.requireSession(callId);

    if (this.voiceBookingRepository?.isEnabled()) {
      return this.assertLinkOrderVoiceFence(
        callId,
        orderId,
        requestedMultiOrder,
      ).then((allowMultiOrder) =>
        this.runPhoneSessionWrite(callId, (write) =>
          this.applyOrderLinkToSession(
            callId,
            orderId,
            requestId,
            write,
            allowMultiOrder,
          ),
        ),
      );
    }

    return this.runPhoneSessionWrite(callId, (write) =>
      this.applyOrderLinkToSession(
        callId,
        orderId,
        requestId,
        write,
        requestedMultiOrder,
      ),
    );
  }

  /**
   * SD §7.4/§7.5: `/callcenter/sessions/:callId/link-order` must apply the
   * same fence as `POST /call-center/orders` -- it cannot be used to rebind
   * a call already bound to a succeeded AI-originated order to a different
   * one, nor to link any order while an AI command for this call is still
   * pending reconciliation. A call with no voice session, no create intent,
   * or only a rejected/no-order intent falls through unchanged (existing
   * manual-operator behavior).
   *
   * Returns `true` when multi-order linking is explicitly authorized
   * (`allowAdditionalOrder` or an existing voice `call_resource_link` /
   * multi-intent bound order for the call).
   */
  private async assertLinkOrderVoiceFence(
    callId: string,
    requestedOrderId: string,
    allowAdditionalOrder = false,
  ): Promise<boolean> {
    const outcome = await resolveVoiceOrderFence(
      this.voiceBookingRepository,
      callId,
    );
    if (outcome.kind === "pending") {
      throw new ApiRequestError(
        HttpStatus.CONFLICT,
        "VOICE_ACTION_PENDING",
        `An AI booking command for call ${callId} is still pending reconciliation; it cannot be linked to a different order yet.`,
        { callId, intentId: outcome.intentId },
      );
    }
    if (outcome.kind === "bound") {
      if (outcome.orderIds.includes(requestedOrderId)) {
        return outcome.orderIds.length > 1 || allowAdditionalOrder;
      }
      if (allowAdditionalOrder) {
        return true;
      }
      const voiceSession =
        await this.voiceBookingRepository?.findSessionByCallId(callId);
      const orderLinks =
        voiceSession &&
        typeof this.voiceBookingRepository?.listCallResourceLinks === "function"
          ? await this.voiceBookingRepository.listCallResourceLinks(
              voiceSession.voiceSessionId,
              "order",
            )
          : [];
      if (orderLinks?.some((link) => link.resourceRef === requestedOrderId)) {
        return true;
      }
      throw new ApiRequestError(
        HttpStatus.CONFLICT,
        "VOICE_ORDER_ALREADY_LINKED",
        `Call ${callId} is already linked to AI-originated order ${outcome.orderId}; it cannot be rebound to a different order.`,
        { callId, existingOrderId: outcome.orderId },
      );
    }
    return allowAdditionalOrder;
  }

  private applyOrderLinkToSession(
    callId: string,
    orderId: string,
    requestId?: string,
    write?: PhoneSessionWrite,
    allowAdditionalOrder = false,
  ) {
    const session = write
      ? this.cloneSession(this.requireWriteSession(callId, write))
      : this.requireSession(callId);
    const existingOrderIds = mergeUniqueStrings([
      session.linkedOrderId,
      ...(session.linkedOrderIds ?? []),
    ]);
    if (
      session.linkedOrderId &&
      session.linkedOrderId !== orderId &&
      !allowAdditionalOrder &&
      !existingOrderIds.includes(orderId)
    ) {
      throw new ApiRequestError(
        409,
        "VOICE_ORDER_ALREADY_LINKED",
        "Call is already linked to a different order.",
      );
    }
    const nextOrderIds = mergeUniqueStrings([...existingOrderIds, orderId]);
    session.linkedOrderId = session.linkedOrderId ?? orderId;
    session.linkedOrderIds = nextOrderIds;
    if (!session.recordingId) {
      this.syncRecordingFlagsWithoutAttachment(session);
    }
    if (session.callbackTask) {
      session.callbackTask = {
        ...session.callbackTask,
        linkedOrderId: session.linkedOrderId,
        linkedOrderIds: nextOrderIds,
        updatedAt: new Date().toISOString(),
      };
    }

    return this.finishPhoneSessionMutation(
      session,
      write,
      "link_call_order",
      () => {
        this.recordAudit(
          {
            actorId: session.agentId,
            actorType: "ops_user",
            tenantId: null,
            moduleName: "callcenter",
            actionName: "link_call_order",
            resourceType: "call_session",
            resourceId: session.callId,
            newValuesSummary: {
              linkedOrderId: session.linkedOrderId,
              linkedOrderIds: session.linkedOrderIds,
            },
          },
          requestId,
        );
      },
      () => this.notifyRecordingStateChange(session, requestId, write),
    );
  }

  attachRecordingCallback(
    callId: string,
    command: AttachCallRecordingCommand,
    requestId?: string,
    write?: PhoneSessionWrite,
  ) {
    if (!command.recordingId.trim()) {
      throw new ApiRequestError(
        HttpStatus.BAD_REQUEST,
        "RECORDING_ID_REQUIRED",
        "Recording ID is required.",
      );
    }

    const session = write
      ? this.cloneSession(this.requireWriteSession(callId, write))
      : this.requireSession(callId);
    const nextRecordingId = command.recordingId.trim();
    const nextProviderRecordingRef =
      command.providerRecordingRef?.trim() || null;
    const nextRecordingUrl = command.recordingUrl?.trim() || null;
    const nextStartedAt = command.startedAt ?? session.startedAt;
    const nextEndedAt = command.endedAt ?? session.endedAt;
    const recordingAlreadyBound =
      session.recordingId === nextRecordingId &&
      session.providerRecordingRef === nextProviderRecordingRef &&
      session.recordingUrl === nextRecordingUrl &&
      session.startedAt === nextStartedAt &&
      session.endedAt === nextEndedAt &&
      session.flags.includes("recording_bound");

    if (recordingAlreadyBound && !write) {
      return this.cloneSession(session);
    }

    session.recordingId = nextRecordingId;
    session.providerRecordingRef = nextProviderRecordingRef;
    session.recordingUrl = nextRecordingUrl;
    session.startedAt = nextStartedAt;
    session.endedAt = nextEndedAt;
    this.removeFlag(session, "recording_pending_callback");
    this.removeFlag(session, "recording_pending");
    this.removeFlag(session, "recording_missing");
    this.addFlag(session, "recording_bound");

    const event: RecordingAttachmentEvent = {
      callId: session.callId,
      recordingId: nextRecordingId,
      providerRecordingRef: nextProviderRecordingRef,
      recordingUrl: nextRecordingUrl,
      startedAt: nextStartedAt,
      endedAt: nextEndedAt,
      agentId: command.agentId ?? session.agentId,
    };
    if (requestId) {
      event.requestId = requestId;
    }

    return this.finishPhoneSessionMutation(
      session,
      write,
      "attach_recording_callback",
      () => {
        if (!recordingAlreadyBound)
          this.recordAudit(
            {
              actorId: command.agentId ?? session.agentId,
              actorType: "ops_user",
              tenantId: null,
              moduleName: "callcenter",
              actionName: "attach_recording_callback",
              resourceType: "call_session",
              resourceId: session.callId,
              newValuesSummary: {
                recordingId: session.recordingId,
                providerRecordingRef: session.providerRecordingRef,
                recordingUrl: session.recordingUrl,
                status: session.status,
              },
            },
            requestId,
          );
      },
      () => this.notifyRecordingAttachment(event, session, requestId, write),
    );
  }

  markRecordingPending(
    callId: string,
    command: RecordingPendingCommand = {},
    requestId?: string,
    write?: PhoneSessionWrite,
  ) {
    const session = write
      ? this.cloneSession(this.requireWriteSession(callId, write))
      : this.requireSession(callId);
    session.agentId = command.agentId?.trim() || session.agentId;
    if (command.startedAt) {
      session.startedAt = command.startedAt;
    }
    if (command.endedAt) {
      session.endedAt = command.endedAt;
      session.status = "closed";
      this.addFlag(session, "closed");
    }
    session.recordingId = null;
    session.providerRecordingRef = null;
    session.recordingUrl = null;
    this.removeFlag(session, "recording_bound");
    this.removeFlag(session, "recording_missing");
    this.addFlag(session, "recording_pending_callback");
    this.addFlag(session, "recording_pending");

    if (write) this.enqueueFinalizeRecordingWorkItem(session, write);
    return this.finishPhoneSessionMutation(
      session,
      write,
      "mark_recording_pending",
      () => {
        this.recordAudit(
          {
            actorId: session.agentId,
            actorType: "system",
            tenantId: null,
            moduleName: "callcenter",
            actionName: "mark_recording_pending",
            resourceType: "call_session",
            resourceId: session.callId,
            newValuesSummary: {
              status: session.status,
              endedAt: session.endedAt,
            },
          },
          requestId,
        );

        if (!write) this.enqueueFinalizeRecordingWorkItem(session);
      },
      () => this.notifyRecordingStateChange(session, requestId, write),
    );
  }

  markRecordingFailed(
    callId: string,
    command: RecordingFailedCommand = {},
    requestId?: string,
    write?: PhoneSessionWrite,
  ) {
    const session = write
      ? this.cloneSession(this.requireWriteSession(callId, write))
      : this.requireSession(callId);
    session.agentId = command.agentId?.trim() || session.agentId;
    if (command.startedAt) {
      session.startedAt = command.startedAt;
    }
    session.endedAt =
      command.endedAt ?? session.endedAt ?? new Date().toISOString();
    session.status = "closed";
    session.recordingId = null;
    session.providerRecordingRef = null;
    session.recordingUrl = null;
    this.addFlag(session, "closed");
    this.removeFlag(session, "recording_bound");
    this.removeFlag(session, "recording_pending_callback");
    this.removeFlag(session, "recording_pending");
    this.addFlag(session, "recording_missing");

    return this.finishPhoneSessionMutation(
      session,
      write,
      "mark_recording_failed",
      () => {
        this.recordAudit(
          {
            actorId: session.agentId,
            actorType: "system",
            tenantId: null,
            moduleName: "callcenter",
            actionName: "mark_recording_failed",
            resourceType: "call_session",
            resourceId: session.callId,
            newValuesSummary: {
              status: session.status,
              endedAt: session.endedAt,
            },
          },
          requestId,
        );
      },
      () => this.notifyRecordingStateChange(session, requestId, write),
    );
  }

  listCallbackTasks() {
    return this.callSessions
      .flatMap((session) => this.callbacksForSession(session))
      .sort((left, right) => left.dueAt.localeCompare(right.dueAt));
  }

  async listCallbackTasksForRead() {
    if (!this.callcenterRepository?.isEnabled())
      return this.listCallbackTasks();
    const sessions = await this.callcenterRepository.loadSessions();
    return sessions
      .flatMap((session) => this.callbacksForSession(session))
      .sort((left, right) => left.dueAt.localeCompare(right.dueAt));
  }

  createCallbackTaskForWrite(
    callId: string,
    command: CreateCallbackTaskCommand,
    requestId?: string,
  ) {
    return this.runPhoneSessionWrite(callId, (write) =>
      this.createCallbackTask(callId, command, requestId, write),
    );
  }

  completeCallbackTaskForWrite(
    taskId: string,
    command: CompleteCallbackTaskCommand,
    requestId?: string,
  ) {
    return this.runCallbackTaskWrite(taskId, (write) =>
      this.completeCallbackTask(taskId, command, requestId, write),
    );
  }

  claimCallbackTaskForWrite(
    taskId: string,
    operatorId: string,
    expectedVersion?: number,
    requestId?: string,
  ) {
    return this.runCallbackTaskWrite(taskId, (write) =>
      this.claimCallbackTask(
        taskId,
        operatorId,
        expectedVersion,
        requestId,
        write,
      ),
    );
  }

  recordCallbackAttemptForWrite(
    taskId: string,
    command: {
      operatorId: string;
      outcome: string;
      notes?: string;
      hangupConfirmed?: boolean;
    },
    requestId?: string,
  ) {
    return this.runCallbackTaskWrite(taskId, (write) =>
      this.recordCallbackAttempt(taskId, command, requestId, write),
    );
  }

  cancelCallbackTaskForWrite(
    taskId: string,
    command: { reason: string; expectedVersion?: number; operatorId?: string },
    requestId?: string,
  ) {
    return this.runCallbackTaskWrite(taskId, (write) =>
      this.cancelCallbackTask(taskId, command, requestId, write),
    );
  }

  private async runCallbackTaskWrite<T>(
    taskId: string,
    mutate: (write?: PhoneSessionWrite) => T | Promise<T>,
  ) {
    if (!this.callcenterRepository?.isEnabled()) return mutate();
    const session = await this.callcenterRepository.findCallbackSession(taskId);
    if (!session)
      throw new ApiRequestError(
        404,
        "CALLBACK_TASK_NOT_FOUND",
        "Callback task not found.",
        { callbackTaskId: taskId },
      );
    return this.runPhoneSessionWrite(session.callId, mutate);
  }

  private finishCallbackMutation(
    session: CallSessionRecord,
    write: PhoneSessionWrite | undefined,
    context: string,
    audit: () => void,
  ) {
    this.finishPhoneSessionMutation(session, write, context, audit, () => {});
    return this.cloneCallbackTask(session.callbackTask!);
  }

  createCallbackTask(
    callId: string,
    command: CreateCallbackTaskCommand,
    requestId?: string,
    write?: PhoneSessionWrite,
  ) {
    const session = write
      ? this.cloneSession(this.requireWriteSession(callId, write))
      : this.requireSession(callId);
    this.assertTimestamp(command.dueAt, "dueAt");

    const now = new Date().toISOString();
    const callbackTask: CallbackTaskRecord =
      session.callbackTask &&
      !["completed", "cancelled", "unreachable"].includes(
        session.callbackTask.status,
      )
        ? {
            ...session.callbackTask,
            dueAt: command.dueAt,
            note: this.normalizeNullableText(command.note),
            status: "pending",
            updatedAt: now,
            version: (session.callbackTask.version ?? 1) + 1,
          }
        : {
            callbackTaskId: `callback-${randomUUID()}`,
            callId: session.callId,
            callerPhone: session.callerPhone,
            agentId: session.agentId,
            linkedOrderId: session.linkedOrderId,
            linkedCaseNo: session.linkedCaseNo,
            dueAt: command.dueAt,
            note: this.normalizeNullableText(command.note),
            status: "pending",
            createdAt: now,
            updatedAt: now,
            version: 1,
            attempts: [],
          };

    if (
      session.callbackTask &&
      session.callbackTask.callbackTaskId !== callbackTask.callbackTaskId
    ) {
      session.callbackTaskHistory = [
        ...(session.callbackTaskHistory ?? []),
        this.cloneCallbackTask(session.callbackTask),
      ];
    }
    session.callbackTask = callbackTask;
    this.addFlag(session, "callback_pending");
    this.removeFlag(session, "callback_completed");

    return this.finishCallbackMutation(
      session,
      write,
      "create_callback_task",
      () =>
        this.recordAudit(
          {
            actorId: session.agentId,
            actorType: "ops_user",
            tenantId: null,
            moduleName: "callcenter",
            actionName: "create_callback_task",
            resourceType: "callback_task",
            resourceId: callbackTask.callbackTaskId,
            newValuesSummary: {
              callId: session.callId,
              linkedOrderId: callbackTask.linkedOrderId,
              linkedCaseNo: callbackTask.linkedCaseNo,
              dueAt: callbackTask.dueAt,
              status: callbackTask.status,
            },
          },
          requestId,
        ),
    );
  }

  completeCallbackTask(
    callbackTaskId: string,
    command: CompleteCallbackTaskCommand,
    requestId?: string,
    write?: PhoneSessionWrite,
  ) {
    const session = this.findSessionByCallbackTaskId(callbackTaskId, write);
    if (!session.callbackTask) {
      throw new ApiRequestError(
        HttpStatus.NOT_FOUND,
        "CALLBACK_TASK_NOT_FOUND",
        "Callback task not found.",
        {
          callbackTaskId,
        },
      );
    }

    if (session.callbackTask.status === "completed") {
      return this.cloneCallbackTask(session.callbackTask);
    }

    if (["cancelled", "unreachable"].includes(session.callbackTask.status)) {
      throw new ApiRequestError(
        409,
        "CALLBACK_TERMINAL",
        "Cannot complete a terminal callback task.",
      );
    }

    this.assertOptionalTimestamp(command.completedAt, "completedAt");
    const updatedAt = command.completedAt ?? new Date().toISOString();
    session.callbackTask = {
      ...session.callbackTask,
      note:
        this.normalizeNullableText(command.note) ?? session.callbackTask.note,
      status: "completed",
      updatedAt,
      version: (session.callbackTask.version ?? 1) + 1,
    };
    this.removeFlag(session, "callback_pending");
    this.addFlag(session, "callback_completed");
    const completedTask = session.callbackTask;

    return this.finishCallbackMutation(
      session,
      write,
      "complete_callback_task",
      () =>
        this.recordAudit(
          {
            actorId: session.agentId,
            actorType: "ops_user",
            tenantId: null,
            moduleName: "callcenter",
            actionName: "complete_callback_task",
            resourceType: "callback_task",
            resourceId: completedTask.callbackTaskId,
            newValuesSummary: {
              callId: session.callId,
              status: completedTask.status,
              updatedAt,
            },
          },
          requestId,
        ),
    );
  }

  claimCallbackTask(
    callbackTaskId: string,
    operatorId: string,
    expectedVersion?: number,
    requestId?: string,
    write?: PhoneSessionWrite,
  ) {
    const session = this.findSessionByCallbackTaskId(callbackTaskId, write);
    if (!session.callbackTask) {
      throw new ApiRequestError(
        HttpStatus.NOT_FOUND,
        "CALLBACK_TASK_NOT_FOUND",
        "Callback task not found.",
        { callbackTaskId },
      );
    }

    if (
      session.callbackTask.status === "completed" ||
      session.callbackTask.status === "cancelled" ||
      session.callbackTask.status === "unreachable"
    ) {
      throw new ApiRequestError(
        HttpStatus.CONFLICT,
        "CALLBACK_TERMINAL",
        `Cannot claim callback task in terminal state '${session.callbackTask.status}'.`,
      );
    }

    const now = new Date().toISOString();
    const updatedTask: CallcenterCallbackTaskRecord = {
      ...session.callbackTask,
      agentId: operatorId,
      assignedOperatorId: operatorId,
      status: "claimed",
      updatedAt: now,
      version: (session.callbackTask.version ?? 1) + 1,
    };
    this.assertCallbackVersion(session.callbackTask, expectedVersion);
    session.callbackTask = updatedTask;

    if (!write && this.voiceCallbackService) {
      try {
        this.voiceCallbackService.claimCallback({
          taskId: callbackTaskId,
          operatorId,
          expectedVersion: expectedVersion ?? 1,
        });
      } catch {
        // Voice callback service sync fallback
      }
    }

    return this.finishCallbackMutation(
      session,
      write,
      "claim_callback_task",
      () =>
        this.recordAudit(
          {
            actorId: operatorId,
            actorType: "ops_user",
            tenantId: null,
            moduleName: "callcenter",
            actionName: "claim_callback_task",
            resourceType: "callback_task",
            resourceId: updatedTask.callbackTaskId,
            newValuesSummary: {
              callId: session.callId,
              status: updatedTask.status,
              operatorId,
            },
          },
          requestId,
        ),
    );
  }

  recordCallbackAttempt(
    callbackTaskId: string,
    command: {
      operatorId: string;
      outcome: string;
      notes?: string;
      hangupConfirmed?: boolean;
    },
    requestId?: string,
    write?: PhoneSessionWrite,
  ) {
    const session = this.findSessionByCallbackTaskId(callbackTaskId, write);
    if (!session.callbackTask) {
      throw new ApiRequestError(
        HttpStatus.NOT_FOUND,
        "CALLBACK_TASK_NOT_FOUND",
        "Callback task not found.",
        { callbackTaskId },
      );
    }

    if (
      session.callbackTask.status === "completed" ||
      session.callbackTask.status === "cancelled" ||
      session.callbackTask.status === "unreachable"
    ) {
      throw new ApiRequestError(
        HttpStatus.CONFLICT,
        "CALLBACK_TERMINAL",
        `Cannot record attempt on callback task in terminal state '${session.callbackTask.status}'.`,
      );
    }

    const now = new Date().toISOString();
    const newStatus =
      command.outcome === "succeeded" ||
      command.outcome === "answered" ||
      command.outcome === "connected"
        ? "in_progress"
        : "pending";
    const currentAttemptCount = (session.callbackTask.attemptCount ?? 0) + 1;
    const updatedTask: CallcenterCallbackTaskRecord = {
      ...session.callbackTask,
      note: command.notes ?? session.callbackTask.note,
      status: newStatus,
      attemptCount: currentAttemptCount,
      lastOutcome: command.outcome,
      updatedAt: now,
      version: (session.callbackTask.version ?? 1) + 1,
      attempts: [
        ...(session.callbackTask.attempts ?? []),
        {
          attemptId: randomUUID(),
          operatorId: command.operatorId,
          outcome: command.outcome,
          notes: command.notes ?? null,
          recordedAt: now,
          hangupConfirmed: command.hangupConfirmed ?? false,
        },
      ],
    };
    session.callbackTask = updatedTask;

    if (!write && this.voiceCallbackService) {
      try {
        this.voiceCallbackService.recordAttempt({
          taskId: callbackTaskId,
          operatorId: command.operatorId,
          expectedVersion: 1,
          outcome: command.outcome as any,
          notes: command.notes,
          hangupConfirmed: command.hangupConfirmed,
        });
      } catch {
        // Voice callback service sync fallback
      }
    }

    return this.finishCallbackMutation(
      session,
      write,
      "record_callback_attempt",
      () =>
        this.recordAudit(
          {
            actorId: command.operatorId,
            actorType: "ops_user",
            tenantId: null,
            moduleName: "callcenter",
            actionName: "record_callback_attempt",
            resourceType: "callback_task",
            resourceId: updatedTask.callbackTaskId,
            newValuesSummary: {
              callId: session.callId,
              outcome: command.outcome,
              status: updatedTask.status,
            },
          },
          requestId,
        ),
    );
  }

  cancelCallbackTask(
    callbackTaskId: string,
    command: { reason: string; expectedVersion?: number; operatorId?: string },
    requestId?: string,
    write?: PhoneSessionWrite,
  ) {
    const session = this.findSessionByCallbackTaskId(callbackTaskId, write);
    if (!session.callbackTask) {
      throw new ApiRequestError(
        HttpStatus.NOT_FOUND,
        "CALLBACK_TASK_NOT_FOUND",
        "Callback task not found.",
        { callbackTaskId },
      );
    }

    if (session.callbackTask.status === "cancelled")
      return this.cloneCallbackTask(session.callbackTask);
    if (
      session.callbackTask.status === "completed" ||
      session.callbackTask.status === "unreachable"
    ) {
      throw new ApiRequestError(
        HttpStatus.CONFLICT,
        "CALLBACK_TERMINAL",
        "Cannot cancel already completed callback task.",
      );
    }

    const now = new Date().toISOString();
    const updatedTask: CallcenterCallbackTaskRecord = {
      ...session.callbackTask,
      note: command.reason ?? session.callbackTask.note,
      status: "cancelled",
      updatedAt: now,
      version: (session.callbackTask.version ?? 1) + 1,
    };
    this.assertCallbackVersion(session.callbackTask, command.expectedVersion);
    session.callbackTask = updatedTask;
    this.removeFlag(session, "callback_pending");

    if (!write && this.voiceCallbackService) {
      try {
        this.voiceCallbackService.cancelCallback({
          taskId: callbackTaskId,
          reason: command.reason,
          expectedVersion: command.expectedVersion ?? 1,
          operatorId: command.operatorId,
        });
      } catch {
        // Voice callback service sync fallback
      }
    }

    return this.finishCallbackMutation(
      session,
      write,
      "cancel_callback_task",
      () =>
        this.recordAudit(
          {
            actorId: command.operatorId ?? session.agentId,
            actorType: "ops_user",
            tenantId: null,
            moduleName: "callcenter",
            actionName: "cancel_callback_task",
            resourceType: "callback_task",
            resourceId: updatedTask.callbackTaskId,
            newValuesSummary: {
              callId: session.callId,
              status: updatedTask.status,
              reason: command.reason,
            },
          },
          requestId,
        ),
    );
  }

  async takeoverAiCallSession(
    callId: string,
    command: { operatorId: string; reason?: string },
    requestId?: string,
    identity?: EvidenceAccessIdentity | null,
  ) {
    return this.runPhoneSessionWrite(callId, async (write) => {
      const current = write
        ? this.requireWriteSession(callId, write)
        : this.requireSession(callId);
      this.assertCallSessionBrand(current, identity);
      if (current.status === "closed") {
        throw new ApiRequestError(
          HttpStatus.CONFLICT,
          "SESSION_CLOSED",
          `Cannot takeover closed call session '${callId}'.`,
        );
      }

      if (
        identity &&
        write &&
        (current as CallSessionRecord & { sourceChannel?: string })
          .sourceChannel === "voice_agent"
      ) {
        const voice = await this.voiceBookingRepository?.findSessionByCallId(
          callId,
          write.executor,
        );
        const scope =
          voice &&
          (await this.voiceBookingRepository?.findResourceScopeById(
            voice.resourceScopeId,
            write.executor,
          ));
        if (
          !scope ||
          scope.status !== "active" ||
          (identity.tenantId && scope.brandId !== identity.tenantId)
        ) {
          throw new ApiRequestError(
            HttpStatus.FORBIDDEN,
            "UNAUTHORIZED_BRAND",
            "The voice call is outside the operator's active scope.",
          );
        }
      }

      await this.voiceHandoffQueueService?.claimSession(
        {
          callId,
          operatorId: command.operatorId,
        },
        write?.executor,
      );

      const session = this.cloneSession(current);
      session.agentId = command.operatorId;
      this.addFlag(session, "human_takeover");
      this.removeFlag(session, "ai_session_autonomous");
      return this.finishPhoneSessionMutation(
        session,
        write,
        "takeover_ai_session",
        () => {
          this.recordAudit(
            {
              actorId: command.operatorId,
              actorType:
                (identity?.actorType as
                  | AuditLogRecord["actorType"]
                  | undefined) ?? "ops_user",
              tenantId: identity?.tenantId ?? null,
              moduleName: "callcenter",
              actionName: "takeover_ai_session",
              resourceType: "call_session",
              resourceId: session.callId,
              newValuesSummary: {
                callId: session.callId,
                operatorId: command.operatorId,
                reason: command.reason ?? "human_takeover",
              },
            },
            requestId,
          );
        },
        () => {},
      );
    });
  }

  private assertCallSessionBrand(
    session: CallSessionRecord,
    identity?: EvidenceAccessIdentity | null,
  ): void {
    const { brandId } = session as CallSessionRecord & { brandId?: string };
    if (identity?.tenantId && brandId && brandId !== identity.tenantId) {
      throw new ApiRequestError(
        HttpStatus.FORBIDDEN,
        "UNAUTHORIZED_BRAND",
        `Access to call session '${session.callId}' under brand '${brandId}' is not authorized.`,
      );
    }
  }

  linkOrderToCallSession(
    input: PhoneOrderSessionInput,
    write?: PhoneSessionWrite,
  ) {
    const now = new Date().toISOString();
    const recordingId = input.recordingId?.trim() || null;
    const providerRecordingRef = input.providerRecordingRef?.trim() || null;
    const recordingUrl = input.recordingUrl?.trim() || null;
    const current = write
      ? write.current
      : this.callSessions.find((session) => session.callId === input.callId);
    const currentOrderIds = mergeUniqueStrings([
      current?.linkedOrderId,
      ...(current?.linkedOrderIds ?? []),
    ]);
    if (
      current?.linkedOrderId &&
      current.linkedOrderId !== input.linkedOrderId &&
      !input.allowAdditionalOrder &&
      !currentOrderIds.includes(input.linkedOrderId)
    ) {
      throw new ApiRequestError(
        409,
        "VOICE_ORDER_ALREADY_LINKED",
        "Call is already linked to a different order.",
      );
    }
    const existingSession = current ? this.cloneSession(current) : null;

    if (!existingSession) {
      const session: CallSessionRecord = {
        callId: input.callId,
        callType: input.callType,
        callerPhone: input.callerPhone,
        agentId: input.agentId,
        agentIdentityAnnounced: false,
        agentIdentityAnnouncedAt: null,
        status: "active",
        startedAt: now,
        endedAt: null,
        recordingId,
        providerRecordingRef,
        recordingUrl,
        linkedOrderId: input.linkedOrderId,
        linkedOrderIds: [input.linkedOrderId],
        linkedCaseNo: null,
        lastEtaQuotedMinutes: null,
        lastEtaQuotedAt: null,
        callbackTask: null,
        recordingState: recordingId ? "ready" : "pending",
        flags: recordingId ? ["recording_bound"] : ["recording_pending"],
      };
      return this.finishPhoneSessionMutation(
        session,
        write,
        "link_order_to_call_session",
        () => undefined,
        () => this.notifyRecordingStateChange(session, undefined, write),
      );
    }

    const nextOrderIds = mergeUniqueStrings([
      ...currentOrderIds,
      input.linkedOrderId,
    ]);
    existingSession.callType = input.callType;
    // SD §6.4: assertedCallerPhone is immutable during retention period;
    // cannot be overwritten by passenger.phone or linked order phone.
    if (!existingSession.callerPhone) {
      existingSession.callerPhone = input.callerPhone;
    }
    existingSession.agentId = input.agentId ?? existingSession.agentId;
    existingSession.linkedOrderId =
      existingSession.linkedOrderId ?? input.linkedOrderId;
    existingSession.linkedOrderIds = nextOrderIds;
    existingSession.recordingId = recordingId || existingSession.recordingId;
    existingSession.providerRecordingRef =
      providerRecordingRef || existingSession.providerRecordingRef;
    existingSession.recordingUrl = recordingUrl || existingSession.recordingUrl;

    if (existingSession.recordingId) {
      this.removeFlag(existingSession, "recording_pending");
      this.removeFlag(existingSession, "recording_missing");
      this.addFlag(existingSession, "recording_bound");
    } else {
      this.removeFlag(existingSession, "recording_bound");
      this.syncRecordingFlagsWithoutAttachment(existingSession);
    }

    if (existingSession.callbackTask) {
      existingSession.callbackTask = {
        ...existingSession.callbackTask,
        linkedOrderId: existingSession.linkedOrderId,
        linkedOrderIds: nextOrderIds,
        updatedAt: now,
      };
    }

    return this.finishPhoneSessionMutation(
      existingSession,
      write,
      "link_order_to_call_session",
      () => undefined,
      () => this.notifyRecordingStateChange(existingSession, undefined, write),
    );
  }

  linkCaseToCallSession(
    callId: string,
    caseNo: string,
    requestId?: string,
    write?: PhoneSessionWrite,
  ): CallSessionRecord | Promise<CallSessionRecord> {
    const nextCaseNo = caseNo.trim();
    if (!nextCaseNo) {
      throw new ApiRequestError(
        HttpStatus.BAD_REQUEST,
        "CASE_NO_REQUIRED",
        "Case number is required.",
      );
    }

    if (write) {
      return this.applyCaseLinkToSession(callId, nextCaseNo, requestId, write);
    }
    if (!this.callcenterRepository?.isEnabled()) {
      this.requireSession(callId);
    }
    return this.runPhoneSessionWrite(callId, (activeWrite) =>
      this.applyCaseLinkToSession(callId, nextCaseNo, requestId, activeWrite),
    );
  }

  private applyCaseLinkToSession(
    callId: string,
    nextCaseNo: string,
    requestId?: string,
    write?: PhoneSessionWrite,
  ): CallSessionRecord | Promise<CallSessionRecord> {
    const session = write
      ? this.cloneSession(this.requireWriteSession(callId, write))
      : this.requireSession(callId);
    const nextCaseNos = mergeUniqueStrings([
      session.linkedCaseNo,
      ...(session.linkedCaseNos ?? []),
      nextCaseNo,
    ]);
    session.linkedCaseNo = nextCaseNo;
    session.linkedCaseNos = nextCaseNos;
    if (session.callbackTask) {
      session.callbackTask = {
        ...session.callbackTask,
        linkedCaseNo: nextCaseNo,
        linkedCaseNos: nextCaseNos,
        updatedAt: new Date().toISOString(),
      };
    }

    return this.finishPhoneSessionMutation(
      session,
      write,
      "link_call_case",
      () => {
        this.recordAudit(
          {
            actorId: session.agentId,
            actorType: "ops_user",
            tenantId: null,
            moduleName: "callcenter",
            actionName: "link_call_case",
            resourceType: "call_session",
            resourceId: session.callId,
            newValuesSummary: {
              linkedCaseNo: session.linkedCaseNo,
              linkedCaseNos: session.linkedCaseNos,
            },
          },
          requestId,
        );
      },
      () => undefined,
    );
  }

  recordIncidentTransfer(
    callId: string,
    incidentId: string,
    requestId?: string,
  ) {
    const session = this.requireSession(callId);
    this.addFlag(session, "incident_transferred");
    this.persistSessions([session], "record_incident_transfer");

    this.recordAudit(
      {
        actorId: session.agentId,
        actorType: "ops_user",
        tenantId: null,
        moduleName: "callcenter",
        actionName: "transfer_call_to_incident",
        resourceType: "call_session",
        resourceId: session.callId,
        newValuesSummary: {
          incidentId,
          linkedOrderId: session.linkedOrderId,
          linkedCaseNo: session.linkedCaseNo,
        },
      },
      requestId,
    );

    return this.cloneSession(session);
  }

  private nextCallId() {
    const current = String(this.callSequence++).padStart(6, "0");
    return `CALL-20260410-${current}`;
  }

  private deriveNextCallSequence(sessions: readonly CallSessionRecord[]) {
    const maxSequence = sessions.reduce((currentMax, session) => {
      const rawSequence = session.callId.split("-").at(-1) ?? "0";
      const parsedSequence = Number.parseInt(rawSequence, 10);
      if (!Number.isInteger(parsedSequence)) {
        return currentMax;
      }
      return Math.max(currentMax, parsedSequence);
    }, 0);

    return maxSequence + 1;
  }

  private persistSessions(
    sessions: readonly CallSessionRecord[],
    context: string,
  ) {
    if (!this.callcenterRepository) {
      return;
    }

    void Promise.all(
      sessions.map((session) =>
        this.callcenterRepository!.upsertSession(this.cloneSession(session)),
      ),
    ).catch((error: unknown) => {
      this.callcenterRepository!.reportPersistenceFailure(error, context);
    });
  }

  private enqueueFinalizeRecordingWorkItem(
    session: CallSessionRecord,
    write?: PhoneSessionWrite,
  ) {
    if (!this.callcenterRepository?.isEnabled()) {
      return;
    }

    const enqueue = () =>
      this.callcenterRepository!.enqueueFinalizeRecording(
        {
          callId: session.callId,
          brandId: null,
          recordingId: session.recordingId,
          linkedOrderId: session.linkedOrderId,
          endedAt: session.endedAt,
        },
        write?.executor,
      );
    if (write) {
      // The original transaction awaits notify before COMMIT. A recorder job
      // must survive with the pending/closed session, before its success ACK.
      write.notify.push(async () => {
        await enqueue();
      });
      return;
    }
    void enqueue().catch((error: unknown) => {
      this.callcenterRepository!.reportPersistenceFailure(
        error,
        "enqueue_finalize_recording",
      );
    });
  }

  async recoverPendingRecordingCalls(): Promise<{
    scanned: number;
    enqueued: number;
  }> {
    if (!this.callcenterRepository?.isEnabled()) {
      return { scanned: 0, enqueued: 0 };
    }
    return this.callcenterRepository.recoverPendingRecordingCalls();
  }

  private requireSession(callId: string) {
    const session = this.callSessions.find(
      (candidateSession) => candidateSession.callId === callId,
    );
    if (!session) {
      throw new ApiRequestError(
        HttpStatus.NOT_FOUND,
        "CALL_SESSION_NOT_FOUND",
        "Call session not found.",
        {
          callId,
        },
      );
    }
    return session;
  }

  private assertCallerPhone(callerPhone: string) {
    if (!callerPhone.trim()) {
      throw new ApiRequestError(
        HttpStatus.BAD_REQUEST,
        "CALLER_PHONE_REQUIRED",
        "Caller phone is required.",
      );
    }
  }

  private assertPositiveEta(etaMinutes: number) {
    if (!Number.isFinite(etaMinutes) || etaMinutes <= 0) {
      throw new ApiRequestError(
        HttpStatus.BAD_REQUEST,
        "ETA_MINUTES_INVALID",
        "ETA minutes must be greater than zero.",
      );
    }
  }

  private assertTimestamp(value: string, field: string) {
    if (!value.trim()) {
      throw new ApiRequestError(
        HttpStatus.BAD_REQUEST,
        `${field.toUpperCase()}_REQUIRED`,
        `${field} is required.`,
      );
    }
    this.assertOptionalTimestamp(value, field);
  }

  private assertOptionalTimestamp(value: string | undefined, field: string) {
    if (!value) {
      return;
    }
    if (Number.isNaN(Date.parse(value))) {
      throw new ApiRequestError(
        HttpStatus.BAD_REQUEST,
        `${field.toUpperCase()}_INVALID`,
        `${field} must be a valid ISO timestamp.`,
      );
    }
  }

  private addFlag(session: CallSessionRecord, flag: string) {
    if (!session.flags.includes(flag)) {
      session.flags = [...session.flags, flag];
    }
  }

  private removeFlag(session: CallSessionRecord, flag: string) {
    if (!session.flags.includes(flag)) {
      return;
    }
    session.flags = session.flags.filter(
      (candidate: string) => candidate !== flag,
    );
  }

  private async enrichCallSessionWithVoiceResources(
    session: CallSessionRecord,
  ): Promise<CallSessionRecord> {
    const voiceResources = await loadVoiceCallResources(
      this.voiceBookingRepository,
      session.callId,
    );
    if (!voiceResources) {
      return session;
    }

    const handoffItem = this.voiceHandoffQueueService
      ? await this.voiceHandoffQueueService.findActiveForSession(
          voiceResources.voiceSessionId,
        )
      : null;

    const linkedOrderIds = mergeUniqueStrings([
      session.linkedOrderId,
      ...(session.linkedOrderIds ?? []),
      ...voiceResources.linkedOrderIds,
    ]);
    const linkedCaseNos = mergeUniqueStrings([
      session.linkedCaseNo,
      ...(session.linkedCaseNos ?? []),
      ...voiceResources.linkedCaseNos,
    ]);

    const enriched: CallSessionRecord = {
      ...session,
      voiceSessionId:
        session.voiceSessionId ?? voiceResources.voiceSessionId ?? null,
      linkedOrderId: session.linkedOrderId ?? linkedOrderIds[0] ?? null,
      ...(linkedOrderIds.length > 0 ? { linkedOrderIds } : {}),
      linkedCaseNo: session.linkedCaseNo ?? linkedCaseNos[0] ?? null,
      ...(linkedCaseNos.length > 0 ? { linkedCaseNos } : {}),
      ...(voiceResources.conversationMode
        ? { conversationMode: voiceResources.conversationMode }
        : {}),
      ...(handoffItem
        ? { handoffMediaAcked: Boolean(handoffItem.mediaAckAt) }
        : {}),
      ...(voiceResources.voiceTaskReceipts.length > 0
        ? { voiceTaskReceipts: voiceResources.voiceTaskReceipts }
        : {}),
    };
    if (enriched.callbackTask) {
      enriched.callbackTask = {
        ...enriched.callbackTask,
        voiceSessionId:
          enriched.callbackTask.voiceSessionId ?? enriched.voiceSessionId ?? null,
        linkedOrderId:
          enriched.callbackTask.linkedOrderId ?? enriched.linkedOrderId,
        ...(linkedOrderIds.length > 0 ? { linkedOrderIds } : {}),
        linkedCaseNo:
          enriched.callbackTask.linkedCaseNo ?? enriched.linkedCaseNo,
        ...(linkedCaseNos.length > 0 ? { linkedCaseNos } : {}),
        ...(voiceResources.conversationMode
          ? { conversationMode: voiceResources.conversationMode }
          : {}),
        ...(handoffItem
          ? { handoffMediaAcked: Boolean(handoffItem.mediaAckAt) }
          : {}),
        ...(voiceResources.voiceTaskReceipts.length > 0
          ? { voiceTaskReceipts: voiceResources.voiceTaskReceipts }
          : {}),
      };
    }
    return enriched;
  }

  private cloneSession(session: CallSessionRecord) {
    return {
      ...session,
      ...(session.linkedOrderIds
        ? { linkedOrderIds: [...session.linkedOrderIds] }
        : {}),
      ...(session.linkedCaseNos
        ? { linkedCaseNos: [...session.linkedCaseNos] }
        : {}),
      ...(session.voiceTaskReceipts
        ? {
            voiceTaskReceipts: session.voiceTaskReceipts.map((r) => ({ ...r })),
          }
        : {}),
      callbackTask: session.callbackTask
        ? this.cloneCallbackTask(session.callbackTask)
        : null,
      ...(session.callbackTaskHistory
        ? {
            callbackTaskHistory: session.callbackTaskHistory.map((task) =>
              this.cloneCallbackTask(task),
            ),
          }
        : {}),
      recordingState: this.deriveRecordingState(session),
      flags: [...session.flags],
    };
  }

  private deriveRecordingState(session: CallSessionRecord): CallRecordingState {
    if (session.recordingId || session.flags.includes("recording_bound")) {
      return "ready";
    }
    if (session.flags.includes("recording_missing")) {
      return "missing";
    }
    return "pending";
  }

  private syncRecordingFlagsWithoutAttachment(session: CallSessionRecord) {
    const keepPending =
      session.status !== "closed" ||
      session.flags.includes("recording_pending_callback");

    if (keepPending) {
      this.removeFlag(session, "recording_missing");
      this.addFlag(session, "recording_pending");
      return;
    }

    this.removeFlag(session, "recording_pending_callback");
    this.removeFlag(session, "recording_pending");
    this.addFlag(session, "recording_missing");
  }

  private notifyRecordingStateChange(
    session: CallSessionRecord,
    requestId?: string,
    write?: PhoneSessionWrite,
  ) {
    if (!session.linkedOrderId) {
      return;
    }

    const event: RecordingStateChangeEvent = {
      callId: session.callId,
      linkedOrderId: session.linkedOrderId,
      recordingState: this.deriveRecordingState(session),
      recordingId: session.recordingId,
      providerRecordingRef: session.providerRecordingRef,
      recordingUrl: session.recordingUrl,
      startedAt: session.startedAt,
      endedAt: session.endedAt,
      agentId: session.agentId,
      ...(requestId ? { requestId } : {}),
      ...(write ? { write } : {}),
    };

    return this.runRecordingListeners(
      this.recordingStateChangeListeners,
      event,
    );
  }

  private cloneCallbackTask<T extends CallbackTaskRecord>(callbackTask: T): T {
    return {
      ...callbackTask,
      ...(callbackTask.linkedOrderIds
        ? { linkedOrderIds: [...callbackTask.linkedOrderIds] }
        : {}),
      ...(callbackTask.linkedCaseNos
        ? { linkedCaseNos: [...callbackTask.linkedCaseNos] }
        : {}),
      ...(callbackTask.voiceTaskReceipts
        ? {
            voiceTaskReceipts: callbackTask.voiceTaskReceipts.map((r) => ({
              ...r,
            })),
          }
        : {}),
      ...(callbackTask.attempts
        ? { attempts: callbackTask.attempts.map((attempt) => ({ ...attempt })) }
        : {}),
    };
  }

  private findSessionByCallbackTaskId(
    callbackTaskId: string,
    write?: PhoneSessionWrite,
  ) {
    const session = write
      ? write.current
      : this.callSessions.find((candidateSession) =>
          this.callbacksForSession(candidateSession).some(
            (task) => task.callbackTaskId === callbackTaskId,
          ),
        );
    const task =
      session &&
      this.callbacksForSession(session).find(
        (candidate) => candidate.callbackTaskId === callbackTaskId,
      );
    if (!session || !task) {
      throw new ApiRequestError(
        HttpStatus.NOT_FOUND,
        "CALLBACK_TASK_NOT_FOUND",
        "Callback task not found.",
        {
          callbackTaskId,
        },
      );
    }
    if (session.callbackTask?.callbackTaskId !== callbackTaskId)
      return { ...this.cloneSession(session), callbackTask: task };
    return write ? this.cloneSession(session) : session;
  }

  private callbacksForSession(session: CallSessionRecord) {
    return [
      ...(session.callbackTaskHistory ?? []),
      ...(session.callbackTask ? [session.callbackTask] : []),
    ].map((task) => this.cloneCallbackTask(task));
  }

  private assertCallbackVersion(
    task: CallbackTaskRecord,
    expectedVersion?: number,
  ) {
    if (
      expectedVersion !== undefined &&
      expectedVersion !== (task.version ?? 1)
    ) {
      throw new ApiRequestError(
        409,
        "CALLBACK_TASK_VERSION_MISMATCH",
        "Callback task changed; read its current version and retry.",
      );
    }
  }

  private normalizeNullableText(value: string | null | undefined) {
    const trimmed = value?.trim();
    return trimmed ? trimmed : null;
  }

  private recordAudit(
    input: Omit<AuditLogRecord, "auditId" | "createdAt" | "requestId">,
    requestId?: string,
  ) {
    const auditInput: Omit<
      AuditLogRecord,
      "auditId" | "createdAt" | "requestId"
    > & {
      requestId?: string;
    } = { ...input };
    if (requestId) {
      auditInput.requestId = requestId;
    }
    const log = this.auditNotificationService.recordAuditLog(auditInput);
    return log;
  }
}
