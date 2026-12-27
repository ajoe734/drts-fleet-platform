// Offline controller-bound SIP preflight verification for VOICE-E2E-LIVE-PROVIDER-001-DEV-7.
// Uses synthetic controller fixtures only. Never imported by any hosted entrypoint.
import assert from "node:assert/strict";
import { Socket } from "node:net";
import { after, mock, test } from "node:test";
import { loadCaseMap } from "../case-map/case-map.mjs";
import { preflightApprovedD2 } from "../ci/d2-approval.mjs";
import {
  LIVE,
  artifactRef,
  digestBytes,
  fixtureSha256,
  manifestBytes,
  manifestSha256,
} from "../evidence/format.mjs";
import { reserveRunBudget } from "../../../../tools/voice-d2-live-provider/budget-and-privacy.mjs";
import {
  PINNED_PRICED_PROFILES,
  preflightProvider,
  pricingSha256,
} from "./preflight.mjs";
import {
  inspectSipCase,
  inspectSipWithReadonlyProbe,
  preflightSipBudget,
  sipBudgetSpecBytes,
  sipBudgetSpecSha256,
} from "./sip-budget.mjs";

const offline = () => assert.fail("unexpected network activity");
const fetchGuard = mock.method(globalThis, "fetch", offline);
const socketGuard = mock.method(Socket.prototype, "connect", offline);
after(() => {
  mock.restoreAll();
  assert.equal(fetchGuard.mock.callCount(), 0);
  assert.equal(socketGuard.mock.callCount(), 0);
});

const USD = 1_000_000;
const CI_TASK = "VOICE-E2E-CI-001";
const SIP_TASK = "VOICE-E2E-LIVE-PROVIDER-001-DEV-7";
const candidateSha = "ab".repeat(20);
const now = "2026-12-26T12:00:00.000Z";
const validFrom = "2026-12-26T11:00:00.000Z";
const validUntil = "2026-12-26T13:00:00.000Z";
const id = (label) => digestBytes("fixture:" + label);
const modules = Buffer.from("synthetic PBX manifest");
const current = { runId: 9_000, attempt: 1 };
const owner = { login: "ajoe734", id: 169176954 };
const { cases: catalogue } = loadCaseMap();

function proposal(costCeilingUsdMicros = 5 * USD) {
  return {
    cases: ["VA-R03"],
    projectIdHash: id("project"),
    runnerIdHash: id("runner"),
    runtimePrincipalHash: id("principal"),
    dataScope: "isolated_synthetic",
    validFrom,
    validUntil,
    scope: {
      candidateSha,
      candidateIdHash: id("candidate"),
      apiImageDigest: "sha256:" + id("api"),
      workerImageDigest: "sha256:" + id("worker"),
      pbxPackageDigest: "sha256:" + id("pbx"),
      pbxModuleManifest: artifactRef(digestBytes(modules)),
      schemaVersion: "1",
      migrationSha256: id("migration"),
      fixtureSha256,
      dataSha256: id("data"),
      configSha256: id("config"),
      corpusSha256: id("corpus"),
      promptSha256: id("prompt"),
      toolSchemaSha256: id("tools"),
      environment: "isolated_hosted",
      runNamespaceHash: id("namespace"),
      evidenceClass: LIVE,
      provider: "gemini_live",
      model: "gemini-live-2.5-flash-native-audio",
      region: "us-central1",
      protocol: "v1beta1",
      profile: LIVE,
      audioProfile: {
        codec: "PCMU",
        sampleRateHz: 8000,
        channels: 1,
        packetizationMs: 20,
      },
      costCeilingUsdMicros,
      pricingSha256,
    },
  };
}

function githubEnvironment() {
  return {
    id: 32109693788,
    node_id: "EN_kwDOSAWuXc8AAAAHeeMLXA",
    name: "voice-audio-d2",
    created_at: "2026-12-25T09:55:38Z",
    updated_at: "2026-12-25T09:55:38Z",
    can_admins_bypass: true,
    protection_rules: [
      {
        id: 78154491,
        type: "required_reviewers",
        prevent_self_review: false,
        reviewers: [
          { type: "User", reviewer: { ...owner, type: "User", node_id: "U" } },
        ],
      },
    ],
    deployment_branch_policy: null,
  };
}

function past(runId, reserved, { settled, receipt, staged, ...change } = {}) {
  const record = {
    version: 1,
    taskId: CI_TASK,
    runId,
    attempt: 1,
    candidateSha,
    reservedUsdMicros: reserved,
    ...(settled === undefined ? {} : { settledUsdMicros: settled }),
    ...change,
  };
  if (settled === undefined || receipt === false) return { record };
  const bytes = manifestBytes(record);
  record.settlementReceipt = artifactRef(digestBytes(bytes));
  return staged === false ? { record } : { record, bytes };
}

function ledger(entries) {
  return {
    readAt: now,
    runs: [
      ...entries.map(({ record }) => ({
        runId: record.runId,
        attempt: record.attempt,
        recordSha256: manifestSha256(record),
      })),
      { ...current },
    ],
    records: entries.map(({ record }) => record),
    receipts: new Map(
      entries
        .filter(({ bytes }) => bytes)
        .map(({ record, bytes }) => [record.settlementReceipt.uri, bytes]),
    ),
  };
}

function fixture({ entries = [], run = proposal() } = {}) {
  const receipt = {
    version: 1,
    taskId: "VOICE-E2E-LIVE-PROVIDER-001",
    decision: "approved",
    approverIdHash: id("approver"),
    run: structuredClone(run),
  };
  const executionAuthorization = artifactRef(manifestSha256(receipt));
  return {
    request: {
      candidateSha,
      profile: LIVE,
      provider: { run, output: [] },
    },
    control: {
      hosted: {
        event: "workflow_dispatch",
        candidateSha,
        checkoutSha: candidateSha,
        provider: { now, receipt, executionAuthorization },
        pricing: { sha256: pricingSha256, validFrom, validUntil },
        artifacts: new Map([
          [executionAuthorization.uri, manifestBytes(receipt)],
          [run.scope.pbxModuleManifest.uri, modules],
        ]),
      },
      run: { ...current },
      approval: {
        taskId: CI_TASK,
        approverIdHash: receipt.approverIdHash,
        authorizationSha256: executionAuthorization.sha256,
        history: [
          {
            state: "approved",
            comment: "",
            environments: [{ id: 32109693788, name: "voice-audio-d2" }],
            user: { ...owner },
          },
        ],
      },
      environment: { readAt: now, settings: githubEnvironment() },
      capabilities: {
        humanAudio: false,
        pilot: false,
        outboundCall: false,
        pstn: false,
        productionData: false,
        realPsp: false,
        sms: false,
      },
      spend: ledger(entries),
    },
  };
}

function sipControlFixture(
  pair,
  { readonlyProbe = "separate_probe", probeSessions, receiptChanges = {} } = {},
) {
  const resolvedProbeSessions =
    probeSessions ?? (readonlyProbe === "separate_probe" ? 1 : 0);
  const bindingReceipt = {
    version: 1,
    taskId: SIP_TASK,
    specSha256: sipBudgetSpecSha256,
    runSha256: manifestSha256(pair.request.provider.run),
    authorizationSha256: pair.control.approval.authorizationSha256,
    approverIdHash: pair.control.approval.approverIdHash,
    pricingSha256,
    readonlyProbe,
    probeSessions: resolvedProbeSessions,
    singleBookingReceiptDeduped: true,
    perRunCapUsdMicros: 5 * USD,
    totalCapUsdMicros: 20 * USD,
    maxTotalProviderSessions: 8,
    ...receiptChanges,
  };
  const stagedBindingBytes = manifestBytes(bindingReceipt);
  return {
    specArtifact: artifactRef(sipBudgetSpecSha256),
    stagedSpecBytes: Buffer.from(sipBudgetSpecBytes),
    bindingReceipt,
    bindingArtifact: artifactRef(digestBytes(stagedBindingBytes)),
    stagedBindingBytes,
  };
}

function prepareFor(profile, ids, cap = 5 * USD, entries = []) {
  const run = proposal(cap);
  run.cases = ids;
  Object.assign(run.scope, profile);
  return fixture({ run, entries });
}

function assertRefusedNeverAuthorized(result, expectedReason, label) {
  assert.equal(result.reason, expectedReason, label);
  assert.equal(result.liveAuthorized, false, label);
  assert.equal(result.livePasses, 0, label);
  assert.equal(result.reservable, false, label);
  return result;
}

for (const profile of PINNED_PRICED_PROFILES) {
  const { provider } = profile;

  test(
    provider +
      " matches all 13 control and budget scenarios across both inspectSipWithReadonlyProbe and preflightSipBudget",
    () => {
      const checkBoth = (pair, expectedReason, label) => {
        const legacy = assertRefusedNeverAuthorized(
          inspectSipWithReadonlyProbe(pair.request, pair.control),
          expectedReason,
          `inspect:${provider}:${label}`,
        );
        const bound = assertRefusedNeverAuthorized(
          preflightSipBudget(
            pair.request,
            pair.control,
            sipControlFixture(pair),
          ),
          expectedReason,
          `bound:${provider}:${label}`,
        );
        if (legacy.runSha256) {
          assert.equal(bound.projectedSessions, legacy.projectedSessions);
          assert.equal(bound.projectedUsdMicros, legacy.projectedUsdMicros);
          assert.equal(bound.shortfallUsdMicros, legacy.shortfallUsdMicros);
          assert.equal(bound.sipSpecSha256, sipBudgetSpecSha256);
          assert.equal(bound.readonlyProbe, "separate_probe");
        }
        return { legacy, bound };
      };

      const price = provider === "gemini_live" ? 123530 : 416650;
      const base = checkBoth(
        prepareFor(profile, ["VA-R03"]),
        "readonly_probe_not_covered",
        "baseline two connections",
      );
      assert.equal(base.bound.projectedSessions, 2);
      assert.equal(base.bound.additionalSessionsRequired, 1);
      assert.equal(base.bound.projectedUsdMicros, price);

      const short = checkBoth(
        prepareFor(profile, ["VA-R03"], price - 1),
        "readonly_probe_over_ceiling",
        "one micro short",
      );
      assert.equal(short.bound.shortfallUsdMicros, 1);

      const exact = checkBoth(
        prepareFor(profile, ["VA-R03"], price),
        "readonly_probe_not_covered",
        "exact ceiling still uncovered",
      );
      assert.equal(exact.bound.shortfallUsdMicros, 0);

      checkBoth(
        prepareFor(profile, ["VA-R03"], 5 * USD + 1),
        "invalid_cost_ceiling",
        "over five",
      );

      const three = [past(1, 5 * USD), past(2, 5 * USD), past(3, 5 * USD)];
      const settled = past(4, 1, { settled: 0 });
      const exactTwenty = checkBoth(
        prepareFor(profile, ["VA-R03"], 5 * USD, [...three, settled]),
        "readonly_probe_not_covered",
        "ledger at 20 including ceiling, receipt counted once",
      );
      assert.equal(exactTwenty.bound.remainingAfterHoldUsdMicros, 0);

      checkBoth(
        prepareFor(profile, ["VA-R03"], 5 * USD, [
          ...three,
          past(4, 1, { settled: 0, staged: false }),
        ]),
        "total_budget_exhausted",
        "missing settlement, one micro over",
      );

      checkBoth(
        prepareFor(profile, ["VA-R03"], 5 * USD, [settled, settled]),
        "ledger_duplicate",
        "duplicate ledger",
      );

      let mutated = prepareFor(profile, ["VA-R03"]);
      mutated.request.provider.run.scope.candidateSha = "cd".repeat(20);
      checkBoth(mutated, "authorization_scope_mismatch", "candidate changed");

      mutated = prepareFor(profile, ["VA-R03"]);
      mutated.control.hosted.provider.now = validUntil;
      checkBoth(mutated, "outside_authorization_window", "expired");

      mutated = prepareFor(profile, ["VA-R03"]);
      mutated.control.hosted.artifacts.clear();
      const missingArtifact = preflightApprovedD2(
        mutated.request,
        mutated.control,
      );
      assert.equal(missingArtifact.ok, false);
      checkBoth(mutated, missingArtifact.reason, "artifact missing");

      checkBoth(
        prepareFor(profile, ["VA-B01"]),
        "budget_unverified",
        "booking loopback cannot fund SIP",
      );
      checkBoth(
        prepareFor(profile, ["VA-R03", "VA-B06"]),
        "budget_unverified",
        "unpriced member",
      );
      checkBoth(
        prepareFor(profile, ["VA-G08"]),
        "budget_unverified",
        "missing quota",
      );
    },
  );

  test(
    provider +
      " matches all 86 cases and all 127 reference-priced subsets without turning refusals into acceptance",
    () => {
      const referenceIds = [];
      let d2Count = 0;
      for (const row of catalogue) {
        const id = row.case_id;
        const sipClass = inspectSipCase(id, provider);
        if (!row.prerequisites.d2) {
          assert.equal(sipClass.reason, "outside_d2");
          continue;
        }
        d2Count++;
        const pair = prepareFor(profile, [id]);
        const old = preflightProvider(
          pair.request.provider,
          pair.control.hosted.provider,
        );
        const hosted = preflightApprovedD2(pair.request, pair.control);
        const legacy = inspectSipWithReadonlyProbe(pair.request, pair.control);
        const bound = preflightSipBudget(
          pair.request,
          pair.control,
          sipControlFixture(pair),
        );
        assert.equal(hosted.liveAuthorized, false);
        assert.equal(legacy.liveAuthorized, false);
        assert.equal(legacy.reservable, false);
        assert.equal(bound.liveAuthorized, false);
        assert.equal(bound.reservable, false);
        if (!old.ok) {
          assert.equal(legacy.reason, old.reason, id);
          assert.equal(bound.reason, old.reason, id);
        } else {
          referenceIds.push(id);
          assert.equal(legacy.caseSessions, old.sessions, id);
          assert.equal(bound.caseSessions, old.sessions, id);
          assert.equal(bound.reason, "readonly_probe_not_covered", id);
        }
      }
      assert.equal(catalogue.length, 86);
      assert.equal(d2Count, 77);
      assert.equal(referenceIds.length, 7);

      let costed = 0;
      let refused = 0;
      for (let mask = 1; mask < 1 << referenceIds.length; mask++) {
        const selected = referenceIds.filter((_, i) => (mask >> i) & 1);
        const pair = prepareFor(profile, selected);
        const original = preflightApprovedD2(pair.request, pair.control);
        const legacy = inspectSipWithReadonlyProbe(pair.request, pair.control);
        const bound = preflightSipBudget(
          pair.request,
          pair.control,
          sipControlFixture(pair),
        );
        if (!original.ok) {
          assert.equal(legacy.reason, original.reason);
          assert.equal(bound.reason, original.reason);
          refused++;
          continue;
        }
        const raw = reserveRunBudget({
          cases: selected,
          provider,
          includes_tts: true,
          dry_run: false,
        });
        assert.equal(original.sessions, raw.planned_provider_sessions);
        if (original.sessions === 8) {
          assert.equal(legacy.reason, "session_count_exceeds_envelope");
          assert.equal(bound.reason, "session_count_exceeds_envelope");
          refused++;
          continue;
        }
        assert.equal(legacy.projectedSessions, original.sessions + 1);
        assert.equal(bound.projectedSessions, original.sessions + 1);
        assert.equal(legacy.reason, "readonly_probe_not_covered");
        assert.equal(bound.reason, "readonly_probe_not_covered");
        assert.ok(bound.projectedUsdMicros > original.reservedUsdMicros);
        costed++;
      }
      assert.deepEqual(
        { costed, refused },
        provider === "gemini_live"
          ? { costed: 80, refused: 47 }
          : { costed: 48, refused: 79 },
      );
    },
  );
}

test("OpenAI VA-R05 plus VA-R03 passes 8-session case-only preflight but refuses 9 sessions with separate probe", () => {
  const openai = PINNED_PRICED_PROFILES[1];
  const pair = prepareFor(openai, ["VA-R05", "VA-R03"]);
  const old = preflightProvider(
    pair.request.provider,
    pair.control.hosted.provider,
  );
  assert.equal(old.ok, true);
  assert.equal(old.liveAuthorized, false);
  assert.equal(old.sessions, 8);
  const hosted = preflightApprovedD2(pair.request, pair.control);
  assert.equal(hosted.ok, true);
  assert.equal(hosted.liveAuthorized, false);
  assert.equal(hosted.sessions, 8);

  assertRefusedNeverAuthorized(
    inspectSipWithReadonlyProbe(pair.request, pair.control),
    "session_count_exceeds_envelope",
    "inspect R05+R03+probe=9",
  );
  assertRefusedNeverAuthorized(
    preflightSipBudget(pair.request, pair.control, sipControlFixture(pair)),
    "session_count_exceeds_envelope",
    "bound R05+R03+probe=9",
  );
});

test("preflightSipBudget enforces independent SIP controller binding and rejects tampered or caller-injected fields", () => {
  const gemini = PINNED_PRICED_PROFILES[0];
  const pair = prepareFor(gemini, ["VA-R03"]);

  // Valid binding with readonlyProbe: "none".
  const noneResult = assertRefusedNeverAuthorized(
    preflightSipBudget(
      pair.request,
      pair.control,
      sipControlFixture(pair, { readonlyProbe: "none" }),
    ),
    "sip_limits_unverified",
    "none probe mode",
  );
  assert.equal(noneResult.probeSessions, 0);
  assert.equal(noneResult.caseSessions, 1);
  assert.equal(noneResult.projectedSessions, 1);
  assert.equal(noneResult.projectedUsdMicros, 73_690);
  assert.equal(noneResult.sipSpecSha256, sipBudgetSpecSha256);

  // Missing sipControl.
  assertRefusedNeverAuthorized(
    preflightSipBudget(pair.request, pair.control),
    "missing_sip_controller_binding",
    "missing sipControl",
  );

  // Caller-injected sipControl inside request.
  const injectedRequest = structuredClone(pair.request);
  injectedRequest.sipControl = sipControlFixture(pair);
  assertRefusedNeverAuthorized(
    preflightSipBudget(injectedRequest, pair.control, sipControlFixture(pair)),
    "invalid_request",
    "caller-injected sipControl",
  );

  // Duplicate VA-B01 in run.cases is rejected by preflightProvider.
  const dupB01 = prepareFor(gemini, ["VA-B01", "VA-B01"]);
  assertRefusedNeverAuthorized(
    preflightSipBudget(
      dupB01.request,
      dupB01.control,
      sipControlFixture(dupB01),
    ),
    "invalid_request",
    "duplicate VA-B01",
  );

  // Wrong taskId, widened caps, bad dedupe flag, inconsistent probe count.
  for (const [label, opts] of [
    [
      "wrong taskId",
      { receiptChanges: { taskId: "VOICE-E2E-LIVE-PROVIDER-001" } },
    ],
    [
      "#3752 taskId",
      {
        receiptChanges: {
          taskId: "VOICE-R03-D2-LIVE-PROVIDER-HARNESS-20261211",
        },
      },
    ],
    [
      "widened per-run cap",
      { receiptChanges: { perRunCapUsdMicros: 5 * USD + 1 } },
    ],
    [
      "widened total cap",
      { receiptChanges: { totalCapUsdMicros: 20 * USD + 1 } },
    ],
    [
      "widened session cap",
      { receiptChanges: { maxTotalProviderSessions: 9 } },
    ],
    [
      "un-deduped booking receipt",
      { receiptChanges: { singleBookingReceiptDeduped: false } },
    ],
    ["none with 1 probe session", { readonlyProbe: "none", probeSessions: 1 }],
    [
      "separate_probe with 0 probe sessions",
      { readonlyProbe: "separate_probe", probeSessions: 0 },
    ],
  ]) {
    assertRefusedNeverAuthorized(
      preflightSipBudget(
        pair.request,
        pair.control,
        sipControlFixture(pair, opts),
      ),
      "invalid_sip_controller_binding",
      label,
    );
  }

  // Tampered spec bytes / specSha256.
  const badSpecBytes = sipControlFixture(pair);
  badSpecBytes.stagedSpecBytes = Buffer.from("tampered-spec");
  assertRefusedNeverAuthorized(
    preflightSipBudget(pair.request, pair.control, badSpecBytes),
    "sip_spec_digest_mismatch",
    "tampered spec bytes",
  );
  assertRefusedNeverAuthorized(
    preflightSipBudget(
      pair.request,
      pair.control,
      sipControlFixture(pair, {
        receiptChanges: { specSha256: id("other-spec") },
      }),
    ),
    "sip_spec_digest_mismatch",
    "mismatched specSha256",
  );

  // Tampered binding artifact / bytes.
  const badBindingBytes = sipControlFixture(pair);
  badBindingBytes.stagedBindingBytes = Buffer.from("tampered-binding");
  assertRefusedNeverAuthorized(
    preflightSipBudget(pair.request, pair.control, badBindingBytes),
    "sip_binding_digest_mismatch",
    "tampered binding bytes",
  );
  const badBindingArtifact = sipControlFixture(pair);
  badBindingArtifact.bindingArtifact = artifactRef(id("other-binding"));
  assertRefusedNeverAuthorized(
    preflightSipBudget(pair.request, pair.control, badBindingArtifact),
    "sip_binding_digest_mismatch",
    "mismatched bindingArtifact digest",
  );

  // Mismatched run/auth/approver/pricing hashes inside a validly digested binding receipt.
  for (const field of [
    "runSha256",
    "authorizationSha256",
    "approverIdHash",
    "pricingSha256",
  ]) {
    assertRefusedNeverAuthorized(
      preflightSipBudget(
        pair.request,
        pair.control,
        sipControlFixture(pair, {
          receiptChanges: { [field]: id("wrong-" + field) },
        }),
      ),
      "sip_binding_scope_mismatch",
      `mismatched ${field}`,
    );
  }
});
