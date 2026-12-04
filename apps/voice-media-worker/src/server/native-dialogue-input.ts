import type { VoiceCallTurnCoordinator } from "../dialogue/call-turn-coordinator";
import type { VoiceSessionBindingResolver } from "../dialogue/voice-session-binding";
import type { NativeDialogueInputStarter } from "./native-voice-route";

export function createNativeDialogueInputStarter(
  resolver: VoiceSessionBindingResolver,
  coordinator: Pick<
    VoiceCallTurnCoordinator,
    "attach" | "handle" | "release" | "persistNativeTranscript"
  >,
): NativeDialogueInputStarter {
  return async (sessionId, occurredAt, signal) => {
    // This route attaches on the admitted inbound PBX leg (media epoch 0).
    // Ownership/epoch changes must re-enter through an admitted attachment.
    signal.throwIfAborted();
    const binding = await resolver.resolve(sessionId, signal);
    signal.throwIfAborted();
    if (binding.voiceSessionId !== sessionId || !binding.providerAccountId)
      return undefined;

    const mediaEpoch = 0;
    const attachment = coordinator.attach(sessionId, binding);
    const currentMediaEpoch = () => (signal.aborted ? -1 : mediaEpoch);
    signal.addEventListener("abort", () => coordinator.release(attachment), {
      once: true,
    });
    coordinator.handle(
      attachment,
      {
        type: "speech.started",
        sessionId,
        mediaEpoch,
        occurredAt,
        controlSequence: 0,
      },
      { currentMediaEpoch, speak: async () => {} },
    );

    return async (itemId, transcript, narration) => {
      signal.throwIfAborted();
      const previous = narration?.previousPolicyFailure;
      const matchingFailure =
        previous?.sessionId === sessionId &&
        previous.resourceScopeId === binding.resourceScopeId &&
        previous.routeProfileVersion === binding.routeProfileVersion &&
        previous.leaseEpoch === binding.leaseEpoch;
      return coordinator.persistNativeTranscript(
        attachment,
        {
          type: "asr.segment.final",
          sessionId,
          mediaEpoch,
          occurredAt,
          controlSequence: 0,
          payload: {
            segmentId: itemId,
            revision: 1,
            text: transcript,
            final: true,
            language: "cmn-TW",
          },
        },
        currentMediaEpoch,
        narration ? { previousPolicyUnavailable: matchingFailure } : undefined,
      );
    };
  };
}
