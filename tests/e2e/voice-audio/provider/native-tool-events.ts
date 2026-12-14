/**
 * VOICE-E2E-LIVE-PROVIDER-001-DEV-3: adapts the formal Worker's de-identified
 * native-provider tool events into the shape `tests/e2e/voice-audio/
 * evidence/format.mjs`'s `providerEvent` already expects for
 * `observed.provider.events` (`kind: "tool_call" | "tool_output"`). Based on
 * `origin/dev` at `666478307e404104f1e4951e532f6a22a9acead2` (includes
 * `f6e880478` / PR #3893, `7609eaf85` / PR #3949, `823982d2c` / PR #3752).
 *
 * The real correlation engine this module reuses, unchanged, is
 * `createNativeProviderProjection` (`../../../../apps/voice-media-worker/
 * src/providers/native-voice/native-provider-observation.ts`), the same
 * function `hosted-native-websocket.ts`'s `observeConnection` wires into
 * every hosted OpenAI/Gemini socket and fans out through
 * `subscribeNativeProviderObservation`. This module adds no new connection
 * tracking, no new call-id correlation, and no second copy of
 * `tests/e2e/voice-audio/evidence/validate.mjs`'s business rules -- it only
 * maps the already-correlated, already-hashed `NativeProviderObservation`
 * stream onto the handful of evidence fields that exist for `tool_call`/
 * `tool_output` kinds.
 *
 * ## What is preserved
 *
 * - `connection_sha256` -> `sessionIdHash`, verbatim: the same connection
 *   identity the real projection minted for this socket.
 * - `call_id_sha256` -> `toolCallIdHash`, verbatim: the SHA-256 of the
 *   provider's own wire `call_id`/`toolCall.id`, already hashed by
 *   `native-provider-observation.ts`'s `digest()`; this module never sees
 *   (and cannot leak) the raw id.
 * - Event order: `projectNativeToolEvidenceEvent` is a pure per-event
 *   mapper and `createNativeToolEvidenceConnection` only pushes in arrival
 *   order, so a duplicate, reused, or ambiguous wire `call_id` -- including
 *   ones the real projection could not safely attribute (see its own
 *   `calls.set(id, null)` comment) -- is never deduplicated, reordered, or
 *   dropped. A consumer that assembles a full `observed.provider.events`
 *   timeline from this output and runs it through `validate.mjs`'s
 *   `validateProvider` (e.g. two `tool_call` events sharing one
 *   `sessionIdHash`/`toolCallIdHash` pair) will correctly see that as
 *   `duplicate_or_unprompted_provider_tool`, not a silent pass. Collapsing
 *   or filtering those pairs here to make a count "look clean" would hide
 *   exactly the anomaly this card's acceptance requires preserving.
 *
 * ## What is deliberately dropped, and why
 *
 * - `responseIdHash` is never emitted. `format.mjs`'s `providerEvent` shape
 *   allows it on any kind, but `validate.mjs`'s `validateProvider` only
 *   allows it on `response_started`/`audio_delta`/`response_completed`
 *   (`Boolean(responseIdHash) === responseEvent`); setting it on `tool_call`
 *   would make an otherwise-valid record fail that check. OpenAI's
 *   `provider_turn_sha256` (which turn's response produced a given tool
 *   call) therefore has no slot at this per-event granularity -- it is
 *   preserved only inside the Worker's own in-memory projection, never in
 *   this module's evidence output. Nothing here invents a substitute field.
 * - `toolName` is never carried on a `tool_output` event, even though the
 *   Gemini wire frame places the tool name directly on the outbound
 *   `toolResponse` item (so `NativeProviderObservation`'s own
 *   `tool_result_sent` can legitimately carry one). `validateProvider`
 *   requires `Boolean(toolName) === (kind === "tool_call")`; this module
 *   enforces that by construction rather than special-casing per provider.
 *
 * ## What this module cannot prove by itself
 *
 * A `tool_call` evidence event proves only that the provider's wire
 * protocol declared one call's arguments complete; a `tool_output` event
 * proves only that *some* result frame was sent back for that same
 * `toolCallIdHash`. Neither is proof that the named tool actually ran.
 * `format.mjs`'s separate `tool` shape (`source: "formal_api"`,
 * `requestIdHash`, `status`, `outcome`, ...) is the only evidence of actual
 * execution, and it must come from an independently observed dispatcher/API
 * layer -- never derived from this module's output. `validate.mjs`'s
 * `validateBusiness` is what joins the two halves
 * (`missing_same_turn_provider_api_link`); until that independent API
 * evidence exists and is joined, a stream of `tool_call`/`tool_output`
 * events from this module alone must not be read as "the tool executed" or
 * as any part of a VA-R01-style pass.
 *
 * ## A second, independent identity source that can silently drift
 *
 * `native-provider-observation.ts`'s `tool()` guard accepts any
 * `VOICE_AGENT_TOOL_NAMES` member (`@drts/contracts`), but `format.mjs`'s
 * `toolName` validator only accepts names that appear in
 * `tests/fixtures/voice-customer-service/cases-86.json`'s
 * `expected_tools` union. As of this module's origin commit the two sets
 * are equal (19 names each -- see `native-tool-events.test.ts`), but nothing
 * ties them together statically: a tool added to the contracts schema
 * without being added to any 86-case fixture's `expected_tools` would still
 * be accepted by the real wire projection (and therefore by
 * `projectNativeToolEvidenceEvent`) while being rejected by `format.mjs`'s
 * `toolName` the moment a consumer runs `observedShape` over the result.
 * This module does not attempt to reconcile the two lists -- doing so would
 * require either widening or narrowing one of two sources of truth this
 * card does not own.
 *
 * ## Usage (for the original card / COMPOSE, not exercised by this module)
 *
 * ```ts
 * import { subscribeNativeProviderObservation } from
 *   "../../../../apps/voice-media-worker/src/providers/native-voice/hosted-native-websocket";
 * import { projectNativeToolEvidenceEvent } from "./native-tool-events";
 *
 * const unsubscribe = subscribeNativeProviderObservation((observation) => {
 *   const event = projectNativeToolEvidenceEvent(observation, clock());
 *   if (event) pushIntoObservedProviderEvents(event);
 * });
 * ```
 *
 * `clock()` must be the same elapsed-ms clock the rest of that run's
 * `observed.provider.events` timeline uses; this module reads no system
 * clock and performs no I/O. Wiring the subscription into a real hosted run
 * is the original card's own acceptance, not this one's.
 */

import type { VoiceAgentToolName } from "@drts/contracts";
import {
  createNativeProviderProjection,
  type NativeProviderObservation,
} from "../../../../apps/voice-media-worker/src/providers/native-voice/native-provider-observation";
import type { TransportFrameHook } from "../../../../apps/voice-media-worker/src/providers/native-voice/native-network-transport";

/** The only two `format.mjs` `providerEvent.kind` values this module ever
 * emits. Every other kind (`session_created`, `input_delivered`,
 * `input_committed`, `response_started`, `audio_delta`,
 * `response_completed`, `disconnected`, `session_closed`) belongs to the
 * caller-audio / session-lifecycle wiring this card does not own. */
export type NativeToolEvidenceKind = "tool_call" | "tool_output";

export interface NativeToolEvidenceEvent {
  readonly sessionIdHash: string;
  readonly kind: NativeToolEvidenceKind;
  readonly atMs: number;
  readonly toolCallIdHash: string;
  readonly toolName?: VoiceAgentToolName;
}

function checkAtMs(atMs: number): void {
  if (!Number.isSafeInteger(atMs) || Object.is(atMs, -0) || atMs < 0) {
    throw new RangeError(
      "native-tool-events: atMs must be a non-negative safe integer supplied by the caller's own run clock.",
    );
  }
}

/**
 * Maps one already-correlated `NativeProviderObservation` onto the
 * de-identified evidence shape, or `null` when the observation carries no
 * tool-event content at this granularity (connection lifecycle, response
 * lifecycle, or argument deltas -- `format.mjs` has no `providerEvent.kind`
 * for an in-progress argument delta). Never fabricates a field the
 * observation did not already carry, and never drops a duplicate or
 * ambiguous event -- only remaps the ones the real projection already
 * emitted.
 */
export function projectNativeToolEvidenceEvent(
  observation: NativeProviderObservation,
  atMs: number,
): NativeToolEvidenceEvent | null {
  checkAtMs(atMs);
  if (observation.event_type === "arguments_complete") {
    const { call_id_sha256: toolCallIdHash, tool_name: toolName } = observation;
    if (!toolCallIdHash || !toolName) return null;
    return Object.freeze({
      sessionIdHash: observation.connection_sha256,
      kind: "tool_call",
      atMs,
      toolCallIdHash,
      toolName,
    });
  }
  if (observation.event_type === "tool_result_sent") {
    const { call_id_sha256: toolCallIdHash } = observation;
    if (!toolCallIdHash) return null;
    return Object.freeze({
      sessionIdHash: observation.connection_sha256,
      kind: "tool_output",
      atMs,
      toolCallIdHash,
    });
  }
  return null;
}

/**
 * Convenience collector for one connection: wires a fresh
 * `createNativeProviderProjection` hook (the real, unmodified correlation
 * engine) to `projectNativeToolEvidenceEvent`, appending to `events` in
 * arrival order. `clock` is called once per observed event, at the moment
 * it is observed -- never read from `Date.now()` inside this module.
 *
 * `hook` has the exact `TransportFrameHook` signature a transport (or a
 * synthetic frame sequence in a test) drives directly; this module never
 * constructs a socket, dials a provider, or reads the network itself.
 */
export function createNativeToolEvidenceConnection(
  provider: NativeProviderObservation["provider"],
  clock: () => number,
): {
  readonly hook: TransportFrameHook;
  readonly events: readonly NativeToolEvidenceEvent[];
} {
  const events: NativeToolEvidenceEvent[] = [];
  const hook = createNativeProviderProjection(provider, (observation) => {
    const projected = projectNativeToolEvidenceEvent(observation, clock());
    if (projected) events.push(projected);
  });
  return { hook, events };
}
