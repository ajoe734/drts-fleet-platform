import { readFileSync } from "node:fs";

export function readCorpusPlan() {
  return JSON.parse(
    readFileSync(
      new URL(
        "../../../fixtures/voice-customer-service/stratified-corpus-plan.json",
        import.meta.url,
      ),
      "utf8",
    ),
  );
}

function check(condition, code) {
  if (!condition) throw new Error(code);
}

function checkPolicy(plan, profile) {
  const { synthetic, human_holdout: human, transport } = plan.evidence_policy;
  check(
    Array.isArray(synthetic.sources) &&
      synthetic.sources.length === 2 &&
      synthetic.sources.includes("synthetic_text_script") &&
      synthetic.sources.includes("synthetic_tts") &&
      synthetic.purpose === "technical_path_only" &&
      Array.isArray(synthetic.semantic_fields) &&
      synthetic.semantic_fields.length === 0 &&
      human.source_type === "human_consented" &&
      human.partition === "final_holdout" &&
      Array.isArray(human.requires) &&
      [
        "current_consent",
        "license",
        "deidentification",
        "controlled_audio_sha256",
        "independent_blind_review",
      ].every((key) => human.requires.includes(key)) &&
      plan.human_annotation_and_adjudication_protocol
        .double_blind_labeling_required === true &&
      plan.human_annotation_and_adjudication_protocol
        .minimum_raters_per_holdout_sample >= 2 &&
      plan.governance.synthetic_audio_may_substitute_for_human_pstn === false &&
      plan.governance.current_real_human_audio_acquired === false &&
      plan.governance.current_eval_status === "not_run",
    "invalid_corpus_scoring_policy",
  );
  check(
    transport.d2_sip_required === profile.sip &&
      profile.sip !== "ari_loopback" &&
      transport.ari_loopback === "diagnostic_only",
    "invalid_corpus_pbx_transport",
  );
  const dialogue = plan.dialogue_evaluation;
  const gates = dialogue.pickup.location_ref_requires;
  check(
    dialogue.same_session_across_language_switch === true &&
      dialogue.numeric_language_or_intent_menu_allowed === false &&
      dialogue.pickup.guessed_address_or_coordinates_allowed === false &&
      Array.isArray(gates) &&
      [
        "verified_geo_candidate",
        "current_version_select",
        "operationally_validated",
      ].every((gate) => gates.includes(gate)),
    "invalid_corpus_dialogue_policy",
  );
}

function checkScript(seed, dimensions, languages) {
  const { sample_id: id, provenance: p, acoustic_target: target } = seed;
  check(
    p?.modality_origin === "synthetic_text_script" &&
      p.synthetic_or_human === "synthetic" &&
      p.consent_and_license_status ===
        "internal_repo_synthetic_script_no_pii__pending_human_recording_consent" &&
      !Object.hasOwn(seed, "source_label") &&
      !Object.hasOwn(p, "source_label") &&
      p.real_human_audio_acquired === false &&
      p.controlled_audio_uri === null &&
      p.audio_sha256 === null &&
      p.speaker_id === null &&
      p.recording_session_id === null &&
      p.annotation_status === "draft_script_only" &&
      p.taiwanese_understanding_eval_eligible === false &&
      p.taiwanese_output_eval_eligible === false,
    `invalid_synthetic_provenance:${id}`,
  );
  check(
    typeof seed.script_text_reference === "string" &&
      seed.script_text_reference.trim().length > 0 &&
      languages.has(seed.language_stratum) &&
      dimensions.age_band.some(({ id }) => id === target.age_band) &&
      dimensions.accent_or_regional_idiom.includes(target.accent_or_idiom) &&
      dimensions.speech_rate.includes(target.speech_rate) &&
      dimensions.noise_profile.some(({ id }) => id === target.noise_profile) &&
      dimensions.telephony_channel.some(
        ({ id }) => id === target.telephony_codec,
      ) &&
      seed.task_types.length > 0 &&
      seed.task_types.every((type) => dimensions.task_types.includes(type)),
    `invalid_script_strata:${id}`,
  );
}

// Join planning references only. A script is neither a playback asset nor a
// score. Some exercise multiple cases with different acoustic targets.
export function linkCorpusPlan(plan, cases, profile) {
  checkPolicy(plan, profile);
  const languages = new Set(
    plan.mandatory_language_strata.map((s) => s.stratum_id),
  );
  check(
    languages.size === 5 &&
      plan.mandatory_language_strata.length === languages.size &&
      plan.mandatory_language_strata.every(
        (s) =>
          s.current_real_human_audio_count === 0 &&
          s.current_sufficiency_status === "insufficient_not_acquired",
      ),
    "invalid_planned_language_strata",
  );
  const byId = new Map(cases.map((row) => [row.case_id, []]));
  const samples = new Set();
  const families = new Map();
  for (const seed of plan.seed_corpus_entries) {
    const {
      sample_id: id,
      partition,
      script_family_id: family,
      linked_va_cases: links,
    } = seed;
    check(
      typeof id === "string" &&
        /^VCS-CORPUS-(DEV|HOLD)-[0-9]{3}$/.test(id) &&
        !samples.has(id) &&
        partition ===
          (id.startsWith("VCS-CORPUS-DEV-") ? "dev_tuning" : "final_holdout"),
      "invalid_script_identity",
    );
    samples.add(id);
    check(
      typeof family === "string" &&
        family.length > 0 &&
        (!families.has(family) || families.get(family) === partition),
      `script_family_partition_overlap:${id}`,
    );
    families.set(family, partition);
    checkScript(seed, plan.secondary_stratification_dimensions, languages);
    check(
      Array.isArray(links) &&
        links.length > 0 &&
        new Set(links).size === links.length,
      `invalid_script_links:${id}`,
    );
    for (const caseId of links) {
      check(byId.has(caseId), `unknown_script_case:${id}`);
      byId.get(caseId).push({
        sample_id: id,
        partition,
        source_label: seed.provenance.synthetic_or_human,
        language_stratum: seed.language_stratum,
      });
    }
  }
  for (const row of cases) {
    const scripts = byId.get(row.case_id);
    const human = row.prerequisites.d3_human_audio;
    if (human) {
      const cohort = row.case_id === "VA-M05";
      const required = cohort ? [...languages] : [human.language_stratum];
      check(
        human.holdout_partition ===
          (cohort ? "final_holdout" : "both_partitions_required") &&
          required.every((language) =>
            scripts.some(
              (script) =>
                script.language_stratum === language &&
                (!cohort || script.partition === "final_holdout"),
            ),
          ),
        `missing_language_script:${row.case_id}`,
      );
    }
    row.corpus_scripts = scripts;
  }
}
