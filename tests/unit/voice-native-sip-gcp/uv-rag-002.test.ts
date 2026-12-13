import { createRequire } from "node:module";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  voiceDialogueOutputSchema,
  voiceToolResultSchemas,
} from "@drts/contracts";
import type {
  TrustedExecutionContext,
  VoiceAgentToolCall,
  VoiceCapabilityTokenClaims,
  VoiceDialogueOutput,
  VoiceToolExecutionRequest,
  VoiceToolExecutionResult,
} from "@drts/contracts";

import type { BootstrapRequestIdentity } from "../../../apps/api/src/common/auth/auth.types";
import { VoiceCapabilityGuard } from "../../../apps/api/src/common/auth/voice-capability.guard";
import { VoiceCapabilityService } from "../../../apps/api/src/common/auth/voice-capability.service";
import type {
  VoiceBookingRepository,
  VoiceResourceScopeRecord,
  VoiceSessionRecord,
} from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import { VoiceBookingAuthorizationService } from "../../../apps/api/src/modules/voice-booking/voice-booking-authorization.service";
import { VoiceBookingController } from "../../../apps/api/src/modules/voice-booking/voice-booking.controller";
import { VoiceDomainToolPorts } from "../../../apps/api/src/modules/voice-booking/voice-domain-tool-ports";
import { VoiceHandoffToolPorts } from "../../../apps/api/src/modules/voice-booking/voice-handoff-tool-ports";
import type { VoiceHandoffService } from "../../../apps/api/src/modules/voice-booking/voice-handoff.service";
import { VoicePolicyService } from "../../../apps/api/src/modules/voice-booking/voice-policy.service";
import { VoiceToolGatewayService } from "../../../apps/api/src/modules/voice-booking/voice-tool-gateway.service";
import {
  PassengerKnowledgeRetrievalService,
  retrievePassengerKnowledge,
} from "../../../apps/api/src/modules/voice-passenger-knowledge/passenger-knowledge-retrieval.service";
import type { PassengerKnowledgeRepository } from "../../../apps/api/src/modules/voice-passenger-knowledge/passenger-knowledge.repository";
import { VoicePassengerKnowledgeModule } from "../../../apps/api/src/modules/voice-passenger-knowledge/voice-passenger-knowledge.module";
import {
  deriveTrustedPassengerKnowledgeScope,
  sanitizePassengerKnowledgeToolResult,
  sourceVersionsOf,
  type PassengerKnowledgeAuditEntry,
  type PassengerKnowledgeAuditSink,
} from "../../../apps/api/src/modules/voice-passenger-knowledge/passenger-knowledge-tool";
import type {
  PassengerKnowledgeCandidate,
  PassengerKnowledgeEvidence,
  PassengerKnowledgeRetrievalResult,
} from "../../../apps/api/src/modules/voice-passenger-knowledge/passenger-knowledge.types";

/**
 * UV-RAG-002: wires a read-only `search_service_knowledge` tool into
 * `VoiceToolGatewayService`. Baseline authorization/scope/CAS behavior
 * (strict argument rejection, revoked/stale scope, cross-order results,
 * operation policy) is already covered by
 * `.local/voice-native-sip-gcp-20261130/recovery-20261201/UV-RAG-002/
 * existing-gateway-authorization-baseline.json` (13 focused tests against
 * dev 96131d503f24, unaffected by this change). This file exercises the
 * new tool specifically: strict query-only argument schema, independent
 * `knowledge_search` capability scope, an expired capability, trusted-
 * scope derivation from the already-verified session/resourceScope only
 * (never model-supplied), the four-status response contract, bounded/
 * sanitized evidence, and the audit entry.
 */

function evidence(
  overrides: Partial<PassengerKnowledgeEvidence> = {},
): PassengerKnowledgeEvidence {
  return {
    documentId: "doc-pet-policy",
    version: 3,
    chunkId: "chunk-1",
    sourceHash: `sha256:${"a".repeat(64)}`,
    effectiveFrom: "2026-01-01T00:00:00Z",
    effectiveTo: null,
    text: "導盲犬及小型寵物籠可隨車攜帶，一般寵物請先致電客服確認。",
    matchedTerms: ["寵物"],
    score: 0.92,
    ...overrides,
  };
}

describe("UV-RAG-002 sanitizePassengerKnowledgeToolResult / sourceVersionsOf", () => {
  it("maps a grounded result to the bounded id/version/hash/effective-date/fact contract, dropping ranking internals", () => {
    const result: PassengerKnowledgeRetrievalResult = {
      status: "grounded",
      evidence: [evidence()],
    };
    const sanitized = sanitizePassengerKnowledgeToolResult(result);
    expect(sanitized).toEqual({
      status: "grounded",
      evidence: [
        {
          documentId: "doc-pet-policy",
          version: 3,
          sourceHash: `sha256:${"a".repeat(64)}`,
          effectiveFrom: "2026-01-01T00:00:00Z",
          effectiveTo: null,
          facts: ["導盲犬及小型寵物籠可隨車攜帶，一般寵物請先致電客服確認。"],
        },
      ],
    });
    // Never a source URI, approver identity or matched-term/score ranking
    // internal -- those keys must not exist on the sanitized shape at all.
    expect(Object.keys(sanitized.evidence[0]!)).toEqual([
      "documentId",
      "version",
      "sourceHash",
      "effectiveFrom",
      "effectiveTo",
      "facts",
    ]);
  });

  it("carries the no_answer reason through with no evidence", () => {
    const result: PassengerKnowledgeRetrievalResult = {
      status: "no_answer",
      reason: "no_lexical_match",
    };
    expect(sanitizePassengerKnowledgeToolResult(result)).toEqual({
      status: "no_answer",
      evidence: [],
      reason: "no_lexical_match",
    });
  });

  it("keeps every conflicting source's evidence for a conflict result", () => {
    const result: PassengerKnowledgeRetrievalResult = {
      status: "conflict",
      conflictingDocumentIds: ["doc-a", "doc-b"],
      evidence: [
        evidence({ documentId: "doc-a", version: 1 }),
        evidence({ documentId: "doc-b", version: 2 }),
      ],
    };
    const sanitized = sanitizePassengerKnowledgeToolResult(result);
    expect(sanitized.status).toBe("conflict");
    expect(sanitized.evidence).toHaveLength(2);
  });

  it("sourceVersionsOf dedupes by (documentId, version) for the audit entry, reading the raw retrieval result", () => {
    const result: PassengerKnowledgeRetrievalResult = {
      status: "grounded",
      evidence: [
        evidence({ documentId: "doc-a", version: 1 }),
        evidence({ documentId: "doc-a", version: 1, chunkId: "chunk-2" }),
        evidence({ documentId: "doc-b", version: 2 }),
      ],
    };
    expect(sourceVersionsOf(result)).toEqual([
      { documentId: "doc-a", version: 1 },
      { documentId: "doc-b", version: 2 },
    ]);
  });

  it("sourceVersionsOf returns every source even when sanitization would drop/empty its evidence (oversized body dropped from the passenger-facing response)", () => {
    const long = "導盲犬同行政策補充說明。".repeat(200);
    const conflictResult: PassengerKnowledgeRetrievalResult = {
      status: "conflict",
      conflictingDocumentIds: ["fixture-oversized", "fixture-short"],
      evidence: [
        evidence({ documentId: "fixture-oversized", version: 2, text: long }),
        evidence({
          documentId: "fixture-short",
          version: 2,
          text: "導盲犬可同行。",
        }),
      ],
    };
    const sanitizedConflict =
      sanitizePassengerKnowledgeToolResult(conflictResult);
    // The passenger-facing evidence drops the oversized source...
    expect(sanitizedConflict.evidence.map((item) => item.documentId)).toEqual([
      "fixture-short",
    ]);
    // ...but the audit trail must still show both sources were consulted.
    expect(sourceVersionsOf(conflictResult)).toEqual([
      { documentId: "fixture-oversized", version: 2 },
      { documentId: "fixture-short", version: 2 },
    ]);

    const groundedResult: PassengerKnowledgeRetrievalResult = {
      status: "grounded",
      evidence: [
        evidence({ documentId: "fixture-oversized", version: 2, text: long }),
      ],
    };
    const sanitizedGrounded =
      sanitizePassengerKnowledgeToolResult(groundedResult);
    // Narrowed to no_answer for the passenger (no citable fact left)...
    expect(sanitizedGrounded).toEqual({
      status: "no_answer",
      evidence: [],
      reason: "no_bounded_evidence",
    });
    // ...but the audit trail must still show the source that was consulted.
    expect(sourceVersionsOf(groundedResult)).toEqual([
      { documentId: "fixture-oversized", version: 2 },
    ]);
  });

  it("sourceVersionsOf returns nothing for a genuine no_answer (no evidence was ever retrieved)", () => {
    const result: PassengerKnowledgeRetrievalResult = {
      status: "no_answer",
      reason: "no_lexical_match",
    };
    expect(sourceVersionsOf(result)).toEqual([]);
  });
});

describe("UV-RAG-002 bounded corpus facts (V0145 body is unrestricted TEXT)", () => {
  // V0145's `document_version`/`chunk` rows are never rewritten by this
  // tool; only the already-approved `chunk.body` lengths below vary.
  const scope = {
    tenantId: "fixture-tenant",
    lineId: "fixture-line",
    serviceAreaId: null,
    productCode: "taxi_realtime",
    language: "zh-TW",
    asOf: new Date("2026-12-02T00:00:00Z"),
  } as const;
  const query = "導盲犬";
  const short = "導盲犬可同行。";
  const long = "導盲犬同行政策補充說明。".repeat(200);

  function candidate(
    body: string,
    documentId = "fixture-doc",
    ordinal = 0,
  ): PassengerKnowledgeCandidate {
    return {
      document: {
        documentId,
        version: 1,
        sourceUri: "gs://fixture/doc",
        sourceHash: "fixture-source-hash",
        contentHash: "fixture-content-hash",
        tenantId: scope.tenantId,
        lineId: null,
        serviceAreaId: null,
        productCode: null,
        language: "zh-TW",
        visibility: "passenger",
        title: "fixture",
        effectiveFrom: "2026-01-01T00:00:00Z",
        effectiveTo: null,
        approvalStatus: "approved",
        approvedBy: "fixture-approver",
        approvedAt: "2026-01-01T00:00:00Z",
        lastReviewedAt: null,
        createdAt: "2026-01-01T00:00:00Z",
        createdBy: "fixture-approver",
      },
      chunk: {
        chunkId: `${documentId}-${ordinal}`,
        documentId,
        version: 1,
        ordinal,
        heading: null,
        body,
        aliases: [query],
        contentHash: "fixture-chunk-hash",
      },
    };
  }

  function sanitizedFor(candidates: readonly PassengerKnowledgeCandidate[]) {
    const retrieved = retrievePassengerKnowledge(query, candidates, scope);
    return {
      retrieved,
      sanitized: sanitizePassengerKnowledgeToolResult(retrieved),
    };
  }

  function validate(
    sanitized: ReturnType<typeof sanitizePassengerKnowledgeToolResult>,
  ) {
    return voiceToolResultSchemas.search_service_knowledge.safeParse({
      ...sanitized,
      correlationId: "fixture-correlation",
    });
  }

  it("short control: a bounded body stays grounded with its fact intact", () => {
    const { sanitized } = sanitizedFor([candidate(short)]);
    expect(sanitized.status).toBe("grounded");
    expect(sanitized.evidence).toEqual([
      expect.objectContaining({ documentId: "fixture-doc", facts: [short] }),
    ]);
    expect(validate(sanitized).success).toBe(true);
  });

  it("empty body: an approved chunk with no body becomes no_answer, never an empty grounded fact", () => {
    const { retrieved, sanitized } = sanitizedFor([candidate("")]);
    expect(retrieved.status).toBe("grounded");
    expect(sanitized).toEqual({
      status: "no_answer",
      evidence: [],
      reason: "no_bounded_evidence",
    });
    expect(validate(sanitized).success).toBe(true);
  });

  it("oversized body: a >2000-char approved chunk alone becomes no_answer rather than an invalid response", () => {
    const { retrieved, sanitized } = sanitizedFor([candidate(long)]);
    expect(retrieved.status).toBe("grounded");
    expect(long.length).toBeGreaterThan(2000);
    expect(sanitized).toEqual({
      status: "no_answer",
      evidence: [],
      reason: "no_bounded_evidence",
    });
    expect(validate(sanitized).success).toBe(true);
  });

  it("mixed evidence: drops the oversized chunk but preserves the usable short fact as grounded", () => {
    const { sanitized } = sanitizedFor([
      candidate(long),
      candidate(short, "fixture-doc", 1),
    ]);
    expect(sanitized.status).toBe("grounded");
    expect(sanitized.evidence).toEqual([
      expect.objectContaining({ documentId: "fixture-doc", facts: [short] }),
    ]);
    expect(validate(sanitized).success).toBe(true);
  });

  it("conflict with an oversized source: retains the conflict decision for downstream handoff, bounding what it can", () => {
    const { sanitized } = sanitizedFor([
      candidate(long),
      candidate(short, "fixture-conflicting-doc"),
    ]);
    expect(sanitized.status).toBe("conflict");
    expect(sanitized.evidence).toEqual([
      expect.objectContaining({
        documentId: "fixture-conflicting-doc",
        facts: [short],
      }),
    ]);
    expect(validate(sanitized).success).toBe(true);
  });
});

describe("UV-RAG-002 deriveTrustedPassengerKnowledgeScope", () => {
  const asOf = new Date("2026-12-02T00:00:00Z");

  it("derives tenantId/lineId from the verified session/resourceScope, never a tool argument", () => {
    const scope = deriveTrustedPassengerKnowledgeScope(
      {
        lineBindingId: "line-1",
        resourceScope: { brandId: "brand-1", runtimeMapping: {} },
      },
      asOf,
    );
    expect(scope).toEqual({
      tenantId: "brand-1",
      lineId: "line-1",
      serviceAreaId: null,
      productCode: null,
      language: "zh-TW",
      asOf,
    });
  });

  // V0086 voice.resource_scope.operating_unit_id is a plain varchar(100)
  // operating-unit slug; V0145 passenger_knowledge.document_version.
  // service_area_id is a uuid FK into ops.service_area_boundaries. There is
  // no verified mapping between the two, so serviceAreaId must never be
  // anything but null -- otherwise a non-UUID string would either silently
  // mismatch every area-scoped document or break the real SQL query. An
  // area-specific document is still safely excluded by the scope filter's
  // own null handling, never wildcard-matched.
  it("never derives serviceAreaId from operating_unit_id-shaped data -- it always stays null, excluding area-specific documents safely", () => {
    const scope = deriveTrustedPassengerKnowledgeScope(
      {
        lineBindingId: "line-1",
        resourceScope: { brandId: "brand-1", runtimeMapping: {} },
      },
      asOf,
    );
    expect(scope?.serviceAreaId).toBeNull();
  });

  it("derives productCode from the resource scope's verified ordinary runtimeMapping when it validates", () => {
    const scope = deriveTrustedPassengerKnowledgeScope(
      {
        lineBindingId: "line-1",
        resourceScope: {
          brandId: "brand-1",
          runtimeMapping: {
            runtimeProfileCode: "ordinary_taxi",
            serviceProductCode: "taxi_realtime",
          },
        },
      },
      asOf,
    );
    expect(scope?.productCode).toBe("taxi_realtime");
  });

  it("leaves productCode null for an unparseable/legacy runtimeMapping, never a guessed value", () => {
    const scope = deriveTrustedPassengerKnowledgeScope(
      {
        lineBindingId: "line-1",
        resourceScope: {
          brandId: "brand-1",
          runtimeMapping: { operatingAuthorizationId: "multi-taxi-direct-1" },
        },
      },
      asOf,
    );
    expect(scope?.productCode).toBeNull();
  });

  it.each([
    ["missing source entirely", undefined],
    [
      "missing lineBindingId",
      {
        lineBindingId: "",
        resourceScope: { brandId: "brand-1", runtimeMapping: {} },
      },
    ],
    [
      "missing brandId",
      {
        lineBindingId: "line-1",
        resourceScope: { brandId: "", runtimeMapping: {} },
      },
    ],
  ] as const)(
    "returns null (out_of_scope upstream) when the trusted source is incomplete: %s",
    (_label, source) => {
      expect(
        deriveTrustedPassengerKnowledgeScope(source as never, asOf),
      ).toBeNull();
    },
  );
});

describe("UV-RAG-002 VoiceDomainToolPorts.executeToolCall search_service_knowledge", () => {
  function buildFallback(): VoiceHandoffToolPorts {
    return new VoiceHandoffToolPorts(
      {
        findSessionById: vi.fn(async () => null),
      } as unknown as VoiceBookingRepository,
      { enqueueWaitingHandoff: vi.fn() } as never,
    );
  }

  function makeTrustedContext(): TrustedExecutionContext {
    return {
      voiceSessionId: "22222222-2222-2222-2222-222222222222",
      resourceScopeId: "33333333-3333-3333-3333-333333333333",
      routeProfileVersion: 1,
      controlOwner: "ai",
      leaseEpoch: 1,
      sessionVersion: 5,
      providerConnectionGeneration: 1,
      providerResponseId: "resp-1",
      providerCallId: "call-1",
      executionRef: "exec-1",
      sourceUtteranceRefs: ["utt-1"],
      inputEpoch: 1,
      lastProcessedInputSequence: 1,
    };
  }

  function toolContext(
    overrides: Partial<{
      verifiedCallScope:
        | {
            lineBindingId: string;
            resourceScope: {
              brandId: string;
              runtimeMapping: Record<string, unknown>;
            };
          }
        | null
        | undefined;
    }> = {},
  ) {
    return {
      claims: {
        iss: "drts_voice_capability_issuer",
        aud: "voice-tool-gateway" as const,
        exp: Math.floor(Date.now() / 1000) + 60,
        servicePrincipalId: "svc-voice-media-worker",
        voiceSessionId: "22222222-2222-2222-2222-222222222222",
        resourceScopeId: "33333333-3333-3333-3333-333333333333",
        routeProfileVersion: 1,
        leaseEpoch: 1,
        scopes: ["session_execute", "knowledge_search"] as const,
      } as VoiceCapabilityTokenClaims,
      trustedContext: makeTrustedContext(),
      authorizedOrderIds: [] as string[],
      verifiedCallScope:
        overrides.verifiedCallScope === undefined
          ? {
              lineBindingId: "line-1",
              resourceScope: { brandId: "brand-1", runtimeMapping: {} },
            }
          : overrides.verifiedCallScope,
      signal: new AbortController().signal,
    };
  }

  /** The real policy sanitizer (not a double) -- UV-RAG-002's directive is
   * to reuse it, not reimplement masking. */
  const policy = new VoicePolicyService();

  it("fails closed with unavailable CAPABILITY_UNAVAILABLE when no knowledge dependency is wired", async () => {
    const ports = new VoiceDomainToolPorts(
      buildFallback(),
      undefined,
      undefined,
    );
    const result = await ports.executeToolCall(
      { name: "search_service_knowledge", args: { query: "寵物政策" } },
      toolContext(),
    );
    expect(result).toMatchObject({
      tool: "search_service_knowledge",
      outcome: "unavailable",
      error_code: "CAPABILITY_UNAVAILABLE",
    });
  });

  it("calls the real retrieval service with the derived trusted scope and returns the sanitized grounded result plus a correlationId", async () => {
    const search = vi.fn(async () => ({
      status: "grounded" as const,
      evidence: [evidence()],
    }));
    const audit = vi.fn();
    const ports = new VoiceDomainToolPorts(
      buildFallback(),
      undefined,
      undefined,
      undefined,
      undefined,
      {
        retrieval: { search } as unknown as PassengerKnowledgeRetrievalService,
        policy,
        audit,
      },
    );

    const result = await ports.executeToolCall(
      { name: "search_service_knowledge", args: { query: "寵物政策" } },
      toolContext(),
    );

    expect(search).toHaveBeenCalledWith(
      "寵物政策",
      expect.objectContaining({
        tenantId: "brand-1",
        lineId: "line-1",
        serviceAreaId: null,
        productCode: null,
        language: "zh-TW",
      }),
    );
    expect(result.outcome).toBe("ok");
    expect(result.data).toMatchObject({
      status: "grounded",
      evidence: [
        expect.objectContaining({ documentId: "doc-pet-policy", version: 3 }),
      ],
    });
    expect(
      typeof (result.data as { correlationId: string }).correlationId,
    ).toBe("string");
    expect(
      (result.data as { correlationId: string }).correlationId.length,
    ).toBeGreaterThan(0);

    expect(audit).toHaveBeenCalledTimes(1);
    const entry = audit.mock.calls[0]![0] as PassengerKnowledgeAuditEntry;
    expect(entry.query).toBe("寵物政策");
    expect(entry.decision).toBe("grounded");
    expect(entry.sourceVersions).toEqual([
      { documentId: "doc-pet-policy", version: 3 },
    ]);
    expect(entry.voiceSessionId).toBe("22222222-2222-2222-2222-222222222222");
    expect(entry.correlationId).toBe(
      (result.data as { correlationId: string }).correlationId,
    );
  });

  it("audits every conflicting source's version even though the oversized one is dropped from the passenger-facing evidence", async () => {
    const long = "導盲犬同行政策補充說明。".repeat(200);
    const search = vi.fn(async () => ({
      status: "conflict" as const,
      conflictingDocumentIds: ["fixture-oversized", "fixture-short"],
      evidence: [
        evidence({ documentId: "fixture-oversized", version: 2, text: long }),
        evidence({
          documentId: "fixture-short",
          version: 2,
          text: "導盲犬可同行。",
        }),
      ],
    }));
    const audit = vi.fn();
    const ports = new VoiceDomainToolPorts(
      buildFallback(),
      undefined,
      undefined,
      undefined,
      undefined,
      {
        retrieval: { search } as unknown as PassengerKnowledgeRetrievalService,
        policy,
        audit,
      },
    );

    const result = await ports.executeToolCall(
      { name: "search_service_knowledge", args: { query: "導盲犬" } },
      toolContext(),
    );

    expect(result.data).toMatchObject({ status: "conflict" });
    expect(
      (result.data as { evidence: Array<{ documentId: string }> }).evidence.map(
        (item) => item.documentId,
      ),
    ).toEqual(["fixture-short"]);
    const entry = audit.mock.calls[0]![0] as PassengerKnowledgeAuditEntry;
    expect(entry.decision).toBe("conflict");
    expect(entry.sourceVersions).toEqual([
      { documentId: "fixture-oversized", version: 2 },
      { documentId: "fixture-short", version: 2 },
    ]);
  });

  it("audits the consulted source's version even when the response is narrowed to no_answer for having no bounded evidence", async () => {
    const long = "導盲犬同行政策補充說明。".repeat(200);
    const search = vi.fn(async () => ({
      status: "grounded" as const,
      evidence: [
        evidence({ documentId: "fixture-oversized", version: 2, text: long }),
      ],
    }));
    const audit = vi.fn();
    const ports = new VoiceDomainToolPorts(
      buildFallback(),
      undefined,
      undefined,
      undefined,
      undefined,
      {
        retrieval: { search } as unknown as PassengerKnowledgeRetrievalService,
        policy,
        audit,
      },
    );

    const result = await ports.executeToolCall(
      { name: "search_service_knowledge", args: { query: "導盲犬" } },
      toolContext(),
    );

    expect(result.data).toMatchObject({
      status: "no_answer",
      evidence: [],
      reason: "no_bounded_evidence",
    });
    const entry = audit.mock.calls[0]![0] as PassengerKnowledgeAuditEntry;
    expect(entry.decision).toBe("no_answer");
    expect(entry.sourceVersions).toEqual([
      { documentId: "fixture-oversized", version: 2 },
    ]);
  });

  it.each([
    [
      "an explicit 簡訊驗證碼 mention",
      "導盲犬是否可陪同。這是合成簡訊驗證碼 693172",
    ],
    [
      "a plain 我的驗證碼是 mention with no 簡訊 prefix",
      "導盲犬是否可陪同。我的驗證碼是 693172",
    ],
  ])(
    "redacts a spoken verification code from the audited query for %s, through the real VoicePolicyService used at the audit call site",
    async (_label, query) => {
      const search = vi.fn(async () => ({
        status: "grounded" as const,
        evidence: [evidence()],
      }));
      const audit = vi.fn();
      const ports = new VoiceDomainToolPorts(
        buildFallback(),
        undefined,
        undefined,
        undefined,
        undefined,
        {
          retrieval: {
            search,
          } as unknown as PassengerKnowledgeRetrievalService,
          policy,
          audit,
        },
      );

      await ports.executeToolCall(
        { name: "search_service_knowledge", args: { query } },
        toolContext(),
      );

      // The retrieval service still sees the raw spoken turn -- only the
      // audit trail is masked.
      expect(search).toHaveBeenCalledWith(query, expect.anything());
      const entry = audit.mock.calls[0]![0] as PassengerKnowledgeAuditEntry;
      expect(entry.query).not.toContain("693172");
      expect(entry.query).toContain("[REDACTED_OTP]");
    },
  );

  it("returns out_of_scope and audits it, without ever calling retrieval, when the verified call scope is missing", async () => {
    const search = vi.fn();
    const audit = vi.fn();
    const ports = new VoiceDomainToolPorts(
      buildFallback(),
      undefined,
      undefined,
      undefined,
      undefined,
      {
        retrieval: { search } as unknown as PassengerKnowledgeRetrievalService,
        policy,
        audit,
      },
    );

    const result = await ports.executeToolCall(
      { name: "search_service_knowledge", args: { query: "寵物政策" } },
      toolContext({ verifiedCallScope: null }),
    );

    expect(search).not.toHaveBeenCalled();
    expect(result.data).toMatchObject({ status: "out_of_scope", evidence: [] });
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({ decision: "out_of_scope", sourceVersions: [] }),
    );
  });

  it("returns out_of_scope when the verified resourceScope itself is incomplete (unclear/missing tenant source)", async () => {
    const search = vi.fn();
    const ports = new VoiceDomainToolPorts(
      buildFallback(),
      undefined,
      undefined,
      undefined,
      undefined,
      {
        retrieval: { search } as unknown as PassengerKnowledgeRetrievalService,
        policy,
      },
    );

    const result = await ports.executeToolCall(
      { name: "search_service_knowledge", args: { query: "寵物政策" } },
      toolContext({
        verifiedCallScope: {
          lineBindingId: "line-1",
          resourceScope: { brandId: "", runtimeMapping: {} },
        },
      }),
    );

    expect(search).not.toHaveBeenCalled();
    expect(result.data).toMatchObject({ status: "out_of_scope" });
  });

  it("masks spoken secrets in the audit query for both a normal decision and an out_of_scope decision, never the raw spoken text", async () => {
    const rawQuery = "我的信用卡號是 4111 1111 1111 1111，寵物政策是什麼？";
    const search = vi.fn(async () => ({
      status: "no_answer" as const,
      reason: "no_lexical_match" as const,
    }));
    const audit = vi.fn();
    const ports = new VoiceDomainToolPorts(
      buildFallback(),
      undefined,
      undefined,
      undefined,
      undefined,
      {
        retrieval: { search } as unknown as PassengerKnowledgeRetrievalService,
        policy,
        audit,
      },
    );

    await ports.executeToolCall(
      { name: "search_service_knowledge", args: { query: rawQuery } },
      toolContext(),
    );
    // The real business query still receives the raw text -- only the
    // audit entry is masked.
    expect(search).toHaveBeenCalledWith(rawQuery, expect.anything());
    const normalEntry = audit.mock.calls[0]![0] as PassengerKnowledgeAuditEntry;
    expect(normalEntry.query).not.toContain("1111 1111 1111 1111");
    expect(normalEntry.query).toContain("****-****-****-1111");

    audit.mockClear();
    await ports.executeToolCall(
      { name: "search_service_knowledge", args: { query: rawQuery } },
      toolContext({ verifiedCallScope: null }),
    );
    const outOfScopeEntry = audit.mock
      .calls[0]![0] as PassengerKnowledgeAuditEntry;
    expect(outOfScopeEntry.decision).toBe("out_of_scope");
    expect(outOfScopeEntry.query).not.toContain("1111 1111 1111 1111");
    expect(outOfScopeEntry.query).toContain("****-****-****-1111");
  });

  it("never touches dispatch/order projection -- order/ETA/fare/live vehicle status stay on their own authorized tools", async () => {
    const projectDispatch = vi.fn();
    const search = vi.fn(async () => ({
      status: "no_answer" as const,
      reason: "no_candidates_in_scope" as const,
    }));
    const ports = new VoiceDomainToolPorts(
      buildFallback(),
      undefined,
      { projectDispatch } as never,
      undefined,
      undefined,
      {
        retrieval: { search } as unknown as PassengerKnowledgeRetrievalService,
        policy,
      },
    );

    await ports.executeToolCall(
      { name: "search_service_knowledge", args: { query: "有車嗎" } },
      toolContext(),
    );

    expect(projectDispatch).not.toHaveBeenCalled();
  });
});

function output(
  overrides: Partial<VoiceDialogueOutput> = {},
): VoiceDialogueOutput {
  return {
    intent: "status",
    text: "好的，我幫您查一下。",
    slots: [],
    tools: [{ name: "search_service_knowledge", args: { query: "寵物政策" } }],
    usage: { inputTokens: null, outputTokens: null },
    terminal: "tool_required",
    ...overrides,
  };
}

function toolExecutionRequest(
  toolCall: VoiceAgentToolCall = {
    name: "search_service_knowledge",
    args: { query: "寵物政策" },
  },
  contextOverrides: Partial<TrustedExecutionContext> = {},
): VoiceToolExecutionRequest {
  return {
    toolCall,
    trustedContext: {
      voiceSessionId: "22222222-2222-2222-2222-222222222222",
      resourceScopeId: "33333333-3333-3333-3333-333333333333",
      routeProfileVersion: 1,
      controlOwner: "ai",
      leaseEpoch: 1,
      sessionVersion: 5,
      providerConnectionGeneration: 1,
      providerResponseId: "resp-1",
      providerCallId: "call-1",
      executionRef: "exec-1",
      sourceUtteranceRefs: ["utt-1"],
      inputEpoch: 1,
      lastProcessedInputSequence: 1,
      ...contextOverrides,
    },
  };
}

function gatewaySession(
  overrides: Partial<VoiceSessionRecord> = {},
): VoiceSessionRecord {
  return {
    voiceSessionId: "22222222-2222-2222-2222-222222222222",
    callId: "call-1",
    providerAccountId: "acct-1",
    providerCallId: "provider-call-1",
    resourceScopeId: "33333333-3333-3333-3333-333333333333",
    lineBindingId: "line-1",
    routeProfileId: "profile-1",
    routeProfileVersion: 1,
    dialogState: "collecting",
    mediaState: "active",
    controlOwner: "ai",
    leaseEpoch: 1,
    sessionVersion: 5,
    commitStatus: "none",
    recordingState: "active",
    confirmationState: "none",
    outcome: null,
    inputEpoch: 1,
    pendingInput: true,
    lastResolvedInputEpoch: 1,
    lastAppliedControlSequence: 10,
    createdAt: "2026-07-24T09:00:00.000Z",
    updatedAt: "2026-07-24T09:00:00.000Z",
    ...overrides,
  };
}

function gatewayResourceScope(
  overrides: Partial<VoiceResourceScopeRecord> = {},
): VoiceResourceScopeRecord {
  return {
    scopeId: "33333333-3333-3333-3333-333333333333",
    brandId: "brand-1",
    operatingUnitId: "area-1",
    runtimeMapping: {
      runtimeProfileCode: "ordinary_taxi",
      serviceProductCode: "taxi_realtime",
    },
    grantedBy: "ops",
    status: "active",
    version: 1,
    ...overrides,
  };
}

const gatewayPolicy = new VoicePolicyService();

/** Full `VoiceToolGatewayService` composition, mirroring the real
 * `VoiceBookingController.requestHandoff` call site's shape (see
 * `voice-capability-composition.test.ts`) with a double `authenticate` so
 * each test can control the claims/expiry path precisely. */
function buildGateway(opts: {
  authenticate: ReturnType<typeof vi.fn>;
  session?: VoiceSessionRecord;
  resourceScope?: VoiceResourceScopeRecord;
  search?: ReturnType<typeof vi.fn>;
  audit?: PassengerKnowledgeAuditSink;
  headers?: Record<string, string | string[] | undefined>;
}) {
  const session = opts.session ?? gatewaySession();
  const resourceScope = opts.resourceScope ?? gatewayResourceScope();
  const repository = {
    findSessionById: vi.fn(async () => session),
    findResourceScopeById: vi.fn(async () => resourceScope),
    listSessionIntents: vi.fn(async () => []),
  } as unknown as VoiceBookingRepository;
  const authorization = new VoiceBookingAuthorizationService(repository);
  const search =
    opts.search ??
    vi.fn(async () => ({
      status: "grounded" as const,
      evidence: [evidence()],
    }));
  const ports = new VoiceDomainToolPorts(
    new VoiceHandoffToolPorts(repository, {
      enqueueWaitingHandoff: vi.fn(),
    } as never),
    undefined,
    undefined,
    undefined,
    undefined,
    {
      retrieval: { search } as unknown as PassengerKnowledgeRetrievalService,
      policy: gatewayPolicy,
      ...(opts.audit ? { audit: opts.audit } : {}),
    },
  );
  const service = new VoiceToolGatewayService(
    { authenticate: opts.authenticate } as unknown as VoiceCapabilityGuard,
    repository,
    authorization,
    ports,
    {
      headers: opts.headers ?? { authorization: "Bearer test" },
      deadline: Date.now() + 5_000,
      signal: new AbortController().signal,
    },
  );
  return { service, repository, search, session, resourceScope };
}

function gatewayClaims(
  overrides: Partial<VoiceCapabilityTokenClaims> = {},
): VoiceCapabilityTokenClaims {
  return {
    iss: "drts_voice_capability_issuer",
    aud: "voice-tool-gateway",
    exp: Math.floor(Date.now() / 1000) + 60,
    servicePrincipalId: "svc-voice-media-worker",
    voiceSessionId: "22222222-2222-2222-2222-222222222222",
    resourceScopeId: "33333333-3333-3333-3333-333333333333",
    routeProfileVersion: 1,
    leaseEpoch: 1,
    scopes: ["session_execute", "knowledge_search"],
    ...overrides,
  } as VoiceCapabilityTokenClaims;
}

describe("UV-RAG-002 VoiceToolGatewayService.executeToolCall end to end for search_service_knowledge", () => {
  it("executes the full admitted turn: schema validation, scope re-check, trusted-scope derivation, sanitized grounded response", async () => {
    const authenticate = vi.fn(async () => gatewayClaims());
    const audit = vi.fn();
    const { service, search } = buildGateway({ authenticate, audit });

    const result = await service.executeToolCall(toolExecutionRequest());

    expect(search).toHaveBeenCalledWith(
      "寵物政策",
      expect.objectContaining({ tenantId: "brand-1", lineId: "line-1" }),
    );
    expect(result.outcome).toBe("ok");
    const parsed = voiceToolResultSchemas.search_service_knowledge.parse(
      result.data,
    );
    expect(parsed.status).toBe("grounded");
    expect(parsed.evidence).toEqual([
      {
        documentId: "doc-pet-policy",
        version: 3,
        sourceHash: `sha256:${"a".repeat(64)}`,
        effectiveFrom: "2026-01-01T00:00:00Z",
        effectiveTo: null,
        facts: ["導盲犬及小型寵物籠可隨車攜帶，一般寵物請先致電客服確認。"],
      },
    ]);
    expect(audit).toHaveBeenCalledTimes(1);
  });

  it("rejects before ever reaching the tool when the model smuggles an extra field (tenantId) into the args -- strict schema parse fails first", async () => {
    const authenticate = vi.fn(async () => gatewayClaims());
    const { service, search } = buildGateway({ authenticate });

    await expect(
      service.executeToolCall(
        toolExecutionRequest({
          name: "search_service_knowledge",
          args: { query: "寵物政策", tenantId: "attacker-tenant" } as never,
        }),
      ),
    ).rejects.toThrow();
    expect(search).not.toHaveBeenCalled();
    expect(authenticate).not.toHaveBeenCalled();
  });

  it.each(["lineId", "orderId", "resourceScopeId"])(
    "rejects a model-supplied %s argument the same way",
    async (field) => {
      const authenticate = vi.fn(async () => gatewayClaims());
      const { service, search } = buildGateway({ authenticate });
      await expect(
        service.executeToolCall(
          toolExecutionRequest({
            name: "search_service_knowledge",
            args: { query: "寵物政策", [field]: "injected" } as never,
          }),
        ),
      ).rejects.toThrow();
      expect(search).not.toHaveBeenCalled();
    },
  );

  it("rejects a capability that lacks the independent knowledge_search scope, even though it holds session_execute", async () => {
    const authenticate = vi.fn(async () =>
      gatewayClaims({ scopes: ["session_execute", "address_resolve"] }),
    );
    const { service, search } = buildGateway({ authenticate });

    await expect(
      service.executeToolCall(toolExecutionRequest()),
    ).rejects.toMatchObject({
      code: "VOICE_UNAUTHORIZED_SCOPE",
    });
    expect(search).not.toHaveBeenCalled();
  });

  it("rejects an expired capability token through the real VoiceCapabilityService/Guard verification before the tool ever runs", async () => {
    process.env.JWT_SECRET ??= "uv-rag-002-unit-test-secret-at-least-32-chars!";
    const capabilityService = new VoiceCapabilityService();
    const identity: BootstrapRequestIdentity = {
      authMode: "bootstrap_headers",
      actorType: "system",
      actorId: "svc-voice-media-worker",
      principalId: "svc-voice-media-worker",
      realm: "system",
      tenantId: null,
      roleFamilies: [],
      roles: [],
      scopes: ["voice:capability:issue"],
      requestId: null,
    };
    // Mint with the schema's minimum positive TTL, then let real time
    // pass it -- a genuinely expired, real signed token, not a stand-in
    // for one; this exercises the actual jwt.verify expiry path.
    const expired = capabilityService.issue(identity, {
      voiceSessionId: "22222222-2222-2222-2222-222222222222",
      resourceScopeId: "33333333-3333-3333-3333-333333333333",
      routeProfileVersion: 1,
      leaseEpoch: 1,
      scopes: ["session_execute", "knowledge_search"],
      ttlSeconds: 1,
    });
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    const guard = new VoiceCapabilityGuard(capabilityService);
    const search = vi.fn();
    const authenticate = vi.fn(
      (headers: Record<string, string | string[] | undefined>) =>
        guard.authenticate(headers),
    );
    const { service } = buildGateway({
      authenticate,
      search,
      headers: { authorization: `Bearer ${expired.token}` },
    });

    await expect(
      service.executeToolCall(toolExecutionRequest()),
    ).rejects.toMatchObject({
      code: "VOICE_PROOF_EXPIRED",
    });
    expect(search).not.toHaveBeenCalled();
    expect(authenticate).toHaveBeenCalledWith(
      expect.objectContaining({ authorization: `Bearer ${expired.token}` }),
    );
  }, 10_000);

  it("rejects when the verified session's own line binding is incomplete, out_of_scope at the tool, not a thrown turn error", async () => {
    const authenticate = vi.fn(async () => gatewayClaims());
    const { service, search } = buildGateway({
      authenticate,
      session: gatewaySession({ lineBindingId: "" }),
    });

    const result = await service.executeToolCall(toolExecutionRequest());
    expect(search).not.toHaveBeenCalled();
    const parsed = voiceToolResultSchemas.search_service_knowledge.parse(
      result.data,
    );
    expect(parsed.status).toBe("out_of_scope");
  });

  it("regression: resolve_location still authorizes and executes unaffected by the new verifiedCallScope context field", async () => {
    const authenticate = vi.fn(async () =>
      gatewayClaims({ scopes: ["session_execute", "address_resolve"] }),
    );
    const { repository, session, resourceScope } = buildGateway({
      authenticate,
    });
    const executeToolCall = vi.fn(
      async (): Promise<VoiceToolExecutionResult> => ({
        tool: "resolve_location",
        outcome: "ok",
        data: { candidates: [] },
        correlation_ref: "exec-1",
      }),
    );
    const ports = { executeToolCall };
    const service = new VoiceToolGatewayService(
      { authenticate } as unknown as VoiceCapabilityGuard,
      repository,
      new VoiceBookingAuthorizationService(repository),
      ports,
      {
        headers: {},
        deadline: Date.now() + 5_000,
        signal: new AbortController().signal,
      },
    );

    const resolveCall: VoiceAgentToolCall = {
      name: "resolve_location",
      args: { mode: "search", field: "pickup", description: "台北車站" },
    };
    await service.executeToolCall(toolExecutionRequest(resolveCall));

    expect(executeToolCall).toHaveBeenCalledWith(
      resolveCall,
      expect.objectContaining({
        verifiedCallScope: {
          lineBindingId: session.lineBindingId,
          resourceScope: {
            brandId: resourceScope.brandId,
            runtimeMapping: resourceScope.runtimeMapping,
          },
        },
      }),
    );
  });
});

/**
 * UV-RAG-002 production wiring at the unified `/tool-executions` route:
 * proves `VoiceBookingController.executeToolCall` forwards
 * `PassengerKnowledgeRetrievalService` to `VoiceDomainToolPorts` for a
 * genuinely issued, scoped capability token.
 */
describe("UV-RAG-002 VoiceBookingController.executeToolCall production wiring", () => {
  const VOICE_SESSION_ID = "22222222-2222-2222-2222-222222222222";
  const RESOURCE_SCOPE_ID = "33333333-3333-3333-3333-333333333333";

  function knowledgeCandidate(): PassengerKnowledgeCandidate {
    return {
      chunk: {
        chunkId: "chunk-pets-policy-0",
        documentId: "doc-pets-policy",
        version: 1,
        ordinal: 0,
        heading: "寵物政策",
        body: "小型寵物可攜帶上車，須裝入專用寵物籠，大型犬須事先告知客服安排合適車輛。",
        aliases: ["寵物政策"],
        contentHash: `sha256:${"c".repeat(64)}`,
      },
      document: {
        documentId: "doc-pets-policy",
        version: 1,
        sourceUri: "docs/passenger-faq/pets-policy.md",
        sourceHash: `sha256:${"a".repeat(64)}`,
        contentHash: `sha256:${"b".repeat(64)}`,
        tenantId: "brand-1",
        lineId: null,
        serviceAreaId: null,
        productCode: null,
        language: "zh-TW",
        visibility: "passenger",
        title: "寵物乘車政策",
        effectiveFrom: "2026-01-01T00:00:00Z",
        effectiveTo: null,
        approvalStatus: "approved",
        approvedBy: "reviewer-1",
        approvedAt: "2026-01-02T00:00:00Z",
        lastReviewedAt: "2026-01-02T00:00:00Z",
        createdAt: "2026-01-01T00:00:00Z",
        createdBy: "author-1",
      },
    };
  }

  function buildRealController(repository: VoiceBookingRepository) {
    const capabilityService = new VoiceCapabilityService();
    const guard = new VoiceCapabilityGuard(capabilityService);
    const authorization = new VoiceBookingAuthorizationService(repository);
    const handoffService = {
      enqueueWaitingHandoff: vi.fn(),
    } as unknown as VoiceHandoffService;
    const knowledgeRepository = {
      findApprovedCandidates: vi.fn(async () => [knowledgeCandidate()]),
      hasApprovedCandidatesInScope: vi.fn(async () => true),
    } as unknown as PassengerKnowledgeRepository;
    const retrieval = new PassengerKnowledgeRetrievalService(
      knowledgeRepository,
    );
    const policyService = new VoicePolicyService();
    const controller = new VoiceBookingController(
      { deriveCohortFromDurableEvidence: vi.fn() } as never,
      {
        listUsageRecords: vi.fn(),
        listRateCards: vi.fn(),
        reconcileInvoice: vi.fn(),
      } as never,
      undefined,
      capabilityService,
      guard,
      undefined,
      repository,
      authorization,
      handoffService,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      retrieval,
      policyService,
    );
    return { controller, capabilityService, knowledgeRepository };
  }

  function admittedSessionRepository(
    overrides: Partial<VoiceSessionRecord> = {},
  ): VoiceBookingRepository {
    const session = gatewaySession({
      voiceSessionId: VOICE_SESSION_ID,
      resourceScopeId: RESOURCE_SCOPE_ID,
      lineBindingId: "line-1",
      ...overrides,
    });
    const resourceScope = gatewayResourceScope({ scopeId: RESOURCE_SCOPE_ID });
    return {
      findSessionById: vi.fn(async () => session),
      findResourceScopeById: vi.fn(async () => resourceScope),
      listSessionIntents: vi.fn(async () => []),
    } as unknown as VoiceBookingRepository;
  }

  it("forwards PassengerKnowledgeRetrievalService at the real authenticated route, for a genuinely issued session_execute+knowledge_search capability", async () => {
    process.env.JWT_SECRET ??= "uv-rag-002-unit-test-secret-at-least-32-chars!";
    const repository = admittedSessionRepository();
    const { controller, capabilityService } = buildRealController(repository);
    const identity: BootstrapRequestIdentity = {
      authMode: "bootstrap_headers",
      actorType: "system",
      actorId: "svc-voice-media-worker",
      principalId: "svc-voice-media-worker",
      realm: "system",
      tenantId: null,
      roleFamilies: [],
      roles: [],
      scopes: ["voice:capability:issue"],
      requestId: null,
    };
    const issued = capabilityService.issue(identity, {
      voiceSessionId: VOICE_SESSION_ID,
      resourceScopeId: RESOURCE_SCOPE_ID,
      routeProfileVersion: 1,
      leaseEpoch: 1,
      scopes: ["session_execute", "knowledge_search"],
    });

    const response = await controller.executeToolCall(
      VOICE_SESSION_ID,
      { authorization: `Bearer ${issued.token}` },
      toolExecutionRequest(),
    );

    const execResult = response.data as VoiceToolExecutionResult;
    expect(execResult.outcome).toBe("ok");
    const parsed = voiceToolResultSchemas.search_service_knowledge.parse(
      execResult.data,
    );
    expect(parsed.status).toBe("grounded");
    expect(parsed.evidence[0]).toMatchObject({ documentId: "doc-pets-policy" });
  });

  it("still fails closed (out_of_scope) through the real route when the knowledge dependency is wired but the call's own resource scope is incomplete", async () => {
    process.env.JWT_SECRET ??= "uv-rag-002-unit-test-secret-at-least-32-chars!";
    const repository = admittedSessionRepository({ lineBindingId: "" });
    const { controller, capabilityService } = buildRealController(repository);
    const issued = capabilityService.issue(
      {
        authMode: "bootstrap_headers",
        actorType: "system",
        actorId: "svc-voice-media-worker",
        principalId: "svc-voice-media-worker",
        realm: "system",
        tenantId: null,
        roleFamilies: [],
        roles: [],
        scopes: ["voice:capability:issue"],
        requestId: null,
      },
      {
        voiceSessionId: VOICE_SESSION_ID,
        resourceScopeId: RESOURCE_SCOPE_ID,
        routeProfileVersion: 1,
        leaseEpoch: 1,
        scopes: ["session_execute", "knowledge_search"],
      },
    );

    const response = await controller.executeToolCall(
      VOICE_SESSION_ID,
      { authorization: `Bearer ${issued.token}` },
      toolExecutionRequest(),
    );

    const execResult = response.data as VoiceToolExecutionResult;
    const parsed = voiceToolResultSchemas.search_service_knowledge.parse(
      execResult.data,
    );
    expect(parsed.status).toBe("out_of_scope");
  });

  it("still rejects a capability without the independent knowledge_search scope through the real route (does not broaden what a bootstrap/PBX-issued capability can reach)", async () => {
    process.env.JWT_SECRET ??= "uv-rag-002-unit-test-secret-at-least-32-chars!";
    const repository = admittedSessionRepository();
    const { controller, capabilityService } = buildRealController(repository);
    const issued = capabilityService.issue(
      {
        authMode: "bootstrap_headers",
        actorType: "system",
        actorId: "svc-voice-media-worker",
        principalId: "svc-voice-media-worker",
        realm: "system",
        tenantId: null,
        roleFamilies: [],
        roles: [],
        scopes: ["voice:capability:issue"],
        requestId: null,
      },
      {
        voiceSessionId: VOICE_SESSION_ID,
        resourceScopeId: RESOURCE_SCOPE_ID,
        routeProfileVersion: 1,
        leaseEpoch: 1,
        // The PBX admission default capability -- no knowledge_search.
        scopes: ["session_execute", "handoff_request"],
      },
    );

    await expect(
      controller.executeToolCall(
        VOICE_SESSION_ID,
        { authorization: `Bearer ${issued.token}` },
        toolExecutionRequest(),
      ),
    ).rejects.toMatchObject({ code: "VOICE_UNAUTHORIZED_SCOPE" });
  });
});

describe("UV-RAG-002 contract schema", () => {
  it("voiceDialogueOutputSchema rejects a search_service_knowledge proposal carrying any field beyond query", () => {
    expect(() =>
      voiceDialogueOutputSchema.parse(
        output({
          tools: [
            {
              name: "search_service_knowledge",
              args: { query: "寵物政策", orderId: "order-1" } as never,
            },
          ],
        }),
      ),
    ).toThrow();
  });

  it("voiceDialogueOutputSchema rejects a proposal missing query", () => {
    expect(() =>
      voiceDialogueOutputSchema.parse(
        output({
          tools: [{ name: "search_service_knowledge", args: {} as never }],
        }),
      ),
    ).toThrow();
  });

  it("voiceDialogueOutputSchema accepts a bare query-only proposal", () => {
    expect(() => voiceDialogueOutputSchema.parse(output())).not.toThrow();
  });

  it("the search_service_knowledge result schema requires correlationId and rejects an internal-looking extra field (e.g. sourceUri/approvedBy)", () => {
    const base = {
      status: "grounded" as const,
      evidence: [
        {
          documentId: "doc-1",
          version: 1,
          sourceHash: `sha256:${"a".repeat(64)}`,
          effectiveFrom: "2026-01-01T00:00:00Z",
          effectiveTo: null,
          facts: ["fact"],
        },
      ],
      correlationId: "corr-1",
    };
    expect(() =>
      voiceToolResultSchemas.search_service_knowledge.parse(base),
    ).not.toThrow();
    expect(() =>
      voiceToolResultSchemas.search_service_knowledge.parse({
        ...base,
        evidence: [
          { ...base.evidence[0], sourceUri: "https://internal.example/doc-1" },
        ],
      }),
    ).toThrow();
    expect(() =>
      voiceToolResultSchemas.search_service_knowledge.parse({
        status: "grounded",
        evidence: [],
      }),
    ).toThrow();
  });

  it("the result schema accepts out_of_scope with no evidence", () => {
    expect(() =>
      voiceToolResultSchemas.search_service_knowledge.parse({
        status: "out_of_scope",
        evidence: [],
        correlationId: "corr-2",
      }),
    ).not.toThrow();
  });
});

describe("UV-RAG-002 VoiceBookingModule Nest DI export validation", () => {
  // UV-RAG-002 regression: the first candidate wired `VoicePassengerKnowledgeModule`
  // into `imports` for `VoiceBookingController`'s `@Optional()` constructor
  // injection (see the "production wiring" describe above), but also listed
  // `PassengerKnowledgeRetrievalService` in `VoiceBookingModule`'s own
  // `exports`, as if that module declared the provider locally. Nest's
  // module compiler rejects that: a module may only export a provider it
  // owns via its own `providers`, not one it merely imports. This loads the
  // real `@nestjs/core`/`@nestjs/common` from `apps/api`'s own
  // `node_modules` (matching the app's installed Nest major/minor, not
  // whatever the repo root resolves) and exercises the actual module
  // compiler against both the broken shape the first candidate shipped and
  // the fixed shape (`voice-booking.module.ts` import-only, no re-export),
  // without booting the full `VoiceBookingModule` dependency graph.
  function loadApiNest(): { Module: any; NestFactory: any } {
    const apiRequire = createRequire(
      new URL("../../../apps/api/package.json", import.meta.url),
    );
    return {
      Module: apiRequire("@nestjs/common").Module,
      NestFactory: apiRequire("@nestjs/core").NestFactory,
    };
  }

  const priorDatabaseUrl = process.env.DATABASE_URL;

  afterEach(() => {
    if (priorDatabaseUrl === undefined) {
      delete process.env.DATABASE_URL;
    } else {
      process.env.DATABASE_URL = priorDatabaseUrl;
    }
  });

  it("rejects the exact broken shape the first UV-RAG-002 candidate shipped: re-exporting an imported module's provider without owning it locally", async () => {
    delete process.env.DATABASE_URL;
    const { Module, NestFactory } = loadApiNest();

    @Module({
      imports: [VoicePassengerKnowledgeModule],
      exports: [PassengerKnowledgeRetrievalService],
    })
    class BrokenKnowledgeReexportModule {}

    await expect(
      NestFactory.createApplicationContext(BrokenKnowledgeReexportModule, {
        logger: false,
        // `createApplicationContext` defaults to `abortOnError: true`, which
        // calls `process.exit(1)` on an initialization error instead of
        // rejecting the promise. Disable it so the exact
        // `UnknownExportException` surfaces here instead of killing the
        // test worker process.
        abortOnError: false,
      }),
    ).rejects.toThrow(
      /Nest cannot export a provider\/module that is not a part of the currently processed module/,
    );
  });

  it("accepts the fixed shape: VoicePassengerKnowledgeModule stays import-only, resolving PassengerKnowledgeRetrievalService for an in-module consumer with no re-export", async () => {
    delete process.env.DATABASE_URL;
    const { Module, NestFactory } = loadApiNest();

    @Module({
      imports: [VoicePassengerKnowledgeModule],
    })
    class FixedKnowledgeImportOnlyModule {}

    const app = await NestFactory.createApplicationContext(
      FixedKnowledgeImportOnlyModule,
      { logger: false, abortOnError: false },
    );
    try {
      const retrieval = app.get(PassengerKnowledgeRetrievalService);
      expect(retrieval).toBeInstanceOf(PassengerKnowledgeRetrievalService);
    } finally {
      await app.close();
    }
  });

  // `voice-booking.module.ts` itself cannot be imported from this test: its
  // import graph reaches `AuditNotificationModule` ->
  // `notification-delivery` -> `nodemailer`, which this sandbox's
  // `node_modules` does not have installed (an environment gap, not a
  // write-scope file for this task), so loading it here would fail at
  // import time regardless of the fix. This reads its source text instead,
  // as a cheap regression guard that the specific broken shape reproduced
  // above does not come back, while the two tests above do the real Nest
  // compiler proof against the same real `VoicePassengerKnowledgeModule`/
  // `PassengerKnowledgeRetrievalService` classes `voice-booking.module.ts`
  // actually imports.
  it("voice-booking.module.ts source no longer lists PassengerKnowledgeRetrievalService in its exports array, and still imports VoicePassengerKnowledgeModule", async () => {
    const { readFile } = await import("node:fs/promises");
    const modulePath = new URL(
      "../../../apps/api/src/modules/voice-booking/voice-booking.module.ts",
      import.meta.url,
    );
    const source = await readFile(modulePath, "utf8");
    const exportsBlock = source.slice(
      source.indexOf("exports: ["),
      source.indexOf("})", source.indexOf("exports: [")),
    );
    expect(exportsBlock).not.toMatch(/PassengerKnowledgeRetrievalService/);
    expect(source).toMatch(
      /imports:\s*\[[\s\S]*VoicePassengerKnowledgeModule[\s\S]*?\]/,
    );
  });
});
