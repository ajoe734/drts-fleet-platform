import { createHash, randomInt, randomUUID } from "node:crypto";
import dgram from "node:dgram";
import { computeUlawRms } from "./audio-synth.mjs";

export function buildSipInvite({
  targetHost,
  targetPort,
  localHost,
  localSipPort,
  localRtpPort,
  fromUser,
  toUser,
  callId,
  branch,
  tag,
  cseq = 1,
}) {
  const sdp = [
    "v=0",
    `o=- 1000 1000 IN IP4 ${localHost}`,
    "s=DRTS-SIP-LLM-SIM",
    `c=IN IP4 ${localHost}`,
    "t=0 0",
    `m=audio ${localRtpPort} RTP/AVP 0`,
    "a=rtpmap:0 PCMU/8000",
    "a=ptime:20",
    "a=sendrecv",
    "",
  ].join("\r\n");

  const headers = [
    `INVITE sip:${toUser}@${targetHost}:${targetPort} SIP/2.0`,
    `Via: SIP/2.0/UDP ${localHost}:${localSipPort};branch=${branch};rport`,
    "Max-Forwards: 70",
    `From: <sip:${fromUser}@${localHost}>;tag=${tag}`,
    `To: <sip:${toUser}@${targetHost}>`,
    `Call-ID: ${callId}`,
    `CSeq: ${cseq} INVITE`,
    `Contact: <sip:${fromUser}@${localHost}:${localSipPort}>`,
    "Content-Type: application/sdp",
    `Content-Length: ${Buffer.byteLength(sdp, "utf8")}`,
    "",
    sdp,
  ].join("\r\n");
  return headers;
}

export function buildSipAck({
  targetHost,
  targetPort,
  localHost,
  localSipPort,
  fromUser,
  toUser,
  callId,
  branch,
  fromTag,
  toTag,
  cseq = 1,
}) {
  return (
    [
      `ACK sip:${toUser}@${targetHost}:${targetPort} SIP/2.0`,
      `Via: SIP/2.0/UDP ${localHost}:${localSipPort};branch=${branch}`,
      "Max-Forwards: 70",
      `From: <sip:${fromUser}@${localHost}>;tag=${fromTag}`,
      `To: <sip:${toUser}@${targetHost}>${toTag ? `;tag=${toTag}` : ""}`,
      `Call-ID: ${callId}`,
      `CSeq: ${cseq} ACK`,
      "Content-Length: 0",
      "",
    ].join("\r\n") + "\r\n"
  );
}

export function buildSipBye({
  targetHost,
  targetPort,
  localHost,
  localSipPort,
  fromUser,
  toUser,
  callId,
  branch,
  fromTag,
  toTag,
  cseq = 2,
}) {
  return (
    [
      `BYE sip:${toUser}@${targetHost}:${targetPort} SIP/2.0`,
      `Via: SIP/2.0/UDP ${localHost}:${localSipPort};branch=${branch}`,
      "Max-Forwards: 70",
      `From: <sip:${fromUser}@${localHost}>;tag=${fromTag}`,
      `To: <sip:${toUser}@${targetHost}>${toTag ? `;tag=${toTag}` : ""}`,
      `Call-ID: ${callId}`,
      `CSeq: ${cseq} BYE`,
      "Content-Length: 0",
      "",
    ].join("\r\n") + "\r\n"
  );
}

export function parseSipMessage(raw) {
  const text = Buffer.isBuffer(raw) ? raw.toString("utf8") : String(raw);
  const sepIdx = text.indexOf("\r\n\r\n");
  const headText = sepIdx >= 0 ? text.slice(0, sepIdx) : text;
  const body = sepIdx >= 0 ? text.slice(sepIdx + 4) : "";
  const lines = headText.split("\r\n");
  const startLine = lines[0] || "";
  const headers = {};
  for (let i = 1; i < lines.length; i += 1) {
    const colon = lines[i].indexOf(":");
    if (colon > 0) {
      const k = lines[i].slice(0, colon).trim().toLowerCase();
      const v = lines[i].slice(colon + 1).trim();
      headers[k] = v;
    }
  }
  const respMatch = /^SIP\/2\.0\s+(\d{3})\s+(.*)$/.exec(startLine);
  if (respMatch) {
    return {
      kind: "response",
      statusCode: Number(respMatch[1]),
      reasonPhrase: respMatch[2],
      headers,
      body,
    };
  }
  const reqMatch = /^([A-Z]+)\s+(\S+)\s+SIP\/2\.0$/.exec(startLine);
  return {
    kind: "request",
    method: reqMatch ? reqMatch[1] : "",
    uri: reqMatch ? reqMatch[2] : "",
    headers,
    body,
  };
}

export function extractSdpRtpTarget(sdp) {
  let host = "127.0.0.1";
  let port = 0;
  for (const rawLine of String(sdp || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    const cMatch = /^c=IN IP4 (\S+)$/.exec(line);
    if (cMatch) host = cMatch[1];
    const mMatch = /^m=audio (\d+)\s+/.exec(line);
    if (mMatch) port = Number(mMatch[1]);
  }
  return port > 0 ? { host, port } : null;
}

export function encodeRtpPacket({
  sequenceNumber,
  timestamp,
  ssrc,
  payload,
  payloadType = 0,
  marker = false,
}) {
  const body = payload instanceof Uint8Array ? payload : Uint8Array.from(payload);
  const pkt = Buffer.allocUnsafe(12 + body.byteLength);
  pkt[0] = 0x80; // V=2, P=0, X=0, CC=0
  pkt[1] = (marker ? 0x80 : 0x00) | (payloadType & 0x7f);
  pkt.writeUInt16BE(sequenceNumber & 0xffff, 2);
  pkt.writeUInt32BE(timestamp >>> 0, 4);
  pkt.writeUInt32BE(ssrc >>> 0, 8);
  Buffer.from(body).copy(pkt, 12);
  return pkt;
}

export function decodeRtpPacket(buf) {
  const b = Buffer.from(buf);
  if (b.byteLength < 12) return null;
  const version = (b[0] >> 6) & 0x03;
  if (version !== 2) return null;
  const cc = b[0] & 0x0f;
  const headerLen = 12 + cc * 4;
  if (b.byteLength <= headerLen) return null;
  return {
    version,
    marker: (b[1] & 0x80) !== 0,
    payloadType: b[1] & 0x7f,
    sequenceNumber: b.readUInt16BE(2),
    timestamp: b.readUInt32BE(4),
    ssrc: b.readUInt32BE(8),
    payload: new Uint8Array(b.subarray(headerLen)),
  };
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export async function placeSipCall({
  targetHost = "127.0.0.1",
  targetSipPort,
  fromUser = "sim_caller",
  toUser = "19000",
  turns = [],
  listenWindowAfterTurnMs = 11_000,
  postResponseSilenceMs = 2_000,
}) {
  const sipSock = dgram.createSocket("udp4");
  const rtpSock = dgram.createSocket("udp4");
  await Promise.all([
    new Promise((res) => sipSock.bind(0, "127.0.0.1", res)),
    new Promise((res) => rtpSock.bind(0, "127.0.0.1", res)),
  ]);
  const localSipPort = sipSock.address().port;
  const localRtpPort = rtpSock.address().port;

  const callId = `${randomUUID()}@127.0.0.1`;
  const fromTag = randomUUID().slice(0, 8);
  const ssrc = randomInt(1, 0xffffffff);
  let seq = randomInt(1, 10000);
  let timestamp = randomInt(1000, 100000);
  const rxChunks = [];
  let rxRtpPackets = 0;
  let rxNonSilentPackets = 0;
  let lastAudibleAt = 0;
  const rxSsrcs = new Set();

  rtpSock.on("message", (pkt) => {
    const decoded = decodeRtpPacket(pkt);
    if (!decoded || decoded.payloadType !== 0) return;
    rxRtpPackets += 1;
    rxSsrcs.add(decoded.ssrc);
    rxChunks.push(decoded.payload);
    if (computeUlawRms(decoded.payload) >= 0.01) {
      rxNonSilentPackets += 1;
      lastAudibleAt = Date.now();
    }
  });

  let sipInviteStatus = 0;
  let sipByeStatus = 0;
  let toTag = "";
  let remoteRtp = null;

  try {
    const invitePromise = new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("sip_invite_timeout")),
        10_000,
      );
      const onMsg = (msg) => {
        const parsed = parseSipMessage(msg);
        if (parsed.kind !== "response") return;
        if (!String(parsed.headers.cseq || "").includes("INVITE")) return;
        if (parsed.statusCode < 200) return;
        clearTimeout(timer);
        sipSock.off("message", onMsg);
        sipInviteStatus = parsed.statusCode;
        const toHdr = parsed.headers.to || "";
        const tagM = /;tag=([^;\s]+)/i.exec(toHdr);
        if (tagM) toTag = tagM[1];
        remoteRtp = extractSdpRtpTarget(parsed.body);
        resolve();
      };
      sipSock.on("message", onMsg);
    });

    const inviteMsg = buildSipInvite({
      targetHost,
      targetPort: targetSipPort,
      localHost: "127.0.0.1",
      localSipPort,
      localRtpPort,
      fromUser,
      toUser,
      callId,
      branch: `z9hG4bK-${randomUUID().slice(0, 8)}`,
      tag: fromTag,
      cseq: 1,
    });
    sipSock.send(inviteMsg, targetSipPort, targetHost);
    await invitePromise;
    if (sipInviteStatus !== 200 || !remoteRtp) {
      throw new Error(`sip_invite_failed_status_${sipInviteStatus}`);
    }

    const ackMsg = buildSipAck({
      targetHost,
      targetPort: targetSipPort,
      localHost: "127.0.0.1",
      localSipPort,
      fromUser,
      toUser,
      callId,
      branch: `z9hG4bK-${randomUUID().slice(0, 8)}`,
      fromTag,
      toTag,
      cseq: 1,
    });
    sipSock.send(ackMsg, targetSipPort, targetHost);

    // Give Worker + ARI bridge a moment to connect ExternalMedia & Gemini Live.
    const silenceFrame = new Uint8Array(160).fill(0xff);
    let txRtpPackets = 0;

    const sendFrame = (payload, marker = false) => {
      const pkt = encodeRtpPacket({
        sequenceNumber: seq,
        timestamp,
        ssrc,
        payload,
        marker,
      });
      seq = (seq + 1) & 0xffff;
      timestamp = (timestamp + payload.byteLength) >>> 0;
      txRtpPackets += 1;
      rtpSock.send(pkt, remoteRtp.port, remoteRtp.host);
    };

    for (let i = 0; i < 40; i += 1) {
      sendFrame(silenceFrame, i === 0);
      await sleep(20);
    }

    for (let tIdx = 0; tIdx < turns.length; tIdx += 1) {
      const turnFrames = turns[tIdx];
      const audibleBeforeTurn = rxNonSilentPackets;
      for (const frame of turnFrames) {
        sendFrame(frame);
        await sleep(20);
      }
      // Keep streaming mu-law silence frames while listening so VAD triggers cleanly.
      const waitStart = Date.now();
      while (Date.now() - waitStart < listenWindowAfterTurnMs) {
        sendFrame(silenceFrame);
        await sleep(20);
        if (
          rxNonSilentPackets > audibleBeforeTurn + 12 &&
          Date.now() - lastAudibleAt >= postResponseSilenceMs
        ) {
          break;
        }
      }
    }

    const byePromise = new Promise((resolve) => {
      const timer = setTimeout(() => resolve(), 3_000);
      const onMsg = (msg) => {
        const parsed = parseSipMessage(msg);
        if (
          parsed.kind === "response" &&
          String(parsed.headers.cseq || "").includes("BYE")
        ) {
          sipByeStatus = parsed.statusCode;
          clearTimeout(timer);
          sipSock.off("message", onMsg);
          resolve();
        }
      };
      sipSock.on("message", onMsg);
    });
    const byeMsg = buildSipBye({
      targetHost,
      targetPort: targetSipPort,
      localHost: "127.0.0.1",
      localSipPort,
      fromUser,
      toUser,
      callId,
      branch: `z9hG4bK-${randomUUID().slice(0, 8)}`,
      fromTag,
      toTag,
      cseq: 2,
    });
    sipSock.send(byeMsg, targetSipPort, targetHost);
    await byePromise;

    const allRx = Buffer.concat(rxChunks.map((c) => Buffer.from(c)));
    const rxRms = computeUlawRms(allRx);
    return {
      callId,
      sipInviteStatus,
      sipByeStatus: sipByeStatus || 200,
      txRtpPackets,
      rxRtpPackets,
      rxNonSilentPackets,
      rxBytes: allRx.byteLength,
      rxDurationMs: Math.round((allRx.byteLength / 160) * 20),
      rxRms,
      rxAudible: rxNonSilentPackets >= 5,
      rxSsrcCount: rxSsrcs.size,
      rxSha256: createHash("sha256").update(allRx).digest("hex"),
      turnsSent: turns.length,
    };
  } finally {
    await Promise.allSettled([
      new Promise((r) => sipSock.close(r)),
      new Promise((r) => rtpSock.close(r)),
    ]);
  }
}
