import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { buildCaseMap, loadCaseMap } from "./case-map.mjs";

const fixtureBytes = readFileSync(
  new URL(
    "../../../fixtures/voice-customer-service/cases-86.json",
    import.meta.url,
  ),
);
const fixture = JSON.parse(fixtureBytes.toString("utf8"));
const { acceptance_case_owners: owners } = JSON.parse(
  readFileSync(
    new URL(
      "../../../../docs/03-runbooks/target-voice-customer-service-task-manifest.json",
      import.meta.url,
    ),
    "utf8",
  ),
);

const map = loadCaseMap();
const byId = new Map(map.cases.map((row) => [row.case_id, row]));
const d2Level = "D2_formal_composition_live_provider";
const carrierLevel = "D3_live_telephony_pstn";
const humanAudioLevel = "D3_human_audio_stratified";
const pilotLevel = "D4_pilot_cutover";

test("the production loader preserves all canonical identities and obligations", () => {
  assert.equal(
    map.fixture.sha256,
    createHash("sha256").update(fixtureBytes).digest("hex"),
  );
  assert.equal(byId.size, fixture.governance.total_cases);
  assert.equal(map.cases.length, 86);
  assert.deepEqual(map.coverage.group_counts, fixture.summary.group_counts);
  const counts = {};
  for (const source of fixture.cases) {
    const row = byId.get(source.case_id);
    assert.equal(row.group, source.group, row.case_id);
    counts[row.group] = (counts[row.group] ?? 0) + 1;
    assert.equal(
      row.full_acceptance_owner,
      source.full_acceptance_owner,
      row.case_id,
    );
    assert.equal(row.full_acceptance_owner, owners[row.case_id], row.case_id);
    assert.deepEqual(
      row.critical_evidence_keys,
      source.critical_evidence_keys,
      row.case_id,
    );
    assert.deepEqual(
      row.required_evidence_levels,
      source.required_evidence_levels,
      row.case_id,
    );
    assert.deepEqual(
      row.required_environment,
      source.required_environment,
      row.case_id,
    );
    assert.equal(row.harness_status, "not_run", row.case_id);
    for (const key of [
      "title",
      "reproducible_inputs",
      "expected_effects",
      "negative_cases",
      "initial_status",
    ]) {
      assert.equal(Object.hasOwn(row, key), false, `${row.case_id}:${key}`);
    }
  }
  assert.deepEqual(counts, fixture.summary.group_counts);
  assert.deepEqual(map.coverage.evidence_level_counts, {
    D1_contract_unit: 78,
    D1_real_db: 55,
    [d2Level]: 77,
    [carrierLevel]: 67,
    [humanAudioLevel]: 16,
    [pilotLevel]: 2,
  });
});

test("initializing a map preserves a pre-existing recorded status and is repeatable", () => {
  const input = structuredClone(fixture);
  input.cases[0].initial_status = "passed";
  const before = structuredClone(input);
  const first = buildCaseMap(input, owners);
  assert.deepEqual(first, buildCaseMap(input, owners));
  assert.equal(first.cases[0].harness_status, "not_run");
  first.cases[0].critical_evidence_keys.pop();
  first.smoke[0].checks.pop();
  assert.deepEqual(
    buildCaseMap(input, owners).cases[0].critical_evidence_keys,
    before.cases[0].critical_evidence_keys,
  );
  assert.deepEqual(buildCaseMap(input, owners).smoke[0], map.smoke[0]);
  assert.deepEqual(input, before);
});

test("77 D2 routes and nine exceptions preserve overlapping D1, D3 and D4 requirements", () => {
  assert.equal(map.cases.filter((row) => row.prerequisites.d2).length, 77);
  assert.deepEqual(
    map.cases
      .filter((row) => !row.prerequisites.d2)
      .map((row) => row.case_id)
      .sort(),
    [
      "VA-A03",
      "VA-A06",
      "VA-A07",
      "VA-A08",
      "VA-M05",
      "VA-R02",
      "VA-R04",
      "VA-R07",
      "VA-R08",
    ],
  );
  assert.deepEqual(byId.get("VA-A03").unverified_approvals, {
    d1: [],
    d2: [],
    d3: [],
    d4: [],
  });
  assert.equal(byId.get("VA-R04").prerequisites.d1_real_db, true);
  assert.equal(
    byId.get("VA-A06").required_environment.database,
    "hosted_postgres_postgis_with_seed_legacy_data",
  );
  assert.equal(byId.get("VA-M05").prerequisites.d3_carrier_pstn, true);
  assert.equal(
    byId.get("VA-M05").prerequisites.d3_human_audio.holdout_partition,
    "final_holdout",
  );
  for (const id of ["VA-A07", "VA-A08"]) {
    const row = byId.get(id);
    assert.equal(row.prerequisites.d4_pilot_cutover, true);
    assert.deepEqual(row.required_evidence_levels, [pilotLevel]);
    assert.ok(row.unverified_approvals.d4.includes("pilot_cutover"));
  }
  const overlap = byId.get("VA-B01");
  assert.equal(overlap.prerequisites.d1_real_db, true);
  assert.ok(overlap.prerequisites.d2);
  assert.equal(overlap.prerequisites.d3_carrier_pstn, true);
  assert.ok(overlap.unverified_approvals.d3.includes("carrier_pstn"));
  assert.ok(!overlap.unverified_approvals.d2.includes("carrier_pstn"));
  const language = byId.get("VA-M06");
  assert.ok(language.prerequisites.d2);
  assert.equal(
    language.prerequisites.d3_human_audio.evaluation,
    "native_taiwanese_output_blind_review",
  );
  assert.ok(
    language.unverified_approvals.d3.includes("consented_human_holdout"),
  );
  assert.ok(
    !language.unverified_approvals.d2.includes("consented_human_holdout"),
  );
  for (const id of [
    "VA-C07",
    "VA-G08",
    "VA-G11",
    "VA-R01",
    "VA-R03",
    "VA-A02",
  ]) {
    assert.ok(byId.get(id).prerequisites.d2, id);
    assert.equal(byId.get(id).prerequisites.d3_carrier_pstn, false, id);
  }
  assert.equal(map.d2_profile.carrier_pstn_required, false);
});

test("D2 profiles retain audio references, protocol, Geo, and isolated side-effect gates", () => {
  assert.deepEqual(map.d2_profile.rtp, {
    codec: "PCMU",
    clock_hz: 8000,
    channels: 1,
    packetization_ms: 20,
  });
  const booking = byId.get("VA-B01");
  assert.deepEqual(booking.prerequisites.d2.audio_input, {
    utterance_refs: ["utt_b01_01", "utt_b01_02"],
    needs_scenario_audio_trigger: false,
  });
  assert.ok(booking.prerequisites.sandboxes.includes("isolated_dispatch_pool"));
  const stream = byId.get("VA-R01");
  assert.deepEqual(stream.prerequisites.d2.audio_input, {
    utterance_refs: [],
    needs_scenario_audio_trigger: true,
  });
  assert.deepEqual(stream.prerequisites.d2.provider_protocol_features, [
    "tool_arguments_delta",
    "tool_arguments_done",
  ]);
  assert.ok(
    stream.unverified_approvals.d2.includes("arguments_delta_provider_profile"),
  );
  for (const id of ["VA-G04", "VA-G08", "VA-G11"]) {
    assert.ok(
      byId.get(id).unverified_approvals.d2.includes("live_geo_and_site_data"),
    );
  }
  assert.ok(
    byId.get("VA-H08").prerequisites.sandboxes.includes("isolated_agent_sip"),
  );
  assert.ok(
    byId
      .get("VA-H10")
      .prerequisites.sandboxes.includes("callback_test_channel"),
  );
  assert.ok(
    byId.get("VA-H10").prerequisites.sandboxes.includes("otp_sms_test_channel"),
  );
  assert.ok(
    byId.get("VA-B10").prerequisites.sandboxes.includes("psp_refund_sandbox"),
  );
  assert.ok(
    !byId.get("VA-B09").prerequisites.sandboxes.includes("psp_refund_sandbox"),
  );
  assert.ok(
    !byId
      .get("VA-S02")
      .prerequisites.sandboxes.includes("otp_sms_test_channel"),
  );
  for (const row of map.cases) {
    for (const gap of Object.values(row.unverified_approvals).flat()) {
      assert.ok(map.approval_requirements[gap], `${row.case_id}:${gap}`);
    }
  }
});

test("F1 isolates dispatch for confirmed bookings while keeping preview and rejected paths free of the gate", () => {
  for (const id of ["VA-B06", "VA-L02", "VA-C04", "VA-C06", "VA-C07"]) {
    const { prerequisites, unverified_approvals } = byId.get(id);
    assert.ok(prerequisites.d2, id);
    assert.ok(!prerequisites.sandboxes.includes("isolated_dispatch_pool"), id);
    assert.ok(!unverified_approvals.d2.includes("isolated_dispatch_pool"), id);
  }
  const missing = [
    "VA-B01",
    "VA-C05",
    "VA-C08",
    "VA-C10",
    "VA-M08",
    "VA-G09",
    "VA-R05",
  ].filter((id) => {
    const { prerequisites, unverified_approvals } = byId.get(id);
    return (
      !prerequisites.d2 ||
      !prerequisites.sandboxes.includes("isolated_dispatch_pool") ||
      !unverified_approvals.d2.includes("isolated_dispatch_pool")
    );
  });
  assert.deepEqual(missing, [], "missing the D2 dispatch gate");
});

test("F1 isolates the D1 booking outbox for replay, timeout, and crash recovery", () => {
  const outbox = "isolated_dispatch_outbox_only";
  const ids = ["VA-R02", "VA-R04", "VA-R07"];
  for (const id of ids) {
    const { prerequisites, required_evidence_levels, unverified_approvals } =
      byId.get(id);
    assert.deepEqual(
      required_evidence_levels,
      ["D1_contract_unit", "D1_real_db"],
      id,
    );
    assert.equal(prerequisites.d2, null, id);
    assert.deepEqual(unverified_approvals.d2, [], id);
  }
  assert.deepEqual(
    ids.filter((id) => !byId.get(id).prerequisites.d1_dispatch_outbox),
    [],
    "missing the D1 booking outbox boundary",
  );
  for (const id of ids) {
    const { prerequisites, unverified_approvals } = byId.get(id);
    assert.deepEqual(
      prerequisites.d1_dispatch_outbox,
      {
        database: "dedicated_migrated_postgresql_postgis",
        execution: "direct_voice_command_runner",
        disabled_consumers: [
          "request_dispatch",
          "notify_booking_result",
          "publish_booking_audit",
        ],
        cleanup: "remove_run_scoped_booking_and_outbox_before_consumers_resume",
      },
      id,
    );
    assert.ok(prerequisites.sandboxes.includes(outbox), id);
    assert.ok(unverified_approvals.d1.includes(outbox), id);
    assert.ok(!unverified_approvals.d1.includes("isolated_dispatch_pool"), id);
  }
  for (const id of ["VA-R08", "VA-A03"]) {
    const { prerequisites, unverified_approvals } = byId.get(id);
    assert.equal(prerequisites.d1_dispatch_outbox, null, id);
    assert.ok(!prerequisites.sandboxes.includes(outbox), id);
    assert.ok(!unverified_approvals.d1.includes(outbox), id);
  }
});

test("F1 requires dispatch isolation on overlapping D1 real DB paths", () => {
  const dispatch = "isolated_dispatch_pool";
  for (const id of ["VA-B01", "VA-B04", "VA-C05", "VA-R09"]) {
    const { prerequisites, unverified_approvals } = byId.get(id);
    assert.equal(prerequisites.d1_real_db, true, id);
    assert.ok(unverified_approvals.d1.includes(dispatch), id);
    assert.ok(unverified_approvals.d2.includes(dispatch), id);
    assert.equal(prerequisites.d1_dispatch_outbox, null, id);
  }
  for (const id of ["VA-B06", "VA-C04", "VA-R06"]) {
    const { prerequisites, unverified_approvals } = byId.get(id);
    assert.equal(prerequisites.d1_real_db, true, id);
    assert.ok(!unverified_approvals.d1.includes(dispatch), id);
  }
});

test("F1 requires the dispatch pool on D3 booking paths and preserves non-committing holdout cases", () => {
  const dispatch = "isolated_dispatch_pool";
  const cohort = byId.get("VA-M05");
  assert.equal(cohort.prerequisites.d2, null);
  assert.deepEqual(cohort.unverified_approvals.d2, []);
  for (const id of ["VA-M05", "VA-B01"]) {
    const { prerequisites, unverified_approvals } = byId.get(id);
    assert.equal(prerequisites.d3_carrier_pstn, true, id);
    assert.ok(prerequisites.sandboxes.includes(dispatch), id);
    assert.ok(unverified_approvals.d3.includes(dispatch), id);
  }
  assert.equal(
    cohort.prerequisites.d3_human_audio.holdout_partition,
    "final_holdout",
  );
  for (const id of ["VA-M03", "VA-G05", "VA-G07", "VA-G10"]) {
    const { prerequisites, unverified_approvals } = byId.get(id);
    assert.ok(prerequisites.d3_human_audio, id);
    assert.ok(!prerequisites.sandboxes.includes(dispatch), id);
    assert.ok(!unverified_approvals.d3.includes(dispatch), id);
  }
});

test("F1 smoke 9 gates a separate D2 post-commit timeout variant without changing VA-R04", () => {
  const fault = map.smoke[8];
  assert.deepEqual(fault.d2_case_ids, ["VA-R06"]);
  assert.deepEqual(fault.d1_support_case_ids, ["VA-R04"]);
  assert.deepEqual(fault.d2_variants, [
    {
      id: "d2_api_timeout_fault_variant",
      reference_case_id: "VA-R04",
      harness_status: "not_run",
      profile: map.d2_profile.evidence_class,
      audio_input: { utterance_refs: [], needs_scenario_audio_trigger: true },
      unverified_approvals: [
        "isolated_hosted_runner",
        "audio_provenance",
        "live_provider_budget",
        "isolated_dispatch_pool",
      ],
    },
  ]);
  assert.equal(byId.get("VA-R04").prerequisites.d2, null);
  assert.deepEqual(byId.get("VA-R04").unverified_approvals.d2, []);
  assert.ok(
    !byId
      .get("VA-R06")
      .unverified_approvals.d2.includes("isolated_dispatch_pool"),
  );
  assert.ok(
    map.smoke.every(
      (step) => step.order === 9 || step.d2_variants.length === 0,
    ),
  );
});

test("F2 requires D2 approval for semantic and independent reviewers", () => {
  assert.ok(
    byId
      .get("VA-C05")
      .unverified_approvals.d2.includes("independent_evaluators"),
  );
  assert.ok(
    !byId
      .get("VA-A02")
      .unverified_approvals.d2.includes("independent_evaluators"),
  );
  assert.deepEqual(byId.get("VA-A03").unverified_approvals.d2, []);

  const reviewers = {
    "VA-A01": "independent_architecture_reviewer",
    "VA-A04": "independent_integration_reviewer",
    "VA-A05": "independent_architecture_reviewer",
  };
  const missing = Object.entries(reviewers).filter(([id, reviewer]) => {
    const { prerequisites, required_environment, unverified_approvals } =
      byId.get(id);
    assert.equal(required_environment.human_evaluator, reviewer, id);
    return (
      !prerequisites.d2 ||
      !unverified_approvals.d2.includes("independent_evaluators")
    );
  });
  assert.deepEqual(missing, [], "missing the D2 independent reviewer gate");
});

test("F3 preserves the canonical acoustic dimensions and phone codec on D3 human audio prerequisites", () => {
  const cohort = byId.get("VA-M05");
  assert.deepEqual(cohort.required_evidence_levels, [
    carrierLevel,
    humanAudioLevel,
  ]);
  assert.equal(cohort.prerequisites.d2, null);
  assert.equal(cohort.prerequisites.d3_carrier_pstn, true);
  assert.equal(
    cohort.prerequisites.d3_human_audio.holdout_partition,
    "final_holdout",
  );
  const humanAudioCases = new Map(
    fixture.cases
      .filter((row) => row.required_evidence_levels.includes(humanAudioLevel))
      .map((row) => [row.case_id, row.stratification.acoustic_dimensions]),
  );
  assert.equal(humanAudioCases.size, 16);
  assert.deepEqual(
    cohort.prerequisites.d3_human_audio.acoustic_dimensions,
    humanAudioCases.get(cohort.case_id),
    cohort.case_id,
  );
  for (const [id, acousticDimensions] of humanAudioCases) {
    assert.deepEqual(
      byId.get(id).prerequisites.d3_human_audio.acoustic_dimensions,
      acousticDimensions,
      id,
    );
  }
  assert.equal(byId.get("VA-B01").prerequisites.d3_human_audio, null);
});

test("F4 gates D2 and D3 policy refunds on the PSP sandbox", () => {
  const psp = "psp_refund_sandbox";
  for (const level of ["d2", "d3"]) {
    assert.ok(
      byId.get("VA-B10").unverified_approvals[level].includes(psp),
      level,
    );
    assert.ok(
      !byId.get("VA-B09").unverified_approvals[level].includes(psp),
      level,
    );
  }
});

test("F4 gates D2 and D3 callback and identity verification on their own test channels", () => {
  const callback = "callback_test_channel";
  const otp = "otp_sms_test_channel";
  for (const level of ["d2", "d3"]) {
    for (const id of ["VA-H10", "VA-H11"]) {
      assert.ok(
        byId.get(id).unverified_approvals[level].includes(callback),
        `${id} ${level}`,
      );
    }
    for (const id of ["VA-H10", "VA-S01", "VA-S05"]) {
      assert.ok(
        byId.get(id).unverified_approvals[level].includes(otp),
        `${id} ${level}`,
      );
    }
    assert.ok(
      !byId.get("VA-H01").unverified_approvals[level].includes(callback),
      level,
    );
    for (const id of ["VA-H11", "VA-S02"]) {
      assert.ok(
        !byId.get(id).unverified_approvals[level].includes(otp),
        `${id} ${level}`,
      );
    }
  }
});

test("F4 gates each applicable D3 Geo run on the approved sandbox and site data", () => {
  const geo = "live_geo_and_site_data";
  assert.ok(byId.get("VA-G09").unverified_approvals.d2.includes(geo));
  assert.ok(byId.get("VA-G09").unverified_approvals.d3.includes(geo));
  assert.ok(!byId.get("VA-B06").unverified_approvals.d3.includes(geo));
  assert.ok(byId.get("VA-G08").unverified_approvals.d2.includes(geo));
  assert.deepEqual(byId.get("VA-G08").unverified_approvals.d3, []);
  for (const row of fixture.cases) {
    const needsGeo =
      row.required_evidence_levels.includes(carrierLevel) &&
      row.required_environment.geo_provider === "real_geo_provider_sandbox";
    assert.equal(
      byId.get(row.case_id).unverified_approvals.d3.includes(geo),
      needsGeo,
      row.case_id,
    );
  }
});

test("F4 lists live execution and applicable scenario approvals in D3 itself", () => {
  for (const row of map.cases) {
    const { d2, d3 } = row.unverified_approvals;
    if (!row.required_evidence_levels.includes(carrierLevel)) {
      assert.deepEqual(d3, [], row.case_id);
      continue;
    }
    const required = new Set([
      "carrier_pstn",
      "isolated_hosted_runner",
      "audio_provenance",
      "live_provider_budget",
      ...d2,
    ]);
    assert.deepEqual(
      [...required].filter((gate) => !d3.includes(gate)),
      [],
      row.case_id,
    );
    assert.equal(new Set(d3).size, d3.length, row.case_id);
  }

  const holdout = byId.get("VA-M05").unverified_approvals;
  assert.deepEqual(holdout.d2, []);
  for (const gate of [
    "isolated_dispatch_pool",
    "consented_human_holdout",
    "independent_evaluators",
  ]) {
    assert.ok(holdout.d3.includes(gate), gate);
  }
  const agent = byId.get("VA-H08").unverified_approvals.d3;
  assert.ok(agent.includes("isolated_agent_sip"));
  assert.ok(agent.includes("independent_evaluators"));
});

test("ten ordered smoke stages reference only eligible cases and keep D1 assistance distinct", () => {
  assert.deepEqual(
    map.smoke.map(({ order }) => order),
    [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
  );
  assert.deepEqual(
    map.smoke.map(({ id }) => id),
    [
      "sip_basic",
      "booking_happy_path",
      "dispatch_readback",
      "barge_in",
      "ambiguous_location",
      "mixed_language",
      "handoff",
      "hangup_recovery",
      "provider_api_fault",
      "reservation_change_cancel",
    ],
  );
  assert.deepEqual(map.smoke[0].d2_case_ids, []);
  assert.deepEqual(byId.get("VA-B01").smoke_orders, [2, 3]);
  assert.deepEqual(map.smoke[8].d1_support_case_ids, ["VA-R04"]);
  assert.deepEqual(byId.get("VA-R04").smoke_orders, [9]);
  assert.deepEqual(byId.get("VA-M05").smoke_orders, []);
  for (const step of map.smoke) {
    assert.equal(step.harness_status, "not_run");
    for (const id of step.d2_case_ids) {
      assert.ok(byId.get(id).prerequisites.d2, id);
      assert.ok(byId.get(id).smoke_orders.includes(step.order), id);
    }
    for (const id of step.d1_support_case_ids) {
      assert.equal(byId.get(id).prerequisites.d2, null, id);
      assert.equal(byId.get(id).prerequisites.d1_real_db, true, id);
    }
  }
});

/** @type {Array<[name: string, mutate: (input: typeof fixture) => void, error: RegExp]>} */
const mutations = [
  ["missing case", (input) => input.cases.pop(), /expected_86_cases/],
  [
    "duplicate ID",
    (input) => {
      input.cases[1].case_id = "VA-L01";
    },
    /duplicate_case_id:VA-L01/,
  ],
  [
    "noncanonical ID",
    (input) => {
      input.cases[0].case_id = "VA-L10";
    },
    /invalid_case_id:row_1/,
  ],
  [
    "wrong group",
    (input) => {
      input.cases[0].group = "VA-H";
    },
    /invalid_group:VA-L01/,
  ],
  [
    "owner reassignment",
    (input) => {
      input.cases[0].full_acceptance_owner = "VCS-TELEPHONY-001";
    },
    /canonical_owner_mismatch:VA-L01/,
  ],
  [
    "empty evidence keys",
    (input) => {
      input.cases[0].critical_evidence_keys = [];
    },
    /invalid_critical_evidence_keys:VA-L01/,
  ],
  [
    "repeated evidence key",
    (input) => {
      input.cases[0].critical_evidence_keys.push("candidate_version");
    },
    /invalid_critical_evidence_keys:VA-L01/,
  ],
  [
    "unknown evidence level",
    (input) => {
      input.cases[0].required_evidence_levels.push("D2_mock");
    },
    /invalid_evidence_levels:VA-L01/,
  ],
  [
    "D2 population drift",
    (input) => {
      input.cases[0].required_evidence_levels =
        input.cases[0].required_evidence_levels.filter(
          (level) => level !== d2Level,
        );
      input.cases
        .find((row) => row.case_id === "VA-M05")
        .required_evidence_levels.push(d2Level);
    },
    /canonical_layer_mismatch:VA-L01/,
  ],
  [
    "D4 promoted into D2",
    (input) => {
      input.cases
        .find((row) => row.case_id === "VA-A07")
        .required_evidence_levels.push(d2Level);
    },
    /canonical_layer_mismatch:VA-A07/,
  ],
  [
    "stratified lane without its carrier obligation",
    (input) => {
      const row = input.cases.find((item) => item.case_id === "VA-M06");
      row.required_evidence_levels = row.required_evidence_levels.filter(
        (level) => level !== carrierLevel,
      );
    },
    /canonical_layer_mismatch:VA-M06/,
  ],
  [
    "unknown Geo requirement",
    (input) => {
      input.cases[0].required_environment.geo_provider =
        "unrecognized_geo_policy";
    },
    /invalid_required_environment:VA-L01/,
  ],
  [
    "missing D3 human audio telephony codec",
    (input) => {
      const row = input.cases.find((item) => item.case_id === "VA-M05");
      delete row.stratification.acoustic_dimensions.telephony_codec;
    },
    /invalid_human_audio_stratification:VA-M05/,
  ],
  [
    "invalid audio reference",
    (input) => {
      input.cases[0].reproducible_inputs.turns_or_steps.find(
        (step) => step.source_utterance_ref,
      ).source_utterance_ref = "../private.wav";
    },
    /invalid_utterance_refs:VA-L01/,
  ],
];

for (const [name, mutate, error] of mutations) {
  test(`rejects ${name}`, () => {
    const input = structuredClone(fixture);
    mutate(input);
    assert.throws(() => buildCaseMap(input, owners), error);
  });
}
