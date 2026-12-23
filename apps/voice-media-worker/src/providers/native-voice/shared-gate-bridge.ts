import {
  buildProviderToolCatalog,
  voiceAgentToolCallSchema,
  type VoiceAgentToolCall,
  type VoiceDialogueOutput,
  type VoiceVerificationMethod,
} from "@drts/contracts";
import type {
  RealtimeToolDefinition,
  RealtimeFunctionCallArgumentsDoneEvent,
  NativeVoiceTruncationRecord,
} from "./types";
import type { VoiceMediaOutputFence } from "../../media/output-fence";
import type { VoiceConfirmationController } from "../../dialogue/confirmation/confirmation-controller";

/**
 * Single authoritative 19-tool realtime catalog projected from `@drts/contracts`
 * (`VOICE_AGENT_TOOL_REGISTRY`). Replaces the legacy 5-tool `DRTS_REALTIME_TOOLS`.
 * `options.availableVerificationMethods`, when supplied, narrows
 * `begin_identity_verification`'s advertised `method` enum (or removes the
 * tool entirely when empty) to whatever a live apps/api capability check
 * currently reports deliverable -- see `buildProviderToolCatalog`'s own doc.
 * Omitted keeps today's static enum, unchanged.
 */
export function getRealtimeVoiceTools(options?: {
  readonly availableVerificationMethods?: readonly VoiceVerificationMethod[];
}): RealtimeToolDefinition[] {
  return buildProviderToolCatalog(options).map((entry) => ({
    type: "function",
    name: entry.name,
    description: entry.description,
    parameters: entry.parameters,
  }));
}

/**
 * Validates and maps a Realtime function call event into a canonical
 * `VoiceAgentToolCall`. Fails closed if the tool name is unknown or args fail
 * strict Zod parsing.
 */
export function parseRealtimeFunctionCall(
  event: RealtimeFunctionCallArgumentsDoneEvent,
): VoiceAgentToolCall {
  let parsedArgs: unknown;
  try {
    parsedArgs = JSON.parse(event.arguments || "{}");
  } catch {
    throw new Error(
      `Invalid JSON in Realtime function call arguments: ${event.arguments}`,
    );
  }

  const parsed = voiceAgentToolCallSchema.safeParse({
    name: event.name,
    args: parsedArgs,
  });

  if (!parsed.success) {
    throw new Error(
      `Realtime function call violates 19-tool schema: ${parsed.error.message}`,
    );
  }

  return parsed.data;
}

/**
 * Enforces cancellation and timing fence on caller barge-in without disarming
 * an already-completed readback that is waiting for the caller's spoken answer.
 */
export class RealtimeSharedGateBridge {
  private truncationHistory: NativeVoiceTruncationRecord[] = [];

  constructor(
    private readonly fence?: VoiceMediaOutputFence,
    private readonly confirmationController?: VoiceConfirmationController,
  ) {}

  async handleBargeIn(
    itemId: string,
    audioEndMs: number,
  ): Promise<NativeVoiceTruncationRecord> {
    const record: NativeVoiceTruncationRecord = {
      itemId,
      audioEndMs,
      truncatedAt: new Date().toISOString(),
      reason: "caller_barge_in",
    };
    this.truncationHistory.push(record);

    // 1. Always clear unplayed outbound audio frames synchronously.
    if (this.fence) {
      this.fence.localClear();
    }

    // 2. Interrupt readback ONLY while readback is still playing; if playback has
    // already completed and we are awaiting the caller's spoken answer, caller
    // speech onset IS the answer (do NOT disarm confirmation!).
    if (
      this.confirmationController &&
      !this.confirmationController.isAwaitingAnswer()
    ) {
      await this.confirmationController.interrupt("unknown_input");
    }

    return record;
  }

  validateNoBypassedMutations(output: VoiceDialogueOutput): void {
    for (const tool of output.tools) {
      if (
        (tool.name as string) === "create_booking_receipt" ||
        (tool.name as string) === "create_order"
      ) {
        throw new Error(
          "Direct booking mutation tool forbidden; must pass through prepare -> present_confirmation -> respond_to_confirmation.",
        );
      }
    }
  }

  getTruncationHistory(): readonly NativeVoiceTruncationRecord[] {
    return this.truncationHistory;
  }
}
