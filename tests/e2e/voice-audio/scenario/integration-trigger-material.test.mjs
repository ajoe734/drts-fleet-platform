import assert from "node:assert/strict";
import {
  cpSync,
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
  judgePriorDec29Record,
  judgeTriggerRecord,
  judgeTriggerText,
  validateRoleAssignment,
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
  const described = describeTriggerAttempt(roleKey, recipe, voice);
  const audio =
    overrides.audio ?? makeAudio(10 + (serial % 40), 2 + (serial % 11));
  const heard = overrides.heard ?? spec.original_text;
  const paraText = typeof heard === "string" ? heard : heard.Paraformer;
  const senseText = typeof heard === "string" ? heard : heard.SenseVoice;
  const record = {
    attempt_id: `${roleKey.replace("/", "-")}.${recipe}.v${voice}.${serial}`,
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
    take: 1,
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
    const res = judgePriorDec29Record(
      {
        key,
        form: "pauses",
        sid: 68,
        wav: "1".repeat(64),
        pcmu: "2".repeat(64),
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
  const makeEntry = (key, extra = {}) => {
    const spec = INTEGRATION_TRIGGER_ROLES[key];
    const audio = makeAudio(12 + audios.size * 3, 2 + audios.size);
    const id = `${key}:${audios.size}`;
    audios.set(id, audio);
    return {
      id,
      case_id: spec.case_id,
      role: spec.role,
      source_role_key: key,
      purpose: spec.purpose,
      stage: spec.stage,
      turn_index: spec.turn_index,
      after: [...spec.after],
      text_sha256: spec.text_sha256,
      licence: SYNTHETIC_AUDIO_LICENSE,
      transcode_profile: TRANSCODE_PROFILE.version,
      wav_sha256: sha256(audio.wav),
      pcmu_sha256: sha256(audio.pcmu),
      listening: { paddings: 11, paraformer: 11, sense_voice: 11 },
      ...extra,
    };
  };
  const r03 = makeEntry("VA-R03/main");
  const r06First = makeEntry("VA-R06/requestFirst");
  const r06Second = makeEntry("VA-R06/requestSecond");
  const readAudio = (item) => audios.get(item.id);

  // Valid set passes.
  assert.deepEqual(
    validateRoleAssignment({
      assignments: [r03, r06First, r06Second],
      readAudio,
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
  });
  assert.equal(inverted.ok, false);
  assert.ok(inverted.errors.includes("r06_turn_order_inverted"));

  // Missing receipt_committed gate on R06/requestSecond refused.
  const missingGate = validateRoleAssignment({
    assignments: [r06First, { ...r06Second, after: [] }],
    readAudio,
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
        id: r06First.id,
        wav_sha256: r06First.wav_sha256,
        pcmu_sha256: r06First.pcmu_sha256,
      },
    ],
    readAudio,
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
  });
  assert.equal(corpusBorrowed.ok, false);
  assert.ok(
    corpusBorrowed.errors.some((e) => e.startsWith("reserved_audio_reused:")),
  );

  // Tampered WAV hash and truncated PCMU refused.
  const tampered = validateRoleAssignment({
    assignments: [{ ...r03, wav_sha256: "f".repeat(64) }],
    readAudio,
  });
  assert.equal(tampered.ok, false);
  assert.ok(tampered.errors.some((e) => e.startsWith("wav_hash_mismatch:")));

  // Single-item R06/requestSecond missing after gate refused.
  const singleMissingGate = validateRoleAssignment({
    assignments: [{ ...r06Second, after: [] }],
    readAudio,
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
  const report = buildTriggerMaterialReport({
    records: [r03.record, r06First.record, r06Second.record],
    readAudio: ({ attempt_id }) => audioById.get(attempt_id),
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

  // Missing audio for an eligible candidate fails.
  assert.throws(
    () =>
      buildTriggerMaterialReport({
        records: [r03.record],
        readAudio: () => null,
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
  const r06First = {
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
