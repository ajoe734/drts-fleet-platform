import type {
  VoiceLocationClueUpdate,
  VoiceLocationClues,
  VoiceLocationOperationalStatus,
  VoiceLocationResolutionState,
} from "@drts/contracts";
import type { VoiceLocationTaskSnapshot } from "../voice-booking/voice-customer-service-ports";
import type {
  ConversationalLocationStore,
  ConversationalLocationTaskState,
} from "./voice-location.service";

export class InMemoryVoiceLocationRevisionRepository
  implements ConversationalLocationStore
{
  private readonly tasks = new Map<string, ConversationalLocationTaskState>();
  readonly invalidatedProposals: Array<{
    voiceSessionId: string;
    taskRef: string;
  }> = [];

  async findLocationTaskByRef(
    locationTaskRef: string,
  ): Promise<ConversationalLocationTaskState | null> {
    const found = this.tasks.get(locationTaskRef);
    return found ? structuredClone(found) : null;
  }

  async upsertLocationTask(
    input: Parameters<ConversationalLocationStore["upsertLocationTask"]>[0],
  ): Promise<ConversationalLocationTaskState | null> {
    const existing = this.tasks.get(input.locationTaskRef);
    if (existing) {
      if (existing.voiceSessionId !== input.voiceSessionId) {
        return null;
      }
      if (
        input.expectedVersion !== undefined &&
        existing.resolutionVersion !== input.expectedVersion
      ) {
        return null;
      }
    } else if (input.expectedVersion !== undefined) {
      return null;
    }

    const next: ConversationalLocationTaskState = {
      locationTaskRef: input.locationTaskRef,
      voiceSessionId: input.voiceSessionId,
      taskRef: input.taskRef,
      field: input.field,
      resolutionVersion: existing ? existing.resolutionVersion + 1 : 1,
      resolutionState: input.resolutionState as VoiceLocationResolutionState,
      currentClues: structuredClone(input.currentClues),
      rejectedCandidateRefs: [...input.rejectedCandidateRefs],
      candidates: structuredClone(input.candidates),
      selectedCandidateRef: input.selectedCandidateRef,
      locationRef: input.locationRef,
      locationKind: input.locationKind,
      resolvedLocation: input.resolvedLocation
        ? structuredClone(input.resolvedLocation)
        : null,
      pickupPlan: input.pickupPlan ? structuredClone(input.pickupPlan) : null,
      operationalStatus:
        input.operationalStatus as VoiceLocationOperationalStatus,
      expiresAt: input.expiresAt,
    };
    this.tasks.set(input.locationTaskRef, next);
    return structuredClone(next);
  }

  async invalidateProposalsForTask(
    voiceSessionId: string,
    taskRef: string,
  ): Promise<void> {
    this.invalidatedProposals.push({ voiceSessionId, taskRef });
  }

  async findVerifiedLocationSnapshot(
    voiceSessionId: string,
    locationRef: string,
    nowMs = Date.now(),
  ): Promise<VoiceLocationTaskSnapshot | null> {
    for (const task of this.tasks.values()) {
      if (
        task.voiceSessionId !== voiceSessionId ||
        task.locationRef !== locationRef
      ) {
        continue;
      }
      if (
        !task.expiresAt ||
        !Number.isFinite(Date.parse(task.expiresAt)) ||
        Date.parse(task.expiresAt) <= nowMs
      ) {
        return null;
      }
      if (
        task.resolutionState !== "resolved" &&
        task.resolutionState !== "operationally_validated"
      ) {
        return null;
      }
      const clues: Record<string, unknown> = {};
      for (const item of task.currentClues) {
        clues[item.field] = item.value;
      }
      const appliedUpdates: VoiceLocationClueUpdate[] = task.currentClues.map(
        (c) =>
          ({
            op: "set",
            field: c.field as keyof VoiceLocationClues,
            value: c.value,
          }) as VoiceLocationClueUpdate,
      );
      return {
        locationRef,
        taskRef: task.taskRef,
        locationTaskRef: task.locationTaskRef,
        field: task.field,
        resolutionVersion: task.resolutionVersion,
        resolutionState: task.resolutionState,
        operationalStatus: task.operationalStatus,
        clues: clues as VoiceLocationClues,
        appliedUpdates,
        expiresAt: task.expiresAt,
      };
    }
    return null;
  }
}
