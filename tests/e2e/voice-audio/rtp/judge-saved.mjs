// Judges the files that one isolated PBX call left behind. The runner uses it
// after each call. On its own it judges a finished run again, without a PBX:
//
//   node tests/e2e/voice-audio/rtp/judge-saved.mjs EVIDENCE_DIRECTORY
import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { digestBytes } from "../evidence/format.mjs";
import { evaluateRun } from "./pbx-evaluate.mjs";
import { requireValue } from "./pbx-capture.mjs";
import { checkImpairment, SCENARIOS } from "./pbx-scenarios.mjs";

const corpus = new URL("../../../fixtures/voice-audio-e2e/", import.meta.url);
const { utterances } = JSON.parse(
  readFileSync(new URL("manifest.json", corpus)),
);

/** Reads one corpus utterance and checks it against the corpus manifest. */
export function corpusInput(name) {
  const provenance = utterances.find(
    ({ transcoded }) => transcoded.location === `seeds/${name}.ulaw`,
  );
  const wav = readFileSync(new URL(provenance.original.location, corpus));
  const ulaw = readFileSync(new URL(provenance.transcoded.location, corpus));
  requireValue(
    digestBytes(wav) === provenance.original.sha256 &&
      digestBytes(ulaw) === provenance.transcoded.sha256,
    `corpus_digest_mismatch:${name}`,
  );
  return { wav, ulaw, provenance };
}

/** Returns the report of one call and its two reconstructed WAV tracks. */
export function judgeCall(directory, scenario, runKey) {
  const read = (name) => readFileSync(join(directory, name));
  const json = (name) => JSON.parse(read(name));
  const pcap = read("sip-rtp.pcap");
  const { wavBytes, ...judged } = evaluateRun({
    pcap,
    caller: json("caller.json"),
    uaReceivedWav: read("ua-received.wav"),
    peer: { ...json("peer.json"), ingress: read("pbx-ingress.ulaw") },
    wavs: Object.fromEntries(
      scenario.script
        .filter((step) => step.wav)
        .map((step) => [step.label, read(step.wav)]),
    ),
    inputs: [
      corpusInput("c02-confirm-kokoro"),
      corpusInput("c04-correction-kokoro"),
    ],
    evidence: scenario.evidence,
    runKey,
  });
  const report = {
    scenario: scenario.name,
    pcapSha256: digestBytes(pcap),
    ...json("impairment.json"),
    ...judged,
  };
  return { report, wavBytes };
}

/** Throws unless the call went exactly as the scenario plans. */
export function checkExpected(scenario, report) {
  requireValue(
    isDeepStrictEqual(report.verdicts, scenario.expected),
    `unexpected_verdict: ${JSON.stringify(report.verdicts)}`,
  );
  checkImpairment(scenario, report);
}

const trackSummary = (track) =>
  track && {
    received: track.receivedPacketCount,
    lost: track.lostPacketCount,
    lossRate: Number(track.packetLossRate.toFixed(4)),
    reordered: track.reorderedPacketCount,
    jitterMs: Number(track.jitterMs.toFixed(3)),
    durationMs: track.durationMs,
    silentFrames: track.silentFrameCount,
    clippedSamples: track.clippedSampleCount,
    pausedSamples: track.pausedSampleCount,
  };

if (import.meta.main) {
  const evidence = process.argv[2];
  for (const scenario of SCENARIOS) {
    const directory = readdirSync(evidence)
      .map((group) => join(evidence, group, scenario.name))
      .find((path) => existsSync(join(path, "impairment.json")));
    if (!directory) {
      console.log(`none ${scenario.name}`);
      continue;
    }
    try {
      const { report } = judgeCall(directory, scenario, randomBytes(32));
      checkExpected(scenario, report);
      console.log(
        `ok   ${scenario.name} ${JSON.stringify({
          ...report.verdicts,
          impairedPackets: report.impairedPackets,
          caller: trackSummary(report.tracks?.caller),
          callee: trackSummary(report.tracks?.callee),
          pathDelayUs: report.injection.pathDelayUs,
          returnDelayUs: report.returnDelayUs,
          cutoffUs: report.cutoff?.exactUs,
          decisionUs: report.bargeInDecisionUs,
          pcapSha256: report.pcapSha256,
        })}`,
      );
    } catch (error) {
      process.exitCode = 1;
      console.log(`FAIL ${scenario.name}: ${error.stack}`);
    }
  }
}
