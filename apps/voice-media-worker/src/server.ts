import { MediaWorkerServer } from "./server/media-worker-server";
import { isStrictVoiceMediaEnvironment } from "./server/environment";
import {
  composeConfirmationTtsProvider,
  composeVoiceMediaProviders,
} from "./server/provider-composition";
import { VoiceSessionComposer } from "./server/session-composer";
import { VoiceCallTurnCoordinator } from "./dialogue/call-turn-coordinator";
import {
  composeNativeVoiceDuplexSessionFactory,
  createRuntimeHostedNativeVoiceAccess,
  nativeVoiceProviderSupportsDuplexReadback,
  resolveConfiguredNativeVoiceProvider,
} from "./dialogue/dialogue-provider-composition";
import { createVoiceRecordingContinuation } from "./recording/recording-adapter-factory";
import { createPbxRecordingContinuationSource } from "./recording/pbx-recording-source";
import type {
  RecordingContinuationSource,
  RecordingContinuationJournal,
} from "./recording/recording-continuation";
import type { VoiceCallAuthorityVerifier } from "./server/call-authority";
import type { RecordingConfirmationLedger } from "./recording/confirmed-manifest";
import { attachAuthorizedPbxRecording } from "./server/pbx-recording-attachment";
import { createPbxCallAuthorityVerifierFromEnv } from "./pbx/pbx-call-authority-verifier";
import { createPbxGatewayFromEnv } from "./pbx/pbx-gateway";
import { attachPbxHandoffWorker } from "./handoff/pbx-handoff-worker";
import { createVoiceRecordingAdapter } from "./recording/recording-adapter-factory";
import { createVoiceApiClient } from "./server/voice-api-client-factory";
import {
  createConfirmationTtsWavRenderer,
  createNativeConfirmationReadbackPlayer,
  createNativeDuplexConfirmationReadbackAudioPlayer,
  createNativeToolCallExecutor,
  createPbxConfirmationReadbackAudioPlayer,
  createRuntimeConfirmationWavRenderer,
  type NativeConfirmationReadbackAudioPlayer,
} from "./server/native-confirmation-wiring";
import {
  createNativeBookingEligibilityAuthority,
  createNativeBookingReadbackAuthority,
  createNativeBookingReceiptRenderer,
  createNativeBookingStatusAuthority,
  type NativeBookingWavRenderer,
} from "./server/native-booking-output";
import { createNativeDialogueInputStarter } from "./server/native-dialogue-input";
import type { VoiceDialogueProvider } from "./dialogue/voice-dialogue-provider";
import { createPbxBookingReadbackPlayer } from "./server/pbx-booking-readback";
import { createPbxBookingCompleter } from "./server/pbx-booking-completion";
import {
  attachPbxRecordingConsent,
  createPbxCallbackPort,
} from "./server/pbx-recording-consent";
import type { VoiceSessionBindingResolver } from "./dialogue/voice-session-binding";
import {
  attachNativeVoiceCallBridge,
  composeNativeVoiceRoute,
  createPbxNativeAttachGate,
  createRecordingConsentConfirmationSlot,
  type NativeVoiceOutputAuthority,
  type NativeVoiceReadbackPlayer,
  type RecordingConsentNoticeWindow,
} from "./server/native-voice-route";
import type { VoiceMediaOutputFence } from "./media/output-fence";
import type {
  NativeAudioDuplexSession,
  NativeVoiceTransportFactory,
} from "./providers/native-voice/duplex-transport";

export { createRuntimeHostedNativeVoiceAccess };

/** The same canonical resolver consumed by main and socket-free composition. */
export function createVoiceSessionBindingResolver(
  client: Pick<
    import("./server/voice-api-client").VoiceApiClient,
    "getSession"
  >,
): VoiceSessionBindingResolver {
  return {
    resolve: async (voiceSessionId, signal) => {
      const { session, recordingContext } = await client.getSession(
        voiceSessionId,
        signal,
      );
      if (session.voiceSessionId !== voiceSessionId) {
        throw new Error(
          `voice session binding mismatch: requested '${voiceSessionId}' but apps/api returned session '${session.voiceSessionId}'`,
        );
      }
      if (!recordingContext?.brandId || !recordingContext.callId) {
        throw new Error(
          "voice session canonical recording context unavailable",
        );
      }
      return {
        voiceSessionId: session.voiceSessionId,
        resourceScopeId: session.resourceScopeId,
        ...(session.providerAccountId
          ? { providerAccountId: session.providerAccountId }
          : {}),
        brandId: recordingContext.brandId,
        callId: recordingContext.callId,
        routeProfileVersion: session.routeProfileVersion,
        leaseEpoch: session.leaseEpoch,
        sessionVersion: session.sessionVersion,
      };
    },
  };
}

async function main(
  options: {
    recordingSource?: RecordingContinuationSource;
    recordingConfirmationLedger?: RecordingConfirmationLedger;
    callAuthorityVerifier?: VoiceCallAuthorityVerifier;
    nativeVoiceOutputAuthority?: NativeVoiceOutputAuthority;
    nativeVoiceReadbackPlayer?: NativeVoiceReadbackPlayer;
    nativeBookingWavRenderer?: NativeBookingWavRenderer;
    nativeConfirmationReadbackAudioPlayer?: NativeConfirmationReadbackAudioPlayer;
    nativeDialogueProvider?: () => VoiceDialogueProvider;
    /** Overrides the hosted native transport for an already admitted PBX call. */
    nativeVoiceDuplexSessionFactory?: (
      sessionId: string,
      fence: VoiceMediaOutputFence,
    ) => NativeAudioDuplexSession;
    nativeVoiceTransportFactory?: NativeVoiceTransportFactory;
  } = {},
) {
  const media = composeVoiceMediaProviders();
  const voiceApiClient = createVoiceApiClient(
    process.env,
    (sessionId, token, signal) =>
      pbxGateway
        ?.activateAuthorizedRecording(sessionId, token, signal)
        .catch(() => {
          console.warn(
            "[voice-media-worker] Recording authority could not be applied",
          );
        }),
  );
  const sessionBindingResolver = voiceApiClient
    ? createVoiceSessionBindingResolver(voiceApiClient)
    : undefined;
  const recordingJournal: RecordingContinuationJournal | undefined =
    voiceApiClient
      ? {
          append: async (session, event) =>
            (
              await voiceApiClient.appendRecordingEvent(
                session,
                event,
                AbortSignal.timeout(8000),
              )
            ).event,
          read: async (session, scope) =>
            (
              await voiceApiClient.getRecordingEvents(
                session,
                AbortSignal.timeout(8000),
              )
            ).events.filter((event) =>
              (["brandId", "callId", "recordingId", "legId"] as const).every(
                (key) => !scope || event.scope[key] === scope[key],
              ),
            ),
        }
      : undefined;

  // UV-PBX-002: the real production `VoiceCallAuthorityVerifier` --
  // delegates to apps/api's `VoicePbxAdmissionService` over the network
  // (see ./pbx/pbx-call-authority-verifier.ts), authenticated with this
  // worker's own workload identity token (`createVoiceApiClient`), since
  // this worker holds no signing-key material of its own. `undefined`
  // whenever `VOICE_API_BASE_URL` is not configured, same
  // fail-closed-unless-configured convention every other provider
  // composition in this file already follows.
  const callAuthorityVerifier =
    options.callAuthorityVerifier ?? createPbxCallAuthorityVerifierFromEnv();

  // UV-PBX-002: the real ARI/Stasis/ExternalMedia entry point -- connects
  // Asterisk's ARI event stream to `StasisCallController`, issues the
  // matching ARI REST actions, and dials out each call's own
  // ExternalMedia WebSocket once its correlation is confirmed.
  // `undefined` whenever the ARI host/credentials or the admission API
  // client are not configured (every environment this worker runs in
  // today) -- this worker simply never receives any PBX traffic until
  // the pilot GCE/Asterisk host is actually provisioned and pointed at
  // it (UV-LIVE-002), same posture as every other unconfigured provider
  // seam here.
  const pbxGateway = createPbxGatewayFromEnv(
    process.env,
    async (sessionId, carrierLegId, token, isCurrent) =>
      callAuthorityVerifier && recordingContinuation
        ? attachAuthorizedPbxRecording(
            callAuthorityVerifier,
            recordingContinuation,
            sessionId,
            carrierLegId,
            token,
            isCurrent,
          )
        : undefined,
    voiceApiClient,
  );
  // Only the PBX bridge starts business dialogue. The recording notice can
  // use the same factory for its separate, consent-only slot before attach.
  const nativeVoiceRouteDecision = composeNativeVoiceRoute();
  const hostedAccessAbortController = new AbortController();
  const hostedAccess = createRuntimeHostedNativeVoiceAccess(
    process.env,
    hostedAccessAbortController.signal,
  );
  const nativeVoiceDuplexSessionFactory =
    options.nativeVoiceDuplexSessionFactory ??
    composeNativeVoiceDuplexSessionFactory({
      ...(options.nativeVoiceTransportFactory
        ? { transportFactory: options.nativeVoiceTransportFactory }
        : hostedAccess
          ? { hostedAccess }
          : {}),
    });
  const noticeDirectory = process.env.VOICE_PBX_RECORDING_NOTICE_DIR?.trim();
  const speechRecordingConsent =
    nativeVoiceRouteDecision.enabled && nativeVoiceDuplexSessionFactory
      ? (window: RecordingConsentNoticeWindow, signal: AbortSignal) =>
          createRecordingConsentConfirmationSlot(
            nativeVoiceDuplexSessionFactory,
            window,
            signal,
          )
      : undefined;
  const recordingNotice =
    pbxGateway && voiceApiClient && noticeDirectory
      ? attachPbxRecordingConsent(
          pbxGateway,
          voiceApiClient,
          noticeDirectory,
          speechRecordingConsent,
        )
      : undefined;
  const beforeNativeAttach = voiceApiClient
    ? createPbxNativeAttachGate(voiceApiClient, recordingNotice)
    : undefined;
  pbxGateway?.on("ari_stream.error", (error: Error) => {
    console.warn(
      `[voice-media-worker] ARI event stream error: ${error.message}`,
    );
  });

  // UV-REC-002 review `1302-rec-002-normal-worker-entry-gap.json`: this
  // call previously only ever received `options.recordingSource` (always
  // `undefined` outside a test), so `createVoiceRecordingContinuation`
  // returned `undefined` here in every real deployment regardless of the
  // GCS/journal configuration above, leaving the booking
  // `recordAdmission`/`readAttachedAdmission`/`finalize` evidence chain in
  // `./server/media-worker-server.ts` permanently unreachable too, not
  // just the live audio-fork path. `createPbxRecordingContinuationSource`
  // (`./recording/pbx-recording-source.ts`) is a real, non-test-only
  // `RecordingContinuationSource` backed by this same `pbxGateway` --
  // still fail-closed for `ingress`/`closure` (no fabricated
  // authorization or closure exists upstream yet, see that module's own
  // doc), but no longer `undefined` purely for lack of any real
  // implementation at all.
  const pbxRecordingSource =
    !options.recordingSource && pbxGateway
      ? createPbxRecordingContinuationSource(pbxGateway, recordingJournal)
      : undefined;
  const recordingContinuation = createVoiceRecordingContinuation(
    process.env,
    options.recordingSource ?? pbxRecordingSource,
    recordingJournal,
  );
  // Authorized WebSockets carry media controls and recording subscriptions.
  // ASR events must never start another dialogue or execute tools.
  const sessionComposer = new VoiceSessionComposer(
    media.providerFactory,
    undefined,
    recordingContinuation,
  );

  const recordingConfirmationLedger =
    options.recordingConfirmationLedger ??
    (voiceApiClient
      ? ({
          resolve: (credential, binding, ref) =>
            voiceApiClient.readPbxRecordingConfirmation(
              credential,
              binding,
              ref,
            ),
        } satisfies RecordingConfirmationLedger)
      : undefined);
  const renderBookingWav = options.nativeBookingWavRenderer;
  const completeBooking =
    pbxGateway &&
    voiceApiClient &&
    recordingContinuation &&
    recordingConfirmationLedger &&
    renderBookingWav
      ? createPbxBookingCompleter(
          pbxGateway.controller,
          voiceApiClient,
          recordingContinuation,
          recordingConfirmationLedger,
        )
      : undefined;
  const bookingReadbackPlayer =
    options.nativeVoiceReadbackPlayer ??
    (pbxGateway && voiceApiClient && completeBooking && renderBookingWav
      ? createPbxBookingReadbackPlayer(
          pbxGateway,
          voiceApiClient,
          completeBooking,
          createNativeBookingReceiptRenderer(voiceApiClient, renderBookingWav),
        )
      : undefined);
  const beginNativeDialogue =
    sessionBindingResolver && voiceApiClient && options.nativeDialogueProvider
      ? createNativeDialogueInputStarter(
          sessionBindingResolver,
          new VoiceCallTurnCoordinator(
            options.nativeDialogueProvider,
            undefined,
            undefined,
            true,
            voiceApiClient,
          ),
        )
      : undefined;
  const fallbackOutput = options.nativeVoiceOutputAuthority;
  const statusAuthority =
    voiceApiClient && renderBookingWav && beginNativeDialogue
      ? createNativeBookingStatusAuthority(voiceApiClient, renderBookingWav)
      : undefined;
  const readbackAuthority =
    voiceApiClient &&
    renderBookingWav &&
    bookingReadbackPlayer &&
    beginNativeDialogue
      ? createNativeBookingReadbackAuthority(voiceApiClient, renderBookingWav)
      : undefined;
  const eligibilityAuthority =
    voiceApiClient && renderBookingWav && beginNativeDialogue
      ? createNativeBookingEligibilityAuthority(
          voiceApiClient,
          renderBookingWav,
        )
      : undefined;
  const nativeOutput: NativeVoiceOutputAuthority | undefined = fallbackOutput
    ? async (request, signal) => {
        if (
          request.proposals.some(
            ({ proposal }) => proposal.name === "present_confirmation",
          )
        ) {
          if (
            !pbxGateway?.controller.bookingPlaybackContext(request.sessionId)
              ?.disclosureReady
          )
            return undefined;
          return readbackAuthority?.(request, signal);
        }
        if (
          request.proposals.some(
            ({ proposal }) => proposal.name === "prepare_booking",
          )
        ) {
          return eligibilityAuthority?.(request, signal);
        }
        if (
          request.proposals.some(
            ({ proposal }) =>
              proposal.name === "list_bookings" ||
              proposal.name === "get_booking",
          )
        ) {
          return statusAuthority?.(request, signal);
        }
        return fallbackOutput(request, signal);
      }
    : undefined;
  const confirmationReadbackMode =
    process.env.VOICE_CONFIRMATION_READBACK_MODE?.trim().toLowerCase() ||
    "auto";
  const confirmationReadbackModeValid =
    confirmationReadbackMode === "auto" ||
    confirmationReadbackMode === "tts_only" ||
    confirmationReadbackMode === "native_duplex" ||
    confirmationReadbackMode === "disabled";
  const explicitConfirmationTtsProvider =
    process.env.VOICE_CONFIRMATION_TTS_PROVIDER?.trim().toLowerCase();
  const explicitConfirmationTtsRequested =
    Boolean(
      explicitConfirmationTtsProvider &&
      explicitConfirmationTtsProvider !== "auto",
    ) || Boolean(process.env.VOICE_CONFIRMATION_TTS_URL?.trim());
  const confirmationTtsComposition = composeConfirmationTtsProvider({
    env: process.env,
  });
  const explicitConfirmationTtsFailed =
    confirmationReadbackMode !== "native_duplex" &&
    explicitConfirmationTtsRequested &&
    !confirmationTtsComposition.productionCapable;
  const effectiveConfirmationWavRenderer =
    renderBookingWav ??
    (explicitConfirmationTtsRequested
      ? confirmationTtsComposition.adapter &&
        confirmationTtsComposition.productionCapable
        ? createConfirmationTtsWavRenderer(confirmationTtsComposition.adapter)
        : undefined
      : (createRuntimeConfirmationWavRenderer(
          media.providerFactory,
          media.productionCapable,
        ) ??
        (confirmationTtsComposition.adapter &&
        confirmationTtsComposition.productionCapable
          ? createConfirmationTtsWavRenderer(confirmationTtsComposition.adapter)
          : undefined)));
  const configuredNativeProvider = resolveConfiguredNativeVoiceProvider(
    process.env,
  );
  const canUseNativeDuplexReadback =
    confirmationReadbackModeValid &&
    confirmationReadbackMode !== "disabled" &&
    confirmationReadbackMode !== "tts_only" &&
    !explicitConfirmationTtsFailed &&
    nativeVoiceRouteDecision.enabled &&
    Boolean(nativeVoiceDuplexSessionFactory) &&
    (Boolean(options.nativeVoiceDuplexSessionFactory) ||
      nativeVoiceProviderSupportsDuplexReadback(configuredNativeProvider));
  const confirmationReadbackAudioPlayer =
    options.nativeConfirmationReadbackAudioPlayer ??
    (confirmationReadbackModeValid &&
    confirmationReadbackMode !== "disabled" &&
    confirmationReadbackMode !== "native_duplex" &&
    !explicitConfirmationTtsFailed &&
    pbxGateway &&
    effectiveConfirmationWavRenderer
      ? createPbxConfirmationReadbackAudioPlayer(
          pbxGateway,
          effectiveConfirmationWavRenderer,
        )
      : pbxGateway &&
          canUseNativeDuplexReadback &&
          nativeVoiceDuplexSessionFactory
        ? createNativeDuplexConfirmationReadbackAudioPlayer(
            pbxGateway,
            nativeVoiceDuplexSessionFactory,
          )
        : undefined);
  const playNativeConfirmationReadback =
    voiceApiClient && confirmationReadbackAudioPlayer
      ? createNativeConfirmationReadbackPlayer({
          voiceApiClient,
          playAudio: confirmationReadbackAudioPlayer,
        })
      : undefined;
  const confirmationReadbackUnavailableReason = playNativeConfirmationReadback
    ? undefined
    : !confirmationReadbackModeValid
      ? (confirmationTtsComposition.notCapableReason ??
        `Unsupported VOICE_CONFIRMATION_READBACK_MODE '${confirmationReadbackMode}'.`)
      : confirmationReadbackMode === "native_duplex" &&
          !canUseNativeDuplexReadback
        ? "Confirmation readback is set to native_duplex, but the configured native voice provider does not support programmatic duplex readback; configure OpenAI Realtime or a confirmation TTS provider."
        : (confirmationTtsComposition.notCapableReason ??
          "Native voice route is enabled, but confirmation readback playback is not configured; transactional confirmations cannot be armed.");
  const executeNativeToolCall = voiceApiClient
    ? createNativeToolCallExecutor(voiceApiClient, {
        confirmationReadbackAvailable: Boolean(playNativeConfirmationReadback),
        ...(confirmationReadbackUnavailableReason
          ? {
              confirmationReadbackUnavailableReason,
            }
          : {}),
      })
    : undefined;
  const nativeVoiceBridge = pbxGateway
    ? attachNativeVoiceCallBridge(pbxGateway, {
        decision: nativeVoiceRouteDecision,
        ...(voiceApiClient
          ? {
              providerRecovery: {
                api: voiceApiClient,
                signal: hostedAccessAbortController.signal,
              },
            }
          : {}),
        ...(nativeOutput ? { outputAuthority: nativeOutput } : {}),
        ...(bookingReadbackPlayer
          ? { playReadback: bookingReadbackPlayer }
          : {}),
        ...(beginNativeDialogue
          ? { beginDialogueInput: beginNativeDialogue }
          : {}),
        ...(executeNativeToolCall
          ? { executeToolCall: executeNativeToolCall }
          : {}),
        ...(playNativeConfirmationReadback
          ? { playConfirmationReadback: playNativeConfirmationReadback }
          : {}),
        ...(beforeNativeAttach ? { beforeAttach: beforeNativeAttach } : {}),
        ...(nativeVoiceDuplexSessionFactory
          ? { createDuplexSession: nativeVoiceDuplexSessionFactory }
          : {}),
      })
    : undefined;
  const callbackDirectory = process.env.VOICE_PBX_CALLBACK_NOTICE_DIR?.trim();
  const closeHandoffWorker =
    pbxGateway && voiceApiClient
      ? attachPbxHandoffWorker(
          pbxGateway,
          voiceApiClient,
          callbackDirectory
            ? createPbxCallbackPort(voiceApiClient, callbackDirectory)
            : undefined,
        )
      : undefined;

  const runtimeReadiness = computeVoiceRuntimeReadiness({
    nativeRouteEnabled: nativeVoiceRouteDecision.enabled,
    hasNativeDuplexSessionFactory: Boolean(nativeVoiceDuplexSessionFactory),
    hasPbxGateway: Boolean(pbxGateway),
    hasVoiceApiClient: Boolean(voiceApiClient),
    hasConfirmationReadbackPlayer: Boolean(playNativeConfirmationReadback),
    ...(confirmationReadbackUnavailableReason
      ? {
          confirmationReadbackNotCapableReason:
            confirmationReadbackUnavailableReason,
        }
      : {}),
  });

  const server = new MediaWorkerServer({
    pbxStatus: pbxGateway
      ? () => {
          const status = pbxGateway.status;
          return {
            ...status,
            pendingCarrierWork:
              status.pendingCarrierWork ||
              (pbxRecordingSource?.hasPendingPersistence ?? false),
          };
        }
      : undefined,
    drainPbx: pbxGateway
      ? async (timeoutMs) => {
          try {
            return await pbxGateway.drain(
              timeoutMs,
              () => pbxRecordingSource?.hasPendingPersistence ?? false,
            );
          } finally {
            try {
              closeHandoffWorker?.();
            } finally {
              try {
                nativeVoiceBridge?.close();
              } finally {
                pbxGateway.stop();
              }
            }
          }
        }
      : undefined,
    sessionComposer,
    sessionBindingResolver,
    recordingContinuation,
    recordingCheckpointPublisher: voiceApiClient,
    recordingConfirmationLedger,
    callAuthorityVerifier,
    voiceRuntimeProductionCapable: runtimeReadiness.productionCapable,
    voiceRuntimeNotCapableReason: runtimeReadiness.notCapableReason,
    // The configured continuation above consumes real fork/closure events,
    // durable journal metadata and immutable S3 readback. The legacy adapter
    // preserves the original unconfigured-source denial when no upstream
    // recording source is supplied; storage configuration alone is insufficient.
    recordingAdapter: createVoiceRecordingAdapter(),
  });

  if (
    isStrictVoiceMediaEnvironment() &&
    !process.env.VOICE_MEDIA_INTERNAL_KEY
  ) {
    console.error(
      "[voice-media-worker] VOICE_MEDIA_INTERNAL_KEY is not set in a staging/production environment; " +
        "/drain, /sessions, /recording/finalize and the WebSocket upgrade will refuse every request until it is configured.",
    );
  }
  if (
    !runtimeReadiness.productionCapable &&
    runtimeReadiness.notCapableReason
  ) {
    console.warn(
      `[voice-media-worker] ${runtimeReadiness.notCapableReason} /ready will report not-ready.`,
    );
  }
  if (!callAuthorityVerifier)
    console.warn(
      "[voice-media-worker] No call-authority verifier is configured; admission and finalization remain unavailable until the external call/line authority is supplied.",
    );
  if (!pbxGateway)
    console.warn(
      "[voice-media-worker] No PBX/ARI gateway is configured; this worker will never receive ARI events or ExternalMedia connections until VOICE_PBX_ARI_HTTP_BASE_URL/VOICE_PBX_ARI_WS_BASE_URL/VOICE_PBX_ARI_USERNAME/VOICE_PBX_ARI_PASSWORD/VOICE_PBX_STASIS_APP_NAME/VOICE_PBX_CARRIER_ENDPOINT_NAME/VOICE_PBX_NEGOTIATED_FORMAT and VOICE_API_BASE_URL are all configured.",
    );
  if (!nativeVoiceRouteDecision.enabled) {
    console.warn(
      `[voice-media-worker] Native audio route disabled: ${nativeVoiceRouteDecision.reason}`,
    );
  } else if (!nativeVoiceDuplexSessionFactory) {
    console.warn(
      "[voice-media-worker] VOICE_NATIVE_ROUTE_ENABLED is 'true' but no native voice duplex-session factory is configured; the native audio route stays off until a verified provider account and real transport are wired (UV-EXEC-027/028).",
    );
  } else if (pbxGateway && voiceApiClient && !playNativeConfirmationReadback) {
    console.warn(
      `[voice-media-worker] Confirmation readback playback is not configured (${confirmationReadbackUnavailableReason}); transactional intents will fail closed and recommend human handoff.`,
    );
  }

  let draining = false;
  const handleShutdown = async (signal: string) => {
    if (draining) return;
    draining = true;
    hostedAccessAbortController.abort();
    console.log(
      `[voice-media-worker] Received ${signal}, starting graceful drain...`,
    );
    try {
      const result = await server.drain();
      console.log(
        `[voice-media-worker] Drain complete. Drained ${result.drainedSessions} sessions (timedOut: ${result.timedOut}). Exiting.`,
      );
      process.exit(0);
    } catch (err) {
      console.error("[voice-media-worker] Error during drain:", err);
      process.exit(1);
    }
  };

  process.on("SIGTERM", () => void handleShutdown("SIGTERM"));
  process.on("SIGINT", () => void handleShutdown("SIGINT"));

  const port = await server.start();
  pbxGateway?.start();
  console.log(
    `[voice-media-worker] Started on port ${port} (version: 0.1.0, env: ${process.env.NODE_ENV ?? "development"})`,
  );
}

if (require.main === module) {
  void main();
}

export function computeVoiceRuntimeReadiness(input: {
  nativeRouteEnabled: boolean;
  hasNativeDuplexSessionFactory: boolean;
  hasPbxGateway: boolean;
  hasVoiceApiClient: boolean;
  hasConfirmationReadbackPlayer: boolean;
  confirmationReadbackNotCapableReason?: string;
}): {
  productionCapable: boolean;
  notCapableReason: string | undefined;
} {
  if (!input.nativeRouteEnabled) {
    return {
      productionCapable: false,
      notCapableReason: "Native voice route is disabled.",
    };
  }
  if (
    !input.hasNativeDuplexSessionFactory ||
    !input.hasPbxGateway ||
    !input.hasVoiceApiClient
  ) {
    return {
      productionCapable: false,
      notCapableReason:
        "Native voice route is enabled, but required hosted native session factory, PBX gateway, or Voice API client is not configured.",
    };
  }
  if (!input.hasConfirmationReadbackPlayer) {
    return {
      productionCapable: false,
      notCapableReason:
        input.confirmationReadbackNotCapableReason ??
        "Native voice route is enabled, but confirmation readback playback is not configured; transactional confirmations cannot be armed.",
    };
  }
  return { productionCapable: true, notCapableReason: undefined };
}

export { main };
