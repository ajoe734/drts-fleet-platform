import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  cpSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { scanObjectForDeniedPatterns } from "../../../../tools/voice-d2-live-provider/budget-and-privacy.mjs";
import { validateCorpus } from "../../../fixtures/voice-audio-e2e/validate.mjs";
import { transcodeWavToPcmu } from "../../../fixtures/voice-audio-e2e/wav.mjs";
import { compileAllCases, indexPlaybackAssets } from "../scenario/timeline.mjs";
import { bookingMaterials } from "./booking-caller.mjs";
import {
  B01_CONTEXT_SHA256,
  BOOKING_RESPONSE_CATALOG_VERSION,
  BOOKING_RESPONSE_CRITERIA_SHA256,
  BOOKING_RESPONSE_CRITERIA_V2_SHA256,
  BOOKING_RESPONSE_SPECS,
  b01ContextDigest,
  loadBookingResponses,
} from "./booking-responses.mjs";

const fixtureRoot = new URL(
  "../../../fixtures/voice-audio-e2e/",
  import.meta.url,
);
const casesJson = JSON.parse(
  readFileSync(
    new URL(
      "../../../fixtures/voice-customer-service/cases-86.json",
      import.meta.url,
    ),
    "utf8",
  ),
);
const corpusManifest = JSON.parse(
  readFileSync(new URL("manifest.json", fixtureRoot), "utf8"),
);
const responseManifest = JSON.parse(
  readFileSync(new URL("booking-responses/manifest.json", fixtureRoot), "utf8"),
);
const { playbackAssets: corpusAssets } = await validateCorpus(corpusManifest);
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

function tempFixtureRoot(t) {
  const dir = mkdtempSync(join(tmpdir(), "b01-responses-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(
    new URL("booking-responses", fixtureRoot),
    join(dir, "booking-responses"),
    { recursive: true },
  );
  return { dir, url: pathToFileURL(dir + "/") };
}

test("loads checked-in B01 auxiliary response catalog with strict provenance and hashes", async () => {
  const loaded = await loadBookingResponses({ corpusAssets });
  assert.equal(loaded.catalog_version, BOOKING_RESPONSE_CATALOG_VERSION);
  assert.equal(loaded.b01_context_sha256, B01_CONTEXT_SHA256);
  assert.equal(loaded.criteria_sha256, BOOKING_RESPONSE_CRITERIA_SHA256);
  assert.equal(loaded.criteria_v2_sha256, BOOKING_RESPONSE_CRITERIA_V2_SHA256);
  assert.equal(b01ContextDigest(casesJson.cases), B01_CONTEXT_SHA256);

  assert.deepEqual([...loaded.approvedBranches].sort(), [
    "dropoff",
    "pardon",
    "party",
    "pickup",
    "repeat",
    "timing",
    "unclear",
  ]);
  assert.deepEqual([...loaded.unachievedBranches].sort(), ["correct", "route"]);
  assert.deepEqual([...loaded.refusedBranches].sort(), [
    "affirm",
    "contact",
    "entrance",
    "needs",
  ]);
  assert.equal(loaded.playbackAssets.length, 7);
  assert.equal(loaded.byBranch.size, 7);
  assert.equal(scanObjectForDeniedPatterns(responseManifest).ok, true);

  for (const branch of loaded.approvedBranches) {
    const spec = BOOKING_RESPONSE_SPECS[branch];
    const entry = loaded.byBranch.get(branch);
    assert.ok(entry, branch);
    assert.equal(entry.origin, "b01_auxiliary_response");
    assert.equal(entry.case_id, "VA-B01");
    assert.equal(entry.turn_id, spec.turn_id);
    assert.equal(entry.event_ref, spec.event_ref);
    assert.equal(entry.text_sha256, spec.text_sha256);
    assert.equal(spec.forbids_confirmation, true);
    assert.doesNotMatch(
      spec.approved_text,
      /中壢|中山路|中央路|松山機場|桃園機場|預約|行李|輪椅|兒童座椅|寵物|導盲犬|聯絡人|電話|入口|大門/u,
      branch,
    );
    const asset = loaded.playbackAssets.find(
      (a) => a.utterance_id === entry.media.utterance_id,
    );
    assert.ok(asset, branch);
    assert.equal(asset.source_turn_id, spec.turn_id);
    assert.equal(Object.hasOwn(asset, "turn_id"), false);
    for (const forbidden of [
      "approved_text",
      "transcript",
      "synthesis",
      "listening",
    ]) {
      assert.equal(Object.hasOwn(asset, forbidden), false);
    }
    const wavBytes = readFileSync(
      new URL(asset.original.location, fixtureRoot),
    );
    const pcmuBytes = readFileSync(
      new URL(asset.transcoded.location, fixtureRoot),
    );
    assert.equal(sha256(wavBytes), spec.wavSha256);
    assert.equal(sha256(pcmuBytes), spec.pcmuSha256);
    assert.equal(transcodeWavToPcmu(wavBytes).bytes.equals(pcmuBytes), true);
    assert.equal(pcmuBytes.length % 160, 0);
  }
  for (const branch of [
    ...loaded.unachievedBranches,
    ...loaded.refusedBranches,
  ]) {
    assert.equal(loaded.byBranch.has(branch), false, branch);
  }
});

test("rejects wrong case_id, unknown branch, unauthorized refused/unachieved branch, and duplicates", async () => {
  const wrongCases = ["VA-B02", "VA-R06", "VA-C12"];
  for (const caseId of wrongCases) {
    const manifest = structuredClone(responseManifest);
    manifest.clips[0].case_id = caseId;
    await assert.rejects(
      loadBookingResponses({ manifest, corpusAssets }),
      /wrong_case_id/,
    );
  }

  for (const badBranch of [
    "entrance",
    "needs",
    "contact",
    "affirm",
    "route",
    "correct",
  ]) {
    const manifest = structuredClone(responseManifest);
    manifest.clips[0].branch = badBranch;
    await assert.rejects(
      loadBookingResponses({ manifest, corpusAssets }),
      /unauthorized_response_branch/,
      badBranch,
    );
  }

  const unknown = structuredClone(responseManifest);
  unknown.clips[0].branch = "invented_branch";
  await assert.rejects(
    loadBookingResponses({ manifest: unknown, corpusAssets }),
    /unknown_response_branch/,
  );

  const dupBranch = structuredClone(responseManifest);
  dupBranch.clips.push(structuredClone(dupBranch.clips[0]));
  await assert.rejects(
    loadBookingResponses({ manifest: dupBranch, corpusAssets }),
    /duplicate_response_branch/,
  );

  const dupUtt = structuredClone(responseManifest);
  dupUtt.clips[1].utterance_id = dupUtt.clips[0].utterance_id;
  await assert.rejects(
    loadBookingResponses({ manifest: dupUtt, corpusAssets }),
    /duplicate_utterance_id/,
  );
});

test("rejects word mismatch, swapped audio between branches, and corpus audio reuse", async () => {
  const wrongText = structuredClone(responseManifest);
  wrongText.clips[0].text_sha256 = "0".repeat(64);
  await assert.rejects(
    loadBookingResponses({ manifest: wrongText, corpusAssets }),
    /text_sha256_mismatch/,
  );

  const wrongTerms = structuredClone(responseManifest);
  wrongTerms.clips[0].required_terms_sha256 = "0".repeat(64);
  await assert.rejects(
    loadBookingResponses({ manifest: wrongTerms, corpusAssets }),
    /text_sha256_mismatch/,
  );

  const swappedText = structuredClone(responseManifest);
  const pickupClip = swappedText.clips.find((c) => c.branch === "pickup");
  const dropoffClip = swappedText.clips.find((c) => c.branch === "dropoff");
  [pickupClip.text_sha256, dropoffClip.text_sha256] = [
    dropoffClip.text_sha256,
    pickupClip.text_sha256,
  ];
  await assert.rejects(
    loadBookingResponses({ manifest: swappedText, corpusAssets }),
    /text_sha256_mismatch/,
  );

  const swappedAudio = structuredClone(responseManifest);
  const p = swappedAudio.clips.find((c) => c.branch === "pickup");
  const d = swappedAudio.clips.find((c) => c.branch === "dropoff");
  [p.original, d.original] = [d.original, p.original];
  [p.transcoded, d.transcoded] = [d.transcoded, p.transcoded];
  await assert.rejects(
    loadBookingResponses({ manifest: swappedAudio, corpusAssets }),
    /clip_recipe_audio_mismatch/,
  );

  for (const turnId of ["utt_b01_01", "utt_b01_02", "utt_c12_01"]) {
    const asset = corpusAssets.find((a) => a.turn_id === turnId);
    assert.ok(asset, turnId);
    const reused = structuredClone(responseManifest);
    reused.clips[0].original = { ...asset.original };
    reused.clips[0].transcoded = { ...asset.transcoded };
    await assert.rejects(
      loadBookingResponses({ manifest: reused, corpusAssets }),
      /clip_location_invalid|clip_recipe_audio_mismatch|corpus_audio_reused/,
      turnId,
    );
  }
});

test("rejects cross-timing turn_id and event_ref bindings", async () => {
  const pickupAsPost = structuredClone(responseManifest);
  const pickup = pickupAsPost.clips.find((c) => c.branch === "pickup");
  pickup.turn_id = "utt_b01_02";
  await assert.rejects(
    loadBookingResponses({ manifest: pickupAsPost, corpusAssets }),
    /turn_timing_mismatch/,
  );

  const pickupWithEvent = structuredClone(responseManifest);
  pickupWithEvent.clips.find((c) => c.branch === "pickup").event_ref =
    "evt_b01_rb";
  await assert.rejects(
    loadBookingResponses({ manifest: pickupWithEvent, corpusAssets }),
    /turn_timing_mismatch/,
  );

  const unclearAsPre = structuredClone(responseManifest);
  const unclear = unclearAsPre.clips.find((c) => c.branch === "unclear");
  unclear.turn_id = "utt_b01_01";
  await assert.rejects(
    loadBookingResponses({ manifest: unclearAsPre, corpusAssets }),
    /turn_timing_mismatch/,
  );

  const unclearNoEvent = structuredClone(responseManifest);
  unclearNoEvent.clips.find((c) => c.branch === "unclear").event_ref = null;
  await assert.rejects(
    loadBookingResponses({ manifest: unclearNoEvent, corpusAssets }),
    /turn_timing_mismatch/,
  );
});

test("rejects missing files, symlink escape, bad hashes, bad transcode, and modified WAV", async (t) => {
  const { dir, url } = tempFixtureRoot(t);
  const target = responseManifest.clips[0];
  const wavPath = join(dir, target.original.location);
  const pcmuPath = join(dir, target.transcoded.location);
  const origWav = readFileSync(wavPath);
  const origPcmu = readFileSync(pcmuPath);

  // Missing WAV
  unlinkSync(wavPath);
  await assert.rejects(
    loadBookingResponses({
      assetRoot: url,
      manifest: responseManifest,
      corpusAssets,
    }),
    /clip_missing/,
  );
  writeFileSync(wavPath, origWav);

  // Missing PCMU
  unlinkSync(pcmuPath);
  await assert.rejects(
    loadBookingResponses({
      assetRoot: url,
      manifest: responseManifest,
      corpusAssets,
    }),
    /clip_missing/,
  );
  writeFileSync(pcmuPath, origPcmu);

  // Symlink escape
  const outside = mkdtempSync(join(tmpdir(), "b01-outside-"));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  const outsidePcmu = join(outside, "escape.ulaw");
  writeFileSync(outsidePcmu, origPcmu);
  unlinkSync(pcmuPath);
  symlinkSync(outsidePcmu, pcmuPath);
  await assert.rejects(
    loadBookingResponses({
      assetRoot: url,
      manifest: responseManifest,
      corpusAssets,
    }),
    /clip_location_invalid/,
  );
  unlinkSync(pcmuPath);
  writeFileSync(pcmuPath, origPcmu);

  // Wrong declared hash
  const badHash = structuredClone(responseManifest);
  badHash.clips[0].transcoded.sha256 = "f".repeat(64);
  await assert.rejects(
    loadBookingResponses({
      assetRoot: url,
      manifest: badHash,
      corpusAssets,
    }),
    /clip_hash_mismatch/,
  );

  // Corrupted PCMU bytes with matching manifest hash -> pinned recipe mismatch
  const badPcmu = Buffer.from(origPcmu);
  badPcmu[0] ^= 0xff;
  writeFileSync(pcmuPath, badPcmu);
  const rehashedPcmu = structuredClone(responseManifest);
  rehashedPcmu.clips[0].transcoded.sha256 = sha256(badPcmu);
  await assert.rejects(
    loadBookingResponses({
      assetRoot: url,
      manifest: rehashedPcmu,
      corpusAssets,
    }),
    /clip_recipe_audio_mismatch/,
  );
  writeFileSync(pcmuPath, origPcmu);

  // Modified WAV bytes with matching hash -> pinned recipe mismatch
  const badWav = Buffer.from(origWav);
  badWav[44] ^= 1;
  writeFileSync(wavPath, badWav);
  const rehashedWav = structuredClone(responseManifest);
  rehashedWav.clips[0].original.sha256 = sha256(badWav);
  await assert.rejects(
    loadBookingResponses({
      assetRoot: url,
      manifest: rehashedWav,
      corpusAssets,
    }),
    /clip_recipe_audio_mismatch/,
  );
});

test("rejects unqualified dual-ASR scores, wrong version/recipe, and drifted VA-B01 context", async () => {
  for (const patch of [
    { paraformer: 7 },
    { sense_voice: 7 },
    { paddings: 10 },
    { required: 7 },
    { short_sentence_exact: true },
  ]) {
    const m = structuredClone(responseManifest);
    Object.assign(m.clips[0].listening, patch);
    await assert.rejects(
      loadBookingResponses({ manifest: m, corpusAssets }),
      /clip_listening_unqualified/,
    );
  }

  for (const patch of [
    { schema_version: "2.0.0" },
    { catalog_version: "wrong" },
    { case_id: "VA-B02" },
  ]) {
    await assert.rejects(
      loadBookingResponses({
        manifest: { ...responseManifest, ...patch },
        corpusAssets,
      }),
      /response_manifest_version_mismatch/,
    );
  }

  const badVoice = structuredClone(responseManifest);
  badVoice.clips[0].synthesis.voice = 3;
  await assert.rejects(
    loadBookingResponses({ manifest: badVoice, corpusAssets }),
    /clip_recipe_audio_mismatch/,
  );

  const badModel = structuredClone(responseManifest);
  badModel.clips[0].synthesis.model_sha256 = "0".repeat(64);
  await assert.rejects(
    loadBookingResponses({ manifest: badModel, corpusAssets }),
    /clip_recipe_audio_mismatch/,
  );

  const driftedCases = structuredClone(casesJson.cases);
  driftedCases.find(
    (c) => c.case_id === "VA-B01",
  ).reproducible_inputs.turns_or_steps[0].content_or_event += "（變更）";
  await assert.rejects(
    loadBookingResponses({
      manifest: responseManifest,
      corpusAssets,
      cases: driftedCases,
    }),
    /b01_context_mismatch/,
  );
});

test("verifies approved text and required_terms SHA-256 across all approved and unachieved specs", () => {
  const checked = [];
  for (const [branch, spec] of Object.entries(BOOKING_RESPONSE_SPECS)) {
    if (!Object.hasOwn(spec, "approved_text")) continue;
    checked.push(branch);
    assert.equal(
      sha256(spec.approved_text),
      spec.text_sha256,
      `${branch} text_sha256`,
    );
    assert.equal(
      sha256(JSON.stringify(spec.required_terms)),
      spec.required_terms_sha256,
      `${branch} required_terms_sha256`,
    );
    if (spec.authorization === "approved_auxiliary") {
      assert.equal(
        sha256(spec.synthesis_input),
        spec.input_sha256,
        `${branch} input_sha256`,
      );
      assert.equal(
        spec.criteriaSha256,
        BOOKING_RESPONSE_CRITERIA_SHA256,
        `${branch} criteriaSha256`,
      );
    }
  }
  assert.deepEqual(checked.sort(), [
    "correct",
    "dropoff",
    "pardon",
    "party",
    "pickup",
    "repeat",
    "route",
    "timing",
    "unclear",
  ]);
});

test("B01 auxiliary media cannot replace or supply an original timeline turn", async () => {
  const compile = (assets) => compileAllCases(indexPlaybackAssets(assets));
  for (const missing of [
    [],
    ["utt_b01_01"],
    ["utt_b01_02"],
    ["utt_b01_01", "utt_b01_02"],
  ]) {
    const manifest = structuredClone(corpusManifest);
    manifest.utterances = manifest.utterances.filter(
      (u) => !missing.includes(u.turn_id),
    );
    const original = await validateCorpus(manifest);
    const materials = await bookingMaterials(manifest);
    const plans = compile(materials.playbackAssets);
    assert.deepEqual(plans, compile(original.playbackAssets));
    assert.equal(
      plans.find((p) => p.case_id === "VA-B01").readiness,
      missing.length ? "blocked" : "ready",
    );
    for (const row of materials.rows.filter((r) => r.media)) {
      assert.ok(
        materials.playbackAssets.some(
          (a) => a.transcoded.sha256 === row.media.transcoded_sha256,
        ),
        row.branch,
      );
    }
  }
});

test("rejects mismatched criteria hashes and cross-manifest utterance_id collisions in both loader and bookingMaterials", async () => {
  const materials = await bookingMaterials(corpusManifest);
  assert.equal(
    materials.responses.criteria_sha256,
    BOOKING_RESPONSE_CRITERIA_SHA256,
  );
  assert.equal(
    materials.responses.criteria_v2_sha256,
    BOOKING_RESPONSE_CRITERIA_V2_SHA256,
  );
  const mergedIds = materials.playbackAssets.map((a) => a.utterance_id);
  assert.equal(new Set(mergedIds).size, mergedIds.length);

  const badClipCriteria = structuredClone(responseManifest);
  badClipCriteria.clips[0].listening.criteria_sha256 = "0".repeat(64);
  await assert.rejects(
    loadBookingResponses({ manifest: badClipCriteria, corpusAssets }),
    /criteria_sha256_mismatch/,
  );
  await assert.rejects(
    bookingMaterials(corpusManifest, { responseManifest: badClipCriteria }),
    /criteria_sha256_mismatch/,
  );

  const badTopCriteria = structuredClone(responseManifest);
  badTopCriteria.criteria_v2_sha256 = "0".repeat(64);
  await assert.rejects(
    loadBookingResponses({ manifest: badTopCriteria, corpusAssets }),
    /criteria_sha256_mismatch/,
  );
  await assert.rejects(
    bookingMaterials(corpusManifest, { responseManifest: badTopCriteria }),
    /criteria_sha256_mismatch/,
  );

  const missingTopCriteria = structuredClone(responseManifest);
  delete missingTopCriteria.criteria_v2_sha256;
  await assert.rejects(
    loadBookingResponses({ manifest: missingTopCriteria, corpusAssets }),
    /criteria_sha256_mismatch/,
  );
  await assert.rejects(
    bookingMaterials(corpusManifest, { responseManifest: missingTopCriteria }),
    /criteria_sha256_mismatch/,
  );

  for (const existingId of [
    corpusAssets[0].utterance_id,
    materials.rows[0].media.utterance_id,
  ]) {
    const dupCrossManifest = structuredClone(responseManifest);
    dupCrossManifest.clips[0].utterance_id = existingId;
    await assert.rejects(
      loadBookingResponses({ manifest: dupCrossManifest, corpusAssets }),
      /duplicate_utterance_id/,
    );
    await assert.rejects(
      bookingMaterials(corpusManifest, { responseManifest: dupCrossManifest }),
      /duplicate_utterance_id/,
    );
  }
});
