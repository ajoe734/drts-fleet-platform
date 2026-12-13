import { randomInt, randomUUID } from "node:crypto";
import dgram from "node:dgram";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  decodeRtpPacket,
  encodeRtpPacket,
  extractSdpRtpTarget,
  parseSipMessage,
} from "./sip-rtp-ua.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ARI_LEG = path.resolve(
  __dirname,
  "../../../../tools/voice-d2-live-provider/ari-loopback-leg.mjs",
);
const CONTAINER_ARI_LEG = "/app/d2-lib/ari-loopback-leg.mjs";

async function loadAriLoopback() {
  const target = existsSync(CONTAINER_ARI_LEG) ? CONTAINER_ARI_LEG : REPO_ARI_LEG;
  return import(pathToFileURL(target).href);
}

export function buildSip100Trying(req) {
  return (
    [
      "SIP/2.0 100 Trying",
      `Via: ${req.headers.via || ""}`,
      `From: ${req.headers.from || ""}`,
      `To: ${req.headers.to || ""}`,
      `Call-ID: ${req.headers["call-id"] || ""}`,
      `CSeq: ${req.headers.cseq || "1 INVITE"}`,
      "Content-Length: 0",
      "",
    ].join("\r\n") + "\r\n"
  );
}

export function buildSip200Ok(req, { localHost, localSipPort, localRtpPort, toTag }) {
  const sdp = [
    "v=0",
    `o=- 2000 2000 IN IP4 ${localHost}`,
    "s=DRTS-ASTERISK-SIM",
    `c=IN IP4 ${localHost}`,
    "t=0 0",
    `m=audio ${localRtpPort} RTP/AVP 0`,
    "a=rtpmap:0 PCMU/8000",
    "a=ptime:20",
    "a=sendrecv",
    "",
  ].join("\r\n");

  const toHeader = (req.headers.to || "").includes("tag=")
    ? req.headers.to
    : `${req.headers.to || ""};tag=${toTag}`;

  return [
    "SIP/2.0 200 OK",
    `Via: ${req.headers.via || ""}`,
    `From: ${req.headers.from || ""}`,
    `To: ${toHeader}`,
    `Call-ID: ${req.headers["call-id"] || ""}`,
    `CSeq: ${req.headers.cseq || "1 INVITE"}`,
    `Contact: <sip:drts-pbx@${localHost}:${localSipPort}>`,
    "Content-Type: application/sdp",
    `Content-Length: ${Buffer.byteLength(sdp, "utf8")}`,
    "",
    sdp,
  ].join("\r\n");
}

export function buildSipBye200Ok(req) {
  return (
    [
      "SIP/2.0 200 OK",
      `Via: ${req.headers.via || ""}`,
      `From: ${req.headers.from || ""}`,
      `To: ${req.headers.to || ""}`,
      `Call-ID: ${req.headers["call-id"] || ""}`,
      `CSeq: ${req.headers.cseq || "2 BYE"}`,
      "Content-Length: 0",
      "",
    ].join("\r\n") + "\r\n"
  );
}

export async function startSipAriBridge({
  ariUsername,
  ariPassword,
  stasisAppName,
  carrierEndpointName,
  dnis = "19000",
}) {
  const { startAriLoopbackServer } = await loadAriLoopback();
  const ariServer = await startAriLoopbackServer({
    ariUsername,
    ariPassword,
    stasisAppName,
    carrierEndpointName,
  });

  const sipSock = dgram.createSocket("udp4");
  const rtpSock = dgram.createSocket("udp4");
  await Promise.all([
    new Promise((res) => sipSock.bind(0, "127.0.0.1", res)),
    new Promise((res) => rtpSock.bind(0, "127.0.0.1", res)),
  ]);

  const sipPort = sipSock.address().port;
  const rtpPort = rtpSock.address().port;
  const bridgeSsrc = randomInt(1, 0xffffffff);

  let noReturnMode = false;
  let ariWsConnected = false;
  let activeCall = null;
  let rtpSeq = randomInt(1, 10000);
  let rtpTs = randomInt(1000, 100000);
  let inboundFramesQueued = [];
  let callAriOutboundFrames = 0;
  let callAriOutboundNonSilentFrames = 0;
  let callRtpForwarded = 0;
  let totalAriOutboundFrames = 0;
  let totalAriOutboundNonSilentFrames = 0;
  let totalRtpForwarded = 0;

  ariServer.core.on("outbound_audio", ({ rms }) => {
    callAriOutboundFrames += 1;
    totalAriOutboundFrames += 1;
    if (rms >= 0.01) {
      callAriOutboundNonSilentFrames += 1;
      totalAriOutboundNonSilentFrames += 1;
    }
  });

  ariServer.core.on("ari_ws_connected", () => {
    ariWsConnected = true;
  });

  ariServer.core.on("media_ws_connected", ({ connectionId, sessionId }) => {
    if (!activeCall) return;
    activeCall.connectionId = connectionId;
    activeCall.sessionId = sessionId;
    activeCall.sendOkOnce?.();
    const ws = ariServer.core.mediaSockets.get(connectionId);
    if (ws && inboundFramesQueued.length > 0) {
      for (const frame of inboundFramesQueued) {
        if (!ws.closed) ws.sendBinary(frame);
      }
      inboundFramesQueued = [];
    }
  });

  // Tap exact outbound binary audio sent by voice-media-worker over ExternalMedia chan_websocket
  // and packetize into RFC 3550 UDP RTP packets back to the SIP caller UA.
  const origHandleFrame = ariServer.core.handleWorkerMediaFrame.bind(
    ariServer.core,
  );
  ariServer.core.handleWorkerMediaFrame = (connectionId, frame) => {
    const reply = origHandleFrame(connectionId, frame);
    if (typeof frame !== "string" && activeCall && !noReturnMode) {
      const target = activeCall.callerRtp;
      if (target) {
        const bytes = frame instanceof Uint8Array ? frame : new Uint8Array(frame);
        for (let off = 0; off < bytes.byteLength; off += 160) {
          const slice = bytes.subarray(off, Math.min(off + 160, bytes.byteLength));
          const pkt = encodeRtpPacket({
            sequenceNumber: rtpSeq,
            timestamp: rtpTs,
            ssrc: bridgeSsrc,
            payload: slice,
          });
          rtpSeq = (rtpSeq + 1) & 0xffff;
          rtpTs = (rtpTs + slice.byteLength) >>> 0;
          callRtpForwarded += 1;
          totalRtpForwarded += 1;
          rtpSock.send(pkt, target.port, target.host);
        }
      }
    }
    return reply;
  };

  rtpSock.on("message", (pkt) => {
    const decoded = decodeRtpPacket(pkt);
    if (!decoded || !activeCall) return;
    const ws = activeCall.connectionId
      ? ariServer.core.mediaSockets.get(activeCall.connectionId)
      : null;
    if (ws && !ws.closed) {
      ws.sendBinary(decoded.payload);
    } else if (inboundFramesQueued.length < 100) {
      inboundFramesQueued.push(decoded.payload);
    }
  });

  sipSock.on("message", (msg, rinfo) => {
    const parsed = parseSipMessage(msg);
    if (parsed.kind !== "request") return;

    if (parsed.method === "INVITE") {
      const callerRtp = extractSdpRtpTarget(parsed.body);
      const callId = parsed.headers["call-id"] || randomUUID();
      const toTag = randomUUID().slice(0, 8);
      const fromHdr = parsed.headers.from || "";
      const userM = /sip:([^@>;]+)@/i.exec(fromHdr);
      const fromUser = userM ? userM[1] : "synthetic-caller";

      inboundFramesQueued = [];
      let okSent = false;
      let okFallbackTimer = null;
      const sendOkOnce = () => {
        if (okSent) return;
        okSent = true;
        if (okFallbackTimer) {
          clearTimeout(okFallbackTimer);
          okFallbackTimer = null;
        }
        sipSock.send(
          buildSip200Ok(parsed, {
            localHost: "127.0.0.1",
            localSipPort: sipPort,
            localRtpPort: rtpPort,
            toTag,
          }),
          rinfo.port,
          rinfo.address,
        );
      };

      activeCall = {
        callId,
        callerRtp: callerRtp
          ? { host: rinfo.address || callerRtp.host, port: callerRtp.port }
          : null,
        channelId: null,
        connectionId: null,
        sessionId: null,
        sendOkOnce,
        cancelOkTimer: () => {
          if (okFallbackTimer) {
            clearTimeout(okFallbackTimer);
            okFallbackTimer = null;
          }
        },
      };

      sipSock.send(buildSip100Trying(parsed), rinfo.port, rinfo.address);
      okFallbackTimer = setTimeout(sendOkOnce, 6_000);

      const { channelId } = ariServer.core.triggerSyntheticInboundCall({
        dnis,
        ani: fromUser,
      });
      activeCall.channelId = channelId;
      return;
    }

    if (parsed.method === "ACK") {
      return;
    }

    if (parsed.method === "BYE") {
      activeCall?.cancelOkTimer?.();
      sipSock.send(buildSipBye200Ok(parsed), rinfo.port, rinfo.address);
      if (activeCall?.channelId) {
        ariServer.core.hangupSyntheticCall(activeCall.channelId);
      }
      activeCall = null;
      inboundFramesQueued = [];
    }
  });

  return {
    ariServer,
    sipPort,
    rtpPort,
    isAriConnected: () => ariWsConnected,
    setNoReturnMode(enabled) {
      noReturnMode = Boolean(enabled);
    },
    resetCallOutboundStats() {
      callAriOutboundFrames = 0;
      callAriOutboundNonSilentFrames = 0;
      callRtpForwarded = 0;
    },
    getOutboundStats() {
      return {
        callAriOutboundFrames,
        callAriOutboundNonSilentFrames,
        callRtpForwarded,
        totalAriOutboundFrames,
        totalAriOutboundNonSilentFrames,
        totalRtpForwarded,
      };
    },
    async close() {
      activeCall?.cancelOkTimer?.();
      if (activeCall?.channelId) {
        ariServer.core.hangupSyntheticCall(activeCall.channelId);
        activeCall = null;
      }
      await Promise.allSettled([
        new Promise((r) => sipSock.close(r)),
        new Promise((r) => rtpSock.close(r)),
        ariServer.close(),
      ]);
    },
  };
}
