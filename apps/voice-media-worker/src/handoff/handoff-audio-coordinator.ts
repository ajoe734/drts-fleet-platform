import { type PcmFormat } from "../media/audio-codec";
import {
  type VoiceMediaAccess,
  type VoiceMediaOutputFence,
} from "../media/output-fence";

export type VoiceHangupReason =
  | "caller_hangup"
  | "callee_hangup"
  | "transferred"
  | "system_terminated"
  | "provider_failure"
  | "timeout";

export type HandoffIsolationState = "idle" | "pending" | "isolated" | "failed";
export type HandoffBridgeState = "idle" | "pending" | "bridged" | "failed";

export interface HandoffIsolationResult {
  success: boolean;
  status: "isolated" | "pending" | "failed";
  coordinatorAccess: VoiceMediaAccess | null;
  error: string | null;
}

export interface HandoffBridgeResult {
  success: boolean;
  status: "bridged" | "pending" | "failed";
  humanAccess: VoiceMediaAccess | null;
  error: string | null;
}

export interface HandoffDropResult {
  callerStillConnected: boolean;
  redispatchable: boolean;
  reason: VoiceHangupReason;
}

export interface BridgeCallResult {
  accepted: boolean;
  connected?: boolean;
}

/**
 * SD §5.4 / §12.5 Handoff audio coordinator in voice-media-worker.
 *
 * Rules:
 * 1. 移交時先隔離舊 AI 音訊:
 *    - Revokes old AI playback generation, clears sink buffer synchronously.
 *    - If CTI clear fails / returns unknown, retains "pending" rather than claiming audio is isolated.
 * 2. CTI clear/bridge 不確定時保留 pending 而非宣稱已接通:
 *    - When bridging to human agent, if CTI bridge result is pending or uncertain, maintains status "pending".
 *    - Never claims "bridged" / "connected" prematurely.
 * 3. Coordinator streams wait/hold audio under new lease/epoch. Hold audio is cleared before bridging.
 * 4. Detects caller vs agent drops; caller-connected agent drops are redispatchable.
 */
export class HandoffAudioCoordinator {
  private isolationState: HandoffIsolationState = "idle";
  private bridgeState: HandoffBridgeState = "idle";
  private coordinatorAccess: VoiceMediaAccess | null = null;
  private humanAccess: VoiceMediaAccess | null = null;
  private holdAudioPlaying = false;
  private bridgeAttempt: symbol | null = null;

  constructor(
    private readonly fence: VoiceMediaOutputFence,
    private readonly coordinatorPrincipalId: string,
  ) {}

  getIsolationState(): HandoffIsolationState {
    return this.isolationState;
  }

  getBridgeState(): HandoffBridgeState {
    return this.bridgeState;
  }

  isAudioIsolated(): boolean {
    return this.isolationState === "isolated";
  }

  isHoldAudioPlaying(): boolean {
    return this.holdAudioPlaying;
  }

  /**
   * Isolate old AI audio:
   * First clears outbound buffer on sink and aborts synthesis, then transitions owner to coordinator.
   * If CTI sink clear throws or is unknown, maintains status "pending" and does NOT declare isolated!
   */
  isolateAiAudio(aiAccess: VoiceMediaAccess): HandoffIsolationResult {
    const transferred = this.fence.transfer(
      aiAccess,
      "handoff",
      this.coordinatorPrincipalId,
    );

    if (!transferred) {
      // Audio isolation could not be confirmed (e.g. CTI clear threw or returned unknown).
      // Keep state as pending, do NOT declare safe isolation!
      this.isolationState = "pending";
      this.coordinatorAccess = null;
      return {
        success: false,
        status: "pending",
        coordinatorAccess: null,
        error: "cti_clear_uncertain",
      };
    }

    const access = this.fence.issueAccess(this.coordinatorPrincipalId);
    if (!access) {
      this.isolationState = "failed";
      return {
        success: false,
        status: "failed",
        coordinatorAccess: null,
        error: "coordinator_access_denied",
      };
    }

    this.isolationState = "isolated";
    this.bridgeAttempt = null;
    this.coordinatorAccess = Object.freeze(access);
    return {
      success: true,
      status: "isolated",
      coordinatorAccess: access,
      error: null,
    };
  }

  /**
   * Coordinator plays wait/hold audio while waiting in queue.
   */
  playWaitAudio(
    coordinatorAccess: VoiceMediaAccess,
    playbackId: string,
    chunk: Int16Array,
    format: PcmFormat,
  ): boolean {
    if (this.isolationState !== "isolated") {
      return false;
    }
    const written = this.fence.writePcm16(
      coordinatorAccess,
      playbackId,
      chunk,
      format,
    );
    if (written) {
      this.holdAudioPlaying = true;
    }
    return written;
  }

  /**
   * Transfer local audio ownership after the bridge confirms the human leg.
   * A concurrent call or retired coordinator cannot invoke bridgeAction.
   */
  async bridgeToHuman(
    coordinatorAccess: VoiceMediaAccess,
    agentPrincipalId: string,
    bridgeAction: () => Promise<BridgeCallResult>,
  ): Promise<HandoffBridgeResult> {
    if (this.isolationState !== "isolated") {
      return pendingBridge("audio_not_isolated");
    }
    if (!this.hasCoordinatorAccess(coordinatorAccess)) {
      return pendingBridge("coordinator_access_denied");
    }
    if (this.bridgeAttempt) {
      return pendingBridge("bridge_in_progress");
    }

    const attempt = Symbol();
    this.bridgeAttempt = attempt;
    this.bridgeState = "pending";
    try {
      const result = await bridgeAction();
      if (this.bridgeAttempt !== attempt || !this.hasCoordinatorAccess(coordinatorAccess)) {
        return pendingBridge("bridge_attempt_retired");
      }
      if (result.accepted !== true || result.connected !== true) {
        return pendingBridge("bridge_unconfirmed");
      }
      const transferred = this.fence.transfer(coordinatorAccess, "human", agentPrincipalId);
      this.holdAudioPlaying = false;
      if (!transferred) {
        return pendingBridge("human_fence_transfer_failed");
      }

      const humanAccess = this.fence.issueAccess(agentPrincipalId);
      this.bridgeState = "bridged";
      this.humanAccess = humanAccess;
      return { success: true, status: "bridged", humanAccess, error: null };
    } catch (error) {
      return pendingBridge(error instanceof Error ? error.message : "bridge_action_failed");
    } finally {
      if (this.bridgeAttempt === attempt) this.bridgeAttempt = null;
    }
  }

  private hasCoordinatorAccess(access: VoiceMediaAccess): boolean {
    // Two calls under one resource scope can have equal epoch values.
    // Only the local token retained during this call's isolation may bridge.
    if (access !== this.coordinatorAccess) return false;
    const current = this.fence.issueAccess(this.coordinatorPrincipalId);
    return current?.owner === "handoff" && access.owner === current.owner &&
      access.scopeId === current.scopeId && access.principalId === current.principalId &&
      access.outputEpoch === current.outputEpoch && access.generation === current.generation;
  }

  /**
   * Handle drop after bridge or during handoff.
   */
  handleDrop(
    callerStillConnected: boolean,
    reason: VoiceHangupReason,
  ): HandoffDropResult {
    this.bridgeAttempt = null;
    if (!callerStillConnected) {
      this.fence.localClear();
      this.isolationState = "failed";
      this.bridgeState = "failed";
      return {
        callerStillConnected: false,
        redispatchable: false,
        reason,
      };
    }

    // Agent dropped, but caller is still on the line: can be redispatched!
    this.bridgeState = "idle";
    return {
      callerStillConnected: true,
      redispatchable: true,
      reason,
    };
  }
}

function pendingBridge(error: string): HandoffBridgeResult {
  return { success: false, status: "pending", humanAccess: null, error };
}
