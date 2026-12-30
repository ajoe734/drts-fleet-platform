import type {
  VoiceAgentToolCall,
  VoiceToolExecutionResult,
} from "@drts/contracts";

import {
  CLARIFICATION_ESCALATION_THRESHOLD,
  TIMING_MODE_MISMATCH_CLARIFICATION_ACTION,
  TIMING_MODE_MISMATCH_ERROR_MESSAGE,
  TIMING_MODE_MISMATCH_ESCALATION_ACTION,
  TIMING_MODE_MISMATCH_ESCALATION_ERROR_MESSAGE,
} from "./booking-timing-intent";

export type ImmediateBookingQuestionPhase =
  | "idle"
  | "awaiting_audio"
  | "awaiting_caller"
  | "ready";

/** Strictly non-PII guard state. Never includes transcripts, audio, or phone numbers. */
export interface ImmediateBookingQuestionSnapshot {
  readonly phase: ImmediateBookingQuestionPhase;
  readonly clarificationCount: number;
  readonly escalationRequired: boolean;
}

/**
 * Non-transcript booking-timing guard (N1-N4) for main-dialogue sessions that
 * do not request caller input transcription (Gemini Live default).
 *
 * - N1: Without a completed ask cycle, `prepare_booking(on_demand)` returns
 *   `needs_input` (zero proposal, zero execution) asking whether the caller
 *   wants to depart now or schedule a reservation.
 * - N2: Unlocks only after `needs_input` sent -> non-empty model audio played
 *   -> subsequent caller speech onset. Missing any step or retrying back-to-back
 *   stays blocked.
 * - N3: `prepare_booking(scheduled)`, caller rejection/correction of a
 *   confirmation, or disconnect/reconnect clears the ask record so a later
 *   `on_demand` must ask again.
 * - N4: After 3 clarifications separated by model audio in one call, returns
 *   the R4 escalation guidance while continuing to block `on_demand`.
 */
export class ImmediateBookingQuestionGuard {
  private phase: ImmediateBookingQuestionPhase = "idle";
  private clarificationCount = 0;
  private modelSpokeSincePrompt = true;
  private questionGeneration = 0;

  getSnapshot(): ImmediateBookingQuestionSnapshot {
    return {
      phase: this.phase,
      clarificationCount: this.clarificationCount,
      escalationRequired:
        this.clarificationCount >= CLARIFICATION_ESCALATION_THRESHOLD,
    };
  }

  getAwaitingAudioGeneration(): number | null {
    return this.phase === "awaiting_audio" ? this.questionGeneration : null;
  }

  getGeneration(): number {
    return this.questionGeneration;
  }

  checkToolCall(
    call: VoiceAgentToolCall,
    correlationRef: string,
  ): VoiceToolExecutionResult | null {
    if (
      call.name === "respond_to_confirmation" &&
      (call.args.decision === "reject" || call.args.decision === "correct")
    ) {
      this.clearRecord();
      return null;
    }

    if (call.name !== "prepare_booking") return null;

    if (call.args.timing.mode === "scheduled") {
      this.clearRecord();
      return null;
    }

    if (this.phase === "ready") {
      this.clearRecord();
      return null;
    }

    if (this.modelSpokeSincePrompt) {
      this.clarificationCount += 1;
      this.modelSpokeSincePrompt = false;
    }
    this.phase = "awaiting_audio";
    this.questionGeneration += 1;
    const escalated =
      this.clarificationCount >= CLARIFICATION_ESCALATION_THRESHOLD;

    return {
      tool: "prepare_booking",
      outcome: "needs_input",
      error_message: escalated
        ? TIMING_MODE_MISMATCH_ESCALATION_ERROR_MESSAGE
        : TIMING_MODE_MISMATCH_ERROR_MESSAGE,
      retryable: true,
      suggested_next_actions: escalated
        ? ["prepare_booking", "request_handoff"]
        : ["prepare_booking"],
      data: {
        clarification_required: true,
        reason: "timing_mode_mismatch",
        requested_mode: "on_demand",
        clarification_count: this.clarificationCount,
        escalation_recommended: escalated,
        action_required: escalated
          ? TIMING_MODE_MISMATCH_ESCALATION_ACTION
          : TIMING_MODE_MISMATCH_CLARIFICATION_ACTION,
      },
      correlation_ref: correlationRef,
    };
  }

  noteModelAudio(expectedQuestionGeneration?: number): boolean {
    if (expectedQuestionGeneration !== undefined) {
      if (
        this.phase !== "awaiting_audio" ||
        this.questionGeneration !== expectedQuestionGeneration
      ) {
        return false;
      }
      this.modelSpokeSincePrompt = true;
      this.phase = "awaiting_caller";
      return true;
    }
    this.modelSpokeSincePrompt = true;
    if (this.phase === "awaiting_audio") {
      this.phase = "awaiting_caller";
      return true;
    }
    return false;
  }

  noteCallerSpeech(): void {
    if (this.phase === "awaiting_caller") {
      this.phase = "ready";
    }
  }

  /** Clears the ask cycle while keeping the call-wide clarification count (N3/N4).
   * When `throughGeneration` is provided, preserves any newer ask cycle issued
   * after that generation. */
  clearRecord(throughGeneration?: number): void {
    if (
      throughGeneration !== undefined &&
      this.questionGeneration > throughGeneration
    ) {
      return;
    }
    this.phase = "idle";
    this.questionGeneration += 1;
  }

  reset(): void {
    this.phase = "idle";
    this.clarificationCount = 0;
    this.modelSpokeSincePrompt = true;
    this.questionGeneration += 1;
  }
}
