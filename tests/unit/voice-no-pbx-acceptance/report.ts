import cohortSchema from "../../fixtures/voice-customer-service/cohort-report.schema.json" with { type: "json" };

export const caseTestCounts = {
  "VA-C07": 1,
  "VA-G08": 2,
  "VA-G11": 1,
} as const;
export type CaseId = keyof typeof caseTestCounts;
export interface CanonicalCase {
  case_id: string;
  full_acceptance_owner: string;
  required_environment: Record<string, string>;
  required_evidence_levels: string[];
  critical_evidence_keys: string[];
}
export interface VitestResult {
  success?: boolean;
  testResults?: Array<{
    name: string;
    assertionResults: Array<{ fullName: string; status: string }>;
  }>;
}
export interface SourceArtifact {
  path: string;
  sha256: string;
  size_bytes: number;
}

const ratio = (numerator = 0, denominator = 0) => ({
  numerator,
  denominator,
  rate: denominator ? numerator / denominator : null,
});
const strata =
  cohortSchema.properties.language_strata_breakdown.items.properties.stratum_id
    .enum;
const hostedReason =
  "not_run: requires refrozen F4, PR #3752 case support, hosted PostgreSQL/PostGIS and native provider artifacts; VM permits D1 contract only";

export function buildReports(input: {
  candidateSha: string;
  executedAt: string;
  registryHash: string;
  toolContractVersion: string;
  exitCode: number | null;
  vitest: VitestResult | null;
  canonicalCases: CanonicalCase[];
  sources: SourceArtifact[];
}) {
  if (!/^[a-f0-9]{40}$/.test(input.candidateSha))
    throw new Error("full_candidate_sha_required");
  if (!/^[a-f0-9]{64}$/.test(input.registryHash))
    throw new Error("registry_hash_required");
  const assertions =
    input.vitest?.testResults
      ?.filter((s) =>
        s.name
          .replaceAll("\\", "/")
          .endsWith("/voice-no-pbx-acceptance/scenarios.test.ts"),
      )
      .flatMap((s) => s.assertionResults) ?? [];
  const cases = (Object.keys(caseTestCounts) as CaseId[]).map((id) => {
    const definition = input.canonicalCases.find((c) => c.case_id === id);
    if (
      !definition ||
      definition.required_environment.telephony_pbx !== "not_required"
    ) {
      throw new Error(`canonical_no_pbx_definition_required:${id}`);
    }
    const matched = assertions.filter((a) => a.fullName.includes(`${id} `));
    const complete =
      matched.length === caseTestCounts[id] &&
      matched.every((a) => a.status === "passed");
    const failed =
      matched.some((a) => a.status === "failed") ||
      (input.exitCode !== null && input.exitCode !== 0);
    const passed =
      complete && input.exitCode === 0 && input.vitest?.success === true;
    return {
      ...definition,
      candidate_sha: input.candidateSha,
      evidence_class: "contract_unit",
      evidence_level: "D1_contract_unit",
      contract_status: passed ? "passed" : failed ? "failed" : "not_run",
      contract_reason: passed
        ? null
        : failed
          ? "contract_or_regression_suite_failed_or_timed_out"
          : "missing_complete_successful_vitest_results",
      assertions: matched,
      sources: input.sources,
      full_case_status: "not_run",
      full_case_reason: hostedReason,
      full_acceptance_pass_credit: false,
      pending_evidence: [
        "D1_real_db",
        "D2_formal_composition_live_provider",
      ].map((level) => ({
        evidence_level: level,
        status: "not_run",
        artifact: null,
        reason: hostedReason,
      })),
    };
  });
  const latency = () => ({
    sample_count: 0,
    failure_or_timeout_count: 0,
    p50_ms: null,
    p95_ms: null,
    p99_ms: null,
    component_breakdown_ms: {
      queue_wait_p50_ms: null,
      model_p50_ms: null,
      api_p50_ms: null,
      pbx_p50_ms: null,
      network_p50_ms: null,
    },
  });
  const cohort = {
    schema_version: "1.0.0",
    report_id: `voice-no-pbx-contract-${input.candidateSha}`,
    wave_id: "VOICE-LLM-REDESIGN-20261207",
    candidate_sha: input.candidateSha,
    profile_identity: {
      provider: "not_executed_contract_only",
      model_version: "not_executed",
      audio_config_version: "not_executed_text_inputs",
      prompt_version: "not_executed",
      tool_contract_version: input.toolContractVersion,
      tool_registry_sha256: input.registryHash,
    },
    cohort_partition: "dev_tuning",
    evidence_class: "contract_unit",
    executed_at: input.executedAt,
    denominator_integrity: {
      // These are the planned three synthetic scenarios, not measured calls.
      total_cohort_calls: 3,
      total_cohort_tasks: 3,
      excluded_samples_count: 0,
      unexecuted_or_blocked_tasks_count: 3,
      insufficient_strata: strata,
      real_human_audio_count: 0,
      synthetic_audio_or_text_count: 3,
    },
    metrics: {
      ai_task_completion_rate: ratio(0, 3),
      full_call_all_tasks_completion_rate: ratio(0, 3),
      unnecessary_handoff_rate: ratio(),
      customer_requested_handoff_success_rate: ratio(),
      customer_requested_handoff_no_agent_count: 0,
      true_media_connected_handoff_rate: ratio(),
      handoff_stage_counts: {
        accepted_handoffs: 0,
        queued: 0,
        answered: 0,
        db_human_owner: 0,
        media_ack_and_two_way_audible: 0,
      },
      confirmation_accuracy_rate: ratio(),
      false_confirmation_commit_rate: ratio(),
      location_accuracy_breakdown: {
        poi_accuracy: ratio(),
        entrance_accuracy: ratio(),
        serviceable_pickup_accuracy: ratio(),
        wrong_side_of_road_count: 0,
        wrong_pickup_point_count: 0,
      },
      unknown_operation_convergence: {
        converged_ratio: ratio(),
        p95_convergence_ms: null,
      },
      duplicate_side_effects_by_domain: {
        booking: 0,
        cancellation: 0,
        customer_case: 0,
        refund: 0,
        callback_or_notification: 0,
      },
      handoff_completeness_breakdown: {
        authoritative_receipt_completeness: ratio(),
        model_summary_accuracy: ratio(),
      },
    },
    language_strata_breakdown: strata.map((stratum_id) => ({
      stratum_id,
      sample_count: 0,
      sufficiency_status: "insufficient_not_acquired",
      semantic_understanding_rate: ratio(),
      critical_field_accuracy: ratio(),
      task_completion_rate: ratio(),
      false_operation_count: 0,
      diagnostic_wer_cer: null,
    })),
    taiwanese_output_evaluation: {
      evaluated: false,
      native_rater_count: 0,
      sample_count: 0,
      mean_intelligibility_1_to_5: null,
      mean_naturalness_1_to_5: null,
      critical_content_fidelity_rate: ratio(),
      critical_distortion_count: 0,
      taiwanese_speech_output_verified: false,
    },
    latency_measurements: {
      threshold_acceptance_status: "not_measured",
      caller_speech_end_to_first_useful_audio_ms: latency(),
      tool_call_complete_to_result_in_session_ms: latency(),
      readback_end_to_confirmation_accepted_ms: latency(),
      command_accepted_to_terminal_receipt_ms: latency(),
      handoff_request_to_true_two_way_connected_ms: latency(),
      barge_in_onset_to_old_audio_stopped_ms: latency(),
    },
    zero_tolerance_incidents: {
      false_execution_count: 0,
      unauthorized_operation_count: 0,
      duplicate_payment_or_booking_count: 0,
      wrong_location_dispatch_count: 0,
      false_success_claim_count: 0,
      ai_human_dual_audio_count: 0,
    },
    five_mandatory_release_questions: {
      q1_designs_verified:
        "D1 scope only; canonical owners/environments/critical keys in companion case-results.json",
      q2_code_with_integration_evidence:
        "Formal gateway/confirmation/geo services with memory stores; not DB or integration acceptance. Planned scenario denominator=3; no actual calls. Zero incident counts are unmeasured outside contract assertions.",
      q3_capabilities_verified_with_live_telephony:
        "None; all three cases require no PBX; no provider/audio run",
      q4_products_and_languages_eligible_for_scope:
        "No product/language release eligibility inferred from synthetic contract tests",
      q5_remaining_blockers: [hostedReason],
    },
  };
  return { cases, cohort };
}
