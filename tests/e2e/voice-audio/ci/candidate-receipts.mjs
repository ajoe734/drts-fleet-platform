import { EvidenceError, check, commitSha } from "../evidence/format.mjs";
import { verifyMediaReceipt } from "./media-receipt.mjs";
import { verifyOfflineReceipt } from "./offline-receipt.mjs";
import { verifyPostgisReceipt } from "./postgis-receipt.mjs";

// Each verifier binds a receipt to its own control. Receipts of different
// commits can therefore all pass. Here one locked candidate covers the three.
const lanes = {
  offline({ control, bytes }) {
    const result = verifyOfflineReceipt(control, bytes);
    // Case rows stay with the caller. Only the totals are reported.
    delete result.observed;
    return { passed: result.offlinePassed, result };
  },
  postgis({ control, source }) {
    const result = verifyPostgisReceipt(control, source);
    return { passed: result.realDbPassed, result };
  },
  media({ control, receipts }) {
    const result = verifyMediaReceipt(control, receipts);
    return { passed: result.mediaPassed, result };
  },
};

function verifyLane(name, candidateSha, input) {
  if (input === undefined) return { passed: false, reason: "not_found" };
  try {
    // The verifiers require the other four revisions to equal this one.
    check(
      input.control.candidateSha === candidateSha,
      name,
      "candidate_mismatch",
    );
    const { passed, result } = lanes[name](input);
    return passed
      ? { passed, result }
      : { passed: false, reason: "not_passed", result };
  } catch (error) {
    // Never reflect the input or an arbitrary message.
    const known = error instanceof EvidenceError;
    return { passed: false, reason: known ? error.code : "invalid_input" };
  }
}

/**
 * The controller supplies the locked candidate and, for each lane, the same
 * arguments the lane's own verifier takes. An absent lane is `not_found`.
 * The lanes come from separate runs, so each result keeps its own run identity.
 */
export function verifyCandidateReceipts(candidateSha, inputs) {
  commitSha(candidateSha, "candidateSha");
  check(!/^0+$/u.test(candidateSha), "candidateSha", "zero_candidate_sha");
  for (const name of Object.keys(inputs))
    check(Object.hasOwn(lanes, name), "receipts", "unknown_lane");
  const results = Object.fromEntries(
    Object.keys(lanes).map((name) => [
      name,
      verifyLane(name, candidateSha, inputs[name]),
    ]),
  );
  return {
    candidateSha,
    ...results,
    allPassed: Object.values(results).every(({ passed }) => passed === true),
    liveAuthorized: false,
    livePasses: 0,
  };
}
