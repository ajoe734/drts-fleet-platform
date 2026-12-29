import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { upgradeLoopbackWebSocket } from "../voice-d2-live-provider/loopback-ws.mjs";
import { computeOrdersSnapshotSha256 } from "./live-driver.mjs";
import { computeUlawRms } from "../voice-d2-live-provider/synthetic-audio.mjs";
import { bookingProtocol, executeBookingTool } from "./offline-booking.mjs";

function makeAudiblePcm16Base64(sampleRateHz = 24000, durationMs = 200) {
  const sampleCount = Math.floor((sampleRateHz * durationMs) / 1000);
  const buf = Buffer.alloc(sampleCount * 2);
  for (let i = 0; i < sampleCount; i += 1) {
    const sample = Math.round(
      Math.sin((2 * Math.PI * 440 * i) / sampleRateHz) * 12000,
    );
    buf.writeInt16LE(sample, i * 2);
  }
  return buf.toString("base64");
}

function makeMinimalWavBase64(sampleRateHz = 8000, durationMs = 100) {
  const sampleCount = Math.floor((sampleRateHz * durationMs) / 1000);
  const dataBytes = sampleCount * 2;
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + dataBytes, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRateHz, 24);
  header.writeUInt32LE(sampleRateHz * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(dataBytes, 40);
  const data = Buffer.alloc(dataBytes);
  for (let i = 0; i < sampleCount; i += 1) {
    const sample = Math.round(
      Math.sin((2 * Math.PI * 440 * i) / sampleRateHz) * 10000,
    );
    data.writeInt16LE(sample, i * 2);
  }
  return Buffer.concat([header, data]).toString("base64");
}

/**
 * Local loopback fake Voice API server implementing only the endpoints called
 * by the compiled `apps/voice-media-worker/dist/server.js`.
 */
export async function startLocalFakeVoiceApiServer({
  googleDestinationsEnabled = false,
  booking = false,
} = {}) {
  let orders = [];
  let killSwitchEnabled = false;
  let killSwitchDescription = "Reset admission state for local fake server";
  const sessions = new Map();
  let requestsReceived = 0;

  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      requestsReceived += 1;
      const bodyStr = Buffer.concat(chunks).toString("utf8");
      let body = null;
      try {
        body = bodyStr ? JSON.parse(bodyStr) : null;
      } catch {
        body = null;
      }
      const urlPath = (req.url || "/").split("?")[0];
      res.setHeader("Content-Type", "application/json");

      if (
        req.method === "GET" &&
        (urlPath === "/health" || urlPath.endsWith("/api/health"))
      ) {
        res.statusCode = 200;
        res.end(
          JSON.stringify({
            service: "api",
            status: "ok",
            mapProvider: {
              effectiveBackend: "mock",
              googleDestinationsEnabled: Boolean(googleDestinationsEnabled),
            },
          }),
        );
        return;
      }

      if (
        req.method === "GET" &&
        urlPath.endsWith("/admin/voice/governance/kill-switches")
      ) {
        res.statusCode = 200;
        res.end(
          JSON.stringify({
            data: {
              items: [
                {
                  flagKey: "voice.admissionStopped",
                  scope: "global",
                  scopeId: "all",
                  active: killSwitchEnabled,
                  description: killSwitchDescription,
                  runtimeEnforced: true,
                },
              ],
              supportedScopes: ["global", "brand", "line"],
            },
          }),
        );
        return;
      }

      if (req.method === "POST" && urlPath.endsWith("/pbx/admissions")) {
        if (killSwitchEnabled) {
          res.statusCode = 503;
          res.end(
            JSON.stringify({
              error: {
                code: "VOICE_ADMISSION_STOPPED",
                message: "Global admission kill-switch active",
              },
            }),
          );
          return;
        }
        const sessionId = randomUUID();
        const session = {
          voiceSessionId: sessionId,
          resourceScopeId: "scope-local-fake",
          providerAccountId: body?.providerAccountId ?? "local-fake-account",
          routeProfileVersion: 1,
          leaseEpoch: 1,
          sessionVersion: 1,
          brandId: "brand-local-fake",
          callId: body?.providerCallId ?? `call-${sessionId.slice(0, 8)}`,
          recordingEligible: false,
        };
        sessions.set(sessionId, session);
        res.statusCode = 200;
        res.end(
          JSON.stringify({
            data: {
              sessionId,
              callAuthorityToken: `fake-authority-${sessionId}`,
              epoch: 1,
              expiresIn: 3600,
              lineBindingId: "line-local-fake",
              brandId: session.brandId,
              carrierLegId: `leg-${sessionId.slice(0, 8)}`,
              lineCapability: {
                token: `fake-cap-${sessionId}`,
                tokenId: `cap-${sessionId}`,
                expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
                scope: {
                  sessionId,
                  resourceScopeId: session.resourceScopeId,
                  routeProfileVersion: 1,
                  leaseEpoch: 1,
                },
              },
              recordingEligible: false,
              availableVerificationMethods: [],
            },
          }),
        );
        return;
      }

      if (
        req.method === "POST" &&
        urlPath.endsWith("/pbx/call-authority/verify")
      ) {
        const session = [...sessions.values()][sessions.size - 1];
        res.statusCode = 200;
        res.end(
          JSON.stringify({
            data: {
              claims: {
                principalId: "local-fake-worker",
                sessionId: session?.voiceSessionId ?? randomUUID(),
                epoch: 1,
              },
            },
          }),
        );
        return;
      }

      const sessionMatch = /\/voice\/sessions\/([^/]+)(\/.*)?$/.exec(urlPath);
      if (sessionMatch) {
        const sessionId = decodeURIComponent(sessionMatch[1]);
        const sub = sessionMatch[2] ?? "";
        const session = sessions.get(sessionId);
        const sessionView = () => ({
          voiceSessionId: session.voiceSessionId,
          resourceScopeId: session.resourceScopeId,
          providerAccountId: session.providerAccountId,
          routeProfileVersion: session.routeProfileVersion,
          leaseEpoch: session.leaseEpoch,
          sessionVersion: session.sessionVersion,
          controlOwner: "ai",
          callId: session.callId,
          dialogState: "collecting",
          mediaState: "active",
          inputEpoch: 1,
          pendingInput: false,
          lastAppliedControlSequence: 0,
          state: "active",
        });

        if (req.method === "GET" && sub === "") {
          if (!session) {
            res.statusCode = 404;
            res.end(JSON.stringify({ error: { code: "NOT_FOUND" } }));
            return;
          }
          res.statusCode = 200;
          res.end(
            JSON.stringify({
              data: {
                session: sessionView(),
                recordingContext: {
                  brandId: session.brandId,
                  callId: session.callId,
                },
              },
            }),
          );
          return;
        }

        if (sub.endsWith("/tool-executions")) {
          if (booking) {
            const data = executeBookingTool(session, orders, body);
            res.end(JSON.stringify({ data }));
            return;
          }
          const toolName = body?.toolCall?.name ?? body?.toolName ?? "unknown";
          res.statusCode = 200;
          res.end(
            JSON.stringify({
              data: {
                outcome: "ok",
                result: {
                  outcome: "ok",
                  tool_name: toolName,
                },
              },
            }),
          );
          return;
        }

        if (sub.endsWith("/readback-completed")) {
          if (booking) {
            const confirmationId = sub.split("/").at(-2);
            const armed = session.proposal?.id === confirmationId;
            if (armed) session.proposal.armed = body;
            res.end(
              JSON.stringify({ data: { ...body, confirmationId, armed } }),
            );
            return;
          }
          res.statusCode = 200;
          res.end(
            JSON.stringify({
              data: { ok: true, armed: true },
            }),
          );
          return;
        }

        if (sub.endsWith("/events")) {
          res.statusCode = 200;
          res.end(
            JSON.stringify({
              data: {
                accepted: true,
                session: {
                  voiceSessionId: sessionId,
                  resourceScopeId:
                    session?.resourceScopeId ?? "scope-local-fake",
                  routeProfileVersion: session?.routeProfileVersion ?? 1,
                  leaseEpoch: session?.leaseEpoch ?? 1,
                  sessionVersion: session?.sessionVersion ?? 1,
                  controlOwner: "ai",
                  dialogState: "active",
                  mediaState: "attached",
                  inputEpoch: 1,
                  pendingInput: false,
                  lastAppliedControlSequence: 0,
                },
              },
            }),
          );
          return;
        }

        if (sub.endsWith("/input-resolutions")) {
          session.sessionVersion++;
          res.end(JSON.stringify({ data: { session: sessionView() } }));
          return;
        }
        if (sub.endsWith("/dialogue-snapshot")) {
          if (req.method === "POST") {
            session.snapshot = {
              snapshotId: randomUUID(),
              voiceSessionId: sessionId,
              sessionVersion: session.sessionVersion,
              inputEpoch: body.inputEpoch,
              mediaEpoch: body.mediaEpoch,
              turnId: body.turnId,
              content: body.content,
              retentionExpiresAt: new Date(Date.now() + 60_000).toISOString(),
            };
          }
          res.end(
            JSON.stringify({
              data: {
                snapshot: session.snapshot ?? null,
                session: sessionView(),
              },
            }),
          );
          return;
        }
        res.statusCode = 200;
        res.end(JSON.stringify({ data: { ok: true } }));
        return;
      }

      res.statusCode = 200;
      res.end(JSON.stringify({ data: { ok: true } }));
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  return {
    baseUrl: `http://127.0.0.1:${port}/api`,
    getOrdersSnapshot: () => orders.map((o) => ({ ...o })),
    getRequestsReceived: () => requestsReceived,
    setGlobalKillSwitch: (active, description = "local_fake_kill_switch") => {
      killSwitchEnabled = Boolean(active);
      killSwitchDescription = String(description);
    },
    resetDbState: async () => {
      orders = [];
      killSwitchEnabled = false;
      killSwitchDescription = "Reset admission state for local fake server";
      return {
        initialDbStateSha256: computeOrdersSnapshotSha256(orders),
        ordersCount: 0,
      };
    },
    close: () => {
      server.closeAllConnections?.();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

/**
 * Local loopback Google Cloud TTS fake server returning a valid WAV response.
 */
export async function startLocalFakeTtsServer({ durationMs = 100 } = {}) {
  const wavBase64 = makeMinimalWavBase64(8000, durationMs);
  let requestCount = 0;
  let totalChars = 0;

  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      requestCount += 1;
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (typeof body?.input?.text === "string") {
          totalChars += body.input.text.length;
        }
      } catch {
        // ignore
      }
      res.statusCode = 200;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ audioContent: wavBase64 }));
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}/v1/text:synthesize`,
    getStats: () => ({ requestCount, totalChars }),
    close: () => {
      server.closeAllConnections?.();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

/**
 * Local loopback fake Realtime / Live WebSocket provider server speaking the
 * real wire protocol for OpenAI Realtime GA and Gemini Vertex Live.
 */
export async function startLocalFakeProviderWsServer({
  provider,
  mode = "normal",
}) {
  const audiblePcm24k = makeAudiblePcm16Base64(
    24000,
    mode === "booking" ? 800 : 220,
  );
  const bookingStats = { responsesSent: 0, callerTurns: 0, decisions: 0 };
  let connectionsOpened = 0;
  let connectionsClosed = 0;
  let activeSockets = new Set();
  let receivedAudioFrames = 0;
  let responsesSent = 0;
  const requestedEndpoints = [];

  const server = createServer((_req, res) => {
    res.statusCode = 426;
    res.end("upgrade required");
  });

  server.on("upgrade", (req, socket, head) => {
    const parsed = new URL(req.url || "/", "http://127.0.0.1");
    const requested = parsed.searchParams.get("requested_endpoint");
    if (requested) requestedEndpoints.push(requested);

    const ws = upgradeLoopbackWebSocket(req, socket, head);
    if (!ws) return;
    connectionsOpened += 1;
    activeSockets.add(ws);
    let sessionReady = false;
    let repliedForTurn = false;
    let turnTimer = null;

    ws.on("close", () => {
      if (turnTimer) {
        clearTimeout(turnTimer);
        turnTimer = null;
      }
      if (activeSockets.has(ws)) {
        activeSockets.delete(ws);
        connectionsClosed += 1;
      }
    });

    const emitOpenAiReply = () => {
      if (ws.closed || mode === "stall_forever") return;
      responsesSent += 1;
      const respId = `resp_fake_${responsesSent}`;
      ws.sendText(
        JSON.stringify({
          type: "response.created",
          response: { id: respId, status: "in_progress", output: [] },
        }),
      );
      ws.sendText(
        JSON.stringify({
          type: "response.output_audio.delta",
          response_id: respId,
          delta: audiblePcm24k,
        }),
      );
      const omitUsage = mode === "partial_missing_usage" && responsesSent >= 2;
      ws.sendText(
        JSON.stringify({
          type: "response.done",
          response: {
            id: respId,
            status: "completed",
            output: [],
            ...(omitUsage
              ? { usage: null }
              : {
                  usage: {
                    total_tokens: 1000,
                    input_tokens: 600,
                    output_tokens: 400,
                  },
                }),
          },
        }),
      );
    };

    const emitGeminiReply = () => {
      if (ws.closed || mode === "stall_forever") return;
      responsesSent += 1;
      const omitUsage = mode === "partial_missing_usage" && responsesSent >= 2;
      ws.sendText(
        JSON.stringify({
          serverContent: {
            modelTurn: {
              parts: [
                {
                  inlineData: {
                    mimeType: "audio/pcm;rate=24000",
                    data: audiblePcm24k,
                  },
                },
              ],
            },
            generationComplete: true,
          },
        }),
      );
      ws.sendText(
        JSON.stringify({
          serverContent: { turnComplete: true },
          ...(omitUsage
            ? {}
            : {
                usageMetadata: {
                  promptTokenCount: 261,
                  responseTokenCount: 40,
                  thoughtsTokenCount: 112,
                  totalTokenCount: 413,
                },
              }),
        }),
      );
    };

    if (provider === "openai_realtime") {
      ws.sendText(
        JSON.stringify({
          type: "session.created",
          session: { id: `sess_fake_${connectionsOpened}` },
        }),
      );
    }

    const script =
      mode === "booking" &&
      bookingProtocol(ws, provider, audiblePcm24k, bookingStats);
    ws.on("message", (raw) => {
      if (typeof raw !== "string") return;
      let msg;
      try {
        msg = JSON.parse(raw);
      } catch {
        return;
      }

      if (script) {
        if (
          msg.type === "input_audio_buffer.append" ||
          msg.realtimeInput?.audio
        )
          receivedAudioFrames++;
        script(msg);
        return;
      }
      if (provider === "openai_realtime") {
        if (!sessionReady && msg.type === "session.update") {
          sessionReady = true;
          ws.sendText(
            JSON.stringify({
              type: "session.updated",
              session: msg.session ?? {},
            }),
          );
          return;
        }
        if (msg.type === "input_audio_buffer.append") {
          receivedAudioFrames += 1;
          if (computeUlawRms(Buffer.from(msg.audio, "base64")) < 0.01) return;
          if (receivedAudioFrames === 1 || !turnTimer) {
            repliedForTurn = false;
          }
          if (!repliedForTurn && !turnTimer && mode !== "stall_forever") {
            turnTimer = setTimeout(() => {
              turnTimer = null;
              repliedForTurn = true;
              emitOpenAiReply();
            }, 120);
            if (typeof turnTimer.unref === "function") turnTimer.unref();
          }
        }
      } else {
        if (!sessionReady && msg.setup) {
          sessionReady = true;
          ws.sendText(
            JSON.stringify({
              setupComplete: { sessionId: `gem_fake_${connectionsOpened}` },
            }),
          );
          return;
        }
        if (msg.realtimeInput?.mediaChunks || msg.realtimeInput?.audio) {
          receivedAudioFrames += 1;
          const encoded =
            msg.realtimeInput.audio?.data ??
            msg.realtimeInput.mediaChunks?.[0]?.data;
          if (!encoded || !Buffer.from(encoded, "base64").some((b) => b !== 0))
            return;
          if (!turnTimer && mode !== "stall_forever") {
            turnTimer = setTimeout(() => {
              turnTimer = null;
              emitGeminiReply();
            }, 120);
            if (typeof turnTimer.unref === "function") turnTimer.unref();
          }
        }
      }
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  return {
    wsUrl: `ws://127.0.0.1:${port}/ws`,
    getStats: () => ({
      connectionsOpened,
      connectionsClosed,
      activeConnections: activeSockets.size,
      receivedAudioFrames,
      responsesSent,
      ...(mode === "booking" ? bookingStats : {}),
      requestedEndpoints: [...requestedEndpoints],
      allClosed: connectionsOpened > 0 && activeSockets.size === 0,
    }),
    close: async () => {
      for (const ws of [...activeSockets]) {
        try {
          ws.close(1000);
        } catch {
          // ignore
        }
      }
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
