import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, mkdir, open, unlink } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { transcodeWavToPcmu } from "../../../fixtures/voice-audio-e2e/wav.mjs";
import {
  check,
  caseShape,
  controlledArtifact,
  digestBytes,
  hash,
  LIVE,
  manifestBytes,
  manifestSha256,
  planShape,
  providerInputDeliveryProjection,
  runShape,
} from "./format.mjs";
import { validateBundle } from "./validate.mjs";

// Load the worker's shared decoder from its CommonJS package with Node 22.
const {
  ASTERISK_WAV_SAMPLE_BYTES,
  ASTERISK_WAV_SAMPLE_RATE,
  getAsteriskWavPcm,
} = createRequire(import.meta.url)(
  "../../../../apps/voice-media-worker/src/recording/asterisk-wav.ts",
);

const MAX_MANIFEST_BYTES = 16 * 1024 * 1024;
const filePath = (root, kind, sha256) => join(root, kind, `${sha256}.json`);
const manifests = { runs: runShape, cases: caseShape, plans: planShape };

export function verifyArtifactBytes(reference, bytes) {
  controlledArtifact(reference, "artifact");
  check(
    Buffer.isBuffer(bytes) || bytes instanceof Uint8Array,
    "artifact",
    "expected_bytes",
  );
  check(
    digestBytes(bytes) === reference.sha256,
    "artifact",
    "artifact_digest_mismatch",
  );
}

const samplesPerMs = ASTERISK_WAV_SAMPLE_RATE / 1_000;
const pcmuSaturation = 32_124;
const pcmFullScale = 32_768;
const frameSamples = 20 * samplesPerMs;
const frameBytes = frameSamples * ASTERISK_WAV_SAMPLE_BYTES;
// Match the live-provider ARI loopback observer's non-silent frame threshold.
const audibleFrameRms = 0.01;
const quietPeak = audibleFrameRms * pcmFullScale;
const audibleFrameEnergy = frameSamples * quietPeak ** 2;
const replayCorrelation = 0.995;

function pcmStats(pcm) {
  let minimum = Infinity;
  let maximum = -Infinity;
  let silentSamples = 0;
  let clippedSamples = 0;
  let sum = 0;
  let sumSquares = 0;
  for (
    let offset = 0;
    offset < pcm.length;
    offset += ASTERISK_WAV_SAMPLE_BYTES
  ) {
    const sample = pcm.readInt16LE(offset);
    sum += sample;
    sumSquares += sample * sample;
    minimum = Math.min(minimum, sample);
    maximum = Math.max(maximum, sample);
    if (sample === 0) silentSamples += 1;
    if (Math.abs(sample) >= pcmuSaturation) clippedSamples += 1;
  }
  const count = pcm.length / ASTERISK_WAV_SAMPLE_BYTES;
  const mean = sum / count;
  const centeredEnergy = Math.max(0, sumSquares - sum * mean);
  return {
    audible: maximum - minimum >= 8,
    normalizedAcRms: Math.sqrt(centeredEnergy / count) / pcmFullScale,
    silentSamples,
    clippedSamples,
    mean,
    centeredEnergy,
  };
}

function trimQuietPcmEdges(pcm) {
  let start = 0;
  let end = pcm.length;
  while (start < end && Math.abs(pcm.readInt16LE(start)) < quietPeak) {
    start += ASTERISK_WAV_SAMPLE_BYTES;
  }
  while (
    end > start &&
    Math.abs(pcm.readInt16LE(end - ASTERISK_WAV_SAMPLE_BYTES)) < quietPeak
  ) {
    end -= ASTERISK_WAV_SAMPLE_BYTES;
  }
  return pcm.subarray(start, end);
}

function firstAudibleFrameEndOffset(pcm, reverse = false) {
  const sampleBytes = ASTERISK_WAV_SAMPLE_BYTES;
  const origin = reverse ? pcm.length - sampleBytes : 0;
  const direction = reverse ? -1 : 1;
  let sum = 0;
  let sumSquares = 0;
  for (let offset = 0; offset < pcm.length; offset += sampleBytes) {
    const sample = pcm.readInt16LE(origin + direction * offset);
    sum += sample;
    sumSquares += sample * sample;
    if (offset >= frameBytes) {
      const leaving = pcm.readInt16LE(
        origin + direction * (offset - frameBytes),
      );
      sum -= leaving;
      sumSquares -= leaving * leaving;
    }
    const count = Math.min(frameSamples, offset / sampleBytes + 1);
    // Use the full-frame energy floor even at the edges of a short slice.
    if (sumSquares - (sum * sum) / count >= audibleFrameEnergy) return offset;
  }
  return pcm.length;
}

function audibleEdgeOffset(pcm, reverse = false) {
  let offset = firstAudibleFrameEndOffset(pcm, reverse);
  if (offset === pcm.length) return offset;
  // Recover the signal edge before enough energy accumulated to detect it.
  const sampleBytes = ASTERISK_WAV_SAMPLE_BYTES;
  while (offset >= sampleBytes) {
    const prior = reverse ? pcm.length - offset : offset - sampleBytes;
    if (Math.abs(pcm.readInt16LE(prior)) < quietPeak) break;
    offset -= sampleBytes;
  }
  return offset;
}

function matchesReadbackWindow(playback, utterance) {
  if (utterance.length > playback.length) return false;
  const sampleBytes = ASTERISK_WAV_SAMPLE_BYTES;
  const sampleCount = utterance.length / sampleBytes;
  const { mean, centeredEnergy } = pcmStats(utterance);
  if (centeredEnergy === 0) return false;
  const centeredReply = Float64Array.from(
    { length: sampleCount },
    (_, index) => utterance.readInt16LE(index * sampleBytes) - mean,
  );
  const maxError = 2 * centeredEnergy * (1 - replayCorrelation);

  let sum = 0;
  let sumSquares = 0;
  for (let offset = 0; offset < utterance.length; offset += sampleBytes) {
    const sample = playback.readInt16LE(offset);
    sum += sample;
    sumSquares += sample * sample;
  }
  const lastStart = playback.length - utterance.length;
  for (let start = 0; start <= lastStart; start += sampleBytes) {
    const windowMean = sum / sampleCount;
    const energy = sumSquares - sum * windowMean;
    if (energy > 0) {
      // Equalize DC and gain. Squared error can only grow as samples are added.
      const gain = Math.sqrt(centeredEnergy / energy);
      let error = 0;
      for (let index = 0; index < sampleCount && error <= maxError; index++) {
        const sample = playback.readInt16LE(start + index * sampleBytes);
        error += ((sample - windowMean) * gain - centeredReply[index]) ** 2;
      }
      if (error <= maxError) return true;
    }
    if (start === lastStart) break;
    const leaving = playback.readInt16LE(start);
    const entering = playback.readInt16LE(start + utterance.length);
    sum += entering - leaving;
    sumSquares += entering * entering - leaving * leaving;
  }
  return false;
}

function containsReadbackReplay(playback, utterance) {
  if (matchesReadbackWindow(playback, utterance)) return true;

  const start = audibleEdgeOffset(utterance);
  const end = utterance.length - audibleEdgeOffset(utterance, true);
  const core = utterance.subarray(start, end);
  if (
    core.length < utterance.length &&
    firstAudibleFrameEndOffset(core) < core.length &&
    matchesReadbackWindow(playback, core)
  ) {
    return true;
  }

  // A click can touch the replay without making its own edge audible. Allow
  // a cut only before the discarded edge reaches the full-frame energy floor.
  const lastStart = firstAudibleFrameEndOffset(utterance);
  if (lastStart === utterance.length) return false;
  const firstEnd =
    utterance.length - firstAudibleFrameEndOffset(utterance, true);
  const sampleBytes = ASTERISK_WAV_SAMPLE_BYTES;
  // Earlier starts add samples outside the first audible frame. One frame of
  // starts suffices to find an audible subwindow of a contiguous replay.
  const firstStart = Math.max(0, lastStart - frameBytes + sampleBytes);
  for (let cut = firstStart; cut <= lastStart; cut += sampleBytes) {
    const rest = utterance.subarray(cut);
    const audibleEnd = firstAudibleFrameEndOffset(rest);
    if (audibleEnd === rest.length) continue;
    const end = Math.max(firstEnd, cut + audibleEnd + sampleBytes);
    if (matchesReadbackWindow(playback, utterance.subarray(cut, end))) {
      return true;
    }
  }
  return false;
}

function expectedUtteranceEvidence(item, readback) {
  return manifestSha256({
    workerSessionIdHash: item.workerSessionIdHash,
    callerChannelIdHash: item.callerChannelIdHash,
    callerTraceSha256: item.mediaTraceSha256,
    workerUtterance: {
      idHash: item.utteranceIdHash,
      startedMs: item.utteranceStartedMs,
      endedMs: item.utteranceEndedMs,
      pcmSha256: item.utterancePcmSha256,
      speechCandidate: true,
      likelyEcho: false,
    },
    playback: {
      idHash: item.playbackIdHash,
      generation: item.playbackGeneration,
      sequence: item.playbackSequence,
      traceSha256: item.playbackTraceSha256,
      pcmSha256: readback.pcmSha256,
    },
    consumedSource: {
      requestIdHash: item.requestIdHash,
      utteranceIdHash: item.utteranceIdHash,
    },
    echoAssessment: item.echoAssessment,
  });
}

function verifyInputWav(bytes, expectedPcmu) {
  let pcmu;
  try {
    pcmu = transcodeWavToPcmu(bytes).bytes;
  } catch {
    check(false, "artifact", "invalid_input_wav");
  }
  // The same WAV must reproduce every declared PCMU, even across cases.
  check(
    expectedPcmu.size === 1 && expectedPcmu.has(digestBytes(pcmu)),
    "artifact",
    "input_transcode_mismatch",
  );
}

function verifyTrackWav(bytes, claims) {
  const data = getAsteriskWavPcm(bytes, "closed");
  check(data, "artifact", `invalid_${claims[0].direction}_wav`);
  const pcm = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  const sampleCount = pcm.length / ASTERISK_WAV_SAMPLE_BYTES;
  const { audible, silentSamples, clippedSamples } = pcmStats(pcm);
  const silencePpm = Math.round((silentSamples * 1_000_000) / sampleCount);
  for (const claim of claims) {
    check(audible, "artifact", `silent_${claim.direction}_wav`);
    check(
      sampleCount === claim.durationMs * samplesPerMs &&
        silencePpm === claim.silencePpm &&
        clippedSamples === claim.clippedSamples,
      "artifact",
      `${claim.direction}_wav_metrics_mismatch`,
    );
    for (const {
      start,
      end,
      sha256,
      kind,
      comparison,
      comparisonStart,
    } of claim.segmentOffsets) {
      const segment = pcm.subarray(start, end);
      check(
        digestBytes(segment) === sha256,
        "artifact",
        `${kind}_pcm_digest_mismatch`,
      );
      check(
        kind === "provider_input" || kind === "confirmation_readback"
          ? firstAudibleFrameEndOffset(segment) < segment.length
          : pcmStats(segment).audible,
        "artifact",
        `silent_${kind}_wav`,
      );
      if (comparison) {
        comparison[claim.direction] = Buffer.from(
          pcm.subarray(comparisonStart ?? start, end),
        );
      }
      if (kind === "provider_return") {
        check(
          pcmStats(segment.subarray(0, frameBytes)).normalizedAcRms >=
            audibleFrameRms,
          "artifact",
          "silent_provider_return_onset",
        );
      }
    }
  }
}

// The hosted caller owns storage authentication and uses only the hash URI.
// Keep resolver failures and external paths out of evidence diagnostics.
export async function verifyBundleArtifacts(bundle, pins, resolveArtifact) {
  const summary = validateBundle(bundle, pins);
  check(typeof resolveArtifact === "function", "artifact", "resolver_required");
  const references = new Map();
  const trackWavs = new Map();
  const inputTranscodes = new Map();
  const confirmationChecks = [];
  // Snapshot the byte checks alongside the references before awaiting the resolver.
  for (const record of bundle.cases) {
    if (record.status !== "pass") continue;
    const { observed } = record.execution;
    const { media, confirmations, provider } = observed;
    const output = media.assistantOutput;
    const segments = { caller: [], assistant: [] };
    for (const event of provider.events) {
      if (event.kind !== "input_delivered") continue;
      const { callerInput, inputDeliveryEvidence } = event;
      check(
        inputDeliveryEvidence.sha256 ===
          manifestSha256(providerInputDeliveryProjection(observed, event)),
        "artifact",
        "unbound_provider_input_delivery_evidence",
      );
      segments.caller.push({
        startMs: callerInput.firstCapturedMs,
        endMs: callerInput.captureEndedMs,
        sha256: callerInput.pcmSha256,
        kind: "provider_input",
      });
    }
    if (record.evidenceLabel === LIVE) {
      for (const { wav, transcoded } of media.inputs) {
        const expected = inputTranscodes.get(wav.sha256) ?? new Set();
        expected.add(transcoded.sha256);
        inputTranscodes.set(wav.sha256, expected);
      }
      const readbacks = new Map(
        (media.confirmationReadbacks ?? []).map((item) => [
          item.playbackIdHash,
          item,
        ]),
      );
      for (const item of confirmations) {
        const readback = readbacks.get(item.playbackIdHash);
        const comparison = {
          evidenceSha256: item.utteranceEvidence?.sha256,
          expectedSha256: expectedUtteranceEvidence(item, readback),
        };
        confirmationChecks.push(comparison);
        segments.caller.push({
          startMs: item.utteranceStartedMs,
          endMs: item.utteranceEndedMs,
          sha256: item.utterancePcmSha256,
          kind: "confirmation_utterance",
          comparison,
        });
        segments.assistant.push({
          startMs: readback.firstCapturedMs,
          endMs: readback.captureEndedMs,
          sha256: readback.pcmSha256,
          kind: "confirmation_readback",
          comparison,
          comparisonStartMs: Math.max(
            item.playbackStartedMs,
            media.assistantCaptureStartedMs,
          ),
        });
      }
    }
    segments.assistant.push({
      startMs: output.firstCapturedMs,
      endMs: output.captureEndedMs,
      sha256: output.pcmSha256,
      kind: "provider_return",
    });
    for (const direction of ["caller", "assistant"]) {
      const { wav, durationMs, silencePpm, clippedSamples } = media[direction];
      const claims = trackWavs.get(wav.sha256) ?? [];
      const byteOffset = (atMs) =>
        (atMs - media[`${direction}CaptureStartedMs`]) *
        samplesPerMs *
        ASTERISK_WAV_SAMPLE_BYTES;
      claims.push({
        direction,
        durationMs,
        silencePpm,
        clippedSamples,
        segmentOffsets: segments[direction].map(
          ({ startMs, endMs, comparisonStartMs, ...segment }) => ({
            start: byteOffset(startMs),
            end: byteOffset(endMs),
            comparisonStart:
              comparisonStartMs === undefined
                ? undefined
                : byteOffset(comparisonStartMs),
            ...segment,
          }),
        ),
      });
      trackWavs.set(wav.sha256, claims);
    }
  }
  function collect(value) {
    if (value === null || typeof value !== "object") return;
    if (Object.hasOwn(value, "uri")) {
      references.set(value.sha256, { ...value });
      return;
    }
    for (const child of Object.values(value)) collect(child);
  }
  collect({ run: bundle.run, cases: bundle.cases });
  for (const reference of references.values()) {
    const expectedPcmu = inputTranscodes.get(reference.sha256);
    let bytes;
    try {
      bytes = await resolveArtifact(reference.uri);
      // Hash and transcode the same private copy of the resolver's byte view.
      if (expectedPcmu && bytes instanceof Uint8Array)
        bytes = Buffer.from(bytes);
    } catch {
      check(false, "artifact", "artifact_unavailable");
    }
    verifyArtifactBytes(reference, bytes);
    if (expectedPcmu) verifyInputWav(bytes, expectedPcmu);
    const claims = trackWavs.get(reference.sha256);
    if (claims) verifyTrackWav(bytes, claims);
  }
  for (const {
    caller,
    assistant,
    evidenceSha256,
    expectedSha256,
  } of confirmationChecks) {
    const utterance = caller && trimQuietPcmEdges(caller);
    check(utterance?.length, "artifact", "silent_confirmation_utterance_wav");
    check(
      assistant && !containsReadbackReplay(assistant, utterance),
      "artifact",
      "echoed_confirmation_readback",
    );
    check(
      firstAudibleFrameEndOffset(caller) < caller.length,
      "artifact",
      "silent_confirmation_utterance_wav",
    );
    check(
      evidenceSha256 === expectedSha256,
      "artifact",
      "unbound_confirmation_utterance_evidence",
    );
  }
  return {
    ...summary,
    livePasses: summary.structuralLivePasses,
    verifiedArtifactCount: references.size,
  };
}

async function readManifest(root, kind, sha256) {
  hash(sha256, "sha256");
  const path = filePath(root, kind, sha256);
  const file = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  let bytes;
  try {
    const stat = await file.stat();
    check(
      stat.isFile() && stat.size <= MAX_MANIFEST_BYTES,
      kind,
      "invalid_manifest_file",
    );
    bytes = await file.readFile();
  } finally {
    await file.close();
  }
  check(
    bytes.length <= MAX_MANIFEST_BYTES && digestBytes(bytes) === sha256,
    kind,
    "manifest_file_digest_mismatch",
  );
  let value;
  try {
    value = JSON.parse(bytes.toString("utf8"));
  } catch {
    check(false, kind, "invalid_manifest_json");
  }
  manifests[kind](value, kind);
  // This rejects duplicate keys, unsafe numbers, and same-value alternate encodings.
  check(bytes.equals(manifestBytes(value)), kind, "noncanonical_manifest_file");
  return value;
}

async function writeManifest(root, kind, value) {
  const bytes = manifestBytes(value);
  check(bytes.length <= MAX_MANIFEST_BYTES, kind, "manifest_too_large");
  const sha256 = digestBytes(bytes);
  const path = filePath(root, kind, sha256);
  const directory = join(root, kind);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  check(
    (await lstat(directory)).isDirectory(),
    kind,
    "invalid_manifest_directory",
  );
  const temporary = join(directory, `.${randomUUID()}.tmp`);
  const file = await open(temporary, "wx", 0o400);
  try {
    try {
      await file.writeFile(bytes);
      await file.sync();
    } finally {
      await file.close();
    }
    try {
      await link(temporary, path);
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      await readManifest(root, kind, sha256);
    }
  } finally {
    await unlink(temporary);
  }
  return sha256;
}

// Callers provide a private output root. A run is published only after its
// referenced plan and case files have been validated and written.
export async function publishBundle(root, bundle, pins) {
  const summary = validateBundle(bundle, pins);
  // Snapshot before the first await so a caller cannot mutate the validated
  // objects while the manifest files are being published.
  const { run, plan, cases } = JSON.parse(
    manifestBytes({
      run: bundle.run,
      plan: bundle.plan,
      cases: bundle.cases,
    }),
  );
  await writeManifest(root, "plans", plan);
  for (const record of cases) await writeManifest(root, "cases", record);
  await writeManifest(root, "runs", run);
  return summary;
}

export async function readBundle(root, runSha256, pins) {
  const run = await readManifest(root, "runs", runSha256);
  const plan = await readManifest(root, "plans", run.planSha256);
  const cases = [];
  for (const entry of run.cases)
    cases.push(await readManifest(root, "cases", entry.caseSha256));
  const summary = validateBundle({ run, plan, cases }, pins);
  return { run, plan, cases, summary };
}
