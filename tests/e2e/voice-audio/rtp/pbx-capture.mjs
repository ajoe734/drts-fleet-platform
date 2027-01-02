// Reads one isolated call back from its PCAP. No I/O and no PBX access.
import {
  decodeRtpPacket,
  extractSdpRtpTarget,
  parseSipMessage,
} from "../sip-to-llm-sim/sip-rtp-ua.mjs";

const LOOPBACK = 0x7f000001;
export const UA_SIP_PORT = 15061;
export const PBX_SIP_PORT = 15060;

// Same fixed loopback slots as sip-ua-spike/caller.py. Slot 2 skips
// 16004/16005, the agent's pair. Never learn a slot from captured SDP.
export function loopbackCallerPorts(slot) {
  requireValue([0, 1, 2].includes(slot), "invalid_ua_slot");
  return { sip: UA_SIP_PORT + slot, rtp: [16000, 16002, 16006][slot] };
}

export function requireValue(condition, message) {
  if (!condition) throw new Error(message);
}

// Two processors can stamp packets a moment before the other one writes its own.
const MAX_CAPTURE_SKEW_US = 1000;

/** Lists the UDP datagrams of a classic Ethernet PCAP in microsecond order. */
export function readUdpDatagrams(bytes) {
  requireValue(bytes.length >= 24, "invalid_pcap");
  const magic = bytes.readUInt32LE(0);
  requireValue(
    magic === 0xa1b2c3d4 && bytes.readUInt32LE(20) === 1,
    "unsupported_pcap_format",
  );
  const datagrams = [];
  let latestUs = 0;
  for (let offset = 24; offset < bytes.length; ) {
    requireValue(offset + 16 <= bytes.length, "truncated_pcap");
    const captured = bytes.readUInt32LE(offset + 8);
    requireValue(
      captured === bytes.readUInt32LE(offset + 12) &&
        offset + 16 + captured <= bytes.length,
      "truncated_pcap",
    );
    const atUs =
      bytes.readUInt32LE(offset) * 1_000_000 + bytes.readUInt32LE(offset + 4);
    requireValue(
      atUs >= latestUs - MAX_CAPTURE_SKEW_US,
      "capture_clock_went_back",
    );
    latestUs = Math.max(latestUs, atUs);
    const frame = bytes.subarray(offset + 16, offset + 16 + captured);
    offset += 16 + captured;
    requireValue(
      frame.length >= 42 &&
        frame.readUInt16BE(12) === 0x0800 &&
        frame[14] === 0x45 &&
        frame[23] === 17 &&
        // Neither a fragment nor a datagram with more fragments to come.
        (frame.readUInt16BE(20) & 0x3fff) === 0,
      "unexpected_network_packet",
    );
    requireValue(
      frame.readUInt32BE(26) === LOOPBACK &&
        frame.readUInt32BE(30) === LOOPBACK,
      "capture_left_loopback",
    );
    datagrams.push({
      atUs,
      from: frame.readUInt16BE(34),
      to: frame.readUInt16BE(36),
      payload: frame.subarray(42, 34 + frame.readUInt16BE(38)),
    });
  }
  return datagrams.sort((a, b) => a.atUs - b.atUs);
}

/**
 * Finds the single UA-initiated SIP dialog and its RTP in both directions, in
 * arrival order. RTP counts from the PBX's answer to the UA's BYE. Packets sent
 * later are counted, never analyzed. One that only arrived late, after a packet
 * that follows it, still belongs to the call.
 */
export function readCall(bytes, callerSlot, node) {
  // The existing slot-only path stays pinned to the original PBX.
  if (node !== undefined) {
    requireValue(
      (node === "primary" && callerSlot === 0) ||
        (node === "standby" && callerSlot === 1),
      "wrong_pbx_slot",
    );
  }
  const pbxSip = node === "standby" ? 15080 : PBX_SIP_PORT;
  const firstRtp = node === "standby" ? 16020 : 16010;
  const { sip: sipPort, rtp } = loopbackCallerPorts(
    callerSlot === undefined ? 0 : callerSlot,
  );
  const datagrams = readUdpDatagrams(bytes);
  const signalling = [];
  const media = [];
  for (const datagram of datagrams) {
    const ports = [datagram.from, datagram.to];
    if (ports.includes(pbxSip) || ports.includes(sipPort)) {
      if (node)
        requireValue(
          ports.includes(pbxSip) && ports.includes(sipPort),
          "wrong_sip_source",
        );
      signalling.push({ ...datagram, sip: parseSipMessage(datagram.payload) });
    } else {
      media.push(datagram);
    }
  }
  const callIds = new Set(signalling.map(({ sip }) => sip.headers["call-id"]));
  requireValue(callIds.size === 1, "expected_one_sip_dialog");

  let position = 0;
  function step(name, fromUa, matches) {
    const [from, to] = fromUa ? [sipPort, pbxSip] : [pbxSip, sipPort];
    for (; position < signalling.length; position += 1) {
      const message = signalling[position];
      if (
        message.from === from &&
        message.to === to &&
        matches(message.sip, message.sip.headers.cseq?.split(" ")[1])
      ) {
        position += 1;
        return message;
      }
    }
    throw new Error(`missing_sip_step:${name}`);
  }
  const request = (method) => (sip) => sip.method === method;
  const accepted = (method) => (sip, cseq) =>
    sip.statusCode === 200 && cseq === method;
  const invite = step("invite", true, request("INVITE"));
  const answer = step("answer", false, accepted("INVITE"));
  const ack = step("ack", true, request("ACK"));
  const bye = step("bye", true, request("BYE"));
  const byeOk = step("bye_ok", false, accepted("BYE"));

  if (node) {
    const cseq = invite.sip.headers.cseq;
    requireValue(
      /^\d+ INVITE$/u.test(cseq) &&
        answer.sip.headers.cseq === cseq &&
        ack.sip.headers.cseq === cseq.replace("INVITE", "ACK") &&
        /^\d+ BYE$/u.test(bye.sip.headers.cseq) &&
        byeOk.sip.headers.cseq === bye.sip.headers.cseq &&
        signalling.filter(
          ({ sip }) => !(sip.statusCode >= 100 && sip.statusCode < 200),
        ).length === 5,
      "unexpected_sip_transaction",
    );
    for (const message of [invite, answer]) {
      const addresses = message.sip.body
        .split(/\r?\n/u)
        .filter((line) => line.startsWith("c="));
      requireValue(
        addresses.length > 0 &&
          addresses.every((line) => line === "c=IN IP4 127.0.0.1"),
        "wrong_sdp_source",
      );
    }
    requireValue(Boolean(invite.sip.headers["call-id"]), "missing_call_id");
  }
  const uaPort = extractSdpRtpTarget(invite.sip.body)?.port;
  const pbxPort = extractSdpRtpTarget(answer.sip.body)?.port;
  requireValue(uaPort && pbxPort && uaPort !== pbxPort, "missing_sdp_audio");
  if (callerSlot !== undefined) {
    requireValue(uaPort === rtp, "wrong_caller_rtp_port");
    requireValue(
      pbxPort >= firstRtp && pbxPort <= firstRtp + 8 && pbxPort % 2 === 0,
      "wrong_pbx_rtp_port",
    );
  }
  const packets = [];
  const latest = {};
  let afterBye = 0;
  for (const { atUs, from, to, payload } of media) {
    // RTCP uses the next port up on both sides.
    if (
      (from === uaPort + 1 && to === pbxPort + 1) ||
      (from === pbxPort + 1 && to === uaPort + 1)
    ) {
      continue;
    }
    const direction =
      from === uaPort && to === pbxPort
        ? "caller"
        : from === pbxPort && to === uaPort
          ? "callee"
          : undefined;
    requireValue(direction, "rtp_outside_negotiated_ports");
    const packet = decodeRtpPacket(payload);
    requireValue(packet, "invalid_rtp_packet");
    const { sequenceNumber } = packet;
    const ahead = (sequenceNumber - latest[direction]) & 0xffff;
    const follows = latest[direction] === undefined || ahead < 0x8000;
    if (node) requireValue(atUs <= byeOk.atUs, "rtp_after_bye_ok");
    if (follows && atUs >= bye.atUs) {
      afterBye += 1;
      continue;
    }
    if (follows) latest[direction] = sequenceNumber;
    packets.push({ ...packet, direction, atUs });
  }
  requireValue(
    packets.every((packet) => packet.atUs >= answer.atUs - 1000),
    "rtp_before_answer",
  );
  return {
    callId: [...callIds][0],
    inviteUs: invite.atUs,
    answeredUs: answer.atUs,
    ackUs: ack.atUs,
    byeUs: bye.atUs,
    byeOkUs: byeOk.atUs,
    packets,
    afterBye,
  };
}
