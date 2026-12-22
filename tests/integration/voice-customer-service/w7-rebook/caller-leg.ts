import { ok, strictEqual } from "node:assert/strict";
import type {
  TrustedExecutionContext,
  VoiceToolExecutionResult,
} from "@drts/contracts";
import { createR03Bridge } from "../../../unit/voice-r03-confirm-utterance-evidence-20261210/bridge-fixture";

// Keep both answers on the same native route. Starting a new bridge for
// every ticket would reuse the first caller onset and provider identifiers.
// HTTP, synthesis and caller audio are fixtures. The caller supplies the
// real presentation and arms that exact ticket at playback completion.
export function createRebookLeg(
  sid: string,
  session: () => Promise<
    Pick<
      TrustedExecutionContext,
      | "resourceScopeId"
      | "routeProfileVersion"
      | "leaseEpoch"
      | "sessionVersion"
      | "inputEpoch"
    >
  >,
  arm: (
    confirmationId: string,
    meta: { playbackSequence: number; playbackGeneration: number },
  ) => Promise<boolean>,
) {
  let presented: VoiceToolExecutionResult | undefined;
  let captured: TrustedExecutionContext | undefined;
  const bridge = createR03Bridge(sid, {
    getSession: async () =>
      ({ session: { voiceSessionId: sid, ...(await session()) } }) as never,
    issueCapability: async () =>
      ({
        token: "external-http",
        tokenType: "Bearer",
        expiresIn: 300,
        claims: {},
      }) as never,
    executeToolCall: async (_sid, _token, req) => {
      ok(presented);
      if (req.toolCall.name === "present_confirmation") {
        strictEqual(
          req.toolCall.args.proposal_ref,
          presented.data.proposal_ref,
        );
        return presented;
      }
      strictEqual(req.toolCall.name, "respond_to_confirmation");
      captured = req.trustedContext;
      // The PG runner submits this answer to the real command after capture.
      return {
        tool: req.toolCall.name,
        outcome: "unavailable",
        correlation_ref: "capture-only",
        data: {},
      };
    },
    markConfirmationReadbackCompleted: async (_sid, _token, id, meta) => {
      strictEqual(id, presented?.data.confirmation_id);
      return { confirmationId: id, ...meta, armed: await arm(id, meta) };
    },
  });

  function answer() {
    const evidence = captured?.confirmationUtterance;
    ok(
      evidence && evidence.confirmationId === presented?.data.confirmation_id,
      "missing fresh caller answer",
    );
    return {
      confirmationUtterance: evidence,
      providerCallId: captured!.providerCallId,
      providerResponseId: captured!.providerResponseId,
      sourceUtteranceRefs: captured!.sourceUtteranceRefs,
    };
  }

  return {
    close: bridge.close,
    async listen(result: VoiceToolExecutionResult) {
      presented = result;
      captured = undefined;
      const proposal_ref = result.data.proposal_ref;
      ok(result.outcome === "ok" && typeof proposal_ref === "string");
      const count = bridge.events.length;
      await bridge.tool({
        name: "present_confirmation",
        args: { proposal_ref },
      });
      await bridge.played(count + 1);
      strictEqual(
        bridge.events[count]?.event_type,
        "confirmation_readback_completed",
      );
      bridge.speech();
      bridge.silence();
      await bridge.tool({
        name: "respond_to_confirmation",
        args: { proposal_ref, decision: "confirm" },
      });
      return answer();
    },
  };
}
