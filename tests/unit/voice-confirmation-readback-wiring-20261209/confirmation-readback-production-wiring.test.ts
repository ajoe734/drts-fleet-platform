import { describe, expect, it, vi } from "vitest";
import type {
  VoiceAgentToolCall,
  VoiceCapabilityTokenEnvelope,
  VoiceToolExecutionResult,
} from "@drts/contracts";
import {
  composeVoiceMediaProviders,
  type VoiceMediaComposition,
} from "../../../apps/voice-media-worker/src/server/provider-composition";
import {
  createNativeToolCallExecutor,
  createRuntimeConfirmationWavRenderer,
} from "../../../apps/voice-media-worker/src/server/native-confirmation-wiring";
import type { VoiceApiClient } from "../../../apps/voice-media-worker/src/server/voice-api-client";

// `computeVoiceRuntimeReadiness`'s own regression coverage lives in
// ./confirmation-readback-runtime-readiness.test.ts: it is exported only
// from `../../../apps/voice-media-worker/src/server` (the barrel module),
// which transitively pulls in `./recording/recording-adapter-factory` ->
// `./recording/s3-object-store-client` -> `@aws-sdk/client-s3`. That
// package is not present in this VM's shared `node_modules` today (the
// same pre-existing gap blocks the unmodified
// `tests/unit/voice-llm-redesign-20261207/f02-confirmation-readback-wiring.test.ts`,
// which imports from the same barrel -- verified by running it
// unmodified and observing the identical `Cannot find package
// '@aws-sdk/client-s3'` failure). Per AGENTS.md this worker must not run
// `pnpm install` on this VM to fix it; hosted CI has the full dependency
// tree and will execute that file for real.

/**
 * VOICE-CONFIRMATION-READBACK-PRODUCTION-WIRING-20261209.
 *
 * Reproduces the gap exactly as described in the task brief against
 * `origin/dev` at base SHA `4f2bae1be` (line numbers for the module doc
 * cited by the brief, `f0cc6fb1115e`, may have moved since): the real
 * `main()` assembly in `apps/voice-media-worker/src/server.ts` only ever
 * receives a confirmation-readback renderer/player through test-only
 * `options`. In every real invocation those options are `undefined`, and
 * `composeVoiceMediaProviders().productionCapable` is hardcoded `false`
 * (no verified TWM/controlled-TTS vendor account exists yet -- see that
 * module's own doc and SD §6.2
 * `docs/02-architecture/phase1-unattended-voice-booking-sd-20260906.md`),
 * so `createRuntimeConfirmationWavRenderer` always resolves to `undefined`
 * and the confirmation-readback player is never wired. Before this task's
 * fix, that silent gap had no observable effect on `/ready` or on the
 * `present_confirmation` tool result itself -- the confirmation call
 * reports `ok` and the caller is left waiting with no readback ever
 * playing, surfacing only much later as `CONFIRMATION_NOT_ARMED` on the
 * eventual mutation attempt (`apps/api/src/modules/voice-booking/
 * voice-confirmation.service.ts`).
 *
 * This task's fix (within its write_scopes: `server.ts`,
 * `native-confirmation-wiring.ts`) does NOT fabricate a production
 * confirmation-readback path -- SD §6.2 explicitly requires the final
 * confirmation turn to use controlled TTS or fixed-recording playback with
 * real playback completion, never free-form native (LLM) speech, and no
 * verified vendor account for either exists yet (tracked as a 🔴 external
 * readiness gap in
 * `docs/04-uat/unattended-voice-external-readiness.md`, owner "技術/採購
 * 負責人"). Fabricating one here would misrepresent an unverified
 * capability, the exact thing `composeVoiceMediaProviders`'s own
 * `productionCapable: false` already refuses to do for TWM. Instead this
 * suite proves the two changes that ARE safely achievable from this
 * worker's own code: (1) `/ready` no longer claims production-capable when
 * the native route is configured but no confirmation-readback player is
 * wired, and (2) `present_confirmation` itself now fails closed with an
 * honest, immediate `CAPABILITY_UNAVAILABLE` instead of returning `ok` and
 * silently stranding the caller at `readback_playing`.
 */

const SESSION_ID = "11111111-1111-4111-8111-111111111111";
const SCOPE_ID = "22222222-2222-4222-8222-222222222222";

function makeCapabilityEnvelope(): VoiceCapabilityTokenEnvelope {
  const nowSec = Math.floor(Date.now() / 1000);
  return {
    token: "tok-session-1",
    tokenType: "Bearer",
    expiresIn: 300,
    claims: {
      iss: "drts_voice_capability_issuer",
      aud: "voice-tool-gateway",
      exp: nowSec + 300,
      iat: nowSec,
      servicePrincipalId: "voice-worker-principal",
      voiceSessionId: SESSION_ID,
      resourceScopeId: SCOPE_ID,
      routeProfileVersion: 1,
      leaseEpoch: 1,
      scopes: ["session_execute"],
    },
  };
}

function makeSessionClient(
  executeToolCall: VoiceApiClient["executeToolCall"],
): Pick<VoiceApiClient, "getSession" | "issueCapability" | "executeToolCall"> {
  return {
    getSession: vi.fn(async () => ({
      session: {
        voiceSessionId: SESSION_ID,
        resourceScopeId: SCOPE_ID,
        routeProfileVersion: 1,
        leaseEpoch: 1,
        sessionVersion: 3,
        inputEpoch: 1,
        lastAppliedControlSequence: 0,
      },
    })) as unknown as VoiceApiClient["getSession"],
    issueCapability: vi.fn(async () => makeCapabilityEnvelope()),
    executeToolCall,
  };
}

describe("VOICE-CONFIRMATION-READBACK-PRODUCTION-WIRING-20261209: real main() composition gap", () => {
  it("composeVoiceMediaProviders is never production-capable today, so createRuntimeConfirmationWavRenderer always resolves undefined in a real main() assembly (no TWM/controlled-TTS vendor is verified yet)", () => {
    const composition: VoiceMediaComposition = composeVoiceMediaProviders({
      env: {},
    });
    expect(composition.productionCapable).toBe(false);

    const renderer = createRuntimeConfirmationWavRenderer(
      composition.providerFactory,
      composition.productionCapable,
    );
    expect(renderer).toBeUndefined();

    // Even with a (hypothetical) fully configured TWM account, the same
    // vendor-not-awarded gate still keeps this `false` -- confirming the
    // gap is a deliberate, reviewed vendor-verification gate (SD §92),
    // not a missing-env-var bug this task should patch around.
    const withTwmEnvConfigured: VoiceMediaComposition = composeVoiceMediaProviders({
      env: {
        TWM_ACCOUNT_ID: "acct",
        TWM_ACCOUNT_SECRET: "secret",
        TWM_API_BASE_URL: "https://twm.example/",
      },
    });
    expect(withTwmEnvConfigured.productionCapable).toBe(false);
  });
});

// computeVoiceRuntimeReadiness's own regression coverage is in
// ./confirmation-readback-runtime-readiness.test.ts (see note above).

describe("VOICE-CONFIRMATION-READBACK-PRODUCTION-WIRING-20261209: present_confirmation fails closed instead of silently stalling", () => {
  function makeOkPresentConfirmationResult(): VoiceToolExecutionResult {
    return {
      tool: "present_confirmation",
      outcome: "ok",
      data: {
        proposal_ref: "prop_1",
        confirmation_id: "conf_1",
        authoritative_readback: "確認：從台北車站到松山機場，車資 350 元。",
        confirmation_state: "readback_playing",
      },
      correlation_ref: "exec_1",
    };
  }

  it("OLD behavior (default confirmationReadbackAvailable, i.e. no options passed -- exactly how every call site outside server.ts's new wiring still calls it): present_confirmation is passed straight through as ok with no way to signal the worker cannot actually play or arm it", async () => {
    const apiExecuteToolCall = vi.fn(
      async (): Promise<VoiceToolExecutionResult> =>
        makeOkPresentConfirmationResult(),
    );
    const executor = createNativeToolCallExecutor(
      makeSessionClient(apiExecuteToolCall as unknown as VoiceApiClient["executeToolCall"]),
    );
    const toolCall: VoiceAgentToolCall = {
      name: "present_confirmation",
      args: { proposal_ref: "prop_1" },
    };
    const result = await executor(
      SESSION_ID,
      toolCall,
      "call_1",
      AbortSignal.timeout(5_000),
    );
    expect(result.outcome).toBe("ok");
    expect(result.data.confirmation_id).toBe("conf_1");
  });

  it("NEW behavior: with confirmationReadbackAvailable explicitly false (the real value server.ts now computes and passes, since the renderer above is always undefined), the same ok result from the API is downgraded to an honest CAPABILITY_UNAVAILABLE instead of silently stranding the caller at readback_playing", async () => {
    const apiExecuteToolCall = vi.fn(
      async (): Promise<VoiceToolExecutionResult> =>
        makeOkPresentConfirmationResult(),
    );
    const executor = createNativeToolCallExecutor(
      makeSessionClient(apiExecuteToolCall as unknown as VoiceApiClient["executeToolCall"]),
      { confirmationReadbackAvailable: false },
    );
    const toolCall: VoiceAgentToolCall = {
      name: "present_confirmation",
      args: { proposal_ref: "prop_1" },
    };
    const result = await executor(
      SESSION_ID,
      toolCall,
      "call_1",
      AbortSignal.timeout(5_000),
    );
    expect(result).toEqual({
      tool: "present_confirmation",
      outcome: "unavailable",
      error_code: "CAPABILITY_UNAVAILABLE",
      error_message:
        "No production-capable confirmation readback player is configured on this worker; this transaction cannot be confirmed right now.",
      data: {},
      correlation_ref: "exec_1",
    });
  });

  it("does not mask a genuine rejection from the API: a non-ok present_confirmation outcome passes through unchanged even when confirmationReadbackAvailable is false", async () => {
    const rejected: VoiceToolExecutionResult = {
      tool: "present_confirmation",
      outcome: "rejected",
      error_code: "PROPOSAL_EXPIRED",
      error_message: "Proposal expired.",
      data: {},
      correlation_ref: "exec_2",
    };
    const apiExecuteToolCall = vi.fn(async () => rejected);
    const executor = createNativeToolCallExecutor(
      makeSessionClient(apiExecuteToolCall as unknown as VoiceApiClient["executeToolCall"]),
      { confirmationReadbackAvailable: false },
    );
    const toolCall: VoiceAgentToolCall = {
      name: "present_confirmation",
      args: { proposal_ref: "prop_1" },
    };
    const result = await executor(
      SESSION_ID,
      toolCall,
      "call_1",
      AbortSignal.timeout(5_000),
    );
    expect(result).toEqual(rejected);
  });

  it("does not affect unrelated tool calls: confirmationReadbackAvailable: false leaves a list_bookings ok result untouched", async () => {
    const listResult: VoiceToolExecutionResult = {
      tool: "list_bookings",
      outcome: "ok",
      data: { bookings: [] },
      correlation_ref: "exec_3",
    };
    const apiExecuteToolCall = vi.fn(async () => listResult);
    const executor = createNativeToolCallExecutor(
      makeSessionClient(apiExecuteToolCall as unknown as VoiceApiClient["executeToolCall"]),
      { confirmationReadbackAvailable: false },
    );
    const toolCall: VoiceAgentToolCall = { name: "list_bookings", args: {} };
    const result = await executor(
      SESSION_ID,
      toolCall,
      "call_1",
      AbortSignal.timeout(5_000),
    );
    expect(result).toEqual(listResult);
  });

  it("end-to-end wiring formula from server.ts's real main() composition: Boolean(playNativeConfirmationReadback) is false in every environment today (renderer undefined), so the honest-failure branch is exactly what real main() wires", async () => {
    const composition = composeVoiceMediaProviders({ env: {} });
    const effectiveConfirmationWavRenderer = createRuntimeConfirmationWavRenderer(
      composition.providerFactory,
      composition.productionCapable,
    );
    // Mirrors server.ts: confirmationReadbackAudioPlayer/playNativeConfirmationReadback
    // both require a renderer; it is undefined, so both stay undefined too.
    const confirmationReadbackAvailable = Boolean(
      effectiveConfirmationWavRenderer, // standing in for `playNativeConfirmationReadback`
    );
    expect(confirmationReadbackAvailable).toBe(false);

    const apiExecuteToolCall = vi.fn(
      async (): Promise<VoiceToolExecutionResult> =>
        makeOkPresentConfirmationResult(),
    );
    const executor = createNativeToolCallExecutor(
      makeSessionClient(apiExecuteToolCall as unknown as VoiceApiClient["executeToolCall"]),
      { confirmationReadbackAvailable },
    );
    const toolCall: VoiceAgentToolCall = {
      name: "present_confirmation",
      args: { proposal_ref: "prop_1" },
    };
    const result = await executor(
      SESSION_ID,
      toolCall,
      "call_1",
      AbortSignal.timeout(5_000),
    );
    expect(result.outcome).toBe("unavailable");
    expect(result.error_code).toBe("CAPABILITY_UNAVAILABLE");
  });
});
