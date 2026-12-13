import type { RecordingContinuation } from "../recording/recording-continuation";
import {
  voiceRecordingManifestRefSchema,
  voiceRecordingScopeSchema,
  type VoiceRecordingAdmission,
} from "@drts/contracts";
import type { RecordingConfirmationLedger } from "../recording/confirmed-manifest";
import type { VoiceApiClient } from "./voice-api-client";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { Duplex } from "node:stream";
import { EventEmitter } from "node:events";
import {
  completeWebSocketHandshake,
  DEFAULT_WS_MAX_PAYLOAD_BYTES,
  WebSocketServerChannel,
} from "./websocket-channel";
import type { MediaRecordingAdapter } from "../recording/media-recording-adapter";
import { isStrictVoiceMediaEnvironment } from "./environment";
import { VoiceMediaAuthError, verifyVoiceMediaCaller } from "./internal-auth";
import {
  recordingScopesMatch,
  VoiceMediaSessionAuthority,
  VoiceMediaSessionAuthorityError,
} from "./session-authority";
import {
  VoiceCallAuthorityError,
  type VoiceCallAuthorityClaims,
  type VoiceCallAuthorityVerifier,
} from "./call-authority";
import type { VoiceSessionComposer } from "./session-composer";
import type { PbxGatewayStatus } from "../pbx/pbx-gateway";
import type {
  VoiceSessionBinding,
  VoiceSessionBindingResolver,
} from "../dialogue/voice-session-binding";

/** Default cap on a single HTTP control-plane request body (`/sessions`,
 * `/recording/finalize`). These carry JSON metadata, never raw audio, so this
 * is generous headroom against a peer streaming an unbounded body rather than
 * a realistic payload size. */
export const DEFAULT_HTTP_MAX_BODY_BYTES = 1_048_576; // 1 MiB

class PayloadTooLargeError extends Error {}

type RecordingCheckpointPublisher = Pick<
  VoiceApiClient,
  "createRecordingCheckpoint"
> &
  Partial<Pick<VoiceApiClient, "acceptPbxBookingConfirmation">>;

function waitForDrainWork(
  work: Promise<void> | undefined,
  deadline?: Promise<true>,
): Promise<boolean> {
  if (!work) return Promise.resolve(false);
  const completed = work.then(() => false);
  return deadline ? Promise.race([completed, deadline]) : completed;
}

export interface MediaWorkerServerConfig {
  port?: number | undefined;
  host?: string | undefined;
  maxConcurrentSessions?: number | undefined;
  wsTimeoutMs?: number | undefined;
  drainTimeoutMs?: number | undefined;
  /** Quiesce carrier ingress immediately and report whether callers exceeded the drain budget. */
  drainPbx?: ((timeoutMs: number) => Promise<boolean>) | undefined;
  pbxStatus?: (() => PbxGatewayStatus) | undefined;
  serviceVersion?: string | undefined;
  recordingAdapter?: MediaRecordingAdapter | undefined;
  recordingContinuation?: RecordingContinuation | undefined;
  recordingConfirmationLedger?: RecordingConfirmationLedger | undefined;
  recordingCheckpointPublisher?: RecordingCheckpointPublisher | undefined;
  /** Shared secret callers must present via the `x-drts-internal-key` header
   * to reach `/drain`, `/sessions`, `/recording/finalize`, or open a
   * WebSocket session. Defaults to `VOICE_MEDIA_INTERNAL_KEY`. */
  internalKey?: string | undefined;
  /** Accepted alongside `internalKey` during a key rotation window.
   * Defaults to `VOICE_MEDIA_INTERNAL_KEY_PREVIOUS`. */
  internalKeyPrevious?: string | undefined;
  maxHttpBodyBytes?: number | undefined;
  maxWsFrameBytes?: number | undefined;
  /** Whether this worker's composed CTI/ASR/TTS/recording providers are
   * actually production-capable (see each provider's `isProductionCapable`).
   * Defaults to `false`: today no provider in this worker is wired to a real
   * vendor, so `/ready` must not claim otherwise in a strict environment. */
  voiceRuntimeProductionCapable?: boolean | undefined;
  voiceRuntimeNotCapableReason?: string | undefined;
  /** How long a `POST /sessions` grant remains attachable before it must be
   * consumed by the WebSocket upgrade. Defaults to `VOICE_MEDIA_SESSION_GRANT_TTL_MS`
   * or 30s; kept short since the grant is meant to be redeemed immediately
   * by the same orchestrator call that just admitted the session. */
  sessionGrantTtlMs?: number | undefined;
  /** Resolves and validates the caller-presented call-authority token on
   * `POST /sessions` and `POST /recording/finalize`. No production
   * implementation is composed by default (see
   * docs/04-uat/audit-voice-runtime-20261002.md) -- without one, this
   * worker refuses both routes rather than trusting the caller's own
   * declared `sessionId`/`scope`. */
  callAuthorityVerifier?: VoiceCallAuthorityVerifier | undefined;
  /** Wires each attached session's binary/control frames to a real ASR/TTS
   * composition (see `./session-composer`). Without one, the worker still
   * admits sessions and negotiates the WebSocket, but nothing ever
   * transcribes or synthesizes anything for them. */
  sessionComposer?: VoiceSessionComposer | undefined;
  /** Resolves this admitted session's trusted `VoiceSessionBinding`
   * (AUDIT-VOICE-APPLICATION-WIRING-20261003 R4-entry) -- without one,
   * `POST /sessions` admission behaves exactly as before: every attached
   * session stays on the fixture-only persistence path. */
  sessionBindingResolver?: VoiceSessionBindingResolver | undefined;
}

export interface MediaSessionRecord {
  sessionId: string;
  connectedAt: string;
  channel?: WebSocketServerChannel | undefined;
  metadata?: Record<string, unknown> | undefined;
  /** Resolved during `POST /sessions` admission, before the WebSocket
   * upgrade ever reaches `sessionComposer.attach` -- `undefined` whenever
   * no `sessionBindingResolver` is configured, or it rejected for this
   * session id (see that resolver's own doc for why that must never fail
   * admission itself). */
  binding?: VoiceSessionBinding | undefined;
  /** R12 (Codex reopen, canonical 2026-10-03T17:41:28Z): the
   * call-authority epoch THIS record was admitted under, set as soon as
   * `issueGrant` accepts it. `grant.expired`'s listener uses this to
   * confirm the activeSessions entry it is about to reap is still the
   * exact reservation that specific (sessionId, epoch) grant belongs to
   * -- never a later admission that has since reused the same session
   * id with a strictly higher epoch. `undefined` for a record admitted
   * outside the HTTP/authority flow (programmatic `admitSession` with no
   * grant at all). */
  epoch?: number | undefined;
}

export class MediaWorkerServer extends EventEmitter {
  private readonly config: {
    port: number;
    host: string;
    maxConcurrentSessions: number;
    wsTimeoutMs: number;
    drainTimeoutMs: number;
    serviceVersion: string;
    internalKey: string | undefined;
    internalKeyPrevious: string | undefined;
    maxHttpBodyBytes: number;
    maxWsFrameBytes: number;
    voiceRuntimeProductionCapable: boolean;
    voiceRuntimeNotCapableReason: string;
  };
  private readonly server: Server;
  private readonly activeSessions = new Map<string, MediaSessionRecord>();
  private readonly sessionAuthority: VoiceMediaSessionAuthority;
  private readonly sessionGrantTtlMs: number;
  private isDraining = false;
  private isStopping = false;
  private drainResult?: Promise<{ drainedSessions: number; timedOut: boolean }>;
  private readonly drainPbx: MediaWorkerServerConfig["drainPbx"];
  private readonly pbxStatus: MediaWorkerServerConfig["pbxStatus"];
  private totalAdmitted = 0;
  private isRunning = false;
  private recordingAdapter?: MediaRecordingAdapter | undefined;
  private readonly recordingContinuation?: RecordingContinuation | undefined;
  private readonly recordingConfirmationLedger?:
    | RecordingConfirmationLedger
    | undefined;
  private readonly recordingCheckpointPublisher?:
    | RecordingCheckpointPublisher
    | undefined;
  private readonly callAuthorityVerifier:
    | VoiceCallAuthorityVerifier
    | undefined;
  private readonly sessionComposer: VoiceSessionComposer | undefined;
  private readonly sessionBindingResolver:
    | VoiceSessionBindingResolver
    | undefined;

  constructor(config?: MediaWorkerServerConfig) {
    super();
    this.drainPbx = config?.drainPbx;
    this.pbxStatus = config?.pbxStatus;
    this.recordingAdapter = config?.recordingAdapter;
    this.recordingContinuation = config?.recordingContinuation;
    this.recordingConfirmationLedger = config?.recordingConfirmationLedger;
    this.recordingCheckpointPublisher = config?.recordingCheckpointPublisher;
    this.callAuthorityVerifier = config?.callAuthorityVerifier;
    this.sessionComposer = config?.sessionComposer;
    this.sessionBindingResolver = config?.sessionBindingResolver;
    this.sessionComposer?.on("session.event", (event: unknown) => {
      this.emit("session.event", event);
    });
    this.sessionGrantTtlMs =
      config?.sessionGrantTtlMs ??
      Number(process.env.VOICE_MEDIA_SESSION_GRANT_TTL_MS ?? 30_000);
    this.sessionAuthority = new VoiceMediaSessionAuthority(
      this.sessionGrantTtlMs,
    );
    // A grant that is never consumed before its TTL (expired, never
    // attached, or a failed handshake that never retries) must not hold its
    // reserved slot forever -- free it as soon as the authority gives up on
    // it, so a replacement session can be admitted.
    this.sessionAuthority.on(
      "grant.expired",
      ({ sessionId, epoch }: { sessionId: string; epoch: number }) => {
        const session = this.activeSessions.get(sessionId);
        // R12 (Codex reopen, canonical 2026-10-03T17:41:28Z): this
        // listener fires asynchronously, after the grant's own TTL
        // elapses -- by then a REPLACEMENT admission can already have
        // reused this same `sessionId` with a strictly higher epoch
        // (`VoiceMediaSessionAuthority.issueGrant` permits exactly that).
        // Reaping purely on `!session.channel` would then delete the
        // replacement's still-pending reservation instead of the actual
        // expired one. Only reap the record this specific expired grant
        // actually belongs to.
        if (session && session.epoch === epoch && !session.channel) {
          this.activeSessions.delete(sessionId);
          this.emit("session.closed", {
            sessionId,
            code: 1008,
            reason: "grant_expired",
          });
        }
      },
    );
    this.config = {
      port:
        config?.port ??
        Number(process.env.VOICE_MEDIA_PORT ?? process.env.PORT ?? 3002),
      host: config?.host ?? "0.0.0.0",
      maxConcurrentSessions:
        config?.maxConcurrentSessions ??
        Number(process.env.VOICE_MEDIA_MAX_CONCURRENT_SESSIONS ?? 100),
      wsTimeoutMs:
        config?.wsTimeoutMs ??
        Number(
          process.env.VOICE_MEDIA_WS_TIMEOUT_SECONDS
            ? Number(process.env.VOICE_MEDIA_WS_TIMEOUT_SECONDS) * 1000
            : 300_000,
        ),
      drainTimeoutMs:
        config?.drainTimeoutMs ??
        Number(
          process.env.VOICE_MEDIA_DRAIN_TIMEOUT_SECONDS
            ? Number(process.env.VOICE_MEDIA_DRAIN_TIMEOUT_SECONDS) * 1000
            : 15_000,
        ),
      serviceVersion: config?.serviceVersion ?? "0.1.0",
      internalKey: config?.internalKey ?? process.env.VOICE_MEDIA_INTERNAL_KEY,
      internalKeyPrevious:
        config?.internalKeyPrevious ??
        process.env.VOICE_MEDIA_INTERNAL_KEY_PREVIOUS,
      maxHttpBodyBytes:
        config?.maxHttpBodyBytes ??
        Number(
          process.env.VOICE_MEDIA_HTTP_MAX_BODY_BYTES ??
            DEFAULT_HTTP_MAX_BODY_BYTES,
        ),
      maxWsFrameBytes:
        config?.maxWsFrameBytes ??
        Number(
          process.env.VOICE_MEDIA_WS_MAX_FRAME_BYTES ??
            DEFAULT_WS_MAX_PAYLOAD_BYTES,
        ),
      voiceRuntimeProductionCapable:
        config?.voiceRuntimeProductionCapable ?? false,
      voiceRuntimeNotCapableReason:
        config?.voiceRuntimeNotCapableReason ??
        "No production-capable CTI/ASR/TTS/recording provider is wired into this worker (see docs/04-uat/audit-voice-runtime-20261002.md).",
    };

    this.server = createServer((req, res) => this.handleHttpRequest(req, res));
    this.server.on("upgrade", (req: IncomingMessage, socket: Duplex) => {
      void this.handleUpgrade(req, socket).catch(() => socket.destroy());
    });
  }

  get port(): number {
    return this.config.port;
  }

  get draining(): boolean {
    return this.isDraining;
  }

  get running(): boolean {
    return this.isRunning;
  }

  get sessionCount(): number {
    return this.activeSessions.size;
  }

  get admittedCount(): number {
    return this.totalAdmitted;
  }

  get httpServer(): Server {
    return this.server;
  }

  async start(): Promise<number> {
    if (this.isRunning) return this.config.port;

    return new Promise<number>((resolve, reject) => {
      this.server.on("error", reject);
      this.server.listen(this.config.port, this.config.host, () => {
        this.isRunning = true;
        this.server.removeListener("error", reject);
        const addr = this.server.address();
        const resolvedPort =
          typeof addr === "object" && addr ? addr.port : this.config.port;
        this.config.port = resolvedPort;
        this.emit("ready", { port: resolvedPort });
        resolve(resolvedPort);
      });
    });
  }

  /**
   * Gracefully drains the server:
   * 1. Marks server as draining (/ready immediately returns 503 to signal LB).
   * 2. Rejects new session admissions.
   * 3. Notifies existing sessions and allows in-flight audio/processing to complete.
   * 4. Closes server after all sessions finish or drain timeout expires.
   */
  drain(
    customTimeoutMs?: number,
  ): Promise<{ drainedSessions: number; timedOut: boolean }> {
    if (this.drainResult) return this.drainResult;
    if (this.isStopping)
      return Promise.resolve({ drainedSessions: 0, timedOut: false });

    this.isDraining = true;
    const timeout = customTimeoutMs ?? this.config.drainTimeoutMs;
    const initialSessionCount = this.activeSessions.size;
    const pbxDrain = this.drainPbx?.(timeout) ?? Promise.resolve(false);
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<true>((resolve) => {
      timeoutTimer = setTimeout(() => resolve(true), timeout);
    });
    this.drainResult = this.finishDrain(
      initialSessionCount,
      pbxDrain,
      deadline,
    ).finally(() => clearTimeout(timeoutTimer));
    this.emit("draining");
    return this.drainResult;
  }

  private async finishDrain(
    initialSessionCount: number,
    pbxDrain: Promise<boolean>,
    deadline: Promise<true>,
  ) {
    let mediaTimedOut = false;
    let pbxTimedOut = false;
    try {
      [mediaTimedOut, pbxTimedOut] = await Promise.all([
        this.drainSessions(deadline),
        pbxDrain,
      ]);
    } finally {
      const shutdownTimedOut = await this.finishStop(deadline, mediaTimedOut);
      mediaTimedOut ||= shutdownTimedOut;
    }
    const timedOut = mediaTimedOut || pbxTimedOut;
    if (timedOut)
      console.warn("[voice-media-worker] Graceful drain reached its deadline", {
        mediaTimedOut,
        pbxTimedOut,
      });
    return { drainedSessions: initialSessionCount, timedOut };
  }

  private async drainSessions(deadline: Promise<true>): Promise<boolean> {
    // Send drain/closing notice to active WebSocket channels
    for (const session of this.activeSessions.values()) {
      if (session.channel && !session.channel.destroyed) {
        session.channel.sendText(
          JSON.stringify({
            type: "server.draining",
            reason: "worker_shutdown",
          }),
        );
      }
    }

    // Provider final audio and peer shutdown share the configured budget.
    if (await waitForDrainWork(this.sessionComposer?.drain(), deadline))
      return true;
    if (this.activeSessions.size === 0) return false;

    let checkInterval: ReturnType<typeof setInterval> | undefined;
    try {
      const peersClosed = new Promise<void>((resolve) => {
        checkInterval = setInterval(() => {
          if (this.activeSessions.size === 0) resolve();
        }, 50);
      });
      return await waitForDrainWork(peersClosed, deadline);
    } finally {
      clearInterval(checkInterval);
    }
  }

  async stop(): Promise<void> {
    if (this.drainResult) {
      await this.drainResult;
      return;
    }
    this.isDraining = true;
    this.isStopping = true;
    await this.sessionComposer?.drain();
    await this.finishStop();
  }

  private async finishStop(
    deadline?: Promise<true>,
    mediaTimedOut = false,
  ): Promise<boolean> {
    this.isStopping = true;
    for (const session of this.activeSessions.values()) {
      if (session.channel && !session.channel.destroyed) {
        session.channel.close(
          mediaTimedOut ? 1001 : 1000,
          mediaTimedOut ? "Server drain timeout reached" : "Server stopping",
        );
      }
    }
    this.activeSessions.clear();

    // Closing each channel can start additional ASR teardown. Direct stop
    // awaits it fully, while a drain waits only for its remaining time.
    const closesTimedOut = await waitForDrainWork(
      this.sessionComposer?.awaitPendingCloses(),
      deadline,
    );
    if (!this.isRunning) return closesTimedOut;

    const listenerClosed = new Promise<void>((resolve, reject) => {
      this.server.close((err) => {
        this.isRunning = false;
        if (err) reject(err);
        else resolve();
      });
    });
    const listenerTimedOut = await waitForDrainWork(listenerClosed, deadline);
    if (listenerTimedOut) this.server.closeAllConnections();
    return closesTimedOut || listenerTimedOut;
  }

  /**
   * Programmatic admission for a media session (used by HTTP or internal coordinator).
   */
  admitSession(
    sessionId: string,
    metadata?: Record<string, unknown> | undefined,
  ): MediaSessionRecord {
    if (this.isDraining) {
      throw new Error(
        "MEDIA_WORKER_DRAINING: Server is draining; cannot admit new sessions",
      );
    }
    if (this.activeSessions.has(sessionId)) {
      // Without this guard, a second caller presenting the same sessionId
      // (via `/sessions` or the WS upgrade) would silently overwrite the
      // active session record -- orphaning the first caller's channel (it
      // would no longer be reachable from `closeSession`/`drain`) and letting
      // one caller take over bookkeeping for a session it never admitted.
      throw new Error(
        "MEDIA_WORKER_SESSION_ID_CONFLICT: Session id is already active",
      );
    }
    if (this.activeSessions.size >= this.config.maxConcurrentSessions) {
      throw new Error(
        "MEDIA_WORKER_CAPACITY_EXCEEDED: Maximum concurrent sessions reached",
      );
    }

    const session: MediaSessionRecord = {
      sessionId,
      connectedAt: new Date().toISOString(),
      ...(metadata !== undefined ? { metadata } : {}),
    };
    this.activeSessions.set(sessionId, session);
    this.totalAdmitted++;
    this.emit("session.admitted", session);
    return session;
  }

  /**
   * AUDIT-VOICE-APPLICATION-WIRING-20261003 R4-entry: the real production
   * attempt to resolve this admitted session's `VoiceSessionBinding` --
   * `sessionComposer.attach()`'s `binding` parameter previously had no
   * caller at all outside tests.
   *
   * No `sessionBindingResolver` configured at all is the explicit,
   * separate fixture-only isolation decision (see `./dialogue/
   * voice-session-binding.ts`'s own doc) and returns `undefined` without
   * ever calling a resolver. Once one IS configured, a rejection is a real
   * trusted-admission failure and is now propagated to the caller (Codex
   * reopen round 18: previously this swallowed every rejection and
   * returned `undefined`, which let `POST /sessions` fall back to
   * unbound fixture persistence behind a successful `201` -- exactly the
   * "configured trusted admission failure must block, not no-op" defect
   * this task's acceptance forbids).
   */
  private async resolveSessionBinding(
    voiceSessionId: string,
  ): Promise<VoiceSessionBinding | undefined> {
    if (!this.sessionBindingResolver) return undefined;
    // R12 (Codex reopen, canonical 2026-10-03T17:41:28Z): this resolver
    // call previously passed no signal/deadline at all even though the
    // interface supports one -- an uncooperative/hung upstream call could
    // hold this admission attempt open indefinitely, well past its own
    // grant's TTL, which is exactly what let a replacement admission for
    // the same session id race ahead of it. Bound it to the same TTL the
    // grant this attempt holds is already fenced by, so a hang here is
    // cancelled on the same timescale instead of staying outstanding
    // forever.
    //
    // R11/R12 boundedness residual (Codex reopen, canonical
    // 2026-10-03T19:24:15Z): merely aborting `controller.signal` and
    // trusting `this.sessionBindingResolver.resolve` to actually respect
    // it is not a bound at all against an uncooperative implementation --
    // an `await` only ever settles when the awaited promise itself
    // settles, and a resolver that ignores (or never checks) `signal`
    // leaves this call pending forever regardless of the timer firing.
    // Race the resolver call against this same signal's own `abort`
    // event, exactly like `VoiceDialogueEngine.boundedStage` already does
    // for the engine's own stages, so this settles on schedule whether or
    // not the resolver cooperates. The orphaned resolver promise (if any)
    // keeps running harmlessly in the background -- never awaited again,
    // never allowed to mutate anything after this point.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.sessionGrantTtlMs);
    let onAbort: () => void = () => {};
    try {
      return await new Promise<VoiceSessionBinding | undefined>(
        (resolve, reject) => {
          onAbort = () =>
            reject(
              new Error(
                "voice_session_binding_resolution_timed_out: resolver did not settle within sessionGrantTtlMs.",
              ),
            );
          if (controller.signal.aborted) {
            onAbort();
            return;
          }
          controller.signal.addEventListener("abort", onAbort, {
            once: true,
          });
          this.sessionBindingResolver!.resolve(
            voiceSessionId,
            controller.signal,
          ).then(resolve, reject);
        },
      );
    } finally {
      clearTimeout(timer);
      controller.signal.removeEventListener("abort", onAbort);
    }
  }

  closeSession(
    sessionId: string,
    code = 1000,
    reason = "Normal closure",
  ): boolean {
    const session = this.activeSessions.get(sessionId);
    if (!session) return false;

    if (session.channel && !session.channel.destroyed) {
      session.channel.close(code, reason);
    }
    this.activeSessions.delete(sessionId);
    this.emit("session.closed", { sessionId, code, reason });
    return true;
  }

  getRecordingAdapter(): MediaRecordingAdapter | undefined {
    return this.recordingAdapter;
  }

  setRecordingAdapter(adapter: MediaRecordingAdapter): void {
    this.recordingAdapter = adapter;
  }

  /** Throws `VoiceMediaAuthError` when the caller may not reach an
   * operational route (`/drain`, `/sessions`, `/recording/finalize`) or open
   * a WebSocket session. See `./internal-auth` for the fail-closed rules. */
  private authenticateCaller(
    headers: Readonly<Record<string, string | string[] | undefined>>,
  ): void {
    verifyVoiceMediaCaller(headers, {
      configuredKey: this.config.internalKey,
      previousKey: this.config.internalKeyPrevious,
    });
  }

  private respondAuthError(res: ServerResponse, err: unknown): void {
    if (err instanceof VoiceMediaAuthError) {
      res.statusCode = err.statusCode;
      res.end(JSON.stringify({ error: err.message, code: err.code }));
      return;
    }
    res.statusCode = 500;
    res.end(
      JSON.stringify({
        error: err instanceof Error ? err.message : String(err),
      }),
    );
  }

  /** Accumulates the request body, rejecting with `PayloadTooLargeError`
   * (and destroying the socket) the moment it exceeds `maxBytes`, instead of
   * buffering an unbounded body from a peer that never stops sending data. */
  private readBoundedBody(
    req: IncomingMessage,
    maxBytes: number,
  ): Promise<string> {
    return new Promise((resolve, reject) => {
      let body = "";
      let settled = false;
      req.on("data", (chunk: Buffer | string) => {
        if (settled) return;
        body += chunk;
        if (Buffer.byteLength(body) > maxBytes) {
          settled = true;
          body = "";
          // Drain (and discard) whatever the caller still sends instead of
          // destroying the socket outright, so the 413 response this
          // rejection triggers actually reaches the caller instead of
          // racing a connection reset.
          req.resume();
          reject(
            new PayloadTooLargeError(
              "Request body exceeds maximum allowed size",
            ),
          );
        }
      });
      req.on("end", () => {
        if (!settled) {
          settled = true;
          resolve(body);
        }
      });
      req.on("error", (err) => {
        if (!settled) {
          settled = true;
          reject(err);
        }
      });
    });
  }

  private handleHttpRequest(req: IncomingMessage, res: ServerResponse): void {
    const url = new URL(
      req.url ?? "/",
      `http://${req.headers.host ?? "localhost"}`,
    );
    const pathname = url.pathname;

    res.setHeader("Content-Type", "application/json");

    if (
      req.method === "GET" &&
      (pathname === "/health" || pathname === "/healthz")
    ) {
      res.statusCode = 200;
      res.end(
        JSON.stringify({
          status: "ok",
          service: "voice-media-worker",
          version: this.config.serviceVersion,
          uptimeSeconds: Math.floor(process.uptime()),
        }),
      );
      return;
    }

    if (
      req.method === "GET" &&
      (pathname === "/ready" || pathname === "/readyz")
    ) {
      if (
        isStrictVoiceMediaEnvironment() &&
        !this.config.voiceRuntimeProductionCapable
      ) {
        // A strict (staging/production) deployment must never report ready
        // while every CTI/ASR/TTS/recording provider composed into this
        // worker is a non-production-capable fixture -- that is exactly the
        // "looks deployed and healthy but cannot serve a real call" gap the
        // 2026-10-02 audit (F06) flagged.
        res.statusCode = 503;
        res.end(
          JSON.stringify({
            ready: false,
            reason: "voice_runtime_not_production_capable",
            detail: this.config.voiceRuntimeNotCapableReason,
          }),
        );
        return;
      }
      if (this.isDraining) {
        res.statusCode = 503;
        res.end(
          JSON.stringify({
            ready: false,
            reason: "draining",
            activeSessions: this.activeSessions.size,
          }),
        );
        return;
      }
      const pbx = this.pbxStatus?.();
      if (pbx && !pbx.ariConnected) {
        res.statusCode = 503;
        res.end(
          JSON.stringify({
            ready: false,
            reason: "pbx_event_stream_unavailable",
          }),
        );
        return;
      }
      if (this.activeSessions.size >= this.config.maxConcurrentSessions) {
        res.statusCode = 503;
        res.end(
          JSON.stringify({
            ready: false,
            reason: "capacity_exceeded",
            activeSessions: this.activeSessions.size,
            maxConcurrentSessions: this.config.maxConcurrentSessions,
          }),
        );
        return;
      }

      res.statusCode = 200;
      res.end(
        JSON.stringify({
          ready: true,
          activeSessions: this.activeSessions.size,
          maxConcurrentSessions: this.config.maxConcurrentSessions,
        }),
      );
      return;
    }

    if (req.method === "GET" && pathname === "/metrics/prometheus") {
      const pbx = this.pbxStatus?.();
      if (!pbx) {
        res.statusCode = 404;
        res.end(JSON.stringify({ error: "PBX metrics are unavailable" }));
        return;
      }
      const gauges = {
        drts_voice_pbx_ari_connected: Number(pbx.ariConnected),
        drts_voice_pbx_active_carrier_calls: pbx.activeCarrierCalls,
        drts_voice_pbx_draining: Number(pbx.draining),
        drts_voice_pbx_pending_carrier_work: Number(pbx.pendingCarrierWork),
      };
      res.statusCode = 200;
      res.setHeader("content-type", "text/plain; version=0.0.4; charset=utf-8");
      res.end(Object.entries(gauges).map(([name, value]) =>
        `# TYPE ${name} gauge
${name} ${value}
`
      ).join(""));
      return;
    }

    if (
      req.method === "GET" &&
      (pathname === "/status" || pathname === "/metrics")
    ) {
      res.statusCode = 200;
      res.end(
        JSON.stringify({
          service: "voice-media-worker",
          version: this.config.serviceVersion,
          running: this.isRunning,
          draining: this.isDraining,
          activeSessions: this.activeSessions.size,
          totalAdmitted: this.totalAdmitted,
          pbx: this.pbxStatus?.(),
          maxConcurrentSessions: this.config.maxConcurrentSessions,
          wsTimeoutMs: this.config.wsTimeoutMs,
          drainTimeoutMs: this.config.drainTimeoutMs,
          uptimeSeconds: Math.floor(process.uptime()),
        }),
      );
      return;
    }

    if (req.method === "POST" && pathname === "/drain") {
      try {
        this.authenticateCaller(req.headers);
      } catch (err) {
        this.respondAuthError(res, err);
        return;
      }
      res.statusCode = 202;
      res.end(JSON.stringify({ status: "drain_initiated" }));
      void this.drain().catch((error) => {
        console.error("[voice-media-worker] Graceful drain failed:", error);
      });
      return;
    }

    if (req.method === "POST" && pathname === "/sessions") {
      try {
        this.authenticateCaller(req.headers);
      } catch (err) {
        this.respondAuthError(res, err);
        return;
      }
      this.readBoundedBody(req, this.config.maxHttpBodyBytes)
        .then(async (body) => {
          try {
            // Operations-key-only is deliberately insufficient: the shared
            // key only proves "a trusted operator of this worker," never
            // which specific brand/call/recording this request is entitled
            // to. `sessionId`/`scope` are never taken from this body --
            // only from claims resolved through a verified call-authority
            // token, which the caller cannot forge.
            if (!this.callAuthorityVerifier) {
              res.statusCode = 503;
              res.end(
                JSON.stringify({
                  error:
                    "No call-authority verifier is configured on this worker; refusing to admit a session.",
                  code: "VOICE_MEDIA_CALL_AUTHORITY_NOT_CONFIGURED",
                }),
              );
              return;
            }
            const parsed = body ? JSON.parse(body) : {};
            const callAuthorityToken =
              typeof parsed.callAuthorityToken === "string"
                ? parsed.callAuthorityToken
                : undefined;
            if (!callAuthorityToken) {
              res.statusCode = 401;
              res.end(
                JSON.stringify({
                  error: "callAuthorityToken is required.",
                  code: "VOICE_MEDIA_CALL_AUTHORITY_TOKEN_REQUIRED",
                }),
              );
              return;
            }
            let claims: VoiceCallAuthorityClaims;
            try {
              claims = await this.callAuthorityVerifier.verifySessionAuthority(
                callAuthorityToken,
                "admit",
              );
            } catch (err) {
              res.statusCode = 403;
              res.end(
                JSON.stringify({
                  error: err instanceof Error ? err.message : String(err),
                  code:
                    err instanceof VoiceCallAuthorityError
                      ? err.code
                      : "VOICE_MEDIA_CALL_AUTHORITY_DENIED",
                }),
              );
              return;
            }

            const session = this.admitSession(
              claims.sessionId,
              parsed.metadata,
            );
            let grant: { token: string; epoch: number; expiresAt: number };
            try {
              grant = this.sessionAuthority.issueGrant(
                claims.sessionId,
                claims.principalId,
                claims.scope,
                claims.epoch,
              );
            } catch (err) {
              this.activeSessions.delete(claims.sessionId);
              throw err;
            }
            // R12: tags this exact reservation with the epoch it was just
            // granted under, so every later check in this handler (and
            // the `grant.expired` listener above) can tell this record
            // apart from any later admission that reuses the same
            // `sessionId` with a strictly higher epoch.
            session.epoch = grant.epoch;
            // Computed from `session` before `resolveSessionBinding` below
            // can attach a `binding` to that same record -- this response's
            // wire shape is unrelated to, and must not change because of,
            // this worker's own internal admission bookkeeping.
            const responseBody = JSON.stringify({
              status: "admitted",
              session,
              grant: {
                token: grant.token,
                epoch: grant.epoch,
                expiresAt: grant.expiresAt,
              },
            });
            // Awaited here, before responding, so the WebSocket upgrade
            // this response's caller sends next (which reads
            // `session.binding` synchronously, see `handleUpgrade`) never
            // races an admission that is still resolving it (AUDIT-VOICE-
            // APPLICATION-WIRING-20261003 R4-entry). A resolver configured
            // but rejecting is now a fail-closed admission failure --
            // never a silent fixture-only downgrade behind a `201` -- and
            // cleans up the grant/session this attempt already reserved,
            // same as the `issueGrant` failure above.
            let binding: VoiceSessionBinding | undefined;
            try {
              binding = await this.resolveSessionBinding(claims.sessionId);
              // R4-entry (Codex reopen, canonical 2026-10-03T17:41:28Z): a
              // resolver can return successfully while still handing back
              // a binding for a DIFFERENT session/scope than the one the
              // verified `claims` just admitted -- nothing upstream of
              // this point checks that, and `VoiceCallTurnCoordinator`'s
              // own restoration later trusts whatever binding it was
              // attached with, not the authority-admitted session. Treat
              // a mismatch exactly like a resolver rejection: fail the
              // admission closed rather than silently attach a foreign
              // binding behind a successful `201`.
              if (binding && binding.voiceSessionId !== claims.sessionId) {
                throw new Error(
                  `resolved VoiceSessionBinding.voiceSessionId '${binding.voiceSessionId}' does not match the authority-admitted session '${claims.sessionId}'`,
                );
              }
              if (
                binding &&
                claims.scope &&
                (binding.brandId !== claims.scope.brandId ||
                  binding.callId !== claims.scope.callId)
              ) {
                throw new Error(
                  `resolved VoiceSessionBinding brand/call '${binding.brandId}/${binding.callId}' does not match the authority-admitted recording context '${claims.scope.brandId}/${claims.scope.callId}'`,
                );
              }
              if (this.recordingContinuation && claims.scope) {
                const issued = this.sessionAuthority.getRecordingAdmission(
                  claims.sessionId,
                );
                if (!issued || issued.state !== "pending")
                  throw new Error(
                    "voice_recording_pending_admission_unavailable",
                  );
                await this.recordingContinuation.recordAdmission(
                  claims.sessionId,
                  claims.scope,
                  {
                    admissionId: issued.admissionId,
                    principalId: issued.principalId,
                    epoch: issued.epoch,
                  },
                  "admission",
                );
                const current = this.sessionAuthority.getRecordingAdmission(
                  claims.sessionId,
                );
                if (
                  !current ||
                  current.state !== "pending" ||
                  current.admissionId !== issued.admissionId
                )
                  throw new Error(
                    "voice_recording_admission_expired_or_superseded",
                  );
              }
            } catch (err) {
              // R12 (Codex reopen, canonical 2026-10-03T17:41:28Z): only
              // clean up THIS attempt's own reservation/grant. While the
              // `resolveSessionBinding` await above was in flight, this
              // grant could already have expired and been reaped, with a
              // replacement admission reusing the same `sessionId` under
              // a strictly higher epoch -- that replacement's reservation
              // and grant are a different attempt entirely and must never
              // be torn down just because THIS attempt is now failing.
              if (this.activeSessions.get(claims.sessionId) === session) {
                this.activeSessions.delete(claims.sessionId);
                this.sessionAuthority.release(claims.sessionId);
              }
              throw new VoiceMediaSessionAuthorityError(
                "VOICE_MEDIA_SESSION_BINDING_FAILED",
                `Could not resolve a trusted VoiceSessionBinding for session '${claims.sessionId}': ` +
                  `${err instanceof Error ? err.message : String(err)}`,
              );
            }
            // R12 (Codex reopen round 18): the grant issued above has a TTL
            // and can be reaped (`grant.expired`, see the constructor's
            // listener) or drained away while the await above was in
            // flight. Sending the already-built `responseBody` at that
            // point would hand the caller a `201` for a grant/session that
            // no longer exists -- the immediate WS upgrade it triggers
            // would then always fail. Re-validate the session is still
            // live and the grant still exactly what was issued before
            // declaring success; the caller cannot have made this request
            // since, since it is still awaiting this very POST's response.
            // R12 (Codex reopen, canonical 2026-10-03T17:41:28Z):
            // identity, not mere existence -- a REPLACEMENT admission can
            // have reused this `sessionId` (after this attempt's own
            // grant expired and was reaped) while the binding resolution
            // above was in flight. `activeSessions.get` returning some
            // record is not proof it is THIS attempt's own reservation;
            // only an exact object-identity match is. A mismatch must
            // fail this attempt closed WITHOUT touching the replacement's
            // reservation or grant -- releasing by id here previously
            // tore down a live, unrelated admission that owns that id now.
            const stillLive = this.activeSessions.get(claims.sessionId);
            if (stillLive !== session) {
              if (!stillLive) {
                this.sessionAuthority.release(claims.sessionId);
              }
              throw new VoiceMediaSessionAuthorityError(
                "VOICE_MEDIA_SESSION_ADMISSION_EXPIRED",
                "Session admission expired or was withdrawn while resolving trusted binding; retry admission.",
              );
            }
            stillLive.binding = binding;
            res.statusCode = 201;
            res.end(responseBody);
          } catch (err) {
            const errorMsg = err instanceof Error ? err.message : String(err);
            res.statusCode =
              err instanceof VoiceMediaSessionAuthorityError &&
              (err.code === "VOICE_MEDIA_SESSION_EPOCH_STALE" ||
                err.code === "VOICE_MEDIA_SESSION_BINDING_FAILED" ||
                err.code === "VOICE_MEDIA_SESSION_ADMISSION_EXPIRED")
                ? 409
                : err instanceof VoiceMediaSessionAuthorityError
                  ? 400
                  : errorMsg.includes("DRAINING") ||
                      errorMsg.includes("CAPACITY")
                    ? 503
                    : errorMsg.includes("CONFLICT")
                      ? 409
                      : 400;
            res.end(
              JSON.stringify({
                error: errorMsg,
                ...(err instanceof VoiceMediaSessionAuthorityError
                  ? { code: err.code }
                  : {}),
              }),
            );
          }
        })
        .catch((err) => {
          if (err instanceof PayloadTooLargeError) {
            res.statusCode = 413;
            res.end(JSON.stringify({ error: err.message }));
            return;
          }
          res.statusCode = 400;
          res.end(
            JSON.stringify({
              error: err instanceof Error ? err.message : String(err),
            }),
          );
        });
      return;
    }

    if (
      req.method === "POST" &&
      (pathname === "/recording/checkpoints/read" ||
        pathname === "/recording/checkpoints/seal")
    ) {
      void this.handleRecordingCheckpoint(req, res, pathname.endsWith("/seal"));
      return;
    }

    if (req.method === "POST" && pathname === "/recording/finalize") {
      try {
        this.authenticateCaller(req.headers);
      } catch (err) {
        this.respondAuthError(res, err);
        return;
      }
      // Already-authorized recording work can finish while carrier sessions drain.
      if (this.isStopping) {
        res.statusCode = 503;
        res.end(JSON.stringify({ error: "Server is stopping" }));
        return;
      }
      this.readBoundedBody(req, this.config.maxHttpBodyBytes)
        .then(async (body) => {
          try {
            if (!this.recordingAdapter && !this.recordingContinuation) {
              res.statusCode = 503;
              res.end(
                JSON.stringify({
                  error:
                    "MediaRecordingAdapter is not configured on media worker server",
                }),
              );
              return;
            }
            const parsed = body ? JSON.parse(body) : {};
            const sessionId =
              typeof parsed.sessionId === "string" ? parsed.sessionId : "";
            if (!sessionId) {
              res.statusCode = 400;
              res.end(JSON.stringify({ error: "sessionId is required" }));
              return;
            }
            // Finalization is authorized separately from admission: holding
            // the shared operations key and knowing a previously-admitted
            // sessionId is not enough on its own to seal that session's
            // recording. The caller must present a call-authority token
            // that re-resolves to this exact session id and the epoch
            // currently bound for it -- a token for a superseded/fenced
            // epoch, or for an unrelated session, is rejected here even if
            // it was once valid.
            if (!this.callAuthorityVerifier) {
              res.statusCode = 503;
              res.end(
                JSON.stringify({
                  error:
                    "No call-authority verifier is configured on this worker; refusing to finalize a recording.",
                  code: "VOICE_MEDIA_CALL_AUTHORITY_NOT_CONFIGURED",
                }),
              );
              return;
            }
            const callAuthorityToken =
              typeof parsed.callAuthorityToken === "string"
                ? parsed.callAuthorityToken
                : undefined;
            if (!callAuthorityToken) {
              res.statusCode = 401;
              res.end(
                JSON.stringify({
                  error: "callAuthorityToken is required.",
                  code: "VOICE_MEDIA_CALL_AUTHORITY_TOKEN_REQUIRED",
                }),
              );
              return;
            }
            let claims: VoiceCallAuthorityClaims;
            try {
              claims = await this.callAuthorityVerifier.verifySessionAuthority(
                callAuthorityToken,
                "finalize",
              );
            } catch (err) {
              res.statusCode = 403;
              res.end(
                JSON.stringify({
                  error: err instanceof Error ? err.message : String(err),
                  code:
                    err instanceof VoiceCallAuthorityError
                      ? err.code
                      : "VOICE_MEDIA_CALL_AUTHORITY_DENIED",
                }),
              );
              return;
            }
            if (claims.sessionId !== sessionId) {
              res.statusCode = 403;
              res.end(
                JSON.stringify({
                  error:
                    "Call-authority token does not resolve to this session id.",
                  code: "VOICE_MEDIA_CALL_AUTHORITY_SESSION_MISMATCH",
                }),
              );
              return;
            }

            let durableAdmission: VoiceRecordingAdmission | undefined;
            if (this.recordingContinuation && claims.scope) {
              try {
                durableAdmission =
                  await this.recordingContinuation.readAttachedAdmission(
                    sessionId,
                    claims.scope,
                  );
                if (
                  durableAdmission.principalId !== claims.principalId ||
                  durableAdmission.epoch !== claims.epoch
                )
                  throw new Error("voice_recording_authority_mismatch");
                this.sessionAuthority.restoreAttachedRecordingAuthority(
                  sessionId,
                  {
                    ...durableAdmission,
                    scope: claims.scope,
                  },
                );
              } catch {
                res.statusCode = 403;
                res.end(
                  JSON.stringify({
                    error:
                      "No canonical consumed recording authority for this session id",
                    code: "VOICE_MEDIA_SESSION_SCOPE_UNKNOWN",
                  }),
                );
                return;
              }
            }

            // The authoritative scope bound at POST /sessions time -- never
            // the caller's own `scope`/`closure`/`credential` claims in this
            // request body. A caller cannot finalize a recording for a
            // session it never legitimately admitted, nor substitute a
            // forged closure for the trusted ledger's answer.
            const scope =
              this.sessionAuthority.getAuthoritativeScope(sessionId);
            const boundEpoch =
              this.sessionAuthority.getAuthoritativeEpoch(sessionId);
            const boundPrincipal =
              this.sessionAuthority.getAuthoritativePrincipal(sessionId);
            if (
              !scope ||
              boundEpoch === undefined ||
              boundEpoch !== claims.epoch ||
              boundPrincipal !== claims.principalId
            ) {
              res.statusCode = 403;
              res.end(
                JSON.stringify({
                  error: "No authorized recording scope for this session id",
                  code: "VOICE_MEDIA_SESSION_SCOPE_UNKNOWN",
                }),
              );
              return;
            }
            // The finalize-specific token's OWN claims.scope must itself
            // authorize sealing this exact resource -- resolving to the
            // right session/epoch/principal is not, by itself, evidence the
            // caller holds finalize authority for the attached recording.
            // A token with no recording scope (not recording-eligible) or a
            // scope for a different brand/call/recording/leg must be
            // denied even though it is a genuine, unexpired, unrevoked
            // token for this exact session and epoch.
            if (!claims.scope || !recordingScopesMatch(claims.scope, scope)) {
              res.statusCode = 403;
              res.end(
                JSON.stringify({
                  error:
                    "Call-authority token does not authorize this recording scope",
                  code: "VOICE_MEDIA_CALL_AUTHORITY_SCOPE_MISMATCH",
                }),
              );
              return;
            }
            const segments = Array.isArray(parsed.segments)
              ? parsed.segments
              : [];
            const result = this.recordingContinuation
              ? await this.recordingContinuation.finalize(
                  sessionId,
                  scope,
                  durableAdmission,
                )
              : await this.recordingAdapter!.sealFinalRecording({
                  scope,
                  segments,
                });
            // Completed, not released: an authorized retry (lost response,
            // retried request) for this exact session/epoch must still
            // resolve this scope and reach the adapter's own reentrant
            // sealing, rather than failing closed as if no authority had
            // ever been granted.
            this.sessionAuthority.markCompleted(sessionId, claims.epoch);
            res.statusCode = 200;
            res.end(JSON.stringify({ status: "sealed", ...result }));
          } catch (err) {
            const errorMsg = err instanceof Error ? err.message : String(err);
            res.statusCode = 400;
            res.end(JSON.stringify({ error: errorMsg }));
          }
        })
        .catch((err) => {
          if (err instanceof PayloadTooLargeError) {
            res.statusCode = 413;
            res.end(JSON.stringify({ error: err.message }));
            return;
          }
          res.statusCode = 400;
          res.end(
            JSON.stringify({
              error: err instanceof Error ? err.message : String(err),
            }),
          );
        });
      return;
    }

    res.statusCode = 404;
    res.end(JSON.stringify({ error: "Not Found", path: pathname }));
  }

  private async handleRecordingCheckpoint(
    req: IncomingMessage,
    res: ServerResponse,
    seal: boolean,
  ): Promise<void> {
    const continuation = this.recordingContinuation;
    const ledger = this.recordingConfirmationLedger;
    const publisher = this.recordingCheckpointPublisher;
    if (
      this.isStopping ||
      !this.config.internalKey?.trim() ||
      !continuation ||
      !ledger ||
      (seal && !publisher)
    ) {
      res.statusCode = 503;
      res.end(
        JSON.stringify({ code: "VOICE_RECORDING_CHECKPOINT_UNAVAILABLE" }),
      );
      return;
    }
    try {
      this.authenticateCaller(req.headers);
    } catch (error) {
      this.respondAuthError(res, error);
      return;
    }
    const authorization = req.headers.authorization;
    const credential =
      typeof authorization === "string" ? authorization.trim() : "";
    const capability = /^Bearer\s+(\S+)$/i.exec(credential)?.[1];
    if (!capability) {
      res.statusCode = 401;
      res.end(JSON.stringify({ code: "VOICE_RECORDING_CREDENTIAL_REQUIRED" }));
      return;
    }
    let input: {
      binding?: {
        scope?: unknown;
        snapshotHash?: unknown;
        readbackPlaybackId?: unknown;
        mediaEpoch?: unknown;
      };
      manifest?: unknown;
      voiceSessionId?: unknown;
      manifestVersion?: unknown;
      throughMs?: unknown;
      confirmationId?: unknown;
    } | null;
    try {
      input = JSON.parse(
        await this.readBoundedBody(req, this.config.maxHttpBodyBytes),
      );
    } catch (error) {
      res.statusCode = error instanceof PayloadTooLargeError ? 413 : 400;
      res.end(JSON.stringify({ code: "VOICE_RECORDING_CHECKPOINT_INVALID" }));
      return;
    }
    const binding = input?.binding;
    const scope = voiceRecordingScopeSchema.safeParse(binding?.scope);
    const manifest = voiceRecordingManifestRefSchema.safeParse(input?.manifest);
    if (
      !scope.success ||
      (!seal && !manifest.success) ||
      typeof binding?.snapshotHash !== "string" ||
      !/^[a-f0-9]{64}$/.test(binding.snapshotHash) ||
      typeof binding.readbackPlaybackId !== "string" ||
      !binding.readbackPlaybackId.trim() ||
      binding.readbackPlaybackId.length > 500 ||
      typeof binding.mediaEpoch !== "number" ||
      !Number.isSafeInteger(binding.mediaEpoch) ||
      binding.mediaEpoch < 0
    ) {
      res.statusCode = 400;
      res.end(JSON.stringify({ code: "VOICE_RECORDING_CHECKPOINT_INVALID" }));
      return;
    }
    const checkedBinding = {
      scope: scope.data,
      snapshotHash: binding.snapshotHash,
      readbackPlaybackId: binding.readbackPlaybackId,
      mediaEpoch: binding.mediaEpoch,
    };
    try {
      if (seal && publisher) {
        const { voiceSessionId, manifestVersion, throughMs, confirmationId } =
          input ?? {};
        const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
        if (
          typeof voiceSessionId !== "string" ||
          !uuid.test(voiceSessionId) ||
          typeof manifestVersion !== "number" ||
          !Number.isSafeInteger(manifestVersion) ||
          manifestVersion < 1 ||
          manifestVersion > 2_147_483_647 ||
          typeof throughMs !== "number" ||
          !Number.isSafeInteger(throughMs) ||
          throughMs < 1 ||
          (confirmationId !== undefined &&
            (typeof confirmationId !== "string" || !uuid.test(confirmationId)))
        ) {
          res.statusCode = 400;
          res.end(
            JSON.stringify({ code: "VOICE_RECORDING_CHECKPOINT_INVALID" }),
          );
          return;
        }
        if (confirmationId && !publisher.acceptPbxBookingConfirmation) {
          res.statusCode = 503;
          res.end(
            JSON.stringify({ code: "VOICE_RECORDING_CHECKPOINT_UNAVAILABLE" }),
          );
          return;
        }
        const ref = await continuation.sealConfirmedCheckpoint(
          voiceSessionId,
          ledger,
          credential,
          checkedBinding,
          throughMs,
        );
        const checkpointId = await publisher.createRecordingCheckpoint(
          voiceSessionId,
          capability,
          {
            recordingId: checkedBinding.scope.recordingId,
            manifestVersion,
            manifest: ref,
          },
        );
        const confirmation = confirmationId
          ? await publisher.acceptPbxBookingConfirmation?.(
              voiceSessionId,
              capability,
              { confirmationId, checkpointId },
            )
          : undefined;
        res.statusCode = 200;
        res.end(
          JSON.stringify({
            checkpointId,
            manifest: ref,
            ...(confirmation
              ? { confirmationId: confirmation.confirmationId }
              : {}),
          }),
        );
        return;
      }
      if (!manifest.success) {
        res.statusCode = 400;
        res.end(JSON.stringify({ code: "VOICE_RECORDING_CHECKPOINT_INVALID" }));
        return;
      }
      const result = await continuation.readConfirmedCheckpoint(
        ledger,
        credential,
        checkedBinding,
        manifest.data,
      );
      res.statusCode = 200;
      res.end(JSON.stringify(result));
    } catch {
      res.statusCode = 409;
      res.end(
        JSON.stringify({ code: "VOICE_RECORDING_CHECKPOINT_UNVERIFIED" }),
      );
    }
  }

  private async handleUpgrade(
    req: IncomingMessage,
    socket: Duplex,
  ): Promise<void> {
    try {
      this.authenticateCaller(req.headers);
    } catch (err) {
      const statusCode =
        err instanceof VoiceMediaAuthError ? err.statusCode : 500;
      const statusText =
        statusCode === 401
          ? "Unauthorized"
          : statusCode === 503
            ? "Service Unavailable"
            : "Internal Server Error";
      const message = err instanceof Error ? err.message : String(err);
      socket.write(
        `HTTP/1.1 ${statusCode} ${statusText}\r\nContent-Type: text/plain\r\n\r\n${message}\r\n`,
      );
      socket.destroy();
      return;
    }

    if (this.isDraining) {
      socket.write(
        "HTTP/1.1 503 Service Unavailable\r\nContent-Type: text/plain\r\n\r\nServer is draining\r\n",
      );
      socket.destroy();
      return;
    }

    const url = new URL(
      req.url ?? "/",
      `http://${req.headers.host ?? "localhost"}`,
    );
    const sessionId = url.searchParams.get("sessionId");
    const grantToken = url.searchParams.get("grant") ?? undefined;

    // Attachment is deliberately NOT self-admitting. Possession of the
    // shared operations key proves the caller operates this worker; it does
    // not prove the specific `sessionId` it is asking to attach was ever
    // legitimately admitted. The session and its single-use grant must have
    // been issued by a prior `POST /sessions` call -- otherwise any holder
    // of the key could attach to an arbitrary, unissued session id.
    if (!sessionId) {
      socket.write(
        "HTTP/1.1 400 Bad Request\r\nContent-Type: text/plain\r\n\r\nsessionId query parameter is required\r\n",
      );
      socket.destroy();
      return;
    }

    const session = this.activeSessions.get(sessionId);
    if (!session) {
      socket.write(
        "HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\n\r\nNo admitted session for this id; call POST /sessions first\r\n",
      );
      socket.destroy();
      return;
    }
    if (session.channel) {
      socket.write(
        "HTTP/1.1 409 Conflict\r\nContent-Type: text/plain\r\n\r\nSession already attached\r\n",
      );
      socket.destroy();
      return;
    }

    // Checked before consuming the single-use grant: a request that will
    // fail the handshake for a reason unrelated to session authority (no
    // `Sec-WebSocket-Key`) must not burn the grant. Without this ordering,
    // a client that retries the same grant after a transport-level mistake
    // would find it already consumed, and -- because the grant's authority
    // record had already moved from "pending" (TTL-reaped on expiry) to
    // "attached" (held until an explicit close/finalize) -- the admitted
    // slot would never be freed at all.
    const secKey = req.headers["sec-websocket-key"] as string | undefined;
    if (!secKey) {
      socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
      socket.destroy();
      return;
    }

    try {
      this.sessionAuthority.consumeGrant(sessionId, grantToken);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      socket.write(
        `HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\n\r\n${message}\r\n`,
      );
      socket.destroy();
      return;
    }

    if (this.recordingContinuation) {
      const consumed = this.sessionAuthority.getRecordingAdmission(sessionId);
      if (consumed?.scope) {
        try {
          await this.recordingContinuation.recordAdmission(
            sessionId,
            consumed.scope,
            {
              admissionId: consumed.admissionId,
              principalId: consumed.principalId,
              epoch: consumed.epoch,
            },
            "attachment",
          );
          const current =
            this.sessionAuthority.getRecordingAdmission(sessionId);
          if (
            socket.destroyed ||
            this.activeSessions.get(sessionId) !== session ||
            !current ||
            current.state !== "attached" ||
            current.admissionId !== consumed.admissionId
          )
            throw new Error("voice_recording_attachment_superseded");
        } catch (error) {
          // Clean up only this exact consumed attempt; a newer admission owns
          // a different reservation/identity and must survive an old ACK failure.
          if (
            this.activeSessions.get(sessionId) === session &&
            this.sessionAuthority.getRecordingAdmission(sessionId)
              ?.admissionId === consumed.admissionId
          ) {
            this.activeSessions.delete(sessionId);
            this.sessionAuthority.release(sessionId);
          }
          if (!socket.destroyed)
            socket.write(
              `HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\n\r\n${error instanceof Error ? error.message : String(error)}\r\n`,
            );
          socket.destroy();
          return;
        }
      }
    }

    const channel = completeWebSocketHandshake(secKey, socket, {
      timeoutMs: this.config.wsTimeoutMs,
      maxPayloadBytes: this.config.maxWsFrameBytes,
    });

    if (!channel) return;

    session.channel = channel;

    channel.on("message", (data: string | Buffer, isBinary: boolean) => {
      this.emit("session.message", { sessionId, data, isBinary });
    });

    channel.on("close", (code: number, reason: string) => {
      this.activeSessions.delete(sessionId);
      this.emit("session.closed", { sessionId, code, reason });
    });

    channel.on("error", (err: Error) => {
      this.emit("session.error", { sessionId, error: err });
    });

    // The actual ASR/TTS/dialogue-event composition entry: without this,
    // every inbound audio/control frame only ever reached the generic
    // `session.message` event above, with no composed ASR/TTS session ever
    // consuming it (see docs/04-uat/audit-voice-runtime-20261002.md). The
    // provider factory can still fail closed here (e.g. a strict
    // environment reaching this handshake despite `/ready` already
    // reporting not-ready) -- that must close the channel, never crash the
    // worker or leave the socket silently unattended.
    try {
      this.sessionComposer?.attach(
        sessionId,
        channel,
        session.binding,
        this.sessionAuthority.getAuthoritativeScope(sessionId),
      );
    } catch (err) {
      // The channel's own "close" listener (registered above) performs the
      // actual activeSessions/session.closed cleanup once this reaches the
      // underlying socket's close event -- this must not duplicate it.
      channel.sendText(
        JSON.stringify({
          type: "error",
          message: err instanceof Error ? err.message : String(err),
        }),
      );
      channel.close(1011, "No ASR/TTS provider is available for this session");
      return;
    }

    this.emit("session.connected", session);
  }
}
