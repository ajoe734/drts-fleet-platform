import assert from "node:assert/strict";
import test from "node:test";
import {
  CONSERVATIVE_PRICING_SCHEDULE,
  EXECUTION_ENVELOPE,
  MAX_DISPATCH_BUDGET_USD,
  OPENAI_REALTIME_BATCH_PLAN,
  formatSafeStructuredLog,
  hashOpaqueId,
  plannedProviderSessionDurationsForCase,
  reserveRunBudget,
  scanObjectForDeniedPatterns,
  scanTextForDeniedPatterns,
} from "../../../tools/voice-d2-live-provider/budget-and-privacy.mjs";
import { D2_CASE_IDS } from "../../../tools/voice-d2-live-provider/offline-contract.mjs";

test("dry-run reserves bounded Cloud Run Job compute with zero provider sessions", () => {
  const res = reserveRunBudget({
    cases: [...D2_CASE_IDS],
    dry_run: true,
  });
  assert.equal(res.ok, true);
  assert.equal(res.planned_provider_sessions, 0);
  assert.equal(res.breakdown_usd.provider_sessions_usd, 0);
  assert.equal(res.breakdown_usd.tts_synthesis_usd, 0);
  assert.ok(
    res.reserved_usd > 0 && res.reserved_usd <= MAX_DISPATCH_BUDGET_USD,
  );
});

test("a live 8-case run exceeds the 8-session cap due to the connections for confirmation answers; the batch plans stay within caps", () => {
  const allGemini = reserveRunBudget({
    cases: [...D2_CASE_IDS],
    dry_run: false,
    provider: "gemini_live",
    includes_tts: true,
  });
  assert.equal(allGemini.ok, false);
  assert.equal(allGemini.reason, "budget_exhausted");
  assert.equal(allGemini.detail_code, "session_count_exceeds_envelope");
  // 5 other live cases (VA-A01 shared) + VA-R05 (1+1) + VA-R06 (2+3) = 12.
  assert.equal(allGemini.planned_provider_sessions, 12);

  assert.equal(EXECUTION_ENVELOPE.perCaseProviderSessionMaxSeconds, 60);
  assert.equal(EXECUTION_ENVELOPE.vaR06ConversationSessionMaxSeconds, 120);
  assert.deepEqual(
    plannedProviderSessionDurationsForCase("VA-R06", "gemini_live"),
    [120, 120, 60, 60, 60],
  );
  assert.deepEqual(
    plannedProviderSessionDurationsForCase("VA-R06", "openai_realtime"),
    [120, 120, 60, 60, 60],
  );
  // The conversation, five answers to transcribe, and a reconnect.
  assert.deepEqual(
    plannedProviderSessionDurationsForCase("VA-R05", "openai_realtime"),
    [60, 60, 60, 60, 60, 60, 60],
  );

  const batch1 = reserveRunBudget({
    cases: [
      "VA-R01",
      "VA-R03",
      "VA-R05",
      "VA-A01",
      "VA-A02",
      "VA-A04",
      "VA-A05",
    ],
    dry_run: false,
    provider: "gemini_live",
    includes_tts: true,
  });
  assert.equal(batch1.ok, true);
  assert.equal(batch1.planned_provider_sessions, 7);
  assert.equal(batch1.reserved_usd, 0.36633);
  assert.ok(
    batch1.reserved_usd > 0 && batch1.reserved_usd <= MAX_DISPATCH_BUDGET_USD,
  );

  const batch2 = reserveRunBudget({
    cases: ["VA-R06"],
    dry_run: false,
    provider: "gemini_live",
    includes_tts: true,
  });
  assert.equal(batch2.ok, true);
  assert.equal(batch2.planned_provider_sessions, 5);
  // 2 x 120s conversation sessions (4 units) + 3 x 60s judgment sessions (3 units) = 7 units.
  assert.equal(batch2.reserved_usd, 0.33433);
  assert.ok(
    batch2.reserved_usd > 0 && batch2.reserved_usd <= MAX_DISPATCH_BUDGET_USD,
  );

  const allOpenai = reserveRunBudget({
    cases: [...D2_CASE_IDS],
    dry_run: false,
    provider: "openai_realtime",
    includes_tts: true,
  });
  assert.equal(allOpenai.ok, false);
  assert.equal(allOpenai.reason, "budget_exhausted");
  assert.equal(allOpenai.detail_code, "session_count_exceeds_envelope");
  // 5 other live cases (VA-A01 shared) + VA-R05 (1+5+1) + VA-R06 (2+3) = 17.
  assert.equal(allOpenai.planned_provider_sessions, 17);
  assert.deepEqual(
    OPENAI_REALTIME_BATCH_PLAN.map((cases) => {
      const { ok, planned_provider_sessions, reserved_usd } = reserveRunBudget({
        cases,
        dry_run: false,
        provider: "openai_realtime",
        includes_tts: true,
      });
      return [ok, planned_provider_sessions, reserved_usd];
    }),
    // VA-R06's two 120s conversations count twice: 10 units of 60s.
    [
      [true, 7, 1.36025],
      [true, 8, 1.94945],
      [true, 2, 0.41665],
    ],
  );
});

test("missing or unbounded pricing fails closed with budget_unverified", () => {
  const missingCompute = reserveRunBudget({
    cases: ["VA-A04"],
    dry_run: true,
    pricing: {
      ...CONSERVATIVE_PRICING_SCHEDULE,
      cloud_run_job_vcpu_second_usd: null,
    },
  });
  assert.equal(missingCompute.ok, false);
  assert.equal(missingCompute.reason, "budget_unverified");

  const missingGemini = reserveRunBudget({
    cases: ["VA-A04"],
    dry_run: false,
    provider: "gemini_live",
    pricing: {
      ...CONSERVATIVE_PRICING_SCHEDULE,
      gemini_live_audio_output_usd_per_million_tokens: undefined,
    },
  });
  assert.equal(missingGemini.ok, false);
  assert.equal(missingGemini.reason, "budget_unverified");
});

test("exceeding US$5 worst-case cap fails closed with budget_exhausted", () => {
  const inflated = reserveRunBudget({
    cases: [...D2_CASE_IDS],
    dry_run: false,
    provider: "gemini_live",
    pricing: {
      ...CONSERVATIVE_PRICING_SCHEDULE,
      gemini_live_audio_output_usd_per_million_tokens: 999999,
    },
  });
  assert.equal(inflated.ok, false);
  assert.equal(inflated.reason, "budget_exhausted");
});

test("deny-pattern scanner blocks tokens, emails, Taiwan phones, stack traces, and raw keys without echoing secrets", () => {
  const samples = [
    ["Bearer secret_token_1234567890", "denied_pattern:bearer_token"],
    ["ya29.a0AfB_byC1234567890abcdef", "denied_pattern:gcp_oauth_token"],
    [
      "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ0ZXN0MTIzNDU2In0.signature123456",
      "denied_pattern:jwt_token",
    ],
    ["sk-proj-1234567890abcdef1234", "denied_pattern:openai_key"],
    ["user.name@example.com", "denied_pattern:email_address"],
    ["0912-345-678", "denied_pattern:tw_mobile_phone"],
    ["+886912345678", "denied_pattern:tw_mobile_phone"],
    ["02-2345-6789", "denied_pattern:tw_landline_phone"],
    [
      "Error: boom\n    at runJob (/app/harness/job-runner.mjs:42:10)",
      "denied_pattern:stack_trace",
    ],
  ];

  for (const [input, expectedCode] of samples) {
    const res = scanTextForDeniedPatterns(input);
    assert.equal(res.ok, false, `expected block for ${expectedCode}`);
    assert.ok(res.violations.includes(expectedCode));
    assert.equal(res.violations.join(",").includes(input), false);
  }

  const objRes = scanObjectForDeniedPatterns({
    ok: true,
    transcript: "should never be published",
    nested: { authorization: "secret" },
  });
  assert.equal(objRes.ok, false);
  assert.ok(objRes.violations.includes("denied_key:transcript"));
  assert.ok(objRes.violations.includes("denied_key:authorization"));

  const safeLine = formatSafeStructuredLog({
    service_account_email: "worker@project.iam.gserviceaccount.com",
  });
  assert.equal(safeLine.includes("worker@project"), false);
  assert.ok(safeLine.includes("privacy_gate_blocked"));

  const digest = hashOpaqueId("opaque-session-id");
  assert.match(digest, /^[a-f0-9]{64}$/);
});
