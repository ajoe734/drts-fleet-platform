import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import type { AriChannel, AriLiveRecording } from "./ari-events";
import {
  ASTERISK_WAV_HEADER_BYTES,
  ASTERISK_WAV_SAMPLE_BYTES,
  ASTERISK_WAV_SAMPLE_RATE,
  getAsteriskWavPcm,
} from "../recording/asterisk-wav";
import {
  cutPbxPairedCaptureAtStasisEnd,
  decodePbxPairedCapture,
  isPbxPairedCaptureId,
  pairedCaptureBytes,
  parsePbxPairedCaptureCursor,
  type PbxPairedCapture,
  type PbxTerminalPairedCapture,
} from "../recording/pbx-paired-pcm";
import type {
  AriClient,
  AriOriginateHandoffParams,
  CreateExternalMediaChannelParams,
  CreateSnoopChannelParams,
  RecordChannelParams,
} from "./ari-client";

export class AriHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "AriHttpError";
  }
}

const DEFAULT_ARI_REQUEST_TIMEOUT_MS = 8000;
const INITIAL_CURSOR_WINDOW_MS = 400;
const INITIAL_CURSOR_POLL_MS = 25;

// The pinned Asterisk returns this exact envelope before its first 20 ms
// slot is committed. It may also signal a permanent fault, so only a fresh
// arm gets one short polling window. A later failure is never masked.
class InitialCursorUnavailable extends AriHttpError {}

interface OpeningCursor {
  captureId: string;
  state: "arming" | "ready" | "reading";
}

function isInitialCursorError(body: string): boolean {
  try {
    return isDeepStrictEqual(JSON.parse(body), { message: "Unable to read provided function" });
  } catch {
    return false;
  }
}
const MAX_LIVE_PREFIX_SAMPLES = ASTERISK_WAV_SAMPLE_RATE * 60 * 15;
const MAX_TERMINAL_CURSOR_BYTES = 2048;

function isPairedSoftmixBridge(payload: unknown, bridgeId: string): boolean {
  const bridge = payload as { id?: unknown; technology?: unknown; bridge_type?: unknown } | null | undefined;
  return bridge?.id === bridgeId && bridge.technology === "softmix" && bridge.bridge_type === "mixing";
}

function hasExactBridgeMembers(snapshot: unknown, bridgeId: string, first: string, second: string): boolean {
  const bridge = snapshot as { id?: unknown; bridge_type?: unknown; channels?: unknown } | null | undefined;
  return bridge?.id === bridgeId && bridge.bridge_type === "mixing" &&
    first !== second && Array.isArray(bridge.channels) && bridge.channels.length === 2 &&
    bridge.channels.includes(first) && bridge.channels.includes(second);
}

export interface AriHttpClientConfig {
  /** e.g. `http://<pbx-host>:8088` -- the Asterisk HTTP server's base URL
   * (ARI is mounted at `/ari` on it). */
  baseUrl: string;
  ariUsername: string;
  ariPassword: string;
  fetchImpl?: typeof fetch;
  /** Applies to the response headers and body of each ARI request. */
  requestTimeoutMs?: number;
}

/**
 * Real ARI REST client (https://docs.asterisk.org/Asterisk_20_Documentation/API_Documentation/Asterisk_REST_Interface/).
 * Every method here maps 1:1 to a documented ARI route; this file adds no
 * business logic of its own -- `StasisCallController` is the only caller,
 * and owns every admission/correlation/fail-closed decision. Basic auth
 * matches `[ari_username]` in `infra/gcp/voice-pbx/templates/ari.conf.template`.
 */
export class AriHttpClient implements AriClient {
  private readonly openingCursors = new Map<string, OpeningCursor>();

  constructor(private readonly config: AriHttpClientConfig) {}

  private authHeader(): string {
    const credentials = Buffer.from(
      `${this.config.ariUsername}:${this.config.ariPassword}`,
    ).toString("base64");
    return `Basic ${credentials}`;
  }

  private async call(
    method: string,
    path: string,
    query?: Record<string, string | undefined>,
    callerSignal?: AbortSignal,
  ): Promise<unknown> {
    const url = new URL(`/ari${path}`, this.config.baseUrl);
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, value);
    }
    const deadline = AbortSignal.timeout(
      this.config.requestTimeoutMs ?? DEFAULT_ARI_REQUEST_TIMEOUT_MS,
    );
    const signal = callerSignal ? AbortSignal.any([deadline, callerSignal]) : deadline;
    signal.throwIfAborted();
    const fetchImpl = this.config.fetchImpl ?? fetch;
    const response = await fetchImpl(url, {
      method,
      headers: { authorization: this.authHeader() },
      signal,
    });
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      const Failure = method === "GET" && query?.variable === "DRTS_PAIRED_RECORDING()" &&
        response.status === 500 && isInitialCursorError(body)
        ? InitialCursorUnavailable : AriHttpError;
      throw new Failure(
        response.status,
        `ARI ${method} ${path} failed with HTTP ${response.status}${body ? `: ${body}` : ""}`,
      );
    }
    if (response.status === 204) return undefined;
    const payload = await response.json().catch(() => undefined);
    signal.throwIfAborted();
    return payload;
  }

  async originateHandoffChannel(
    params: AriOriginateHandoffParams,
    signal: AbortSignal,
  ): Promise<AriChannel> {
    const result = await this.call("POST", `/channels/${encodeURIComponent(params.channelId)}`, {
      endpoint: params.endpoint,
      app: params.app,
      appArgs: params.appArgs.join(","),
      originator: params.originator,
      timeout: String(params.timeoutSeconds),
    }, signal);
    return this.readChannelIdentity(result, params.channelId);
  }

  async createHandoffChannel(
    params: Omit<AriOriginateHandoffParams, "timeoutSeconds">,
    signal: AbortSignal,
  ): Promise<AriChannel> {
    const result = await this.call("POST", "/channels/create", {
      channelId: params.channelId,
      endpoint: params.endpoint,
      app: params.app,
      appArgs: params.appArgs.join(","),
      originator: params.originator,
    }, signal);
    return this.readChannelIdentity(result, params.channelId);
  }

  async dialHandoffChannel(channelId: string, callerChannelId: string, timeoutSeconds: number, signal: AbortSignal): Promise<void> {
    await this.call("POST", `/channels/${encodeURIComponent(channelId)}/dial`, {
      caller: callerChannelId,
      timeout: String(timeoutSeconds),
    }, signal);
  }

  async getInstanceIdentity(signal: AbortSignal): Promise<{ entityId: string; startedAt: string; nodeName?: string }> {
    const info = await this.call("GET", "/asterisk/info", undefined, signal) as {
      system?: { entity_id?: unknown };
      status?: { startup_time?: unknown };
      config?: { name?: unknown };
    } | undefined;
    const entityId = info?.system?.entity_id;
    const startup = info?.status?.startup_time;
    if (typeof entityId !== "string" || !/^(?:[a-f0-9]{2}:){5}[a-f0-9]{2}$/i.test(entityId) ||
        entityId === "00:00:00:00:00:00" || typeof startup !== "string" || !Number.isFinite(Date.parse(startup))) {
      throw new AriHttpError(502, "ARI returned an incomplete Asterisk instance identity");
    }
    const nodeName = info?.config?.name;
    return {
      entityId: entityId.toLowerCase(),
      startedAt: new Date(startup).toISOString(),
      ...(typeof nodeName === "string" && /^drts-pbx-[0-9a-f]{10}$/.test(nodeName) ? { nodeName } : {}),
    };
  }

  async getChannel(channelId: string, signal: AbortSignal): Promise<AriChannel> {
    const result = await this.call("GET", `/channels/${encodeURIComponent(channelId)}`, undefined, signal);
    return this.readChannelIdentity(result, channelId);
  }

  private readChannelIdentity(result: unknown, channelId: string): AriChannel {
    const channel = result as Partial<AriChannel> | undefined;
    if (channel?.id !== channelId || typeof channel.name !== "string" || !channel.name) {
      throw new AriHttpError(502, "ARI returned an unexpected channel identity");
    }
    return channel as AriChannel;
  }

  async answerChannel(channelId: string): Promise<void> {
    await this.call("POST", `/channels/${encodeURIComponent(channelId)}/answer`);
  }

  async hangupChannel(channelId: string, reason?: string): Promise<void> {
    this.openingCursors.delete(channelId);
    await this.call("DELETE", `/channels/${encodeURIComponent(channelId)}`, {
      reason,
    });
  }

  async setChannelVariable(
    channelId: string,
    variable: string,
    value: string,
    signal: AbortSignal,
  ): Promise<void> {
    await this.call(
      "POST", `/channels/${encodeURIComponent(channelId)}/variable`,
      { variable, value }, signal,
    );
  }

  async createBridge(bridgeId: string, type: "mixing" | "drts_paired" = "mixing"): Promise<{ id: string }> {
    const result = await this.call("POST", "/bridges", { bridgeId, type });
    if (type === "drts_paired" && !isPairedSoftmixBridge(result, bridgeId)) {
      throw new AriHttpError(422, "PBX did not create the dedicated softmix bridge");
    }
    return { id: (result as { id?: string } | undefined)?.id ?? bridgeId };
  }

  async verifyPairedRecordingBridge(
    bridgeId: string,
    carrierChannelId: string,
    mediaChannelId: string,
    signal: AbortSignal,
  ): Promise<void> {
    const snapshot = await this.call("GET", `/bridges/${encodeURIComponent(bridgeId)}`, undefined, signal);
    if (
      !isPairedSoftmixBridge(snapshot, bridgeId) ||
      !hasExactBridgeMembers(snapshot, bridgeId, carrierChannelId, mediaChannelId)
    ) throw new AriHttpError(409, "PBX paired softmix bridge or channel membership changed");
  }

  async verifyHandoffBridge(
    bridgeId: string,
    agentChannelId: string,
    relayChannelId: string,
    signal: AbortSignal,
  ): Promise<void> {
    const snapshot = await this.call("GET", `/bridges/${encodeURIComponent(bridgeId)}`, undefined, signal);
    if (!hasExactBridgeMembers(snapshot, bridgeId, agentChannelId, relayChannelId)) {
      throw new AriHttpError(409, "PBX handoff bridge or channel membership changed");
    }
  }

  async addChannelToBridge(bridgeId: string, channelId: string): Promise<void> {
    await this.call(
      "POST",
      `/bridges/${encodeURIComponent(bridgeId)}/addChannel`,
      { channel: channelId },
    );
  }

  async removeChannelFromBridge(
    bridgeId: string,
    channelId: string,
  ): Promise<void> {
    await this.call(
      "POST",
      `/bridges/${encodeURIComponent(bridgeId)}/removeChannel`,
      { channel: channelId },
    );
  }

  async destroyBridge(bridgeId: string): Promise<void> {
    await this.call("DELETE", `/bridges/${encodeURIComponent(bridgeId)}`);
  }

  async createExternalMediaChannel(
    params: CreateExternalMediaChannelParams,
  ): Promise<AriChannel> {
    const result = (await this.call("POST", "/channels/externalMedia", {
      app: params.app,
      format: params.format,
      encapsulation: params.encapsulation,
      transport: params.transport,
      connection_type: params.connectionType,
      data: params.data,
      channelId: params.channelId,
    })) as AriChannel | undefined;
    if (!result?.id || !result.name) {
      throw new AriHttpError(
        502,
        "ARI externalMedia response did not include a channel id/name",
      );
    }
    return result;
  }

  async createSnoopChannel(
    params: CreateSnoopChannelParams,
  ): Promise<AriChannel> {
    const result = (await this.call(
      "POST",
      `/channels/${encodeURIComponent(params.sourceChannelId)}/snoop`,
      {
        spy: params.spy,
        whisper: "none",
        app: params.app,
        snoopId: params.snoopId,
      },
    )) as AriChannel | undefined;
    if (!result?.id || !result.name) {
      throw new AriHttpError(
        502,
        "ARI snoop response did not include a channel id/name",
      );
    }
    return result;
  }

  async recordChannel(
    channelId: string,
    params: RecordChannelParams,
  ): Promise<{ name: string }> {
    const result = (await this.call(
      "POST",
      `/channels/${encodeURIComponent(channelId)}/record`,
      {
        name: params.name,
        format: params.format,
        ifExists: params.ifExists ?? "fail",
      },
    )) as { name?: string } | undefined;
    if (!result?.name) {
      throw new AriHttpError(
        502,
        "ARI record response did not include a recording name",
      );
    }
    return { name: result.name };
  }

  async stopRecording(name: string): Promise<void> {
    await this.call(
      "POST",
      `/recordings/live/${encodeURIComponent(name)}/stop`,
    );
  }

  async readActiveRecordingPcm(
    name: string,
    snoopChannelId: string,
    sampleCount: number,
    callerSignal: AbortSignal,
  ): Promise<Uint8Array> {
    if (
      !Number.isSafeInteger(sampleCount) ||
      sampleCount < ASTERISK_WAV_SAMPLE_RATE / 1000 ||
      sampleCount > MAX_LIVE_PREFIX_SAMPLES
    ) throw new AriHttpError(400, "Invalid live recording sample count");

    const recordingPath = encodeURIComponent(name);
    const signal = AbortSignal.any([
      callerSignal,
      AbortSignal.timeout(this.config.requestTimeoutMs ?? DEFAULT_ARI_REQUEST_TIMEOUT_MS),
    ]);
    const verifyLiveRecording = async () => {
      const recording = (await this.call(
        "GET", `/recordings/live/${recordingPath}`, undefined, signal,
      )) as AriLiveRecording | undefined;
      if (
        recording?.name !== name || recording.format !== "wav" ||
        recording.state !== "recording" || recording.target_uri !== `channel:${snoopChannelId}`
      ) throw new AriHttpError(409, "Expected directional recording is no longer active");
    };
    await verifyLiveRecording();

    // Asterisk's stored-file route reads the spool file even while it is
    // being written when recording caching is off. Read only the prefix
    // the caller needs and close the body before rechecking the live owner.
    const prefix = await this.readStoredPrefix(
      recordingPath, ASTERISK_WAV_HEADER_BYTES + sampleCount * ASTERISK_WAV_SAMPLE_BYTES, signal,
    );
    const pcm = getAsteriskWavPcm(prefix, "open");
    if (!pcm) throw new AriHttpError(409, "Active recording does not contain an open PCM WAV");
    await verifyLiveRecording();
    return pcm;
  }

  async armPairedRecording(channelId: string, captureId: string, signal: AbortSignal): Promise<void> {
    if (!isPbxPairedCaptureId(captureId)) throw new AriHttpError(400, "Invalid paired recording identity");
    // The controller calls this after verifying the capture's consent authority.
    // Bind the one-time provider marker to this exact capture and carrier.
    const arm: OpeningCursor = { captureId, state: "arming" };
    this.openingCursors.set(channelId, arm);
    const expire = () => {
      if (this.openingCursors.get(channelId) === arm) this.openingCursors.delete(channelId);
    };
    try {
      await this.setChannelVariable(channelId, "DRTS_RECORDING_CONSENT", captureId, signal);
      await this.setChannelVariable(channelId, "DRTS_PAIRED_RECORDING()", captureId, signal);
      signal.throwIfAborted();
      arm.state = "ready";
      // Release abandoned arms, including calls which never start a read.
      setTimeout(expire, 1000).unref();
    } catch (error) {
      expire();
      throw error;
    }
  }

  private async readOpeningCursor<T>(
    channelId: string,
    captureId: string,
    signal: AbortSignal,
    observe: () => Promise<T>,
  ): Promise<T> {
    const arm = this.openingCursors.get(channelId);
    if (!arm || arm.captureId !== captureId) return observe();
    if (arm.state !== "ready") {
      // An overlapping observation could already see a committed cursor.
      this.openingCursors.delete(channelId);
      return observe();
    }
    arm.state = "reading";
    const deadline = performance.now() + INITIAL_CURSOR_WINDOW_MS;
    const current = () => this.openingCursors.get(channelId) === arm && performance.now() < deadline;
    try {
      for (let elapsed = 0; ; elapsed += INITIAL_CURSOR_POLL_MS) {
        try {
          return await observe();
        } catch (error) {
          signal.throwIfAborted();
          if (!(error instanceof InitialCursorUnavailable) || !current() ||
            elapsed >= INITIAL_CURSOR_WINDOW_MS) throw error;
          await delay(INITIAL_CURSOR_POLL_MS, undefined, { signal });
          if (!current()) throw error;
        }
      }
    } finally {
      if (this.openingCursors.get(channelId) === arm) this.openingCursors.delete(channelId);
    }
  }

  async readPairedRecording(
    channelId: string,
    captureId: string,
    callerSignal: AbortSignal,
  ): Promise<PbxPairedCapture> {
    if (!isPbxPairedCaptureId(captureId)) throw new AriHttpError(400, "Invalid paired recording identity");
    const signal = AbortSignal.any([
      callerSignal,
      AbortSignal.timeout(this.config.requestTimeoutMs ?? DEFAULT_ARI_REQUEST_TIMEOUT_MS),
    ]);
    const observe = async () => {
      const result = await this.call(
        "GET", `/channels/${encodeURIComponent(channelId)}/variable`,
        { variable: "DRTS_PAIRED_RECORDING()" }, signal,
      ) as { value?: unknown } | undefined;
      const cursor = parsePbxPairedCaptureCursor(result?.value, channelId, captureId);
      if (!cursor) throw new AriHttpError(409, "Paired recording sample clock unavailable");
      return cursor;
    };
    // SetChannelVar only queues the callback. This observation must come
    // back from the installed provider recorder, with a committed cursor.
    const before = await this.readOpeningCursor(channelId, captureId, signal, observe);
    const bytes = await this.readStoredPrefix(captureId, pairedCaptureBytes(before), signal);
    const capture = decodePbxPairedCapture(bytes, before);
    if (!capture) throw new AriHttpError(409, "Paired recording prefix integrity mismatch");
    const after = await observe();
    if (
      after.sampleZeroUtc !== before.sampleZeroUtc ||
      after.committedSamples < before.committedSamples ||
      (after.committedSamples === before.committedSamples && after.prefixSha256 !== before.prefixSha256)
    ) throw new AriHttpError(409, "Paired recording source changed during readback");
    return capture;
  }

  async readFinalPairedRecording(
    channelId: string,
    captureId: string,
    endedAt: string,
    callerSignal: AbortSignal,
  ): Promise<PbxTerminalPairedCapture> {
    if (!isPbxPairedCaptureId(captureId)) throw new AriHttpError(400, "Invalid paired recording identity");
    const signal = AbortSignal.any([
      callerSignal,
      AbortSignal.timeout(this.config.requestTimeoutMs ?? DEFAULT_ARI_REQUEST_TIMEOUT_MS),
    ]);
    if (this.openingCursors.get(channelId)?.captureId === captureId) {
      this.openingCursors.delete(channelId);
    }
    // The provider publishes this sidecar after closing the raw spool. Both
    // objects remain addressable even when the carrier channel has gone.
    const readCursor = async () => {
      const reader = await this.openStoredRecording(`${captureId}-final`, signal);
      const bytes = new Uint8Array(MAX_TERMINAL_CURSOR_BYTES);
      let used = 0;
      try {
        while (true) {
          const next = await reader.read();
          signal.throwIfAborted();
          if (next.done) break;
          if (next.value.byteLength > bytes.byteLength - used) {
            throw new AriHttpError(409, "Invalid terminal recording cursor");
          }
          bytes.set(next.value, used);
          used += next.value.byteLength;
        }
      } finally {
        void reader.cancel().catch(() => {});
      }
      const cursor = parsePbxPairedCaptureCursor(
        new TextDecoder().decode(bytes.subarray(0, used)),
        channelId, captureId, "terminal",
      );
      if (!cursor || cursor.terminalCutoff?.stasisEndAt !== endedAt) {
        throw new AriHttpError(409, "Terminal recording cursor does not match StasisEnd");
      }
      return cursor;
    };
    const before = await readCursor();
    const bytes = await this.readStoredPrefix(captureId, pairedCaptureBytes(before), signal, true);
    const capture = decodePbxPairedCapture(bytes, before);
    const final = capture && cutPbxPairedCaptureAtStasisEnd(capture, endedAt);
    if (!final) throw new AriHttpError(409, "Paired recording failed cutoff or digest verification");
    if (!isDeepStrictEqual(await readCursor(), before)) {
      throw new AriHttpError(409, "Terminal recording cursor changed during readback");
    }
    return final;
  }

  private async openStoredRecording(recordingPath: string, signal: AbortSignal) {
    const url = new URL(`/ari/recordings/stored/${recordingPath}/file`, this.config.baseUrl);
    const response = await (this.config.fetchImpl ?? fetch)(url, {
      headers: { authorization: this.authHeader() },
      signal,
      redirect: "error",
    });
    if (!response.ok || !response.body) {
      void response.body?.cancel().catch(() => {});
      throw new AriHttpError(response.ok ? 409 : response.status, "Recording spool file unavailable");
    }
    return response.body.getReader();
  }

  private async readStoredPrefix(
    recordingPath: string,
    bytes: number,
    signal: AbortSignal,
    exactLength = false,
  ): Promise<Uint8Array> {
    const prefix = new Uint8Array(bytes);
    const reader = await this.openStoredRecording(recordingPath, signal);
    let received = 0;
    try {
      while (received < prefix.byteLength) {
        const next = await reader.read();
        signal.throwIfAborted();
        if (next.done) throw new AriHttpError(409, "Recording prefix has not been written");
        if (exactLength && next.value.byteLength > prefix.byteLength - received) {
          throw new AriHttpError(409, "Paired recording exceeds the terminal cursor");
        }
        const chunk = next.value.subarray(0, prefix.byteLength - received);
        prefix.set(chunk, received);
        received += chunk.byteLength;
      }
      if (exactLength) {
        const next = await reader.read();
        signal.throwIfAborted();
        if (!next.done) throw new AriHttpError(409, "Paired recording exceeds the terminal cursor");
      }
    } finally {
      void reader.cancel().catch(() => {});
    }
    return prefix;
  }

  async getStoredRecordingFile(name: string): Promise<Uint8Array> {
    const url = new URL(
      `/ari/recordings/stored/${encodeURIComponent(name)}/file`,
      this.config.baseUrl,
    );
    const fetchImpl = this.config.fetchImpl ?? fetch;
    let response: Response;
    try {
      response = await fetchImpl(url, {
        headers: { authorization: this.authHeader() },
        signal: AbortSignal.timeout(
          this.config.requestTimeoutMs ?? DEFAULT_ARI_REQUEST_TIMEOUT_MS,
        ),
      });
    } catch (err) {
      throw new AriHttpError(
        502,
        `ARI GET /recordings/stored/${name}/file unreachable: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (!response.ok) {
      throw new AriHttpError(
        response.status,
        `ARI GET /recordings/stored/${name}/file failed with HTTP ${response.status}`,
      );
    }
    return new Uint8Array(await response.arrayBuffer());
  }
}
