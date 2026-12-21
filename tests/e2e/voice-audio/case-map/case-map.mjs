import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { linkCorpusPlan, readCorpusPlan } from "./corpus-plan.mjs";

const CORPUS_PLAN = readCorpusPlan();
const FIXTURE_PATH = "tests/fixtures/voice-customer-service/cases-86.json";
const OWNER_MANIFEST_PATH =
  "docs/03-runbooks/target-voice-customer-service-task-manifest.json";

const GROUP_COUNTS = {
  "VA-L": 9,
  "VA-B": 12,
  "VA-C": 12,
  "VA-H": 12,
  "VA-M": 8,
  "VA-G": 11,
  "VA-R": 9,
  "VA-A": 8,
  "VA-S": 5,
};

const D1_CONTRACT = "D1_contract_unit";
const D1_DB = "D1_real_db";
const D2_LIVE = "D2_formal_composition_live_provider";
const D3_CARRIER = "D3_live_telephony_pstn";
const D3_HUMAN_AUDIO = "D3_human_audio_stratified";
const D4_PILOT = "D4_pilot_cutover";
const EVIDENCE_LEVELS = new Set([
  D1_CONTRACT,
  D1_DB,
  D2_LIVE,
  D3_CARRIER,
  D3_HUMAN_AUDIO,
  D4_PILOT,
]);

const NON_D2_CASES = {
  "VA-R02": [D1_CONTRACT, D1_DB],
  "VA-R04": [D1_CONTRACT, D1_DB],
  "VA-R07": [D1_CONTRACT, D1_DB],
  "VA-R08": [D1_CONTRACT, D1_DB],
  "VA-A03": [D1_CONTRACT],
  "VA-A06": [D1_DB],
  "VA-M05": [D3_CARRIER, D3_HUMAN_AUDIO],
  "VA-A07": [D4_PILOT],
  "VA-A08": [D4_PILOT],
};

const ENVIRONMENT_KEYS = [
  "database",
  "native_voice_provider",
  "telephony_pbx",
  "geo_provider",
  "psp_payment",
  "human_evaluator",
  "vm_allowed_only_for",
];

const HUMAN_AUDIO_ACOUSTIC_KEYS = [
  "age_band",
  "accent_or_idiom",
  "speech_rate",
  "noise_profile",
  "telephony_codec",
];

const D2_PROFILE = {
  evidence_class: "D2_sip_audio_live_provider",
  input: "licensed_synthetic_wav_or_approved_consented_wav",
  rtp: { codec: "PCMU", clock_hz: 8000, channels: 1, packetization_ms: 20 },
  transcoding_evidence: [
    "source_and_target_format",
    "command_and_version",
    "input_and_output_sha256",
  ],
  sip: "isolated_sip_ua_asterisk_ari_bridge_external_media",
  capture: "separate_caller_and_assistant_rtp_wav",
  worker: "formal_main_composition",
  provider: "live_openai_realtime_or_gemini_live",
  database: "formal_api_and_migrated_postgresql_postgis",
  carrier_pstn_required: false,
  dispatch_supply_when_needed: "isolated_test_drivers_and_vehicles",
};

const DISPATCH_POOL = "isolated_dispatch_pool";
const DISPATCH_OUTBOX_ONLY = "isolated_dispatch_outbox_only";
const LIVE_EXECUTION_APPROVALS = [
  "isolated_hosted_runner",
  "audio_provenance",
  "live_provider_budget",
];
const D1_DISPATCH_OUTBOX = {
  database: "dedicated_migrated_postgresql_postgis",
  execution: "direct_voice_command_runner",
  disabled_consumers: [
    "request_dispatch",
    "notify_booking_result",
    "publish_booking_audit",
  ],
  cleanup: "remove_run_scoped_booking_and_outbox_before_consumers_resume",
};

const APPROVAL_REQUIREMENTS = {
  isolated_hosted_runner:
    "核准 runner、隔離環境、候選 SHA、窗口、IAM、網路、隔離資料與清理",
  audio_provenance:
    "核准音訊來源、license、hash、轉碼與資料使用範圍；外部 TTS 另核用途與費用",
  live_provider_budget:
    "核准 live provider、模型／協定、專案、區域、額度及整次成本上限",
  arguments_delta_provider_profile:
    "確認獲准的 live provider profile 與正式觀測接線能收集 arguments delta 及 done",
  live_geo_and_site_data:
    "核准 Geo sandbox／額度與可追溯的路側、入口、停靠及接送資格資料",
  independent_evaluators: "確認適用評審、評分 rubric 及證據取得方式",
  isolated_agent_sip:
    "確認隔離 SIP agent simulator／席位及雙向媒體證據的核准範圍",
  [DISPATCH_POOL]:
    "實際建單、派遣或消費派遣 outbox 的子案，須核准隔離測試司機／車輛與派遣、通知及清理範圍",
  [DISPATCH_OUTBOX_ONLY]:
    "核准 D1 專用遷移後 DB 與直接 command runner，確認派遣、通知、稽核發布消費者停用，並在恢復消費前清理該 run 的建單與 outbox",
  psp_refund_sandbox: "核准隔離 PSP 退款 sandbox、收據及資料範圍",
  otp_sms_test_channel: "核准 OTP/SMS sandbox 或可驗證隔離渠道與 allowlist",
  callback_test_channel: "核准回撥測試地址、隔離遞送／收據與 allowlist",
  carrier_pstn:
    "依原電信流程確認 carrier 書面 handoff、trunk/DID、窗口、錄音政策及席位",
  consented_human_holdout:
    "取得逐段同意、合法分層 holdout 與受控儲存，安排獨立雙盲評審",
  pilot_cutover: "依原發布流程核准試點環境、參與者、窗口、切換、回復與營運簽認",
};

// Scenario sandbox overlays. The fixture describes PSP and original service
// environments, while some dependencies are only explicit in the case steps.
const AGENT_SIP_CASES = new Set([
  "VA-H02",
  "VA-H05",
  "VA-H06",
  "VA-H07",
  "VA-H08",
  "VA-H09",
  "VA-H11",
  "VA-H12",
]);
// Include confirmed bookings and other scenarios that exercise dispatch supply.
// A proposal or confirmation tool alone can also occur on non-committing paths.
const DISPATCH_CASES = new Set([
  "VA-L01",
  "VA-L04",
  "VA-L06",
  "VA-L09",
  "VA-B01",
  "VA-B02",
  "VA-B03",
  "VA-B04",
  "VA-B05",
  "VA-B11",
  "VA-C02",
  "VA-C03",
  "VA-C05",
  "VA-C08",
  "VA-C09",
  "VA-C10",
  "VA-C11",
  "VA-C12",
  "VA-M01",
  "VA-M02",
  "VA-M05",
  "VA-M07",
  "VA-M08",
  "VA-G09",
  "VA-R05",
  "VA-R09",
]);
// These DBQA cases execute booking commands directly in a dedicated DB.
const D1_OUTBOX_CASES = new Set(["VA-R02", "VA-R04", "VA-R07"]);
const OTP_CASES = new Set(["VA-H10", "VA-S01", "VA-S05"]);
const CALLBACK_CASES = new Set(["VA-H10", "VA-H11"]);

// Acceptance §4. SIP basic is a standalone transport smoke. The API-timeout
// readback uses the original D1-only R04 as support for a separate D2 variant.
const SMOKE_PLAN = [
  {
    id: "sip_basic",
    d2_case_ids: [],
    checks: [
      "sip_audio_round_trip",
      "non_mutating_tool_loop",
      "clean_teardown",
    ],
  },
  {
    id: "booking_happy_path",
    d2_case_ids: ["VA-B01"],
    checks: ["geo_booking", "readback_and_confirmation", "booking_receipt"],
  },
  {
    id: "dispatch_readback",
    d2_case_ids: ["VA-B01"],
    checks: [
      "same_booking_receipt_as_step_2",
      "dispatch_job_and_driver_task_or_offer",
    ],
  },
  {
    id: "barge_in",
    d2_case_ids: ["VA-C04"],
    checks: ["interrupt_playout", "invalidate_old_proposal", "no_old_booking"],
  },
  {
    id: "ambiguous_location",
    d2_case_ids: ["VA-G01", "VA-G04", "VA-G05"],
    checks: ["geo_clarification", "verified_pickup_or_entrance"],
  },
  {
    id: "mixed_language",
    d2_case_ids: ["VA-M01", "VA-M02"],
    checks: ["synthetic_code_switching", "same_session_across_turns"],
  },
  {
    id: "handoff",
    d2_case_ids: ["VA-H01", "VA-H04", "VA-H08"],
    checks: [
      "handoff_wait",
      "agent_sip_answer_and_media_ack",
      "owner_and_lease",
      "clean_teardown",
    ],
  },
  {
    id: "hangup_recovery",
    d2_case_ids: ["VA-R09"],
    checks: ["sip_bye_after_acceptance", "replay_original_receipt"],
  },
  {
    id: "provider_api_fault",
    d2_case_ids: ["VA-R06"],
    d1_support_case_ids: ["VA-R04"],
    d2_variants: [
      {
        id: "d2_api_timeout_fault_variant",
        reference_case_id: "VA-R04",
        harness_status: "not_run",
        profile: D2_PROFILE.evidence_class,
        audio_input: { utterance_refs: [], needs_scenario_audio_trigger: true },
        unverified_approvals: [...LIVE_EXECUTION_APPROVALS, DISPATCH_POOL],
      },
    ],
    checks: [
      "live_provider_disconnect_and_recovery",
      "d2_api_timeout_fault_variant",
      "no_duplicate_side_effect",
    ],
  },
  {
    id: "reservation_change_cancel",
    d2_case_ids: ["VA-B02", "VA-B03", "VA-B04"],
    checks: [
      "scheduled_time",
      "change_and_cancel_fee_version_confirmation",
      "db_notification_and_dispatch_readback",
    ],
  },
];

const TOKEN = /^[a-z][a-z0-9_]*$/;

function requireValue(condition, message) {
  if (!condition) throw new Error(message);
}

function validateSource(fixture, owners) {
  requireValue(
    Array.isArray(fixture?.cases) && fixture.cases.length === 86,
    "expected_86_cases",
  );
  const expectedIds = new Map();
  for (const [group, count] of Object.entries(GROUP_COUNTS)) {
    for (let number = 1; number <= count; number++) {
      expectedIds.set(`${group}${String(number).padStart(2, "0")}`, group);
    }
  }

  requireValue(
    owners && Object.keys(owners).length === 86,
    "expected_86_canonical_owners",
  );
  const seen = new Set();
  let d2Count = 0;
  for (const [index, row] of fixture.cases.entries()) {
    const id = row?.case_id;
    requireValue(expectedIds.has(id), `invalid_case_id:row_${index + 1}`);
    requireValue(!seen.has(id), `duplicate_case_id:${id}`);
    seen.add(id);
    requireValue(row.group === expectedIds.get(id), `invalid_group:${id}`);
    requireValue(
      Object.hasOwn(owners, id) &&
        typeof row.full_acceptance_owner === "string" &&
        /^VCS-[A-Z]+-001$/.test(row.full_acceptance_owner) &&
        row.full_acceptance_owner === owners[id],
      `canonical_owner_mismatch:${id}`,
    );

    const keys = row.critical_evidence_keys;
    requireValue(
      Array.isArray(keys) &&
        keys.includes("candidate_version") &&
        keys.every((key) => typeof key === "string" && TOKEN.test(key)) &&
        new Set(keys).size === keys.length,
      `invalid_critical_evidence_keys:${id}`,
    );
    const levels = row.required_evidence_levels;
    requireValue(
      Array.isArray(levels) &&
        levels.length > 0 &&
        new Set(levels).size === levels.length &&
        levels.every((level) => EVIDENCE_LEVELS.has(level)),
      `invalid_evidence_levels:${id}`,
    );
    const exception = NON_D2_CASES[id];
    requireValue(
      exception
        ? levels.length === exception.length &&
            exception.every((level) => levels.includes(level))
        : levels.includes(D2_LIVE) &&
            !levels.includes(D4_PILOT) &&
            (!levels.includes(D3_HUMAN_AUDIO) || levels.includes(D3_CARRIER)),
      `canonical_layer_mismatch:${id}`,
    );
    if (levels.includes(D2_LIVE)) d2Count++;

    const env = row.required_environment;
    requireValue(
      env &&
        ENVIRONMENT_KEYS.every(
          (key) =>
            typeof env[key] === "string" &&
            /^[A-Za-z][A-Za-z0-9_]*$/.test(env[key]),
        ) &&
        ["real_geo_provider_sandbox", "not_required"].includes(
          env.geo_provider,
        ) &&
        [
          "sandbox_or_authorized_psp_with_documented_boundary",
          "not_required",
        ].includes(env.psp_payment),
      `invalid_required_environment:${id}`,
    );
    if (levels.includes(D3_HUMAN_AUDIO)) {
      const strata = row.stratification;
      const acoustic = strata?.acoustic_dimensions;
      requireValue(
        [
          strata?.language_stratum,
          strata?.holdout_partition,
          ...HUMAN_AUDIO_ACOUSTIC_KEYS.map((key) => acoustic?.[key]),
        ].every((value) => typeof value === "string" && TOKEN.test(value)),
        `invalid_human_audio_stratification:${id}`,
      );
    }
  }
  requireValue(d2Count === 77, "expected_77_original_d2_cases");
}

function audioInput(row) {
  const id = row.case_id;
  const steps = row.reproducible_inputs?.turns_or_steps;
  requireValue(Array.isArray(steps), `invalid_turns_or_steps:${id}`);
  const utteranceRefs = steps
    .filter((step) => step?.source_utterance_ref !== undefined)
    .map((step) => step.source_utterance_ref);
  requireValue(
    utteranceRefs.every(
      (ref) => typeof ref === "string" && /^utt_[a-z0-9_]+$/.test(ref),
    ) && new Set(utteranceRefs).size === utteranceRefs.length,
    `invalid_utterance_refs:${id}`,
  );
  return {
    utterance_refs: utteranceRefs,
    needs_scenario_audio_trigger: utteranceRefs.length === 0,
  };
}

function mapCase(row, smoke) {
  const id = row.case_id;
  const levels = row.required_evidence_levels;
  const env = row.required_environment;
  const hasD2 = levels.includes(D2_LIVE);
  const carrier = levels.includes(D3_CARRIER);
  const humanAudio = levels.includes(D3_HUMAN_AUDIO);
  const pilot = levels.includes(D4_PILOT);
  const geo = env.geo_provider === "real_geo_provider_sandbox";
  const realDb = levels.includes(D1_DB);
  const dispatch = DISPATCH_CASES.has(id);
  const d1OutboxOnly = realDb && D1_OUTBOX_CASES.has(id);
  const sharedSandboxes = [];
  if (env.psp_payment !== "not_required")
    sharedSandboxes.push("psp_refund_sandbox");
  if (OTP_CASES.has(id)) sharedSandboxes.push("otp_sms_test_channel");
  if (CALLBACK_CASES.has(id)) sharedSandboxes.push("callback_test_channel");

  const d1Sandboxes = realDb ? [...sharedSandboxes] : [];
  if (d1OutboxOnly) d1Sandboxes.push(DISPATCH_OUTBOX_ONLY);
  else if (realDb && dispatch) d1Sandboxes.push(DISPATCH_POOL);
  const liveSandboxes = [];
  if (AGENT_SIP_CASES.has(id)) liveSandboxes.push("isolated_agent_sip");
  if (dispatch) liveSandboxes.push(DISPATCH_POOL);
  liveSandboxes.push(...sharedSandboxes);
  const sandboxes = [
    ...new Set([
      ...(hasD2 || carrier ? liveSandboxes : sharedSandboxes),
      ...d1Sandboxes,
    ]),
  ];

  const liveScenarioApprovals = [...liveSandboxes];
  if (geo) liveScenarioApprovals.push("live_geo_and_site_data");
  const needsIndependentEvaluator = /^(required|independent)_/.test(
    env.human_evaluator,
  );

  const d2Gaps = hasD2
    ? [...LIVE_EXECUTION_APPROVALS, ...liveScenarioApprovals]
    : [];
  if (id === "VA-R01") d2Gaps.push("arguments_delta_provider_profile");
  if (hasD2 && needsIndependentEvaluator) {
    d2Gaps.push("independent_evaluators");
  }

  const d3Gaps = carrier
    ? ["carrier_pstn", ...LIVE_EXECUTION_APPROVALS, ...liveScenarioApprovals]
    : [];
  if (humanAudio) d3Gaps.push("consented_human_holdout");
  if (humanAudio || (carrier && needsIndependentEvaluator)) {
    d3Gaps.push("independent_evaluators");
  }

  return {
    case_id: id,
    group: row.group,
    full_acceptance_owner: row.full_acceptance_owner,
    critical_evidence_keys: [...row.critical_evidence_keys],
    required_evidence_levels: [...levels],
    required_environment: Object.fromEntries(
      ENVIRONMENT_KEYS.map((key) => [key, env[key]]),
    ),
    harness_status: "not_run",
    prerequisites: {
      d1_real_db: realDb,
      d1_dispatch_outbox: d1OutboxOnly
        ? structuredClone(D1_DISPATCH_OUTBOX)
        : null,
      d2: hasD2
        ? {
            profile: D2_PROFILE.evidence_class,
            audio_input: audioInput(row),
            provider_protocol_features:
              id === "VA-R01"
                ? ["tool_arguments_delta", "tool_arguments_done"]
                : [],
          }
        : null,
      geo: geo ? "real_geo_sandbox_and_traceable_site_data" : null,
      sandboxes,
      d3_carrier_pstn: carrier,
      d3_human_audio: humanAudio
        ? {
            language_stratum: row.stratification.language_stratum,
            holdout_partition: row.stratification.holdout_partition,
            acoustic_dimensions: Object.fromEntries(
              HUMAN_AUDIO_ACOUSTIC_KEYS.map((key) => [
                key,
                row.stratification.acoustic_dimensions[key],
              ]),
            ),
            evaluation:
              id === "VA-M06"
                ? "native_taiwanese_output_blind_review"
                : "independent_blind_evaluation",
          }
        : null,
      d4_pilot_cutover: pilot,
    },
    unverified_approvals: {
      d1: realDb ? ["isolated_hosted_runner", ...d1Sandboxes] : [],
      d2: d2Gaps,
      d3: d3Gaps,
      d4: pilot ? ["pilot_cutover", "live_provider_budget"] : [],
    },
    smoke_orders: smoke
      .filter(
        (step) =>
          step.d2_case_ids.includes(id) ||
          step.d1_support_case_ids.includes(id),
      )
      .map((step) => step.order),
  };
}

export function buildCaseMap(fixture, acceptanceOwners, plan = CORPUS_PLAN) {
  validateSource(fixture, acceptanceOwners);
  const smoke = SMOKE_PLAN.map((step, index) => ({
    order: index + 1,
    harness_status: "not_run",
    d2_variants: [],
    ...structuredClone(step),
    d1_support_case_ids: [...(step.d1_support_case_ids ?? [])],
  }));
  const cases = fixture.cases.map((row) => mapCase(row, smoke));
  linkCorpusPlan(plan, cases, D2_PROFILE);
  const levelCounts = {};
  for (const { required_evidence_levels } of cases) {
    for (const level of required_evidence_levels) {
      levelCounts[level] = (levelCounts[level] ?? 0) + 1;
    }
  }
  return {
    schema_version: 1,
    coverage: {
      total_cases: cases.length,
      group_counts: { ...GROUP_COUNTS },
      evidence_level_counts: levelCounts,
    },
    d2_profile: structuredClone(D2_PROFILE),
    approval_requirements: { ...APPROVAL_REQUIREMENTS },
    smoke,
    cases,
  };
}

export function loadCaseMap() {
  const source = readFileSync(
    new URL(`../../../../${FIXTURE_PATH}`, import.meta.url),
  );
  const manifest = JSON.parse(
    readFileSync(
      new URL(`../../../../${OWNER_MANIFEST_PATH}`, import.meta.url),
      "utf8",
    ),
  );
  return {
    ...buildCaseMap(
      JSON.parse(source.toString("utf8")),
      manifest.acceptance_case_owners,
    ),
    fixture: {
      path: FIXTURE_PATH,
      sha256: createHash("sha256").update(source).digest("hex"),
    },
  };
}
