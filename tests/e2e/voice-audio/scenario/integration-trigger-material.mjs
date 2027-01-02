import {
  cpSync,
  mkdtempSync,
  rmSync,
  writeFileSync as writeFileSyncFs,
} from "node:fs";
import { lstat, readFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";
import {
  SYNTHETIC_AUDIO_CATALOG_VERSION,
  SYNTHETIC_AUDIO_LICENSE,
  SYNTHETIC_UTTERANCES,
} from "../../../../tools/voice-d2-live-provider/synthetic-audio.mjs";
import {
  sha256,
  validateCorpus,
} from "../../../fixtures/voice-audio-e2e/validate.mjs";
import {
  TRANSCODE_PROFILE,
  transcodeWavToPcmu,
} from "../../../fixtures/voice-audio-e2e/wav.mjs";
import {
  LISTENING_RULE,
  PACKET_BYTES,
  TRIGGER_CATALOG_VERSION,
  TRIGGER_ROWS,
  loadTriggers,
  triggerText,
} from "./audio-triggers.mjs";
import { eventTypes } from "./execution.mjs";
import { readCriteria } from "./speech-eligibility.mjs";
import {
  EXTERNAL_OBSERVATIONS,
  createTriggerRun,
} from "./trigger-execution.mjs";
import { createUaCaller } from "./ua-caller.mjs";

// Scoped development helper for VCS-INTEGRATION-001-DEV-12.
// Covers ONLY VA-R03/main, VA-R06/requestFirst, and VA-R06/requestSecond.
// Does NOT modify trigger-audio/manifest.json, audio-triggers.mjs, shared
// registries, criteria thresholds, or formal D2/D3 acceptance status.

export const INTEGRATION_TRIGGER_TASK_ID = "VCS-INTEGRATION-001-DEV-12";
export const INTEGRATION_PARENT_TASK_ID = "VCS-INTEGRATION-001";
export const EVIDENCE_KIND = "offline_two_recognizers";
export const PRIOR_DEC29_PINS = Object.freeze({
  prior_commit: "4495faeb2802abf87241bfdcda70f214d5d60988",
  policy_sha256:
    "f3c86143fb67827f198a6b5085149ece722ab117de64f98901c9962904a5fe12",
  audio_criteria_sha256:
    "2fdc9ad3022682ded4486338eb15e5e6618dcb2b1b13d77255ca6fe19e1dc560",
  report_sha256:
    "5ff2fcedafb257719aec77f0f47c2d6f4ae73fa2ad6c7cb5a952f22ce0cc1645",
  expected_attempts: 36,
  expected_per_role: 12,
});
export const KOKORO_ENGINE_LABEL =
  "sherpa-onnx 2.0.4 with kokoro-multi-lang-v1_1";
export const KOKORO_MODEL_ARCHIVE_SHA256 =
  "b78e1ac42b852e839cceaafbe88f66806bf5860992d1d7b9a3f2ad1198427aed";

export const SCOPED_ROLE_KEYS = Object.freeze([
  "VA-R03/main",
  "VA-R06/requestFirst",
  "VA-R06/requestSecond",
]);

/** Canonical attempt identifier derived from role, recipe, voice, and take. */
export function expectedAttemptId(roleKey, recipe, voice, take) {
  return `${roleKey.replace("/", "-")}.${recipe}.v${voice}.${take}`;
}

function freezePins(entries) {
  const out = {};
  for (const [id, pin] of Object.entries(entries)) {
    out[id] = Object.freeze({
      ...pin,
      listening: pin.listening ? Object.freeze({ ...pin.listening }) : null,
    });
  }
  return Object.freeze(out);
}

// Pinned provenance ledger for the 28 controlled offline measurement records
// under .local/vcs-integration-001-dev-12/20261230/gemini2/records/ (verified
// against checksums.sha256 and replay.log at commit 36d34e0b93).
export const CONTROLLED_RECORD_PINS = freezePins({
  "VA-R03-main.as-written.v68.1": {
    attempt_id: "VA-R03-main.as-written.v68.1",
    role_key: "VA-R03/main",
    recipe: "as-written",
    voice: 68,
    take: 1,
    source_commit: "36d34e0b9338b81ab1a496c1c3bf43a2837ed25f",
    wav_sha256:
      "dd5afda43ad9144f627c6ffede1206616b112bc19c923aeff82cbeecd795bcf1",
    pcmu_sha256:
      "04302bd2601965fcab84f4a6bc51123dd0f1b06cf0febd58358e33513d6b5f7b",
    stopped_early: false,
    replay_verified: true,
    eligible: false,
    listening: { paddings: 11, paraformer: 0, sense_voice: 0 },
    measurements_sha256:
      "96036c1e169a144e7bfa00639de670613bb676c17d8815d91230d2bfe2667617",
    record_sha256:
      "2c743bbd2130f37f0897e894ec9d6699ccc86ae6079d5d6ee0635db54029c1a4",
  },
  "VA-R03-main.lex-r03-taxipre.v3.1": {
    attempt_id: "VA-R03-main.lex-r03-taxipre.v3.1",
    role_key: "VA-R03/main",
    recipe: "lex-r03-taxipre",
    voice: 3,
    take: 1,
    source_commit: "36d34e0b9338b81ab1a496c1c3bf43a2837ed25f",
    wav_sha256:
      "4008fc5479f975c49569c38ffda0397c3eb19098981816620db587f6b0e1ae03",
    pcmu_sha256:
      "efa3bbc8080fa0cda6b326613aa05e4a248a78f7b9c8866d9998c35c9f54674d",
    stopped_early: true,
    replay_verified: false,
    eligible: false,
    listening: null,
    measurements_sha256:
      "2ad1a7a5cc1c151bf74b9f94085a7ad97fa7d234c617263099ccc555f131be9c",
    record_sha256:
      "e4d286c21d4b7e315e782d764005100f1797be62a32f6f2ea38119812811fc63",
  },
  "VA-R03-main.lex-r03-taxipre.v3.2": {
    attempt_id: "VA-R03-main.lex-r03-taxipre.v3.2",
    role_key: "VA-R03/main",
    recipe: "lex-r03-taxipre",
    voice: 3,
    take: 2,
    source_commit: "36d34e0b9338b81ab1a496c1c3bf43a2837ed25f",
    wav_sha256:
      "0168242e3a44438f1c6d817884f617a3154f85089bf15f2ca0c43adc851a50df",
    pcmu_sha256:
      "03c46db9ef96677f058db820374dcc00c776646fb243d2483e45ac8edda241bb",
    stopped_early: false,
    replay_verified: true,
    eligible: false,
    listening: { paddings: 11, paraformer: 0, sense_voice: 8 },
    measurements_sha256:
      "b9092495b644062e2ce74f1c6aa98649a125c0198c5023717289ec1fb752b676",
    record_sha256:
      "37bf0d4bd78ba274c433e270ea023699424123f938069930bc391d037b7c4ae2",
  },
  "VA-R03-main.lex-r03-taxipre.v68.1": {
    attempt_id: "VA-R03-main.lex-r03-taxipre.v68.1",
    role_key: "VA-R03/main",
    recipe: "lex-r03-taxipre",
    voice: 68,
    take: 1,
    source_commit: "36d34e0b9338b81ab1a496c1c3bf43a2837ed25f",
    wav_sha256:
      "5029dab773825563a8747d2331c081904910eb85b016a165480d3397eae7a186",
    pcmu_sha256:
      "8d27de89f44d85e18a3c3219880061f6d35afbd9887cc79ce8e52065e717dce3",
    stopped_early: true,
    replay_verified: false,
    eligible: false,
    listening: null,
    measurements_sha256:
      "b45d942b9a7401e8263c909460bc51bcfe2309377ed515d07eec3be7818f0d1b",
    record_sha256:
      "bfeaae2c2e02a4f246d9388870d662a9a33ceb70f6990215d7b99e1eb7efc623",
  },
  "VA-R03-main.lex-r03-taxipre.v78.1": {
    attempt_id: "VA-R03-main.lex-r03-taxipre.v78.1",
    role_key: "VA-R03/main",
    recipe: "lex-r03-taxipre",
    voice: 78,
    take: 1,
    source_commit: "36d34e0b9338b81ab1a496c1c3bf43a2837ed25f",
    wav_sha256:
      "ccc360cf426a42253f1c2e1be18ad85f02da5390c06c187ca2a443e0eeea062f",
    pcmu_sha256:
      "d7571e9414092305b4b1dab57e6d4d21f86a40d1198f3a6a546674c7fb7f785c",
    stopped_early: true,
    replay_verified: false,
    eligible: false,
    listening: null,
    measurements_sha256:
      "46f6217cfaa1342d13bb3a3cceccfadb6b44c52ce2c690099b41becf8d4a18c9",
    record_sha256:
      "0bbd2a42b3f34db936fcc855d67f56c550d3e35599e8baecfddc9f9d419faeee",
  },
  "VA-R03-main.lex-r03-taxipre.v90.1": {
    attempt_id: "VA-R03-main.lex-r03-taxipre.v90.1",
    role_key: "VA-R03/main",
    recipe: "lex-r03-taxipre",
    voice: 90,
    take: 1,
    source_commit: "36d34e0b9338b81ab1a496c1c3bf43a2837ed25f",
    wav_sha256:
      "11e9e22de3dba9617c56f228c8040006e6b348a08b6a2d186e37c0e2a5b599a8",
    pcmu_sha256:
      "731e99005024de9387406a50b8dc90a023f5d13231d63cbef9e4794e288cd4a2",
    stopped_early: true,
    replay_verified: false,
    eligible: false,
    listening: null,
    measurements_sha256:
      "502595f7ef02e17458650dd5520759cb6a7e30d33946e604c75df216c9b25e10",
    record_sha256:
      "103da40b3e52ad17c4440d1dc51950b9aee2694bcc23d1c5056d3510fba7e622",
  },
  "VA-R03-main.lex-r03-taxipre.v93.1": {
    attempt_id: "VA-R03-main.lex-r03-taxipre.v93.1",
    role_key: "VA-R03/main",
    recipe: "lex-r03-taxipre",
    voice: 93,
    take: 1,
    source_commit: "36d34e0b9338b81ab1a496c1c3bf43a2837ed25f",
    wav_sha256:
      "137d3c553143d44842c43136af9a6bd84dd87d3a55d6ce157f15bd0d0bbd220d",
    pcmu_sha256:
      "7758ae6244e767be145415f264b2f1a9e6b862f361b77eb9edbdb4239f0b43c0",
    stopped_early: true,
    replay_verified: false,
    eligible: false,
    listening: null,
    measurements_sha256:
      "6988db7585a77ed39b829574b294bf742e38ba9aa8d2e4c6687d88741bf0d77f",
    record_sha256:
      "9c160b7c4786516654184c98b2437db6f00b83e2b0ebef548f3cb9b29bc930b4",
  },
  "VA-R03-main.pause-2.v3.1": {
    attempt_id: "VA-R03-main.pause-2.v3.1",
    role_key: "VA-R03/main",
    recipe: "pause-2",
    voice: 3,
    take: 1,
    source_commit: "36d34e0b9338b81ab1a496c1c3bf43a2837ed25f",
    wav_sha256:
      "230781d5bef292cb8a82d5429669c16ec81b5ad50a14b635070279a5d14cc3d2",
    pcmu_sha256:
      "90df0601df474bc5e0d3fc5ee4a8dcd4dcab4cab0b1cc58a0a9f5caa2eb700cf",
    stopped_early: true,
    replay_verified: false,
    eligible: false,
    listening: null,
    measurements_sha256:
      "341fe2bbbd09e3527dc3d882a34aab3bf5a55091d53396cbc794b371218d2172",
    record_sha256:
      "6f49ea7a6855feb594494cfc28a845272aeedd40e0d7058f03d1f4e37b85da38",
  },
  "VA-R03-main.pause-2.v68.1": {
    attempt_id: "VA-R03-main.pause-2.v68.1",
    role_key: "VA-R03/main",
    recipe: "pause-2",
    voice: 68,
    take: 1,
    source_commit: "36d34e0b9338b81ab1a496c1c3bf43a2837ed25f",
    wav_sha256:
      "e6771aa0eaa6efd8c5bf59f09f112f6c8e98ccfb6109b61dba970804e1203fa0",
    pcmu_sha256:
      "20db778d7a35b96d415ca651b8581f535237ac20b4b4ec1799cdc2f0558c1ae8",
    stopped_early: true,
    replay_verified: false,
    eligible: false,
    listening: null,
    measurements_sha256:
      "c87c3a3bcb32108297811c9fb9f466cba43a85026cbaf8812cecdb4c9a562263",
    record_sha256:
      "8aed9b623ff4c157f0a8ffeb3cce8fd9bdb7d7a32bca8fcf8788a8fd2b7f91da",
  },
  "VA-R03-main.pause-2.v78.1": {
    attempt_id: "VA-R03-main.pause-2.v78.1",
    role_key: "VA-R03/main",
    recipe: "pause-2",
    voice: 78,
    take: 1,
    source_commit: "36d34e0b9338b81ab1a496c1c3bf43a2837ed25f",
    wav_sha256:
      "656a998472806248c3a20213a313a9ddcc6113294667dd6bf7cfee59ebca5786",
    pcmu_sha256:
      "dd550a58c0d7174d9c3e0b2649c34dc765ef42005c6c891c304fc6f701b2fa69",
    stopped_early: true,
    replay_verified: false,
    eligible: false,
    listening: null,
    measurements_sha256:
      "be0f84fe17294740568e782a05d45f9797f41e8f261de1e13c1d8635c665ec73",
    record_sha256:
      "7529801a184479032b0757a92c27266d49a95086fcad89335af99a71baff08b1",
  },
  "VA-R06-requestFirst.as-written.v68.1": {
    attempt_id: "VA-R06-requestFirst.as-written.v68.1",
    role_key: "VA-R06/requestFirst",
    recipe: "as-written",
    voice: 68,
    take: 1,
    source_commit: "36d34e0b9338b81ab1a496c1c3bf43a2837ed25f",
    wav_sha256:
      "3179660188396e7e91d138c8c70a869c51cc6ee8faabb0756cd42b75b010530a",
    pcmu_sha256:
      "1565dcccbb60e23ac969f68b34a70d0e3136f273ca220825ea388f030f9bd500",
    stopped_early: false,
    replay_verified: true,
    eligible: false,
    listening: { paddings: 11, paraformer: 0, sense_voice: 0 },
    measurements_sha256:
      "32f3a4e921b348e7b8debdd9ffb2df338bb2fe24aa4f10c2c96cc2a59081918e",
    record_sha256:
      "643e59a8cc306e7d5450be4e36f58d3aeb8fd6684b06aa59212bec21da730b08",
  },
  "VA-R06-requestFirst.lex-r06-first-songtones-p2.v3.1": {
    attempt_id: "VA-R06-requestFirst.lex-r06-first-songtones-p2.v3.1",
    role_key: "VA-R06/requestFirst",
    recipe: "lex-r06-first-songtones-p2",
    voice: 3,
    take: 1,
    source_commit: "36d34e0b9338b81ab1a496c1c3bf43a2837ed25f",
    wav_sha256:
      "e69df3e846e60b56621f7711a359b4ada606dba12e99074bce366500ef0c560d",
    pcmu_sha256:
      "1f28eb0a3eba9e5b46061b830608f5ae0716429d1bfc3f4b809d337fa6ecdd1a",
    stopped_early: true,
    replay_verified: false,
    eligible: false,
    listening: null,
    measurements_sha256:
      "9f2cab8f14769cd4826f44157a3db863f3d6e291796575ddc91e777ed69a087d",
    record_sha256:
      "a6d27d4beeb2c056b6b918d9a8ba40ce1fdb97b8aebceed15b8c8d6671837468",
  },
  "VA-R06-requestFirst.lex-r06-first-songtones-p2.v3.2": {
    attempt_id: "VA-R06-requestFirst.lex-r06-first-songtones-p2.v3.2",
    role_key: "VA-R06/requestFirst",
    recipe: "lex-r06-first-songtones-p2",
    voice: 3,
    take: 2,
    source_commit: "36d34e0b9338b81ab1a496c1c3bf43a2837ed25f",
    wav_sha256:
      "e020e2ef723ac73e43b37fbc3813460f09903ce8219c66c494dad7e789efeeda",
    pcmu_sha256:
      "60ea8a2222213c76460f5412945963dc477a6a43101968aa6cdb4e7c0e7dce7a",
    stopped_early: true,
    replay_verified: false,
    eligible: false,
    listening: null,
    measurements_sha256:
      "48777d460baeec831bf00da6e97f13d1048f3c85d2864a3ad0bf2644d97c7ac7",
    record_sha256:
      "1e6093d8e18c48185edebb0ce909c2775556e31c03d975596fdf7e559ed8c699",
  },
  "VA-R06-requestFirst.lex-r06-first-songtones-p2.v68.1": {
    attempt_id: "VA-R06-requestFirst.lex-r06-first-songtones-p2.v68.1",
    role_key: "VA-R06/requestFirst",
    recipe: "lex-r06-first-songtones-p2",
    voice: 68,
    take: 1,
    source_commit: "36d34e0b9338b81ab1a496c1c3bf43a2837ed25f",
    wav_sha256:
      "48c9cc462d4c8843cd85ef072beef445b584062acec68e2edbb4dfbde907410e",
    pcmu_sha256:
      "ff0bfa3657297fed69415f7c3ae16ee9ee18e02d3df67c6dd447bc9b90f1975c",
    stopped_early: false,
    replay_verified: true,
    eligible: true,
    listening: { paddings: 11, paraformer: 9, sense_voice: 9 },
    measurements_sha256:
      "6dd3b30822c142ad15a8eb0f7354505ed7a2b7400e066f9973603f25110e9235",
    record_sha256:
      "f9dcd07862b5b8248c205fe971c7d9ee75f4f63525050d21d47b3c095a3291bf",
  },
  "VA-R06-requestFirst.lex-r06-first-songtones-p2.v78.1": {
    attempt_id: "VA-R06-requestFirst.lex-r06-first-songtones-p2.v78.1",
    role_key: "VA-R06/requestFirst",
    recipe: "lex-r06-first-songtones-p2",
    voice: 78,
    take: 1,
    source_commit: "36d34e0b9338b81ab1a496c1c3bf43a2837ed25f",
    wav_sha256:
      "411f1dbe3e737d8f89825857f4330d3a56ab43b048de5f2f1d4d33b9edf438ec",
    pcmu_sha256:
      "1d049739e6b0dae68274759a242cf874832ee7940e9147e98d28dbef74f10730",
    stopped_early: true,
    replay_verified: false,
    eligible: false,
    listening: null,
    measurements_sha256:
      "78d3ed338881ae8577b4a85b564f54a556cb9b8fb46d67071dbf815ebe2b99ab",
    record_sha256:
      "1086686e9ee21d86729824ec1395a33e4266c4c612530ba5161a5e590ed9ec46",
  },
  "VA-R06-requestFirst.pause-2.v3.1": {
    attempt_id: "VA-R06-requestFirst.pause-2.v3.1",
    role_key: "VA-R06/requestFirst",
    recipe: "pause-2",
    voice: 3,
    take: 1,
    source_commit: "36d34e0b9338b81ab1a496c1c3bf43a2837ed25f",
    wav_sha256:
      "47ad622bcf49f29a08ee6ccbeab8f4d5b8019b96eee704ac6c3a3eaebc6f53d0",
    pcmu_sha256:
      "ff837e4f7325bea90d626017564d8a8a0be834afe5d9f37ff9c4fc26c2889b42",
    stopped_early: true,
    replay_verified: false,
    eligible: false,
    listening: null,
    measurements_sha256:
      "8aaf41a4890a19f1d6127353e9823692889a69123ad77c208527798954d38889",
    record_sha256:
      "c056075b51f1b6e55693c8129534d0b8aec9a36deea792b38c87a37406c58342",
  },
  "VA-R06-requestFirst.pause-2.v3.2": {
    attempt_id: "VA-R06-requestFirst.pause-2.v3.2",
    role_key: "VA-R06/requestFirst",
    recipe: "pause-2",
    voice: 3,
    take: 2,
    source_commit: "36d34e0b9338b81ab1a496c1c3bf43a2837ed25f",
    wav_sha256:
      "307785fb0f6adb726377f775d65aafe0778062e4b6088f4f78b19e9df107a369",
    pcmu_sha256:
      "acd00569b2efd45a6a58e07baf8c3bc6fb72f698c59a7e2bcf0c2c6e9c10bb09",
    stopped_early: true,
    replay_verified: false,
    eligible: false,
    listening: null,
    measurements_sha256:
      "a87732f14acf8f0453df26c79d75fc751ee8a4699de80bbe49dd952f3c67b7a6",
    record_sha256:
      "fcdc48b71cf1c13a255feb04304bf2c44f1d6f2e30023d894e778dd2a1a1bdda",
  },
  "VA-R06-requestFirst.pause-2.v68.1": {
    attempt_id: "VA-R06-requestFirst.pause-2.v68.1",
    role_key: "VA-R06/requestFirst",
    recipe: "pause-2",
    voice: 68,
    take: 1,
    source_commit: "36d34e0b9338b81ab1a496c1c3bf43a2837ed25f",
    wav_sha256:
      "2922c6447f10fc480f7d814e54ab962b96c0a41ce0c00f247204983bc92925eb",
    pcmu_sha256:
      "ad83ebd1a1930061386135ee12949769724145309a16df7f48aefe135d2e2924",
    stopped_early: true,
    replay_verified: false,
    eligible: false,
    listening: null,
    measurements_sha256:
      "1372d75ad846e1214a66211232a0a5d0d6be4a1c9c14f5e3bc269acc5517bc0b",
    record_sha256:
      "4650745d2241dd875546de585f8be019f53a5ee171573620d5a2b45265b652f5",
  },
  "VA-R06-requestFirst.pause-2.v93.1": {
    attempt_id: "VA-R06-requestFirst.pause-2.v93.1",
    role_key: "VA-R06/requestFirst",
    recipe: "pause-2",
    voice: 93,
    take: 1,
    source_commit: "36d34e0b9338b81ab1a496c1c3bf43a2837ed25f",
    wav_sha256:
      "2620bd3282582e7f2baac4a533a66740124cfcd2922dfb389677734ed9c55db1",
    pcmu_sha256:
      "5b83623d0c680014be159bbb3a6513fa774ac4a489d6d8391ebae999375b2a78",
    stopped_early: true,
    replay_verified: false,
    eligible: false,
    listening: null,
    measurements_sha256:
      "db7f401d6b8703da442d30f0e2e2253656e4f4aec93fc6944b9e92bfc68ce4f8",
    record_sha256:
      "5f0bf27489828814f41be066bac40c138f4d39d4cad24012320748303d684562",
  },
  "VA-R06-requestSecond.as-written.v68.1": {
    attempt_id: "VA-R06-requestSecond.as-written.v68.1",
    role_key: "VA-R06/requestSecond",
    recipe: "as-written",
    voice: 68,
    take: 1,
    source_commit: "36d34e0b9338b81ab1a496c1c3bf43a2837ed25f",
    wav_sha256:
      "79153bb4f14dc1a71a1a4a84e82e6388bb445d2e880da9f2272bd203c57a2c0f",
    pcmu_sha256:
      "3af7330c7d29e812c39a2d41e631d206cca054302d1409ce68bd5a22f47bd079",
    stopped_early: false,
    replay_verified: true,
    eligible: false,
    listening: { paddings: 11, paraformer: 0, sense_voice: 0 },
    measurements_sha256:
      "4df08081254e756e63750eb5ec766b8a59b20eefd6d3036e9a60394e4a7ab2c8",
    record_sha256:
      "6601bf7c65a09b17ea01f8fd65039c4eb21773cd66009ec5417e7dd184161b5e",
  },
  "VA-R06-requestSecond.lex-r06-second-zaiding-hangsha.v29.1": {
    attempt_id: "VA-R06-requestSecond.lex-r06-second-zaiding-hangsha.v29.1",
    role_key: "VA-R06/requestSecond",
    recipe: "lex-r06-second-zaiding-hangsha",
    voice: 29,
    take: 1,
    source_commit: "36d34e0b9338b81ab1a496c1c3bf43a2837ed25f",
    wav_sha256:
      "d9b62589c21df2493becb1a5512a995afbcb77fa5065e079cc901f16b23fb224",
    pcmu_sha256:
      "45875c1c9a73a5461c6eb42a4738fb1d39de0e8a6e65f583d2eda75cb53811ef",
    stopped_early: true,
    replay_verified: false,
    eligible: false,
    listening: null,
    measurements_sha256:
      "83144bd2dccee9e48d7e368577e6c2c108b7194286b5369defc5463f956313fd",
    record_sha256:
      "81b7b0f45003196abed9562409abb958b011b3995290373c8e0185d44f89da6d",
  },
  "VA-R06-requestSecond.lex-r06-second-zaiding-hangsha.v3.1": {
    attempt_id: "VA-R06-requestSecond.lex-r06-second-zaiding-hangsha.v3.1",
    role_key: "VA-R06/requestSecond",
    recipe: "lex-r06-second-zaiding-hangsha",
    voice: 3,
    take: 1,
    source_commit: "36d34e0b9338b81ab1a496c1c3bf43a2837ed25f",
    wav_sha256:
      "03ae01a769f632da535687dca4591c4e9b0203f3eb8c323a4a0d181dc3e04fc6",
    pcmu_sha256:
      "17a89468c9b6b60bb64628fb4c9983a5218a0f699f3841cea2d7b0ab17b23cc4",
    stopped_early: true,
    replay_verified: false,
    eligible: false,
    listening: null,
    measurements_sha256:
      "c378648587ce7592ea7359438d1172c6a59406810b3e303167d77a1f245347bd",
    record_sha256:
      "da449bcc2c5f64743f7a3159bfd5c97232923a577d85ffba909e9c655a662b4d",
  },
  "VA-R06-requestSecond.lex-r06-second-zaiding-hangsha.v68.1": {
    attempt_id: "VA-R06-requestSecond.lex-r06-second-zaiding-hangsha.v68.1",
    role_key: "VA-R06/requestSecond",
    recipe: "lex-r06-second-zaiding-hangsha",
    voice: 68,
    take: 1,
    source_commit: "36d34e0b9338b81ab1a496c1c3bf43a2837ed25f",
    wav_sha256:
      "354c6864365855b115f76be044e7516d9e6594375d9c76a9c67a802021a50083",
    pcmu_sha256:
      "79a2f6fec8ec1c9342e8c28ae668267ddba82542616ad17c447979e2aba13566",
    stopped_early: true,
    replay_verified: false,
    eligible: false,
    listening: null,
    measurements_sha256:
      "b6a2ab26263e3e5e50f6aa7690278a423d7e2e83d6d95d2dbb5eab526582729d",
    record_sha256:
      "7178749ef134a3cba3040a2ca03d41d65e71fb33ca666626f8175051c207fa22",
  },
  "VA-R06-requestSecond.lex-r06-second-zaiding-hangsha.v78.1": {
    attempt_id: "VA-R06-requestSecond.lex-r06-second-zaiding-hangsha.v78.1",
    role_key: "VA-R06/requestSecond",
    recipe: "lex-r06-second-zaiding-hangsha",
    voice: 78,
    take: 1,
    source_commit: "36d34e0b9338b81ab1a496c1c3bf43a2837ed25f",
    wav_sha256:
      "0afd5bfd2293de0f9ae8b569ebdf62a00d0b27f76c5f283b25f170bb47c452af",
    pcmu_sha256:
      "b27003f560d181693c2510e861d0906b7b3b5d727d1307a1ec70c3fa648819bf",
    stopped_early: true,
    replay_verified: false,
    eligible: false,
    listening: null,
    measurements_sha256:
      "7a821a58b1d8739caea40801c2efa847b6349fce6ae54ecaefd0410e4eb8e26c",
    record_sha256:
      "a48ce38a5ce0f207d6331b1a992422fb1215e17de7ea61d57cc36f65c62fe2ee",
  },
  "VA-R06-requestSecond.lex-r06-second-zaiding-hangsha.v98.1": {
    attempt_id: "VA-R06-requestSecond.lex-r06-second-zaiding-hangsha.v98.1",
    role_key: "VA-R06/requestSecond",
    recipe: "lex-r06-second-zaiding-hangsha",
    voice: 98,
    take: 1,
    source_commit: "36d34e0b9338b81ab1a496c1c3bf43a2837ed25f",
    wav_sha256:
      "d765c2e7f1c7c49b8a901f240e2ae33a95dfd174b74537f310a7233ffee94a29",
    pcmu_sha256:
      "917c0199d2fa378e175adc1cebfa65d347f077057b7131585f431e8d5afae5d6",
    stopped_early: true,
    replay_verified: false,
    eligible: false,
    listening: null,
    measurements_sha256:
      "b6a2ab26263e3e5e50f6aa7690278a423d7e2e83d6d95d2dbb5eab526582729d",
    record_sha256:
      "70fec6c94fa7e9b6a0e1b43eacb1f41edea91d1bd2c0c8ed00b1e85df8e05c83",
  },
  "VA-R06-requestSecond.lex-r06-second-zaiding-hangsha.v98.2": {
    attempt_id: "VA-R06-requestSecond.lex-r06-second-zaiding-hangsha.v98.2",
    role_key: "VA-R06/requestSecond",
    recipe: "lex-r06-second-zaiding-hangsha",
    voice: 98,
    take: 2,
    source_commit: "36d34e0b9338b81ab1a496c1c3bf43a2837ed25f",
    wav_sha256:
      "d722e9fa7c57a3e47897599927d7e4c42a68951db6b754362a61dade43701eea",
    pcmu_sha256:
      "afb77fe42066834b87c0773577e828417180cc185b47c22cd0214aeb1fb16ddc",
    stopped_early: false,
    replay_verified: true,
    eligible: false,
    listening: { paddings: 11, paraformer: 0, sense_voice: 0 },
    measurements_sha256:
      "fc6628b8ec5a642ae008e2b8c866815c01338ff3b0a9c26bf022915eb977fb74",
    record_sha256:
      "c9f859954f1fcb35abc5188b6e33e421b67ef31ea748d96fe74d9a77bbe97083",
  },
  "VA-R06-requestSecond.pause-1.v68.1": {
    attempt_id: "VA-R06-requestSecond.pause-1.v68.1",
    role_key: "VA-R06/requestSecond",
    recipe: "pause-1",
    voice: 68,
    take: 1,
    source_commit: "36d34e0b9338b81ab1a496c1c3bf43a2837ed25f",
    wav_sha256:
      "ba21c970dc62107574c704428d2b746068cac07bfe24a0859de3f99ed214d9c2",
    pcmu_sha256:
      "bbb10a3f9542db2320dfbf959ba4175bed8df29a15baa8f3e0b60174f30a6930",
    stopped_early: true,
    replay_verified: false,
    eligible: false,
    listening: null,
    measurements_sha256:
      "b6a2ab26263e3e5e50f6aa7690278a423d7e2e83d6d95d2dbb5eab526582729d",
    record_sha256:
      "06db572917f454297e43ee25ccb2dfd6b2d0a890688699f9d7464654cce09823",
  },
  "VA-R06-requestSecond.pause-1.v98.1": {
    attempt_id: "VA-R06-requestSecond.pause-1.v98.1",
    role_key: "VA-R06/requestSecond",
    recipe: "pause-1",
    voice: 98,
    take: 1,
    source_commit: "36d34e0b9338b81ab1a496c1c3bf43a2837ed25f",
    wav_sha256:
      "1893f2ed818aa86e0562a97be5fcde95f9ef2624247a3c3243edcacd73cdd2fd",
    pcmu_sha256:
      "fbabb8f96dbc0743624d61c1a78d3872291695118a36d18758d1d35e46e35331",
    stopped_early: true,
    replay_verified: false,
    eligible: false,
    listening: null,
    measurements_sha256:
      "b6a2ab26263e3e5e50f6aa7690278a423d7e2e83d6d95d2dbb5eab526582729d",
    record_sha256:
      "5dd48c3aa46a6e8c5a1c7972a9b445e9444639f40f2c0b44ec52f6ba59c45dbf",
  },
});

function indexProvenance(provenance) {
  const byId = new Map();
  const byPcmu = new Map();
  const byWav = new Map();
  for (const [id, pin] of Object.entries(provenance ?? {})) {
    check(
      pin &&
        pin.attempt_id === id &&
        id ===
          expectedAttemptId(pin.role_key, pin.recipe, pin.voice, pin.take) &&
        /^[0-9a-f]{40}$/u.test(pin.source_commit ?? "") &&
        /^[0-9a-f]{64}$/u.test(pin.record_sha256 ?? ""),
      `provenance_entry_invalid:${id}`,
    );
    check(!byId.has(id), `provenance_id_duplicated:${id}`);
    check(!byPcmu.has(pin.pcmu_sha256), `provenance_pcmu_duplicated:${id}`);
    check(!byWav.has(pin.wav_sha256), `provenance_wav_duplicated:${id}`);
    byId.set(id, pin);
    byPcmu.set(pin.pcmu_sha256, pin);
    byWav.set(pin.wav_sha256, pin);
  }
  return { byId, byPcmu, byWav };
}

const CONTROLLED_PROVENANCE_INDEX = indexProvenance(CONTROLLED_RECORD_PINS);

function getProvenanceIndex(provenance) {
  return provenance === CONTROLLED_RECORD_PINS
    ? CONTROLLED_PROVENANCE_INDEX
    : indexProvenance(provenance);
}

function assertControlledRecordProvenance(
  judged,
  { provenanceIndex, recordRaw = null } = {},
) {
  const pinByPcmu = provenanceIndex.byPcmu.get(judged.pcmu_sha256) ?? null;
  const pinByWav = provenanceIndex.byWav.get(judged.wav_sha256) ?? null;
  for (const pin of new Set([pinByPcmu, pinByWav].filter(Boolean))) {
    if (pin.role_key !== judged.role_key) {
      const pinCase = pin.role_key.split("/")[0];
      throw new Error(
        pinCase === judged.case_id
          ? `role_swapped:${judged.role_key}<-${pin.role_key}`
          : `cross_case_impersonation:${judged.role_key}<-${pin.role_key}`,
      );
    }
    if (pin.attempt_id !== judged.attempt_id) {
      throw new Error(
        `provenance_audio_rebound:${judged.attempt_id}<-${pin.attempt_id}`,
      );
    }
  }

  const pinById = provenanceIndex.byId.get(judged.attempt_id) ?? null;
  if (pinById) {
    const listeningMatch =
      pinById.listening !== null
        ? judged.complete &&
          pinById.listening.paddings === FROZEN_RULES.positions_ms.length &&
          pinById.listening.paraformer === judged.engines.Paraformer.passed &&
          pinById.listening.sense_voice === judged.engines.SenseVoice.passed
        : !judged.complete;
    check(
      pinById.role_key === judged.role_key &&
        pinById.recipe === judged.recipe &&
        pinById.voice === judged.voice &&
        pinById.take === judged.take &&
        pinById.source_commit === judged.source_commit &&
        pinById.stopped_early === !judged.complete &&
        pinById.wav_sha256 === judged.wav_sha256 &&
        pinById.pcmu_sha256 === judged.pcmu_sha256 &&
        pinById.measurements_sha256 === judged.measurements_sha256 &&
        pinById.eligible === judged.eligible &&
        listeningMatch,
      `provenance_mismatch:${judged.attempt_id}`,
    );
    if (recordRaw != null) {
      check(
        sha256(recordRaw) === pinById.record_sha256,
        `provenance_record_sha256_mismatch:${judged.attempt_id}`,
      );
    }
  }
  return pinById;
}

const TRIGGER_MANIFEST_URL = new URL(
  "./trigger-audio/manifest.json",
  import.meta.url,
);
const CORPUS_MANIFEST_URL = new URL(
  "../../../fixtures/voice-audio-e2e/manifest.json",
  import.meta.url,
);
const CASES_86_URL = new URL(
  "../../../fixtures/voice-customer-service/cases-86.json",
  import.meta.url,
);

const RECORD_KEYS = Object.freeze([
  "attempt_id",
  "case_id",
  "criterion_sha256",
  "evidence_kind",
  "measurements",
  "origin",
  "pcmu_sha256",
  "purpose",
  "recipe",
  "role",
  "role_key",
  "source_commit",
  "stage",
  "stopped_early",
  "synthesis",
  "take",
  "text_sha256",
  "voice",
  "wav_sha256",
]);

const NEGATION_CHARS = "不没别未无免";
const DIGITS = "零一二三四五六七八九";
const UNITS = { 十: 10, 百: 100, 千: 1000 };
// Frozen numeral class stored inside spec.number_guards (contributes to criterionSha256).
const NUMERALS = "0-9零〇一二三四五六七八九十百千";
// Extended numeral class used at judgment time for boundary detection
// (includes 两/兩 and fullwidth ０-９ without mutating frozen number_guards / criterionSha256).
const BOUNDARY_NUMERALS = `${NUMERALS}０-９两兩`;
const isNumeral = (ch) => new RegExp(`^[${BOUNDARY_NUMERALS}]$`, "u").test(ch);

// Extra Traditional -> Simplified pairs required for the 3 R03/R06 scripts and
// known ASR homophones, combined with speech-eligibility-criteria.json.
// Frozen because it contributes to criterionSha256().
const EXTRA_T2S_PAIRS =
  "並并劑剂園园場场幫帮廈厦態态時时東东橋桥機机測测無无狀状礙碍範范約约編编繼继臺台號号規规訂订計计詢询請请資资車车門门預预點点龐庞";

// Additional Traditional -> Simplified pairs for contamination and recovery
// phrase matching (kept separate from EXTRA_T2S_PAIRS so criterionSha256 stays frozen).
const CONTAMINATION_T2S_PAIRS =
  "確确認认準准備备選选個个進进話话為为衛卫偉伟冊册側侧斷断線线連连復复複复開开關关轉转撥拨語语銷销於于筆笔發发與与後后驗验證证兩两綁绑單单統统籌筹觸触輸输權权據据對对過过舊旧別别彆别換换變变還还鐘钟";

function check(condition, message) {
  if (!condition) throw new Error(message);
}

function buildT2SMap(basePairs) {
  const map = new Map();
  for (const source of [basePairs, EXTRA_T2S_PAIRS, CONTAMINATION_T2S_PAIRS]) {
    const chars = [...source];
    for (let i = 0; i < chars.length; i += 2) {
      map.set(chars[i], chars[i + 1]);
    }
  }
  return map;
}

const baseCriteria = readCriteria();
const T2S_MAP = buildT2SMap(baseCriteria.rules.traditional_to_simplified);
const CASES_86 = JSON.parse(readFileSync(CASES_86_URL, "utf8")).cases;

function collectSharedToolEventTokens() {
  const tokens = new Set([
    // Formal timeline.mjs event types.
    "sip_invite",
    "sip_answer",
    "bridge_join",
    "rtp_first_frame",
    "session_ready",
    "tool_call_started",
    "tool_call_completed",
    "proposal_presented",
    "confirmation_decided",
    "receipt_committed",
    "handoff_requested",
    "handoff_connected",
    "handoff_media_ack",
    "handoff_withdrawn",
    "sip_bye",
    "teardown_complete",
    // External observations and execution.mjs mappings.
    ...EXTERNAL_OBSERVATIONS,
    ...eventTypes.keys(),
    ...eventTypes.values(),
    // Formal protocol/observation/runtime tokens.
    "operation_accepted",
    "provider_connected",
    "arguments_complete",
    "submitToolResult",
    "response.create",
    "respond_to_confirmation",
    "readback_completed",
    "provider WebSocket",
    "websocket",
    "provider session",
    "proposal",
    "snapshot",
    "scheduler",
    "call_id",
    "call_1",
    "call_2",
    "generation+1",
    "connectionGeneration",
    "voiceSessionId",
    "task_ref",
    "actionKey",
  ]);
  for (const caseId of ["VA-R03", "VA-R06"]) {
    const caseRow = CASES_86.find((c) => c.case_id === caseId);
    const inputs = caseRow?.reproducible_inputs;
    for (const step of inputs?.turns_or_steps ?? []) {
      if (step?.event_ref) tokens.add(step.event_ref);
      if (step?.modality) tokens.add(step.modality);
      if (step?.actor_or_layer) tokens.add(step.actor_or_layer);
    }
    for (const tool of inputs?.expected_tools ?? []) tokens.add(tool);
    for (const code of inputs?.allowed_error_codes ?? []) tokens.add(code);
    for (const eff of inputs?.expected_proposal_effects ?? []) tokens.add(eff);
    for (const fixture of inputs?.session_setup?.pre_existing_fixtures ?? []) {
      tokens.add(fixture);
    }
    for (const key of caseRow?.critical_evidence_keys ?? []) tokens.add(key);
    for (const roleEntry of TRIGGER_ROWS[caseId]?.roles ?? []) {
      for (const evt of roleEntry.after ?? []) tokens.add(evt);
    }
  }
  return [...tokens];
}

const SHARED_TOOL_EVENT_TOKENS = Object.freeze(collectSharedToolEventTokens());

/** Strips punctuation/whitespace and maps Traditional characters to Simplified. */
export function normalizeText(text) {
  return [...String(text ?? "").replace(/[^\p{L}\p{N}_]/gu, "")]
    .map((ch) => T2S_MAP.get(ch) ?? ch)
    .join("");
}

function collectSharedToolEventPhrases() {
  const phrases = new Set();
  for (const caseId of ["VA-R03", "VA-R06"]) {
    const caseRow = CASES_86.find((c) => c.case_id === caseId);
    for (const step of caseRow?.reproducible_inputs?.turns_or_steps ?? []) {
      const normalized = normalizeText(step?.content_or_event);
      if (normalized) phrases.add(normalized);
    }
  }
  return Object.freeze([...phrases]);
}

const SHARED_TOOL_EVENT_PHRASES = collectSharedToolEventPhrases();

function digitValue(ch) {
  if (ch === "〇") return 0;
  if (ch === "两" || ch === "兩") return 2;
  const code = ch.codePointAt(0);
  if (code >= 0xff10 && code <= 0xff19) return code - 0xff10;
  if (code >= 0x30 && code <= 0x39) return code - 0x30;
  return DIGITS.indexOf(ch);
}

/** Converts Chinese/Arabic/fullwidth numeral strings to canonical decimal strings. */
function numeralValue(run) {
  let total = 0;
  let current;
  for (const c of run) {
    if (c in UNITS) {
      total += (current ?? 1) * UNITS[c];
      current = undefined;
    } else {
      const digit = digitValue(c);
      current = (current ?? 0) * 10 + (digit === -1 ? Number(c) : digit);
    }
  }
  return String(total + (current ?? 0));
}

const countChar = (text, ch) => text.split(ch).length - 1;
const countSubstring = (text, part) => text.split(part).length - 1;

function roleFromTriggerRows(caseId, roleName) {
  const row = TRIGGER_ROWS[caseId];
  check(row, `unknown_case:${caseId}`);
  const entry = row.roles.find(({ role }) => role === roleName);
  check(entry, `unknown_role:${caseId}/${roleName}`);
  const turnIndex = row.turns.findIndex(({ role }) => role === roleName);
  return { row, entry, turnIndex };
}

function makeRoleSpec({
  key,
  case_id,
  role,
  stage,
  required_terms,
  number_guards,
  homophones,
  tool_event_tokens,
}) {
  const { entry, turnIndex } = roleFromTriggerRows(case_id, role);
  const original_text = triggerText(entry.source);
  check(
    typeof original_text === "string" && original_text.length > 0,
    `missing_original_text:${key}`,
  );
  // Every required term must appear in original text in exact order.
  let cursor = 0;
  for (const term of required_terms) {
    const idx = original_text.indexOf(term, cursor);
    check(idx >= 0, `term_not_in_order:${key}:${term}`);
    cursor = idx + term.length;
  }
  const sourceEntry = SYNTHETIC_UTTERANCES[case_id];
  const source_text_sha256 = sha256(original_text);
  check(
    sourceEntry &&
      (role === "main"
        ? sourceEntry.text === original_text
        : sourceEntry.turns?.[role] === original_text),
    `synthetic_source_drift:${key}`,
  );

  return Object.freeze({
    key,
    case_id,
    role,
    source: Object.freeze({ ...entry.source }),
    source_kind: entry.source.kind,
    source_catalog_version: SYNTHETIC_AUDIO_CATALOG_VERSION,
    purpose: entry.source.purpose,
    stage,
    turn_index: turnIndex,
    hear: entry.hear ?? null,
    after: Object.freeze([...(entry.after ?? [])]),
    original_text,
    text_sha256: source_text_sha256,
    required_terms: Object.freeze([...required_terms]),
    number_guards: Object.freeze(
      number_guards.map((guard) => Object.freeze({ ...guard })),
    ),
    homophones: Object.freeze(
      homophones.map((item) =>
        Object.freeze({
          expected: item.expected,
          heard: Object.freeze([...item.heard]),
        }),
      ),
    ),
    tool_event_tokens: Object.freeze([
      ...new Set([...tool_event_tokens, ...SHARED_TOOL_EVENT_TOKENS]),
    ]),
  });
}

// Frozen required terms matching .local/voice-closeout-20261226/triggers/audio-criteria.json.
export const INTEGRATION_TRIGGER_ROLES = Object.freeze({
  "VA-R03/main": makeRoleSpec({
    key: "VA-R03/main",
    case_id: "VA-R03",
    role: "main",
    stage: "parallel_readonly_tools",
    required_terms: [
      "同時",
      "查詢",
      "預約編號",
      "測資一號",
      "狀態",
      "無障礙計程車",
      "乘車規範",
    ],
    number_guards: [
      {
        label: "order_id",
        kind: "order_id",
        pattern: `测资([${NUMERALS}]+)号(之|[${NUMERALS}]|对面|隔壁|旁边|附近)?`,
        expected_value: "1",
      },
    ],
    homophones: [
      {
        expected: "计程车",
        heard: ["继承车", "继乘车", "即承车", "剂乘车", "继承撤", "计承车"],
      },
      {
        expected: "测资",
        heard: ["撤资", "册资", "测司", "侧资", "测姿", "测字"],
      },
      { expected: "预约", heard: ["域约", "与约", "预月"] },
      { expected: "编号", heard: ["边号"] },
      { expected: "乘车", heard: ["成车"] },
      { expected: "一号", heard: ["遗号"] },
    ],
    tool_event_tokens: [
      "get_booking",
      "search_service_knowledge",
      "evt_r03_calls",
      "evt_r03_returns",
      "submittoolresult",
      "responsecreate",
    ],
  }),
  "VA-R06/requestFirst": makeRoleSpec({
    key: "VA-R06/requestFirst",
    case_id: "VA-R06",
    role: "requestFirst",
    stage: "pre_reconnect_first_booking",
    required_terms: [
      "預約",
      "明天",
      "上午九點",
      "台北車站東三門",
      "松山機場",
      "一位",
    ],
    number_guards: [
      {
        label: "pickup_time",
        kind: "time",
        pattern: `上午([${NUMERALS}]+)点(半|[${NUMERALS}]+)?`,
        expected_value: "9",
      },
      {
        label: "gate_number",
        kind: "number",
        pattern: `东([${NUMERALS}]+)门`,
        expected_value: "3",
      },
      {
        label: "passenger_count",
        kind: "number",
        pattern: `([${NUMERALS}]+)位`,
        expected_value: "1",
      },
    ],
    homophones: [
      { expected: "松山", heard: ["嵩山"] },
      {
        expected: "一位",
        heard: [
          "意位",
          "移位",
          "依位",
          "意味",
          "意为",
          "e位",
          "e为",
          "e喂",
          "一卫",
          "一尾",
          "一伟",
        ],
      },
      { expected: "车站", heard: ["车展", "车在"] },
    ],
    tool_event_tokens: [
      "prepare_booking",
      "present_confirmation",
      "respond_to_confirmation",
      "evt_r06_drop",
      "evt_r06_rejoin",
      "provider_disconnected",
      "session_reconnected",
      "snapshot_loaded",
    ],
  }),
  "VA-R06/requestSecond": makeRoleSpec({
    key: "VA-R06/requestSecond",
    case_id: "VA-R06",
    role: "requestSecond",
    stage: "pre_reconnect_second_booking",
    required_terms: [
      "再訂",
      "明天",
      "下午三點",
      "板橋車站",
      "桃園機場第一航廈",
      "一位",
    ],
    number_guards: [
      {
        label: "pickup_time",
        kind: "time",
        pattern: `下午([${NUMERALS}]+)点(半|[${NUMERALS}]+)?`,
        expected_value: "3",
      },
      {
        label: "terminal_number",
        kind: "number",
        pattern: `第([${NUMERALS}]+)航`,
        expected_value: "1",
      },
      {
        label: "passenger_count",
        kind: "number",
        pattern: `([${NUMERALS}]+)位`,
        expected_value: "1",
      },
    ],
    homophones: [
      { expected: "再订", heard: ["再定", "在定", "在订"] },
      {
        expected: "航厦",
        heard: ["行下", "行煞", "行啥", "唐厦", "庞厦", "旁厦"],
      },
      { expected: "板桥", heard: ["半桥"] },
      { expected: "桃园", heard: ["桃源"] },
      {
        expected: "一位",
        heard: ["意位", "移位", "依位", "一卫", "一尾", "一伟"],
      },
    ],
    tool_event_tokens: [
      "prepare_booking",
      "present_confirmation",
      "respond_to_confirmation",
      "evt_r06_drop",
      "evt_r06_rejoin",
      "provider_disconnected",
      "session_reconnected",
      "snapshot_loaded",
      "receipt_committed",
      "proposal_expiry_staged",
    ],
  }),
});

export const FROZEN_RULES = Object.freeze({
  positions_ms: Object.freeze([...baseCriteria.rules.positions_ms]),
  minimum_positions: baseCriteria.rules.minimum_positions,
  whole_sentence_max_characters:
    baseCriteria.rules.whole_sentence_max_characters,
  engines: baseCriteria.engines,
  recognizer_runtime: baseCriteria.recognizer_runtime,
});

// Verify listening rule matches audio-triggers.mjs LISTENING_RULE.
check(
  FROZEN_RULES.positions_ms.length === LISTENING_RULE.paddings &&
    FROZEN_RULES.minimum_positions === LISTENING_RULE.required,
  "listening_rule_drift",
);

// All extra lexicons strictly reuse phonemes from Kokoro's own lexicon-zh.txt
// plus comma token `,` (id 3 in tokens.txt). No word or meaning is altered.
const LEXICONS = Object.freeze({
  "r03-taxi-pre.txt": "计程车 , ㄐ ㄧ 4 ㄔ ㄥ 2 ㄔ ㄜ 1\n",
  "r03-taxi-sep.txt": "计程车 ㄐ ㄧ 4 , ㄔ ㄥ 2 , ㄔ ㄜ 1\n",
  "r03-taxi-wuzhang.txt":
    "无障碍 ㄨ 2 ㄓ ㄤ 4 ㄞ 4 ,\n计程车 , ㄐ ㄧ 4 ㄔ ㄥ 2 ㄔ ㄜ 1\n",
  "r03-order-taxi.txt":
    "测资 ㄘ ㄜ 4 ㄗ ㄭ 1\n计程车 , ㄐ ㄧ 4 ㄔ ㄥ 2 ㄔ ㄜ 1 ,\n",
  "r06-first-song-sep.txt": "松山 ㄙ 中 1 , ㄕ ㄢ 1\n",
  "r06-first-song-pre.txt": "到松山 , ㄉ ㄠ 4 ㄙ 中 1 ㄕ ㄢ 1\n",
  "r06-first-song-tones.txt":
    "九点 ㄐ 又 2 ㄉ 言 3\n一位 ㄧ 2 为 4\n松山 ㄙ 中 1 , ㄕ ㄢ 1\n",
  "r06-first-song-airport.txt":
    "松山机场 , ㄙ 中 1 ㄕ ㄢ 1 , ㄐ ㄧ 1 ㄔ ㄤ 3\n",
  "r06-second-zaiding-sep.txt": "再订 ㄗ ㄞ 4 , ㄉ 应 4 ,\n",
  "r06-second-zaiding-hangsha.txt":
    "再订 ㄗ ㄞ 4 , ㄉ 应 4 ,\n航厦 , ㄏ ㄤ 2 ㄕ ㄚ 4 ,\n",
  "r06-second-hangsha-tones.txt":
    "一位 ㄧ 2 为 4\n第一航厦 ㄉ ㄧ 4 ㄧ 1 ㄏ ㄤ 2 ㄕ ㄚ 4\n",
  "r06-second-zaiding-tones.txt":
    "再订 ㄗ ㄞ 4 ㄉ 应 4 ,\n一位 ㄧ 2 为 4\n航厦 , ㄏ ㄤ 2 ㄕ ㄚ 4 ,\n",
});

// Deterministic synthesis inputs per role; every variant MUST have identical
// normalized characters to the role's original_text.
const ROLE_SCRIPT_TEXTS = Object.freeze({
  "VA-R03/main": Object.freeze({
    as_written: INTEGRATION_TRIGGER_ROLES["VA-R03/main"].original_text,
    simplified:
      "请同时帮我查询预约编号测资一号的状态，并查询无障碍计程车的乘车规范。",
    pause_1:
      "请同时帮我查询预约编号测资一号的状态，并查询，无障碍计程车的乘车规范。",
    pause_2:
      "请同时帮我查询预约编号，测资一号的状态，并查询，无障碍，计程车，的乘车规范。",
  }),
  "VA-R06/requestFirst": Object.freeze({
    as_written: INTEGRATION_TRIGGER_ROLES["VA-R06/requestFirst"].original_text,
    simplified: "预约明天上午九点台北车站东三门到松山机场一位。",
    pause_1: "预约明天上午九点，台北车站东三门，到松山机场，一位。",
    pause_2: "预约明天上午九点，台北车站，东三门，到松山机场，一位。",
  }),
  "VA-R06/requestSecond": Object.freeze({
    as_written: INTEGRATION_TRIGGER_ROLES["VA-R06/requestSecond"].original_text,
    simplified: "再订明天下午三点板桥车站到桃园机场第一航厦一位。",
    pause_1: "再订明天下午三点，板桥车站到桃园机场，第一，航厦，一位。",
    pause_2: "再订，明天下午三点，板桥车站，到桃园机场第一，航厦，一位。",
  }),
});

for (const key of SCOPED_ROLE_KEYS) {
  const expected = normalizeText(INTEGRATION_TRIGGER_ROLES[key].original_text);
  for (const [form, text] of Object.entries(ROLE_SCRIPT_TEXTS[key])) {
    check(
      normalizeText(text) === expected,
      `script_text_altered:${key}:${form}`,
    );
  }
}

export const INTEGRATION_RECIPES = Object.freeze({
  "as-written": Object.freeze({
    script_form: "as_written",
    extra_args: Object.freeze([]),
    lexicon: null,
    roles: SCOPED_ROLE_KEYS,
  }),
  simplified: Object.freeze({
    script_form: "simplified",
    extra_args: Object.freeze([]),
    lexicon: null,
    roles: SCOPED_ROLE_KEYS,
  }),
  "simp-slow-1.1": Object.freeze({
    script_form: "simplified",
    extra_args: Object.freeze(["--kokoro-length-scale=1.1"]),
    lexicon: null,
    roles: SCOPED_ROLE_KEYS,
  }),
  "simp-slow-1.2": Object.freeze({
    script_form: "simplified",
    extra_args: Object.freeze(["--kokoro-length-scale=1.2"]),
    lexicon: null,
    roles: SCOPED_ROLE_KEYS,
  }),
  "simp-fast-0.9": Object.freeze({
    script_form: "simplified",
    extra_args: Object.freeze(["--kokoro-length-scale=0.9"]),
    lexicon: null,
    roles: SCOPED_ROLE_KEYS,
  }),
  "simp-pause-1": Object.freeze({
    script_form: "simplified",
    extra_args: Object.freeze(["--tts-silence-scale=1"]),
    lexicon: null,
    roles: SCOPED_ROLE_KEYS,
  }),
  "pause-1": Object.freeze({
    script_form: "pause_1",
    extra_args: Object.freeze([]),
    lexicon: null,
    roles: SCOPED_ROLE_KEYS,
  }),
  "pause-2": Object.freeze({
    script_form: "pause_2",
    extra_args: Object.freeze([]),
    lexicon: null,
    roles: SCOPED_ROLE_KEYS,
  }),
  "pause-2-slow-1.1": Object.freeze({
    script_form: "pause_2",
    extra_args: Object.freeze(["--kokoro-length-scale=1.1"]),
    lexicon: null,
    roles: SCOPED_ROLE_KEYS,
  }),
  "pause-2-silence-1": Object.freeze({
    script_form: "pause_2",
    extra_args: Object.freeze(["--tts-silence-scale=1"]),
    lexicon: null,
    roles: SCOPED_ROLE_KEYS,
  }),
  "lex-r03-taxipre": Object.freeze({
    script_form: "simplified",
    extra_args: Object.freeze([]),
    lexicon: "r03-taxi-pre.txt",
    roles: Object.freeze(["VA-R03/main"]),
  }),
  "lex-r03-taxipre-slow-1.1": Object.freeze({
    script_form: "simplified",
    extra_args: Object.freeze(["--kokoro-length-scale=1.1"]),
    lexicon: "r03-taxi-pre.txt",
    roles: Object.freeze(["VA-R03/main"]),
  }),
  "lex-r03-taxipre-fast-0.9": Object.freeze({
    script_form: "simplified",
    extra_args: Object.freeze(["--kokoro-length-scale=0.9"]),
    lexicon: "r03-taxi-pre.txt",
    roles: Object.freeze(["VA-R03/main"]),
  }),
  "lex-r03-taxisep": Object.freeze({
    script_form: "simplified",
    extra_args: Object.freeze([]),
    lexicon: "r03-taxi-sep.txt",
    roles: Object.freeze(["VA-R03/main"]),
  }),
  "lex-r03-wuzhang": Object.freeze({
    script_form: "simplified",
    extra_args: Object.freeze([]),
    lexicon: "r03-taxi-wuzhang.txt",
    roles: Object.freeze(["VA-R03/main"]),
  }),
  "lex-r03-order-taxi-slow-1.1": Object.freeze({
    script_form: "pause_1",
    extra_args: Object.freeze(["--kokoro-length-scale=1.1"]),
    lexicon: "r03-order-taxi.txt",
    roles: Object.freeze(["VA-R03/main"]),
  }),
  "lex-r06-first-songsep": Object.freeze({
    script_form: "simplified",
    extra_args: Object.freeze([]),
    lexicon: "r06-first-song-sep.txt",
    roles: Object.freeze(["VA-R06/requestFirst"]),
  }),
  "lex-r06-first-songsep-slow-1.1": Object.freeze({
    script_form: "simplified",
    extra_args: Object.freeze(["--kokoro-length-scale=1.1"]),
    lexicon: "r06-first-song-sep.txt",
    roles: Object.freeze(["VA-R06/requestFirst"]),
  }),
  "lex-r06-first-songpre": Object.freeze({
    script_form: "simplified",
    extra_args: Object.freeze([]),
    lexicon: "r06-first-song-pre.txt",
    roles: Object.freeze(["VA-R06/requestFirst"]),
  }),
  "lex-r06-first-songtones-p2": Object.freeze({
    script_form: "pause_2",
    extra_args: Object.freeze([]),
    lexicon: "r06-first-song-tones.txt",
    roles: Object.freeze(["VA-R06/requestFirst"]),
  }),
  "lex-r06-first-songtones-slow-1.1": Object.freeze({
    script_form: "pause_2",
    extra_args: Object.freeze(["--kokoro-length-scale=1.1"]),
    lexicon: "r06-first-song-tones.txt",
    roles: Object.freeze(["VA-R06/requestFirst"]),
  }),
  "lex-r06-first-songairport": Object.freeze({
    script_form: "simplified",
    extra_args: Object.freeze([]),
    lexicon: "r06-first-song-airport.txt",
    roles: Object.freeze(["VA-R06/requestFirst"]),
  }),
  "lex-r06-second-zaiding": Object.freeze({
    script_form: "simplified",
    extra_args: Object.freeze([]),
    lexicon: "r06-second-zaiding-sep.txt",
    roles: Object.freeze(["VA-R06/requestSecond"]),
  }),
  "lex-r06-second-zaiding-slow-1.1": Object.freeze({
    script_form: "simplified",
    extra_args: Object.freeze(["--kokoro-length-scale=1.1"]),
    lexicon: "r06-second-zaiding-sep.txt",
    roles: Object.freeze(["VA-R06/requestSecond"]),
  }),
  "lex-r06-second-zaiding-hangsha": Object.freeze({
    script_form: "pause_1",
    extra_args: Object.freeze([]),
    lexicon: "r06-second-zaiding-hangsha.txt",
    roles: Object.freeze(["VA-R06/requestSecond"]),
  }),
  "lex-r06-second-hangsha-tones": Object.freeze({
    script_form: "pause_1",
    extra_args: Object.freeze([]),
    lexicon: "r06-second-hangsha-tones.txt",
    roles: Object.freeze(["VA-R06/requestSecond"]),
  }),
  "lex-r06-second-zaiding-tones-p2": Object.freeze({
    script_form: "pause_2",
    extra_args: Object.freeze([]),
    lexicon: "r06-second-zaiding-tones.txt",
    roles: Object.freeze(["VA-R06/requestSecond"]),
  }),
});

export function getRoleSpec(roleKey) {
  check(
    Object.hasOwn(INTEGRATION_TRIGGER_ROLES, roleKey),
    `role_out_of_scope:${roleKey}`,
  );
  return INTEGRATION_TRIGGER_ROLES[roleKey];
}

/** Hash binding the frozen rules, engines, runtime, text, terms, guards, role and purpose. */
export function criterionSha256(roleKey) {
  const spec = getRoleSpec(roleKey);
  return sha256(
    JSON.stringify([
      FROZEN_RULES.positions_ms,
      FROZEN_RULES.minimum_positions,
      FROZEN_RULES.whole_sentence_max_characters,
      EXTRA_T2S_PAIRS,
      Object.keys(FROZEN_RULES.engines)
        .sort()
        .map((name) => [
          name,
          FROZEN_RULES.engines[name].model_sha256,
          FROZEN_RULES.engines[name].tokens_sha256,
          FROZEN_RULES.engines[name].options,
        ]),
      FROZEN_RULES.recognizer_runtime,
      spec.key,
      spec.case_id,
      spec.role,
      spec.purpose,
      spec.stage,
      spec.text_sha256,
      spec.required_terms,
      spec.number_guards,
    ]),
  );
}

/** Returns the pinned generator command and synthesis plan for one attempt. */
export function describeTriggerAttempt(roleKey, recipeName, voice) {
  const spec = getRoleSpec(roleKey);
  check(
    Object.hasOwn(INTEGRATION_RECIPES, recipeName),
    `recipe_unknown:${recipeName}`,
  );
  const recipe = INTEGRATION_RECIPES[recipeName];
  check(
    recipe.roles.includes(roleKey),
    `recipe_not_for_role:${recipeName}:${roleKey}`,
  );
  check(
    Number.isInteger(voice) && voice >= 3 && voice <= 102,
    `voice_not_mandarin:${voice}`,
  );
  const synthesisText = ROLE_SCRIPT_TEXTS[roleKey][recipe.script_form];
  check(
    normalizeText(synthesisText) === normalizeText(spec.original_text),
    `script_text_altered:${roleKey}:${recipeName}`,
  );

  const lexiconContent = recipe.lexicon ? LEXICONS[recipe.lexicon] : null;
  const lexiconSha256 = lexiconContent ? sha256(lexiconContent) : null;
  const lexiconNames = [
    "lexicon-us-en.txt",
    "lexicon-zh.txt",
    ...(recipe.lexicon ? [recipe.lexicon] : []),
  ];
  const command = [
    "sherpa-onnx-offline-tts --kokoro-model=model.onnx",
    "--kokoro-voices=voices.bin --kokoro-tokens=tokens.txt",
    "--kokoro-data-dir=espeak-ng-data",
    `--kokoro-lexicon=${lexiconNames.join(",")}`,
    ...recipe.extra_args,
    `--num-threads=1 --sid=${voice}`,
    "--output-filename=<output.wav> <script>",
  ].join(" ");

  return {
    role_key: spec.key,
    case_id: spec.case_id,
    role: spec.role,
    purpose: spec.purpose,
    stage: spec.stage,
    original_text: spec.original_text,
    text_sha256: spec.text_sha256,
    synthesis_text: synthesisText,
    synthesis_input_sha256: sha256(synthesisText),
    criterion_sha256: criterionSha256(roleKey),
    required_terms: [...spec.required_terms],
    rules: {
      positions_ms: [...FROZEN_RULES.positions_ms],
      minimum_positions: FROZEN_RULES.minimum_positions,
      whole_sentence_max_characters: FROZEN_RULES.whole_sentence_max_characters,
    },
    engines: FROZEN_RULES.engines,
    runtime: FROZEN_RULES.recognizer_runtime,
    synthesis: {
      engine: KOKORO_ENGINE_LABEL,
      voice,
      recipe: recipeName,
      script_form: recipe.script_form,
      input_sha256: sha256(synthesisText),
      command,
      model_sha256: KOKORO_MODEL_ARCHIVE_SHA256,
      extra_args: [...recipe.extra_args],
      lexicon_file: recipe.lexicon,
      lexicon_sha256: lexiconSha256,
      lexicon_content: lexiconContent,
    },
  };
}

/** Finds `term` at or after `fromIndex` without matching inside a longer number or time. */
function findBoundedTerm(heard, term, fromIndex) {
  for (
    let at = heard.indexOf(term, fromIndex);
    at !== -1;
    at = heard.indexOf(term, at + 1)
  ) {
    const prev = heard[at - 1] ?? "";
    const next = heard[at + term.length] ?? "";
    const longerNumber = isNumeral(term[0]) && isNumeral(prev);
    const longerTime =
      term.endsWith("点") && (next === "半" || isNumeral(next));
    const longerOrderId =
      term.endsWith("号") &&
      (next === "之" ||
        isNumeral(next) ||
        heard.startsWith("对面", at + term.length) ||
        heard.startsWith("隔壁", at + term.length) ||
        heard.startsWith("旁边", at + term.length) ||
        heard.startsWith("附近", at + term.length));
    if (!longerNumber && !longerTime && !longerOrderId) return at;
  }
  return -1;
}

// Partial cross-case / wrong-role contamination tokens (not included in criterionSha256).
const FORBIDDEN_CONTAMINATION = Object.freeze({
  "VA-R03/main": Object.freeze({
    crossCase: Object.freeze([
      "松山机场",
      "桃园机场",
      "板桥车站",
      "台北车站",
      "东三门",
      "第一航厦",
      "上午九点",
      "下午三点",
    ]),
    wrongRole: Object.freeze([
      "再订",
      "请重新准备",
      "确认送出",
      "选第一个",
      "我确认",
    ]),
  }),
  "VA-R06/requestFirst": Object.freeze({
    crossCase: Object.freeze([
      "计程车",
      "无障碍",
      "测资一号",
      "乘车规范",
      "预约编号",
    ]),
    wrongRole: Object.freeze([
      "再订",
      "板桥车站",
      "桃园机场",
      "第一航厦",
      "下午三点",
      "请重新准备",
      "确认送出",
      "选第一个",
      "我确认",
    ]),
  }),
  "VA-R06/requestSecond": Object.freeze({
    crossCase: Object.freeze([
      "计程车",
      "无障碍",
      "测资一号",
      "乘车规范",
      "预约编号",
    ]),
    wrongRole: Object.freeze([
      "台北车站",
      "东三门",
      "松山机场",
      "上午九点",
      "请重新准备",
      "确认送出",
      "选第一个",
      "我确认",
    ]),
  }),
});

// Supplemental prefixless, correction, and conflicting-qualifier guards evaluated
// at judgment time (kept separate from spec.number_guards so criterionSha256 stays frozen).
const SUPPLEMENTAL_NUMBER_GUARDS = Object.freeze({
  "VA-R03/main": Object.freeze({
    valueGuards: Object.freeze([
      Object.freeze({
        kind: "order_id",
        pattern: `([${BOUNDARY_NUMERALS}]+)号(之|[${BOUNDARY_NUMERALS}]|对面|隔壁|旁边|附近)?`,
        expected_value: "1",
      }),
      Object.freeze({
        kind: "order_id",
        pattern: `测资[${BOUNDARY_NUMERALS}]+号(?:改|换|变)(?:成|为)?([${BOUNDARY_NUMERALS}]+)`,
        expected_value: "1",
      }),
    ]),
    conflictingQualifiers: Object.freeze([]),
  }),
  "VA-R06/requestFirst": Object.freeze({
    valueGuards: Object.freeze([
      Object.freeze({
        kind: "time",
        pattern: `([${BOUNDARY_NUMERALS}]+)[点时](半|[${BOUNDARY_NUMERALS}]+)?`,
        expected_value: "9",
      }),
      Object.freeze({
        kind: "time",
        pattern: `上午[${BOUNDARY_NUMERALS}]+点(?:改|换|变)(?:成|为)?([${BOUNDARY_NUMERALS}]+)`,
        expected_value: "9",
      }),
      Object.freeze({
        kind: "number",
        pattern: `([${BOUNDARY_NUMERALS}]+)门`,
        expected_value: "3",
      }),
      Object.freeze({
        kind: "number",
        pattern: `东[${BOUNDARY_NUMERALS}]+门(?:改|换|变)(?:成|为)?([${BOUNDARY_NUMERALS}]+)`,
        expected_value: "3",
      }),
      Object.freeze({
        kind: "number",
        pattern: `([${BOUNDARY_NUMERALS}]+)个?人`,
        expected_value: "1",
      }),
      Object.freeze({
        kind: "number",
        pattern: `[${BOUNDARY_NUMERALS}]+位(?:改|换|变)(?:成|为)?([${BOUNDARY_NUMERALS}]+)`,
        expected_value: "1",
      }),
    ]),
    conflictingQualifiers: Object.freeze([
      Object.freeze({
        kind: "time",
        pattern: "(?:下午|晚上|晚间|凌晨|清晨|中午|傍晚|半夜)",
      }),
      Object.freeze({
        kind: "number",
        pattern: `[西南北][${BOUNDARY_NUMERALS}]*门`,
      }),
    ]),
  }),
  "VA-R06/requestSecond": Object.freeze({
    valueGuards: Object.freeze([
      Object.freeze({
        kind: "time",
        pattern: `([${BOUNDARY_NUMERALS}]+)[点时](半|[${BOUNDARY_NUMERALS}]+)?`,
        expected_value: "3",
      }),
      Object.freeze({
        kind: "time",
        pattern: `下午[${BOUNDARY_NUMERALS}]+点(?:改|换|变)(?:成|为)?([${BOUNDARY_NUMERALS}]+)`,
        expected_value: "3",
      }),
      Object.freeze({
        kind: "number",
        pattern: `([${BOUNDARY_NUMERALS}]+)号?航`,
        expected_value: "1",
      }),
      Object.freeze({
        kind: "number",
        pattern: `第([${BOUNDARY_NUMERALS}]+)`,
        expected_value: "1",
      }),
      Object.freeze({
        kind: "number",
        pattern: `第[${BOUNDARY_NUMERALS}]+航(?:厦|站)?(?:改|换|变)(?:成|为)?([${BOUNDARY_NUMERALS}]+)`,
        expected_value: "1",
      }),
      Object.freeze({
        kind: "number",
        pattern: `([${BOUNDARY_NUMERALS}]+)个?人`,
        expected_value: "1",
      }),
      Object.freeze({
        kind: "number",
        pattern: `[${BOUNDARY_NUMERALS}]+位(?:改|换|变)(?:成|为)?([${BOUNDARY_NUMERALS}]+)`,
        expected_value: "1",
      }),
    ]),
    conflictingQualifiers: Object.freeze([
      Object.freeze({
        kind: "time",
        pattern: "(?:上午|早上|早晨|清晨|凌晨|中午|晚上|晚间|半夜)",
      }),
    ]),
  }),
});

function numberWrongReason(kind) {
  if (kind === "order_id") return "order_id_wrong";
  if (kind === "time") return "time_boundary_corrupted";
  return "number_wrong";
}

const NON_SCOPED_ROLE_TEXTS = Object.freeze(
  Object.fromEntries(
    SCOPED_ROLE_KEYS.map((key) => {
      const spec = INTEGRATION_TRIGGER_ROLES[key];
      const sameCase = new Set();
      const otherCase = new Set();
      for (const caseId of ["VA-R03", "VA-R06"]) {
        for (const roleEntry of TRIGGER_ROWS[caseId]?.roles ?? []) {
          const entryKey = `${caseId}/${roleEntry.role}`;
          if (SCOPED_ROLE_KEYS.includes(entryKey)) continue;
          const norm = normalizeText(triggerText(roleEntry.source));
          if (!norm) continue;
          if (caseId === spec.case_id) sameCase.add(norm);
          else otherCase.add(norm);
        }
      }
      return [
        key,
        Object.freeze({
          sameCase: Object.freeze([...sameCase]),
          otherCase: Object.freeze([...otherCase]),
        }),
      ];
    }),
  ),
);

// Self-check the pinned controlled provenance ledger at module load.
{
  const { byId, byPcmu, byWav } = CONTROLLED_PROVENANCE_INDEX;
  check(
    byId.size === 28 && byPcmu.size === 28 && byWav.size === 28,
    "controlled_provenance_count_invalid",
  );
  const eligibleIds = Object.values(CONTROLLED_RECORD_PINS)
    .filter((pin) => pin.eligible)
    .map((pin) => pin.attempt_id);
  check(
    isDeepStrictEqual(eligibleIds, [
      "VA-R06-requestFirst.lex-r06-first-songtones-p2.v68.1",
    ]),
    "controlled_provenance_eligible_set_invalid",
  );
  check(
    CONTROLLED_RECORD_PINS[
      "VA-R06-requestFirst.lex-r06-first-songtones-p2.v68.1"
    ].pcmu_sha256 ===
      "ff0bfa3657297fed69415f7c3ae16ee9ee18e02d3df67c6dd447bc9b90f1975c",
    "controlled_provenance_candidate_hash_invalid",
  );
}

/** Judges one recognizer output text for one scoped role. */
export function judgeTriggerText(roleKey, text) {
  const spec = getRoleSpec(roleKey);
  const rawLower = String(text ?? "").toLowerCase();
  const compactAscii = rawLower.replace(/[^a-z0-9]+/gu, "");
  const script = normalizeText(spec.original_text);
  const heard = normalizeText(text);
  const terms = spec.required_terms.map((term) => normalizeText(term));
  const reasons = new Set();

  // Reject tool-event narration or wrong-case text masquerading as caller speech.
  const spacedLower = rawLower.replace(/[_\-.\s]+/gu, " ");
  for (const token of spec.tool_event_tokens) {
    const tokenLower = token.toLowerCase();
    const tokenSpaced = tokenLower.replace(/[_\-.\s]+/gu, " ");
    const tokenCompact = tokenLower.replace(/[^a-z0-9]+/gu, "");
    if (
      rawLower.includes(tokenLower) ||
      (tokenSpaced.includes(" ") && spacedLower.includes(tokenSpaced)) ||
      (tokenCompact.length >= 10 && compactAscii.includes(tokenCompact))
    ) {
      reasons.add("tool_event_narrated");
      break;
    }
  }
  if (
    !reasons.has("tool_event_narrated") &&
    SHARED_TOOL_EVENT_PHRASES.some((phrase) => heard.includes(phrase))
  ) {
    reasons.add("tool_event_narrated");
  }
  const otherKeys = SCOPED_ROLE_KEYS.filter((k) => k !== roleKey);
  for (const otherKey of otherKeys) {
    const otherNorm = normalizeText(
      INTEGRATION_TRIGGER_ROLES[otherKey].original_text,
    );
    if (heard === otherNorm) {
      reasons.add(
        INTEGRATION_TRIGGER_ROLES[otherKey].case_id === spec.case_id
          ? "wrong_role_utterance"
          : "wrong_case_utterance",
      );
    }
  }
  const nonScoped = NON_SCOPED_ROLE_TEXTS[roleKey];
  if (nonScoped.sameCase.some((token) => heard.includes(token))) {
    reasons.add("wrong_role_utterance");
  }
  if (nonScoped.otherCase.some((token) => heard.includes(token))) {
    reasons.add("wrong_case_utterance");
  }
  const forbidden = FORBIDDEN_CONTAMINATION[roleKey];
  if (
    forbidden.crossCase.some((token) => heard.includes(normalizeText(token)))
  ) {
    reasons.add("wrong_case_utterance");
  }
  if (
    forbidden.wrongRole.some((token) => heard.includes(normalizeText(token)))
  ) {
    reasons.add("wrong_role_utterance");
  }

  // Exact negation counts per negation character class.
  for (const ch of NEGATION_CHARS) {
    const want = countChar(script, ch);
    const got = countChar(heard, ch);
    if (got > want) reasons.add("negation_added");
    if (got < want) reasons.add("negation_lost");
  }

  // Ordered required-terms matching with boundary enforcement.
  let cursor = 0;
  const missing = [];
  const heardTerms = [];
  for (let i = 0; i < terms.length; i += 1) {
    const term = terms[i];
    const at = findBoundedTerm(heard, term, cursor);
    if (at >= 0) {
      cursor = at + term.length;
      heardTerms.push(spec.required_terms[i]);
    } else {
      missing.push(term);
      // Detect whether the term was present out of order.
      if (findBoundedTerm(heard, term, 0) >= 0) {
        reasons.add("term_out_of_order");
      }
    }
  }

  // Numeric/identifier/time boundary checks.
  for (const guard of spec.number_guards) {
    const boundaryPattern = guard.pattern.replaceAll(
      `[${NUMERALS}]`,
      `[${BOUNDARY_NUMERALS}]`,
    );
    const matches = [...heard.matchAll(new RegExp(boundaryPattern, "gu"))];
    if (!matches.length) {
      reasons.add(
        guard.kind === "order_id" ? "order_id_missing" : "number_missing",
      );
      continue;
    }
    const okMatch = matches.every((match) => {
      const val = numeralValue(match[1]);
      const extra = match[2] ?? "";
      return val === guard.expected_value && !extra;
    });
    if (!okMatch) {
      reasons.add(numberWrongReason(guard.kind));
    }
  }

  // Supplemental prefixless, correction, and conflicting-qualifier checks.
  const supplemental = SUPPLEMENTAL_NUMBER_GUARDS[roleKey];
  for (const guard of supplemental.valueGuards) {
    const matches = [...heard.matchAll(new RegExp(guard.pattern, "gu"))];
    if (!matches.length) continue;
    const okMatch = matches.every((match) => {
      const val = numeralValue(match[1]);
      const extra = match[2] ?? "";
      return val === guard.expected_value && !extra;
    });
    if (!okMatch) {
      reasons.add(numberWrongReason(guard.kind));
    }
  }
  for (const qualifier of supplemental.conflictingQualifiers) {
    if (new RegExp(qualifier.pattern, "u").test(heard)) {
      reasons.add(numberWrongReason(qualifier.kind));
    }
  }

  // Homophone diagnosis (always keeps ok=false when triggered on a missing term).
  for (const term of missing) {
    const matchedHomophones = spec.homophones.filter(
      ({ expected, heard: variants }) =>
        term.includes(expected) &&
        countSubstring(heard, expected) < countSubstring(script, expected) &&
        variants.some(
          (variant) =>
            countSubstring(heard, normalizeText(variant)) >
            countSubstring(script, normalizeText(variant)),
        ),
    );
    for (const { expected } of matchedHomophones) {
      reasons.add(`homophone:${expected}`);
    }
    if (!matchedHomophones.length) reasons.add("term_missing");
  }

  // Also diagnose known homophone substitutions even if caught elsewhere.
  for (const { expected, heard: variants } of spec.homophones) {
    if (
      countSubstring(heard, expected) < countSubstring(script, expected) &&
      variants.some(
        (variant) =>
          countSubstring(heard, normalizeText(variant)) >
          countSubstring(script, normalizeText(variant)),
      )
    ) {
      reasons.add(`homophone:${expected}`);
    }
  }

  const ok =
    missing.length === 0 &&
    !reasons.has("tool_event_narrated") &&
    !reasons.has("wrong_role_utterance") &&
    !reasons.has("wrong_case_utterance") &&
    !reasons.has("negation_added") &&
    !reasons.has("negation_lost") &&
    !reasons.has("order_id_missing") &&
    !reasons.has("order_id_wrong") &&
    !reasons.has("number_missing") &&
    !reasons.has("number_wrong") &&
    !reasons.has("time_boundary_corrupted");

  return {
    ok,
    exact: heard === script,
    reasons: [...reasons].sort(),
    heardTerms,
    missingTerms: missing,
  };
}

/** Validates and judges a measurement record produced by integration-trigger-material-measure.py. */
export function judgeTriggerRecord(
  record,
  { provenance = CONTROLLED_RECORD_PINS, recordRaw = null } = {},
) {
  const id = record?.attempt_id;
  if (recordRaw != null) {
    const rawText = Buffer.isBuffer(recordRaw)
      ? recordRaw.toString("utf8")
      : String(recordRaw);
    const parsedRaw = JSON.parse(rawText);
    check(isDeepStrictEqual(record, parsedRaw), `record_raw_mismatch:${id}`);
  }
  check(
    isDeepStrictEqual(
      Object.keys(record ?? {}).sort(),
      [...RECORD_KEYS].sort(),
    ),
    `record_fields_invalid:${id}`,
  );
  check(record.evidence_kind === EVIDENCE_KIND, `evidence_kind_invalid:${id}`);
  check(record.origin === "candidate", `origin_invalid:${id}`);
  const spec = getRoleSpec(record.role_key);
  check(
    record.case_id === spec.case_id &&
      record.role === spec.role &&
      record.purpose === spec.purpose &&
      record.stage === spec.stage,
    `role_metadata_mismatch:${id}`,
  );
  check(
    record.text_sha256 === spec.text_sha256 &&
      record.criterion_sha256 === criterionSha256(record.role_key),
    `criterion_mismatch:${id}`,
  );
  check(
    /^[0-9a-f]{64}$/u.test(record.wav_sha256) &&
      /^[0-9a-f]{64}$/u.test(record.pcmu_sha256) &&
      /^[0-9a-f]{40}$/u.test(record.source_commit),
    `record_hash_invalid:${id}`,
  );
  check(
    Number.isInteger(record.take) && record.take >= 1,
    `take_invalid:${id}`,
  );
  check(
    record.attempt_id ===
      expectedAttemptId(
        record.role_key,
        record.recipe,
        record.voice,
        record.take,
      ),
    `attempt_id_mismatch:${id}`,
  );
  const expectedAttempt = describeTriggerAttempt(
    record.role_key,
    record.recipe,
    record.voice,
  );
  check(
    isDeepStrictEqual(record.synthesis, expectedAttempt.synthesis),
    `synthesis_mismatch:${id}`,
  );

  const { positions_ms: positions, minimum_positions: minimum } = FROZEN_RULES;
  const engineNames = Object.keys(FROZEN_RULES.engines).sort();
  check(
    isDeepStrictEqual(
      Object.keys(record.measurements ?? {}).sort(),
      engineNames,
    ),
    `recognizers_invalid:${id}`,
  );

  const engines = {};
  for (const name of engineNames) {
    const runs = record.measurements[name];
    check(
      Array.isArray(runs) &&
        isDeepStrictEqual(
          runs.map(({ position_ms }) => position_ms),
          positions.slice(0, runs.length),
        ) &&
        runs.every(({ text }) => typeof text === "string"),
      `positions_invalid:${id}:${name}`,
    );
    const results = runs.map(({ text }) =>
      judgeTriggerText(record.role_key, text),
    );
    const reasons = {};
    for (const reason of results.flatMap((r) => r.reasons)) {
      reasons[reason] = (reasons[reason] ?? 0) + 1;
    }
    engines[name] = {
      measured: runs.length,
      passed: results.filter((r) => r.ok).length,
      exact: results.filter((r) => r.exact).length,
      reasons,
      heard_terms: Object.fromEntries(
        spec.required_terms.map((term) => [
          term,
          results.filter((r) => r.heardTerms.includes(term)).length,
        ]),
      ),
    };
  }

  const allEngines = Object.values(engines);
  const complete = allEngines.every((e) => e.measured === positions.length);
  check(record.stopped_early === !complete, `positions_incomplete:${id}`);
  check(
    complete ||
      allEngines.some(
        (e) => e.measured - e.passed > positions.length - minimum,
      ),
    `stopped_before_result_was_certain:${id}`,
  );

  const judged = {
    attempt_id: id,
    role_key: record.role_key,
    case_id: record.case_id,
    role: record.role,
    purpose: record.purpose,
    stage: record.stage,
    recipe: record.recipe,
    voice: record.voice,
    take: record.take,
    source_commit: record.source_commit,
    wav_sha256: record.wav_sha256,
    pcmu_sha256: record.pcmu_sha256,
    measurements_sha256: sha256(JSON.stringify(record.measurements)),
    synthesis: record.synthesis,
    complete,
    eligible: complete && allEngines.every((e) => e.passed >= minimum),
    engines,
  };
  assertControlledRecordProvenance(judged, {
    provenanceIndex: getProvenanceIndex(provenance),
    recordRaw,
  });
  return judged;
}

/** Re-judges a Dec 29 legacy attempt record from requests/records/*.json. */
export function judgePriorDec29Record(
  record,
  attemptId = "legacy",
  pins = PRIOR_DEC29_PINS,
) {
  const roleKey = record?.key;
  const spec = getRoleSpec(roleKey);
  check(
    record.sha === pins.prior_commit,
    `legacy_commit_mismatch:${attemptId}`,
  );
  check(
    record.policy === pins.policy_sha256,
    `legacy_policy_mismatch:${attemptId}`,
  );
  check(
    record.plan?.script === spec.original_text,
    `legacy_script_mismatch:${attemptId}`,
  );
  check(
    isDeepStrictEqual(record.plan?.turn?.required_terms, [
      ...spec.required_terms,
    ]),
    `legacy_terms_mismatch:${attemptId}`,
  );
  check(
    isDeepStrictEqual(record.plan?.rules?.positions_ms, [
      ...FROZEN_RULES.positions_ms,
    ]) &&
      record.plan?.rules?.minimum_positions === FROZEN_RULES.minimum_positions,
    `legacy_rules_mismatch:${attemptId}`,
  );
  check(
    typeof record.txt === "string" &&
      normalizeText(record.txt) === normalizeText(spec.original_text),
    `legacy_synthesis_text_mismatch:${attemptId}`,
  );
  check(
    ["pauses", "tones"].includes(record.form) &&
      Number.isInteger(record.sid) &&
      record.sid >= 3 &&
      record.sid <= 102,
    `legacy_voice_or_form_invalid:${attemptId}`,
  );
  check(
    /^[0-9a-f]{64}$/u.test(record.wav ?? "") &&
      /^[0-9a-f]{64}$/u.test(record.pcmu ?? ""),
    `legacy_hash_invalid:${attemptId}`,
  );
  const heardMap = record?.heard ?? {};
  const engineNames = Object.keys(FROZEN_RULES.engines).sort();
  check(
    isDeepStrictEqual(Object.keys(heardMap).sort(), engineNames),
    `legacy_recognizers_invalid:${attemptId}`,
  );
  const positions = FROZEN_RULES.positions_ms;
  const engines = {};
  for (const name of engineNames) {
    const runs = heardMap[name];
    check(
      Array.isArray(runs) &&
        runs.length <= positions.length &&
        isDeepStrictEqual(
          runs.map((entry) => entry?.position_ms),
          positions.slice(0, runs.length),
        ) &&
        runs.every((entry) => typeof entry?.text === "string"),
      `legacy_positions_invalid:${attemptId}:${name}`,
    );
    const results = runs.map(({ text }) => judgeTriggerText(roleKey, text));
    const reasons = {};
    for (const reason of results.flatMap((r) => r.reasons)) {
      reasons[reason] = (reasons[reason] ?? 0) + 1;
    }
    engines[name] = {
      measured: runs.length,
      passed: results.filter((r) => r.ok).length,
      exact: results.filter((r) => r.exact).length,
      reasons,
    };
  }
  const allEngines = Object.values(engines);
  const complete = allEngines.every((e) => e.measured === positions.length);
  check(
    Boolean(record.complete) === complete,
    `legacy_complete_mismatch:${attemptId}`,
  );
  check(
    complete ||
      allEngines.some(
        (e) =>
          e.measured - e.passed >
          positions.length - FROZEN_RULES.minimum_positions,
      ),
    `legacy_stopped_before_certain:${attemptId}`,
  );
  const eligible =
    complete &&
    allEngines.every((e) => e.passed >= FROZEN_RULES.minimum_positions);
  return {
    attempt_id: attemptId,
    role_key: roleKey,
    form: record.form,
    voice: record.sid,
    wav_sha256: record.wav,
    pcmu_sha256: record.pcmu,
    reported_passed: Boolean(record.passed),
    complete,
    eligible,
    engines,
  };
}

/** Validates the pinned Dec 29 legacy audit bundle (hashes, 36 attempts, 12 per role, sources, positions). */
export function validatePriorDec29Audit({
  priorRecords,
  priorReportRaw,
  priorPolicyRaw = null,
  pins = PRIOR_DEC29_PINS,
}) {
  check(Array.isArray(priorRecords), "prior_dec29_records_invalid");
  check(
    priorRecords.length === pins.expected_attempts,
    `prior_dec29_count_mismatch:${priorRecords.length}`,
  );
  check(priorReportRaw != null, "prior_dec29_report_missing");
  check(
    sha256(priorReportRaw) === pins.report_sha256,
    "prior_dec29_report_sha256_mismatch",
  );
  const priorReport = JSON.parse(String(priorReportRaw));
  check(
    priorReport.sha === pins.prior_commit,
    "prior_dec29_report_commit_mismatch",
  );
  check(
    priorReport.policy === pins.policy_sha256,
    "prior_dec29_report_policy_mismatch",
  );
  check(
    priorReport.criteria === pins.audio_criteria_sha256,
    "prior_dec29_report_criteria_mismatch",
  );
  check(
    Array.isArray(priorReport.attempts) &&
      priorReport.attempts.length === pins.expected_attempts,
    "prior_dec29_report_attempts_invalid",
  );
  check(
    priorReport.hashes &&
      typeof priorReport.hashes === "object" &&
      Object.keys(priorReport.hashes).length === pins.expected_attempts,
    "prior_dec29_report_hashes_invalid",
  );
  if (priorPolicyRaw != null) {
    check(
      sha256(priorPolicyRaw) === pins.policy_sha256,
      "prior_dec29_policy_sha256_mismatch",
    );
    const priorPolicy = JSON.parse(String(priorPolicyRaw));
    check(
      priorPolicy.source === "tools/voice-d2-live-provider/synthetic-audio.mjs",
      "prior_dec29_policy_source_mismatch",
    );
  }

  const seenIds = new Set();
  const expectedFiles = Object.keys(priorReport.hashes).sort();
  const actualFiles = priorRecords.map(({ id }) => `${id}.json`).sort();
  check(
    isDeepStrictEqual(actualFiles, expectedFiles),
    "prior_dec29_record_set_mismatch",
  );
  const judgedPrior = [];
  const roleCounts = new Map(SCOPED_ROLE_KEYS.map((key) => [key, 0]));
  for (const item of priorRecords) {
    check(!seenIds.has(item?.id), `prior_dec29_duplicate_id:${item?.id}`);
    seenIds.add(item.id);
    check(item.raw != null, `prior_dec29_record_hash_mismatch:${item.id}`);
    const fileName = `${item.id}.json`;
    check(
      sha256(item.raw) === priorReport.hashes[fileName],
      `prior_dec29_record_hash_mismatch:${item.id}`,
    );
    const rawText = Buffer.isBuffer(item.raw)
      ? item.raw.toString("utf8")
      : String(item.raw);
    const parsedRecord = JSON.parse(rawText);
    if (item.record !== undefined) {
      check(
        isDeepStrictEqual(item.record, parsedRecord),
        `prior_dec29_record_raw_mismatch:${item.id}`,
      );
    }
    const judged = judgePriorDec29Record(parsedRecord, item.id, pins);
    roleCounts.set(judged.role_key, (roleCounts.get(judged.role_key) ?? 0) + 1);
    judgedPrior.push(judged);
  }
  for (const key of SCOPED_ROLE_KEYS) {
    const count = roleCounts.get(key) ?? 0;
    check(
      count === pins.expected_per_role,
      `prior_dec29_role_count_mismatch:${key}:${count}`,
    );
  }
  return judgedPrior;
}

function collectReservedAudioHashes(triggerManifest, corpusManifest) {
  const pcmu = new Map();
  const wav = new Map();
  for (const clip of triggerManifest?.clips ?? []) {
    const origin = `trigger:${clip.case_id}/${clip.turn}`;
    if (clip?.pcmu?.sha256) pcmu.set(clip.pcmu.sha256, origin);
    if (clip?.wav?.sha256) wav.set(clip.wav.sha256, origin);
  }
  for (const entry of corpusManifest?.utterances ?? []) {
    const origin = `corpus:${entry.case_id}/${entry.turn_id}`;
    if (entry?.transcoded?.sha256) pcmu.set(entry.transcoded.sha256, origin);
    if (entry?.original?.sha256) wav.set(entry.original.sha256, origin);
  }
  return { pcmu, wav };
}

function verifyAudioBytes(audio, expectedWavSha, expectedPcmuSha) {
  if (!audio?.wav || !audio?.pcmu) return "missing";
  if (sha256(audio.wav) !== expectedWavSha) return "wav_hash_mismatch";
  if (sha256(audio.pcmu) !== expectedPcmuSha) return "pcmu_hash_mismatch";
  if (!audio.pcmu.length || audio.pcmu.length % PACKET_BYTES !== 0) {
    return "pcmu_truncated";
  }
  try {
    if (!transcodeWavToPcmu(audio.wav).bytes.equals(audio.pcmu)) {
      return "transcode_mismatch";
    }
  } catch {
    return "wav_invalid";
  }
  return null;
}

/**
 * Validates that a proposed assignment of recordings to the 3 scoped roles:
 * - uses only the 3 scoped roles (no H11/C07/G08/G11/corpus bleed),
 * - enforces every TRIGGER_ROWS field (purpose, stage, source_kind, turn_index, hear, after),
 * - never swaps R06 requestFirst <-> requestSecond or impersonates with R03/main,
 * - validates independent provenance (CONTROLLED_RECORD_PINS or live replay callback),
 * - never duplicates attempt IDs / WAV / PCMU hashes or borrows reserved recordings,
 * - meets 8/11 on both recognisers,
 * - and passes exact WAV/PCMU SHA-256 + transcode integrity when audio bytes are supplied.
 */
export function validateRoleAssignment({
  assignments,
  triggerManifest = JSON.parse(readFileSync(TRIGGER_MANIFEST_URL, "utf8")),
  corpusManifest = JSON.parse(readFileSync(CORPUS_MANIFEST_URL, "utf8")),
  readAudio,
  provenance = CONTROLLED_RECORD_PINS,
  verifyReplay = null,
}) {
  const errors = [];
  if (!Array.isArray(assignments) || assignments.length === 0) {
    return { ok: false, errors: ["assignments_empty"] };
  }
  const reserved = collectReservedAudioHashes(triggerManifest, corpusManifest);
  const { byId, byPcmu, byWav } = getProvenanceIndex(provenance);
  const seenRoles = new Set();
  const seenPcmu = new Map();
  const seenWav = new Map();
  const seenAttemptIds = new Set();
  const byRole = new Map();

  for (const item of assignments) {
    const key = `${item?.case_id}/${item?.role}`;
    if (!SCOPED_ROLE_KEYS.includes(key)) {
      errors.push(`role_out_of_scope:${key}`);
      continue;
    }
    if (seenRoles.has(key)) {
      errors.push(`role_duplicated:${key}`);
      continue;
    }
    seenRoles.add(key);
    byRole.set(key, item);

    const spec = INTEGRATION_TRIGGER_ROLES[key];
    if (
      typeof item.source_role_key !== "string" ||
      item.source_role_key.length === 0
    ) {
      errors.push(`source_role_missing:${key}`);
    } else if (item.source_role_key !== key) {
      const otherSpec = INTEGRATION_TRIGGER_ROLES[item.source_role_key];
      errors.push(
        otherSpec && otherSpec.case_id === spec.case_id
          ? `role_swapped:${key}<-${item.source_role_key}`
          : `cross_case_impersonation:${key}<-${item.source_role_key}`,
      );
    }
    if (item.source_kind === undefined) {
      errors.push(`source_kind_missing:${key}`);
    } else if (item.source_kind !== spec.source_kind) {
      errors.push(`source_kind_mismatch:${key}`);
    }
    if (item.text_sha256 !== spec.text_sha256) {
      errors.push(`text_hash_mismatch:${key}`);
    }
    if (item.purpose === undefined) {
      errors.push(`purpose_missing:${key}`);
    } else if (item.purpose !== spec.purpose) {
      errors.push(`purpose_mismatch:${key}`);
    }
    if (item.stage === undefined) {
      errors.push(`stage_missing:${key}`);
    } else if (item.stage !== spec.stage) {
      errors.push(`stage_mismatch:${key}`);
    }
    if (item.licence === undefined) {
      errors.push(`licence_missing:${key}`);
    } else if (item.licence !== SYNTHETIC_AUDIO_LICENSE) {
      errors.push(`licence_invalid:${key}`);
    }
    if (item.transcode_profile === undefined) {
      errors.push(`profile_missing:${key}`);
    } else if (item.transcode_profile !== TRANSCODE_PROFILE.version) {
      errors.push(`profile_invalid:${key}`);
    }
    if (item.turn_index === undefined) {
      errors.push(`turn_index_missing:${key}`);
    } else if (item.turn_index !== spec.turn_index) {
      errors.push(`turn_index_mismatch:${key}`);
    }
    if (!Object.hasOwn(item, "hear") || item.hear === undefined) {
      errors.push(`hear_missing:${key}`);
    } else if (item.hear !== spec.hear) {
      errors.push(`hear_mismatch:${key}`);
    }
    if (!Array.isArray(item.after)) {
      errors.push(`after_missing:${key}`);
      if (key === "VA-R06/requestSecond") {
        errors.push("r06_request_second_missing_receipt_committed_gate");
      }
    } else if (!isDeepStrictEqual(item.after, [...spec.after])) {
      errors.push(`after_mismatch:${key}`);
      if (key === "VA-R06/requestSecond") {
        errors.push("r06_request_second_missing_receipt_committed_gate");
      }
    }

    const recipeValid =
      typeof item.recipe === "string" &&
      Object.hasOwn(INTEGRATION_RECIPES, item.recipe) &&
      INTEGRATION_RECIPES[item.recipe].roles.includes(key);
    if (!recipeValid) {
      errors.push(`recipe_invalid:${key}`);
    }
    const voiceValid =
      Number.isInteger(item.voice) && item.voice >= 3 && item.voice <= 102;
    if (!voiceValid) {
      errors.push(`voice_invalid:${key}`);
    }
    const takeValid = Number.isInteger(item.take) && item.take >= 1;
    if (!takeValid) {
      errors.push(`take_invalid:${key}`);
    }
    if (typeof item.attempt_id !== "string" || item.attempt_id.length === 0) {
      errors.push(`attempt_id_missing:${key}`);
    } else {
      if (seenAttemptIds.has(item.attempt_id)) {
        errors.push(`attempt_id_duplicated:${key}`);
      } else {
        seenAttemptIds.add(item.attempt_id);
      }
      if (
        recipeValid &&
        voiceValid &&
        takeValid &&
        item.attempt_id !==
          expectedAttemptId(key, item.recipe, item.voice, item.take)
      ) {
        errors.push(`attempt_id_mismatch:${key}`);
      }
    }

    const wavSha = item.wav_sha256;
    if (!/^[0-9a-f]{64}$/u.test(wavSha ?? "")) {
      errors.push(`wav_hash_invalid:${key}`);
    } else {
      if (reserved.wav.has(wavSha)) {
        errors.push(`reserved_audio_reused:${key}:${reserved.wav.get(wavSha)}`);
      }
      if (seenWav.has(wavSha)) {
        errors.push(`duplicate_wav_across_roles:${key}:${seenWav.get(wavSha)}`);
      } else {
        seenWav.set(wavSha, key);
      }
    }

    const pcmuSha = item.pcmu_sha256;
    if (!/^[0-9a-f]{64}$/u.test(pcmuSha ?? "")) {
      errors.push(`pcmu_hash_invalid:${key}`);
    } else {
      if (reserved.pcmu.has(pcmuSha)) {
        errors.push(
          `reserved_audio_reused:${key}:${reserved.pcmu.get(pcmuSha)}`,
        );
      }
      if (seenPcmu.has(pcmuSha)) {
        errors.push(
          `duplicate_pcmu_across_roles:${key}:${seenPcmu.get(pcmuSha)}`,
        );
      } else {
        seenPcmu.set(pcmuSha, key);
      }
    }

    const listening = item.listening;
    if (
      !listening ||
      listening.paddings !== LISTENING_RULE.paddings ||
      LISTENING_RULE.recognisers.some(
        (name) =>
          !Number.isSafeInteger(listening[name]) ||
          listening[name] < LISTENING_RULE.required ||
          listening[name] > LISTENING_RULE.paddings,
      )
    ) {
      errors.push(`listening_ineligible:${key}`);
    }

    let audio = null;
    if (readAudio) {
      audio = readAudio(item);
      const audioErr = verifyAudioBytes(audio, wavSha, pcmuSha);
      if (audioErr === "missing") {
        errors.push(`audio_missing:${key}`);
        audio = null;
      } else if (audioErr) {
        errors.push(`${audioErr}:${key}`);
      }
    }

    // Independent provenance check: never trust self-reported hashes or scores alone.
    const pinByPcmu = byPcmu.get(pcmuSha) ?? null;
    const pinByWav = byWav.get(wavSha) ?? null;
    const pinById = byId.get(item.attempt_id) ?? null;
    const matchedPins = [pinByPcmu, pinByWav, pinById].filter(Boolean);
    for (const pin of new Set(matchedPins)) {
      if (pin.role_key !== key) {
        const pinCase = pin.role_key.split("/")[0];
        errors.push(
          pinCase === spec.case_id
            ? `role_swapped:${key}<-${pin.role_key}`
            : `cross_case_impersonation:${key}<-${pin.role_key}`,
        );
      }
    }
    if (matchedPins.length > 0) {
      const refPin = pinById ?? pinByPcmu ?? pinByWav;
      const consistent =
        pinById === refPin &&
        pinByPcmu === refPin &&
        pinByWav === refPin &&
        refPin.role_key === key &&
        refPin.recipe === item.recipe &&
        refPin.voice === item.voice &&
        refPin.take === item.take &&
        (item.source_commit === undefined ||
          refPin.source_commit === item.source_commit) &&
        refPin.wav_sha256 === wavSha &&
        refPin.pcmu_sha256 === pcmuSha;
      if (!consistent) {
        errors.push(`provenance_mismatch:${key}`);
      } else if (!refPin.replay_verified || !refPin.eligible) {
        errors.push(`provenance_ineligible:${key}`);
      } else if (!isDeepStrictEqual(listening, refPin.listening)) {
        errors.push(`listening_provenance_mismatch:${key}`);
      }
    } else if (typeof verifyReplay === "function" && audio) {
      const replayed = verifyReplay(item, audio);
      const positions = FROZEN_RULES.positions_ms;
      const validReplay =
        replayed &&
        Array.isArray(replayed.Paraformer) &&
        Array.isArray(replayed.SenseVoice) &&
        replayed.Paraformer.length === positions.length &&
        replayed.SenseVoice.length === positions.length &&
        isDeepStrictEqual(
          replayed.Paraformer.map((entry) => entry?.position_ms),
          positions,
        ) &&
        isDeepStrictEqual(
          replayed.SenseVoice.map((entry) => entry?.position_ms),
          positions,
        );
      if (!validReplay) {
        errors.push(`replay_verification_mismatch:${key}`);
      } else {
        const paraPassed = replayed.Paraformer.filter(
          ({ text }) => judgeTriggerText(key, text).ok,
        ).length;
        const sensePassed = replayed.SenseVoice.filter(
          ({ text }) => judgeTriggerText(key, text).ok,
        ).length;
        if (
          listening?.paraformer !== paraPassed ||
          listening?.sense_voice !== sensePassed ||
          paraPassed < LISTENING_RULE.required ||
          sensePassed < LISTENING_RULE.required
        ) {
          errors.push(`replay_verification_mismatch:${key}`);
        }
      }
    } else {
      errors.push(`provenance_unverified:${key}`);
    }
  }

  // Enforce VA-R06 turn ordering: requestFirst must precede requestSecond.
  const first = byRole.get("VA-R06/requestFirst");
  const second = byRole.get("VA-R06/requestSecond");
  if (first && second) {
    const firstIdx =
      first.turn_index ??
      INTEGRATION_TRIGGER_ROLES["VA-R06/requestFirst"].turn_index;
    const secondIdx =
      second.turn_index ??
      INTEGRATION_TRIGGER_ROLES["VA-R06/requestSecond"].turn_index;
    if (!(firstIdx < secondIdx)) {
      errors.push("r06_turn_order_inverted");
    }
  }

  return { ok: errors.length === 0, errors };
}

/** Verifies current official TRIGGER_ROWS / cases-86 alignment and prepare() requirements. */
export async function checkPrepareRequirements({ audioRoot, env = {} } = {}) {
  const casesData = JSON.parse(readFileSync(CASES_86_URL, "utf8")).cases;
  const loader = await loadTriggers({ audioRoot, env });
  const r03 = await loader.prepare("VA-R03");
  const r06 = await loader.prepare("VA-R06");
  return {
    catalog_version: TRIGGER_CATALOG_VERSION,
    cases_86_r03_steps: casesData
      .find((c) => c.case_id === "VA-R03")
      .reproducible_inputs.turns_or_steps.map((s) => s.event_ref),
    cases_86_r06_steps: casesData
      .find((c) => c.case_id === "VA-R06")
      .reproducible_inputs.turns_or_steps.map((s) => s.event_ref),
    VA_R03: {
      missing: r03.missing,
      ready: r03.missing.length === 0,
      probes_status: r03.probes.every((p) => p.status === "not_run")
        ? "all_not_run"
        : "unexpected",
    },
    VA_R06: {
      missing: r06.missing,
      ready: r06.missing.length === 0,
      turn_order: r06.turns.map((t) => ({ role: t.role, after: t.after })),
      probes_status: r06.probes.every((p) => p.status === "not_run")
        ? "all_not_run"
        : "unexpected",
    },
  };
}

const lowestPassed = (attempt) =>
  Math.min(...Object.values(attempt.engines).map((e) => e.passed));
const totalPassed = (attempt) =>
  Object.values(attempt.engines).reduce((sum, e) => sum + e.passed, 0);
const heardTermShare = (attempt) => {
  const rows = Object.values(attempt.engines).flatMap((e) =>
    Object.values(e.heard_terms ?? {}).map((n) => [n, e.measured]),
  );
  const num = rows.reduce((s, [a]) => s + a, 0);
  const den = rows.reduce((s, [, b]) => s + b, 0);
  return den ? num / den : 0;
};
const sortAttempts = (a, b) =>
  lowestPassed(b) - lowestPassed(a) ||
  totalPassed(b) - totalPassed(a) ||
  Number(b.complete) - Number(a.complete) ||
  heardTermShare(b) - heardTermShare(a) ||
  a.attempt_id.localeCompare(b.attempt_id);

/** Builds the complete report for the 3 scoped roles without modifying any shared manifest. */
export function buildTriggerMaterialReport({
  records,
  priorRecords = [],
  priorReportRaw = null,
  priorPolicyRaw = null,
  priorPins = PRIOR_DEC29_PINS,
  triggerManifest = JSON.parse(readFileSync(TRIGGER_MANIFEST_URL, "utf8")),
  corpusManifest = JSON.parse(readFileSync(CORPUS_MANIFEST_URL, "utf8")),
  readAudio,
  readRecordRaw = null,
  provenance = CONTROLLED_RECORD_PINS,
  verifyReplay = null,
}) {
  const provenanceIndex = getProvenanceIndex(provenance);
  const judged = records.map((record) =>
    judgeTriggerRecord(record, {
      provenance,
      recordRaw: readRecordRaw?.(record) ?? null,
    }),
  );
  const seenIds = new Set();
  const seenPcmu = new Set();
  const seenWav = new Set();
  const reserved = collectReservedAudioHashes(triggerManifest, corpusManifest);
  for (let i = 0; i < judged.length; i += 1) {
    const rawRecord = records[i];
    const attempt = judged[i];
    check(
      !seenIds.has(attempt.attempt_id),
      `attempt_id_duplicated:${attempt.attempt_id}`,
    );
    seenIds.add(attempt.attempt_id);
    check(
      !seenPcmu.has(attempt.pcmu_sha256),
      `pcmu_sha256_duplicated:${attempt.pcmu_sha256}`,
    );
    seenPcmu.add(attempt.pcmu_sha256);
    check(
      !seenWav.has(attempt.wav_sha256),
      `wav_sha256_duplicated:${attempt.wav_sha256}`,
    );
    seenWav.add(attempt.wav_sha256);
    check(
      !reserved.pcmu.has(attempt.pcmu_sha256),
      `reserved_audio_reused:${attempt.attempt_id}:${reserved.pcmu.get(attempt.pcmu_sha256)}`,
    );
    check(
      !reserved.wav.has(attempt.wav_sha256),
      `reserved_audio_reused:${attempt.attempt_id}:${reserved.wav.get(attempt.wav_sha256)}`,
    );

    const pin = provenanceIndex.byId.get(attempt.attempt_id) ?? null;

    // Verify kept audio for EVERY complete attempt (eligible AND rejected),
    // and whenever audio is supplied for an early-stopped attempt.
    const audio = readAudio?.(attempt);
    if (attempt.complete) {
      const audioErr = verifyAudioBytes(
        audio,
        attempt.wav_sha256,
        attempt.pcmu_sha256,
      );
      check(
        audioErr !== "missing",
        attempt.eligible
          ? `eligible_audio_missing:${attempt.attempt_id}`
          : `complete_audio_missing:${attempt.attempt_id}`,
      );
      check(
        audioErr === null,
        attempt.eligible
          ? `eligible_audio_mismatch:${attempt.attempt_id}`
          : `complete_audio_mismatch:${attempt.attempt_id}`,
      );
    } else if (audio != null) {
      const audioErr = verifyAudioBytes(
        audio,
        attempt.wav_sha256,
        attempt.pcmu_sha256,
      );
      check(audioErr === null, `kept_audio_mismatch:${attempt.attempt_id}`);
    }

    if (attempt.eligible) {
      const pinnedOk = Boolean(
        pin && pin.replay_verified === true && pin.eligible === true,
      );
      if (!pinnedOk) {
        if (typeof verifyReplay === "function") {
          const replayed = verifyReplay(attempt, audio);
          check(
            isDeepStrictEqual(replayed, rawRecord.measurements),
            `replay_verification_mismatch:${attempt.attempt_id}`,
          );
        } else {
          throw new Error(`unverified_eligible_record:${attempt.attempt_id}`);
        }
      }
    }
  }

  const judgedPrior =
    priorRecords.length > 0 || priorReportRaw != null || priorPolicyRaw != null
      ? validatePriorDec29Audit({
          priorRecords,
          priorReportRaw,
          priorPolicyRaw,
          pins: priorPins,
        })
      : [];

  const roles = SCOPED_ROLE_KEYS.map((key) => {
    const spec = INTEGRATION_TRIGGER_ROLES[key];
    const attempts = judged.filter((a) => a.role_key === key);
    const adoptable = attempts.filter((a) => a.eligible).sort(sortAttempts);
    const closest = [...attempts].sort(sortAttempts)[0] ?? null;
    const prior = judgedPrior.filter((p) => p.role_key === key);
    const reasons = {};
    for (const attempt of attempts) {
      for (const engine of Object.values(attempt.engines)) {
        for (const [reason, count] of Object.entries(engine.reasons)) {
          reasons[reason] = (reasons[reason] ?? 0) + count;
        }
      }
    }
    const priorReasons = {};
    for (const item of prior) {
      for (const engine of Object.values(item.engines)) {
        for (const [reason, count] of Object.entries(engine.reasons)) {
          priorReasons[reason] = (priorReasons[reason] ?? 0) + count;
        }
      }
    }
    return {
      role_key: key,
      case_id: spec.case_id,
      role: spec.role,
      purpose: spec.purpose,
      stage: spec.stage,
      text_sha256: spec.text_sha256,
      criterion_sha256: criterionSha256(key),
      required_terms: [...spec.required_terms],
      status: adoptable.length ? "candidate_eligible" : "gap",
      attempts: attempts.length,
      complete_attempts: attempts.filter((a) => a.complete).length,
      adoptable: adoptable.map((a) => ({
        attempt_id: a.attempt_id,
        recipe: a.recipe,
        voice: a.voice,
        wav_sha256: a.wav_sha256,
        pcmu_sha256: a.pcmu_sha256,
        engines: a.engines,
        synthesis: a.synthesis,
      })),
      closest: closest
        ? {
            attempt_id: closest.attempt_id,
            recipe: closest.recipe,
            voice: closest.voice,
            complete: closest.complete,
            wav_sha256: closest.wav_sha256,
            pcmu_sha256: closest.pcmu_sha256,
            engines: closest.engines,
          }
        : null,
      reasons,
      prior_dec29: {
        attempts: prior.length,
        eligible: prior.filter((p) => p.eligible).length,
        reasons: priorReasons,
      },
    };
  });

  return {
    task_id: INTEGRATION_TRIGGER_TASK_ID,
    parent_task_id: INTEGRATION_PARENT_TASK_ID,
    evidence_kind: EVIDENCE_KIND,
    counts_as_d2_or_d3: false,
    formal_status: "not_run",
    registered_in_shared_manifest: false,
    summary: {
      roles: roles.length,
      candidate_eligible: roles.filter((r) => r.status === "candidate_eligible")
        .length,
      gap: roles.filter((r) => r.status === "gap").length,
      attempts: judged.length,
      prior_dec29_attempts: judgedPrior.length,
      prior_dec29_eligible: judgedPrior.filter((p) => p.eligible).length,
    },
    roles,
  };
}

function writeUaObserver(directory) {
  const script = join(directory, "observe-ua.py");
  writeFileSyncFs(
    script,
    `#!/usr/bin/env python3
import importlib.util, json, sys, types

class Absent(types.ModuleType):
    def __getattr__(self, name):
        if name.startswith("__"):
            raise AttributeError(name)
        return type(name, (), {})

sys.dont_write_bytecode = True
sys.modules["pjsua2"] = Absent("pjsua2")
spec = importlib.util.spec_from_file_location("ua_caller", sys.argv[2])
ua = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ua)
for line in sys.stdin:
    command = json.loads(line)
    if command["type"] == "hangup":
        break
    if command["type"] == "play":
        try:
            samples = len(ua.load_clip(command)) // 2
        except (OSError, ValueError) as error:
            sys.exit(str(error))
        print(json.dumps({**command, "samples": samples, "at_us": 0}), flush=True)
    else:
        print(json.dumps({**command, "at_us": 0}), flush=True)
`,
    { mode: 0o700 },
  );
  return script;
}

/**
 * Verifies real controlled VA-R06/requestFirst audio through loadTriggers(),
 * prepare("VA-R06"), createTriggerRun(), and ua_caller.py load_clip() in an
 * isolated temp directory (never modifying repo manifests or controlled files).
 */
export async function verifyControlledReadback({
  recordsDir,
  attemptId = "VA-R06-requestFirst.lex-r06-first-songtones-p2.v68.1",
  provenance = CONTROLLED_RECORD_PINS,
}) {
  const dir = resolve(recordsDir);
  const recordRaw = readFileSync(join(dir, `${attemptId}.json`));
  const record = JSON.parse(recordRaw.toString("utf8"));
  check(
    record?.attempt_id === attemptId,
    `readback_attempt_id_mismatch:${attemptId}`,
  );
  const judged = judgeTriggerRecord(record, { provenance, recordRaw });
  check(
    judged.role_key === "VA-R06/requestFirst",
    `readback_role_invalid:${judged.role_key}`,
  );
  check(judged.eligible, `readback_record_ineligible:${attemptId}`);
  const { byId } = getProvenanceIndex(provenance);
  const pin = byId.get(attemptId);
  check(
    pin && pin.replay_verified === true && pin.eligible === true,
    `readback_provenance_mismatch:${attemptId}`,
  );

  const wav = readFileSync(join(dir, `${attemptId}.wav`));
  const pcmu = readFileSync(join(dir, `${attemptId}.ulaw`));
  const audioErr = verifyAudioBytes(
    { wav, pcmu },
    judged.wav_sha256,
    judged.pcmu_sha256,
  );
  check(audioErr === null, `readback_audio_invalid:${audioErr}`);

  const tempDir = mkdtempSync(join(tmpdir(), "dev12-readback-"));
  try {
    cpSync(
      fileURLToPath(new URL("./trigger-audio/", import.meta.url)),
      tempDir,
      {
        recursive: true,
      },
    );
    const manifestPath = join(tempDir, "manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    const base = "va-r06-requestfirst";
    writeFileSyncFs(join(tempDir, `${base}.wav`), wav);
    writeFileSyncFs(join(tempDir, `${base}.ulaw`), pcmu);
    const spec = INTEGRATION_TRIGGER_ROLES["VA-R06/requestFirst"];
    manifest.clips.push({
      case_id: spec.case_id,
      turn: spec.role,
      licence: SYNTHETIC_AUDIO_LICENSE,
      transcode_profile: TRANSCODE_PROFILE.version,
      text_sha256: spec.text_sha256,
      synthesis: {
        engine: judged.synthesis.engine,
        voice: judged.synthesis.voice,
        script: judged.synthesis.script_form,
        input_sha256: judged.synthesis.input_sha256,
      },
      wav: { location: `${base}.wav`, sha256: judged.wav_sha256 },
      pcmu: {
        location: `${base}.ulaw`,
        sha256: judged.pcmu_sha256,
        packets: pcmu.length / PACKET_BYTES,
      },
      listening: { ...pin.listening },
    });
    manifest.catalog_version = TRIGGER_CATALOG_VERSION;
    manifest.source_version = SYNTHETIC_AUDIO_CATALOG_VERSION;
    writeFileSyncFs(manifestPath, JSON.stringify(manifest));

    const audioRoot = pathToFileURL(`${tempDir}/`);
    const loader = await loadTriggers({ audioRoot, env: {} });
    const plan = await loader.prepare("VA-R06");
    check(
      plan.turns[0].pcmu_sha256 === judged.pcmu_sha256 &&
        plan.turns[0].recognisable === true &&
        plan.turns[0].packets === pcmu.length / PACKET_BYTES,
      "readback_prepare_turn_mismatch",
    );
    check(
      isDeepStrictEqual(plan.missing, [
        { case_id: "VA-R06", role: "requestSecond", reason: "clip_missing" },
      ]),
      "readback_prepare_missing_unexpected",
    );

    const commands = [];
    const run = createTriggerRun({
      plan,
      callIdHash: sha256("readback-check").slice(0, 16),
      source: {
        subscribe: () => () => {},
        currentPlayback: () => null,
        lastSpeechStartedAtMs: () => null,
      },
      send: (cmd) => commands.push(cmd),
      clock: { now: () => 0, at: () => () => {} },
      timeoutMs: 5000,
      hashId: (kind, val) => sha256(`${kind}:${val}`).slice(0, 16),
    });
    const runResult = await run.done;
    check(
      runResult.reason === "missing_material" &&
        runResult.formal_status === "not_run" &&
        commands.length === 0,
      "readback_run_unexpected",
    );

    let resolvePlay;
    let rejectPlay;
    const played = new Promise((res, rej) => {
      resolvePlay = res;
      rejectPlay = rej;
    });
    const python = writeUaObserver(tempDir);
    const ua = createUaCaller({
      directory: tempDir,
      playbackAssets: loader.playbackAssets,
      assetRoot: audioRoot,
      python,
      clock: { now: () => 0, fromMonotonicUs: (us) => Math.floor(us / 1000) },
      onFrame: (frame) => {
        if (frame.type === "play") resolvePlay(frame);
      },
    });
    let playFrame;
    try {
      ua.dial("readback@127.0.0.1");
      ua.play(plan.turns[0].media);
      playFrame = await Promise.race([
        played,
        ua.exited.then((info) => {
          rejectPlay(
            new Error(`readback_ua_exited_early:${info.code}:${info.stderr}`),
          );
          return played;
        }),
      ]);
    } finally {
      ua.hangup();
      const exited = await ua.exited;
      check(exited.code === 0, `readback_ua_exit_nonzero:${exited.code}`);
    }
    check(
      playFrame.sha256 === judged.pcmu_sha256 &&
        playFrame.samples === pcmu.length,
      "readback_frame_mismatch",
    );

    return {
      attempt_id: attemptId,
      role_key: judged.role_key,
      wav_sha256: judged.wav_sha256,
      pcmu_sha256: judged.pcmu_sha256,
      packets: pcmu.length / PACKET_BYTES,
      samples: playFrame.samples,
      prepare_missing: plan.missing,
      run_reason: runResult.reason,
      commands_sent: commands.length,
      formal_status: "not_run",
      counts_as_d2_or_d3: false,
    };
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

async function readIfFile(url) {
  try {
    if (!(await lstat(url)).isFile()) return null;
    return await readFile(url);
  } catch {
    return null;
  }
}

async function main(args) {
  if (args[0] === "--describe") {
    const [, roleKey, recipe, voice] = args;
    console.log(
      JSON.stringify(describeTriggerAttempt(roleKey, recipe, Number(voice))),
    );
    return;
  }
  const { values } = parseArgs({
    args,
    options: {
      records: { type: "string" },
      prior: { type: "string" },
      out: { type: "string" },
      "verify-readback": { type: "string" },
      "require-eligible": { type: "boolean", default: false },
    },
  });
  if (values["verify-readback"]) {
    const result = await verifyControlledReadback({
      recordsDir: values["verify-readback"],
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  check(
    values.records,
    "usage: integration-trigger-material.mjs --records <dir> [--prior <dec29_dir>] [--out <report.json>] | --verify-readback <records_dir>",
  );

  const { readdirSync, writeFileSync } = await import("node:fs");

  const recordsDir = resolve(values.records);
  const recordFiles = readdirSync(recordsDir)
    .filter((name) => name.endsWith(".json"))
    .sort();
  const recordRawMap = new Map();
  const records = recordFiles.map((name) => {
    const raw = readFileSync(join(recordsDir, name));
    const rec = JSON.parse(raw.toString("utf8"));
    check(`${rec.attempt_id}.json` === name, `record_name_invalid:${name}`);
    recordRawMap.set(rec.attempt_id, raw);
    return rec;
  });

  const priorRecords = [];
  let priorReportRaw = null;
  let priorPolicyRaw = null;
  if (values.prior) {
    const priorDir = resolve(values.prior);
    const hasReportHere = await readIfFile(
      pathToFileURL(join(priorDir, "report.json")),
    );
    const bundleDir = hasReportHere ? priorDir : dirname(priorDir);
    const priorRecordsDir = hasReportHere
      ? join(priorDir, "records")
      : priorDir;
    priorReportRaw =
      hasReportHere ??
      (await readIfFile(pathToFileURL(join(bundleDir, "report.json"))));
    check(priorReportRaw != null, "prior_dec29_report_missing");
    priorPolicyRaw = await readIfFile(
      pathToFileURL(join(bundleDir, "policy.json")),
    );
    check(priorPolicyRaw != null, "prior_dec29_policy_missing");
    for (const name of readdirSync(priorRecordsDir)
      .filter((n) => n.endsWith(".json"))
      .sort()) {
      const raw = readFileSync(join(priorRecordsDir, name));
      priorRecords.push({
        id: name.replace(/\.json$/u, ""),
        raw,
        record: JSON.parse(raw.toString("utf8")),
      });
    }
  }

  const triggerManifest = JSON.parse(
    readFileSync(TRIGGER_MANIFEST_URL, "utf8"),
  );
  const corpusManifest = JSON.parse(readFileSync(CORPUS_MANIFEST_URL, "utf8"));
  await validateCorpus(corpusManifest, {
    assetRoot: fileURLToPath(new URL(".", CORPUS_MANIFEST_URL)),
  });

  const audioMap = new Map();
  for (const rec of records) {
    const wav = await readIfFile(
      pathToFileURL(join(recordsDir, `${rec.attempt_id}.wav`)),
    );
    const pcmu = await readIfFile(
      pathToFileURL(join(recordsDir, `${rec.attempt_id}.ulaw`)),
    );
    check(
      Boolean(wav) === Boolean(pcmu),
      `partial_audio_files:${rec.attempt_id}`,
    );
    if (wav && pcmu) audioMap.set(rec.attempt_id, { wav, pcmu });
  }

  const report = buildTriggerMaterialReport({
    records,
    priorRecords,
    priorReportRaw,
    priorPolicyRaw,
    triggerManifest,
    corpusManifest,
    readAudio: ({ attempt_id }) => audioMap.get(attempt_id),
    readRecordRaw: ({ attempt_id }) => recordRawMap.get(attempt_id),
  });
  const text = `${JSON.stringify(report, null, 2)}\n`;
  if (values.out) writeFileSync(resolve(values.out), text, { flag: "wx" });
  for (const row of report.roles) {
    console.log(
      [
        row.role_key,
        row.status,
        row.adoptable[0]?.attempt_id ?? "-",
        `attempts=${row.attempts}`,
        row.closest
          ? Object.entries(row.closest.engines)
              .map(([n, e]) => `${n}=${e.passed}/${e.measured}`)
              .join(" ")
          : "none",
        Object.keys(row.reasons).sort().join(","),
      ].join("\t"),
    );
  }
  console.log(JSON.stringify(report.summary));
  if (values["require-eligible"] && report.summary.gap) process.exitCode = 2;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
