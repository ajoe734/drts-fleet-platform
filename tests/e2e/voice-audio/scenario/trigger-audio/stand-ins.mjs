// Tones in place of recordings, for the offline tests only. They have the right
// words, files and hashes on paper and nobody speaking in them, so a plan made of
// them says transport_only and no run with them is evidence of any case.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  SYNTHETIC_AUDIO_CATALOG_VERSION,
  SYNTHETIC_AUDIO_LICENSE,
} from "../../../../../tools/voice-d2-live-provider/synthetic-audio.mjs";
import { readCurrentCandidate } from "../../../../../tools/voice-d2-live-provider/prepared-case-requirements.mjs";
import { preparedUtterance } from "../../../../../tools/voice-d2-live-provider/prepared-case-caller.mjs";
import {
  TRANSCODE_PROFILE,
  transcodeWavToPcmu,
} from "../../../../fixtures/voice-audio-e2e/wav.mjs";
import {
  TRIGGER_CATALOG_VERSION,
  TRIGGER_ROWS,
  sha256,
  triggerText,
} from "../audio-triggers.mjs";

/** A quiet tone of whole 20 ms packets, as a WAV file. */
export function toneWav(packets, step) {
  const samples = packets * 160;
  const wav = Buffer.alloc(44 + samples * 2);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(36 + samples * 2, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8000, 24);
  wav.writeUInt32LE(16000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < samples; i++)
    wav.writeInt16LE(Math.round(4000 * Math.sin((i * step) / 40)), 44 + i * 2);
  return wav;
}

/** Writes one tone and returns its entry of a manifest. */
function tone(directory, caseId, turn, text, number) {
  const name = `${caseId}-${turn}`.toLowerCase().replaceAll("_", "-");
  const wav = toneWav(5 + number, 1 + number);
  const pcmu = transcodeWavToPcmu(wav).bytes;
  writeFileSync(join(directory, `${name}.wav`), wav);
  writeFileSync(join(directory, `${name}.ulaw`), pcmu);
  return {
    case_id: caseId,
    turn,
    licence: SYNTHETIC_AUDIO_LICENSE,
    transcode_profile: TRANSCODE_PROFILE.version,
    text_sha256: sha256(text),
    wav: { location: `${name}.wav`, sha256: sha256(wav) },
    pcmu: { location: `${name}.ulaw`, sha256: sha256(pcmu) },
  };
}

const SOURCES = [
  ...new Map(
    Object.values(TRIGGER_ROWS)
      .flatMap(({ roles }) => roles)
      .filter(({ source }) => ["authored", "case_text"].includes(source.kind))
      .map(({ source }) => [`${source.case_id}/${source.turn}`, source]),
  ).values(),
];

/** A directory with a tone for every role that this module records. */
export function standInAudio(t, alter = () => {}) {
  const directory = mkdtempSync(join(tmpdir(), "voice-triggers-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const manifest = {
    schema_version: 1,
    catalog_version: TRIGGER_CATALOG_VERSION,
    source_version: SYNTHETIC_AUDIO_CATALOG_VERSION,
    clips: SOURCES.map((source, number) =>
      tone(directory, source.case_id, source.turn, triggerText(source), number),
    ),
  };
  alter(manifest, directory);
  writeFileSync(join(directory, "manifest.json"), JSON.stringify(manifest));
  return pathToFileURL(`${directory}/`);
}

/**
 * The preparer's environment and tones for the three cases it controls. The
 * receipt is made up and names no project, budget or person: it only shows what
 * a run with a real one would do. No workflow reads it.
 */
export function standInGrant(t, caseId, overrides = {}) {
  const directory = mkdtempSync(join(tmpdir(), "voice-granted-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const { release, candidate_sha: candidateSha } = readCurrentCandidate();
  const receipt = {
    release,
    candidate_sha: candidateSha,
    tool_sha: "b".repeat(40),
    cases: [caseId],
    approval_sha256: "d".repeat(64),
    approver_sha256: "e".repeat(64),
    runtime_principal_sha256: "c".repeat(64),
    project_id: "test-scope",
    region: "test-region",
    provider: "gemini_live",
    model: "gemini-live-2.5-flash-native-audio",
    hosted_pg: true,
    data_scope: "isolated_synthetic",
    valid_from: "2020-01-01T00:00:00Z",
    valid_until: "2099-01-01T00:00:00Z",
    max_micro_usd: 2,
    geo_scope: "isolated_synthetic_sandbox",
    geo_quota_micro_usd: 1,
    geo_reviewer_sha256: "f".repeat(64),
    geo_sandbox_search_description: "測試地點",
    g11_geo_sandbox_search_descriptions: {
      outward_pickup: "測試去程上車",
      return_pickup: "測試回程上車",
      outward_dropoff: "測試去程下車",
    },
    c07_fixture: {
      probe_channel: "d2-c07-test-probe",
      owner_channel: "d2-c07-test-owner",
      probe_proposal: "test-probe-proposal",
      owner_proposal: "test-owner-proposal",
    },
    ...overrides,
  };
  const words = preparedUtterance(caseId, receipt);
  // Every case has its own tones, so one receipt can cover several of them.
  const pitch = 40 + 2 * Object.keys(TRIGGER_ROWS).indexOf(caseId);
  return {
    candidateSha,
    env: {
      D2_PREPARED_GRANT_BASE64: Buffer.from(JSON.stringify(receipt)).toString(
        "base64",
      ),
      TOOL_SHA: receipt.tool_sha,
      D2_RUNTIME_PRINCIPAL_SHA256: receipt.runtime_principal_sha256,
      DEV_GCP_PROJECT_ID: receipt.project_id,
      DEV_GCP_REGION: receipt.region,
    },
    grantedClips: {
      root: pathToFileURL(`${directory}/`),
      clips: ["text", "follow_up"].map((turn, number) =>
        tone(directory, caseId, turn, words[turn], pitch + number),
      ),
    },
  };
}
