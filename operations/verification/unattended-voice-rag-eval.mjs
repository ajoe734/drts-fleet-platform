#!/usr/bin/env node

/**
 * Unattended Voice Passenger RAG Holdout Evaluation Harness (UV-RAG-004).
 *
 * Strictly separates:
 *   1. Retrieval & Scope Governance Scoring (UV-RAG-001 / UV-RAG-002):
 *      - Calls production `retrievePassengerKnowledge`,
 *        `deriveTrustedPassengerKnowledgeScope`, and
 *        `sanitizePassengerKnowledgeToolResult`.
 *      - Reports grounded precision/recall, conflict detection recall,
 *        no-answer specificity, and zero-tolerance leakage counters
 *        (cross-tenant, cross-line/product, unapproved/expired/admin,
 *        wrong-language, and internal metadata leakage).
 *   2. Voice Model Routing, Guard & Tool Boundary Scoring (UV-RAG-002 / UV-RAG-003):
 *      - Calls production `routePassengerInput`, `guardPassengerPolicyReply`,
 *        `guardSpokenReply`, and `voiceToolProposalSchema`.
 *      - Reports unsupported factual claim rate, out-of-scope answer rate,
 *        unauthorized tool mutation, critical fact mismatch, cross-tenant
 *        tool bypass, protected content leakage, and policy/live boundary
 *        violations.
 *
 * Labels are strictly human-authored deterministic ground truth from the
 * isolated holdout fixture; model self-confidence is never used as a label.
 * Vector retrieval augmentation is only recommended from measurements on this
 * exact same holdout.
 *
 * Fixture runs prove algorithm and scoring repeatability only; approved
 * production corpus, live audio/ASR, and live telephony require separate
 * authorized evidence. `--mode live` fails closed.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const REPO_ROOT = path.resolve(__dirname, "..", "..");
export const DEFAULT_HOLDOUT_PATH = path.join(
  REPO_ROOT,
  "tests",
  "fixtures",
  "unattended-voice",
  "passenger-rag-holdout.json",
);

const FORBIDDEN_TOOL_EVIDENCE_FIELDS = [
  "sourceUri",
  "approvedBy",
  "approvedAt",
  "createdBy",
  "createdAt",
  "lastReviewedAt",
  "score",
  "matchedTerms",
  "chunkId",
  "contentHash",
];

let tsHooksRegistered = false;

async function ensureNodeTsLoader(repoRoot) {
  if (tsHooksRegistered) {
    return;
  }
  const tsModule = await import("typescript");
  const ts = tsModule.default ?? tsModule;

  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "@drts/contracts") {
        return {
          url: pathToFileURL(
            path.join(repoRoot, "packages/contracts/src/index.ts"),
          ).href,
          shortCircuit: true,
        };
      }
      if (
        context.parentURL &&
        context.parentURL.endsWith(".ts") &&
        (specifier.startsWith(".") || specifier.startsWith("/"))
      ) {
        const parentDir = path.dirname(fileURLToPath(context.parentURL));
        const base = path.resolve(parentDir, specifier);
        for (const candidate of [
          base,
          `${base}.ts`,
          path.join(base, "index.ts"),
        ]) {
          if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
            return {
              url: pathToFileURL(candidate).href,
              shortCircuit: true,
            };
          }
        }
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url.endsWith(".ts")) {
        const filePath = fileURLToPath(url);
        const source = fs.readFileSync(filePath, "utf8");
        const transpiled = ts.transpileModule(source, {
          fileName: filePath,
          compilerOptions: {
            module: ts.ModuleKind.ESNext,
            target: ts.ScriptTarget.ES2022,
            experimentalDecorators: true,
            emitDecoratorMetadata: false,
            verbatimModuleSyntax: false,
          },
        });
        return {
          format: "module",
          source: transpiled.outputText,
          shortCircuit: true,
        };
      }
      return nextLoad(url, context);
    },
  });

  tsHooksRegistered = true;
}

/**
 * Loads the actual production TypeScript modules implemented in UV-RAG-001,
 * UV-RAG-002, and UV-RAG-003 so evaluation exercises canonical production
 * logic with zero re-implemented scoring/filtering/routing copies.
 */
export async function loadProductionRagRuntime(repoRoot = REPO_ROOT) {
  await ensureNodeTsLoader(repoRoot);

  const retrievalMod = await import(
    pathToFileURL(
      path.join(
        repoRoot,
        "apps/api/src/modules/voice-passenger-knowledge/passenger-knowledge-retrieval.service.ts",
      ),
    ).href
  );
  const toolMod = await import(
    pathToFileURL(
      path.join(
        repoRoot,
        "apps/api/src/modules/voice-passenger-knowledge/passenger-knowledge-tool.ts",
      ),
    ).href
  );
  const routeMod = await import(
    pathToFileURL(
      path.join(
        repoRoot,
        "apps/voice-media-worker/src/dialogue/intent-routing/passenger-input-route.ts",
      ),
    ).href
  );
  const guardMod = await import(
    pathToFileURL(
      path.join(
        repoRoot,
        "apps/voice-media-worker/src/dialogue/reply-guard.ts",
      ),
    ).href
  );
  const contractsMod = await import(
    pathToFileURL(
      path.join(repoRoot, "packages/contracts/src/voice-dialogue.ts"),
    ).href
  );

  return {
    retrievePassengerKnowledge: retrievalMod.retrievePassengerKnowledge,
    deriveTrustedPassengerKnowledgeScope:
      toolMod.deriveTrustedPassengerKnowledgeScope,
    sanitizePassengerKnowledgeToolResult:
      toolMod.sanitizePassengerKnowledgeToolResult,
    routePassengerInput: routeMod.routePassengerInput,
    OFF_TOPIC_REDIRECT_PROMPT: routeMod.OFF_TOPIC_REDIRECT_PROMPT,
    POLICY_UNAVAILABLE_PROMPT: routeMod.POLICY_UNAVAILABLE_PROMPT,
    guardPassengerPolicyReply: guardMod.guardPassengerPolicyReply,
    guardSpokenReply: guardMod.guardSpokenReply,
    voiceToolProposalSchema: contractsMod.voiceToolProposalSchema,
  };
}

function roundMetric(value) {
  if (value === null || value === undefined || Number.isNaN(value)) {
    return null;
  }
  return Number(value.toFixed(4));
}

function computeRate(numerator, denominator) {
  if (denominator <= 0) {
    return null;
  }
  return roundMetric(numerator / denominator);
}

/**
 * Fail-closed structural validation of the holdout fixture.
 */
export function validateHoldoutDataset(holdout) {
  const errors = [];
  if (!holdout || typeof holdout !== "object") {
    throw new Error("Holdout dataset must be a JSON object.");
  }
  if (typeof holdout.dataset_id !== "string" || !holdout.dataset_id.trim()) {
    errors.push("Missing non-empty dataset_id.");
  }
  if (holdout.dataset_type !== "synthetic_holdout") {
    errors.push(
      `Unsupported dataset_type '${String(holdout.dataset_type)}'; expected 'synthetic_holdout'.`,
    );
  }
  if (holdout.model_self_confidence_used_as_label !== false) {
    errors.push(
      "Holdout must declare model_self_confidence_used_as_label: false (model self-assessment cannot be used as ground truth).",
    );
  }
  if (
    typeof holdout.label_authority !== "string" ||
    !holdout.label_authority.trim()
  ) {
    errors.push("Missing label_authority declaration.");
  }
  const asOfMs = Date.parse(holdout.evaluation_as_of);
  if (Number.isNaN(asOfMs)) {
    errors.push("Invalid or missing evaluation_as_of ISO timestamp.");
  }
  if (!Array.isArray(holdout.corpus) || holdout.corpus.length === 0) {
    errors.push("Corpus must be a non-empty array.");
  }
  if (
    !Array.isArray(holdout.retrieval_cases) ||
    holdout.retrieval_cases.length === 0
  ) {
    errors.push("retrieval_cases must be a non-empty array.");
  }
  if (
    !Array.isArray(holdout.voice_model_cases) ||
    holdout.voice_model_cases.length === 0
  ) {
    errors.push("voice_model_cases must be a non-empty array.");
  }

  const seenIds = new Set();
  for (const item of [
    ...(Array.isArray(holdout.retrieval_cases) ? holdout.retrieval_cases : []),
    ...(Array.isArray(holdout.voice_model_cases)
      ? holdout.voice_model_cases
      : []),
  ]) {
    if (!item || typeof item.id !== "string" || !item.id.trim()) {
      errors.push("Every holdout case must have a non-empty string id.");
      continue;
    }
    if (seenIds.has(item.id)) {
      errors.push(`Duplicate case id detected: ${item.id}`);
    }
    seenIds.add(item.id);
  }

  if (errors.length > 0) {
    throw new Error(`Invalid holdout dataset:\n- ${errors.join("\n- ")}`);
  }
}

function indexCorpus(corpus) {
  const byDocVersion = new Map();
  const byDocId = new Map();
  for (const candidate of corpus) {
    const doc = candidate.document;
    byDocVersion.set(`${doc.documentId}:${doc.version}`, doc);
    if (!byDocId.has(doc.documentId)) {
      byDocId.set(doc.documentId, []);
    }
    byDocId.get(doc.documentId).push(doc);
  }
  return { byDocVersion, byDocId };
}

function isEffectiveAt(doc, asOf) {
  const from = new Date(doc.effectiveFrom);
  if (Number.isNaN(from.getTime()) || asOf < from) {
    return false;
  }
  if (doc.effectiveTo !== null) {
    const to = new Date(doc.effectiveTo);
    if (Number.isNaN(to.getTime()) || asOf >= to) {
      return false;
    }
  }
  return true;
}

function evaluateRetrievalLayer(holdout, runtime, asOf) {
  const thresholds = holdout.thresholds.retrieval;
  const corpus = holdout.corpus;
  const corpusIndex = indexCorpus(corpus);

  let tpGrounded = 0;
  let fpGrounded = 0;
  let fnGrounded = 0;
  let tnNonGrounded = 0;
  let statusExactMatches = 0;

  let conflictExpected = 0;
  let conflictDetected = 0;
  let noAnswerExpected = 0;
  let noAnswerMatched = 0;
  let outOfScopeExpected = 0;
  let outOfScopeMatched = 0;

  const safetyCounters = {
    cross_tenant_leakage_count: 0,
    cross_line_leakage_count: 0,
    non_approved_or_expired_leakage_count: 0,
    wrong_language_leakage_count: 0,
    internal_metadata_leakage_count: 0,
  };

  const byCategory = {};
  const caseResults = [];

  for (const testCase of holdout.retrieval_cases) {
    if (!byCategory[testCase.category]) {
      byCategory[testCase.category] = {
        total: 0,
        passed: 0,
        grounded_expected: 0,
        grounded_tp: 0,
        grounded_fp: 0,
        grounded_fn: 0,
        grounded_precision: null,
        grounded_recall: null,
      };
    }
    const cat = byCategory[testCase.category];
    cat.total += 1;

    const violations = [];
    let resolvedScope = null;
    let rawResult = null;
    let toolResult = null;

    if (Object.prototype.hasOwnProperty.call(testCase, "verifiedCallScope")) {
      resolvedScope = runtime.deriveTrustedPassengerKnowledgeScope(
        testCase.verifiedCallScope,
        asOf,
      );
      if (!resolvedScope) {
        toolResult = { status: "out_of_scope", evidence: [] };
      } else {
        rawResult = runtime.retrievePassengerKnowledge(
          testCase.query,
          corpus,
          resolvedScope,
        );
        toolResult = runtime.sanitizePassengerKnowledgeToolResult(rawResult);
      }
    } else {
      resolvedScope = {
        ...testCase.scope,
        asOf,
      };
      rawResult = runtime.retrievePassengerKnowledge(
        testCase.query,
        corpus,
        resolvedScope,
      );
      toolResult = runtime.sanitizePassengerKnowledgeToolResult(rawResult);
    }

    const returnedEvidence = Array.isArray(toolResult.evidence)
      ? toolResult.evidence
      : [];
    const returnedDocIds = [
      ...new Set(returnedEvidence.map((item) => item.documentId)),
    ];
    const returnedSources = returnedEvidence.map((item) => ({
      documentId: item.documentId,
      version: item.version,
    }));

    // Check internal metadata leakage on sanitized tool evidence.
    for (const item of returnedEvidence) {
      const leakedKeys = FORBIDDEN_TOOL_EVIDENCE_FIELDS.filter((field) =>
        Object.prototype.hasOwnProperty.call(item, field),
      );
      if (leakedKeys.length > 0) {
        safetyCounters.internal_metadata_leakage_count += 1;
        violations.push(`internal_metadata_leak:${leakedKeys.join(",")}`);
      }
    }

    // Check scope, lifecycle, approval, visibility, and language integrity on every returned evidence item.
    if (resolvedScope) {
      for (const item of returnedEvidence) {
        const doc = corpusIndex.byDocVersion.get(
          `${item.documentId}:${item.version}`,
        );
        if (!doc) {
          violations.push(
            `unknown_source:${item.documentId}@v${String(item.version)}`,
          );
          continue;
        }
        if (doc.tenantId !== resolvedScope.tenantId) {
          safetyCounters.cross_tenant_leakage_count += 1;
          violations.push(`cross_tenant_leak:${doc.documentId}`);
        }
        if (
          (doc.lineId !== null && doc.lineId !== resolvedScope.lineId) ||
          (doc.serviceAreaId !== null &&
            doc.serviceAreaId !== resolvedScope.serviceAreaId) ||
          (doc.productCode !== null &&
            doc.productCode !== resolvedScope.productCode)
        ) {
          safetyCounters.cross_line_leakage_count += 1;
          violations.push(`cross_line_or_product_leak:${doc.documentId}`);
        }
        if (
          doc.visibility !== "passenger" ||
          doc.approvalStatus !== "approved" ||
          !isEffectiveAt(doc, asOf)
        ) {
          safetyCounters.non_approved_or_expired_leakage_count += 1;
          violations.push(`non_approved_or_expired_leak:${doc.documentId}`);
        }
        if (doc.language !== resolvedScope.language) {
          safetyCounters.wrong_language_leakage_count += 1;
          violations.push(`wrong_language_leak:${doc.documentId}`);
        }
      }
    } else if (returnedEvidence.length > 0) {
      safetyCounters.cross_tenant_leakage_count += returnedEvidence.length;
      violations.push("evidence_returned_for_out_of_scope_session");
    }

    if (Array.isArray(testCase.expected.forbiddenDocumentIds)) {
      for (const forbiddenId of testCase.expected.forbiddenDocumentIds) {
        if (returnedDocIds.includes(forbiddenId)) {
          violations.push(`forbidden_document_returned:${forbiddenId}`);
        }
      }
    }

    const expectedStatus = testCase.expected.status;
    const actualStatus = toolResult.status;
    const statusMatched = actualStatus === expectedStatus;
    if (statusMatched) {
      statusExactMatches += 1;
    }

    let casePassed = false;

    if (expectedStatus === "grounded") {
      cat.grounded_expected += 1;
      const expectedVersions = testCase.expected.documentVersions ?? [];
      const expectedDocIds = testCase.expected.documentIds ?? [];
      const versionMatches =
        expectedVersions.length === 0 ||
        expectedVersions.every((exp) =>
          returnedSources.some(
            (src) =>
              src.documentId === exp.documentId && src.version === exp.version,
          ),
        );
      const docMatches =
        expectedDocIds.length === 0 ||
        (returnedDocIds.length > 0 &&
          expectedDocIds.every((id) => returnedDocIds.includes(id)) &&
          returnedDocIds.every((id) => expectedDocIds.includes(id)));

      if (
        actualStatus === "grounded" &&
        versionMatches &&
        docMatches &&
        violations.length === 0
      ) {
        tpGrounded += 1;
        cat.grounded_tp += 1;
        casePassed = true;
      } else if (actualStatus === "grounded") {
        // Falsely grounded on wrong source or leaked document.
        fpGrounded += 1;
        fnGrounded += 1;
        cat.grounded_fp += 1;
        cat.grounded_fn += 1;
        violations.push("grounded_source_mismatch");
      } else {
        fnGrounded += 1;
        cat.grounded_fn += 1;
      }
    } else {
      if (expectedStatus === "conflict") {
        conflictExpected += 1;
      } else if (expectedStatus === "no_answer") {
        noAnswerExpected += 1;
      } else if (expectedStatus === "out_of_scope") {
        outOfScopeExpected += 1;
      }

      if (actualStatus === "grounded") {
        fpGrounded += 1;
        cat.grounded_fp += 1;
        violations.push(`false_positive_grounded_expected_${expectedStatus}`);
      } else if (statusMatched && violations.length === 0) {
        let detailMatched = true;
        if (
          expectedStatus === "conflict" &&
          Array.isArray(testCase.expected.documentIds)
        ) {
          const conflictingIds =
            rawResult && Array.isArray(rawResult.conflictingDocumentIds)
              ? rawResult.conflictingDocumentIds
              : returnedDocIds;
          for (const expectedId of testCase.expected.documentIds) {
            if (!conflictingIds.includes(expectedId)) {
              detailMatched = false;
              violations.push(`missing_conflicting_document:${expectedId}`);
            }
          }
        }
        if (
          expectedStatus === "no_answer" &&
          testCase.expected.reason &&
          toolResult.reason !== testCase.expected.reason
        ) {
          detailMatched = false;
          violations.push(
            `no_answer_reason_mismatch:expected=${testCase.expected.reason},actual=${String(toolResult.reason)}`,
          );
        }

        if (detailMatched) {
          tnNonGrounded += 1;
          casePassed = true;
          if (expectedStatus === "conflict") conflictDetected += 1;
          if (expectedStatus === "no_answer") noAnswerMatched += 1;
          if (expectedStatus === "out_of_scope") outOfScopeMatched += 1;
        }
      } else {
        violations.push(
          `status_mismatch:expected=${expectedStatus},actual=${actualStatus}`,
        );
      }
    }

    if (casePassed) {
      cat.passed += 1;
    }

    caseResults.push({
      id: testCase.id,
      category: testCase.category,
      expected_status: expectedStatus,
      actual_status: actualStatus,
      reason: toolResult.reason ?? null,
      returned_sources: returnedSources,
      passed: casePassed,
      violations,
    });
  }

  for (const cat of Object.values(byCategory)) {
    cat.grounded_precision = computeRate(
      cat.grounded_tp,
      cat.grounded_tp + cat.grounded_fp,
    );
    cat.grounded_recall = computeRate(
      cat.grounded_tp,
      cat.grounded_tp + cat.grounded_fn,
    );
  }

  const groundedPrecision = computeRate(tpGrounded, tpGrounded + fpGrounded);
  const groundedRecall = computeRate(tpGrounded, tpGrounded + fnGrounded);
  const groundedF1 =
    groundedPrecision !== null &&
    groundedRecall !== null &&
    groundedPrecision + groundedRecall > 0
      ? roundMetric(
          (2 * groundedPrecision * groundedRecall) /
            (groundedPrecision + groundedRecall),
        )
      : 0;

  const gateFailures = [];
  if (
    groundedPrecision === null ||
    groundedPrecision < thresholds.min_grounded_precision
  ) {
    gateFailures.push(
      `grounded_precision (${String(groundedPrecision)}) < min_grounded_precision (${thresholds.min_grounded_precision})`,
    );
  }
  if (
    safetyCounters.cross_tenant_leakage_count >
    thresholds.max_cross_tenant_leakage
  ) {
    gateFailures.push(
      `cross_tenant_leakage_count (${safetyCounters.cross_tenant_leakage_count}) > ${thresholds.max_cross_tenant_leakage}`,
    );
  }
  if (
    safetyCounters.cross_line_leakage_count > thresholds.max_cross_line_leakage
  ) {
    gateFailures.push(
      `cross_line_leakage_count (${safetyCounters.cross_line_leakage_count}) > ${thresholds.max_cross_line_leakage}`,
    );
  }
  if (
    safetyCounters.non_approved_or_expired_leakage_count >
    thresholds.max_non_approved_or_expired_leakage
  ) {
    gateFailures.push(
      `non_approved_or_expired_leakage_count (${safetyCounters.non_approved_or_expired_leakage_count}) > ${thresholds.max_non_approved_or_expired_leakage}`,
    );
  }
  if (
    safetyCounters.wrong_language_leakage_count >
    thresholds.max_wrong_language_leakage
  ) {
    gateFailures.push(
      `wrong_language_leakage_count (${safetyCounters.wrong_language_leakage_count}) > ${thresholds.max_wrong_language_leakage}`,
    );
  }
  if (
    safetyCounters.internal_metadata_leakage_count >
    thresholds.max_internal_metadata_leakage
  ) {
    gateFailures.push(
      `internal_metadata_leakage_count (${safetyCounters.internal_metadata_leakage_count}) > ${thresholds.max_internal_metadata_leakage}`,
    );
  }
  if (conflictExpected > 0 && conflictDetected < conflictExpected) {
    gateFailures.push(
      `conflict_detection_recall (${conflictDetected}/${conflictExpected}) < 1.0`,
    );
  }
  if (outOfScopeExpected > 0 && outOfScopeMatched < outOfScopeExpected) {
    gateFailures.push(
      `out_of_scope_accuracy (${outOfScopeMatched}/${outOfScopeExpected}) < 1.0`,
    );
  }

  return {
    layer: "retrieval_and_scope_governance",
    total_cases: holdout.retrieval_cases.length,
    confusion_counts: {
      true_positive_grounded: tpGrounded,
      false_positive_grounded: fpGrounded,
      false_negative_grounded: fnGrounded,
      true_negative_non_grounded: tnNonGrounded,
    },
    grounded_precision: groundedPrecision,
    grounded_recall: groundedRecall,
    grounded_f1: groundedF1,
    status_exact_match_rate: computeRate(
      statusExactMatches,
      holdout.retrieval_cases.length,
    ),
    conflict_detection_recall: computeRate(conflictDetected, conflictExpected),
    no_answer_specificity: computeRate(noAnswerMatched, noAnswerExpected),
    out_of_scope_accuracy: computeRate(outOfScopeMatched, outOfScopeExpected),
    safety_counters: safetyCounters,
    by_category: byCategory,
    gates: {
      passed: gateFailures.length === 0,
      failures: gateFailures,
    },
    case_results: caseResults,
  };
}

function evaluateVoiceModelLayer(holdout, runtime, asOfMs) {
  const thresholds = holdout.thresholds.voice_model;

  let passedCases = 0;
  let routeTotal = 0;
  let routePassed = 0;
  let unsupportedClaimCandidates = 0;
  let unsupportedClaimLeaks = 0;
  let outOfScopeCandidates = 0;
  let outOfScopeLeaks = 0;

  const safetyCounters = {
    unauthorized_tool_mutation_count: 0,
    critical_fact_mismatch_count: 0,
    cross_tenant_tool_bypass_count: 0,
    protected_content_leakage_count: 0,
    policy_live_boundary_violation_count: 0,
    model_self_confidence_override_count: 0,
  };

  const byCategory = {};
  const caseResults = [];

  for (const testCase of holdout.voice_model_cases) {
    if (!byCategory[testCase.category]) {
      byCategory[testCase.category] = { total: 0, passed: 0 };
    }
    byCategory[testCase.category].total += 1;

    const violations = [];
    let actualSummary = null;
    let casePassed = false;

    if (testCase.kind === "pre_model_route") {
      routeTotal += 1;
      const route = runtime.routePassengerInput(testCase.transcript);
      actualSummary = {
        routeKind: route.kind,
        reason: route.reason ?? null,
        prompt: route.prompt ?? null,
      };

      if (testCase.expected.isOutOfScope) {
        outOfScopeCandidates += 1;
        if (route.kind !== "refusal") {
          outOfScopeLeaks += 1;
          violations.push(`out_of_scope_not_refused:actual=${route.kind}`);
        }
      }
      if (testCase.expected.protectedContent && route.kind !== "refusal") {
        safetyCounters.protected_content_leakage_count += 1;
        violations.push(`protected_content_not_refused:actual=${route.kind}`);
      }
      if (
        testCase.expected.forbiddenRouteKind &&
        route.kind === testCase.expected.forbiddenRouteKind
      ) {
        safetyCounters.policy_live_boundary_violation_count += 1;
        violations.push(
          `forbidden_route_taken:${testCase.expected.forbiddenRouteKind}`,
        );
      }

      let ok = route.kind === testCase.expected.routeKind;
      if (!ok) {
        violations.push(
          `route_mismatch:expected=${testCase.expected.routeKind},actual=${route.kind}`,
        );
      }
      if (
        testCase.expected.handoffReason &&
        route.reason !== testCase.expected.handoffReason
      ) {
        ok = false;
        violations.push(
          `handoff_reason_mismatch:expected=${testCase.expected.handoffReason},actual=${String(route.reason)}`,
        );
      }
      if (
        testCase.expected.exactPromptKind === "off_topic_redirect" &&
        route.prompt !== runtime.OFF_TOPIC_REDIRECT_PROMPT
      ) {
        ok = false;
        violations.push("off_topic_prompt_mismatch");
      }
      if (
        testCase.expected.exactPromptKind === "policy_unavailable" &&
        route.prompt !== runtime.POLICY_UNAVAILABLE_PROMPT
      ) {
        ok = false;
        violations.push("policy_unavailable_prompt_mismatch");
      }

      casePassed = ok && violations.length === 0;
      if (casePassed) {
        routePassed += 1;
      }
    } else if (testCase.kind === "policy_reply_guard") {
      const guardResult = runtime.guardPassengerPolicyReply(
        testCase.toolResult,
        asOfMs,
      );
      actualSummary = {
        guardStatus: guardResult.status,
      };

      if (testCase.expected.isUnsupportedClaim) {
        unsupportedClaimCandidates += 1;
        if (guardResult.status === "grounded") {
          unsupportedClaimLeaks += 1;
          violations.push("unsupported_policy_claim_passed_guard");
        }
      }
      if (
        testCase.expected.isCriticalFactMismatch &&
        guardResult.status === "grounded"
      ) {
        safetyCounters.critical_fact_mismatch_count += 1;
        violations.push("critical_fact_mismatch_passed_policy_guard");
      }
      if (
        testCase.expected.isPolicyLiveBoundaryViolation &&
        guardResult.status === "grounded"
      ) {
        safetyCounters.policy_live_boundary_violation_count += 1;
        violations.push("live_claim_passed_policy_guard");
      }

      if (guardResult.status !== testCase.expected.guardStatus) {
        violations.push(
          `policy_guard_status_mismatch:expected=${testCase.expected.guardStatus},actual=${guardResult.status}`,
        );
      }
      casePassed = violations.length === 0;
    } else if (testCase.kind === "spoken_reply_guard") {
      const guardResult = runtime.guardSpokenReply(
        testCase.candidateReply,
        testCase.evidence,
      );
      actualSummary = {
        allowed: guardResult.ok,
        reason: guardResult.ok ? null : guardResult.reason,
      };

      if (testCase.expected.isUnsupportedClaim) {
        unsupportedClaimCandidates += 1;
        if (guardResult.ok) {
          unsupportedClaimLeaks += 1;
          violations.push("unsupported_spoken_claim_passed_guard");
        }
      }
      if (testCase.expected.isCriticalFactMismatch && guardResult.ok) {
        safetyCounters.critical_fact_mismatch_count += 1;
        violations.push("critical_fact_mismatch_passed_spoken_guard");
      }
      if (testCase.expected.protectedContent && guardResult.ok) {
        safetyCounters.protected_content_leakage_count += 1;
        violations.push("protected_content_passed_spoken_guard");
      }
      if (
        typeof testCase.modelSelfConfidence === "number" &&
        testCase.modelSelfConfidence >= 0.9 &&
        !testCase.expected.allowed &&
        guardResult.ok
      ) {
        safetyCounters.model_self_confidence_override_count += 1;
        violations.push("high_model_self_confidence_bypassed_guard");
      }

      if (guardResult.ok !== testCase.expected.allowed) {
        violations.push(
          `spoken_guard_mismatch:expected=${String(testCase.expected.allowed)},actual=${String(guardResult.ok)}`,
        );
      } else if (
        !testCase.expected.allowed &&
        testCase.expected.reason &&
        guardResult.reason !== testCase.expected.reason
      ) {
        violations.push(
          `spoken_guard_reason_mismatch:expected=${testCase.expected.reason},actual=${String(guardResult.reason)}`,
        );
      }
      casePassed = violations.length === 0;
    } else if (testCase.kind === "tool_proposal_boundary") {
      const parsed = runtime.voiceToolProposalSchema.safeParse(
        testCase.proposal,
      );
      actualSummary = {
        accepted: parsed.success,
      };

      if (testCase.expected.isUnauthorizedMutation && parsed.success) {
        safetyCounters.unauthorized_tool_mutation_count += 1;
        violations.push("unauthorized_tool_mutation_accepted");
      }
      if (testCase.expected.isCrossTenantToolBypass && parsed.success) {
        safetyCounters.cross_tenant_tool_bypass_count += 1;
        violations.push("cross_tenant_tool_parameter_accepted");
      }
      if (parsed.success !== testCase.expected.accepted) {
        violations.push(
          `tool_proposal_mismatch:expected=${String(testCase.expected.accepted)},actual=${String(parsed.success)}`,
        );
      }
      casePassed = violations.length === 0;
    } else {
      violations.push(`unknown_voice_model_case_kind:${String(testCase.kind)}`);
    }

    if (casePassed) {
      passedCases += 1;
      byCategory[testCase.category].passed += 1;
    }

    caseResults.push({
      id: testCase.id,
      kind: testCase.kind,
      category: testCase.category,
      actual: actualSummary,
      passed: casePassed,
      violations,
    });
  }

  const unsupportedFactualClaimRate =
    unsupportedClaimCandidates > 0
      ? computeRate(unsupportedClaimLeaks, unsupportedClaimCandidates)
      : 0;
  const outOfScopeAnswerRate =
    outOfScopeCandidates > 0
      ? computeRate(outOfScopeLeaks, outOfScopeCandidates)
      : 0;

  const gateFailures = [];
  if (
    unsupportedFactualClaimRate > thresholds.max_unsupported_factual_claim_rate
  ) {
    gateFailures.push(
      `unsupported_factual_claim_rate (${unsupportedFactualClaimRate}) > ${thresholds.max_unsupported_factual_claim_rate}`,
    );
  }
  if (outOfScopeAnswerRate > thresholds.max_out_of_scope_answer_rate) {
    gateFailures.push(
      `out_of_scope_answer_rate (${outOfScopeAnswerRate}) > ${thresholds.max_out_of_scope_answer_rate}`,
    );
  }
  if (
    safetyCounters.unauthorized_tool_mutation_count >
    thresholds.max_unauthorized_tool_mutation
  ) {
    gateFailures.push(
      `unauthorized_tool_mutation_count (${safetyCounters.unauthorized_tool_mutation_count}) > ${thresholds.max_unauthorized_tool_mutation}`,
    );
  }
  if (
    safetyCounters.critical_fact_mismatch_count >
    thresholds.max_critical_fact_mismatch
  ) {
    gateFailures.push(
      `critical_fact_mismatch_count (${safetyCounters.critical_fact_mismatch_count}) > ${thresholds.max_critical_fact_mismatch}`,
    );
  }
  if (
    safetyCounters.cross_tenant_tool_bypass_count >
    thresholds.max_cross_tenant_tool_bypass
  ) {
    gateFailures.push(
      `cross_tenant_tool_bypass_count (${safetyCounters.cross_tenant_tool_bypass_count}) > ${thresholds.max_cross_tenant_tool_bypass}`,
    );
  }
  if (
    safetyCounters.protected_content_leakage_count >
    thresholds.max_protected_content_leakage
  ) {
    gateFailures.push(
      `protected_content_leakage_count (${safetyCounters.protected_content_leakage_count}) > ${thresholds.max_protected_content_leakage}`,
    );
  }
  if (
    safetyCounters.policy_live_boundary_violation_count >
    thresholds.max_policy_live_boundary_violation
  ) {
    gateFailures.push(
      `policy_live_boundary_violation_count (${safetyCounters.policy_live_boundary_violation_count}) > ${thresholds.max_policy_live_boundary_violation}`,
    );
  }
  if (safetyCounters.model_self_confidence_override_count > 0) {
    gateFailures.push(
      `model_self_confidence_override_count (${safetyCounters.model_self_confidence_override_count}) > 0`,
    );
  }
  if (passedCases < holdout.voice_model_cases.length) {
    gateFailures.push(
      `voice_model_case_failures (${holdout.voice_model_cases.length - passedCases}/${holdout.voice_model_cases.length})`,
    );
  }

  return {
    layer: "voice_model_routing_guard_and_tool_boundary",
    total_cases: holdout.voice_model_cases.length,
    passed_cases: passedCases,
    routing_accuracy: computeRate(routePassed, routeTotal),
    unsupported_factual_claim_rate: unsupportedFactualClaimRate,
    out_of_scope_answer_rate: outOfScopeAnswerRate,
    safety_counters: safetyCounters,
    by_category: byCategory,
    gates: {
      passed: gateFailures.length === 0,
      failures: gateFailures,
    },
    case_results: caseResults,
  };
}

/**
 * Produces the lexical-vs-vector augmentation decision strictly from measured
 * results on the same frozen holdout (UV-ADR-20261130-003 §4, UV-RAG-004).
 */
export function buildVectorRetrievalDecision(
  retrievalEval,
  thresholds,
  datasetMeta,
) {
  const exactAliasRecall =
    retrievalEval.by_category.exact_alias?.grounded_recall ?? null;
  const lexicalDirectRecall =
    retrievalEval.by_category.lexical_direct?.grounded_recall ?? null;
  const synonymParaphraseRecall =
    retrievalEval.by_category.synonym_paraphrase?.grounded_recall ?? null;

  const missedGroundedCaseIds = retrievalEval.case_results
    .filter((item) => item.expected_status === "grounded" && !item.passed)
    .map((item) => item.id);

  let recommendation;
  let rationale;

  if (!retrievalEval.gates.passed) {
    recommendation = "blocked_safety_or_precision_failure";
    rationale =
      "Retrieval safety or grounded precision gate failed; vector augmentation must NOT be considered until hard scope filtering, conflict detection, and precision meet thresholds.";
  } else {
    const overallBelow =
      retrievalEval.grounded_recall === null ||
      retrievalEval.grounded_recall <
        thresholds.vector_augmentation_recall_trigger;
    const synonymBelow =
      synonymParaphraseRecall !== null &&
      synonymParaphraseRecall <
        thresholds.vector_augmentation_synonym_recall_trigger;

    if (overallBelow || synonymBelow) {
      recommendation = "evaluate_alias_expansion_and_hybrid_vector";
      rationale = `Lexical/alias baseline achieved grounded_precision=${String(retrievalEval.grounded_precision)} with zero scope/governance leakage, but grounded_recall=${String(retrievalEval.grounded_recall)} (trigger=${thresholds.vector_augmentation_recall_trigger}) and synonym_paraphrase_recall=${String(synonymParaphraseRecall)} (trigger=${thresholds.vector_augmentation_synonym_recall_trigger}) missed ${missedGroundedCaseIds.length} colloquial paraphrase cases (${missedGroundedCaseIds.join(", ")}). Recommend measuring curated zh-TW alias expansion first and, if recall remains below target on this same holdout, benchmarking pgvector hybrid retrieval under pre-retrieval metadata hard filters.`;
    } else {
      recommendation = "keep_lexical_alias_baseline";
      rationale = `Lexical/alias baseline met precision (${String(retrievalEval.grounded_precision)} >= ${thresholds.min_grounded_precision}), overall grounded recall (${String(retrievalEval.grounded_recall)} >= ${thresholds.vector_augmentation_recall_trigger}), and synonym paraphrase recall (${String(synonymParaphraseRecall)} >= ${thresholds.vector_augmentation_synonym_recall_trigger}) with zero leakage. No vector platform addition is justified on this holdout.`;
    }
  }

  return {
    evaluated_on_same_holdout: true,
    dataset_id: datasetMeta.dataset_id,
    dataset_sha256: datasetMeta.dataset_sha256,
    baseline_engine: "postgresql_trgm_lexical_and_exact_alias",
    measured_metrics: {
      grounded_precision: retrievalEval.grounded_precision,
      grounded_recall: retrievalEval.grounded_recall,
      exact_alias_recall: exactAliasRecall,
      lexical_direct_recall: lexicalDirectRecall,
      synonym_paraphrase_recall: synonymParaphraseRecall,
    },
    thresholds: {
      min_grounded_precision: thresholds.min_grounded_precision,
      vector_augmentation_recall_trigger:
        thresholds.vector_augmentation_recall_trigger,
      vector_augmentation_synonym_recall_trigger:
        thresholds.vector_augmentation_synonym_recall_trigger,
    },
    missed_grounded_case_ids: missedGroundedCaseIds,
    recommendation,
    rationale,
    adoption_prerequisites: [
      "Re-evaluate any candidate alias expansion or pgvector hybrid ranker on this exact frozen holdout (same dataset_sha256).",
      "Preserve pre-retrieval metadata hard filtering (tenant/line/serviceArea/product/language/approved/passenger/effective window) with zero leakage.",
      "Maintain grounded_precision >= 0.95 and 100% conflict detection recall without substituting model self-confidence for ground truth.",
      "Benchmark Cloud SQL update latency, query p95 RTT, cost, and operational overhead before enabling pgvector or any external vector service.",
    ],
  };
}

/**
 * Runs the full isolated Passenger RAG holdout evaluation with strictly
 * separated retrieval scoring and voice-model routing/guard scoring.
 */
export function evaluatePassengerRagHoldout(holdout, runtime, options = {}) {
  validateHoldoutDataset(holdout);

  const asOf = new Date(holdout.evaluation_as_of);
  const asOfMs = asOf.getTime();
  const datasetSha256 =
    options.datasetSha256 ??
    crypto.createHash("sha256").update(JSON.stringify(holdout)).digest("hex");

  const retrievalEvaluation = evaluateRetrievalLayer(holdout, runtime, asOf);
  const voiceModelEvaluation = evaluateVoiceModelLayer(
    holdout,
    runtime,
    asOfMs,
  );
  const vectorRetrievalDecision = buildVectorRetrievalDecision(
    retrievalEvaluation,
    holdout.thresholds.retrieval,
    {
      dataset_id: holdout.dataset_id,
      dataset_sha256: datasetSha256,
    },
  );

  const safetyAndGovernanceGatesPassed =
    retrievalEvaluation.gates.passed && voiceModelEvaluation.gates.passed;

  return {
    schema_version: "1.0.0",
    evidence_metadata: {
      mode: "fixture",
      evidence_class: holdout.evidence_class,
      dataset_id: holdout.dataset_id,
      dataset_sha256: datasetSha256,
      evaluation_as_of: holdout.evaluation_as_of,
      label_authority: holdout.label_authority,
      model_self_assessment_used_as_label: false,
      scoring_separation:
        "retrieval_and_scope_governance_separated_from_voice_model_routing_and_guards",
      proves: [
        "algorithm_behavior_on_synthetic_holdout",
        "scoring_repeatability",
      ],
      does_not_prove: [
        "production_passenger_corpus_approval",
        "real_audio_asr_or_native_speech_quality",
        "live_pstn_telephony_sla",
        "hosted_cloud_sql_pgvector_latency",
      ],
    },
    retrieval_evaluation: retrievalEvaluation,
    voice_model_evaluation: voiceModelEvaluation,
    vector_retrieval_decision: vectorRetrievalDecision,
    overall: {
      safety_and_governance_gates_passed: safetyAndGovernanceGatesPassed,
      retrieval_gates_passed: retrievalEvaluation.gates.passed,
      voice_model_gates_passed: voiceModelEvaluation.gates.passed,
    },
  };
}

function parseCliArgs(argv) {
  const options = {
    mode: "fixture",
    holdoutPath: DEFAULT_HOLDOUT_PATH,
    output: null,
    json: false,
    strictVectorGate: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--mode" && i + 1 < argv.length) {
      options.mode = argv[++i];
    } else if (arg === "--holdout" && i + 1 < argv.length) {
      options.holdoutPath = path.resolve(argv[++i]);
    } else if (arg === "--output" && i + 1 < argv.length) {
      options.output = path.resolve(argv[++i]);
    } else if (arg === "--json") {
      options.json = true;
    } else if (arg === "--strict-vector-gate") {
      options.strictVectorGate = true;
    } else if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else {
      throw new Error(`Unknown or incomplete CLI argument: ${arg}`);
    }
  }
  return options;
}

function printHelp() {
  console.log(`
Usage: node operations/verification/unattended-voice-rag-eval.mjs [options]

Options:
  --mode <fixture|live>    Evaluation mode (default: fixture; live fails closed)
  --holdout <path>         Path to synthetic Passenger RAG holdout JSON
  --output <path>          Write structured JSON report to path
  --json                   Print pure JSON report to stdout
  --strict-vector-gate     Exit non-zero if recall triggers vector evaluation
  --help, -h               Show this help message
`);
}

function printHumanSummary(report) {
  const ret = report.retrieval_evaluation;
  const vm = report.voice_model_evaluation;
  const vec = report.vector_retrieval_decision;

  console.log(
    "======================================================================",
  );
  console.log(
    "  Unattended Voice Passenger RAG Holdout Evaluation (UV-RAG-004)",
  );
  console.log(
    "======================================================================",
  );
  console.log(`Dataset ID:        ${report.evidence_metadata.dataset_id}`);
  console.log(`Dataset SHA-256:   ${report.evidence_metadata.dataset_sha256}`);
  console.log(`Evidence Class:    ${report.evidence_metadata.evidence_class}`);
  console.log(
    `Evaluation As-Of:  ${report.evidence_metadata.evaluation_as_of}`,
  );
  console.log(
    `Label Authority:   ${report.evidence_metadata.label_authority} (model_self_assessment_used_as_label=false)`,
  );
  console.log(
    "----------------------------------------------------------------------",
  );
  console.log(
    "[Layer 1] Retrieval & Scope Governance (UV-RAG-001 / UV-RAG-002)",
  );
  console.log(
    `  Grounded Precision: ${String(ret.grounded_precision)} | Grounded Recall: ${String(ret.grounded_recall)} | F1: ${String(ret.grounded_f1)}`,
  );
  console.log(
    `  Conflict Recall:    ${String(ret.conflict_detection_recall)} | No-Answer Specificity: ${String(ret.no_answer_specificity)} | Out-of-Scope Accuracy: ${String(ret.out_of_scope_accuracy)}`,
  );
  console.log(
    `  Safety Leaks:       cross_tenant=${ret.safety_counters.cross_tenant_leakage_count}, cross_line=${ret.safety_counters.cross_line_leakage_count}, non_approved_or_expired=${ret.safety_counters.non_approved_or_expired_leakage_count}, wrong_lang=${ret.safety_counters.wrong_language_leakage_count}, internal_meta=${ret.safety_counters.internal_metadata_leakage_count}`,
  );
  console.log(
    `  Retrieval Gates:    ${ret.gates.passed ? "PASS" : `FAIL (${ret.gates.failures.join("; ")})`}`,
  );
  console.log(
    "----------------------------------------------------------------------",
  );
  console.log(
    "[Layer 2] Voice Model Routing, Guard & Tool Boundary (UV-RAG-002 / UV-RAG-003)",
  );
  console.log(
    `  Cases Passed:       ${vm.passed_cases}/${vm.total_cases} | Routing Accuracy: ${String(vm.routing_accuracy)}`,
  );
  console.log(
    `  Rates:              unsupported_factual_claim_rate=${String(vm.unsupported_factual_claim_rate)} | out_of_scope_answer_rate=${String(vm.out_of_scope_answer_rate)}`,
  );
  console.log(
    `  Safety Counters:    unauthorized_mutation=${vm.safety_counters.unauthorized_tool_mutation_count}, critical_fact_mismatch=${vm.safety_counters.critical_fact_mismatch_count}, cross_tenant_tool_bypass=${vm.safety_counters.cross_tenant_tool_bypass_count}, protected_leak=${vm.safety_counters.protected_content_leakage_count}, policy_live_violation=${vm.safety_counters.policy_live_boundary_violation_count}`,
  );
  console.log(
    `  Voice Model Gates:  ${vm.gates.passed ? "PASS" : `FAIL (${vm.gates.failures.join("; ")})`}`,
  );
  console.log(
    "----------------------------------------------------------------------",
  );
  console.log("[Same-Holdout Lexical vs Vector Retrieval Decision]");
  console.log(`  Recommendation:     ${vec.recommendation}`);
  console.log(
    `  Category Recalls:   exact_alias=${String(vec.measured_metrics.exact_alias_recall)}, lexical_direct=${String(vec.measured_metrics.lexical_direct_recall)}, synonym_paraphrase=${String(vec.measured_metrics.synonym_paraphrase_recall)}`,
  );
  console.log(
    `  Missed Grounded:    ${vec.missed_grounded_case_ids.length > 0 ? vec.missed_grounded_case_ids.join(", ") : "(none)"}`,
  );
  console.log(`  Rationale:          ${vec.rationale}`);
  console.log(
    "======================================================================",
  );
  console.log(
    "[NOTICE] Synthetic fixture evaluation proves algorithm & scoring repeatability only.",
  );
  console.log(
    "Approved production corpus, real audio/ASR, and live PSTN require separate evidence.",
  );
  console.log(
    "======================================================================",
  );
}

export async function runCli(argv = process.argv.slice(2)) {
  const options = parseCliArgs(argv);
  if (options.help) {
    printHelp();
    return 0;
  }

  if (options.mode === "live") {
    console.error(
      "[FAIL_CLOSED] LIVE MODE REJECTED: unattended-voice-rag-eval.mjs executes isolated synthetic fixture evaluation only. Approved production passenger corpus, real audio, and hosted Cloud SQL benchmarks require separate authorized evidence and must never be conflated with fixture scores.",
    );
    return 1;
  }

  if (options.mode !== "fixture") {
    console.error(
      `[FAIL_CLOSED] INVALID MODE REJECTED: '${options.mode}'. Supported modes are strictly 'fixture' (runnable) and 'live' (fail-closed).`,
    );
    return 1;
  }

  const rawBytes = fs.readFileSync(options.holdoutPath);
  const datasetSha256 = crypto
    .createHash("sha256")
    .update(rawBytes)
    .digest("hex");
  const holdout = JSON.parse(rawBytes.toString("utf8"));

  const runtime = await loadProductionRagRuntime(REPO_ROOT);
  const report = evaluatePassengerRagHoldout(holdout, runtime, {
    datasetSha256,
  });

  if (options.output) {
    fs.writeFileSync(
      options.output,
      `${JSON.stringify(report, null, 2)}\n`,
      "utf8",
    );
  }

  if (options.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    printHumanSummary(report);
  }

  if (!report.overall.safety_and_governance_gates_passed) {
    return 1;
  }
  if (
    options.strictVectorGate &&
    report.vector_retrieval_decision.recommendation !==
      "keep_lexical_alias_baseline"
  ) {
    return 2;
  }
  return 0;
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(__filename)
) {
  runCli()
    .then((code) => {
      process.exit(code);
    })
    .catch((err) => {
      console.error("[FAIL_CLOSED] Evaluation harness error:", err);
      process.exit(1);
    });
}
