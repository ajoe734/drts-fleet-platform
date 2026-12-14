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
 *   That wire-carried name is not simply thrown away, though -- see the
 *   next section.
 *
 * ## Collection failures: an unignorable, non-silent signal
 *
 * `native-provider-observation.ts`'s own inbound-frame handler wraps every
 * `observe()` call inside a `try { ... } catch { ... }` meant only for
 * malformed JSON (see its own comment at that catch), and
 * `hosted-native-websocket.ts`'s `observeConnection` isolates observer
 * exceptions the same way, one layer further out, so one subscriber can
 * never fail delivery to its peers. If this module's own mapping step threw
 * past its own callback boundary -- an invalid `atMs` from the caller's run
 * clock, or a clock that itself throws -- that throw would be caught by one
 * of those two outer, unrelated handlers and the event would vanish with no
 * trace, exactly as if the frame had been malformed JSON. A bare `throw`
 * from inside the callback `subscribeNativeProviderObservation` (or a
 * test's synthetic `TransportFrameHook`) drives is therefore not enough on
 * its own to surface a problem.
 *
 * `createNativeToolEvidenceCollector` (and `createNativeToolEvidenceConnection`,
 * which is built on it) closes over this: calling `clock()` and calling
 * `projectNativeToolEvidenceEvent` each happen inside their own `try/catch`,
 * *inside* this module's own callback, before either exception can reach
 * either of those two outer, unrelated catch clauses -- and neither `catch`
 * reads, converts, or retains whatever was thrown (a clock can throw any
 * value, including one that cannot even be converted to a string, or an
 * `Error` carrying caller-supplied extra fields this module has no business
 * repeating into evidence). A failure here is recorded in the returned
 * `failures` array as the full de-identified `NativeProviderObservation`
 * that failed, plus a fixed `reason` classification (see
 * `NativeToolEvidenceCollectionFailureReason`) -- never the thrown value
 * itself -- instead of being thrown past this module's boundary or dropped.
 * A caller that reads `events` without also checking `failures.length ===
 * 0` has not seen the whole stream: `events.length` alone cannot
 * distinguish "this connection emitted no further tool activity" from "N
 * observations silently failed to project." COMPOSE (or any consumer
 * assembling a full `observed.provider.events` timeline from this output)
 * must treat a non-empty `failures` as incomplete evidence, never as a
 * partial pass.
 *
 * The same mechanism also catches a second, independent anomaly: a wire
 * `tool_result_sent` whose own observed tool name (Gemini only -- the
 * outbound `toolResponse` item carries one; OpenAI's wire protocol never
 * does) contradicts the name this same connection's own prior
 * `arguments_complete` already recorded for that `toolCallIdHash`.
 * `createNativeToolEvidenceCollector` remembers, per
 * `(sessionIdHash, toolCallIdHash)` pair, the one tool name recorded so far
 * -- `null` once two different names have been recorded for the same pair,
 * mirroring `native-provider-observation.ts`'s own `calls.set(id, null)`
 * "no longer safely attributable" state -- and passes it to
 * `projectNativeToolEvidenceEvent` as `expectedToolName`. On a mismatch,
 * that function throws `NativeToolEvidenceConflictError` instead of
 * silently emitting a `tool_output` under either name; the throw is caught
 * by the same `try/catch` described above and lands in `failures` as
 * reason `"tool_name_conflict"`, carrying the original (already
 * de-identified) observation for traceability. This module never deletes
 * the conflicting observation,
 * never writes the wire-carried name onto the emitted `tool_output` event
 * (that event's shape still never carries `toolName`, unchanged from the
 * section above), and never keeps a second ledger for this case --
 * `failures` is the one place both kinds of collection failure land.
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
 * import { createNativeToolEvidenceCollector } from "./native-tool-events";
 *
 * const collector = createNativeToolEvidenceCollector();
 * const unsubscribe = subscribeNativeProviderObservation((observation) => {
 *   collector.observe(observation, clock);
 * });
 *
 * // ... later, when COMPOSE assembles this run's observed.provider.events:
 * if (collector.failures.length > 0) {
 *   // Incomplete evidence: do not emit observed.provider.events as if this
 *   // were a clean, complete stream. See "Collection failures" above.
 *   throw new Error(
 *     `native-tool-events: ${collector.failures.length} collection failure(s); refusing to emit incomplete provider tool evidence`,
 *   );
 * }
 * for (const event of collector.events) pushIntoObservedProviderEvents(event);
 * ```
 *
 * `clock` is passed as the function itself, not called at the subscription
 * callback's call site -- `observe` calls it exactly once, inside its own
 * try/catch, so a clock that itself throws is caught (and recorded as
 * reason `"run_clock_threw"`) before it can escape this module's boundary
 * (see "Collection failures" above); calling `clock()` before passing its
 * result in would put that call back outside this module's protection. It
 * must read the same elapsed-ms clock the rest of
 * that run's `observed.provider.events` timeline uses; this module reads
 * no system clock itself and performs no I/O. `subscribeNativeProviderObservation` is a
 * single, process-wide subscription that can deliver observations from more
 * than one connection (`observation.connection_sha256` distinguishes them);
 * `createNativeToolEvidenceCollector` is safe to use as the single, shared
 * collector for that whole subscription because its tool-name cross-check
 * is keyed by `(sessionIdHash, toolCallIdHash)`, not by `toolCallIdHash`
 * alone (see `native-tool-events.test.ts`'s cross-connection regression).
 * Wiring the subscription into a real hosted run is the original card's own
 * acceptance, not this one's.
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

/** Why one observation could not be projected into v2 evidence.
 * `"run_clock_threw"`: the caller's `clock` itself threw (any thrown value,
 * including one that cannot be converted to a string or an `Error` carrying
 * caller-supplied extra fields). `"invalid_run_clock_timestamp"`: `clock()`
 * returned, but the resulting `atMs` failed `checkAtMs`. `"tool_name_conflict"`:
 * a `tool_result_sent`'s wire-carried tool name contradicted the name this
 * connection's own `arguments_complete` already recorded for the same
 * `toolCallIdHash`. This is a fixed, de-identified classification only --
 * never the thrown value's message or any of its own properties, which may
 * themselves carry caller-supplied content this module must not let into
 * evidence (see "Collection failures" above). */
export type NativeToolEvidenceCollectionFailureReason =
  | "run_clock_threw"
  | "invalid_run_clock_timestamp"
  | "tool_name_conflict";

/** One observation that could not be projected into v2 evidence.
 * `observation` is the original (already de-identified)
 * `NativeProviderObservation` that failed, preserved for traceability --
 * never the raw wire frame, which this module never sees. `reason` is a
 * fixed classification, never the thrown value itself: this module never
 * reads, converts, or retains whatever the caller's `clock` (or anything
 * else) threw, since that value is not this module's own de-identified
 * output and may carry arbitrary caller content. */
export interface NativeToolEvidenceCollectionFailure {
  readonly observation: NativeProviderObservation;
  readonly reason: NativeToolEvidenceCollectionFailureReason;
}

/** Thrown by `projectNativeToolEvidenceEvent` when a `tool_result_sent`'s
 * own wire-carried tool name contradicts `expectedToolName`. Always caught
 * by `createNativeToolEvidenceCollector`'s own `try/catch` and turned into a
 * `NativeToolEvidenceCollectionFailure`; never expected to cross this
 * module's boundary uncaught. */
export class NativeToolEvidenceConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NativeToolEvidenceConflictError";
  }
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
 *
 * `expectedToolName`, when supplied, is the one tool name this connection's
 * own `arguments_complete` events have unambiguously recorded so far for
 * this observation's `toolCallIdHash` (see `createNativeToolEvidenceCollector`).
 * It is only ever consulted for a `tool_result_sent` observation that
 * itself carries a wire-observed `tool_name` (Gemini only); when that name
 * contradicts `expectedToolName`, this function throws
 * `NativeToolEvidenceConflictError` rather than silently emitting a
 * `tool_output` under either name.
 */
export function projectNativeToolEvidenceEvent(
  observation: NativeProviderObservation,
  atMs: number,
  expectedToolName?: VoiceAgentToolName,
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
    const { call_id_sha256: toolCallIdHash, tool_name: toolName } = observation;
    if (!toolCallIdHash) return null;
    if (toolName && expectedToolName && toolName !== expectedToolName) {
      throw new NativeToolEvidenceConflictError(
        `native-tool-events: tool_result_sent for toolCallIdHash ${toolCallIdHash} carries wire tool name "${toolName}", which contradicts this connection's own "${expectedToolName}" recorded from arguments_complete; refusing to emit an ambiguous tool_output.`,
      );
    }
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
 * Stateful collector that turns a stream of already-correlated
 * `NativeProviderObservation`s (in arrival order, from one or more
 * connections) into de-identified evidence events, catching every
 * collection failure -- a throwing `clock`, an invalid `atMs`, or a
 * tool-name conflict -- inside its own callback boundary instead of
 * letting it escape to be silently swallowed elsewhere (see the module
 * doc's "Collection failures" section). Each failure is recorded as a
 * fixed, de-identified `reason`, never as whatever was actually thrown --
 * `observe` never reads, converts, or retains a thrown value, and never
 * throws itself.
 *
 * Safe to share across every connection one process observes:
 * `(sessionIdHash, toolCallIdHash)` is the cross-check key, so two
 * different connections that happen to reuse the same raw wire `call_id`
 * (and therefore the same `toolCallIdHash`) never share recorded tool-name
 * state. Intended to be created once per run/session and discarded with it
 * -- it keeps one map entry per distinct `(sessionIdHash, toolCallIdHash)`
 * pair it has seen, with no eviction, so it is not meant to outlive the run
 * it was created for.
 */
export function createNativeToolEvidenceCollector(): {
  readonly observe: (
    observation: NativeProviderObservation,
    clock: () => number,
  ) => void;
  readonly events: readonly NativeToolEvidenceEvent[];
  readonly failures: readonly NativeToolEvidenceCollectionFailure[];
} {
  const events: NativeToolEvidenceEvent[] = [];
  const failures: NativeToolEvidenceCollectionFailure[] = [];
  // `null` mirrors native-provider-observation.ts's own `calls.set(id,
  // null)`: once a (sessionIdHash, toolCallIdHash) pair has recorded two
  // different tool names, it is no longer safely attributable, so this
  // module stops asserting an expected name for it rather than guessing.
  const recordedToolNames = new Map<string, VoiceAgentToolName | null>();

  // `clock` is the function, not a pre-fetched number: calling it here,
  // inside its own try, is what keeps a throwing clock from ever escaping
  // this module's own callback boundary (see the module doc's "Collection
  // failures" section). Evaluating `clock()` at the call site -- before
  // entering this function -- would put that call back outside this try,
  // exactly the bug this module exists to avoid. It is a *separate* try
  // from the one around `projectNativeToolEvidenceEvent` below so a
  // throwing clock is always classified "run_clock_threw" regardless of
  // what it threw (even a value `String()` itself cannot convert, such as
  // `Object.create(null)`): nothing thrown here is read, converted, or
  // retained, only recorded as that fixed reason.
  function observe(
    observation: NativeProviderObservation,
    clock: () => number,
  ) {
    let expectedToolName: VoiceAgentToolName | undefined;
    if (
      observation.event_type === "tool_result_sent" &&
      observation.call_id_sha256
    ) {
      const recorded = recordedToolNames.get(
        `${observation.connection_sha256}:${observation.call_id_sha256}`,
      );
      if (recorded) expectedToolName = recorded;
    }

    let atMs: number;
    try {
      atMs = clock();
    } catch {
      failures.push(Object.freeze({ observation, reason: "run_clock_threw" }));
      return;
    }

    let projected: NativeToolEvidenceEvent | null;
    try {
      projected = projectNativeToolEvidenceEvent(
        observation,
        atMs,
        expectedToolName,
      );
    } catch (error) {
      failures.push(
        Object.freeze({
          observation,
          reason:
            error instanceof NativeToolEvidenceConflictError
              ? "tool_name_conflict"
              : "invalid_run_clock_timestamp",
        }),
      );
      return;
    }

    if (projected) {
      events.push(projected);
      if (projected.kind === "tool_call" && projected.toolName) {
        const key = `${projected.sessionIdHash}:${projected.toolCallIdHash}`;
        const prior = recordedToolNames.get(key);
        recordedToolNames.set(
          key,
          prior === undefined || prior === projected.toolName
            ? projected.toolName
            : null,
        );
      }
    }
  }

  return { observe, events, failures };
}

/**
 * Convenience collector for one connection: wires a fresh
 * `createNativeProviderProjection` hook (the real, unmodified correlation
 * engine) to a fresh `createNativeToolEvidenceCollector`, so a transport (or
 * a synthetic frame sequence in a test) can drive it directly through the
 * exact `TransportFrameHook` signature. This module never constructs a
 * socket, dials a provider, or reads the network itself.
 */
export function createNativeToolEvidenceConnection(
  provider: NativeProviderObservation["provider"],
  clock: () => number,
): {
  readonly hook: TransportFrameHook;
  readonly events: readonly NativeToolEvidenceEvent[];
  readonly failures: readonly NativeToolEvidenceCollectionFailure[];
} {
  const collector = createNativeToolEvidenceCollector();
  const hook = createNativeProviderProjection(provider, (observation) => {
    collector.observe(observation, clock);
  });
  return { hook, events: collector.events, failures: collector.failures };
}
