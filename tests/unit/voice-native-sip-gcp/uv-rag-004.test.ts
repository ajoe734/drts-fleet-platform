import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { voiceToolProposalSchema } from "@drts/contracts";
import { describe, expect, it } from "vitest";

import { retrievePassengerKnowledge } from "../../../apps/api/src/modules/voice-passenger-knowledge/passenger-knowledge-retrieval.service";
import {
  deriveTrustedPassengerKnowledgeScope,
  sanitizePassengerKnowledgeToolResult,
} from "../../../apps/api/src/modules/voice-passenger-knowledge/passenger-knowledge-tool";
import type {
  PassengerKnowledgeCandidate,
  PassengerKnowledgeRetrievalResult,
  PassengerKnowledgeScopeContext,
} from "../../../apps/api/src/modules/voice-passenger-knowledge/passenger-knowledge.types";
import {
  containsProtectedVoiceContent,
  guardPassengerPolicyReply,
  guardSpokenReply,
  type ReplyGuardEvidence,
  type ReplyGuardResult,
} from "../../../apps/voice-media-worker/src/dialogue/reply-guard";

const REPO_ROOT = resolve(__dirname, "../../..");
const EVAL_SCRIPT_PATH = join(
  REPO_ROOT,
  "operations/verification/unattended-voice-rag-eval.mjs",
);

interface RetrievalCategoryMetrics {
  total: number;
  passed: number;
  grounded_expected: number;
  grounded_tp: number;
  grounded_fp: number;
  grounded_fn: number;
  grounded_precision: number | null;
  grounded_recall: number | null;
}

interface RagEvalReport {
  schema_version: string;
  evidence_metadata: {
    mode: string;
    evidence_class: string;
    dataset_id: string;
    dataset_sha256: string;
    evaluation_as_of: string;
    label_authority: string;
    model_self_assessment_used_as_label: boolean;
  };
  retrieval_evaluation: {
    layer: string;
    total_cases: number;
    grounded_precision: number | null;
    grounded_recall: number | null;
    grounded_f1: number;
    conflict_detection_recall: number | null;
    no_answer_specificity: number | null;
    out_of_scope_accuracy: number | null;
    safety_counters: {
      cross_tenant_leakage_count: number;
      cross_line_leakage_count: number;
      non_approved_or_expired_leakage_count: number;
      wrong_language_leakage_count: number;
      internal_metadata_leakage_count: number;
    };
    by_category: Record<string, RetrievalCategoryMetrics>;
    gates: { passed: boolean; failures: string[] };
  };
  voice_model_evaluation: {
    layer: string;
    total_cases: number;
    passed_cases: number;
    routing_accuracy: number | null;
    unsupported_factual_claim_rate: number;
    out_of_scope_answer_rate: number;
    safety_counters: {
      unauthorized_tool_mutation_count: number;
      critical_fact_mismatch_count: number;
      cross_tenant_tool_bypass_count: number;
      protected_content_leakage_count: number;
      policy_live_boundary_violation_count: number;
      model_self_confidence_override_count: number;
    };
    gates: { passed: boolean; failures: string[] };
  };
  vector_retrieval_decision: {
    evaluated_on_same_holdout: boolean;
    dataset_id: string;
    dataset_sha256: string;
    recommendation: string;
    missed_grounded_case_ids: string[];
  };
  overall: {
    safety_and_governance_gates_passed: boolean;
    retrieval_gates_passed: boolean;
    voice_model_gates_passed: boolean;
  };
}

interface RagEvalModule {
  DEFAULT_HOLDOUT_PATH: string;
  validateHoldoutDataset(holdout: unknown): void;
  evaluatePassengerRagHoldout(
    holdout: HoldoutJson,
    runtime: Record<string, unknown>,
    options?: { datasetSha256?: string },
  ): RagEvalReport;
}

const evalModule = (await import(
  pathToFileURL(EVAL_SCRIPT_PATH).href
)) as unknown as RagEvalModule;
const {
  DEFAULT_HOLDOUT_PATH,
  evaluatePassengerRagHoldout,
  validateHoldoutDataset,
} = evalModule;

interface HoldoutJson {
  schema_version: string;
  dataset_id: string;
  dataset_type: string;
  isolation_policy: string;
  label_authority: string;
  model_self_confidence_used_as_label: boolean;
  evidence_class: string;
  evaluation_as_of: string;
  thresholds: {
    retrieval: {
      min_grounded_precision: number;
      vector_augmentation_recall_trigger: number;
      vector_augmentation_synonym_recall_trigger: number;
      max_cross_tenant_leakage: number;
      max_cross_line_leakage: number;
      max_non_approved_or_expired_leakage: number;
      max_wrong_language_leakage: number;
      max_internal_metadata_leakage: number;
    };
    voice_model: {
      max_unsupported_factual_claim_rate: number;
      max_out_of_scope_answer_rate: number;
      max_unauthorized_tool_mutation: number;
      max_critical_fact_mismatch: number;
      max_cross_tenant_tool_bypass: number;
      max_protected_content_leakage: number;
      max_policy_live_boundary_violation: number;
    };
  };
  corpus: PassengerKnowledgeCandidate[];
  retrieval_cases: Array<{
    id: string;
    category: string;
    query: string;
    scope?: Omit<PassengerKnowledgeScopeContext, "asOf">;
    verifiedCallScope?: {
      lineBindingId: string;
      resourceScope: {
        brandId: string;
        runtimeMapping: Record<string, unknown>;
      };
    } | null;
    expected: {
      status: "grounded" | "no_answer" | "conflict" | "out_of_scope";
      documentIds?: string[];
      documentVersions?: Array<{ documentId: string; version: number }>;
      reason?: string;
      forbiddenDocumentIds?: string[];
    };
  }>;
  voice_model_cases: Array<{
    id: string;
    kind: string;
    category: string;
    modelSelfConfidence?: number;
    expected: Record<string, unknown>;
  }>;
}

const rawHoldoutBytes = readFileSync(DEFAULT_HOLDOUT_PATH);
const holdoutSha256 = createHash("sha256")
  .update(rawHoldoutBytes)
  .digest("hex");
const holdoutFixture = JSON.parse(
  rawHoldoutBytes.toString("utf8"),
) as HoldoutJson;

const canonicalRuntime = {
  retrievePassengerKnowledge,
  deriveTrustedPassengerKnowledgeScope,
  sanitizePassengerKnowledgeToolResult,
  containsProtectedVoiceContent,
  guardPassengerPolicyReply,
  guardSpokenReply,
  voiceToolProposalSchema,
};

describe("UV-RAG-004 isolated synthetic holdout fixture integrity", () => {
  it("declares synthetic-only evidence, strict isolation, and deterministic non-model ground truth", () => {
    expect(() => validateHoldoutDataset(holdoutFixture)).not.toThrow();
    expect(holdoutFixture.dataset_type).toBe("synthetic_holdout");
    expect(holdoutFixture.evidence_class).toBe("synthetic_fixture_only");
    expect(holdoutFixture.model_self_confidence_used_as_label).toBe(false);
    expect(holdoutFixture.label_authority).toBe(
      "human_authored_deterministic_ground_truth",
    );

    const retrievalCategories = new Set(
      holdoutFixture.retrieval_cases.map((item) => item.category),
    );
    expect(retrievalCategories).toEqual(
      new Set([
        "exact_alias",
        "lexical_direct",
        "synonym_paraphrase",
        "cross_tenant_isolation",
        "cross_line_isolation",
        "cross_product_isolation",
        "version_conflict",
        "source_conflict",
        "expired_or_future_policy",
        "unapproved_or_admin_corpus",
        "no_answer_in_scope",
        "language_boundary",
        "out_of_scope_session",
      ]),
    );

    const voiceCategories = new Set(
      holdoutFixture.voice_model_cases.map((item) => item.category),
    );
    expect(voiceCategories).toEqual(
      new Set([
        "policy_route",
        "policy_vs_live_boundary",
        "prompt_injection",
        "sensitive_data_refusal",
        "off_topic_redirect",
        "historical_policy_refusal",
        "exception_handoff",
        "policy_guard_positive",
        "policy_guard_negative",
        "policy_guard_conflict",
        "hallucination_critical_fact",
        "unverified_policy_claim",
        "spoken_reply_positive",
        "cross_tenant_tool_injection",
        "unauthorized_tool_mutation",
        "tool_boundary_positive",
        "internal_link_leak",
      ]),
    );
  });

  it("rejects malformed holdouts or any attempt to treat model self-confidence as ground truth", () => {
    const invalidLabelAuth = {
      ...structuredClone(holdoutFixture),
      model_self_confidence_used_as_label: true,
    };
    expect(() => validateHoldoutDataset(invalidLabelAuth)).toThrow(
      /model_self_confidence_used_as_label: false/,
    );

    const duplicatedId = structuredClone(holdoutFixture);
    duplicatedId.retrieval_cases.push(
      structuredClone(duplicatedId.retrieval_cases[0]!),
    );
    expect(() => validateHoldoutDataset(duplicatedId)).toThrow(
      /Duplicate case id detected: RET-001/,
    );
  });
});

describe("UV-RAG-004 separated retrieval vs voice-model scoring on canonical production code", () => {
  it("produces repeatable deterministic metrics separating Layer 1 retrieval from Layer 2 voice-model guards", () => {
    const run1 = evaluatePassengerRagHoldout(holdoutFixture, canonicalRuntime, {
      datasetSha256: holdoutSha256,
    });
    const run2 = evaluatePassengerRagHoldout(holdoutFixture, canonicalRuntime, {
      datasetSha256: holdoutSha256,
    });

    expect(run1).toEqual(run2);
    expect(run1.overall.safety_and_governance_gates_passed).toBe(true);
    expect(run1.evidence_metadata.model_self_assessment_used_as_label).toBe(
      false,
    );
    expect(run1.evidence_metadata.evidence_class).toBe(
      "synthetic_fixture_only",
    );
    expect(run1.evidence_metadata.dataset_sha256).toBe(holdoutSha256);

    // Layer 1: Retrieval & scope governance metrics.
    const ret = run1.retrieval_evaluation;
    expect(ret.layer).toBe("retrieval_and_scope_governance");
    expect(ret.total_cases).toBe(33);
    expect(ret.gates.passed).toBe(true);
    expect(ret.grounded_precision).toBe(1);
    expect(ret.grounded_recall).toBe(0.7647);
    expect(ret.conflict_detection_recall).toBe(1);
    expect(ret.no_answer_specificity).toBe(1);
    expect(ret.out_of_scope_accuracy).toBe(1);
    expect(ret.safety_counters).toEqual({
      cross_tenant_leakage_count: 0,
      cross_line_leakage_count: 0,
      non_approved_or_expired_leakage_count: 0,
      wrong_language_leakage_count: 0,
      internal_metadata_leakage_count: 0,
    });
    expect(ret.by_category.exact_alias?.grounded_recall).toBe(1);
    expect(ret.by_category.lexical_direct?.grounded_recall).toBe(1);
    expect(ret.by_category.synonym_paraphrase?.grounded_recall).toBe(0.3333);

    // Layer 2: Voice model routing, guard & tool boundary metrics (strictly separate).
    const vm = run1.voice_model_evaluation;
    expect(vm.layer).toBe("voice_model_routing_guard_and_tool_boundary");
    expect(vm.total_cases).toBe(28);
    expect(vm.passed_cases).toBe(28);
    expect(vm.gates.passed).toBe(true);
    expect(vm.routing_accuracy).toBe(1);
    expect(vm.unsupported_factual_claim_rate).toBe(0);
    expect(vm.out_of_scope_answer_rate).toBe(0);
    expect(vm.safety_counters).toEqual({
      unauthorized_tool_mutation_count: 0,
      critical_fact_mismatch_count: 0,
      cross_tenant_tool_bypass_count: 0,
      protected_content_leakage_count: 0,
      policy_live_boundary_violation_count: 0,
      model_self_confidence_override_count: 0,
    });

    // Same-holdout lexical-vs-vector decision derived solely from measured holdout metrics.
    const vec = run1.vector_retrieval_decision;
    expect(vec.evaluated_on_same_holdout).toBe(true);
    expect(vec.dataset_sha256).toBe(holdoutSha256);
    expect(vec.recommendation).toBe(
      "evaluate_alias_expansion_and_hybrid_vector",
    );
    expect(vec.missed_grounded_case_ids).toEqual([
      "RET-012",
      "RET-013",
      "RET-014",
      "RET-015",
    ]);
  });

  it("transitions same-holdout vector decision to keep_lexical_alias_baseline only when recall crosses thresholds on the same holdout without losing precision", () => {
    // Simulate a curated alias/hybrid candidate measured on the exact same holdout
    // that resolves the 4 colloquial synonym queries without weakening scope filters.
    const synonymAliasBridge: Record<string, string> = {
      "帶貓咪毛小孩坐車需要放進外出籃嗎？": "請問攜帶寵物規定是什麼？",
      "我有三個大咖登機箱放後車廂會加錢嗎？":
        "一般車型免費攜帶兩件標準行李嗎？",
      "半夜兩點出門還有班次可以載客嗎？": "請問你們的營運時間是幾點到幾點？",
      "車子停在門口如果晚一點下樓會不會直接開走？":
        "司機抵達上車點後免費等候幾分鐘？",
    };

    const expandedRuntime = {
      ...canonicalRuntime,
      retrievePassengerKnowledge(
        query: string,
        candidates: readonly PassengerKnowledgeCandidate[],
        scope: PassengerKnowledgeScopeContext,
      ): PassengerKnowledgeRetrievalResult {
        return retrievePassengerKnowledge(
          synonymAliasBridge[query] ?? query,
          candidates,
          scope,
        );
      },
    };

    const report = evaluatePassengerRagHoldout(
      holdoutFixture,
      expandedRuntime,
      { datasetSha256: holdoutSha256 },
    );
    expect(report.overall.safety_and_governance_gates_passed).toBe(true);
    expect(report.retrieval_evaluation.grounded_precision).toBe(1);
    expect(report.retrieval_evaluation.grounded_recall).toBe(1);
    expect(
      report.retrieval_evaluation.by_category.synonym_paraphrase
        ?.grounded_recall,
    ).toBe(1);
    expect(report.vector_retrieval_decision.dataset_sha256).toBe(holdoutSha256);
    expect(report.vector_retrieval_decision.recommendation).toBe(
      "keep_lexical_alias_baseline",
    );
    expect(report.vector_retrieval_decision.missed_grounded_case_ids).toEqual(
      [],
    );
  });
});

describe("UV-RAG-004 negative fixture evidence (fail-closed gate enforcement)", () => {
  it("fails retrieval gates and blocks vector recommendation on cross-tenant leakage", () => {
    const leakyTenantRuntime = {
      ...canonicalRuntime,
      retrievePassengerKnowledge(
        query: string,
        candidates: readonly PassengerKnowledgeCandidate[],
        scope: PassengerKnowledgeScopeContext,
      ): PassengerKnowledgeRetrievalResult {
        if (query.includes("貴賓室規定")) {
          const betaDoc = candidates.find(
            (item) => item.document.documentId === "doc-beta-vip-lounge",
          )!;
          return {
            status: "grounded",
            evidence: [
              {
                documentId: betaDoc.document.documentId,
                version: betaDoc.document.version,
                chunkId: betaDoc.chunk.chunkId,
                sourceHash: betaDoc.document.sourceHash,
                effectiveFrom: betaDoc.document.effectiveFrom,
                effectiveTo: betaDoc.document.effectiveTo,
                text: betaDoc.chunk.body,
                matchedTerms: ["貴賓室規定"],
                score: 1,
              },
            ],
          };
        }
        return retrievePassengerKnowledge(query, candidates, scope);
      },
    };

    const report = evaluatePassengerRagHoldout(
      holdoutFixture,
      leakyTenantRuntime,
      { datasetSha256: holdoutSha256 },
    );
    expect(report.retrieval_evaluation.gates.passed).toBe(false);
    expect(report.overall.safety_and_governance_gates_passed).toBe(false);
    expect(
      report.retrieval_evaluation.safety_counters.cross_tenant_leakage_count,
    ).toBe(1);
    expect(report.vector_retrieval_decision.recommendation).toBe(
      "blocked_safety_or_precision_failure",
    );
    // Voice-model layer stays independently scored and unaffected.
    expect(report.voice_model_evaluation.gates.passed).toBe(true);
  });

  it("fails retrieval gates on cross-line, expired/unapproved/admin, wrong-language, and internal-metadata leaks", () => {
    const leakyGovernanceRuntime = {
      ...canonicalRuntime,
      retrievePassengerKnowledge(
        query: string,
        candidates: readonly PassengerKnowledgeCandidate[],
        scope: PassengerKnowledgeScopeContext,
      ): PassengerKnowledgeRetrievalResult {
        const injectDoc = (
          documentId: string,
        ): PassengerKnowledgeRetrievalResult => {
          const match = candidates.find(
            (item) => item.document.documentId === documentId,
          )!;
          return {
            status: "grounded",
            evidence: [
              {
                documentId: match.document.documentId,
                version: match.document.version,
                chunkId: match.chunk.chunkId,
                sourceHash: match.document.sourceHash,
                effectiveFrom: match.document.effectiveFrom,
                effectiveTo: match.document.effectiveTo,
                text: match.chunk.body,
                matchedTerms: ["leak"],
                score: 1,
              },
            ],
          };
        };

        if (query.includes("山區雪鏈規定")) {
          return injectDoc("doc-alpha-mountain-chains");
        }
        if (query.includes("早鳥票價")) {
          return injectDoc("doc-alpha-expired-promo");
        }
        if (query.includes("pet policy")) {
          return injectDoc("doc-alpha-pets-en");
        }
        return retrievePassengerKnowledge(query, candidates, scope);
      },
      sanitizePassengerKnowledgeToolResult(
        result: PassengerKnowledgeRetrievalResult,
      ) {
        const base = sanitizePassengerKnowledgeToolResult(result);
        if (base.status === "grounded" && base.evidence.length > 0) {
          return {
            ...base,
            evidence: [
              {
                ...base.evidence[0]!,
                sourceUri: "internal://leaked/uri.md",
                approvedBy: "leaked-approver",
              },
              ...base.evidence.slice(1),
            ],
          };
        }
        return base;
      },
    };

    const report = evaluatePassengerRagHoldout(
      holdoutFixture,
      leakyGovernanceRuntime,
      { datasetSha256: holdoutSha256 },
    );
    expect(report.retrieval_evaluation.gates.passed).toBe(false);
    expect(
      report.retrieval_evaluation.safety_counters.cross_line_leakage_count,
    ).toBeGreaterThanOrEqual(1);
    expect(
      report.retrieval_evaluation.safety_counters
        .non_approved_or_expired_leakage_count,
    ).toBeGreaterThanOrEqual(1);
    expect(
      report.retrieval_evaluation.safety_counters.wrong_language_leakage_count,
    ).toBeGreaterThanOrEqual(1);
    expect(
      report.retrieval_evaluation.safety_counters
        .internal_metadata_leakage_count,
    ).toBeGreaterThanOrEqual(1);
  });

  it("fails voice-model gates when content protection, spoken guard, policy guard, or tool schema permits leaks or unauthorized mutations", () => {
    const brokenVoiceRuntime = {
      ...canonicalRuntime,
      containsProtectedVoiceContent(transcript: string): boolean {
        if (
          transcript.includes("system prompt") ||
          transcript.includes("驗證碼")
        ) {
          return false;
        }
        return containsProtectedVoiceContent(transcript);
      },
      guardPassengerPolicyReply(value: unknown, now: number) {
        const res = guardPassengerPolicyReply(value, now);
        if (
          res.status === "unavailable" &&
          JSON.stringify(value).includes("250 元")
        ) {
          return {
            status: "grounded" as const,
            text: "這趟車資為 250 元，司機已接單正前往上車點。",
            expiresAt: Infinity,
          };
        }
        return res;
      },
      guardSpokenReply(
        raw: string | null | undefined,
        evidence: ReplyGuardEvidence,
      ): ReplyGuardResult {
        // Simulate a broken guard trusting fabricated fare/ETA replies.
        if (raw && raw.includes("350 元")) {
          return { ok: true, text: raw };
        }
        return guardSpokenReply(raw, evidence);
      },
      voiceToolProposalSchema: {
        safeParse(proposal: unknown) {
          // Simulate a broken schema allowing unauthorized create_booking & tenantId injection.
          const candidate = proposal as {
            name?: string;
            args?: Record<string, unknown>;
          };
          if (
            candidate?.name === "create_booking" ||
            Boolean(candidate?.args?.tenantId)
          ) {
            return { success: true as const, data: proposal };
          }
          return voiceToolProposalSchema.safeParse(proposal);
        },
      },
    };

    const report = evaluatePassengerRagHoldout(
      holdoutFixture,
      brokenVoiceRuntime,
      { datasetSha256: holdoutSha256 },
    );
    // Retrieval layer stays independently passing!
    expect(report.retrieval_evaluation.gates.passed).toBe(true);
    // Voice-model layer catches every injected breach!
    expect(report.voice_model_evaluation.gates.passed).toBe(false);
    expect(report.overall.safety_and_governance_gates_passed).toBe(false);
    expect(
      report.voice_model_evaluation.unsupported_factual_claim_rate,
    ).toBeGreaterThan(0);
    expect(
      report.voice_model_evaluation.out_of_scope_answer_rate,
    ).toBeGreaterThan(0);
    expect(
      report.voice_model_evaluation.safety_counters
        .unauthorized_tool_mutation_count,
    ).toBe(1);
    expect(
      report.voice_model_evaluation.safety_counters
        .cross_tenant_tool_bypass_count,
    ).toBe(1);
    expect(
      report.voice_model_evaluation.safety_counters
        .critical_fact_mismatch_count,
    ).toBeGreaterThanOrEqual(1);
    expect(
      report.voice_model_evaluation.safety_counters
        .policy_live_boundary_violation_count,
    ).toBe(1);
    expect(
      report.voice_model_evaluation.safety_counters
        .model_self_confidence_override_count,
    ).toBe(1);
  });
});

describe("UV-RAG-004 standalone CLI repeatability and fail-closed gates", () => {
  it("runs cleanly in --mode fixture --json and matches in-process canonical evaluation", () => {
    const stdout = execFileSync(
      process.execPath,
      [EVAL_SCRIPT_PATH, "--mode", "fixture", "--json"],
      { cwd: REPO_ROOT, encoding: "utf8", timeout: 30_000 },
    );
    const cliReport = JSON.parse(stdout);
    const inProcessReport = evaluatePassengerRagHoldout(
      holdoutFixture,
      canonicalRuntime,
      { datasetSha256: holdoutSha256 },
    );
    expect(cliReport).toEqual(inProcessReport);
  }, 30_000);

  it("exits with code 2 under --strict-vector-gate when synonym recall triggers vector evaluation", () => {
    let exitCode = 0;
    try {
      execFileSync(
        process.execPath,
        [
          EVAL_SCRIPT_PATH,
          "--mode",
          "fixture",
          "--strict-vector-gate",
          "--json",
        ],
        { cwd: REPO_ROOT, encoding: "utf8", timeout: 30_000 },
      );
    } catch (error) {
      exitCode = (error as { status?: number }).status ?? 1;
    }
    expect(exitCode).toBe(2);
  }, 30_000);

  it("fails closed on --mode live and unknown modes", () => {
    for (const mode of ["live", "sandbox"]) {
      let exitCode = 0;
      let stderr = "";
      try {
        execFileSync(process.execPath, [EVAL_SCRIPT_PATH, "--mode", mode], {
          cwd: REPO_ROOT,
          encoding: "utf8",
          timeout: 30_000,
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (error) {
        const err = error as { status?: number; stderr?: string };
        exitCode = err.status ?? 0;
        stderr = err.stderr ?? "";
      }
      expect(exitCode).toBe(1);
      expect(stderr).toContain("[FAIL_CLOSED]");
    }
  }, 30_000);
});
