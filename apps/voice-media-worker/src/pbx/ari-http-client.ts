import type { AriChannel } from "./ari-events";
import type {
  AriClient,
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
      throw new AriHttpError(
        response.status,
        `ARI ${method} ${path} failed with HTTP ${response.status}${body ? `: ${body}` : ""}`,
      );
    }
    if (response.status === 204) return undefined;
    const payload = await response.json().catch(() => undefined);
    signal.throwIfAborted();
    return payload;
  }

  async answerChannel(channelId: string): Promise<void> {
    await this.call("POST", `/channels/${encodeURIComponent(channelId)}/answer`);
  }

  async hangupChannel(channelId: string, reason?: string): Promise<void> {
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

  async createBridge(bridgeId: string): Promise<{ id: string }> {
    const result = (await this.call("POST", "/bridges", {
      bridgeId,
      type: "mixing",
    })) as { id?: string } | undefined;
    return { id: result?.id ?? bridgeId };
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
