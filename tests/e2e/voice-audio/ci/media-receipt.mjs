import {
  EvidenceError,
  check,
  commitSha,
  controlledArtifact,
  hash,
  integer,
  list,
  manifestBytes,
  nat,
  oneOf,
  shape,
} from "../evidence/format.mjs";
import { verifyArtifactBytes } from "../evidence/store.mjs";
import {
  PCMU_TRACK_PROFILE,
  analyzeBidirectionalCall,
  analyzeTrackPackets,
} from "../rtp/track-analysis.mjs";
import { verifyNoReturnEvidence } from "../sip-ua-preflight/no-return-evidence.mjs";

const ZERO_SHA = "0".repeat(40);
const revisionKeys = Object.freeze([
  "candidateSha",
  "checkoutSha",
  "workerSha",
  "apiSha",
  "schemaSha",
]);

const identifier = (value, path) =>
  check(
    typeof value === "string" && /^[1-9][0-9]*$/u.test(value),
    path,
    "invalid_id",
  );
const supplied = (value, path) =>
  check(value !== undefined, path, "missing_input");
const pins = shape(
  {
    candidateSha: commitSha,
    checkoutSha: commitSha,
    workerSha: commitSha,
    apiSha: commitSha,
    schemaSha: commitSha,
    workflowRunId: identifier,
    workflowRunAttempt: identifier,
  },
  { returnAudio: supplied, noReturn: supplied },
);
const returnPins = shape({
  artifact: controlledArtifact,
  callerWav: controlledArtifact,
  calleeWav: controlledArtifact,
});
const suppressionPins = shape({
  artifact: controlledArtifact,
  directory: supplied,
  // Keep the runner envelope closed. The preflight verifier owns all
  // version, exit status, suppression and private file content checks.
  runner: shape({
    candidate_sha: commitSha,
    ua_version: supplied,
    pbx_package_sha256: hash,
    pbx_package_manifest_sha256: hash,
    timerfd_sha256: hash,
    mode: supplied,
    peer_options: supplied,
    caller_status: supplied,
    peer_status: supplied,
    capture_status: supplied,
    file_sha256: shape({
      "caller.log": hash,
      "capture.log": hash,
      "peer.ready": hash,
      "peer.log": hash,
      "peer.json": hash,
      "caller-first.wav": hash,
      "caller-interrupt.wav": hash,
      "pbx-ingress.wav": hash,
      "sip-rtp.pcap": hash,
    }),
  }),
});
const receiptKind = oneOf("returnAudio", "noReturn");
const row = shape(
  {
    kind: receiptKind,
    conclusion: supplied,
  },
  { bytes: supplied },
);
const frame = PCMU_TRACK_PROFILE.samplesPerPacket;
const capture = list(
  shape({
    direction: oneOf("caller", "callee"),
    ssrc: nat,
    payloadType: nat,
    sequenceNumber: nat,
    timestamp: nat,
    arrivalMs: nat,
    payload: list(integer(0, 255), frame, frame),
  }),
  1,
  2000,
);

function verifyReturn(snapshot, identity, expected) {
  const { packets } = JSON.parse(snapshot.toString("utf8"));
  capture(packets, "packets");
  check(
    snapshot.equals(
      manifestBytes({ ...identity, kind: "returnAudio", packets }),
    ),
    "artifact",
    "receipt_mismatch",
  );
  // Keep JSON intact for validation and canonical byte comparison. Only then
  // convert each payload once for both RTP checks, preserving arrival order.
  const rtpPackets = packets.map((packet) => ({
    ...packet,
    payload: Uint8Array.from(packet.payload),
  }));
  // Bound the reconstructed timeline before allocating WAVs. A gap filled
  // with silence is not an observed frame in this clean synthetic capture.
  for (const role of ["caller", "callee"]) {
    const track = analyzeTrackPackets(
      rtpPackets.filter((p) => p.direction === role),
    );
    check(
      !track.lostPacketCount &&
        !track.duplicatePacketCount &&
        !track.reorderedPacketCount,
      "packets",
      "unclean_track",
    );
  }
  const { tracks } = analyzeBidirectionalCall(rtpPackets);
  check(
    tracks.caller.description.sha256 !== tracks.callee.description.sha256,
    "packets",
    "copied_track_audio",
  );
  verifyArtifactBytes(expected.callerWav, tracks.caller.wavBytes);
  verifyArtifactBytes(expected.calleeWav, tracks.callee.wavBytes);
}

function verifySuppression(snapshot, identity, { directory, runner }) {
  // Only the controller selects local files and supplies the runner facts.
  check(
    snapshot.equals(manifestBytes({ ...identity, kind: "noReturn", runner })),
    "artifact",
    "receipt_mismatch",
  );
  verifyNoReturnEvidence(directory, identity.candidateSha, runner);
}

function failure(error) {
  return {
    status: "failed",
    reason:
      error instanceof EvidenceError ? error.code : "invalid_media_evidence",
  };
}

function diagnose(kind, identity, expected, receipts) {
  const matches = receipts.filter((item) => item.kind === kind);
  if (!matches.length) return { status: "not_found" };
  if (matches.length !== 1)
    return { status: "failed", reason: "duplicate_receipt" };
  try {
    row(matches[0], kind);
    const [{ conclusion, bytes }] = matches;
    if (conclusion === "skipped") return { status: "skipped" };
    if (conclusion !== "success")
      return { status: "failed", reason: "execution_failed" };
    if (bytes === undefined) return { status: "not_found" };

    const positive = kind === "returnAudio";
    (positive ? returnPins : suppressionPins)(expected, kind);
    check(bytes instanceof Uint8Array, "artifact", "expected_bytes");
    const snapshot = Buffer.from(bytes);
    verifyArtifactBytes(expected.artifact, snapshot);
    if (positive) verifyReturn(snapshot, identity, expected);
    else verifySuppression(snapshot, identity, expected);
    return { status: "passed", artifactSha256: expected.artifact.sha256 };
  } catch (error) {
    return failure(error);
  }
}

// The controller retains the source identity and both sets of pins apart
// from the receipts. Preserve repeated observations, even failed attempts.
export function verifyMediaReceipt(control, receipts) {
  const diagnostic = {
    profile: "media_only_deterministic",
    liveAuthorized: false,
    livePasses: 0,
  };
  try {
    pins(control, "control");
    const { returnAudio, noReturn, ...identity } = control;
    check(
      identity.candidateSha !== ZERO_SHA &&
        revisionKeys.every((key) => identity[key] === identity.candidateSha),
      "control",
      "candidate_mismatch",
    );
    list((item, path) => receiptKind(item?.kind, path))(receipts, "receipts");
    const positive = diagnose("returnAudio", identity, returnAudio, receipts);
    const negative = diagnose("noReturn", identity, noReturn, receipts);
    return {
      ...diagnostic,
      ...identity,
      returnAudio: positive,
      noReturn: negative,
      mediaPassed: positive.status === "passed" && negative.status === "passed",
    };
  } catch (error) {
    return {
      ...diagnostic,
      mediaPassed: false,
      returnAudio: failure(error),
      noReturn: failure(error),
    };
  }
}
