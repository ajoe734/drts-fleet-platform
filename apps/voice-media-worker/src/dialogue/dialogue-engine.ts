import {
  VOICE_AGENT_TOOL_REGISTRY,
  type VoiceDialogueOutput,
} from "@drts/contracts";
import { VoiceDialogueState } from "./dialogue-state";
import { guardSpokenReply, heardFromSlots } from "./reply-guard";
import {
  runVoiceDialogue,
  type VoiceDialogueProvider,
  type VoiceDialogueRequest,
} from "./voice-dialogue-provider";

export interface VoiceDialogueTurnPorts {
  /** Must CAS against the admitted session revision and input/lease epochs.
   * Failure blocks every tool and playback. Supplied by session coordinator.
   * Honor request.signal/deadline at commit; a cancelled wait does not prove
   * rollback. Reconcile ambiguous commits against the authoritative revision. */
  persist(
    state: VoiceDialogueState,
    request: VoiceDialogueRequest,
  ): Promise<void>;
  /** Native input may resolve selected read-only candidates under the same
   * input fence before committing a complete durable snapshot. */
  persistNativeDraft?(
    state: VoiceDialogueState,
    request: VoiceDialogueRequest,
    proposal: VoiceDialogueOutput,
  ): Promise<void>;
  /** Uses one authenticated VoiceToolGatewayService for this admitted turn.
   * `request` (Codex reopen round 5/6, R6) is the same per-stage bounded
   * request `persist` above receives: its `signal` is already aborted the
   * moment this turn is superseded (barge-in, release, a newer final, a
   * media-authority epoch advance, or its own deadline) and its
   * `inputEpoch` is the immutable epoch admitted when this turn's final
   * transcript arrived -- an implementation must honor `signal` at every
   * awaited external call it makes (never start one once already aborted)
   * and must submit `request.inputEpoch`, never a mutable later value, so a
   * stale proposal can never be re-labeled under a newer epoch. */
  execute(
    output: VoiceDialogueOutput,
    request: VoiceDialogueRequest,
  ): Promise<unknown[]>;
  executePreModelHandoff?(
    output: VoiceDialogueOutput,
    request: VoiceDialogueRequest,
  ): Promise<unknown[]>;
  nativePassengerNarration?: { previousPolicyUnavailable: boolean };
}

/** Model text is never a booking receipt or confirmation: only the trusted
 * coordinator's verified snapshot templates read back a booking (SD §6.2).
 * CALLCENTER-AI-ASSIST-20261111 (owner decision 2026-11-11): in ordinary
 * conversation turns the model's own reply is spoken when it passes
 * `guardSpokenReply` (no unverified numbers/addresses, no commitments);
 * otherwise the fixed prompt for the state is used. After tools ran, the
 * caller hears what the tools found (e.g. the address candidates). */
export class VoiceDialogueEngine {
  private running = false;
  constructor(
    private readonly provider: VoiceDialogueProvider,
    private readonly production: boolean,
  ) {}

  async turn(
    request: VoiceDialogueRequest,
    state: VoiceDialogueState,
    currentEpoch: () => number,
    ports: VoiceDialogueTurnPorts,
    currentMediaEpoch?: () => number,
  ) {
    if (this.running) throw new Error("voice_turn_in_progress");
    if (state.handoff)
      return { prompt: "", terminal: "handoff" as const, results: [] };
    this.running = true;
    const decidedHandoff = (): VoiceDialogueState["handoff"] => state.handoff;
    const isStale = () =>
      request.inputEpoch !== currentEpoch() ||
      (currentMediaEpoch !== undefined &&
        request.mediaEpoch !== currentMediaEpoch());
    try {
      const remaining = request.deadline - Date.now();
      if (!Number.isFinite(remaining) || remaining <= 0 || remaining > 30_000)
        throw new Error("voice_deadline_invalid");
      const assertCurrent = () => {
        request.signal.throwIfAborted();
        if (isStale() || Date.now() >= request.deadline)
          throw new Error("voice_stale_epoch");
      };
      assertCurrent();
      const output = await runVoiceDialogue(
        this.provider,
        request,
        currentEpoch,
        this.production,
        currentMediaEpoch,
      );
      const next = Object.assign(
        new VoiceDialogueState(),
        structuredClone(state),
      );
      next.apply(output, request.turnId);
      await this.boundedStage(request, isStale, (bounded) =>
        ports.persistNativeDraft
          ? ports.persistNativeDraft(next, bounded, output)
          : ports.persist(next, bounded),
      );
      assertCurrent();
      const liveUnresolvedCommit = state.unresolvedCommit;
      Object.assign(state, next);
      state.unresolvedCommit = liveUnresolvedCommit;
      const executable = withHandoffRequest(output, decidedHandoff());
      const results = executable.tools.length
        ? await this.boundedStage(request, isStale, (bounded) =>
            ports.execute(executable, bounded),
          )
        : [];
      assertCurrent();
      const prompt = state.handoff
        ? decidedHandoff()?.reason === "urgent_safety"
          ? "如有立即危險，請聯絡當地緊急救援服務。"
          : "好的，現在幫您轉接客服人員，請稍候。"
        : results.length
          ? (toolResultPrompt(output, results) ??
            this.spokenReply(output, request, state))
          : this.spokenReply(output, request, state);
      return {
        prompt,
        terminal: state.handoff ? ("handoff" as const) : output.terminal,
        results,
      };
    } finally {
      this.running = false;
    }
  }

  /** Only the race winner can resume the turn; late settlement cannot publish
   * state, invoke the next stage, or release a newer turn's running guard. */
  private async boundedStage<T>(
    request: VoiceDialogueRequest,
    isStale: () => boolean,
    operation: (bounded: VoiceDialogueRequest) => Promise<T>,
  ): Promise<T> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let cancel = () => {};
    try {
      const cancelled = new Promise<never>((_, reject) => {
        cancel = () => {
          controller.abort();
          reject(new Error("voice_aborted"));
        };
        request.signal.addEventListener("abort", cancel, { once: true });
        timer = setTimeout(cancel, Math.max(0, request.deadline - Date.now()));
      });
      if (request.signal.aborted || Date.now() >= request.deadline) cancel();
      return await Promise.race([
        cancelled,
        Promise.resolve().then(() => {
          if (controller.signal.aborted) throw new Error("voice_aborted");
          if (isStale()) throw new Error("voice_stale_epoch");
          return operation({ ...request, signal: controller.signal });
        }),
      ]);
    } finally {
      clearTimeout(timer);
      request.signal.removeEventListener("abort", cancel);
    }
  }

  private spokenReply(
    output: VoiceDialogueOutput,
    request: VoiceDialogueRequest,
    state: VoiceDialogueState,
  ): string {
    const guarded = guardSpokenReply(output.text, {
      transcript: request.transcript,
      heard: heardFromSlots(state.slots),
      toolFacts: [],
    });
    return guarded.ok
      ? guarded.text
      : this.collectionPrompt(state, output.intent ?? "unknown");
  }

  private collectionPrompt(
    state: VoiceDialogueState,
    intent: NonNullable<VoiceDialogueOutput["intent"]>,
  ): string {
    if (intent === "unknown")
      return "請問您需要叫車、查詢或調整訂單，還是其他協助？";
    if (!state.slots.pickup) return "請說明您的上車地點或附近地標。";
    return "好的，請再告訴我您想處理的行程或服務內容。";
  }
}

export function withHandoffRequest(
  output: VoiceDialogueOutput,
  newHandoff: { reason: string } | null,
): VoiceDialogueOutput {
  if (!newHandoff || output.tools.some((t) => t.name === "request_handoff")) {
    return output;
  }
  void VOICE_AGENT_TOOL_REGISTRY.request_handoff;
  return {
    ...output,
    terminal: "handoff",
    tools: [
      {
        name: "request_handoff",
        args: {
          initiated_by: "assistant_judgment",
          reason_summary: newHandoff.reason || "customer_requested",
          customer_goal: "connect_human_agent",
        },
      },
    ],
  };
}

export function toolResultPrompt(
  output: VoiceDialogueOutput,
  results: readonly unknown[],
): string | null {
  for (let index = 0; index < output.tools.length; index += 1) {
    const tool = output.tools[index]!;
    const result = results[index] as {
      data?: Record<string, unknown>;
      candidates?: Array<{ label?: unknown }>;
    } | null;
    if (tool.name === "resolve_location") {
      const rawCandidates =
        (Array.isArray(result?.data?.candidates)
          ? (result?.data?.candidates as Array<{ label?: unknown }>)
          : result?.candidates) ?? [];
      const labels = rawCandidates
        .map((candidate) =>
          typeof candidate.label === "string" ? candidate.label.trim() : "",
        )
        .filter(Boolean)
        .slice(0, 3);
      if (labels.length === 0) {
        return null;
      }
      if (labels.length === 1) {
        return `請問是「${labels[0]}」嗎？`;
      }
      const options = labels.map((label) => `「${label}」`);
      return `請問是${options.slice(0, -1).join("、")}，還是${options.at(-1)}？`;
    }
    if (tool.name === "get_booking" || tool.name === "list_bookings") {
      const announcement = result?.data?.dispatch_announcement;
      if (typeof announcement === "string" && announcement.trim()) {
        return announcement.trim();
      }
    }
  }
  return null;
}
