import { validateCorpus } from "../../../fixtures/voice-audio-e2e/validate.mjs";
import { compileCase, indexPlaybackAssets } from "../scenario/timeline.mjs";

// The relation is to the original caller turn, not permission to replay it.
// Only an explicit request to repeat the entire request can use it again.
const questions = [
  "pickup",
  "dropoff",
  "route",
  "entrance",
  "party",
  "timing",
  "contact",
  "needs",
  "affirm",
  "repeat",
  "pardon",
];
function relation(branch) {
  const answer = !questions.includes(branch) && branch !== "request";
  return {
    branch,
    turn_id: answer ? "utt_b01_02" : "utt_b01_01",
    ...(answer && { event_ref: "evt_b01_rb" }),
    ...(branch === "reject" && { source_turn_id: "utt_c12_01" }),
  };
}

/** Inspect exactly the same approved assets that the UA will play. */
export async function bookingMaterials(manifest) {
  const { playbackAssets } = await validateCorpus(manifest);
  const index = indexPlaybackAssets(
    playbackAssets.filter((a) => a.source_type === "synthetic_tts"),
  );
  const booking = compileCase("VA-B01", index);
  const refusal = compileCase("VA-C12", index);
  const branches = [
    "request",
    ...questions,
    "confirm",
    "correct",
    "reject",
    "unclear",
  ];
  const rows = branches.map((branch) => {
    const link = relation(branch);
    const plan = branch === "reject" ? refusal : booking;
    const id = link.source_turn_id ?? link.turn_id;
    const media = ["request", "confirm", "reject"].includes(branch)
      ? plan.steps.find((s) => s.turn_id === id)?.media
      : null;
    if (!media) return { ...link, reason: "missing_branch_audio" };
    return { ...link, media };
  });
  return { playbackAssets, rows };
}
