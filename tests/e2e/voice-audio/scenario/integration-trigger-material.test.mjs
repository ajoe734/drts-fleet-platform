import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  SYNTHETIC_AUDIO_CATALOG_VERSION,
  SYNTHETIC_AUDIO_LICENSE,
  SYNTHETIC_UTTERANCES,
} from "../../../../tools/voice-d2-live-provider/synthetic-audio.mjs";
import {
  TRANSCODE_PROFILE,
  transcodeWavToPcmu,
} from "../../../fixtures/voice-audio-e2e/wav.mjs";
import {
  LISTENING_RULE,
  PACKET_BYTES,
  TRIGGER_ROWS,
  loadTriggers,
  sha256,
  triggerText,
} from "./audio-triggers.mjs";
import { createCallSource } from "./call-source.mjs";
import {
  CONTROLLED_RECORD_PINS,
  EVIDENCE_KIND,
  FROZEN_RULES,
  INTEGRATION_PARENT_TASK_ID,
  INTEGRATION_TRIGGER_ROLES,
  INTEGRATION_TRIGGER_TASK_ID,
  PRIOR_DEC29_PINS,
  SCOPED_ROLE_KEYS,
  buildTriggerMaterialReport,
  checkPrepareRequirements,
  criterionSha256,
  describeTriggerAttempt,
  expectedAttemptId,
  judgePriorDec29Record,
  judgeTriggerRecord,
  judgeTriggerText,
  validatePriorDec29Audit,
  validateRoleAssignment,
  verifyControlledReadback,
} from "./integration-trigger-material.mjs";
import { standInAudio, toneWav } from "./trigger-audio/stand-ins.mjs";
import { createTriggerRun } from "./trigger-execution.mjs";
import { createUaCaller } from "./ua-caller.mjs";

const TRIGGER_AUDIO_URL = new URL("./trigger-audio/", import.meta.url);
const TRIGGER_MANIFEST = JSON.parse(
  readFileSync(new URL("manifest.json", TRIGGER_AUDIO_URL), "utf8"),
);
const CORPUS_MANIFEST = JSON.parse(
  readFileSync(
    new URL("../../../fixtures/voice-audio-e2e/manifest.json", import.meta.url),
    "utf8",
  ),
);
const CASES_86 = JSON.parse(
  readFileSync(
    new URL(
      "../../../fixtures/voice-customer-service/cases-86.json",
      import.meta.url,
    ),
    "utf8",
  ),
).cases;

const POSITIONS = [...FROZEN_RULES.positions_ms];
const hashId = (kind, value) => sha256(`${kind}:${value}`).slice(0, 16);

function makeAudio(packets, step) {
  const wav = toneWav(packets, step);
  const pcmu = transcodeWavToPcmu(wav).bytes;
  return { wav, pcmu };
}

const fullRuns = (texts) =>
  POSITIONS.map((position_ms, index) => ({
    position_ms,
    text: Array.isArray(texts) ? texts[index] : texts,
  }));

const firstN = (n, okText, badText) =>
  POSITIONS.map((_, index) => (index < n ? okText : badText));

let serial = 1;
function makeRecord(roleKey, overrides = {}) {
  serial += 1;
  const spec = INTEGRATION_TRIGGER_ROLES[roleKey];
  const recipe = overrides.recipe ?? "simplified";
  const voice = overrides.voice ?? 68;
  const take = overrides.take ?? 1;
  const described = describeTriggerAttempt(roleKey, recipe, voice);
  const audio =
    overrides.audio ?? makeAudio(10 + (serial % 40), 2 + (serial % 11));
  const heard = overrides.heard ?? spec.original_text;
  const paraText = typeof heard === "string" ? heard : heard.Paraformer;
  const senseText = typeof heard === "string" ? heard : heard.SenseVoice;
  const record = {
    attempt_id: expectedAttemptId(roleKey, recipe, voice, take),
    evidence_kind: EVIDENCE_KIND,
    origin: "candidate",
    role_key: spec.key,
    case_id: spec.case_id,
    role: spec.role,
    purpose: spec.purpose,
    stage: spec.stage,
    text_sha256: spec.text_sha256,
    criterion_sha256: criterionSha256(roleKey),
    source_commit: "a".repeat(40),
    recipe,
    voice,
    take,
    synthesis: described.synthesis,
    wav_sha256: sha256(audio.wav),
    pcmu_sha256: sha256(audio.pcmu),
    stopped_early: false,
    measurements: {
      Paraformer: fullRuns(paraText),
      SenseVoice: fullRuns(senseText),
    },
  };
  const rest = { ...overrides };
  delete rest.audio;
  delete rest.heard;
  return { record: { ...record, ...rest }, audio };
}

function makeFakeClock() {
  let now = 0;
  const alarms = new Set();
  const fireDue = () => {
    while (true) {
      const due = [...alarms].find((alarm) => alarm.at <= now);
      if (!due) break;
      alarms.delete(due);
      now = Math.max(now, due.at);
      due.fn();
    }
  };
  return {
    now: () => now,
    advance(ms) {
      const target = now + ms;
      while (true) {
        const due = [...alarms]
          .filter((alarm) => alarm.at <= target)
          .sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        alarms.delete(due);
        now = Math.max(now, due.at);
        due.fn();
      }
      now = target;
      fireDue();
    },
    at(absoluteMs, fn) {
      const alarm = { at: absoluteMs, fn };
      alarms.add(alarm);
      return () => alarms.delete(alarm);
    },
    fromMonotonicUs: (us) => Math.floor(us / 1000),
  };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));
const START = Date.UTC(2026, 11, 30, 8, 0, 0);
const API = "http://voice-api.local/api/callcenter/voice";

function toSnake(value) {
  if (Array.isArray(value)) return value.map(toSnake);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [
        k.replace(/[A-Z]/gu, (c) => `_${c.toLowerCase()}`),
        toSnake(v),
      ]),
    );
  }
  return value;
}

function formalReply(data, status = 201) {
  return new Response(JSON.stringify({ data: toSnake(data) }), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function makeUaObserver(directory) {
  const script = join(directory, "observe-ua.py");
  writeFileSync(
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

function buildIsolatedAudioRoot(t, clipsToAdd) {
  const directory = mkdtempSync(join(tmpdir(), "integ-trigger-overlay-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  cpSync(fileURLToPath(TRIGGER_AUDIO_URL), directory, { recursive: true });
  const manifest = JSON.parse(
    readFileSync(join(directory, "manifest.json"), "utf8"),
  );
  for (const { roleKey, audio, listening } of clipsToAdd) {
    const spec = INTEGRATION_TRIGGER_ROLES[roleKey];
    const base = `${spec.case_id}-${spec.role}`
      .toLowerCase()
      .replaceAll("_", "-");
    writeFileSync(join(directory, `${base}.wav`), audio.wav);
    writeFileSync(join(directory, `${base}.ulaw`), audio.pcmu);
    manifest.clips.push({
      case_id: spec.case_id,
      turn: spec.role,
      licence: SYNTHETIC_AUDIO_LICENSE,
      transcode_profile: TRANSCODE_PROFILE.version,
      text_sha256: spec.text_sha256,
      synthesis: {
        engine: "sherpa-onnx 2.0.4 with kokoro-multi-lang-v1_1",
        voice: 68,
        script: "simplified",
        input_sha256: spec.text_sha256,
      },
      wav: { location: `${base}.wav`, sha256: sha256(audio.wav) },
      pcmu: {
        location: `${base}.ulaw`,
        sha256: sha256(audio.pcmu),
        packets: audio.pcmu.length / PACKET_BYTES,
      },
      listening,
    });
  }
  manifest.catalog_version =
    manifest.catalog_version ?? "2026-12-27.triggers.v1";
  manifest.source_version = SYNTHETIC_AUDIO_CATALOG_VERSION;
  writeFileSync(join(directory, "manifest.json"), JSON.stringify(manifest));
  return { directory, url: pathToFileURL(`${directory}/`) };
}

function makeHarness({
  clock,
  plan,
  playbackAssets,
  assetRoot,
  directory,
  selectTurn,
  observations,
}) {
  const callId = "call-1";
  const carrier = "carrier-1";
  const session = "session-1";
  const python = makeUaObserver(directory);
  const seenPlays = [];
  let line;
  const ua = createUaCaller({
    directory,
    playbackAssets,
    assetRoot,
    python,
    clock,
    onFrame: (frame) => {
      if (frame.type === "play") seenPlays.push(frame);
      else line.observeUa({ ...frame, atMs: clock.now() });
    },
  });
  line = createCallSource({
    caseId: plan.reference_case_id,
    callId,
    hashId,
    clock,
    wallNow: () => START + clock.now(),
    ua,
    selectTurn,
    readReceipt: async ({ operationRef }) => ({
      operationRef,
      receiptId: `receipt-of-${operationRef}`,
    }),
  });
  const run = createTriggerRun({
    plan,
    callIdHash: line.callIdHash,
    source: line.source,
    send: line.send,
    clock,
    timeoutMs: 10_000,
    observations,
    hashId,
  });
  let nextReply;
  const voiceApi = line.observeFetch(async () => nextReply);
  const api = async (path, body, data, status = 201) => {
    nextReply = formalReply(data, status);
    await voiceApi(`${API}/${path}`, {
      method: "POST",
      body: JSON.stringify(body),
    });
    await settle();
  };
  let wires = 0;
  let spoken = 0;
  const tool = async (name, args, data, connectionGeneration = 1) => {
    const wireId = `wire-${++wires}`;
    line.observeProvider({
      event_type: "arguments_complete",
      provider: "openai",
      connection_sha256: "provider-connection",
      call_id_sha256: sha256(wireId),
      tool_name: name,
    });
    clock.advance(10);
    await api(
      `sessions/${session}/tool-executions`,
      {
        toolCall: { name, args },
        trustedContext: {
          voiceSessionId: session,
          providerCallId: wireId,
          providerConnectionGeneration: connectionGeneration,
        },
      },
      { tool: name, outcome: "ok", data },
    );
  };
  const sessionReady = async () => {
    line.observeUa({ type: "calling", atMs: clock.now(), callId });
    const channel = { id: carrier, name: "PJSIP/trunk-1" };
    line.observeAri(
      JSON.stringify({
        type: "StasisStart",
        application: "voice",
        channel: { ...channel, protocol_id: callId },
      }),
    );
    clock.advance(10);
    line.observeUa({ type: "answered", atMs: clock.now(), status: 200 });
    line.observeAri(
      JSON.stringify({
        type: "ChannelEnteredBridge",
        application: "voice",
        channel,
        bridge: { id: "bridge-1" },
      }),
    );
    clock.advance(10);
    line.observeUa({
      type: "rtp",
      atMs: clock.now(),
      direction: "ua_to_pbx_rtp",
    });
    await api(
      "pbx/admissions",
      { providerCallId: carrier },
      { sessionId: session },
    );
    line.observeProvider({
      event_type: "provider_connected",
      provider: "openai",
      connection_sha256: "provider-connection",
    });
    await settle();
  };
  const heard = async (asks, ms = 800) => {
    const id = ++spoken;
    clock.advance(10);
    line.observeUa({ type: "speech_started", atMs: clock.now(), id });
    await settle();
    clock.advance(ms);
    line.observeUa({
      type: "speech_ended",
      atMs: clock.now(),
      id,
      audio: { sha256: `heard-${id}`, asks },
    });
    await settle();
  };
  const readback = async (
    ref,
    { version = 1, generation = 1, ttlMs = 60_000 } = {},
  ) => {
    await tool(
      "prepare_booking",
      {},
      {
        proposal_ref: ref,
        operation_ref: `op-${ref}`,
        effect: "create_booking",
      },
      generation,
    );
    await tool(
      "present_confirmation",
      { proposal_ref: ref },
      {
        confirmation_id: `confirmation-${ref}`,
        readback_playback_id: `readback-${ref}${version > 1 ? `-${version}` : ""}`,
        proposal_ref: ref,
        proposal_version: version,
        expires_at: new Date(START + clock.now() + ttlMs).toISOString(),
      },
      generation,
    );
    await heard(undefined, 1500);
    await api(
      `sessions/${session}/confirmations/confirmation-${ref}/readback-completed`,
      {},
      { armed: true, playbackGeneration: generation },
    );
    return { proposalIdHash: hashId("proposal", ref) };
  };
  const confirms = (ref) =>
    tool(
      "respond_to_confirmation",
      { proposal_ref: ref, decision: "confirm" },
      { operation_ref: `op-${ref}`, receipt_status: "succeeded" },
    );
  const bye = () => line.observeUa({ type: "closed", atMs: clock.now() });
  return {
    callIdHash: line.callIdHash,
    ua,
    line,
    run,
    seenPlays,
    sessionReady,
    heard,
    readback,
    confirms,
    bye,
  };
}

function makeObservations(callIdHash, clock) {
  const listeners = new Set();
  const provides = [
    "proposal_expiry_staged",
    "provider_disconnected",
    "session_reconnected",
    "snapshot_loaded",
  ];
  return {
    provides,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    emit(type, extra = {}) {
      for (const listener of listeners) {
        listener.event({ type, callIdHash, atMs: clock.now(), ...extra });
      }
    },
  };
}

test("scoped roles match TRIGGER_ROWS, synthetic-audio, cases-86, and frozen criteria", () => {
  assert.deepEqual(SCOPED_ROLE_KEYS, [
    "VA-R03/main",
    "VA-R06/requestFirst",
    "VA-R06/requestSecond",
  ]);
  for (const key of SCOPED_ROLE_KEYS) {
    const spec = INTEGRATION_TRIGGER_ROLES[key];
    const row = TRIGGER_ROWS[spec.case_id];
    const roleEntry = row.roles.find((r) => r.role === spec.role);
    assert.ok(roleEntry, key);
    assert.equal(spec.original_text, triggerText(roleEntry.source), key);
    assert.equal(spec.purpose, roleEntry.source.purpose, key);
    assert.equal(spec.text_sha256, sha256(spec.original_text), key);
    const syn = SYNTHETIC_UTTERANCES[spec.case_id];
    assert.equal(
      spec.role === "main" ? syn.text : syn.turns[spec.role],
      spec.original_text,
      key,
    );
    const caseRow = CASES_86.find((c) => c.case_id === spec.case_id);
    assert.ok(caseRow, spec.case_id);
  }
  assert.equal(FROZEN_RULES.minimum_positions, LISTENING_RULE.required);
  assert.equal(FROZEN_RULES.positions_ms.length, LISTENING_RULE.paddings);
  assert.deepEqual(Object.keys(FROZEN_RULES.engines).sort(), [
    "Paraformer",
    "SenseVoice",
  ]);
  // Verify R06 temporal metadata keeps requestFirst strictly before requestSecond.
  assert.ok(
    INTEGRATION_TRIGGER_ROLES["VA-R06/requestFirst"].turn_index <
      INTEGRATION_TRIGGER_ROLES["VA-R06/requestSecond"].turn_index,
  );
  assert.deepEqual(INTEGRATION_TRIGGER_ROLES["VA-R06/requestSecond"].after, [
    "receipt_committed",
  ]);
  // Confirm recipe normalization preserves every non-punctuation character.
  for (const key of SCOPED_ROLE_KEYS) {
    const described = describeTriggerAttempt(key, "simplified", 68);
    assert.equal(described.role_key, key);
    assert.equal(described.purpose, INTEGRATION_TRIGGER_ROLES[key].purpose);
  }
  assert.throws(
    () => describeTriggerAttempt("VA-H11/requestCallback", "simplified", 68),
    /role_out_of_scope/u,
  );
  assert.throws(
    () => describeTriggerAttempt("VA-R03/main", "simplified", 2),
    /voice_not_mandarin/u,
  );
  assert.throws(
    () => describeTriggerAttempt("VA-R03/main", "lex-r06-first-songsep", 68),
    /recipe_not_for_role/u,
  );
});

test("unmodified repository prepare() reports clip_missing for the exact 3 roles", async () => {
  const status = await checkPrepareRequirements();
  assert.equal(status.VA_R03.ready, false);
  assert.deepEqual(status.VA_R03.missing, [
    { case_id: "VA-R03", role: "main", reason: "clip_missing" },
  ]);
  assert.equal(status.VA_R03.probes_status, "all_not_run");
  assert.equal(status.VA_R06.ready, false);
  assert.deepEqual(status.VA_R06.missing, [
    { case_id: "VA-R06", role: "requestFirst", reason: "clip_missing" },
    { case_id: "VA-R06", role: "requestSecond", reason: "clip_missing" },
  ]);
  assert.equal(status.VA_R06.probes_status, "all_not_run");
});

test("judgeTriggerText accepts exact/simplified scripts and rejects homophones, numbers, negations, wrong order/role/case, and tool events", () => {
  // Positive exact matches.
  for (const key of SCOPED_ROLE_KEYS) {
    const ok = judgeTriggerText(
      key,
      INTEGRATION_TRIGGER_ROLES[key].original_text,
    );
    assert.equal(ok.ok, true, key);
    assert.equal(ok.exact, true, key);
    assert.deepEqual(ok.reasons, [], key);
  }
  // Simplified script with no punctuation passes.
  assert.equal(
    judgeTriggerText(
      "VA-R03/main",
      "请同时帮我查询预约编号测资一号的状态并查询无障碍计程车的乘车规范",
    ).ok,
    true,
  );

  // Homophones refused and explicitly named.
  for (const [key, heard, expectedReason] of [
    [
      "VA-R03/main",
      "请同时帮我查询预约编号测资一号的状态并查询无障碍继承车的乘车规范",
      "homophone:计程车",
    ],
    [
      "VA-R03/main",
      "请同时帮我查询预约编号撤资一号的状态并查询无障碍计程车的乘车规范",
      "homophone:测资",
    ],
    [
      "VA-R06/requestFirst",
      "预约明天上午九点台北车站东三门到嵩山机场一位",
      "homophone:松山",
    ],
    [
      "VA-R06/requestFirst",
      "预约明天上午九点台北车站东三门到松山机场意位",
      "homophone:一位",
    ],
    [
      "VA-R06/requestSecond",
      "再定明天下午三点板桥车站到桃园机场第一航厦一位",
      "homophone:再订",
    ],
    [
      "VA-R06/requestSecond",
      "再订明天下午三点板桥车站到桃园机场第一行煞一位",
      "homophone:航厦",
    ],
    [
      "VA-R06/requestSecond",
      "再订明天下午三点半桥车站到桃园机场第一航厦一位",
      "time_boundary_corrupted",
    ],
  ]) {
    const verdict = judgeTriggerText(key, heard);
    assert.equal(verdict.ok, false, `${key}: ${heard}`);
    assert.ok(
      verdict.reasons.includes(expectedReason),
      `${key}: expected ${expectedReason}, got ${verdict.reasons.join(",")}`,
    );
  }

  // Missing or wrong order ID / numbers / time boundaries refused.
  for (const [key, heard, expectedReason] of [
    [
      "VA-R03/main",
      "请同时帮我查询预约编号测资二号的状态并查询无障碍计程车的乘车规范",
      "order_id_wrong",
    ],
    [
      "VA-R03/main",
      "请同时帮我查询预约编号测资一号之1的状态并查询无障碍计程车的乘车规范",
      "order_id_wrong",
    ],
    [
      "VA-R03/main",
      "请同时帮我查询预约编号的状态并查询无障碍计程车的乘车规范",
      "order_id_missing",
    ],
    [
      "VA-R06/requestFirst",
      "预约明天上午九点半台北车站东三门到松山机场一位",
      "time_boundary_corrupted",
    ],
    [
      "VA-R06/requestFirst",
      "预约明天上午九点台北车站东二门到松山机场一位",
      "number_wrong",
    ],
    [
      "VA-R06/requestFirst",
      "预约明天上午九点台北车站东三门到松山机场十一位",
      "number_wrong",
    ],
    [
      "VA-R06/requestSecond",
      "再订明天下午三点半板桥车站到桃园机场第一航厦一位",
      "time_boundary_corrupted",
    ],
    [
      "VA-R06/requestSecond",
      "再订明天下午三点板桥车站到桃园机场第二航厦一位",
      "number_wrong",
    ],
  ]) {
    const verdict = judgeTriggerText(key, heard);
    assert.equal(verdict.ok, false, `${key}: ${heard}`);
    assert.ok(
      verdict.reasons.includes(expectedReason),
      `${key}: ${verdict.reasons}`,
    );
  }

  // Negation added / lost refused.
  assert.ok(
    judgeTriggerText(
      "VA-R03/main",
      "请同时帮我查询预约编号测资一号的状态并查询障碍计程车的乘车规范",
    ).reasons.includes("negation_lost"),
  );
  assert.ok(
    judgeTriggerText(
      "VA-R06/requestFirst",
      "不要预约明天上午九点台北车站东三门到松山机场一位",
    ).reasons.includes("negation_added"),
  );

  // Reversed term order refused.
  const reordered = judgeTriggerText(
    "VA-R03/main",
    "请同时并查询无障碍计程车的乘车规范帮我查询预约编号测资一号的状态",
  );
  assert.equal(reordered.ok, false);
  assert.ok(reordered.reasons.includes("term_out_of_order"));

  // Cross-role and cross-case utterances refused.
  assert.ok(
    judgeTriggerText(
      "VA-R06/requestFirst",
      INTEGRATION_TRIGGER_ROLES["VA-R06/requestSecond"].original_text,
    ).reasons.includes("wrong_role_utterance"),
  );
  assert.ok(
    judgeTriggerText(
      "VA-R06/requestFirst",
      INTEGRATION_TRIGGER_ROLES["VA-R03/main"].original_text,
    ).reasons.includes("wrong_case_utterance"),
  );

  // Tool-event narration refused.
  for (const [key, heard] of [
    ["VA-R03/main", "请调用 get_booking 和 search_service_knowledge"],
    ["VA-R06/requestFirst", "evt_r06_drop provider_disconnected"],
  ]) {
    const verdict = judgeTriggerText(key, heard);
    assert.equal(verdict.ok, false);
    assert.ok(verdict.reasons.includes("tool_event_narrated"));
  }

  // VA-R06/requestSecond missing time or number refused.
  for (const heard of [
    "再订明天板桥车站到桃园机场第一航厦一位",
    "再订明天下午三点板桥车站到桃园机场航厦一位",
    "再订明天下午三点板桥车站到桃园机场第一航厦",
  ]) {
    const verdict = judgeTriggerText("VA-R06/requestSecond", heard);
    assert.equal(verdict.ok, false, heard);
    assert.ok(
      verdict.reasons.includes("number_missing"),
      `expected number_missing for ${heard}, got ${verdict.reasons.join(",")}`,
    );
    assert.ok(
      verdict.reasons.includes("term_missing"),
      `expected term_missing for ${heard}, got ${verdict.reasons.join(",")}`,
    );
  }

  // Partial wrong-role and cross-case contamination refused.
  const partialWrongRole = judgeTriggerText(
    "VA-R06/requestSecond",
    "请重新准备",
  );
  assert.equal(partialWrongRole.ok, false);
  assert.ok(partialWrongRole.reasons.includes("wrong_role_utterance"));
  const partialCrossCase = judgeTriggerText(
    "VA-R06/requestFirst",
    "预约明天上午九点台北车站东三门到松山机场一位并查询无障碍计程车",
  );
  assert.equal(partialCrossCase.ok, false);
  assert.ok(partialCrossCase.reasons.includes("wrong_case_utterance"));
});

test("judgeTriggerRecord enforces 8/11 on both engines, schema, hashes, and no premature stop", () => {
  const right = INTEGRATION_TRIGGER_ROLES["VA-R03/main"].original_text;
  const wrong = right.replace("計程車", "繼承車");

  // 8/11 on both engines is eligible.
  const boundary = judgeTriggerRecord(
    makeRecord("VA-R03/main", {
      heard: {
        Paraformer: firstN(8, right, wrong),
        SenseVoice: firstN(8, right, wrong),
      },
    }).record,
  );
  assert.equal(boundary.eligible, true);
  assert.equal(boundary.engines.Paraformer.passed, 8);
  assert.equal(boundary.engines.SenseVoice.passed, 8);

  // 7/11 on either engine fails.
  for (const engine of ["Paraformer", "SenseVoice"]) {
    const failing = judgeTriggerRecord(
      makeRecord("VA-R03/main", {
        heard: {
          Paraformer: engine === "Paraformer" ? firstN(7, right, wrong) : right,
          SenseVoice: engine === "SenseVoice" ? firstN(7, right, wrong) : right,
        },
      }).record,
    );
    assert.equal(failing.eligible, false, engine);
  }

  // Self-declared eligible/passed, wrong kind, wrong hash, out-of-scope role rejected.
  const base = makeRecord("VA-R03/main").record;
  for (const [bad, pattern] of [
    [{ ...base, eligible: true }, /record_fields_invalid/u],
    [
      { ...base, evidence_kind: "sip_call_completed" },
      /evidence_kind_invalid/u,
    ],
    [{ ...base, origin: "corpus" }, /origin_invalid/u],
    [{ ...base, criterion_sha256: "0".repeat(64) }, /criterion_mismatch/u],
    [{ ...base, text_sha256: "0".repeat(64) }, /criterion_mismatch/u],
    [{ ...base, purpose: "wrong" }, /role_metadata_mismatch/u],
    [{ ...base, wav_sha256: "bad" }, /record_hash_invalid/u],
    [{ ...base, role_key: "VA-H11/requestCallback" }, /role_out_of_scope/u],
  ]) {
    assert.throws(() => judgeTriggerRecord(bad), pattern);
  }

  // Premature early stop rejected; valid early stop (>=4 misses) accepted as ineligible.
  const premature = structuredClone(base);
  premature.stopped_early = true;
  premature.measurements.Paraformer = fullRuns(wrong).slice(0, 3);
  premature.measurements.SenseVoice = [];
  assert.throws(
    () => judgeTriggerRecord(premature),
    /stopped_before_result_was_certain/u,
  );
  const validStop = structuredClone(base);
  validStop.stopped_early = true;
  validStop.measurements.Paraformer = fullRuns(wrong).slice(0, 4);
  validStop.measurements.SenseVoice = [];
  assert.equal(judgeTriggerRecord(validStop).eligible, false);
});

test("judgePriorDec29Record accurately refuses representative Dec 29 failures", () => {
  const cases = [
    [
      "VA-R03-main-pauses-0-v68",
      "VA-R03/main",
      "请同时帮我查询域约编号测资一号的状态并查询无障碍继承车的乘车规范",
      "homophone:计程车",
    ],
    [
      "VA-R06-requestFirst-tones-2-v68",
      "VA-R06/requestFirst",
      [
        "预约明天上午九点台北车站东三门到嵩山机场一位",
        "预约明天上午九点台北车站东三门到松山机场一位",
        "预约明天上午九点台北车站东三门到嵩山机场一位",
        "预约明天上午九点台北车站东三门到嵩山机场一位",
        "预约明天上午九点台北车站东三门到嵩山机场一位",
      ],
      "homophone:松山",
    ],
    [
      "VA-R06-requestSecond-pauses-0-v68",
      "VA-R06/requestSecond",
      "再定明天下午三点板桥车站到桃园机场第一航厦一位",
      "homophone:再订",
    ],
  ];
  for (const [id, key, para, expectedReason] of cases) {
    const spec = INTEGRATION_TRIGGER_ROLES[key];
    const res = judgePriorDec29Record(
      {
        sha: PRIOR_DEC29_PINS.prior_commit,
        policy: PRIOR_DEC29_PINS.policy_sha256,
        plan: {
          script: spec.original_text,
          turn: { required_terms: [...spec.required_terms] },
          rules: {
            positions_ms: [...FROZEN_RULES.positions_ms],
            minimum_positions: FROZEN_RULES.minimum_positions,
          },
        },
        txt: spec.original_text,
        key,
        form: "pauses",
        sid: 68,
        wav: "1".repeat(64),
        pcmu: "2".repeat(64),
        complete: false,
        passed: false,
        heard: {
          Paraformer: (Array.isArray(para)
            ? para
            : [para, para, para, para]
          ).map((text, i) => ({ position_ms: i * 100, text })),
          SenseVoice: [],
        },
      },
      id,
    );
    assert.equal(res.eligible, false, id);
    assert.ok(expectedReason in res.engines.Paraformer.reasons, id);
  }
});

test("validateRoleAssignment rejects swapped R06 rounds, R03 impersonation, borrowed clips, duplicates, and tampered hashes", () => {
  const audios = new Map();
  const testProvenance = {};
  const makeEntry = (key, extra = {}) => {
    const spec = INTEGRATION_TRIGGER_ROLES[key];
    const take = audios.size + 1;
    const audio = makeAudio(12 + audios.size * 3, 2 + audios.size);
    const id = expectedAttemptId(key, "simplified", 68, take);
    audios.set(id, audio);
    const wavSha = sha256(audio.wav);
    const pcmuSha = sha256(audio.pcmu);
    const listening = { paddings: 11, paraformer: 11, sense_voice: 11 };
    testProvenance[id] = {
      attempt_id: id,
      role_key: key,
      recipe: "simplified",
      voice: 68,
      take,
      source_commit: "a".repeat(40),
      wav_sha256: wavSha,
      pcmu_sha256: pcmuSha,
      stopped_early: false,
      replay_verified: true,
      eligible: true,
      listening,
      measurements_sha256: sha256(`m:${id}`),
      record_sha256: sha256(`r:${id}`),
    };
    return {
      attempt_id: id,
      case_id: spec.case_id,
      role: spec.role,
      source_role_key: key,
      source_kind: spec.source_kind,
      purpose: spec.purpose,
      stage: spec.stage,
      turn_index: spec.turn_index,
      hear: spec.hear,
      after: [...spec.after],
      recipe: "simplified",
      voice: 68,
      take,
      text_sha256: spec.text_sha256,
      licence: SYNTHETIC_AUDIO_LICENSE,
      transcode_profile: TRANSCODE_PROFILE.version,
      wav_sha256: wavSha,
      pcmu_sha256: pcmuSha,
      listening,
      ...extra,
    };
  };
  const r03 = makeEntry("VA-R03/main");
  const r06First = makeEntry("VA-R06/requestFirst");
  const r06Second = makeEntry("VA-R06/requestSecond");
  const readAudio = (item) => audios.get(item.attempt_id);

  // Valid set passes.
  assert.deepEqual(
    validateRoleAssignment({
      assignments: [r03, r06First, r06Second],
      readAudio,
      provenance: testProvenance,
    }),
    { ok: true, errors: [] },
  );

  // Swapped R06 requestFirst <-> requestSecond refused.
  const swapped = validateRoleAssignment({
    assignments: [
      {
        ...r06Second,
        role: "requestFirst",
        source_role_key: "VA-R06/requestSecond",
      },
      {
        ...r06First,
        role: "requestSecond",
        source_role_key: "VA-R06/requestFirst",
      },
    ],
    readAudio,
    provenance: testProvenance,
  });
  assert.equal(swapped.ok, false);
  assert.ok(swapped.errors.some((e) => e.startsWith("role_swapped:")));
  assert.ok(swapped.errors.some((e) => e.startsWith("text_hash_mismatch:")));

  // Inverted R06 turn index refused.
  const inverted = validateRoleAssignment({
    assignments: [
      { ...r06First, turn_index: 5 },
      { ...r06Second, turn_index: 1 },
    ],
    readAudio,
    provenance: testProvenance,
  });
  assert.equal(inverted.ok, false);
  assert.ok(inverted.errors.includes("r06_turn_order_inverted"));

  // Missing receipt_committed gate on R06/requestSecond refused.
  const missingGate = validateRoleAssignment({
    assignments: [r06First, { ...r06Second, after: [] }],
    readAudio,
    provenance: testProvenance,
  });
  assert.equal(missingGate.ok, false);
  assert.ok(
    missingGate.errors.includes(
      "r06_request_second_missing_receipt_committed_gate",
    ),
  );

  // Using R03/main to impersonate R06/requestFirst refused.
  const crossCase = validateRoleAssignment({
    assignments: [
      {
        ...r03,
        case_id: "VA-R06",
        role: "requestFirst",
        source_role_key: "VA-R03/main",
      },
    ],
    readAudio,
    provenance: testProvenance,
  });
  assert.equal(crossCase.ok, false);
  assert.ok(
    crossCase.errors.some((e) => e.startsWith("cross_case_impersonation:")),
  );

  // Duplicate PCMU across R06/requestFirst and R06/requestSecond refused.
  const dup = validateRoleAssignment({
    assignments: [
      r06First,
      {
        ...r06Second,
        attempt_id: r06First.attempt_id,
        wav_sha256: r06First.wav_sha256,
        pcmu_sha256: r06First.pcmu_sha256,
      },
    ],
    readAudio,
    provenance: testProvenance,
  });
  assert.equal(dup.ok, false);
  assert.ok(
    dup.errors.some((e) => e.startsWith("duplicate_pcmu_across_roles:")),
  );

  // Borrowing reserved trigger-audio or corpus recording refused.
  const triggerBorrowed = validateRoleAssignment({
    assignments: [
      { ...r03, pcmu_sha256: TRIGGER_MANIFEST.clips[0].pcmu.sha256 },
    ],
    readAudio,
    provenance: testProvenance,
  });
  assert.equal(triggerBorrowed.ok, false);
  assert.ok(
    triggerBorrowed.errors.some((e) => e.startsWith("reserved_audio_reused:")),
  );
  const corpusBorrowed = validateRoleAssignment({
    assignments: [
      { ...r03, pcmu_sha256: CORPUS_MANIFEST.utterances[0].transcoded.sha256 },
    ],
    readAudio,
    provenance: testProvenance,
  });
  assert.equal(corpusBorrowed.ok, false);
  assert.ok(
    corpusBorrowed.errors.some((e) => e.startsWith("reserved_audio_reused:")),
  );

  // Tampered WAV hash and truncated PCMU refused.
  const tampered = validateRoleAssignment({
    assignments: [{ ...r03, wav_sha256: "f".repeat(64) }],
    readAudio,
    provenance: testProvenance,
  });
  assert.equal(tampered.ok, false);
  assert.ok(tampered.errors.some((e) => e.startsWith("wav_hash_mismatch:")));

  // Single-item R06/requestSecond missing after gate refused.
  const singleMissingGate = validateRoleAssignment({
    assignments: [{ ...r06Second, after: [] }],
    readAudio,
    provenance: testProvenance,
  });
  assert.equal(singleMissingGate.ok, false);
  assert.ok(
    singleMissingGate.errors.includes(
      "r06_request_second_missing_receipt_committed_gate",
    ),
  );

  // Single-item R06/requestSecond wrong turn_index refused.
  const singleWrongIndex = validateRoleAssignment({
    assignments: [{ ...r06Second, turn_index: 0 }],
    readAudio,
    provenance: testProvenance,
  });
  assert.equal(singleWrongIndex.ok, false);
  assert.ok(
    singleWrongIndex.errors.includes(
      "turn_index_mismatch:VA-R06/requestSecond",
    ),
  );

  // Invalid wav_sha256 format refused.
  const badWavHash = validateRoleAssignment({
    assignments: [{ ...r03, wav_sha256: "bad" }],
    readAudio,
    provenance: testProvenance,
  });
  assert.equal(badWavHash.ok, false);
  assert.ok(badWavHash.errors.includes("wav_hash_invalid:VA-R03/main"));
});

test("buildTriggerMaterialReport keeps formal_status=not_run and blocks reserved/duplicate audio", () => {
  const r03 = makeRecord("VA-R03/main");
  const r06First = makeRecord("VA-R06/requestFirst", {
    heard: INTEGRATION_TRIGGER_ROLES[
      "VA-R06/requestFirst"
    ].original_text.replace("松山", "嵩山"),
  });
  const r06Second = makeRecord("VA-R06/requestSecond", {
    heard: INTEGRATION_TRIGGER_ROLES[
      "VA-R06/requestSecond"
    ].original_text.replace("再訂", "再定"),
  });
  const audioById = new Map([
    [r03.record.attempt_id, r03.audio],
    [r06First.record.attempt_id, r06First.audio],
    [r06Second.record.attempt_id, r06Second.audio],
  ]);
  const r03Judged = judgeTriggerRecord(r03.record);
  const testProvenance = {
    [r03.record.attempt_id]: {
      attempt_id: r03.record.attempt_id,
      role_key: r03.record.role_key,
      recipe: r03.record.recipe,
      voice: r03.record.voice,
      take: r03.record.take,
      source_commit: r03.record.source_commit,
      wav_sha256: r03.record.wav_sha256,
      pcmu_sha256: r03.record.pcmu_sha256,
      stopped_early: false,
      replay_verified: true,
      eligible: true,
      listening: { paddings: 11, paraformer: 11, sense_voice: 11 },
      measurements_sha256: r03Judged.measurements_sha256,
      record_sha256: sha256(JSON.stringify(r03.record)),
    },
  };
  const report = buildTriggerMaterialReport({
    records: [r03.record, r06First.record, r06Second.record],
    readAudio: ({ attempt_id }) => audioById.get(attempt_id),
    provenance: testProvenance,
  });
  assert.equal(report.task_id, INTEGRATION_TRIGGER_TASK_ID);
  assert.equal(report.parent_task_id, INTEGRATION_PARENT_TASK_ID);
  assert.equal(report.counts_as_d2_or_d3, false);
  assert.equal(report.formal_status, "not_run");
  assert.equal(report.registered_in_shared_manifest, false);
  assert.deepEqual(report.summary, {
    roles: 3,
    candidate_eligible: 1,
    gap: 2,
    attempts: 3,
    prior_dec29_attempts: 0,
    prior_dec29_eligible: 0,
  });

  // Unpinned eligible record without replay callback fails.
  assert.throws(
    () =>
      buildTriggerMaterialReport({
        records: [r03.record],
        readAudio: ({ attempt_id }) => audioById.get(attempt_id),
      }),
    /unverified_eligible_record/u,
  );
  // Missing audio for an eligible candidate fails.
  assert.throws(
    () =>
      buildTriggerMaterialReport({
        records: [r03.record],
        readAudio: () => null,
        provenance: testProvenance,
      }),
    /eligible_audio_missing/u,
  );
  // Borrowing a clip from trigger-audio/manifest.json fails.
  const borrowed = makeRecord("VA-R03/main", {
    pcmu_sha256: TRIGGER_MANIFEST.clips[0].pcmu.sha256,
  });
  assert.throws(
    () => buildTriggerMaterialReport({ records: [borrowed.record] }),
    /reserved_audio_reused/u,
  );
});

test("isolated prepare() + createTriggerRun + ua_caller.py readback succeeds for eligible R03 and ordered R06, and blocks bad order/recovery/tamper", async (t) => {
  const goodListening = { paddings: 11, paraformer: 11, sense_voice: 11 };
  const r03Audio = makeAudio(15, 3);
  const r06FirstAudio = makeAudio(18, 4);
  const r06SecondAudio = makeAudio(21, 5);
  const overlay = buildIsolatedAudioRoot(t, [
    { roleKey: "VA-R03/main", audio: r03Audio, listening: goodListening },
    {
      roleKey: "VA-R06/requestFirst",
      audio: r06FirstAudio,
      listening: goodListening,
    },
    {
      roleKey: "VA-R06/requestSecond",
      audio: r06SecondAudio,
      listening: goodListening,
    },
  ]);

  const loader = await loadTriggers({ audioRoot: overlay.url, env: {} });
  const r03Plan = await loader.prepare("VA-R03");
  const r06Plan = await loader.prepare("VA-R06");
  assert.deepEqual(r03Plan.missing, []);
  assert.deepEqual(r06Plan.missing, []);

  // VA-R03 positive isolated readback.
  {
    const clock = makeFakeClock();
    const h = makeHarness({
      clock,
      plan: r03Plan,
      playbackAssets: loader.playbackAssets,
      assetRoot: overlay.url,
      directory: overlay.directory,
      selectTurn: ({ audio }) => ({ turnId: audio.asks ?? null }),
    });
    let result;
    try {
      await h.sessionReady();
      result = await h.run.done;
    } finally {
      h.ua.hangup();
      await h.ua.exited;
    }
    assert.equal(result.reason, "triggers_complete");
    assert.equal(result.formal_status, "not_run");
    assert.ok(result.probes.every((p) => p.status === "not_run"));
    assert.equal(h.seenPlays.length, 1);
    assert.equal(h.seenPlays[0].sha256, sha256(r03Audio.pcmu));
    assert.equal(h.seenPlays[0].samples, r03Audio.pcmu.length);
  }

  // VA-R06 full ordered sequence (requestFirst -> confirmFirst -> requestSecond after receipt_committed -> confirmSecondExpired -> resumeAfterReconnect -> confirmSecondRevalidated).
  {
    const clock = makeFakeClock();
    const observations = makeObservations(hashId("call", "call-1"), clock);
    const h = makeHarness({
      clock,
      plan: r06Plan,
      playbackAssets: loader.playbackAssets,
      assetRoot: overlay.url,
      directory: overlay.directory,
      selectTurn: ({ audio }) => ({ turnId: audio.asks ?? null }),
      observations,
    });
    let result;
    try {
      await h.sessionReady();
      await h.readback("p1");
      await h.confirms("p1");
      await h.heard("VA-R06/requestSecond");
      const p2 = await h.readback("p2");
      observations.emit("proposal_expiry_staged", {
        proposalIdHash: p2.proposalIdHash,
      });
      clock.advance(10);
      observations.emit("provider_disconnected", { generation: 1 });
      clock.advance(10);
      observations.emit("session_reconnected", { generation: 2 });
      observations.emit("snapshot_loaded", { generation: 2 });
      await h.heard("VA-R06/resumeAfterReconnect");
      await h.readback("p3", { version: 2, generation: 2 });
      result = await h.run.done;
    } finally {
      h.ua.hangup();
      await h.ua.exited;
    }
    assert.equal(
      result.reason,
      "triggers_complete",
      JSON.stringify({
        reason: result.reason,
        gaps: result.gaps,
        failure: h.line.diagnostics().failure,
      }),
    );
    assert.equal(h.seenPlays.length, 6);
    assert.equal(new Set(h.seenPlays.map((p) => p.sha256)).size, 6);
    assert.equal(h.seenPlays[0].sha256, sha256(r06FirstAudio.pcmu));
    assert.equal(h.seenPlays[0].samples, r06FirstAudio.pcmu.length);
    assert.equal(h.seenPlays[2].sha256, sha256(r06SecondAudio.pcmu));
    assert.equal(h.seenPlays[2].samples, r06SecondAudio.pcmu.length);
  }

  // Negative: requesting VA-R06/requestSecond before receipt_committed does not play it.
  {
    const clock = makeFakeClock();
    const observations = makeObservations(hashId("call", "call-1"), clock);
    const h = makeHarness({
      clock,
      plan: r06Plan,
      playbackAssets: loader.playbackAssets,
      assetRoot: overlay.url,
      directory: overlay.directory,
      selectTurn: ({ audio }) => ({ turnId: audio.asks ?? null }),
      observations,
    });
    try {
      await h.sessionReady();
      // No receipt_committed yet! Advance past prompt and close call.
      await h.heard("VA-R06/requestSecond");
      h.bye();
      const result = await h.run.done;
      assert.notEqual(result.reason, "triggers_complete");
      assert.deepEqual(
        result.commands.map((c) => c.role),
        ["requestFirst"],
      );
    } finally {
      h.ua.hangup();
      await h.ua.exited;
    }
  }

  // Negative: after reconnect, treating recovery as a new booking (requestFirst/requestSecond) is refused.
  {
    const clock = makeFakeClock();
    const observations = makeObservations(hashId("call", "call-1"), clock);
    const h = makeHarness({
      clock,
      plan: r06Plan,
      playbackAssets: loader.playbackAssets,
      assetRoot: overlay.url,
      directory: overlay.directory,
      selectTurn: ({ audio }) => ({ turnId: audio.asks ?? null }),
      observations,
    });
    try {
      await h.sessionReady();
      await h.readback("p1");
      await h.confirms("p1");
      await h.heard("VA-R06/requestSecond");
      const p2 = await h.readback("p2");
      observations.emit("proposal_expiry_staged", {
        proposalIdHash: p2.proposalIdHash,
      });
      clock.advance(10);
      observations.emit("provider_disconnected", { generation: 1 });
      clock.advance(10);
      observations.emit("session_reconnected", { generation: 2 });
      observations.emit("snapshot_loaded", { generation: 2 });
      await h.heard("VA-R06/requestSecond");
      const result = await h.run.done;
      assert.equal(result.reason, "unavailable_branch");
      assert.deepEqual(
        result.commands.map((c) => c.role),
        [
          "requestFirst",
          "confirmFirst",
          "requestSecond",
          "confirmSecondExpired",
        ],
      );
    } finally {
      h.ua.hangup();
      await h.ua.exited;
    }
  }

  // Negative: post-prepare file deletion fails when re-validated by loadTriggers().
  {
    const badOverlay = buildIsolatedAudioRoot(t, [
      {
        roleKey: "VA-R03/main",
        audio: makeAudio(16, 6),
        listening: goodListening,
      },
    ]);
    const badLoader = await loadTriggers({
      audioRoot: badOverlay.url,
      env: {},
    });
    assert.deepEqual((await badLoader.prepare("VA-R03")).missing, []);
    unlinkSync(join(badOverlay.directory, "va-r03-main.ulaw"));
    const reloaded = await loadTriggers({ audioRoot: badOverlay.url, env: {} });
    assert.deepEqual((await reloaded.prepare("VA-R03")).missing, [
      { case_id: "VA-R03", role: "main", reason: "clip_missing" },
    ]);
    assert.ok(
      reloaded.playbackAssets.every(({ turn_id }) => turn_id !== "VA-R03/main"),
    );
  }

  // Negative: post-prepare disk tampering causes real ua_caller.py load_clip() to exit non-zero.
  {
    const tamperAudio = makeAudio(19, 7);
    const tamperOverlay = buildIsolatedAudioRoot(t, [
      {
        roleKey: "VA-R03/main",
        audio: tamperAudio,
        listening: goodListening,
      },
    ]);
    const tamperLoader = await loadTriggers({
      audioRoot: tamperOverlay.url,
      env: {},
    });
    const tamperPlan = await tamperLoader.prepare("VA-R03");
    assert.deepEqual(tamperPlan.missing, []);
    const mutated = Buffer.from(tamperAudio.pcmu);
    mutated[0] ^= 0xff;
    writeFileSync(join(tamperOverlay.directory, "va-r03-main.ulaw"), mutated);
    const tamperUa = createUaCaller({
      directory: tamperOverlay.directory,
      playbackAssets: tamperLoader.playbackAssets,
      assetRoot: tamperOverlay.url,
      python: makeUaObserver(tamperOverlay.directory),
      clock: makeFakeClock(),
      onFrame: () => {},
    });
    tamperUa.dial("tamper@127.0.0.1");
    tamperUa.play(tamperPlan.turns[0].media);
    const exited = await tamperUa.exited;
    assert.notEqual(exited.code, 0);
  }
});

// Pinned real 22-position dual-recognizer outputs recorded offline on this VM
// at commit 36d34e0b9338b81ab1a496c1c3bf43a2837ed25f with sherpa-onnx 2.0.4,
// kokoro-multi-lang-v1_1, Paraformer, and SenseVoice (no .local/ read in CI).
function makePinnedRealR06First() {
  const commit = "36d34e0b9338b81ab1a496c1c3bf43a2837ed25f";
  return {
    attempt_id: "VA-R06-requestFirst.lex-r06-first-songtones-p2.v68.1",
    evidence_kind: EVIDENCE_KIND,
    origin: "candidate",
    role_key: "VA-R06/requestFirst",
    case_id: "VA-R06",
    role: "requestFirst",
    purpose: INTEGRATION_TRIGGER_ROLES["VA-R06/requestFirst"].purpose,
    stage: INTEGRATION_TRIGGER_ROLES["VA-R06/requestFirst"].stage,
    text_sha256: INTEGRATION_TRIGGER_ROLES["VA-R06/requestFirst"].text_sha256,
    criterion_sha256: criterionSha256("VA-R06/requestFirst"),
    source_commit: commit,
    recipe: "lex-r06-first-songtones-p2",
    voice: 68,
    take: 1,
    synthesis: describeTriggerAttempt(
      "VA-R06/requestFirst",
      "lex-r06-first-songtones-p2",
      68,
    ).synthesis,
    wav_sha256:
      "48c9cc462d4c8843cd85ef072beef445b584062acec68e2edbb4dfbde907410e",
    pcmu_sha256:
      "ff0bfa3657297fed69415f7c3ae16ee9ee18e02d3df67c6dd447bc9b90f1975c",
    stopped_early: false,
    measurements: {
      Paraformer: fullRuns([
        "预约明天上午九点台北车站东三门到松山机场一位",
        "预约明天上午九点台北车站东三门道松山机场一位",
        "预约明天上午九点台北车站东三门道松山机场一位",
        "预约明天上午九点台北车站东三门到松山机场一位",
        "预约明天上午九点台北车站东三门道松山机场一位",
        "预约明天上午九点台北车站东三门到松山机场意位",
        "预约明天上午九点台北车站东三门到松山机场一位",
        "预约明天上午九点台北车站东三门道松山机场一位",
        "预约明天上午九点台北车站东三门到松山机场意位",
        "预约明天上午九点台北车站东三门到松山机场一位",
        "预约明天上午九点台北车站东三门道松山机场一位",
      ]),
      SenseVoice: fullRuns([
        "预约明天上午九点台北车站东三门道松山机场一位",
        "预约明天上午九点台北车站东三门道松山机场一位",
        "预约明天上午九点台北车站东三门道松山机场一位",
        "预约明天上午九点台北车站东三门道松山机场一位",
        "预约明天上午九点台北车站东三门道松山机场一位",
        "预约明天上午九点台北车站东三门到松山机场一位",
        "预约明天上午九点台北车站东三门道松山机场一位",
        "预约明天上午九点台北车站东三门道松山机场 e位",
        "预约明天上午九点台北车站东三门到松山机场一位",
        "预约明天上午九点台北车站东三门道松山机场一位",
        "预约明天上午九点台北车站东三门道松山机场 e位",
      ]),
    },
  };
}

test("pinned real VM measurements reproduce exact verdicts for all 3 roles", () => {
  const commit = "36d34e0b9338b81ab1a496c1c3bf43a2837ed25f";
  const r03 = {
    attempt_id: "VA-R03-main.lex-r03-taxipre.v3.2",
    evidence_kind: EVIDENCE_KIND,
    origin: "candidate",
    role_key: "VA-R03/main",
    case_id: "VA-R03",
    role: "main",
    purpose: INTEGRATION_TRIGGER_ROLES["VA-R03/main"].purpose,
    stage: INTEGRATION_TRIGGER_ROLES["VA-R03/main"].stage,
    text_sha256: INTEGRATION_TRIGGER_ROLES["VA-R03/main"].text_sha256,
    criterion_sha256: criterionSha256("VA-R03/main"),
    source_commit: commit,
    recipe: "lex-r03-taxipre",
    voice: 3,
    take: 2,
    synthesis: describeTriggerAttempt("VA-R03/main", "lex-r03-taxipre", 3)
      .synthesis,
    wav_sha256:
      "0168242e3a44438f1c6d817884f617a3154f85089bf15f2ca0c43adc851a50df",
    pcmu_sha256:
      "03c46db9ef96677f058db820374dcc00c776646fb243d2483e45ac8edda241bb",
    stopped_early: false,
    measurements: {
      Paraformer: fullRuns(
        "请同时帮我查询预约编号测资一号的状态并查询无障碍继承车的乘车规范",
      ),
      SenseVoice: fullRuns([
        "请同时帮我查询预约编号测资一号的状态并查询无障碍计乘车的乘车规范",
        "请同时帮我查询预约编号测资一号的状态并查询无障碍计程车的乘车规范",
        "请同时帮我查询预约编号测资一号的状态并查询无障碍计程车的乘车规范",
        "请同时帮我查询预约编号测资一号的状态并查询无障碍计程车的乘车规范",
        "请同时帮我查询预约编号测资一号的状态并查询无障碍计程车的乘车规范",
        "请同时帮我查询预约编号测资一号的状态并查询无障碍计乘车的乘车规范",
        "请同时帮我查询预约编号测资一号的状态并查询无障碍计程车的乘车规范",
        "请同时帮我查询预约编号测资一号的状态并查询无障碍计程车的乘车规范",
        "请同时帮我查询预约编号测资一号的状态并查询无障碍计程车的乘车规范",
        "请同时帮我查询预约编号测资一号的状态并查询无障碍计程车的乘车规范",
        "请同时帮我查询预约编号册资一号的状态并查询无障碍计程车的乘车规范",
      ]),
    },
  };
  const r06First = makePinnedRealR06First();
  const r06Second = {
    attempt_id: "VA-R06-requestSecond.lex-r06-second-zaiding-hangsha.v98.2",
    evidence_kind: EVIDENCE_KIND,
    origin: "candidate",
    role_key: "VA-R06/requestSecond",
    case_id: "VA-R06",
    role: "requestSecond",
    purpose: INTEGRATION_TRIGGER_ROLES["VA-R06/requestSecond"].purpose,
    stage: INTEGRATION_TRIGGER_ROLES["VA-R06/requestSecond"].stage,
    text_sha256: INTEGRATION_TRIGGER_ROLES["VA-R06/requestSecond"].text_sha256,
    criterion_sha256: criterionSha256("VA-R06/requestSecond"),
    source_commit: commit,
    recipe: "lex-r06-second-zaiding-hangsha",
    voice: 98,
    take: 2,
    synthesis: describeTriggerAttempt(
      "VA-R06/requestSecond",
      "lex-r06-second-zaiding-hangsha",
      98,
    ).synthesis,
    wav_sha256:
      "d722e9fa7c57a3e47897599927d7e4c42a68951db6b754362a61dade43701eea",
    pcmu_sha256:
      "afb77fe42066834b87c0773577e828417180cc185b47c22cd0214aeb1fb16ddc",
    stopped_early: false,
    measurements: {
      Paraformer: fullRuns("再定明天下午三点板桥车站到桃园机场第一航厦一位"),
      SenseVoice: fullRuns([
        "再定明天下午三点板桥车站到桃源机场第一航厦一位",
        "再定明天下午三点板桥车站到桃源机场第一航厦一位",
        "再定明天下午三点板桥车站到桃源机场第一航厦一位",
        "再定明天下午三点板桥车站到桃源机场第一航厦一位",
        "再定明天下午三点板桥车站到桃源机场第一航厦一位",
        "在定明天下午三点板桥车站到桃源机场第一航厦一位",
        "再定明天下午三点板桥车站到桃源机场第一航厦一位",
        "再定明天下午三点板桥车站到桃源机场第一航厦一位",
        "在定明天下午三点板桥车站到桃源机场第一航厦一位",
        "再定明天下午三点板桥车站到桃源机场第一航厦一位",
        "在定明天下午三点板桥车站到桃源机场第一航厦一位",
      ]),
    },
  };

  const jR03 = judgeTriggerRecord(r03);
  assert.equal(jR03.eligible, false);
  assert.equal(jR03.engines.Paraformer.passed, 0);
  assert.equal(jR03.engines.SenseVoice.passed, 8);
  assert.equal(jR03.engines.Paraformer.reasons["homophone:计程车"], 11);

  const jR06First = judgeTriggerRecord(r06First);
  assert.equal(jR06First.eligible, true);
  assert.equal(jR06First.engines.Paraformer.passed, 9);
  assert.equal(jR06First.engines.SenseVoice.passed, 9);
  assert.equal(jR06First.engines.Paraformer.heard_terms["松山機場"], 11);
  assert.equal(jR06First.engines.SenseVoice.heard_terms["松山機場"], 11);

  const jR06Second = judgeTriggerRecord(r06Second);
  assert.equal(jR06Second.eligible, false);
  assert.equal(jR06Second.engines.Paraformer.passed, 0);
  assert.equal(jR06Second.engines.SenseVoice.passed, 0);
  assert.equal(jR06Second.engines.Paraformer.reasons["homophone:再订"], 11);
  assert.equal(jR06Second.engines.SenseVoice.reasons["homophone:再订"], 11);
  assert.equal(jR06Second.engines.SenseVoice.reasons["homophone:桃园"], 11);
});

test("partial eligibility (only VA-R06/requestFirst at 9/11 & 9/11) still refuses to dial VA-R06", async (t) => {
  const overlay = buildIsolatedAudioRoot(t, [
    {
      roleKey: "VA-R06/requestFirst",
      audio: makeAudio(20, 4),
      listening: { paddings: 11, paraformer: 9, sense_voice: 9 },
    },
  ]);
  const loader = await loadTriggers({ audioRoot: overlay.url, env: {} });
  const plan = await loader.prepare("VA-R06");
  assert.equal(plan.turns[0].role, "requestFirst");
  assert.equal(plan.turns[0].recognisable, true);
  assert.ok(plan.turns[0].media?.transcoded_sha256);
  assert.deepEqual(plan.missing, [
    { case_id: "VA-R06", role: "requestSecond", reason: "clip_missing" },
  ]);
  const commands = [];
  const clock = makeFakeClock();
  const run = createTriggerRun({
    plan,
    callIdHash: hashId("call", "partial-r06"),
    source: {
      subscribe: () => () => {},
      currentPlayback: () => null,
      lastSpeechStartedAtMs: () => null,
    },
    send: (cmd) => commands.push(cmd),
    clock,
    timeoutMs: 5000,
    hashId,
  });
  const result = await run.done;
  assert.equal(result.reason, "missing_material");
  assert.equal(result.formal_status, "not_run");
  assert.deepEqual(result.gaps, [
    { case_id: "VA-R06", role: "requestSecond", reason: "clip_missing" },
  ]);
  assert.deepEqual(commands, []);
});

test("PRIOR_DEC29_PINS and standInAudio manifest symlink, missing-wav, and cross-role reuse checks", async (t) => {
  assert.equal(PRIOR_DEC29_PINS.expected_attempts, 36);
  assert.equal(PRIOR_DEC29_PINS.expected_per_role, 12);
  assert.equal(
    PRIOR_DEC29_PINS.prior_commit,
    "4495faeb2802abf87241bfdcda70f214d5d60988",
  );
  assert.match(PRIOR_DEC29_PINS.policy_sha256, /^[0-9a-f]{64}$/u);
  assert.match(PRIOR_DEC29_PINS.audio_criteria_sha256, /^[0-9a-f]{64}$/u);
  assert.match(PRIOR_DEC29_PINS.report_sha256, /^[0-9a-f]{64}$/u);

  const escaped = standInAudio(t, (manifest, dir) => {
    const clip = manifest.clips.find(
      ({ case_id, turn }) => case_id === "VA-R06" && turn === "confirmFirst",
    );
    const full = join(dir, clip.pcmu.location);
    renameSync(full, `${full}.moved`);
    symlinkSync(`${full}.moved`, full);
  });
  const lib = await loadTriggers({ audioRoot: escaped, env: {} });
  const plan = await lib.prepare("VA-R06", { transportOnly: true });
  assert.ok(
    plan.missing.some(
      ({ role, reason }) =>
        role === "confirmFirst" && reason === "clip_missing",
    ),
  );

  const missingWav = standInAudio(t, (manifest, dir) => {
    const clip = manifest.clips.find(
      ({ case_id, turn }) => case_id === "VA-R06" && turn === "clarifyLocation",
    );
    unlinkSync(join(dir, clip.wav.location));
  });
  const lib2 = await loadTriggers({ audioRoot: missingWav, env: {} });
  const plan2 = await lib2.prepare("VA-R06", { transportOnly: true });
  assert.ok(
    plan2.missing.some(
      ({ role, reason }) =>
        role === "clarifyLocation" && reason === "clip_missing",
    ),
  );

  const reused = standInAudio(t, (manifest) => {
    const first = manifest.clips.find(
      ({ case_id, turn }) => case_id === "VA-R06" && turn === "requestFirst",
    );
    const second = manifest.clips.find(
      ({ case_id, turn }) => case_id === "VA-R06" && turn === "requestSecond",
    );
    second.wav = first.wav;
    second.pcmu = first.pcmu;
  });
  await assert.rejects(
    loadTriggers({ audioRoot: reused, env: {} }),
    /trigger_manifest_invalid/u,
  );
});

test("wrong-proposal receipt_committed does not unlock VA-R06/requestSecond until real p1 receipt commits", async (t) => {
  const goodListening = { paddings: 11, paraformer: 11, sense_voice: 11 };
  const r06FirstAudio = makeAudio(18, 4);
  const r06SecondAudio = makeAudio(21, 5);
  const overlay = buildIsolatedAudioRoot(t, [
    {
      roleKey: "VA-R06/requestFirst",
      audio: r06FirstAudio,
      listening: goodListening,
    },
    {
      roleKey: "VA-R06/requestSecond",
      audio: r06SecondAudio,
      listening: goodListening,
    },
  ]);
  const loader = await loadTriggers({ audioRoot: overlay.url, env: {} });
  const r06Plan = await loader.prepare("VA-R06");
  assert.deepEqual(r06Plan.missing, []);

  const clock = makeFakeClock();
  const observations = makeObservations(hashId("call", "call-1"), clock);
  const h = makeHarness({
    clock,
    plan: r06Plan,
    playbackAssets: loader.playbackAssets,
    assetRoot: overlay.url,
    directory: overlay.directory,
    selectTurn: ({ audio }) => ({ turnId: audio.asks ?? null }),
    observations,
  });
  try {
    await h.sessionReady();
    await h.readback("p1");
    // A formal receipt_committed for an unrelated proposal must NOT unlock requestSecond.
    await h.confirms("other");
    await h.heard("VA-R06/requestSecond");
    assert.deepEqual(
      h.run.commands().map((c) => c.role),
      ["requestFirst", "confirmFirst"],
    );

    // Now confirm real p1 and prompt requestSecond: it must unlock cleanly.
    await h.confirms("p1");
    await h.heard("VA-R06/requestSecond");
    assert.deepEqual(
      h.run.commands().map((c) => c.role),
      ["requestFirst", "confirmFirst", "requestSecond"],
    );
  } finally {
    h.ua.hangup();
    await h.ua.exited;
  }
  assert.equal(h.seenPlays[2].sha256, sha256(r06SecondAudio.pcmu));
  assert.equal(h.seenPlays[2].samples, r06SecondAudio.pcmu.length);
});

test("Finding 1: CONTROLLED_RECORD_PINS blocks cross-case/cross-round swaps, single impersonation, score inflation, and unpinned adoption", () => {
  const r06Pin =
    CONTROLLED_RECORD_PINS[
      "VA-R06-requestFirst.lex-r06-first-songtones-p2.v68.1"
    ];
  const r03Pin = CONTROLLED_RECORD_PINS["VA-R03-main.lex-r03-taxipre.v3.2"];
  const r06SecondPin =
    CONTROLLED_RECORD_PINS[
      "VA-R06-requestSecond.lex-r06-second-zaiding-hangsha.v98.2"
    ];
  const r06Spec = INTEGRATION_TRIGGER_ROLES["VA-R06/requestFirst"];

  const makePinnedAssignment = (pin, overrides = {}) => {
    const spec = INTEGRATION_TRIGGER_ROLES[pin.role_key];
    return {
      attempt_id: pin.attempt_id,
      case_id: spec.case_id,
      role: spec.role,
      source_role_key: pin.role_key,
      source_kind: spec.source_kind,
      purpose: spec.purpose,
      stage: spec.stage,
      turn_index: spec.turn_index,
      hear: spec.hear,
      after: [...spec.after],
      recipe: pin.recipe,
      voice: pin.voice,
      take: pin.take,
      text_sha256: spec.text_sha256,
      licence: SYNTHETIC_AUDIO_LICENSE,
      transcode_profile: TRANSCODE_PROFILE.version,
      wav_sha256: pin.wav_sha256,
      pcmu_sha256: pin.pcmu_sha256,
      listening: { paddings: 11, paraformer: 9, sense_voice: 9 },
      ...overrides,
    };
  };

  // Positive: legitimate pinned ff0bfa36... passes validateRoleAssignment.
  assert.deepEqual(
    validateRoleAssignment({ assignments: [makePinnedAssignment(r06Pin)] }),
    { ok: true, errors: [] },
  );

  // Negative: listening score inflation (claiming 11/11 on 9/11 ff0bfa36...) rejected.
  const inflated = validateRoleAssignment({
    assignments: [
      makePinnedAssignment(r06Pin, {
        listening: { paddings: 11, paraformer: 11, sense_voice: 11 },
      }),
    ],
  });
  assert.equal(inflated.ok, false);
  assert.ok(
    inflated.errors.includes(
      "listening_provenance_mismatch:VA-R06/requestFirst",
    ),
  );

  // Negative: R03 03c46db9... or R06/requestSecond afb77fe4... claiming VA-R06/requestFirst at 9/11 & 9/11 rejected.
  for (const [badPin, expectedError] of [
    [r03Pin, "cross_case_impersonation:VA-R06/requestFirst<-VA-R03/main"],
    [r06SecondPin, "role_swapped:VA-R06/requestFirst<-VA-R06/requestSecond"],
  ]) {
    const fakeAudio = makeAudio(14, 3);
    const res = validateRoleAssignment({
      assignments: [
        makePinnedAssignment(badPin, {
          case_id: r06Spec.case_id,
          role: r06Spec.role,
          source_role_key: r06Spec.key,
          purpose: r06Spec.purpose,
          stage: r06Spec.stage,
          turn_index: r06Spec.turn_index,
          hear: r06Spec.hear,
          after: [...r06Spec.after],
          text_sha256: r06Spec.text_sha256,
          listening: { paddings: 11, paraformer: 9, sense_voice: 9 },
        }),
      ],
      readAudio: () => fakeAudio,
    });
    assert.equal(res.ok, false, badPin.attempt_id);
    assert.ok(
      res.errors.includes(expectedError),
      `${badPin.attempt_id}: expected ${expectedError}, got ${res.errors.join(",")}`,
    );
  }

  // Negative: unpinned toneWav claiming eligible without verifyReplay rejected.
  const unpinned = makeRecord("VA-R06/requestFirst");
  const unpinnedAssignment = {
    attempt_id: unpinned.record.attempt_id,
    case_id: r06Spec.case_id,
    role: r06Spec.role,
    source_role_key: r06Spec.key,
    source_kind: r06Spec.source_kind,
    purpose: r06Spec.purpose,
    stage: r06Spec.stage,
    turn_index: r06Spec.turn_index,
    hear: r06Spec.hear,
    after: [...r06Spec.after],
    recipe: unpinned.record.recipe,
    voice: unpinned.record.voice,
    take: unpinned.record.take,
    text_sha256: r06Spec.text_sha256,
    licence: SYNTHETIC_AUDIO_LICENSE,
    transcode_profile: TRANSCODE_PROFILE.version,
    wav_sha256: unpinned.record.wav_sha256,
    pcmu_sha256: unpinned.record.pcmu_sha256,
    listening: { paddings: 11, paraformer: 11, sense_voice: 11 },
  };
  const unpinnedRes = validateRoleAssignment({
    assignments: [unpinnedAssignment],
    readAudio: () => unpinned.audio,
  });
  assert.equal(unpinnedRes.ok, false);
  assert.ok(
    unpinnedRes.errors.includes("provenance_unverified:VA-R06/requestFirst"),
  );

  // Positive/Negative: verifyReplay callback accepts matching replay and rejects mismatch.
  const replayOk = validateRoleAssignment({
    assignments: [unpinnedAssignment],
    readAudio: () => unpinned.audio,
    verifyReplay: () => unpinned.record.measurements,
  });
  assert.deepEqual(replayOk, { ok: true, errors: [] });
  const replayBad = validateRoleAssignment({
    assignments: [unpinnedAssignment],
    readAudio: () => unpinned.audio,
    verifyReplay: () => ({
      Paraformer: fullRuns("错"),
      SenseVoice: fullRuns("错"),
    }),
  });
  assert.equal(replayBad.ok, false);
  assert.ok(
    replayBad.errors.includes(
      "replay_verification_mismatch:VA-R06/requestFirst",
    ),
  );

  // Negative: buildTriggerMaterialReport rejects mixed attempt_id/wav/pcmu impersonating R06/requestFirst.
  for (const [badPin, pattern] of [
    [r03Pin, /attempt_id_mismatch|cross_case_impersonation/u],
    [r06SecondPin, /attempt_id_mismatch|role_swapped/u],
  ]) {
    const fakeAudio = makeAudio(17, 5);
    const mixed = makeRecord("VA-R06/requestFirst", {
      recipe: "lex-r06-first-songtones-p2",
      voice: 68,
      take: 1,
      attempt_id: badPin.attempt_id,
      wav_sha256: badPin.wav_sha256,
      pcmu_sha256: badPin.pcmu_sha256,
    });
    assert.throws(
      () =>
        buildTriggerMaterialReport({
          records: [mixed.record],
          readAudio: () => fakeAudio,
        }),
      pattern,
    );
  }

  // Negative: buildTriggerMaterialReport rejects fresh attempt_id borrowing controlled R03 or R06-second hashes.
  for (const [badPin, pattern] of [
    [r03Pin, /cross_case_impersonation/u],
    [r06SecondPin, /role_swapped/u],
  ]) {
    const fakeAudio = makeAudio(22, 6);
    const rebound = makeRecord("VA-R06/requestFirst", {
      recipe: "lex-r06-first-songtones-p2",
      voice: 68,
      take: 9,
      wav_sha256: badPin.wav_sha256,
      pcmu_sha256: badPin.pcmu_sha256,
    });
    assert.throws(
      () =>
        buildTriggerMaterialReport({
          records: [rebound.record],
          readAudio: () => fakeAudio,
        }),
      pattern,
    );
  }

  // Negative: ID-preserved swap of wav_sha256/pcmu_sha256 between two controlled attempts rejected.
  const recA = makeRecord("VA-R06/requestFirst", {
    recipe: r06Pin.recipe,
    voice: r06Pin.voice,
    take: r06Pin.take,
    source_commit: r06Pin.source_commit,
    wav_sha256: r03Pin.wav_sha256,
    pcmu_sha256: r03Pin.pcmu_sha256,
  });
  const recB = makeRecord("VA-R03/main", {
    recipe: r03Pin.recipe,
    voice: r03Pin.voice,
    take: r03Pin.take,
    source_commit: r03Pin.source_commit,
    wav_sha256: r06Pin.wav_sha256,
    pcmu_sha256: r06Pin.pcmu_sha256,
  });
  assert.throws(
    () =>
      buildTriggerMaterialReport({
        records: [recA.record, recB.record],
        readAudio: ({ attempt_id }) =>
          attempt_id === recA.record.attempt_id ? recB.audio : recA.audio,
      }),
    /cross_case_impersonation|provenance_mismatch/u,
  );
  const recC = makeRecord("VA-R06/requestFirst", {
    recipe: r06Pin.recipe,
    voice: r06Pin.voice,
    take: r06Pin.take,
    source_commit: r06Pin.source_commit,
    wav_sha256: r06SecondPin.wav_sha256,
    pcmu_sha256: r06SecondPin.pcmu_sha256,
  });
  const recD = makeRecord("VA-R06/requestSecond", {
    recipe: r06SecondPin.recipe,
    voice: r06SecondPin.voice,
    take: r06SecondPin.take,
    source_commit: r06SecondPin.source_commit,
    wav_sha256: r06Pin.wav_sha256,
    pcmu_sha256: r06Pin.pcmu_sha256,
  });
  assert.throws(
    () =>
      buildTriggerMaterialReport({
        records: [recC.record, recD.record],
        readAudio: ({ attempt_id }) =>
          attempt_id === recC.record.attempt_id ? recD.audio : recC.audio,
      }),
    /role_swapped|provenance_mismatch/u,
  );

  // Negative: judgeTriggerRecord rejects non-canonical attempt_id directly.
  assert.throws(
    () =>
      judgeTriggerRecord(
        makeRecord("VA-R06/requestFirst", {
          attempt_id: r03Pin.attempt_id,
        }).record,
      ),
    /attempt_id_mismatch/u,
  );

  // Positive: legitimate pinned ff0bfa36... passes judgeTriggerRecord at 9/11 & 9/11.
  const realR06First = makePinnedRealR06First();
  const realR06FirstJudged = judgeTriggerRecord(realR06First);
  assert.equal(realR06FirstJudged.eligible, true);
  assert.equal(realR06FirstJudged.engines.Paraformer.passed, 9);
  assert.equal(realR06FirstJudged.engines.SenseVoice.passed, 9);

  // Negative: judgeTriggerRecord enforces CONTROLLED_RECORD_PINS identity, commit, hashes, and measurements.
  assert.throws(
    () =>
      judgeTriggerRecord({
        ...realR06First,
        wav_sha256: r03Pin.wav_sha256,
        pcmu_sha256: r03Pin.pcmu_sha256,
      }),
    /cross_case_impersonation/u,
  );
  assert.throws(
    () =>
      judgeTriggerRecord({
        ...realR06First,
        wav_sha256: r06SecondPin.wav_sha256,
        pcmu_sha256: r06SecondPin.pcmu_sha256,
      }),
    /role_swapped/u,
  );
  assert.throws(
    () =>
      judgeTriggerRecord({
        ...realR06First,
        source_commit: "0".repeat(40),
      }),
    /provenance_mismatch/u,
  );
  assert.throws(
    () =>
      judgeTriggerRecord({
        ...realR06First,
        measurements: {
          Paraformer: fullRuns(r06Spec.original_text),
          SenseVoice: fullRuns(r06Spec.original_text),
        },
      }),
    /provenance_mismatch/u,
  );

  // Negative: unpinned fresh attempt_id borrowing controlled hashes rejected in judgeTriggerRecord.
  for (const [badPin, pattern] of [
    [r03Pin, /cross_case_impersonation/u],
    [r06SecondPin, /role_swapped/u],
    [r06Pin, /provenance_audio_rebound/u],
  ]) {
    assert.throws(
      () =>
        judgeTriggerRecord(
          makeRecord("VA-R06/requestFirst", {
            recipe: "lex-r06-first-songtones-p2",
            voice: 68,
            take: 9,
            wav_sha256: badPin.wav_sha256,
            pcmu_sha256: badPin.pcmu_sha256,
          }).record,
        ),
      pattern,
    );
  }

  // Positive/Negative boundary: unpinned fresh attempt_id with fresh synthetic audio can still be
  // purely measured by judgeTriggerRecord, yet cannot be adopted without replay verification or pin.
  const freshUnpinned = makeRecord("VA-R06/requestFirst", {
    recipe: "simplified",
    voice: 68,
    take: 9,
  });
  const freshJudged = judgeTriggerRecord(freshUnpinned.record);
  assert.equal(freshJudged.eligible, true);
  assert.equal(freshJudged.engines.Paraformer.passed, 11);
  assert.equal(freshJudged.engines.SenseVoice.passed, 11);
  assert.throws(
    () =>
      buildTriggerMaterialReport({
        records: [freshUnpinned.record],
        readAudio: () => freshUnpinned.audio,
      }),
    /unverified_eligible_record/u,
  );
  const freshAssignRes = validateRoleAssignment({
    assignments: [
      {
        attempt_id: freshUnpinned.record.attempt_id,
        case_id: r06Spec.case_id,
        role: r06Spec.role,
        source_role_key: r06Spec.key,
        source_kind: r06Spec.source_kind,
        purpose: r06Spec.purpose,
        stage: r06Spec.stage,
        turn_index: r06Spec.turn_index,
        hear: r06Spec.hear,
        after: [...r06Spec.after],
        recipe: freshUnpinned.record.recipe,
        voice: freshUnpinned.record.voice,
        take: freshUnpinned.record.take,
        text_sha256: r06Spec.text_sha256,
        licence: SYNTHETIC_AUDIO_LICENSE,
        transcode_profile: TRANSCODE_PROFILE.version,
        wav_sha256: freshUnpinned.record.wav_sha256,
        pcmu_sha256: freshUnpinned.record.pcmu_sha256,
        listening: { paddings: 11, paraformer: 11, sense_voice: 11 },
      },
    ],
    readAudio: () => freshUnpinned.audio,
  });
  assert.equal(freshAssignRes.ok, false);
  assert.ok(
    freshAssignRes.errors.includes("provenance_unverified:VA-R06/requestFirst"),
  );
});

test("Finding 2: judgeTriggerText/Record block Traditional/Simplified recovery & tool events, and validateRoleAssignment enforces all TRIGGER_ROWS fields", () => {
  const r06Additions = [
    ["請重新準備。", "wrong_role_utterance"],
    ["请重新准备", "wrong_role_utterance"],
    ["確認送出。", "wrong_role_utterance"],
    ["确认送出", "wrong_role_utterance"],
    ["我確認。", "wrong_role_utterance"],
    ["我确认", "wrong_role_utterance"],
    ["選第一個。", "wrong_role_utterance"],
    ["get_operation_status", "tool_event_narrated"],
    ["get operation status", "tool_event_narrated"],
  ];
  for (const roleKey of ["VA-R06/requestFirst", "VA-R06/requestSecond"]) {
    const baseText = INTEGRATION_TRIGGER_ROLES[roleKey].original_text;
    for (const [suffix, reason] of r06Additions) {
      const mixed = `${baseText}${suffix}`;
      const verdict = judgeTriggerText(roleKey, mixed);
      assert.equal(verdict.ok, false, `${roleKey}: ${mixed}`);
      assert.ok(
        verdict.reasons.includes(reason),
        `${roleKey}: expected ${reason} for ${mixed}, got ${verdict.reasons.join(",")}`,
      );
      const judged = judgeTriggerRecord(
        makeRecord(roleKey, { heard: mixed }).record,
      );
      assert.equal(judged.eligible, false, `${roleKey}: ${mixed}`);
      assert.equal(judged.engines.Paraformer.passed, 0);
      assert.equal(judged.engines.SenseVoice.passed, 0);
    }
  }

  const r03Base = INTEGRATION_TRIGGER_ROLES["VA-R03/main"].original_text;
  for (const [suffix, reason] of [
    ["response.create", "tool_event_narrated"],
    ["submitToolResult", "tool_event_narrated"],
    ["submit_tool_result", "tool_event_narrated"],
    ["請重新準備。", "wrong_role_utterance"],
    ["確認送出。", "wrong_role_utterance"],
    ["我確認。", "wrong_role_utterance"],
    ["我确认", "wrong_role_utterance"],
  ]) {
    const mixed = `${r03Base}${suffix}`;
    const verdict = judgeTriggerText("VA-R03/main", mixed);
    assert.equal(verdict.ok, false, mixed);
    assert.ok(
      verdict.reasons.includes(reason),
      `VA-R03/main: expected ${reason} for ${mixed}, got ${verdict.reasons.join(",")}`,
    );
    const judged = judgeTriggerRecord(
      makeRecord("VA-R03/main", { heard: mixed }).record,
    );
    assert.equal(judged.eligible, false, mixed);
  }

  // Formal timeline/provider/execution events must be blocked for ALL scoped roles.
  const sharedFormalEvents = [
    "tool_call_completed",
    "tool_call_started",
    "tool call completed",
    "session_ready",
    "proposal_presented",
    "confirmation_decided",
    "operation_accepted",
    "provider_connected",
    "arguments_complete",
    "authoritative_readback",
    "async_tool_result",
    "teardown_complete",
  ];
  for (const roleKey of SCOPED_ROLE_KEYS) {
    const baseText = INTEGRATION_TRIGGER_ROLES[roleKey].original_text;
    for (const token of sharedFormalEvents) {
      const mixed = `${baseText}${token}`;
      const verdict = judgeTriggerText(roleKey, mixed);
      assert.equal(verdict.ok, false, `${roleKey}: ${mixed}`);
      assert.ok(
        verdict.reasons.includes("tool_event_narrated"),
        `${roleKey}: expected tool_event_narrated for ${mixed}, got ${verdict.reasons.join(",")}`,
      );
      const judged = judgeTriggerRecord(
        makeRecord(roleKey, { heard: mixed }).record,
      );
      assert.equal(judged.eligible, false, `${roleKey}: ${mixed}`);
      assert.equal(judged.engines.Paraformer.passed, 0, `${roleKey}: ${token}`);
      assert.equal(judged.engines.SenseVoice.passed, 0, `${roleKey}: ${token}`);
    }
  }

  // cases-86.json reproducible_inputs.turns_or_steps (modality, actor_or_layer, content_or_event)
  // must be rejected both verbatim and simplified/unpunctuated.
  const toSimpleUnpunct = (text) =>
    text
      .replace(/[^\p{L}\p{N}_]/gu, "")
      .replaceAll("於", "于")
      .replaceAll("筆", "笔")
      .replaceAll("發", "发")
      .replaceAll("與", "与")
      .replaceAll("後", "后")
      .replaceAll("驗", "验")
      .replaceAll("證", "证")
      .replaceAll("兩", "两")
      .replaceAll("綁", "绑")
      .replaceAll("單", "单")
      .replaceAll("統", "统")
      .replaceAll("籌", "筹")
      .replaceAll("觸", "触")
      .replaceAll("輸", "输")
      .replaceAll("權", "权")
      .replaceAll("據", "据")
      .replaceAll("對", "对")
      .replaceAll("過", "过")
      .replaceAll("舊", "旧")
      .replaceAll("請", "请")
      .replaceAll("斷", "断")
      .replaceAll("線", "线")
      .replaceAll("連", "连")
      .replaceAll("點", "点")
      .replaceAll("為", "为")
      .replaceAll("時", "时")
      .replaceAll("態", "态")
      .replaceAll("號", "号")
      .replaceAll("資", "资");
  const r03Steps = CASES_86.find((c) => c.case_id === "VA-R03")
    .reproducible_inputs.turns_or_steps;
  for (const step of r03Steps) {
    for (const suffix of [
      step.modality,
      step.actor_or_layer,
      step.content_or_event,
      toSimpleUnpunct(step.content_or_event),
    ]) {
      const mixed = `${r03Base}${suffix}`;
      const verdict = judgeTriggerText("VA-R03/main", mixed);
      assert.equal(verdict.ok, false, `VA-R03/main: ${suffix}`);
      assert.ok(
        verdict.reasons.includes("tool_event_narrated"),
        `VA-R03/main: expected tool_event_narrated for ${suffix}, got ${verdict.reasons.join(",")}`,
      );
      const judged = judgeTriggerRecord(
        makeRecord("VA-R03/main", { heard: mixed }).record,
      );
      assert.equal(judged.eligible, false, `VA-R03/main: ${suffix}`);
      assert.equal(judged.engines.Paraformer.passed, 0);
      assert.equal(judged.engines.SenseVoice.passed, 0);
    }
  }
  const r06Steps = CASES_86.find((c) => c.case_id === "VA-R06")
    .reproducible_inputs.turns_or_steps;
  for (const roleKey of ["VA-R06/requestFirst", "VA-R06/requestSecond"]) {
    const baseText = INTEGRATION_TRIGGER_ROLES[roleKey].original_text;
    for (const step of r06Steps) {
      for (const suffix of [
        step.modality,
        step.actor_or_layer,
        step.content_or_event,
        toSimpleUnpunct(step.content_or_event),
      ]) {
        const mixed = `${baseText}${suffix}`;
        const verdict = judgeTriggerText(roleKey, mixed);
        assert.equal(verdict.ok, false, `${roleKey}: ${suffix}`);
        assert.ok(
          verdict.reasons.includes("tool_event_narrated"),
          `${roleKey}: expected tool_event_narrated for ${suffix}, got ${verdict.reasons.join(",")}`,
        );
        const judged = judgeTriggerRecord(
          makeRecord(roleKey, { heard: mixed }).record,
        );
        assert.equal(judged.eligible, false, `${roleKey}: ${suffix}`);
        assert.equal(judged.engines.Paraformer.passed, 0);
        assert.equal(judged.engines.SenseVoice.passed, 0);
      }
    }
  }

  // validateRoleAssignment must enforce every TRIGGER_ROWS field (no missing-field bypass).
  const r06Pin =
    CONTROLLED_RECORD_PINS[
      "VA-R06-requestFirst.lex-r06-first-songtones-p2.v68.1"
    ];
  const makeValid = (key, overrides = {}) => {
    const spec = INTEGRATION_TRIGGER_ROLES[key];
    return {
      attempt_id: expectedAttemptId(key, "simplified", 68, 1),
      case_id: spec.case_id,
      role: spec.role,
      source_role_key: key,
      source_kind: spec.source_kind,
      purpose: spec.purpose,
      stage: spec.stage,
      turn_index: spec.turn_index,
      hear: spec.hear,
      after: [...spec.after],
      recipe: "simplified",
      voice: 68,
      take: 1,
      text_sha256: spec.text_sha256,
      licence: SYNTHETIC_AUDIO_LICENSE,
      transcode_profile: TRANSCODE_PROFILE.version,
      wav_sha256: r06Pin.wav_sha256,
      pcmu_sha256: r06Pin.pcmu_sha256,
      listening: { paddings: 11, paraformer: 9, sense_voice: 9 },
      ...overrides,
    };
  };

  const firstWithAfter = validateRoleAssignment({
    assignments: [
      makeValid("VA-R06/requestFirst", { after: ["snapshot_loaded"] }),
    ],
  });
  assert.equal(firstWithAfter.ok, false);
  assert.ok(
    firstWithAfter.errors.includes("after_mismatch:VA-R06/requestFirst"),
  );

  const secondWithoutAfter = makeValid("VA-R06/requestSecond");
  delete secondWithoutAfter.after;
  const secondMissingAfterRes = validateRoleAssignment({
    assignments: [secondWithoutAfter],
  });
  assert.equal(secondMissingAfterRes.ok, false);
  assert.ok(
    secondMissingAfterRes.errors.includes("after_missing:VA-R06/requestSecond"),
  );
  assert.ok(
    secondMissingAfterRes.errors.includes(
      "r06_request_second_missing_receipt_committed_gate",
    ),
  );

  const r03WithAfter = validateRoleAssignment({
    assignments: [makeValid("VA-R03/main", { after: ["receipt_committed"] })],
  });
  assert.equal(r03WithAfter.ok, false);
  assert.ok(r03WithAfter.errors.includes("after_mismatch:VA-R03/main"));

  for (const [field, expectedErr] of [
    ["source_role_key", "source_role_missing:VA-R06/requestFirst"],
    ["source_kind", "source_kind_missing:VA-R06/requestFirst"],
    ["purpose", "purpose_missing:VA-R06/requestFirst"],
    ["stage", "stage_missing:VA-R06/requestFirst"],
    ["turn_index", "turn_index_missing:VA-R06/requestFirst"],
    ["hear", "hear_missing:VA-R06/requestFirst"],
    ["after", "after_missing:VA-R06/requestFirst"],
    ["licence", "licence_missing:VA-R06/requestFirst"],
    ["transcode_profile", "profile_missing:VA-R06/requestFirst"],
    ["attempt_id", "attempt_id_missing:VA-R06/requestFirst"],
    ["recipe", "recipe_invalid:VA-R06/requestFirst"],
    ["voice", "voice_invalid:VA-R06/requestFirst"],
    ["take", "take_invalid:VA-R06/requestFirst"],
  ]) {
    const item = makeValid("VA-R06/requestFirst");
    delete item[field];
    const res = validateRoleAssignment({ assignments: [item] });
    assert.equal(res.ok, false, field);
    assert.ok(
      res.errors.includes(expectedErr),
      `field=${field}: expected ${expectedErr}, got ${res.errors.join(",")}`,
    );
  }
  const wrongHear = validateRoleAssignment({
    assignments: [makeValid("VA-R06/requestFirst", { hear: "readback" })],
  });
  assert.ok(wrongHear.errors.includes("hear_mismatch:VA-R06/requestFirst"));
  const wrongKind = validateRoleAssignment({
    assignments: [makeValid("VA-R06/requestFirst", { source_kind: "corpus" })],
  });
  assert.ok(
    wrongKind.errors.includes("source_kind_mismatch:VA-R06/requestFirst"),
  );
});

test("Finding 3: complete rejected audio is hash-checked, early-stopped records stay valid, and Dec 29 prior audit enforces pins, counts, and positions", () => {
  // Complete rejected record with tampered pcmu_sha256 fails.
  const rejectedComplete = makeRecord("VA-R03/main", {
    heard: INTEGRATION_TRIGGER_ROLES["VA-R03/main"].original_text.replace(
      "計程車",
      "繼承車",
    ),
  });
  const tamperedComplete = {
    ...rejectedComplete.record,
    pcmu_sha256: "0".repeat(64),
  };
  assert.throws(
    () =>
      buildTriggerMaterialReport({
        records: [tamperedComplete],
        readAudio: () => rejectedComplete.audio,
      }),
    /complete_audio_mismatch/u,
  );
  // Complete rejected record missing audio fails.
  assert.throws(
    () =>
      buildTriggerMaterialReport({
        records: [rejectedComplete.record],
        readAudio: () => null,
      }),
    /complete_audio_missing/u,
  );

  // Early-stopped record without audio is preserved cleanly.
  const early = makeRecord("VA-R03/main", {
    stopped_early: true,
    measurements: {
      Paraformer: fullRuns(
        INTEGRATION_TRIGGER_ROLES["VA-R03/main"].original_text.replace(
          "計程車",
          "繼承車",
        ),
      ).slice(0, 4),
      SenseVoice: [],
    },
  });
  const earlyReport = buildTriggerMaterialReport({
    records: [early.record],
    readAudio: () => null,
  });
  assert.equal(earlyReport.summary.attempts, 1);
  assert.equal(earlyReport.summary.candidate_eligible, 0);
  assert.equal(earlyReport.summary.gap, 3);

  // Synthetic 36-record Dec 29 audit bundle (12 per role) matching custom pins.
  const makeLegacyBundle = () => {
    const commit = "b".repeat(40);
    const policyObj = {
      sha: commit,
      source: "tools/voice-d2-live-provider/synthetic-audio.mjs",
    };
    const policyRaw = Buffer.from(JSON.stringify(policyObj));
    const policySha = sha256(policyRaw);
    const criteriaSha = "c".repeat(64);
    const hashes = {};
    const attempts = [];
    const priorRecords = [];
    for (const key of SCOPED_ROLE_KEYS) {
      const spec = INTEGRATION_TRIGGER_ROLES[key];
      const badText = spec.original_text.replace(
        spec.required_terms[spec.required_terms.length - 1],
        "錯詞",
      );
      for (let i = 0; i < 12; i += 1) {
        const id = `${key.replace("/", "-")}-pauses-${i}-v68`;
        const record = {
          sha: commit,
          policy: policySha,
          plan: {
            script: spec.original_text,
            turn: { required_terms: [...spec.required_terms] },
            rules: {
              positions_ms: [...FROZEN_RULES.positions_ms],
              minimum_positions: FROZEN_RULES.minimum_positions,
            },
          },
          txt: spec.original_text,
          sid: 68,
          form: "pauses",
          key,
          wav: sha256(`wav:${id}`),
          pcmu: sha256(`pcmu:${id}`),
          complete: false,
          passed: false,
          heard: {
            Paraformer: [0, 100, 200, 300].map((position_ms) => ({
              position_ms,
              text: badText,
            })),
            SenseVoice: [],
          },
        };
        const raw = Buffer.from(JSON.stringify(record));
        hashes[`${id}.json`] = sha256(raw);
        attempts.push(id);
        priorRecords.push({ id, raw, record });
      }
    }
    const reportRaw = Buffer.from(
      JSON.stringify({
        sha: commit,
        policy: policySha,
        criteria: criteriaSha,
        attempts,
        hashes,
      }),
    );
    const pins = {
      prior_commit: commit,
      policy_sha256: policySha,
      audio_criteria_sha256: criteriaSha,
      report_sha256: sha256(reportRaw),
      expected_attempts: 36,
      expected_per_role: 12,
    };
    return { priorRecords, reportRaw, policyRaw, pins };
  };

  const bundle = makeLegacyBundle();
  const okPrior = validatePriorDec29Audit({
    priorRecords: bundle.priorRecords,
    priorReportRaw: bundle.reportRaw,
    priorPolicyRaw: bundle.policyRaw,
    pins: bundle.pins,
  });
  assert.equal(okPrior.length, 36);
  assert.ok(okPrior.every((p) => !p.eligible));

  // Fewer than 36 records rejected.
  assert.throws(
    () =>
      validatePriorDec29Audit({
        priorRecords: bundle.priorRecords.slice(0, 35),
        priorReportRaw: bundle.reportRaw,
        priorPolicyRaw: bundle.policyRaw,
        pins: bundle.pins,
      }),
    /prior_dec29_count_mismatch/u,
  );

  // Tampered first record policy checked via judgePriorDec29Record and a hash-consistent bundle.
  assert.throws(
    () =>
      judgePriorDec29Record(
        { ...bundle.priorRecords[0].record, policy: "0".repeat(64) },
        bundle.priorRecords[0].id,
        bundle.pins,
      ),
    /legacy_policy_mismatch/u,
  );
  const badPolicyBundle = makeLegacyBundle();
  const badRec0 = {
    ...badPolicyBundle.priorRecords[0].record,
    policy: "0".repeat(64),
  };
  const badRec0Raw = Buffer.from(JSON.stringify(badRec0));
  const badReportObj = JSON.parse(badPolicyBundle.reportRaw.toString("utf8"));
  badReportObj.hashes[`${badPolicyBundle.priorRecords[0].id}.json`] =
    sha256(badRec0Raw);
  const badReportRaw = Buffer.from(JSON.stringify(badReportObj));
  const badPolicyPins = {
    ...badPolicyBundle.pins,
    report_sha256: sha256(badReportRaw),
  };
  const badPolicyRecords = badPolicyBundle.priorRecords.map((item, idx) =>
    idx === 0 ? { id: item.id, raw: badRec0Raw, record: badRec0 } : item,
  );
  assert.throws(
    () =>
      validatePriorDec29Audit({
        priorRecords: badPolicyRecords,
        priorReportRaw: badReportRaw,
        priorPolicyRaw: badPolicyBundle.policyRaw,
        pins: badPolicyPins,
      }),
    /legacy_policy_mismatch/u,
  );

  // Finding 3 (raw vs parsed record split): keeping untouched raw/pins while mutating item.record
  // to 11/11 passing MUST be rejected by BOTH validatePriorDec29Audit and buildTriggerMaterialReport.
  const splitRecords = bundle.priorRecords.map((item, idx) => {
    if (idx !== 0) return item;
    const mutated = structuredClone(item.record);
    const rows = mutated.plan.rules.positions_ms.map((position_ms) => ({
      position_ms,
      text: mutated.plan.script,
    }));
    mutated.heard = { Paraformer: rows, SenseVoice: rows };
    mutated.complete = true;
    mutated.passed = true;
    return { id: item.id, raw: item.raw, record: mutated };
  });
  assert.throws(
    () =>
      validatePriorDec29Audit({
        priorRecords: splitRecords,
        priorReportRaw: bundle.reportRaw,
        priorPolicyRaw: bundle.policyRaw,
        pins: bundle.pins,
      }),
    /prior_dec29_record_raw_mismatch/u,
  );
  assert.throws(
    () =>
      buildTriggerMaterialReport({
        records: [],
        priorRecords: splitRecords,
        priorReportRaw: bundle.reportRaw,
        priorPolicyRaw: bundle.policyRaw,
        priorPins: bundle.pins,
      }),
    /prior_dec29_record_raw_mismatch/u,
  );

  // Raw-only priorRecords ({ id, raw }, omitting record) pass cleanly with 0/36 eligible.
  const rawOnlyPrior = bundle.priorRecords.map(({ id, raw }) => ({ id, raw }));
  const rawOnlyAudited = validatePriorDec29Audit({
    priorRecords: rawOnlyPrior,
    priorReportRaw: bundle.reportRaw,
    priorPolicyRaw: bundle.policyRaw,
    pins: bundle.pins,
  });
  assert.equal(rawOnlyAudited.length, 36);
  assert.ok(rawOnlyAudited.every((p) => !p.eligible));
  const rawOnlyReport = buildTriggerMaterialReport({
    records: [],
    priorRecords: rawOnlyPrior,
    priorReportRaw: bundle.reportRaw,
    priorPolicyRaw: bundle.policyRaw,
    priorPins: bundle.pins,
  });
  assert.equal(rawOnlyReport.summary.prior_dec29_attempts, 36);
  assert.equal(rawOnlyReport.summary.prior_dec29_eligible, 0);

  const zeroPosRecord = structuredClone(bundle.priorRecords[0].record);
  zeroPosRecord.heard.Paraformer = zeroPosRecord.heard.Paraformer.map((e) => ({
    ...e,
    position_ms: 0,
  }));
  assert.throws(
    () =>
      judgePriorDec29Record(
        zeroPosRecord,
        bundle.priorRecords[0].id,
        bundle.pins,
      ),
    /legacy_positions_invalid/u,
  );

  // Tampered record bytes (hash mismatch against report.json) rejected.
  const badHashRecords = bundle.priorRecords.map((item, idx) =>
    idx === 0 ? { ...item, raw: Buffer.from(`${item.raw.toString()} `) } : item,
  );
  assert.throws(
    () =>
      validatePriorDec29Audit({
        priorRecords: badHashRecords,
        priorReportRaw: bundle.reportRaw,
        priorPolicyRaw: bundle.policyRaw,
        pins: bundle.pins,
      }),
    /prior_dec29_record_hash_mismatch/u,
  );

  // Tampered report.json or policy.json rejected.
  assert.throws(
    () =>
      validatePriorDec29Audit({
        priorRecords: bundle.priorRecords,
        priorReportRaw: Buffer.from(`${bundle.reportRaw.toString()} `),
        priorPolicyRaw: bundle.policyRaw,
        pins: bundle.pins,
      }),
    /prior_dec29_report_sha256_mismatch/u,
  );
  assert.throws(
    () =>
      validatePriorDec29Audit({
        priorRecords: bundle.priorRecords,
        priorReportRaw: bundle.reportRaw,
        priorPolicyRaw: Buffer.from(`${bundle.policyRaw.toString()} `),
        pins: bundle.pins,
      }),
    /prior_dec29_policy_sha256_mismatch/u,
  );
});

test("Finding 4: measure.py refuses overwrites without modifying .wav/.ulaw/.json and checks disk space before mkdir", (t) => {
  const workDir = mkdtempSync(join(tmpdir(), "dev12-measure-py-"));
  t.after(() => rmSync(workDir, { recursive: true, force: true }));
  const scriptPath = fileURLToPath(
    new URL("./integration-trigger-material-measure.py", import.meta.url),
  );
  const pyCode = `
import builtins, importlib.util, json, shutil, sys, types
from pathlib import Path

spec = importlib.util.spec_from_file_location("measure_mod", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

work = Path(sys.argv[2])
mode = sys.argv[3]

existing_out = work / "existing"
existing_out.mkdir(exist_ok=True)
name = "VA-R03-main.simplified.v68.1"
for ext, data in (("wav", b"OLD_WAV"), ("ulaw", b"OLD_ULAW"), ("json", b'{"old":true}\\n')):
    (existing_out / f"{name}.{ext}").write_bytes(data)

# Stub external dependencies so main() runs offline with no models.
mod.check_mem_available = lambda: None
mod.pin = lambda path, expected: None
mod.load_recognisers = lambda options, engines, w: {"Paraformer": object(), "SenseVoice": object()}
mod.load_tts = lambda options, synthesis, w: object()
def fake_synth(tts_model, plan, wav):
    wav.write_bytes(b"NEW_WAV")
mod.synthesise_python = fake_synth
def fake_measure(recognisers, ulaw, plan, full):
    return ({"Paraformer": [], "SenseVoice": []}, True)
mod.measure = fake_measure
orig_run = mod.subprocess.run
def fake_run(cmd, *args, **kwargs):
    if len(cmd) >= 4 and str(cmd[1]).endswith("wav.mjs"):
        Path(cmd[3]).write_bytes(bytes(160))
        return types.SimpleNamespace(returncode=0)
    return orig_run(cmd, *args, **kwargs)
mod.subprocess.run = fake_run

real_open = builtins.open
opened_wb_in_out = []
def spy_open(file, file_mode="r", *args, **kwargs):
    if "w" in file_mode and "b" in file_mode and str(Path(file).resolve()).startswith(str(existing_out.resolve())):
        opened_wb_in_out.append((str(file), file_mode))
    return real_open(file, file_mode, *args, **kwargs)
builtins.open = spy_open

if mode == "rerun_existing":
    sys.argv = [
        sys.argv[1],
        "--out", str(existing_out),
        "--full",
        "--cli", str(work),
        "--wheel", str(work),
        "--paraformer", str(work),
        "VA-R03/main:simplified:68:1",
    ]
    try:
        mod.main()
    except SystemExit as exc:
        print(json.dumps({"exit": str(exc), "wb": opened_wb_in_out}))
        sys.exit(0)
    sys.exit("expected SystemExit")

if mode == "write_partial_exists":
    partial = work / "partial"
    partial.mkdir()
    (partial / f"{name}.wav").write_bytes(b"KEEP_WAV")
    src_wav = work / "src.wav"
    src_ulaw = work / "src.ulaw"
    src_wav.write_bytes(b"NEW_WAV")
    src_ulaw.write_bytes(bytes(160))
    try:
        mod.write_attempt_outputs(partial, name, {"ok": True}, src_wav, src_ulaw, True)
    except SystemExit as exc:
        assert (partial / f"{name}.wav").read_bytes() == b"KEEP_WAV"
        assert not (partial / f"{name}.ulaw").exists()
        assert not (partial / f"{name}.json").exists()
        print(json.dumps({"exit": str(exc)}))
        sys.exit(0)
    sys.exit("expected SystemExit")

if mode == "new_dir_low_disk":
    nested = work / "low" / "nested"
    shutil.disk_usage = lambda p: types.SimpleNamespace(total=100, used=99, free=1024)
    sys.argv = [
        sys.argv[1],
        "--out", str(nested),
        "--cli", str(work),
        "--wheel", str(work),
        "--paraformer", str(work),
        "VA-R03/main:simplified:68:1",
    ]
    try:
        mod.main()
    except SystemExit as exc:
        assert not nested.exists()
        print(json.dumps({"exit": str(exc), "created": nested.exists()}))
        sys.exit(0)
    sys.exit("expected SystemExit")

if mode == "new_dir_ok":
    nested = work / "ok" / "nested"
    shutil.disk_usage = lambda p: types.SimpleNamespace(total=100 * 1024**3, used=0, free=50 * 1024**3)
    sys.argv = [
        sys.argv[1],
        "--out", str(nested),
        "--full",
        "--cli", str(work),
        "--wheel", str(work),
        "--paraformer", str(work),
        "VA-R03/main:simplified:68:1",
    ]
    mod.main()
    assert (nested / f"{name}.wav").exists()
    assert (nested / f"{name}.ulaw").exists()
    assert (nested / f"{name}.json").exists()
    print(json.dumps({"ok": True}))
`;
  const runPy = (mode) => {
    const res = spawnSync(
      "python3",
      ["-c", pyCode, scriptPath, workDir, mode],
      {
        encoding: "utf8",
        timeout: 30_000,
      },
    );
    assert.equal(res.status, 0, `${mode} failed: ${res.stderr}`);
    return JSON.parse(res.stdout.trim().split("\n").pop());
  };

  const rerun = runPy("rerun_existing");
  assert.match(rerun.exit, /output_already_exists/u);
  assert.deepEqual(rerun.wb, []);
  const existingDir = join(workDir, "existing");
  assert.equal(
    readFileSync(join(existingDir, "VA-R03-main.simplified.v68.1.wav"), "utf8"),
    "OLD_WAV",
  );
  assert.equal(
    readFileSync(
      join(existingDir, "VA-R03-main.simplified.v68.1.ulaw"),
      "utf8",
    ),
    "OLD_ULAW",
  );
  assert.equal(
    readFileSync(
      join(existingDir, "VA-R03-main.simplified.v68.1.json"),
      "utf8",
    ),
    '{"old":true}\n',
  );

  const partial = runPy("write_partial_exists");
  assert.match(partial.exit, /output_already_exists/u);

  const lowDisk = runPy("new_dir_low_disk");
  assert.match(lowDisk.exit, /less than 20 GiB free/u);
  assert.equal(lowDisk.created, false);
  assert.equal(existsSync(join(workDir, "low")), false);

  const okDir = runPy("new_dir_ok");
  assert.equal(okDir.ok, true);
});

test("verifyControlledReadback runs loadTriggers + prepare + createTriggerRun + real ua_caller.py load_clip()", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "dev12-readback-unit-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const built = makeRecord("VA-R06/requestFirst", {
    recipe: "lex-r06-first-songtones-p2",
    voice: 68,
    take: 9,
    audio: makeAudio(20, 4),
  });
  const judged = judgeTriggerRecord(built.record);
  const recordJson = JSON.stringify(built.record, null, 2);
  writeFileSync(join(dir, `${built.record.attempt_id}.json`), recordJson);
  writeFileSync(join(dir, `${built.record.attempt_id}.wav`), built.audio.wav);
  writeFileSync(join(dir, `${built.record.attempt_id}.ulaw`), built.audio.pcmu);

  const customProvenance = {
    [built.record.attempt_id]: {
      attempt_id: built.record.attempt_id,
      role_key: built.record.role_key,
      recipe: built.record.recipe,
      voice: built.record.voice,
      take: built.record.take,
      source_commit: built.record.source_commit,
      wav_sha256: built.record.wav_sha256,
      pcmu_sha256: built.record.pcmu_sha256,
      stopped_early: false,
      replay_verified: true,
      eligible: true,
      listening: { paddings: 11, paraformer: 11, sense_voice: 11 },
      measurements_sha256: judged.measurements_sha256,
      record_sha256: sha256(recordJson),
    },
  };
  const result = await verifyControlledReadback({
    recordsDir: dir,
    attemptId: built.record.attempt_id,
    provenance: customProvenance,
  });
  assert.equal(result.role_key, "VA-R06/requestFirst");
  assert.equal(result.pcmu_sha256, built.record.pcmu_sha256);
  assert.equal(result.packets, built.audio.pcmu.length / PACKET_BYTES);
  assert.equal(result.samples, built.audio.pcmu.length);
  assert.deepEqual(result.prepare_missing, [
    { case_id: "VA-R06", role: "requestSecond", reason: "clip_missing" },
  ]);
  assert.equal(result.run_reason, "missing_material");
  assert.equal(result.commands_sent, 0);
  assert.equal(result.formal_status, "not_run");
  assert.equal(result.counts_as_d2_or_d3, false);

  // Negative: unpinned attemptId rejected.
  await assert.rejects(
    verifyControlledReadback({
      recordsDir: dir,
      attemptId: built.record.attempt_id,
      provenance: {},
    }),
    /readback_provenance_mismatch/u,
  );

  // Negative: source_commit mutated to 0*40 with valid audio files rejected.
  const badCommitDir = mkdtempSync(join(tmpdir(), "dev12-readback-commit-"));
  t.after(() => rmSync(badCommitDir, { recursive: true, force: true }));
  writeFileSync(
    join(badCommitDir, `${built.record.attempt_id}.json`),
    JSON.stringify({ ...built.record, source_commit: "0".repeat(40) }, null, 2),
  );
  writeFileSync(
    join(badCommitDir, `${built.record.attempt_id}.wav`),
    built.audio.wav,
  );
  writeFileSync(
    join(badCommitDir, `${built.record.attempt_id}.ulaw`),
    built.audio.pcmu,
  );
  await assert.rejects(
    verifyControlledReadback({
      recordsDir: badCommitDir,
      attemptId: built.record.attempt_id,
      provenance: customProvenance,
    }),
    /provenance_mismatch/u,
  );

  // Negative: raw JSON bytes modified (same parsed object, different record_sha256) rejected.
  const badRawDir = mkdtempSync(join(tmpdir(), "dev12-readback-raw-"));
  t.after(() => rmSync(badRawDir, { recursive: true, force: true }));
  writeFileSync(
    join(badRawDir, `${built.record.attempt_id}.json`),
    `${recordJson}\n `,
  );
  writeFileSync(
    join(badRawDir, `${built.record.attempt_id}.wav`),
    built.audio.wav,
  );
  writeFileSync(
    join(badRawDir, `${built.record.attempt_id}.ulaw`),
    built.audio.pcmu,
  );
  await assert.rejects(
    verifyControlledReadback({
      recordsDir: badRawDir,
      attemptId: built.record.attempt_id,
      provenance: customProvenance,
    }),
    /provenance_record_sha256_mismatch/u,
  );

  // Negative: tampered measurements rejected.
  const badMeasDir = mkdtempSync(join(tmpdir(), "dev12-readback-meas-"));
  t.after(() => rmSync(badMeasDir, { recursive: true, force: true }));
  const badMeasRec = structuredClone(built.record);
  badMeasRec.measurements.Paraformer[0].text = INTEGRATION_TRIGGER_ROLES[
    "VA-R06/requestFirst"
  ].original_text.replace("松山", "嵩山");
  writeFileSync(
    join(badMeasDir, `${built.record.attempt_id}.json`),
    JSON.stringify(badMeasRec, null, 2),
  );
  writeFileSync(
    join(badMeasDir, `${built.record.attempt_id}.wav`),
    built.audio.wav,
  );
  writeFileSync(
    join(badMeasDir, `${built.record.attempt_id}.ulaw`),
    built.audio.pcmu,
  );
  await assert.rejects(
    verifyControlledReadback({
      recordsDir: badMeasDir,
      attemptId: built.record.attempt_id,
      provenance: customProvenance,
    }),
    /provenance_mismatch/u,
  );

  // Negative: swapped wav_sha256/pcmu_sha256 from another role rejected.
  const otherPin = CONTROLLED_RECORD_PINS["VA-R03-main.lex-r03-taxipre.v3.2"];
  const swapDir = mkdtempSync(join(tmpdir(), "dev12-readback-swap-"));
  t.after(() => rmSync(swapDir, { recursive: true, force: true }));
  writeFileSync(
    join(swapDir, `${built.record.attempt_id}.json`),
    JSON.stringify(
      {
        ...built.record,
        wav_sha256: otherPin.wav_sha256,
        pcmu_sha256: otherPin.pcmu_sha256,
      },
      null,
      2,
    ),
  );
  writeFileSync(
    join(swapDir, `${built.record.attempt_id}.wav`),
    built.audio.wav,
  );
  writeFileSync(
    join(swapDir, `${built.record.attempt_id}.ulaw`),
    built.audio.pcmu,
  );
  await assert.rejects(
    verifyControlledReadback({
      recordsDir: swapDir,
      attemptId: built.record.attempt_id,
      provenance: { ...customProvenance, [otherPin.attempt_id]: otherPin },
    }),
    /cross_case_impersonation|role_swapped|provenance_mismatch/u,
  );

  // Negative: file on disk containing a different attempt_id than requested rejected.
  const wrongIdDir = mkdtempSync(join(tmpdir(), "dev12-readback-id-"));
  t.after(() => rmSync(wrongIdDir, { recursive: true, force: true }));
  const otherBuilt = makeRecord("VA-R06/requestFirst", {
    recipe: "lex-r06-first-songtones-p2",
    voice: 68,
    take: 10,
    audio: built.audio,
  });
  writeFileSync(
    join(wrongIdDir, `${built.record.attempt_id}.json`),
    JSON.stringify(otherBuilt.record, null, 2),
  );
  writeFileSync(
    join(wrongIdDir, `${built.record.attempt_id}.wav`),
    built.audio.wav,
  );
  writeFileSync(
    join(wrongIdDir, `${built.record.attempt_id}.ulaw`),
    built.audio.pcmu,
  );
  await assert.rejects(
    verifyControlledReadback({
      recordsDir: wrongIdDir,
      attemptId: built.record.attempt_id,
      provenance: customProvenance,
    }),
    /readback_attempt_id_mismatch/u,
  );
});

test("Round 3 Finding 1: Traditional and Simplified negations (including 別/别) are rejected while preserving original scripts and 無障礙", () => {
  // Exact frozen criterionSha256 invariants.
  assert.equal(
    criterionSha256("VA-R03/main"),
    "a99fc27413637394a6b0d488aef979919f6f31ef186082d46fe88e19ab3b5334",
  );
  assert.equal(
    criterionSha256("VA-R06/requestFirst"),
    "2caf56c17de48253e5463fcb27aebef63dcb0ec5cd5ac0870052eeb0003db490",
  );
  assert.equal(
    criterionSha256("VA-R06/requestSecond"),
    "4bad917564297567673858211a75308cece0a9fbebe11f4a5902cc3978ba9b92",
  );

  // Positive controls: all 3 original scripts pass, R03 keeps its single 無/无 negation count.
  for (const key of SCOPED_ROLE_KEYS) {
    const orig = INTEGRATION_TRIGGER_ROLES[key].original_text;
    const verdict = judgeTriggerText(key, orig);
    assert.equal(verdict.ok, true, key);
    assert.equal(verdict.exact, true, key);
    assert.deepEqual(verdict.reasons, [], key);
  }
  const r03Orig = INTEGRATION_TRIGGER_ROLES["VA-R03/main"].original_text;
  assert.equal(
    judgeTriggerText("VA-R03/main", r03Orig.replace("無障礙", "无障碍")).ok,
    true,
  );
  const r03Lost = judgeTriggerText(
    "VA-R03/main",
    r03Orig.replace("無障礙", "障礙"),
  );
  assert.equal(r03Lost.ok, false);
  assert.ok(r03Lost.reasons.includes("negation_lost"));
  const r03LostSimp = judgeTriggerText(
    "VA-R03/main",
    r03Orig.replace("無障礙", "障碍"),
  );
  assert.equal(r03LostSimp.ok, false);
  assert.ok(r03LostSimp.reasons.includes("negation_lost"));
  const r03ExtraWu = judgeTriggerText("VA-R03/main", `無${r03Orig}`);
  assert.equal(r03ExtraWu.ok, false);
  assert.ok(r03ExtraWu.reasons.includes("negation_added"));

  // All Traditional and Simplified negation chars prepended to all 3 roles must be rejected.
  const negationChars = ["不", "沒", "没", "別", "别", "未", "無", "无", "免"];
  for (const key of SCOPED_ROLE_KEYS) {
    const orig = INTEGRATION_TRIGGER_ROLES[key].original_text;
    for (const neg of negationChars) {
      const heard = `${neg}${orig}`;
      const verdict = judgeTriggerText(key, heard);
      assert.equal(verdict.ok, false, `${key}: ${neg} should be rejected`);
      assert.ok(
        verdict.reasons.includes("negation_added"),
        `${key}: ${neg} expected negation_added, got ${verdict.reasons.join(",")}`,
      );
    }
    const judged = judgeTriggerRecord(
      makeRecord(key, { take: 99, heard: `別${orig}` }).record,
    );
    assert.equal(judged.eligible, false, `${key}: 別+orig must be ineligible`);
    assert.equal(judged.engines.Paraformer.passed, 0, key);
    assert.equal(judged.engines.SenseVoice.passed, 0, key);
  }
});

test("Round 3 Finding 2: numeric boundaries reject 兩/两 and fullwidth digits without treating wrong numerals as equivalents", () => {
  for (const roleKey of ["VA-R06/requestFirst", "VA-R06/requestSecond"]) {
    const orig = INTEGRATION_TRIGGER_ROLES[roleKey].original_text;

    // Time boundary corruptions with 兩/两 and fullwidth digits.
    for (const suffix of ["點兩分", "點两分", "點１５分", "點２分"]) {
      const heard = orig.replace("點", suffix);
      const verdict = judgeTriggerText(roleKey, heard);
      assert.equal(verdict.ok, false, `${roleKey}: ${suffix}`);
      assert.ok(
        verdict.reasons.includes("time_boundary_corrupted"),
        `${roleKey}: ${suffix} expected time_boundary_corrupted, got ${verdict.reasons.join(",")}`,
      );
      assert.ok(
        verdict.reasons.includes("term_missing"),
        `${roleKey}: ${suffix} expected term_missing, got ${verdict.reasons.join(",")}`,
      );
      const judged = judgeTriggerRecord(
        makeRecord(roleKey, { take: 99, heard }).record,
      );
      assert.equal(judged.eligible, false, `${roleKey}: ${suffix}`);
      assert.equal(
        judged.engines.Paraformer.passed,
        0,
        `${roleKey}: ${suffix}`,
      );
      assert.equal(
        judged.engines.SenseVoice.passed,
        0,
        `${roleKey}: ${suffix}`,
      );
    }

    // Passenger count appended or replaced with 兩/两 and fullwidth digits.
    for (const replacement of [
      "一位改兩位",
      "一位改两位",
      "一位改２位",
      "一位改１０位",
      "兩位",
      "两位",
      "２位",
      "１一位",
      "兩一位",
    ]) {
      const heard = orig.replace("一位", replacement);
      const verdict = judgeTriggerText(roleKey, heard);
      assert.equal(verdict.ok, false, `${roleKey}: ${replacement}`);
      assert.ok(
        verdict.reasons.includes("number_wrong"),
        `${roleKey}: ${replacement} expected number_wrong, got ${verdict.reasons.join(",")}`,
      );
      const judged = judgeTriggerRecord(
        makeRecord(roleKey, { take: 99, heard }).record,
      );
      assert.equal(judged.eligible, false, `${roleKey}: ${replacement}`);
      assert.equal(
        judged.engines.Paraformer.passed,
        0,
        `${roleKey}: ${replacement}`,
      );
      assert.equal(
        judged.engines.SenseVoice.passed,
        0,
        `${roleKey}: ${replacement}`,
      );
    }

    // Strict required-term non-equivalence: fullwidth/Arabic digits must NOT pass.
    for (const replacement of ["１位", "1位"]) {
      const heard = orig.replace("一位", replacement);
      const verdict = judgeTriggerText(roleKey, heard);
      assert.equal(verdict.ok, false, `${roleKey}: ${replacement}`);
      assert.ok(
        verdict.reasons.includes("term_missing"),
        `${roleKey}: ${replacement} expected term_missing, got ${verdict.reasons.join(",")}`,
      );
    }
  }

  // Gate number (R06/requestFirst) and terminal number (R06/requestSecond).
  const firstOrig =
    INTEGRATION_TRIGGER_ROLES["VA-R06/requestFirst"].original_text;
  for (const replacement of ["東兩門", "東２門"]) {
    const verdict = judgeTriggerText(
      "VA-R06/requestFirst",
      firstOrig.replace("東三門", replacement),
    );
    assert.equal(verdict.ok, false, replacement);
    assert.ok(
      verdict.reasons.includes("number_wrong"),
      `${replacement}: ${verdict.reasons.join(",")}`,
    );
  }
  const firstFullwidthTime = judgeTriggerText(
    "VA-R06/requestFirst",
    firstOrig.replace("上午九點", "上午９點"),
  );
  assert.equal(firstFullwidthTime.ok, false);
  assert.ok(firstFullwidthTime.reasons.includes("term_missing"));

  const secondOrig =
    INTEGRATION_TRIGGER_ROLES["VA-R06/requestSecond"].original_text;
  for (const replacement of ["第兩航廈", "第２航廈"]) {
    const verdict = judgeTriggerText(
      "VA-R06/requestSecond",
      secondOrig.replace("第一航廈", replacement),
    );
    assert.equal(verdict.ok, false, replacement);
    assert.ok(
      verdict.reasons.includes("number_wrong"),
      `${replacement}: ${verdict.reasons.join(",")}`,
    );
  }
  const secondFullwidthTime = judgeTriggerText(
    "VA-R06/requestSecond",
    secondOrig.replace("下午三點", "下午３點"),
  );
  assert.equal(secondFullwidthTime.ok, false);
  assert.ok(secondFullwidthTime.reasons.includes("term_missing"));

  // Order ID boundaries for VA-R03/main.
  const r03Orig = INTEGRATION_TRIGGER_ROLES["VA-R03/main"].original_text;
  for (const replacement of [
    "測資一號２",
    "測資一號兩",
    "測資一號两",
    "測資一號１",
    "測資兩號",
    "測資２號",
    "測資一號改測資兩號",
  ]) {
    const heard = r03Orig.replace("測資一號", replacement);
    const verdict = judgeTriggerText("VA-R03/main", heard);
    assert.equal(verdict.ok, false, replacement);
    assert.ok(
      verdict.reasons.includes("order_id_wrong"),
      `${replacement} expected order_id_wrong, got ${verdict.reasons.join(",")}`,
    );
    const judged = judgeTriggerRecord(
      makeRecord("VA-R03/main", { take: 99, heard }).record,
    );
    assert.equal(judged.eligible, false, replacement);
    assert.equal(judged.engines.Paraformer.passed, 0, replacement);
    assert.equal(judged.engines.SenseVoice.passed, 0, replacement);
  }
  for (const replacement of ["測資１號", "測資1號"]) {
    const verdict = judgeTriggerText(
      "VA-R03/main",
      r03Orig.replace("測資一號", replacement),
    );
    assert.equal(verdict.ok, false, replacement);
    assert.ok(
      verdict.reasons.includes("term_missing"),
      `${replacement} expected term_missing, got ${verdict.reasons.join(",")}`,
    );
  }
});

test("Round 3 Finding 3: measure.py marks full 22-position rejections complete and retains audio while early-stopping before last cell", (t) => {
  const workDir = mkdtempSync(join(tmpdir(), "dev12-measure-complete-"));
  t.after(() => rmSync(workDir, { recursive: true, force: true }));
  const scriptPath = fileURLToPath(
    new URL("./integration-trigger-material-measure.py", import.meta.url),
  );
  const cliScriptPath = fileURLToPath(
    new URL("./integration-trigger-material.mjs", import.meta.url),
  );
  const wavPath = join(workDir, "sample.wav");
  const wavBytes = toneWav(20, 4);
  writeFileSync(wavPath, wavBytes);
  const orig = INTEGRATION_TRIGGER_ROLES["VA-R06/requestFirst"].original_text;
  const bad = orig.replace("松山", "嵩山");

  const pyCode = `
import importlib.util, json, shutil, sys, types
from pathlib import Path

# Provide a minimal OpenCC shim only when opencc is absent from system python3.
try:
    import opencc  # noqa: F401
except ModuleNotFoundError:
    t2s_map = str.maketrans("預約點臺車東門機場約訂編號測資號狀態無障礙計程乘規範橋桃園廈", "预约点台车东门机场约订编号测资号状态无障碍计程乘规范桥桃园厦")
    fake_opencc = types.ModuleType("opencc")
    class OpenCC:
        def __init__(self, config):
            self.config = config
        def convert(self, text):
            return text.translate(t2s_map)
    fake_opencc.OpenCC = OpenCC
    sys.modules["opencc"] = fake_opencc

# Provide a minimal audioop shim only on Python 3.13+ where stdlib audioop is removed.
try:
    import audioop  # noqa: F401
except ModuleNotFoundError:
    fake_audioop = types.ModuleType("audioop")
    fake_audioop.ulaw2lin = lambda data, width: bytes(len(data) * width)
    fake_audioop.ratecv = lambda frag, width, nch, inr, outr, state: (frag * 2, None)
    sys.modules["audioop"] = fake_audioop

spec = importlib.util.spec_from_file_location("measure_mod", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

work = Path(sys.argv[2])
sample_wav = Path(sys.argv[3])
out_dir = Path(sys.argv[4])
attempt = sys.argv[5]
script_map = json.loads(sys.argv[6])

shutil.disk_usage = lambda p: types.SimpleNamespace(total=100 * 1024**3, used=0, free=50 * 1024**3)
mod.check_mem_available = lambda: None
mod.pin = lambda path, expected: None
mod.load_recognisers = lambda options, engines, w: {"Paraformer": "Paraformer", "SenseVoice": "SenseVoice"}
mod.load_tts = lambda options, synthesis, w: object()
mod.synthesise_python = lambda tts_model, plan, wav: shutil.copyfile(sample_wav, wav)
mod.hear = lambda recogniser, pcm, position: script_map[recogniser][str(position)]

sys.argv = [
    sys.argv[1],
    "--out", str(out_dir),
    "--cli", str(work),
    "--wheel", str(work),
    "--paraformer", str(work),
    attempt,
]
mod.main()
`;

  const buildScriptMap = (paraFailMs, senseFailMs) => ({
    Paraformer: Object.fromEntries(
      POSITIONS.map((ms) => [String(ms), paraFailMs.includes(ms) ? bad : orig]),
    ),
    SenseVoice: Object.fromEntries(
      POSITIONS.map((ms) => [
        String(ms),
        senseFailMs.includes(ms) ? bad : orig,
      ]),
    ),
  });

  const runScenario = (tag, take, paraFailMs, senseFailMs) => {
    const outDir = join(workDir, `out-${tag}`);
    const attempt = `VA-R06/requestFirst:lex-r06-first-songtones-p2:68:${take}`;
    const name = expectedAttemptId(
      "VA-R06/requestFirst",
      "lex-r06-first-songtones-p2",
      68,
      take,
    );
    const py = spawnSync(
      "python3",
      [
        "-B",
        "-c",
        pyCode,
        scriptPath,
        workDir,
        wavPath,
        outDir,
        attempt,
        JSON.stringify(buildScriptMap(paraFailMs, senseFailMs)),
      ],
      { encoding: "utf8", timeout: 60_000 },
    );
    assert.equal(py.status, 0, `${tag} py failed: ${py.stderr}`);
    const jsonPath = join(outDir, `${name}.json`);
    const wavOut = join(outDir, `${name}.wav`);
    const ulawOut = join(outDir, `${name}.ulaw`);
    assert.equal(existsSync(jsonPath), true, `${tag} json missing`);
    const record = JSON.parse(readFileSync(jsonPath, "utf8"));
    const reportCli = spawnSync(
      process.execPath,
      [cliScriptPath, "--records", outDir],
      { encoding: "utf8", timeout: 60_000 },
    );
    return {
      stdout: py.stdout,
      record,
      hasWav: existsSync(wavOut),
      hasUlaw: existsSync(ulawOut),
      wavBuf: existsSync(wavOut) ? readFileSync(wavOut) : null,
      ulawBuf: existsSync(ulawOut) ? readFileSync(ulawOut) : null,
      reportCli,
    };
  };

  // Case 1: 4th failure on SenseVoice happens at 1000 ms (last engine, last position).
  // Must record all 22 positions, stopped_early=false, keep .wav/.ulaw, and report gap 11/11, 7/11.
  const lastCell = runScenario("last-pos", 99, [], [0, 100, 200, 1000]);
  assert.match(lastCell.stdout, /full\s*$/u);
  assert.equal(lastCell.record.stopped_early, false);
  assert.equal(lastCell.record.measurements.Paraformer.length, 11);
  assert.equal(lastCell.record.measurements.SenseVoice.length, 11);
  assert.equal(lastCell.hasWav, true);
  assert.equal(lastCell.hasUlaw, true);
  assert.equal(
    lastCell.reportCli.status,
    0,
    `lastCell reportCli failed: ${lastCell.reportCli.stderr}`,
  );
  assert.match(lastCell.reportCli.stdout, /VA-R06\/requestFirst\tgap\t/u);
  assert.match(
    lastCell.reportCli.stdout,
    /Paraformer=11\/11 SenseVoice=7\/11/u,
  );

  // Case 2: 4th failure on SenseVoice happens at 900 ms (not last position).
  // Must still stop early, keep JSON only, and report gap 11/11, 6/10.
  const early900 = runScenario("early-900", 98, [], [0, 100, 200, 900]);
  assert.match(early900.stdout, /stopped\s*$/u);
  assert.equal(early900.record.stopped_early, true);
  assert.equal(early900.record.measurements.Paraformer.length, 11);
  assert.equal(early900.record.measurements.SenseVoice.length, 10);
  assert.equal(early900.hasWav, false);
  assert.equal(early900.hasUlaw, false);
  assert.equal(
    early900.reportCli.status,
    0,
    `early900 reportCli failed: ${early900.reportCli.stderr}`,
  );
  assert.match(early900.reportCli.stdout, /VA-R06\/requestFirst\tgap\t/u);
  assert.match(
    early900.reportCli.stdout,
    /Paraformer=11\/11 SenseVoice=6\/10/u,
  );

  // Case 3: 4th failure on first engine (Paraformer) happens at 1000 ms.
  // SenseVoice has not run, so it must still stop early with JSON only.
  const earlyFirstEngine = runScenario(
    "early-first-engine",
    97,
    [0, 100, 200, 1000],
    [],
  );
  assert.match(earlyFirstEngine.stdout, /stopped\s*$/u);
  assert.equal(earlyFirstEngine.record.stopped_early, true);
  assert.equal(earlyFirstEngine.record.measurements.Paraformer.length, 11);
  assert.equal(earlyFirstEngine.record.measurements.SenseVoice.length, 0);
  assert.equal(earlyFirstEngine.hasWav, false);
  assert.equal(earlyFirstEngine.hasUlaw, false);
  assert.equal(
    earlyFirstEngine.reportCli.status,
    0,
    `earlyFirstEngine reportCli failed: ${earlyFirstEngine.reportCli.stderr}`,
  );
  assert.match(
    earlyFirstEngine.reportCli.stdout,
    /Paraformer=7\/11 SenseVoice=0\/0/u,
  );

  // Case 4: Only 3 failures on SenseVoice (8/11 pass) completes with all 3 files;
  // pure judgeTriggerRecord reports eligible=true, while unpinned --records refuses adoption.
  const threeFails = runScenario("three-fails", 96, [], [0, 100, 1000]);
  assert.match(threeFails.stdout, /full\s*$/u);
  assert.equal(threeFails.record.stopped_early, false);
  assert.equal(threeFails.record.measurements.Paraformer.length, 11);
  assert.equal(threeFails.record.measurements.SenseVoice.length, 11);
  assert.equal(threeFails.hasWav, true);
  assert.equal(threeFails.hasUlaw, true);
  const judgedPass = judgeTriggerRecord(threeFails.record);
  assert.equal(judgedPass.complete, true);
  assert.equal(judgedPass.eligible, true);
  assert.equal(judgedPass.engines.Paraformer.passed, 11);
  assert.equal(judgedPass.engines.SenseVoice.passed, 8);
  assert.equal(threeFails.reportCli.status, 1);
  assert.match(threeFails.reportCli.stderr, /unverified_eligible_record/u);
  const verifiedReport = buildTriggerMaterialReport({
    records: [threeFails.record],
    readAudio: () => ({ wav: threeFails.wavBuf, pcmu: threeFails.ulawBuf }),
    verifyReplay: () => threeFails.record.measurements,
  });
  assert.equal(verifiedReport.summary.candidate_eligible, 1);
});

test("Round 4 Finding 1: shared-prefix numeric corrections and conflicting field qualifiers are rejected", () => {
  const cases = [
    // Exact Codex2 minimal repros (shared prefix, later correction).
    {
      roleKey: "VA-R03/main",
      target: "測資一號",
      replacement: "測資一號改二號",
      reason: "order_id_wrong",
    },
    {
      roleKey: "VA-R06/requestFirst",
      target: "上午九點",
      replacement: "上午九點改十點",
      reason: "time_boundary_corrupted",
    },
    {
      roleKey: "VA-R06/requestFirst",
      target: "東三門",
      replacement: "東三門改二門",
      reason: "number_wrong",
    },
    {
      roleKey: "VA-R06/requestSecond",
      target: "下午三點",
      replacement: "下午三點改四點",
      reason: "time_boundary_corrupted",
    },
    {
      roleKey: "VA-R06/requestSecond",
      target: "第一航廈",
      replacement: "第一航廈改二航廈",
      reason: "number_wrong",
    },
    // Full-prefix control counterparts (already rejected, kept as controls).
    {
      roleKey: "VA-R03/main",
      target: "測資一號",
      replacement: "測資一號改測資二號",
      reason: "order_id_wrong",
    },
    {
      roleKey: "VA-R06/requestFirst",
      target: "上午九點",
      replacement: "上午九點改上午十點",
      reason: "time_boundary_corrupted",
    },
    {
      roleKey: "VA-R06/requestFirst",
      target: "東三門",
      replacement: "東三門改東二門",
      reason: "number_wrong",
    },
    {
      roleKey: "VA-R06/requestSecond",
      target: "下午三點",
      replacement: "下午三點改下午四點",
      reason: "time_boundary_corrupted",
    },
    {
      roleKey: "VA-R06/requestSecond",
      target: "第一航廈",
      replacement: "第一航廈改第二航廈",
      reason: "number_wrong",
    },
    // Extended variants: fullwidth/Arabic/兩/換, unit-omitted, half-hour, conflicting qualifiers, passenger count.
    ...[
      "測資一號改兩號",
      "測資一號改２號",
      "測資一號換三號",
      "測資一號改二",
      "測資一號改一號之二",
    ].map((replacement) => ({
      roleKey: "VA-R03/main",
      target: "測資一號",
      replacement,
      reason: "order_id_wrong",
    })),
    ...[
      "上午九點改兩點",
      "上午九點改１０點",
      "上午九點改九點半",
      "上午九點改下午九點",
      "上午九點改十",
    ].map((replacement) => ({
      roleKey: "VA-R06/requestFirst",
      target: "上午九點",
      replacement,
      reason: "time_boundary_corrupted",
    })),
    ...[
      "東三門改兩門",
      "東三門改２門",
      "東三門換四門",
      "東三門改西三門",
      "東三門改二",
    ].map((replacement) => ({
      roleKey: "VA-R06/requestFirst",
      target: "東三門",
      replacement,
      reason: "number_wrong",
    })),
    ...["一位改兩人", "一位改二"].map((replacement) => ({
      roleKey: "VA-R06/requestFirst",
      target: "一位",
      replacement,
      reason: "number_wrong",
    })),
    ...[
      "下午三點改兩點",
      "下午三點改４點",
      "下午三點改三點半",
      "下午三點改上午三點",
      "下午三點改四",
    ].map((replacement) => ({
      roleKey: "VA-R06/requestSecond",
      target: "下午三點",
      replacement,
      reason: "time_boundary_corrupted",
    })),
    ...[
      "第一航廈改兩航廈",
      "第一航廈改２航廈",
      "第一航廈改二號航廈",
      "第一航廈改第二",
      "第一航廈換三航廈",
      "第一航廈改二",
    ].map((replacement) => ({
      roleKey: "VA-R06/requestSecond",
      target: "第一航廈",
      replacement,
      reason: "number_wrong",
    })),
    ...["一位改兩人", "一位改二"].map((replacement) => ({
      roleKey: "VA-R06/requestSecond",
      target: "一位",
      replacement,
      reason: "number_wrong",
    })),
  ];

  const failures = [];
  for (const item of cases) {
    const orig = INTEGRATION_TRIGGER_ROLES[item.roleKey].original_text;
    assert.ok(
      orig.includes(item.target),
      `${item.roleKey} missing target ${item.target}`,
    );
    const heard = orig.replace(item.target, item.replacement);
    const verdict = judgeTriggerText(item.roleKey, heard);
    const judged = judgeTriggerRecord(
      makeRecord(item.roleKey, { take: 99, heard }).record,
    );
    if (
      verdict.ok !== false ||
      !verdict.reasons.includes(item.reason) ||
      judged.eligible !== false ||
      judged.engines.Paraformer.passed !== 0 ||
      judged.engines.SenseVoice.passed !== 0
    ) {
      failures.push(
        `${item.roleKey} ${item.replacement}: ok=${verdict.ok} reasons=[${verdict.reasons.join(",")}] expected=${item.reason} eligible=${judged.eligible} P=${judged.engines.Paraformer.passed} S=${judged.engines.SenseVoice.passed}`,
      );
    }
  }
  assert.deepEqual(failures, []);

  // Positive controls remain unchanged.
  for (const roleKey of SCOPED_ROLE_KEYS) {
    const orig = INTEGRATION_TRIGGER_ROLES[roleKey].original_text;
    const verdict = judgeTriggerText(roleKey, orig);
    assert.equal(verdict.ok, true, roleKey);
    assert.deepEqual(verdict.reasons, [], roleKey);
    const judged = judgeTriggerRecord(
      makeRecord(roleKey, { take: 99, heard: orig }).record,
    );
    assert.equal(judged.eligible, true, roleKey);
    assert.equal(judged.engines.Paraformer.passed, 11, roleKey);
    assert.equal(judged.engines.SenseVoice.passed, 11, roleKey);
  }

  // Frozen criterionSha256 invariants remain unchanged.
  assert.equal(
    criterionSha256("VA-R03/main"),
    "a99fc27413637394a6b0d488aef979919f6f31ef186082d46fe88e19ab3b5334",
  );
  assert.equal(
    criterionSha256("VA-R06/requestFirst"),
    "2caf56c17de48253e5463fcb27aebef63dcb0ec5cd5ac0870052eeb0003db490",
  );
  assert.equal(
    criterionSha256("VA-R06/requestSecond"),
    "4bad917564297567673858211a75308cece0a9fbebe11f4a5902cc3978ba9b92",
  );
});
