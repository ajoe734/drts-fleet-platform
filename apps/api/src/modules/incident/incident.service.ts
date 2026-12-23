import { createHash, randomUUID } from "node:crypto";

import { HttpStatus, Injectable, OnModuleInit, Optional } from "@nestjs/common";

import type {
  ActionReceipt,
  AuditLogRecord,
  CreateIncidentCommand,
  CreateIncidentFromDispatchExceptionCommand,
  DriverMatchingSuppression,
  DriverOpsInstruction,
  ExtendDriverMatchingSuppressionCommand,
  IncidentRecord,
  IncidentStatus,
  IncidentTimelineEntry,
  RecordServiceRecoveryActionCommand,
  ResourceActionDescriptor,
  ServiceRecoveryActionRecord,
  UpdateIncidentCommand,
} from "@drts/contracts";

import { toActionReceipt } from "../../common/action-receipt";
import { ApiRequestError } from "../../common/api-envelope";
import type { BootstrapRequestIdentity } from "../../common/auth";
import { AuditNotificationService } from "../audit-notification/audit-notification.service";
import {
  deriveDriverOpsInstructions,
  isPersistedSuppressionActive,
  mapPersistedSuppressionToPublic,
  parsePersistedSuppressionRow,
  type PersistedDriverMatchingSuppression,
} from "./driver-ops-instruction";
import { DriverUrgentPushDispatcher } from "./driver-urgent-push.dispatcher";
import {
  IncidentRepository,
  assertSameFleetIncidentReply,
  cloneFleetIncidentReply,
  isFleetIncidentReplyEntry,
  type FleetIncidentReplyData,
  type FleetIncidentReplyTimelineEntry,
  type PersistIncidentOptions,
} from "./incident.repository";
import { OpsDispatchEventsService } from "../../common/ops-dispatch-events.service";

const DRIVER_MATCHING_SUPPRESSION_DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
const INCIDENT_STATUS_VALUES = [
  "open",
  "investigating",
  "resolved",
  "closed",
] as const;
const INCIDENT_SEVERITY_VALUES = ["low", "medium", "high", "critical"] as const;
const INCIDENT_CATEGORY_VALUES = [
  "safety",
  "vehicle_damage",
  "passenger_injury",
  "driver_injury",
  "property_damage",
  "weather",
  "traffic",
  "operational",
  "other",
] as const;
const INCIDENT_ESCALATION_TARGET_VALUES = [
  "ops_supervisor",
  "dispatch_manager",
  "safety_officer",
  "roc_duty",
] as const;
const SERVICE_RECOVERY_ACTION_TYPES = [
  "passenger_recontact",
  "fare_adjustment",
  "redispatch_ordered",
  "voucher_issued",
  "apology_sent",
  "driver_reassigned",
  "other",
] as const;

const TIMELINE_ACTIONS = {
  created: "incident_created",
  statusChanged: "status_changed",
  assigned: "incident_assigned",
  resolved: "incident_resolved",
  closed: "incident_closed",
  complaintLinked: "complaint_linked",
  escalationTargetSet: "escalation_target_set",
  severityEscalated: "severity_escalated",
  dispatchExceptionHandoff: "dispatch_exception_handoff",
  serviceRecoveryAction: "service_recovery_action",
  suppressionActivated: "matching_suppression_activated",
  suppressionExtended: "matching_suppression_extended",
  suppressionLifted: "matching_suppression_lifted",
} as const;

type PersistSuppressionRecord = {
  incidentId: string;
  driverId: string;
  updatedAt: string;
  suppression: PersistedDriverMatchingSuppression;
};

@Injectable()
export class IncidentService implements OnModuleInit {
  private incidentSequence = 1;
  private incidents: IncidentRecord[] = [];
  private timelines = new Map<string, IncidentTimelineEntry[]>();
  private recoveryActions = new Map<string, ServiceRecoveryActionRecord[]>();
  private suppressions = new Map<string, PersistedDriverMatchingSuppression>();
  private complaintLinkOperations = new Map<string, Promise<void>>();

  constructor(
    private readonly auditNotificationService: AuditNotificationService,
    @Optional() private readonly incidentRepository?: IncidentRepository,
    @Optional()
    private readonly opsDispatchEventsService?: OpsDispatchEventsService,
    @Optional()
    private readonly driverUrgentPushDispatcher?: DriverUrgentPushDispatcher,
  ) {}

  async onModuleInit() {
    if (!this.incidentRepository) return;

    try {
      const state = await this.incidentRepository.loadState();
      if (
        state.incidents.length === 0 &&
        state.timelines.length === 0 &&
        state.suppressions.length === 0
      ) {
        return;
      }

      this.incidents = state.incidents.map((incident) =>
        this.decorateIncident(incident),
      );
      this.timelines = this.buildTimelineMap(state.timelines);
      this.recoveryActions = this.buildRecoveryActionMap(state.incidents);
      this.incidentSequence = this.deriveNextSequence(state.incidents);
      this.hydrateSuppressions(state.suppressions);
    } catch (error) {
      this.incidentRepository.reportPersistenceFailure(error, "module init");
    }
  }

  createIncident(
    inputCommand: CreateIncidentCommand,
    requestId?: string,
    identity: BootstrapRequestIdentity | null = null,
  ) {
    return this.publishPreparedIncident(
      this.prepareIncident(inputCommand, identity),
      requestId,
      identity,
    );
  }

  /** Reserve the record without publishing events or writing incident state.
   * Complaint escalation publishes it only after its CRM association commits. */
  prepareIncident(
    inputCommand: CreateIncidentCommand,
    identity: BootstrapRequestIdentity | null = null,
  ) {
    // A driver may only file incidents (incl. SOS) for themselves; never trust a
    // client-supplied reportedBy / relatedDriverId from the driver realm.
    const command =
      identity?.realm === "driver" && identity.actorId
        ? {
            ...inputCommand,
            reportedBy: identity.actorId,
            relatedDriverId: identity.actorId,
          }
        : inputCommand;
    this.assertValidCategory(command.category);
    this.assertValidSeverity(command.severity);
    this.assertNonBlank(command.title, "title");
    this.assertNonBlank(command.description, "description");
    this.assertNonBlank(command.reportedBy, "reportedBy");

    const now = new Date().toISOString();
    const incidentId = this.nextIncidentId();
    const incident: IncidentRecord = {
      incidentId,
      title: command.title,
      description: command.description,
      category: command.category,
      severity: command.severity,
      status: "open",
      relatedOrderId: command.relatedOrderId ?? null,
      relatedVehicleId: command.relatedVehicleId ?? null,
      relatedDriverId: command.relatedDriverId ?? null,
      relatedComplaintCaseNo: null,
      reportedBy: command.reportedBy,
      assignedTo: null,
      escalationTarget: null,
      sourceDispatchExceptionOrderId: null,
      occurredAt: command.occurredAt ?? null,
      location: command.location ?? null,
      resolutionNote: null,
      serviceRecoveryActions: [],
      matchingSuppression: null,
      availableActions: [],
      createdAt: now,
      updatedAt: now,
    };

    return { incident, command };
  }

  publishPreparedIncident(
    prepared: ReturnType<IncidentService["prepareIncident"]>,
    requestId?: string,
    identity: BootstrapRequestIdentity | null = null,
  ) {
    const plan = this.planPreparedIncident(prepared, requestId, identity);
    this.persist(plan.changes, "create_incident");
    return plan.publish();
  }

  createIncidentForCommit(
    command: CreateIncidentCommand,
    requestId?: string,
    identity: BootstrapRequestIdentity | null = null,
  ) {
    return this.publishPreparedIncidentForCommit(
      this.prepareIncident(command, identity),
      requestId,
      identity,
    );
  }

  publishPreparedIncidentForCommit(
    prepared: ReturnType<IncidentService["prepareIncident"]>,
    requestId?: string,
    identity: BootstrapRequestIdentity | null = null,
  ) {
    if (!this.incidentRepository?.isEnabled())
      return this.publishPreparedIncident(prepared, requestId, identity);
    return this.incidentRepository.commitLifecycle(
      null,
      prepared.incident.relatedDriverId,
      () => {
        const plan = this.planPreparedIncident(prepared, requestId, identity);
        return {
          ...plan,
          publish: (actual?: IncidentRecord, holdCreated?: boolean) => {
            const created = plan.publish(actual);
            // Only the commit that established the hold pushes; replays do not.
            if (holdCreated)
              this.driverUrgentPushDispatcher?.dispatchIncidentHold(
                created,
                requestId,
              );
            return created;
          },
        };
      },
    );
  }

  private planPreparedIncident(
    prepared: ReturnType<IncidentService["prepareIncident"]>,
    requestId?: string,
    identity: BootstrapRequestIdentity | null = null,
  ) {
    const { incident, command } = prepared;
    const incidentId = incident.incidentId;
    const now = incident.createdAt;
    const timelineEntries = [
      this.createTimelineEntry(
        incidentId,
        TIMELINE_ACTIONS.created,
        `Incident reported by ${command.reportedBy}.`,
        this.resolveActorId(identity, command.reportedBy),
        now,
      ),
    ];

    const suppressionWrite = this.maybeActivateSuppression(
      incident,
      now,
      identity,
      incident.relatedDriverId ? randomUUID() : undefined,
    );
    const createAuditId = suppressionWrite?.suppression.auditId ?? randomUUID();
    if (suppressionWrite) {
      timelineEntries.push(
        this.createTimelineEntry(
          incidentId,
          TIMELINE_ACTIONS.suppressionActivated,
          `Driver ${suppressionWrite.driverId} matching suppressed until ${suppressionWrite.suppression.expiresAt}.`,
          this.resolveActorId(identity, command.reportedBy),
          now,
        ),
      );
    }

    const decorated = this.decorateIncident(
      incident,
      identity,
      suppressionWrite?.suppression,
    );
    const changes = {
      incidents: [decorated],
      timelines: timelineEntries,
      ...(suppressionWrite ? { suppressions: [suppressionWrite] } : {}),
    };
    return {
      changes,
      publish: (actual?: IncidentRecord) => {
        const committed = actual ?? decorated;
        this.incidents = [
          committed,
          ...this.incidents.filter((entry) => entry.incidentId !== incidentId),
        ];
        this.timelines.set(incidentId, timelineEntries);
        const auditLog = this.recordAudit(
          {
            actorId: this.resolveActorId(identity, command.reportedBy),
            actorType: this.resolveAuditActorType(identity, "system"),
            tenantId: identity?.tenantId ?? null,
            moduleName: "incident",
            actionName: "create_incident",
            resourceType: "incident",
            resourceId: incidentId,
            newValuesSummary: {
              category: command.category,
              severity: command.severity,
              status: decorated.status,
              relatedOrderId: command.relatedOrderId,
              relatedVehicleId: command.relatedVehicleId,
              relatedDriverId: command.relatedDriverId,
              matchingSuppression: committed.matchingSuppression ?? null,
            },
          },
          requestId,
          createAuditId,
        );
        let returnedIncident = committed;
        if (suppressionWrite) {
          const persistedWithAudit: PersistedDriverMatchingSuppression = {
            ...suppressionWrite.suppression,
            auditId: auditLog.auditId,
          };
          this.suppressions.set(incidentId, persistedWithAudit);
          if (committed.matchingSuppression) {
            returnedIncident = {
              ...committed,
              matchingSuppression: {
                ...committed.matchingSuppression,
                auditId: auditLog.auditId,
              },
            };
          }
        }
        const actionReceipt: ActionReceipt = {
          ...toActionReceipt({
            auditLog,
            ...(requestId ? { actionId: requestId } : {}),
            message: `Incident ${incidentId} created.`,
          }),
          requestId: auditLog.requestId,
          actorId: auditLog.actorId,
          actorType: auditLog.actorType,
          tenantId: auditLog.tenantId,
          actionName: "create_incident",
          createdAt: auditLog.createdAt,
        };

        this.opsDispatchEventsService?.publishIncidentCreated(
          returnedIncident,
          requestId,
        );

        return this.cloneIncident({ ...returnedIncident, actionReceipt });
      },
    };
  }

  listIncidents(identity: BootstrapRequestIdentity | null = null) {
    return this.incidents.map((incident) =>
      this.cloneIncident(this.decorateIncident(incident, identity)),
    );
  }

  getIncident(
    incidentId: string,
    identity: BootstrapRequestIdentity | null = null,
  ) {
    return this.cloneIncident(
      this.decorateIncident(this.require(incidentId), identity),
    );
  }

  updateIncident(
    incidentId: string,
    command: UpdateIncidentCommand,
    requestId?: string,
    identity: BootstrapRequestIdentity | null = null,
  ) {
    const plan = this.planIncidentUpdate(
      incidentId,
      command,
      requestId,
      identity,
    );
    this.persist(plan.changes, "update_incident", plan.options);
    return plan.publish();
  }

  updateIncidentForCommit(
    incidentId: string,
    command: UpdateIncidentCommand,
    requestId?: string,
    identity: BootstrapRequestIdentity | null = null,
  ) {
    if (!this.incidentRepository?.isEnabled())
      return this.updateIncident(incidentId, command, requestId, identity);
    return this.incidentRepository.commitLifecycle(
      incidentId,
      null,
      (current) => {
        if (!current)
          throw new ApiRequestError(
            HttpStatus.NOT_FOUND,
            "NOT_FOUND",
            "Incident not found.",
            { incidentId },
          );
        return this.planIncidentUpdate(
          incidentId,
          command,
          requestId,
          identity,
          current,
        );
      },
    );
  }

  private planIncidentUpdate(
    incidentId: string,
    command: UpdateIncidentCommand,
    requestId?: string,
    identity: BootstrapRequestIdentity | null = null,
    current?: IncidentRecord,
  ) {
    const incident = current ?? this.require(incidentId);
    const now = new Date().toISOString();
    const updated: IncidentRecord = { ...incident, updatedAt: now };
    const timelineEntries: IncidentTimelineEntry[] = [];
    let suppressionWrite: PersistSuppressionRecord | null = null;

    if (command.status !== undefined) {
      this.assertValidStatus(command.status);
      updated.status = command.status;
      timelineEntries.push(
        this.createTimelineEntry(
          incidentId,
          TIMELINE_ACTIONS.statusChanged,
          `Status changed to ${command.status}.`,
          this.resolveActorId(identity, "ops_user"),
          now,
        ),
      );
      if (command.status === "resolved") {
        timelineEntries.push(
          this.createTimelineEntry(
            incidentId,
            TIMELINE_ACTIONS.resolved,
            "Incident resolved.",
            this.resolveActorId(identity, "ops_user"),
            now,
          ),
        );
      }
      if (command.status === "closed") {
        timelineEntries.push(
          this.createTimelineEntry(
            incidentId,
            TIMELINE_ACTIONS.closed,
            "Incident closed.",
            this.resolveActorId(identity, "ops_user"),
            now,
          ),
        );
      }
    }

    if (command.assignedTo !== undefined) {
      if (incident.assignedTo && incident.assignedTo !== command.assignedTo) {
        throw new ApiRequestError(
          HttpStatus.CONFLICT,
          "INCIDENT_ASSIGNMENT_CONFLICT",
          `Incident ${incidentId} is already assigned to ${incident.assignedTo}.`,
          {
            incidentId,
            existingAssignment: incident.assignedTo,
            requestedAssignment: command.assignedTo,
          },
        );
      }
      updated.assignedTo = command.assignedTo;
      if (incident.assignedTo !== command.assignedTo) {
        timelineEntries.push(
          this.createTimelineEntry(
            incidentId,
            TIMELINE_ACTIONS.assigned,
            `Assigned to ${command.assignedTo}.`,
            this.resolveActorId(identity, "ops_user"),
            now,
          ),
        );
      }
    }

    if (command.severity !== undefined) {
      this.assertValidSeverity(command.severity);
      const oldSeverity = updated.severity;
      updated.severity = command.severity;
      if (oldSeverity !== command.severity) {
        timelineEntries.push(
          this.createTimelineEntry(
            incidentId,
            TIMELINE_ACTIONS.severityEscalated,
            `Severity changed from ${oldSeverity} to ${command.severity}.`,
            this.resolveActorId(identity, "ops_user"),
            now,
          ),
        );
      }
    }

    if (command.category !== undefined) {
      this.assertValidCategory(command.category);
      updated.category = command.category;
    }

    if (command.escalationTarget !== undefined) {
      if (
        command.escalationTarget !== null &&
        !INCIDENT_ESCALATION_TARGET_VALUES.includes(
          command.escalationTarget as any,
        )
      ) {
        throw new ApiRequestError(
          HttpStatus.BAD_REQUEST,
          "VALIDATION_ERROR",
          "Invalid escalation target.",
          { escalationTarget: command.escalationTarget },
        );
      }
      updated.escalationTarget = command.escalationTarget;
      timelineEntries.push(
        this.createTimelineEntry(
          incidentId,
          TIMELINE_ACTIONS.escalationTargetSet,
          command.escalationTarget
            ? `Escalation target set to ${command.escalationTarget}.`
            : "Escalation target cleared.",
          this.resolveActorId(identity, "ops_user"),
          now,
        ),
      );
    }

    if (command.resolutionNote !== undefined) {
      updated.resolutionNote = command.resolutionNote;
    }

    const updateAuditId = randomUUID();
    const activePersistedSuppression = this.resolvePersistedSuppression(
      updated,
      { preferIncident: Boolean(current) },
    );
    if (
      (updated.status === "resolved" || updated.status === "closed") &&
      activePersistedSuppression &&
      isPersistedSuppressionActive(activePersistedSuppression)
    ) {
      suppressionWrite = this.liftSuppression(
        updated,
        now,
        activePersistedSuppression,
        identity,
        updateAuditId,
      );
      timelineEntries.push(
        this.createTimelineEntry(
          incidentId,
          TIMELINE_ACTIONS.suppressionLifted,
          `Driver matching suppression lifted because incident ${updated.status}.`,
          this.resolveActorId(identity, "system.incident"),
          now,
        ),
      );
    }

    const decorated = this.decorateIncident(
      updated,
      identity,
      suppressionWrite?.suppression ??
        (current ? activePersistedSuppression : undefined),
    );
    const changes = {
      incidents: [decorated],
      timelines: timelineEntries,
      ...(suppressionWrite ? { suppressions: [suppressionWrite] } : {}),
    };
    const options =
      command.assignedTo !== undefined
        ? { assignIntentIncidentIds: [incidentId] }
        : undefined;
    return {
      changes,
      ...(options ? { options } : {}),
      publish: (actual?: IncidentRecord) => {
        const committed = actual ?? decorated;
        this.incidents = [
          committed,
          ...this.incidents.filter((entry) => entry.incidentId !== incidentId),
        ];
        const committedPersisted =
          suppressionWrite?.suppression ??
          this.extractPersistedSuppressionFromIncident(committed);
        if (committedPersisted) {
          this.suppressions.set(incidentId, { ...committedPersisted });
        } else if (current) {
          this.suppressions.delete(incidentId);
        }
        this.timelines.set(incidentId, [
          ...(this.timelines.get(incidentId) ?? []),
          ...timelineEntries,
        ]);
        const auditLog = this.recordAudit(
          {
            actorId: identity?.actorId ?? null,
            actorType: this.resolveAuditActorType(identity, "ops_user"),
            tenantId: identity?.tenantId ?? null,
            moduleName: "incident",
            actionName: "update_incident",
            resourceType: "incident",
            resourceId: incidentId,
            newValuesSummary: {
              status: decorated.status,
              assignedTo: decorated.assignedTo,
              resolutionNote: decorated.resolutionNote,
              matchingSuppression: decorated.matchingSuppression,
            },
          },
          requestId,
          updateAuditId,
        );
        const actionReceipt: ActionReceipt = {
          ...toActionReceipt({
            auditLog,
            ...(requestId ? { actionId: requestId } : {}),
            message: `Incident ${incidentId} updated (${committed.status}).`,
          }),
          requestId: auditLog.requestId,
          actorId: auditLog.actorId,
          actorType: auditLog.actorType,
          tenantId: auditLog.tenantId,
          actionName: "update_incident",
          createdAt: auditLog.createdAt,
        };

        this.opsDispatchEventsService?.publishIncidentUpdated(
          committed,
          requestId,
        );

        return this.cloneIncident({ ...committed, actionReceipt });
      },
    };
  }

  /** Authoritative HTTP read facades leave generic synchronous callers intact.
   * Return durable snapshots, discovering only absent local rows. Never replace
   * an existing cache entry with a read that may predate an in-flight mutation. */
  listIncidentsForReadback(identity: BootstrapRequestIdentity | null = null) {
    if (!this.incidentRepository?.isEnabled())
      return this.listIncidents(identity);
    return this.incidentRepository
      .loadIncidents()
      .then((incidents) =>
        incidents.map((incident) =>
          this.discoverPersistedIncident(incident, identity),
        ),
      );
  }

  getIncidentForReadback(
    incidentId: string,
    identity: BootstrapRequestIdentity | null = null,
  ) {
    if (!this.incidentRepository?.isEnabled())
      return this.getIncident(incidentId, identity);
    return this.incidentRepository.loadIncident(incidentId).then((incident) => {
      if (!incident)
        throw new ApiRequestError(
          HttpStatus.NOT_FOUND,
          "NOT_FOUND",
          "Incident not found.",
          { incidentId },
        );
      return this.discoverPersistedIncident(incident, identity);
    });
  }

  getTimelineForReadback(incidentId: string) {
    if (!this.incidentRepository?.isEnabled())
      return this.getTimeline(incidentId);
    const repository = this.incidentRepository;
    return Promise.resolve(this.getIncidentForReadback(incidentId)).then(
      async () => {
        const entries = await repository.loadTimeline(incidentId);
        // Merge only missing entry IDs; never replace pending local entries.
        const local = this.timelines.get(incidentId) ?? [];
        const seen = new Set(local.map((entry) => entry.entryId));
        this.timelines.set(incidentId, [
          ...local,
          ...entries.filter((entry) => !seen.has(entry.entryId)),
        ]);
        return entries.map((entry) => ({ ...entry }));
      },
    );
  }

  private discoverPersistedIncident(
    incident: IncidentRecord,
    identity: BootstrapRequestIdentity | null,
  ): IncidentRecord {
    const persisted = this.extractPersistedSuppressionFromIncident(incident);
    const canExtend = this.hasRole(identity, "ops_manager");
    const nowIso = new Date().toISOString();
    const matchingSuppression = persisted
      ? mapPersistedSuppressionToPublic(persisted, {
          audience: "ops",
          canExtend,
        })
      : null;
    const opsInstructions = this.deriveOpsInstructionsForIncident(
      incident,
      matchingSuppression,
      nowIso,
    );
    const baseIncident = this.cloneIncident(incident);
    delete baseIncident.opsInstructions;
    delete baseIncident.availableActions;
    const availableActions = this.buildAvailableActions(
      matchingSuppression,
      identity,
    );
    const decorated: IncidentRecord = {
      ...baseIncident,
      matchingSuppression,
      ...(availableActions.length > 0 ? { availableActions } : {}),
      ...(opsInstructions.length > 0 ? { opsInstructions } : {}),
    };
    if (
      !this.incidents.some((item) => item.incidentId === incident.incidentId)
    ) {
      this.incidents = [decorated, ...this.incidents];
      if (persisted) this.suppressions.set(incident.incidentId, persisted);
      this.recoveryActions.set(
        incident.incidentId,
        (incident.serviceRecoveryActions ?? []).map((action) => ({
          ...action,
        })),
      );
      this.incidentSequence = Math.max(
        this.incidentSequence,
        this.deriveNextSequence([incident]),
      );
    }
    return this.cloneIncident(decorated);
  }

  /** Targeted authoritative SOS read, including rows created on another replica. */
  async getIncidentForSosReadback(
    incidentId: string,
    identity: BootstrapRequestIdentity | null,
  ): Promise<IncidentRecord> {
    try {
      return await this.getIncidentForReadback(incidentId, identity);
    } catch (error) {
      if (
        this.incidentRepository?.isEnabled() &&
        error instanceof ApiRequestError &&
        error.code === "NOT_FOUND"
      ) {
        throw new ApiRequestError(
          HttpStatus.SERVICE_UNAVAILABLE,
          "INCIDENT_HANDOVER_UNAVAILABLE",
          "The canonical Incident is unavailable; retry.",
          { incidentId },
          true,
        );
      }
      throw error;
    }
  }

  /** Consume the repository's actual owner decision, preserving unrelated
   * in-flight status/suppression mutations in this instance. */
  private applyPersistedOwner(
    incidentId: string,
    persisted: { incidents: readonly IncidentRecord[] } | undefined,
    identity: BootstrapRequestIdentity | null,
  ): string | null {
    const current = this.require(incidentId);
    const authoritative = persisted?.incidents.find(
      (item) => item.incidentId === incidentId,
    );
    const owner = authoritative ? authoritative.assignedTo : current.assignedTo;
    if (current.assignedTo !== owner) {
      this.replace(
        this.decorateIncident({ ...current, assignedTo: owner }, identity),
      );
    }
    return owner;
  }

  /** Narrow awaited SOS assignment facade. The synchronous local reservation
   * rejects a competing direct mutation in this instance; the locked database
   * row decides durable current ownership across instances. Only its returned
   * owner can produce a successful handover. Generic Incident methods retain
   * their existing synchronous interface. */
  async assignIncidentOwnerDurable(
    incidentId: string,
    owner: string,
    requestId: string | undefined,
    identity: BootstrapRequestIdentity | null,
  ): Promise<{
    accepted: boolean;
    currentOwner: string | null;
    wasNewClaim: boolean;
  }> {
    const incident = this.require(incidentId);
    if (incident.assignedTo && incident.assignedTo !== owner) {
      // The foreign value may itself be nothing more than an unconfirmed
      // in-memory artifact of a concurrent fire-and-forget writer (e.g. the
      // generic updateIncident path) whose own durable write is still
      // pending or has already failed. Confirm it durably before reporting
      // it as a real conflict -- otherwise this call (and the SOS
      // acknowledgment it backs) would commit under an owner the database
      // never actually accepted (F1 durability, foreign-owner branch).
      // `currentOwner: null` reuses the same "unknown/unconfirmed, retry"
      // signal the caller already treats as unavailable rather than a
      // truthful conflict.
      if (this.incidentRepository) {
        try {
          // No assignIntent here: this call only confirms whatever ownership
          // is already durable, it never decides ownership itself, so a
          // concurrent legitimate owner change must never be clobbered by
          // this foreign-owner snapshot.
          const durable = this.incidentRepository.isEnabled()
            ? await this.incidentRepository.loadIncident(incidentId)
            : incident;
          if (!durable)
            return { accepted: false, currentOwner: null, wasNewClaim: false };
          const actualOwner = this.applyPersistedOwner(
            incidentId,
            { incidents: [durable] },
            identity,
          );
          return {
            accepted: false,
            currentOwner: actualOwner,
            wasNewClaim: false,
          };
        } catch (error) {
          this.incidentRepository.reportPersistenceFailure(
            error,
            "assign_incident_owner_durable_confirm_foreign",
          );
          return { accepted: false, currentOwner: null, wasNewClaim: false };
        }
      }
      return {
        accepted: false,
        currentOwner: incident.assignedTo,
        wasNewClaim: false,
      };
    }
    if (incident.assignedTo === owner) {
      // This ownership may already be set only in memory by a
      // fire-and-forget writer (e.g. the generic updateIncident path) whose
      // own durable write is still pending or has already failed. Re-confirm
      // durability here instead of trusting the in-memory value, so this
      // call never reports a win the database did not actually accept (F1).
      if (this.incidentRepository) {
        try {
          // This replay is itself the decision for `owner` on `incidentId`
          // (an idempotent same-owner acknowledgment): carry assignIntent so
          // a prior persist that never landed durably still gets confirmed.
          const timeline = this.createTimelineEntry(
            incidentId,
            TIMELINE_ACTIONS.assigned,
            `Assigned to ${owner}.`,
            this.resolveActorId(identity, "ops_user"),
            new Date().toISOString(),
          );
          const persisted = await this.incidentRepository.persistChanges(
            {
              incidents: [this.cloneIncident(incident)],
              timelines: [timeline],
            },
            {
              assignIntentIncidentIds: [incidentId],
              assignmentOnlyIncidentIds: [incidentId],
            },
          );
          const actualOwner = this.applyPersistedOwner(
            incidentId,
            persisted,
            identity,
          );
          const wasNewClaim =
            persisted?.newClaims?.includes(incidentId) ?? false;
          if (wasNewClaim)
            this.timelines.set(incidentId, [
              ...(this.timelines.get(incidentId) ?? []),
              timeline,
            ]);
          return {
            accepted: actualOwner === owner,
            currentOwner: actualOwner,
            wasNewClaim,
          };
        } catch (error) {
          this.incidentRepository.reportPersistenceFailure(
            error,
            "assign_incident_owner_durable_confirm",
          );
          return { accepted: false, currentOwner: owner, wasNewClaim: false };
        }
      }
      return { accepted: true, currentOwner: owner, wasNewClaim: false };
    }

    const now = new Date().toISOString();
    const updated: IncidentRecord = {
      ...incident,
      assignedTo: owner,
      updatedAt: now,
    };
    const timelineEntry = this.createTimelineEntry(
      incidentId,
      TIMELINE_ACTIONS.assigned,
      `Assigned to ${owner}.`,
      this.resolveActorId(identity, "ops_user"),
      now,
    );
    const decorated = this.decorateIncident(updated, identity);
    let wasNewClaim = true;

    // Reserve locally before awaiting. This is not durable ownership proof;
    // the repository's actual returned row below decides acceptance.
    this.replace(decorated);
    this.timelines.set(incidentId, [
      ...(this.timelines.get(incidentId) ?? []),
      timelineEntry,
    ]);

    if (this.incidentRepository) {
      try {
        // This is the fresh-claim commit itself: assignIntent is required so
        // the durable write actually lands the new owner.
        const persisted = await this.incidentRepository.persistChanges(
          {
            incidents: [this.cloneIncident(decorated)],
            timelines: [{ ...timelineEntry }],
          },
          {
            assignIntentIncidentIds: [incidentId],
            assignmentOnlyIncidentIds: [incidentId],
          },
        );
        wasNewClaim = persisted?.newClaims?.includes(incidentId) ?? true;
        const actualOwner = this.applyPersistedOwner(
          incidentId,
          persisted,
          identity,
        );
        if (actualOwner !== owner) {
          this.timelines.set(
            incidentId,
            (this.timelines.get(incidentId) ?? []).filter(
              (entry) => entry.entryId !== timelineEntry.entryId,
            ),
          );
          return {
            accepted: false,
            currentOwner: actualOwner,
            wasNewClaim: false,
          };
        }
        if (!wasNewClaim) {
          this.timelines.set(
            incidentId,
            (this.timelines.get(incidentId) ?? []).filter(
              (entry) => entry.entryId !== timelineEntry.entryId,
            ),
          );
          return {
            accepted: true,
            currentOwner: actualOwner,
            wasNewClaim: false,
          };
        }
      } catch (error) {
        this.incidentRepository.reportPersistenceFailure(
          error,
          "assign_incident_owner_durable",
        );
        // Roll back only the assignedTo claim this call made. Re-read the
        // current state first so an unrelated concurrent mutation (e.g. a
        // status change landed by another caller while this write was in
        // flight) is preserved rather than clobbered by restoring the
        // entire pre-claim snapshot captured before this method's first
        // await (F5).
        const current = this.require(incidentId);
        if (current.assignedTo === owner) {
          const revertedAt = new Date().toISOString();
          const reverted: IncidentRecord = {
            ...current,
            assignedTo: null,
            updatedAt: revertedAt,
          };
          this.replace(this.decorateIncident(reverted, identity));
          if (
            this.incidentRepository &&
            !(error as { incidentOwnerTransaction?: boolean })
              .incidentOwnerTransaction
          ) {
            // The rejected claim may already have been carried into durable
            // state by an unrelated concurrent writer that read this
            // record's in-memory snapshot (with `owner` still set) and
            // persisted its own full upsert before this rollback ran, or
            // may do so *after* this rollback runs (a deferred writer that
            // started before the rollback but finishes later). Reverting
            // via a column-scoped CAS (not a full-record re-persist built
            // from this call's own possibly-stale snapshot) means this
            // write can never itself clobber a status/suppression change
            // that concurrent writer legitimately made -- the prior full
            // UPSERT compensation could overwrite that status via its own
            // stale snapshot the instant it ran after such a write (F5
            // compensation order).
            try {
              const reverted =
                await this.incidentRepository.revertAssignedToIfStillOwner(
                  incidentId,
                  owner,
                  null,
                  revertedAt,
                );
              if (!reverted) {
                const durable =
                  await this.incidentRepository.loadIncident(incidentId);
                if (durable) {
                  this.applyPersistedOwner(
                    incidentId,
                    { incidents: [durable] },
                    identity,
                  );
                }
              }
            } catch (compensationError) {
              this.incidentRepository.reportPersistenceFailure(
                compensationError,
                "assign_incident_owner_durable_compensate",
              );
            }
          }
        }
        this.timelines.set(
          incidentId,
          (this.timelines.get(incidentId) ?? []).filter(
            (entry) => entry.entryId !== timelineEntry.entryId,
          ),
        );
        if (
          (error as { incidentOwnerTransaction?: boolean })
            .incidentOwnerTransaction
        ) {
          try {
            const durable =
              await this.incidentRepository.loadIncident(incidentId);
            if (durable)
              this.applyPersistedOwner(
                incidentId,
                { incidents: [durable] },
                identity,
              );
          } catch {
            /* Keep the failure retryable; never invent a rollback/owner from a failed read. */
          }
        }
        return { accepted: false, currentOwner: null, wasNewClaim: false };
      }
    }

    this.recordAudit(
      {
        actorId: identity?.actorId ?? null,
        actorType: this.resolveAuditActorType(identity, "ops_user"),
        tenantId: identity?.tenantId ?? null,
        moduleName: "incident",
        actionName: "assign_incident_owner_durable",
        resourceType: "incident",
        resourceId: incidentId,
        newValuesSummary: { assignedTo: decorated.assignedTo },
      },
      requestId,
    );
    this.opsDispatchEventsService?.publishIncidentUpdated(decorated, requestId);

    return { accepted: true, currentOwner: owner, wasNewClaim };
  }

  /**
   * Reverts a fresh claim made by `assignIncidentOwnerDurable` (identified
   * by `wasNewClaim: true`) when the caller's own subsequent write failed
   * and the caller's contract (e.g. DriverSos duty acknowledgment) requires
   * that a rejected write never leave the Incident mutated. Only reverts
   * when the Incident is still assigned to exactly `owner` -- if anything
   * else has since changed it, that is real state this rollback must not
   * clobber.
   */
  async releaseIncidentOwnerClaim(
    incidentId: string,
    owner: string,
    requestId: string | undefined,
    identity: BootstrapRequestIdentity | null,
    sosEventId?: string,
  ): Promise<void> {
    const incident = this.require(incidentId);
    if (incident.assignedTo !== owner) {
      return;
    }

    const now = new Date().toISOString();
    const reverted: IncidentRecord = {
      ...incident,
      assignedTo: null,
      updatedAt: now,
    };
    const decorated = this.decorateIncident(reverted, identity);
    this.replace(decorated);
    if (this.incidentRepository) {
      try {
        // Column-scoped CAS, not a full-record re-persist of this call's
        // own in-memory snapshot -- a concurrent status/suppression write
        // legitimately landing before or after this release must survive
        // it unclobbered (F5 compensation order), matching
        // `assignIncidentOwnerDurable`'s own compensation write.
        const reverted =
          await this.incidentRepository.revertAssignedToIfStillOwner(
            incidentId,
            owner,
            null,
            now,
            sosEventId,
          );
        if (!reverted) {
          const durable =
            await this.incidentRepository.loadIncident(incidentId);
          if (durable)
            this.applyPersistedOwner(
              incidentId,
              { incidents: [durable] },
              identity,
            );
        }
      } catch (error) {
        // Best-effort durable compensation: the in-memory claim is already
        // released, and the next handover attempt (fresh claim or repair)
        // retries this write. Report it instead of silently fire-and-forget
        // so a persistent failure here is visible, not just assumed (F1).
        this.incidentRepository.reportPersistenceFailure(
          error,
          "release_incident_owner_claim",
        );
      }
    }
  }

  /**
   * Force-converges the Incident's current owner to `owner`, bypassing the
   * first-owner-wins arbitration in `assignIncidentOwnerDurable`. Used only
   * by SOS's own repair path (`repairIncidentHandover`) once the SOS side
   * has already durably decided `owner` as the real current truth -- an
   * idempotent replay of an existing SOS acknowledgment, or the resolution
   * of a cross-process SOS-side CAS race. In both cases the Incident is a
   * mirror that must converge to that already-decided truth rather than
   * re-arbitrate ownership a second time; `assignIncidentOwnerDurable`'s
   * foreign-owner branch would otherwise durably confirm and then keep
   * whatever unrelated owner the Incident currently holds forever, with no
   * replay able to converge it (F1 competing-instance convergence).
   *
   * Throws instead of returning a false "accepted" so the existing
   * best-effort call site (`repairIncidentHandover`) keeps its catch ->
   * next-replay-retries semantics; it never silently discards a rejection.
   */
  async convergeIncidentOwnerDurable(
    incidentId: string,
    owner: string,
    requestId: string | undefined,
    identity: BootstrapRequestIdentity | null,
  ): Promise<void> {
    const incident = this.require(incidentId);
    if (incident.assignedTo === owner) {
      if (this.incidentRepository) {
        // Confirming an already-converged owner is itself a forced
        // convergence decision for this incidentId: carry assignIntent so a
        // prior convergence that never landed durably still gets confirmed.
        await this.incidentRepository.persistChanges(
          { incidents: [this.cloneIncident(incident)] },
          {
            assignIntentIncidentIds: [incidentId],
            forceAssignmentIncidentIds: [incidentId],
            assignmentOnlyIncidentIds: [incidentId],
          },
        );
      }
      return;
    }

    const now = new Date().toISOString();
    const updated: IncidentRecord = {
      ...incident,
      assignedTo: owner,
      updatedAt: now,
    };
    const timelineEntry = this.createTimelineEntry(
      incidentId,
      TIMELINE_ACTIONS.assigned,
      `Assigned to ${owner}.`,
      this.resolveActorId(identity, "ops_user"),
      now,
    );
    const decorated = this.decorateIncident(updated, identity);

    this.replace(decorated);
    this.timelines.set(incidentId, [
      ...(this.timelines.get(incidentId) ?? []),
      timelineEntry,
    ]);

    if (this.incidentRepository) {
      try {
        // This is the forced-convergence commit itself: assignIntent is
        // required so the durable write actually lands the converged owner.
        await this.incidentRepository.persistChanges(
          {
            incidents: [this.cloneIncident(decorated)],
            timelines: [{ ...timelineEntry }],
          },
          {
            assignIntentIncidentIds: [incidentId],
            forceAssignmentIncidentIds: [incidentId],
            assignmentOnlyIncidentIds: [incidentId],
          },
        );
      } catch (error) {
        // Roll back only the claim this call made, preserving any
        // unrelated concurrent mutation the same way
        // `assignIncidentOwnerDurable`'s own rollback does (F5).
        const current = this.require(incidentId);
        if (current.assignedTo === owner) {
          this.replace(
            this.decorateIncident(
              {
                ...current,
                assignedTo: incident.assignedTo,
                updatedAt: new Date().toISOString(),
              },
              identity,
            ),
          );
        }
        this.timelines.set(
          incidentId,
          (this.timelines.get(incidentId) ?? []).filter(
            (entry) => entry.entryId !== timelineEntry.entryId,
          ),
        );
        this.incidentRepository.reportPersistenceFailure(
          error,
          "converge_incident_owner_durable",
        );
        throw error;
      }
    }

    this.recordAudit(
      {
        actorId: identity?.actorId ?? null,
        actorType: this.resolveAuditActorType(identity, "ops_user"),
        tenantId: identity?.tenantId ?? null,
        moduleName: "incident",
        actionName: "converge_incident_owner_durable",
        resourceType: "incident",
        resourceId: incidentId,
        newValuesSummary: { assignedTo: decorated.assignedTo },
      },
      requestId,
    );
    this.opsDispatchEventsService?.publishIncidentUpdated(decorated, requestId);
  }

  /** Both controller entrances must validate, commit the complaint side and
   * publish the incident side as one ordered operation for this incident. */
  async withComplaintLink<T>(
    incidentId: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    const previous = this.complaintLinkOperations.get(incidentId);
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.complaintLinkOperations.set(incidentId, current);
    await previous;
    try {
      return await operation();
    } finally {
      release();
      if (this.complaintLinkOperations.get(incidentId) === current) {
        this.complaintLinkOperations.delete(incidentId);
      }
    }
  }

  linkComplaint(
    incidentId: string,
    complaintCaseNo: string,
    requestId?: string,
    identity: BootstrapRequestIdentity | null = null,
  ) {
    const plan = this.planComplaintLink(
      incidentId,
      complaintCaseNo,
      requestId,
      identity,
    );
    this.persist(plan.changes, "link_complaint");
    return plan.publish();
  }

  linkComplaintForCommit(
    incidentId: string,
    complaintCaseNo: string,
    requestId?: string,
    identity: BootstrapRequestIdentity | null = null,
  ) {
    if (!this.incidentRepository?.isEnabled())
      return this.linkComplaint(
        incidentId,
        complaintCaseNo,
        requestId,
        identity,
      );
    return this.incidentRepository.commitLifecycle(
      incidentId,
      null,
      (current) => {
        if (!current)
          throw new ApiRequestError(
            HttpStatus.NOT_FOUND,
            "NOT_FOUND",
            "Incident not found.",
            { incidentId },
          );
        return this.planComplaintLink(
          incidentId,
          complaintCaseNo,
          requestId,
          identity,
          current,
        );
      },
    );
  }

  private planComplaintLink(
    incidentId: string,
    complaintCaseNo: string,
    requestId?: string,
    identity: BootstrapRequestIdentity | null = null,
    current?: IncidentRecord,
  ) {
    this.assertNonBlank(complaintCaseNo, "complaintCaseNo");
    const normalizedComplaintCaseNo = complaintCaseNo.trim();
    const incident = current ?? this.require(incidentId);
    if (
      incident.relatedComplaintCaseNo &&
      incident.relatedComplaintCaseNo !== normalizedComplaintCaseNo
    ) {
      throw new ApiRequestError(
        HttpStatus.CONFLICT,
        "INCIDENT_COMPLAINT_LINK_CONFLICT",
        "This incident is already linked to a different complaint case.",
        {
          incidentId,
          existingComplaintCaseNo: incident.relatedComplaintCaseNo,
          requestedComplaintCaseNo: normalizedComplaintCaseNo,
        },
      );
    }
    const preferIncidentSuppression = current
      ? this.resolvePersistedSuppression(incident, { preferIncident: true })
      : undefined;
    if (incident.relatedComplaintCaseNo === normalizedComplaintCaseNo) {
      return {
        changes: {},
        publish: () =>
          this.cloneIncident(
            this.decorateIncident(
              incident,
              identity,
              preferIncidentSuppression,
            ),
          ),
      };
    }

    const updated = this.decorateIncident(
      {
        ...incident,
        relatedComplaintCaseNo: normalizedComplaintCaseNo,
        updatedAt: new Date().toISOString(),
      },
      identity,
      preferIncidentSuppression,
    );

    const timelineEntry = this.createTimelineEntry(
      incidentId,
      TIMELINE_ACTIONS.complaintLinked,
      `Linked to complaint case ${normalizedComplaintCaseNo}.`,
      this.resolveActorId(identity, "ops_user"),
      updated.updatedAt,
    );
    const changes = { incidents: [updated], timelines: [timelineEntry] };
    return {
      changes,
      publish: (actual?: IncidentRecord) => {
        const committed = actual ?? updated;
        this.incidents = [
          committed,
          ...this.incidents.filter((entry) => entry.incidentId !== incidentId),
        ];
        this.timelines.set(incidentId, [
          ...(this.timelines.get(incidentId) ?? []),
          timelineEntry,
        ]);
        this.recordAudit(
          {
            actorId: identity?.actorId ?? null,
            actorType: this.resolveAuditActorType(identity, "ops_user"),
            tenantId: identity?.tenantId ?? null,
            moduleName: "incident",
            actionName: "link_complaint",
            resourceType: "incident",
            resourceId: incidentId,
            newValuesSummary: {
              relatedComplaintCaseNo: normalizedComplaintCaseNo,
            },
          },
          requestId,
        );

        this.opsDispatchEventsService?.publishIncidentUpdated(
          committed,
          requestId,
        );

        return this.cloneIncident(committed);
      },
    };
  }

  /** A Fleet reply is an additive note on this Incident, not a lifecycle change. */
  async addFleetReplyForCommit(
    incidentId: string,
    command: FleetIncidentReplyData & { actorId: string; note: string },
  ) {
    const incident = await this.getIncidentForReadback(incidentId);
    if (incident.status === "closed")
      throw new ApiRequestError(
        HttpStatus.CONFLICT,
        "CASE_CLOSED_NO_REPLY",
        "Closed incidents are read-only.",
      );
    const entry: FleetIncidentReplyTimelineEntry = {
      entryId: `inc-fleet-reply-${createHash("sha256")
        .update(
          JSON.stringify([
            incidentId,
            command.fleetPartnerId,
            command.idempotencyKey,
          ]),
        )
        .digest("hex")}`,
      incidentId,
      action: "fleet_case_reply",
      note: command.note,
      actor: command.actorId,
      createdAt: new Date().toISOString(),
      fleetReply: {
        fleetPartnerId: command.fleetPartnerId,
        idempotencyKey: command.idempotencyKey,
        bodyHash: command.bodyHash,
        content: command.content,
        attachments: command.attachments.map((item) => ({ ...item })),
      },
    };
    let receipt: {
      entry: FleetIncidentReplyTimelineEntry;
      deduplicated: boolean;
    };
    if (this.incidentRepository?.isEnabled()) {
      receipt = await this.incidentRepository.commitFleetReply(entry);
    } else {
      const existing = (this.timelines.get(incidentId) ?? []).find(
        (item) => item.entryId === entry.entryId,
      );
      if (existing) {
        if (!isFleetIncidentReplyEntry(existing))
          throw new Error("Stored incident reply receipt is invalid.");
        assertSameFleetIncidentReply(existing, entry);
        receipt = {
          entry: cloneFleetIncidentReply(existing),
          deduplicated: true,
        };
      } else receipt = { entry, deduplicated: false };
    }
    // Canonical commit/readback succeeded before this instance exposes a note.
    const current = this.timelines.get(incidentId) ?? [];
    if (!current.some((item) => item.entryId === receipt.entry.entryId))
      this.timelines.set(incidentId, [
        ...current,
        cloneFleetIncidentReply(receipt.entry),
      ]);
    return {
      entry: cloneFleetIncidentReply(receipt.entry),
      deduplicated: receipt.deduplicated,
    };
  }

  getTimeline(incidentId: string) {
    this.require(incidentId);
    return (this.timelines.get(incidentId) ?? []).map((entry) => ({
      ...entry,
    }));
  }

  createFromDispatchException(
    command: CreateIncidentFromDispatchExceptionCommand,
    requestId?: string,
    identity: BootstrapRequestIdentity | null = null,
  ) {
    this.assertValidSeverity(command.severity);
    this.assertNonBlank(command.orderId, "orderId");
    this.assertNonBlank(command.exceptionReasonCode, "exceptionReasonCode");
    this.assertNonBlank(command.reportedBy, "reportedBy");

    if (
      command.escalationTarget &&
      !INCIDENT_ESCALATION_TARGET_VALUES.includes(
        command.escalationTarget as any,
      )
    ) {
      throw new ApiRequestError(
        HttpStatus.BAD_REQUEST,
        "VALIDATION_ERROR",
        "Invalid escalation target.",
        { escalationTarget: command.escalationTarget },
      );
    }

    const now = new Date().toISOString();
    const incidentId = this.nextIncidentId();
    const incident: IncidentRecord = {
      incidentId,
      title: `Dispatch exception: ${command.exceptionReasonCode} (order ${command.orderId})`,
      description: command.exceptionNote
        ? `Dispatch exception ${command.exceptionReasonCode} on order ${command.orderId}: ${command.exceptionNote}`
        : `Dispatch exception ${command.exceptionReasonCode} escalated from order ${command.orderId}.`,
      category: "operational",
      severity: command.severity,
      status: "open",
      relatedOrderId: command.orderId,
      relatedVehicleId: null,
      relatedDriverId: null,
      relatedComplaintCaseNo: null,
      reportedBy: command.reportedBy,
      assignedTo: null,
      escalationTarget: command.escalationTarget ?? null,
      sourceDispatchExceptionOrderId: command.orderId,
      occurredAt: now,
      location: null,
      resolutionNote: null,
      serviceRecoveryActions: [],
      matchingSuppression: null,
      availableActions: [],
      createdAt: now,
      updatedAt: now,
    };

    const timelineEntry = this.createTimelineEntry(
      incidentId,
      TIMELINE_ACTIONS.dispatchExceptionHandoff,
      `Incident created from dispatch exception on order ${command.orderId} (reason: ${command.exceptionReasonCode}).`,
      this.resolveActorId(identity, command.reportedBy),
      now,
    );

    const decorated = this.decorateIncident(incident, identity);
    this.incidents = [decorated, ...this.incidents];
    this.timelines.set(incidentId, [timelineEntry]);
    this.persist(
      { incidents: [decorated], timelines: [timelineEntry] },
      "create_from_dispatch_exception",
    );
    this.recordAudit(
      {
        actorId: this.resolveActorId(identity, command.reportedBy),
        actorType: this.resolveAuditActorType(identity, "ops_user"),
        tenantId: identity?.tenantId ?? null,
        moduleName: "incident",
        actionName: "create_from_dispatch_exception",
        resourceType: "incident",
        resourceId: incidentId,
        newValuesSummary: {
          orderId: command.orderId,
          exceptionReasonCode: command.exceptionReasonCode,
          severity: command.severity,
          escalationTarget: command.escalationTarget ?? null,
        },
      },
      requestId,
    );

    this.opsDispatchEventsService?.publishIncidentCreated(decorated, requestId);

    return this.cloneIncident(decorated);
  }

  recordServiceRecoveryAction(
    incidentId: string,
    command: RecordServiceRecoveryActionCommand,
    requestId?: string,
  ) {
    this.assertNonBlank(command.actionType, "actionType");
    this.assertNonBlank(command.note, "note");
    this.assertNonBlank(command.actor, "actor");
    if (!SERVICE_RECOVERY_ACTION_TYPES.includes(command.actionType as any)) {
      throw new ApiRequestError(
        HttpStatus.BAD_REQUEST,
        "VALIDATION_ERROR",
        "Invalid service recovery action type.",
        { actionType: command.actionType },
      );
    }

    const incident = this.require(incidentId);
    const now = new Date().toISOString();
    const action: ServiceRecoveryActionRecord = {
      actionId: `sra-${randomUUID()}`,
      incidentId,
      actionType: command.actionType,
      note: command.note,
      actor: command.actor,
      createdAt: now,
    };

    const existing = this.recoveryActions.get(incidentId) ?? [];
    this.recoveryActions.set(incidentId, [...existing, action]);

    const updated = this.decorateIncident({
      ...incident,
      serviceRecoveryActions: this.recoveryActions
        .get(incidentId)!
        .map((entry) => ({ ...entry })),
      updatedAt: now,
    });
    this.replace(updated);

    const timelineEntry = this.createTimelineEntry(
      incidentId,
      TIMELINE_ACTIONS.serviceRecoveryAction,
      `Service recovery: ${command.actionType} - ${command.note}`,
      command.actor,
      now,
    );
    this.timelines.set(incidentId, [
      ...(this.timelines.get(incidentId) ?? []),
      timelineEntry,
    ]);

    this.persist(
      { incidents: [updated], timelines: [timelineEntry] },
      "record_service_recovery_action",
    );
    this.recordAudit(
      {
        actorId: command.actor,
        actorType: "ops_user",
        tenantId: null,
        moduleName: "incident",
        actionName: "record_service_recovery_action",
        resourceType: "incident",
        resourceId: incidentId,
        newValuesSummary: {
          actionType: command.actionType,
          note: command.note,
        },
      },
      requestId,
    );

    this.opsDispatchEventsService?.publishIncidentUpdated(updated, requestId);

    return { ...action };
  }

  recordServiceRecoveryActionForCommit(
    incidentId: string,
    command: RecordServiceRecoveryActionCommand,
    requestId?: string,
  ) {
    if (!this.incidentRepository?.isEnabled())
      return this.recordServiceRecoveryAction(incidentId, command, requestId);

    this.assertNonBlank(command.actionType, "actionType");
    this.assertNonBlank(command.note, "note");
    this.assertNonBlank(command.actor, "actor");
    if (!SERVICE_RECOVERY_ACTION_TYPES.includes(command.actionType as any)) {
      throw new ApiRequestError(
        HttpStatus.BAD_REQUEST,
        "VALIDATION_ERROR",
        "Invalid service recovery action type.",
        { actionType: command.actionType },
      );
    }

    return this.incidentRepository.commitLifecycle(
      incidentId,
      null,
      (current) => {
        if (!current)
          throw new ApiRequestError(
            HttpStatus.NOT_FOUND,
            "NOT_FOUND",
            "Incident not found.",
            { incidentId },
          );
        const now = new Date().toISOString();
        const action: ServiceRecoveryActionRecord = {
          actionId: `sra-${randomUUID()}`,
          incidentId,
          actionType: command.actionType,
          note: command.note,
          actor: command.actor,
          createdAt: now,
        };
        // The locked canonical row owns prior actions and all other incident
        // fields. decorateIncident would prefer this replica's older action map.
        const updated = this.cloneIncident({
          ...current,
          serviceRecoveryActions: [...current.serviceRecoveryActions, action],
          updatedAt: now,
        });
        const timelineEntry = this.createTimelineEntry(
          incidentId,
          TIMELINE_ACTIONS.serviceRecoveryAction,
          `Service recovery: ${command.actionType} - ${command.note}`,
          command.actor,
          now,
        );
        return {
          changes: { incidents: [updated], timelines: [timelineEntry] },
          publish: (actual?: IncidentRecord) => {
            const committed = this.discoverPersistedIncident(
              actual ?? updated,
              null,
            );
            this.recoveryActions.set(
              incidentId,
              committed.serviceRecoveryActions.map((entry) => ({ ...entry })),
            );
            this.replace(committed);
            this.timelines.set(incidentId, [
              ...(this.timelines.get(incidentId) ?? []),
              timelineEntry,
            ]);
            this.recordAudit(
              {
                actorId: command.actor,
                actorType: "ops_user",
                tenantId: null,
                moduleName: "incident",
                actionName: "record_service_recovery_action",
                resourceType: "incident",
                resourceId: incidentId,
                newValuesSummary: {
                  actionType: command.actionType,
                  note: command.note,
                },
              },
              requestId,
            );
            this.opsDispatchEventsService?.publishIncidentUpdated(
              committed,
              requestId,
            );
            return { ...action };
          },
        };
      },
    );
  }

  extendMatchingSuppression(
    incidentId: string,
    command: ExtendDriverMatchingSuppressionCommand,
    identity: BootstrapRequestIdentity | null = null,
    requestId?: string,
  ) {
    const plan = this.planSuppressionExtension(
      incidentId,
      command,
      identity,
      requestId,
    );
    this.persist(plan.changes, "extend_matching_suppression");
    return plan.publish();
  }

  extendMatchingSuppressionForCommit(
    incidentId: string,
    command: ExtendDriverMatchingSuppressionCommand,
    identity: BootstrapRequestIdentity | null = null,
    requestId?: string,
  ) {
    if (!this.incidentRepository?.isEnabled())
      return this.extendMatchingSuppression(
        incidentId,
        command,
        identity,
        requestId,
      );
    return this.incidentRepository.commitLifecycle(
      incidentId,
      null,
      (current) => {
        if (!current)
          throw new ApiRequestError(
            HttpStatus.NOT_FOUND,
            "NOT_FOUND",
            "Incident not found.",
            { incidentId },
          );
        return this.planSuppressionExtension(
          incidentId,
          command,
          identity,
          requestId,
          current,
        );
      },
    );
  }

  private planSuppressionExtension(
    incidentId: string,
    command: ExtendDriverMatchingSuppressionCommand,
    identity: BootstrapRequestIdentity | null = null,
    requestId?: string,
    current?: IncidentRecord,
  ) {
    this.requireOpsManager(identity);
    this.assertNonBlank(command.reason, "reason");

    const incident = current ?? this.require(incidentId);
    const activePersisted = this.resolvePersistedSuppression(incident, {
      preferIncident: Boolean(current),
    });
    if (
      !incident.relatedDriverId ||
      !activePersisted ||
      !isPersistedSuppressionActive(activePersisted)
    ) {
      throw new ApiRequestError(
        HttpStatus.CONFLICT,
        "MATCHING_SUPPRESSION_NOT_ACTIVE",
        "This incident does not have an active driver matching suppression.",
        { incidentId },
      );
    }

    const nextExpiry = this.resolveSuppressionExpiry(activePersisted, command);
    const now = new Date().toISOString();
    const extendAuditId = randomUUID();
    const updatedPersisted: PersistedDriverMatchingSuppression = {
      ...activePersisted,
      expiresAt: nextExpiry,
      updatedAt: now,
      auditId: extendAuditId,
    };
    const updatedPublic = mapPersistedSuppressionToPublic(updatedPersisted, {
      audience: "ops",
      canExtend: true,
    });

    const updated = this.decorateIncident(
      {
        ...incident,
        matchingSuppression: updatedPublic,
        updatedAt: now,
      },
      identity,
      updatedPersisted,
    );

    const timelineEntry = this.createTimelineEntry(
      incidentId,
      TIMELINE_ACTIONS.suppressionExtended,
      `Driver matching suppression extended until ${nextExpiry}: ${command.reason}`,
      this.resolveActorId(identity, "ops_manager"),
      now,
    );
    const changes = {
      incidents: [updated],
      timelines: [timelineEntry],
      suppressions: [
        {
          incidentId,
          driverId: incident.relatedDriverId,
          updatedAt: now,
          suppression: updatedPersisted,
        },
      ],
    };
    return {
      changes,
      publish: (actual?: IncidentRecord) => {
        const committed = actual ?? updated;
        this.suppressions.set(incidentId, { ...updatedPersisted });
        this.incidents = [
          committed,
          ...this.incidents.filter((entry) => entry.incidentId !== incidentId),
        ];
        this.timelines.set(incidentId, [
          ...(this.timelines.get(incidentId) ?? []),
          timelineEntry,
        ]);
        const auditLog = this.recordAudit(
          {
            actorId: identity?.actorId ?? null,
            actorType: this.resolveAuditActorType(identity, "ops_user"),
            tenantId: identity?.tenantId ?? null,
            moduleName: "incident",
            actionName: "extend_matching_suppression",
            resourceType: "incident",
            resourceId: incidentId,
            newValuesSummary: {
              expiresAt: nextExpiry,
              reason: command.reason,
            },
          },
          requestId,
          extendAuditId,
        );
        const persistedWithAudit: PersistedDriverMatchingSuppression = {
          ...updatedPersisted,
          auditId: auditLog.auditId,
        };
        this.suppressions.set(incidentId, persistedWithAudit);
        const committedWithAudit: IncidentRecord = committed.matchingSuppression
          ? {
              ...committed,
              matchingSuppression: {
                ...committed.matchingSuppression,
                auditId: auditLog.auditId,
              },
            }
          : committed;
        const actionReceipt: ActionReceipt = {
          ...toActionReceipt({
            auditLog,
            ...(requestId ? { actionId: requestId } : {}),
            message: `Matching suppression extended until ${nextExpiry}.`,
          }),
          requestId: auditLog.requestId,
          actorId: auditLog.actorId,
          actorType: auditLog.actorType,
          tenantId: auditLog.tenantId,
          actionName: "extend_matching_suppression",
          createdAt: auditLog.createdAt,
        };

        this.opsDispatchEventsService?.publishIncidentUpdated(
          committedWithAudit,
          requestId,
        );

        return this.cloneIncident({ ...committedWithAudit, actionReceipt });
      },
    };
  }

  getServiceRecoveryActions(incidentId: string) {
    this.require(incidentId);
    return (this.recoveryActions.get(incidentId) ?? []).map((action) => ({
      ...action,
    }));
  }

  getServiceRecoveryActionsForReadback(incidentId: string) {
    if (!this.incidentRepository?.isEnabled())
      return this.getServiceRecoveryActions(incidentId);
    return Promise.resolve(this.getIncidentForReadback(incidentId)).then(
      (incident) =>
        incident.serviceRecoveryActions.map((action) => ({ ...action })),
    );
  }

  allocateIncidentId() {
    return this.nextIncidentId();
  }

  registerPersistedIncident(
    incident: IncidentRecord,
    timelineEntries: readonly IncidentTimelineEntry[],
    identity: BootstrapRequestIdentity | null = null,
  ) {
    const persisted = this.extractPersistedSuppressionFromIncident(incident);
    if (persisted) {
      this.suppressions.set(incident.incidentId, persisted);
    }

    const decorated = this.decorateIncident(
      this.cloneIncident(incident),
      identity,
    );
    const existing = this.incidents.some(
      (candidate) => candidate.incidentId === decorated.incidentId,
    );
    if (existing) {
      this.replace(decorated);
    } else {
      this.incidents = [decorated, ...this.incidents];
    }

    if (timelineEntries.length > 0) {
      const merged = [
        ...(this.timelines.get(decorated.incidentId) ?? []),
        ...timelineEntries.map((entry) => ({ ...entry })),
      ];
      const byEntryId = new Map<string, IncidentTimelineEntry>();
      for (const entry of merged) {
        byEntryId.set(entry.entryId, entry);
      }
      this.timelines.set(decorated.incidentId, [...byEntryId.values()]);
    }

    this.incidentSequence = Math.max(
      this.incidentSequence,
      this.deriveNextSequence([decorated]),
    );

    if (existing) {
      this.opsDispatchEventsService?.publishIncidentUpdated(decorated);
    } else {
      this.opsDispatchEventsService?.publishIncidentCreated(decorated);
    }

    return this.cloneIncident(decorated);
  }

  listDriverMatchingSuppressions(
    driverId: string,
    audience: "driver" | "ops" = "driver",
    identity: BootstrapRequestIdentity | null = null,
  ): DriverMatchingSuppression[] {
    const normalizedDriverId = driverId.trim();
    if (!normalizedDriverId) return [];
    const canExtend =
      audience === "ops" && this.hasRole(identity, "ops_manager");
    const items: DriverMatchingSuppression[] = [];
    for (const persisted of this.suppressions.values()) {
      if (persisted.driverId !== normalizedDriverId) continue;
      items.push(
        mapPersistedSuppressionToPublic(persisted, {
          audience,
          canExtend,
        }),
      );
    }
    return items;
  }

  private hydrateSuppressions(
    suppressions: readonly PersistedDriverMatchingSuppression[],
  ) {
    for (const suppression of suppressions) {
      if (!suppression.sourceKey) {
        continue;
      }
      this.suppressions.set(suppression.sourceKey, { ...suppression });
    }
    this.incidents = this.incidents.map((incident) =>
      this.decorateIncident(incident),
    );
  }

  private require(incidentId: string) {
    const incident = this.incidents.find(
      (candidate) => candidate.incidentId === incidentId,
    );
    if (!incident) {
      throw new ApiRequestError(
        HttpStatus.NOT_FOUND,
        "NOT_FOUND",
        "Incident not found.",
        { incidentId },
      );
    }
    return incident;
  }

  private replace(updated: IncidentRecord) {
    this.incidents = this.incidents.map((incident) =>
      incident.incidentId === updated.incidentId ? updated : incident,
    );
  }

  private nextIncidentId() {
    const seq = this.incidentSequence++;
    return `INC-${String(seq).padStart(6, "0")}`;
  }

  private deriveNextSequence(incidents: readonly IncidentRecord[]) {
    const maxSeq = incidents.reduce((max, incident) => {
      const num = Number.parseInt(incident.incidentId.replace("INC-", ""), 10);
      return Number.isInteger(num) ? Math.max(max, num) : max;
    }, 0);
    return maxSeq + 1;
  }

  private buildTimelineMap(entries: readonly IncidentTimelineEntry[]) {
    const map = new Map<string, IncidentTimelineEntry[]>();
    for (const entry of entries) {
      const existing = map.get(entry.incidentId) ?? [];
      map.set(entry.incidentId, [...existing, { ...entry }]);
    }
    return map;
  }

  private buildRecoveryActionMap(incidents: readonly IncidentRecord[]) {
    const map = new Map<string, ServiceRecoveryActionRecord[]>();
    for (const incident of incidents) {
      if (incident.serviceRecoveryActions.length > 0) {
        map.set(
          incident.incidentId,
          incident.serviceRecoveryActions.map((action) => ({ ...action })),
        );
      }
    }
    return map;
  }

  private createTimelineEntry(
    incidentId: string,
    action: string,
    note: string,
    actor: string,
    createdAt = new Date().toISOString(),
  ): IncidentTimelineEntry {
    return {
      entryId: `inc-timeline-${randomUUID()}`,
      incidentId,
      action,
      note,
      actor,
      createdAt,
    };
  }

  private cloneIncident(incident: IncidentRecord): IncidentRecord {
    return {
      ...incident,
      serviceRecoveryActions: incident.serviceRecoveryActions.map((action) => ({
        ...action,
      })),
      matchingSuppression: incident.matchingSuppression
        ? {
            ...incident.matchingSuppression,
            ...(incident.matchingSuppression.releaseAction
              ? {
                  releaseAction: {
                    ...incident.matchingSuppression.releaseAction,
                  },
                }
              : {}),
          }
        : null,
      ...(incident.opsInstructions
        ? {
            opsInstructions: incident.opsInstructions.map((instruction) => ({
              ...instruction,
              availableActions: instruction.availableActions.map((action) => ({
                ...action,
              })),
            })),
          }
        : {}),
      ...(incident.actionReceipt
        ? { actionReceipt: { ...incident.actionReceipt } }
        : {}),
      ...(incident.availableActions
        ? {
            availableActions: incident.availableActions.map((action) => ({
              ...action,
            })),
          }
        : {}),
    };
  }

  private extractPersistedSuppressionFromIncident(
    incident: IncidentRecord,
  ): PersistedDriverMatchingSuppression | null {
    if (!incident.matchingSuppression || !incident.relatedDriverId) {
      return null;
    }
    return parsePersistedSuppressionRow({
      source_incident_id: incident.incidentId,
      driver_id: incident.relatedDriverId,
      record: incident.matchingSuppression,
    });
  }

  private resolvePersistedSuppression(
    incident: IncidentRecord,
    options?: { preferIncident?: boolean },
  ): PersistedDriverMatchingSuppression | null {
    if (options?.preferIncident) {
      return this.extractPersistedSuppressionFromIncident(incident);
    }
    return (
      this.suppressions.get(incident.incidentId) ??
      this.extractPersistedSuppressionFromIncident(incident)
    );
  }

  private deriveOpsInstructionsForIncident(
    incident: IncidentRecord,
    suppression: DriverMatchingSuppression | null,
    nowIso: string = incident.updatedAt,
  ): DriverOpsInstruction[] {
    if (!incident.relatedDriverId || !suppression) {
      return [];
    }
    return deriveDriverOpsInstructions({
      driverId: incident.relatedDriverId,
      suppressions: [suppression],
      audience: "ops",
      nowIso,
    });
  }

  private decorateIncident(
    incident: IncidentRecord,
    identity: BootstrapRequestIdentity | null = null,
    persistedSuppressionOverride?: PersistedDriverMatchingSuppression | null,
  ): IncidentRecord {
    const recoveryActions =
      this.recoveryActions.get(incident.incidentId)?.map((action) => ({
        ...action,
      })) ?? incident.serviceRecoveryActions.map((action) => ({ ...action }));
    const suppression = this.resolveSuppression(
      incident,
      identity,
      persistedSuppressionOverride,
    );
    const opsInstructions = this.deriveOpsInstructionsForIncident(
      incident,
      suppression,
    );
    const restIncident: IncidentRecord = { ...incident };
    delete restIncident.opsInstructions;
    delete restIncident.availableActions;
    return {
      ...restIncident,
      serviceRecoveryActions: recoveryActions,
      matchingSuppression: suppression,
      ...(opsInstructions.length > 0 ? { opsInstructions } : {}),
      ...(() => {
        const availableActions = this.buildAvailableActions(
          suppression,
          identity,
        );
        return availableActions.length > 0 ? { availableActions } : {};
      })(),
    };
  }

  private resolveSuppression(
    incident: IncidentRecord,
    identity: BootstrapRequestIdentity | null = null,
    persistedSuppressionOverride?: PersistedDriverMatchingSuppression | null,
  ): DriverMatchingSuppression | null {
    const persisted =
      persistedSuppressionOverride !== undefined
        ? persistedSuppressionOverride
        : this.resolvePersistedSuppression(incident);
    if (!persisted) {
      return null;
    }
    return mapPersistedSuppressionToPublic(persisted, {
      audience: "ops",
      canExtend: this.hasRole(identity, "ops_manager"),
    });
  }

  private buildAvailableActions(
    suppression: DriverMatchingSuppression | null,
    identity: BootstrapRequestIdentity | null,
  ): ResourceActionDescriptor[] {
    if (!suppression || suppression.status !== "active") {
      return [];
    }

    const isOpsManager = this.hasRole(identity, "ops_manager");
    return [
      {
        action: "extend_matching_suppression",
        enabled: isOpsManager,
        requiresReason: true,
        riskLevel: "high",
        ...(isOpsManager ? {} : { disabledReasonCode: "ops_manager_required" }),
      },
    ];
  }

  private maybeActivateSuppression(
    incident: IncidentRecord,
    nowIso: string,
    identity: BootstrapRequestIdentity | null = null,
    auditId?: string,
  ): PersistSuppressionRecord | null {
    if (!incident.relatedDriverId) {
      return null;
    }

    const expiresAt = new Date(
      new Date(nowIso).getTime() + DRIVER_MATCHING_SUPPRESSION_DEFAULT_TTL_MS,
    ).toISOString();
    const persisted: PersistedDriverMatchingSuppression = {
      sourceKey: incident.incidentId,
      driverId: incident.relatedDriverId,
      active: true,
      reasonCode: "incident",
      expiresAt,
      liftedAt: null,
      updatedAt: nowIso,
      createdAt: nowIso,
      createdByActorId: this.resolveActorId(identity, incident.reportedBy),
      ...(auditId ? { auditId } : {}),
      reasonMessage: `Matching suppressed due to incident ${incident.incidentId}.`,
    };
    incident.matchingSuppression = mapPersistedSuppressionToPublic(persisted, {
      audience: "ops",
      canExtend: this.hasRole(identity, "ops_manager"),
    });
    return {
      incidentId: incident.incidentId,
      driverId: incident.relatedDriverId,
      updatedAt: nowIso,
      suppression: persisted,
    };
  }

  private liftSuppression(
    incident: IncidentRecord,
    nowIso: string,
    currentPersisted: PersistedDriverMatchingSuppression | null = null,
    identity: BootstrapRequestIdentity | null = null,
    auditId?: string,
  ): PersistSuppressionRecord | null {
    if (!incident.relatedDriverId) {
      return null;
    }
    const base = currentPersisted ?? this.resolvePersistedSuppression(incident);
    if (!base) {
      return null;
    }
    const persisted: PersistedDriverMatchingSuppression = {
      ...base,
      active: false,
      liftedAt: nowIso,
      updatedAt: nowIso,
      ...(auditId ? { auditId } : {}),
    };
    incident.matchingSuppression = mapPersistedSuppressionToPublic(persisted, {
      audience: "ops",
      canExtend: this.hasRole(identity, "ops_manager"),
    });
    return {
      incidentId: incident.incidentId,
      driverId: incident.relatedDriverId,
      updatedAt: nowIso,
      suppression: persisted,
    };
  }

  private resolveSuppressionExpiry(
    suppression: Pick<PersistedDriverMatchingSuppression, "expiresAt">,
    command: ExtendDriverMatchingSuppressionCommand,
  ) {
    if (command.expiresAt) {
      const timestamp = Date.parse(command.expiresAt);
      if (Number.isNaN(timestamp)) {
        throw new ApiRequestError(
          HttpStatus.BAD_REQUEST,
          "VALIDATION_ERROR",
          "expiresAt must be a valid ISO timestamp.",
          { expiresAt: command.expiresAt },
        );
      }
      if (timestamp <= Date.now()) {
        throw new ApiRequestError(
          HttpStatus.BAD_REQUEST,
          "VALIDATION_ERROR",
          "expiresAt must be in the future.",
          { expiresAt: command.expiresAt },
        );
      }
      return new Date(timestamp).toISOString();
    }

    if (
      command.extendByHours === undefined ||
      !Number.isFinite(command.extendByHours) ||
      command.extendByHours <= 0
    ) {
      throw new ApiRequestError(
        HttpStatus.BAD_REQUEST,
        "VALIDATION_ERROR",
        "extendByHours must be a positive number when expiresAt is not provided.",
        { extendByHours: command.extendByHours },
      );
    }

    const base = Date.parse(suppression.expiresAt);
    return new Date(
      base + command.extendByHours * 60 * 60 * 1000,
    ).toISOString();
  }

  private requireOpsManager(identity: BootstrapRequestIdentity | null) {
    if (this.hasRole(identity, "ops_manager")) {
      return;
    }
    throw new ApiRequestError(
      HttpStatus.FORBIDDEN,
      "OPS_MANAGER_REQUIRED",
      "Only ops_manager can extend driver matching suppression.",
    );
  }

  private hasRole(
    identity: BootstrapRequestIdentity | null,
    role: string,
  ): boolean {
    return identity?.roles?.includes(role) ?? false;
  }

  private resolveActorId(
    identity: BootstrapRequestIdentity | null,
    fallback: string,
  ) {
    return identity?.actorId ?? fallback;
  }

  private resolveAuditActorType(
    identity: BootstrapRequestIdentity | null,
    fallback: AuditLogRecord["actorType"],
  ): AuditLogRecord["actorType"] {
    switch (identity?.actorType) {
      case "system":
      case "platform_admin":
      case "tenant_admin":
      case "ops_user":
      case "partner_api_key":
      case "partner_user":
        return identity.actorType;
      default:
        return fallback;
    }
  }

  private persist(
    changes: {
      incidents?: readonly IncidentRecord[];
      timelines?: readonly IncidentTimelineEntry[];
      suppressions?: readonly PersistSuppressionRecord[];
    },
    context: string,
    options?: PersistIncidentOptions,
  ) {
    if (!this.incidentRepository) return;
    void this.incidentRepository
      .persistChanges(
        {
          ...(changes.incidents
            ? {
                incidents: changes.incidents.map((incident) =>
                  this.cloneIncident(incident),
                ),
              }
            : {}),
          ...(changes.timelines
            ? {
                timelines: changes.timelines.map((entry) => ({ ...entry })),
              }
            : {}),
          ...(changes.suppressions
            ? {
                suppressions: changes.suppressions.map((entry) => ({
                  ...entry,
                  suppression: { ...entry.suppression },
                })),
              }
            : {}),
        },
        options,
      )
      .catch((error: unknown) => {
        this.incidentRepository!.reportPersistenceFailure(error, context);
      });
  }

  private recordAudit(
    input: Omit<AuditLogRecord, "auditId" | "createdAt" | "requestId">,
    requestId?: string,
    auditId?: string,
  ): AuditLogRecord {
    const log = {
      ...input,
      ...(auditId ? { auditId } : {}),
    };
    if (requestId) {
      (log as { requestId?: string }).requestId = requestId;
    }
    const recorded = this.auditNotificationService.recordAuditLog(log);
    if (recorded) {
      return recorded;
    }
    return {
      ...input,
      auditId: auditId ?? randomUUID(),
      requestId: requestId ?? randomUUID(),
      createdAt: new Date().toISOString(),
    };
  }

  private assertValidCategory(
    category: string,
  ): asserts category is IncidentRecord["category"] {
    if (!INCIDENT_CATEGORY_VALUES.includes(category as any)) {
      throw new ApiRequestError(
        HttpStatus.BAD_REQUEST,
        "VALIDATION_ERROR",
        "Invalid incident category.",
        { category },
      );
    }
  }

  private assertValidSeverity(
    severity: string,
  ): asserts severity is IncidentRecord["severity"] {
    if (!INCIDENT_SEVERITY_VALUES.includes(severity as any)) {
      throw new ApiRequestError(
        HttpStatus.BAD_REQUEST,
        "VALIDATION_ERROR",
        "Invalid incident severity.",
        { severity },
      );
    }
  }

  private assertValidStatus(status: string): asserts status is IncidentStatus {
    if (!INCIDENT_STATUS_VALUES.includes(status as any)) {
      throw new ApiRequestError(
        HttpStatus.BAD_REQUEST,
        "VALIDATION_ERROR",
        "Invalid incident status.",
        { status },
      );
    }
  }

  private assertNonBlank(value: string, fieldName: string) {
    if (!value.trim()) {
      throw new ApiRequestError(
        HttpStatus.BAD_REQUEST,
        "VALIDATION_ERROR",
        `${fieldName} is required.`,
        { field: fieldName },
      );
    }
  }
}
