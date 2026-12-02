import { RecordingEvidenceError, type RecorderIngress } from "./sealed-recorder";
import type { RecordingClosureLedger } from "./final-manifest";
import type { RecordingContinuationSource } from "./recording-continuation";

/**
 * The PBX/ARI event surface this source actually has to work with
 * (`../pbx/pbx-gateway.ts`): `call.admitted`, `call.ended`, `call.rejected`
 * (UV-REC-002: now re-emitted by `PbxGateway` itself, verbatim from
 * `StasisCallController`, for exactly this consumer) plus the pre-existing
 * `media.ready`/`audio.inbound`/`media.closed`/`call.media_attached`/
 * `media.started`. Declared narrowly (only `on`/`off`) rather than importing
 * the concrete `PbxGateway` class, so this module's own tests can drive a
 * plain `EventEmitter` double without constructing a real ARI/WS stack.
 */
export interface PbxGatewayRecordingEvents {
  on(
    event: "call.admitted",
    listener: (payload: { channelId: string; sessionId: string }) => void,
  ): unknown;
  on(
    event: "call.ended" | "call.rejected",
    listener: (payload: { channelId: string; sessionId?: string }) => void,
  ): unknown;
  off(event: string, listener: (...args: unknown[]) => void): unknown;
}

/**
 * No real recording-fork authority exists anywhere upstream of this worker
 * yet (UV-REC-002 review finding
 * `1214-rec-002-exact-pbx-recording-authority-baseline.json`: PBX call
 * admission carries neither a `recordingId`/`legId` pair nor a
 * recording-fork credential today -- confirmed again at
 * `1243-rec-002-pbx-admission-canonical-recording-binding.json`:
 * `normal_pbx_admit_token_includes_recording_scope` is `false`). Granting
 * authorization here without one would be exactly the fabricated trust
 * this worker's own `RecorderIngress` doc already forbids ("Resolved by an
 * authenticated recording-fork adapter, not webhook body claims"). Always
 * fails closed; wiring a genuine authority in is a separate, still-missing
 * upstream capability, not fabricated here.
 */
class UnconfiguredPbxRecorderIngress implements RecorderIngress {
  async authorize(): ReturnType<RecorderIngress["authorize"]> {
    throw new RecordingEvidenceError(
      "No recording-fork authority is configured for this PBX recording source yet.",
    );
  }
}

/**
 * `call.ended`/`call.rejected` are real, ARI-confirmed PBX lifecycle facts
 * -- genuinely more trustworthy than `media.closed` (a transport-level
 * ExternalMedia WebSocket close) -- but this worker's own test suite
 * already establishes neither is sufficient on its own to seal a
 * recording's trusted closure (`tests/unit/voice-native-sip-gcp/
 * uv-rec-002.test.ts`, "PBX lifecycle signals are not a trusted recording
 * source": a transport/media-closed-style signal must never substitute for
 * a trusted call-authority closure credential). The only channel this
 * worker already treats that way is `VoiceCallAuthorityVerifier`
 * (`../server/call-authority.ts`), which has no event stream of its own --
 * it resolves a caller-presented token per request, for `"admit"` or
 * `"finalize"`, neither of which is "notify me when this call's recording
 * closed." Until a genuine closure channel exists through that verifier
 * (or an equivalent durable, independently-verified source), this ledger
 * always returns `null` -- the same "no closure found" outcome
 * `RecordingContinuation.recordClosure`/`finalize` already handle by
 * failing with `RecordingEvidenceError`, never a fabricated closure.
 */
class UnconfiguredPbxRecordingClosureLedger implements RecordingClosureLedger {
  async resolve(): ReturnType<RecordingClosureLedger["resolve"]> {
    return null;
  }
}

/**
 * The real (non-test-only) `RecordingContinuationSource` for this worker's
 * normal entrypoint (`../server.ts`'s `main()`), backed by the real
 * `PbxGateway`/`StasisCallController` ARI wiring -- UV-REC-002 review
 * finding `1302-rec-002-normal-worker-entry-gap.json`: `main()` previously
 * only ever constructed `RecordingContinuation` when a TEST injected
 * `options.recordingSource`, so `createVoiceRecordingContinuation` returned
 * `undefined` in every real deployment regardless of GCS/journal
 * configuration -- which in turn left the booking `recordAdmission`/
 * `readAttachedAdmission`/`finalize` evidence chain
 * (`../server/media-worker-server.ts`) permanently unreachable there too,
 * not just the live audio-fork path.
 *
 * `ingress`/`closure` both stay fail-closed today (see their own classes'
 * docs above) -- no fabricated recording-fork grant or closure event is
 * ever produced. `subscribe` wires this call's real, ARI-confirmed
 * `call.admitted`/`call.ended`/`call.rejected` lifecycle for observability
 * and for a future, still-missing trusted-closure channel to attach
 * through, but deliberately never itself invokes `callbacks.closed` (or
 * `callbacks.fork`/`callbacks.checkpoint`, neither of which this PBX
 * surface can originate at all yet) from them -- exactly the same
 * foundation-not-activation posture this worker's other provider seams
 * already use (e.g. `../server/native-voice-route.ts`'s
 * `nativeVoiceDuplexSessionFactory`, always `undefined` in every real
 * invocation of `main()` today).
 */
export function createPbxRecordingContinuationSource(
  pbxGateway: PbxGatewayRecordingEvents,
): RecordingContinuationSource {
  return {
    ingress: new UnconfiguredPbxRecorderIngress(),
    closure: new UnconfiguredPbxRecordingClosureLedger(),
    subscribe(voiceSessionId, _scope, _callbacks) {
      const matches = (sessionId: string | undefined) =>
        sessionId === voiceSessionId;
      const onAdmitted = (payload: { sessionId: string }) => {
        if (!matches(payload.sessionId)) return;
        // Observability hook only -- see class doc. Never calls any of
        // `_callbacks.fork`/`_callbacks.checkpoint`/`_callbacks.closed`.
      };
      const onEndedOrRejected = (payload: { sessionId?: string }) => {
        if (!matches(payload.sessionId)) return;
        // Deliberately not `_callbacks.closed(...)` -- see
        // `UnconfiguredPbxRecordingClosureLedger`'s own doc for why a bare
        // PBX lifecycle signal is never a trusted closure credential here.
      };
      pbxGateway.on("call.admitted", onAdmitted);
      pbxGateway.on("call.ended", onEndedOrRejected);
      pbxGateway.on("call.rejected", onEndedOrRejected);
      return {
        close() {
          pbxGateway.off(
            "call.admitted",
            onAdmitted as (...args: unknown[]) => void,
          );
          pbxGateway.off(
            "call.ended",
            onEndedOrRejected as (...args: unknown[]) => void,
          );
          pbxGateway.off(
            "call.rejected",
            onEndedOrRejected as (...args: unknown[]) => void,
          );
        },
      };
    },
  };
}
