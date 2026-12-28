import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  CONSERVATIVE_PRICING_SCHEDULE,
  EXECUTION_ENVELOPE,
  MAX_DISPATCH_BUDGET_USD,
  OPENAI_REALTIME_BATCH_PLAN,
  estimateBoundedWorkloadBudget,
  formatSafeStructuredLog,
  hashOpaqueId,
  plannedProviderSessionDurationsForCase,
  plannedProviderSessionsForCase,
  previewBudgetWithReadonlyProbe,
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

test("previewBudgetWithReadonlyProbe prices one extra call and TTS while computing job once and preserving all 2040 legacy results", () => {
  const expectedLegacyDigest =
    "20f4a3e8a7a2849797b902531c77e5209f84ef415e4af83c955e4b19237bab2e";
  const hash = createHash("sha256");
  let count = 0;
  for (const provider of ["gemini_live", "openai_realtime"]) {
    for (let mask = 1; mask < 1 << D2_CASE_IDS.length; mask++) {
      for (const dry_run of [true, false]) {
        for (const includes_tts of [true, false]) {
          const request = {
            cases: D2_CASE_IDS.filter((_, i) => (mask >> i) & 1),
            provider,
            dry_run,
            includes_tts,
          };
          hash.update(
            JSON.stringify([request, reserveRunBudget(request)]) + "\n",
          );
          count++;
        }
      }
    }
  }
  assert.equal(count, 2040);
  assert.equal(hash.digest("hex"), expectedLegacyDigest);

  for (const provider of ["gemini_live", "openai_realtime"]) {
    const gemini = provider === "gemini_live";
    const unitMicros = gemini ? 43440 : 190000;
    const r03 = previewBudgetWithReadonlyProbe(["VA-R03"], provider);
    assert.deepEqual(r03, {
      liveAuthorized: false,
      reason: null,
      sessions: 2,
      usdMicros: 23850 + 2 * (unitMicros + 6400),
    });
    for (const id of ["VA-R05", "VA-R06"]) {
      const baseSessions = plannedProviderSessionsForCase(id, provider);
      const units = baseSessions + 1 + (id === "VA-R06" ? 2 : 0);
      assert.deepEqual(previewBudgetWithReadonlyProbe([id], provider), {
        liveAuthorized: false,
        reason: null,
        sessions: baseSessions + 1,
        usdMicros: 23850 + units * unitMicros + 2 * 6400,
      });
    }
    const base = reserveRunBudget({
      cases: ["VA-R03"],
      provider,
      dry_run: false,
      includes_tts: true,
    });
    assert.deepEqual(
      reserveRunBudget({
        cases: ["VA-R03"],
        provider,
        dry_run: false,
        includes_tts: true,
        withReadonlyProbe: true,
      }),
      base,
    );
  }

  // OpenAI R05 (7) + R03 (1) + independent readonly probe (1) = 9 > 8.
  assert.deepEqual(
    previewBudgetWithReadonlyProbe(["VA-R05", "VA-R03"], "openai_realtime"),
    {
      liveAuthorized: false,
      reason: "session_count_exceeds_envelope",
    },
  );
  // Gemini R06 (5) + R03 (1) + R01 (1) + A02 (1) + probe (1) = 9 > 8.
  assert.deepEqual(
    previewBudgetWithReadonlyProbe(
      ["VA-R06", "VA-R03", "VA-R01", "VA-A02"],
      "gemini_live",
    ),
    {
      liveAuthorized: false,
      reason: "session_count_exceeds_envelope",
    },
  );

  for (const [cases, provider] of [
    [[], "gemini_live"],
    [["VA-R03", "VA-R03"], "gemini_live"],
    [["VA-R03", "VA-B06"], "gemini_live"],
    [["VA-R03", "VA-A01"], "gemini_live"],
    [["VA-R03", "VA-G08"], "openai_realtime"],
    [["VA-R03"], "unsupported"],
  ]) {
    assert.deepEqual(previewBudgetWithReadonlyProbe(cases, provider), {
      liveAuthorized: false,
      reason: "budget_unverified",
    });
  }
});

test("estimateBoundedWorkloadBudget reuses shared pricing formula and enforces bounds without touching legacy calculations", () => {
  const sessionSpec = (durationSeconds) => ({
    durationSeconds,
    audioInputMaxSecondsPerUnit:
      EXECUTION_ENVELOPE.perCaseSyntheticCallerAudioMaxSeconds,
    audioOutputMaxSecondsPerUnit:
      EXECUTION_ENVELOPE.perCaseProviderOutputAudioMaxSeconds,
    maxContextTextTokensPerSession:
      CONSERVATIVE_PRICING_SCHEDULE.gemini_live_max_context_text_tokens_per_session,
  });

  for (const provider of ["gemini_live", "openai_realtime"]) {
    const unitMicros = provider === "gemini_live" ? 43_440 : 190_000;
    const r03Legacy = reserveRunBudget({
      cases: ["VA-R03"],
      provider,
      dry_run: false,
      includes_tts: true,
    });
    const r03Bounded = estimateBoundedWorkloadBudget({
      provider,
      sessions: [sessionSpec(60)],
      ttsCharsTotal: 400,
    });
    assert.equal(r03Bounded.ok, true);
    assert.equal(r03Bounded.liveAuthorized, false);
    assert.equal(r03Bounded.livePasses, 0);
    assert.equal(r03Bounded.reservable, false);
    assert.equal(
      r03Bounded.estimatedUsdMicros,
      Math.round(r03Legacy.reserved_usd * 1_000_000),
    );
    assert.equal(r03Bounded.estimatedUsdMicros, 23_850 + unitMicros + 6_400);

    const r06Legacy = reserveRunBudget({
      cases: ["VA-R06"],
      provider,
      dry_run: false,
      includes_tts: true,
    });
    const r06Bounded = estimateBoundedWorkloadBudget({
      provider,
      sessions: [120, 120, 60, 60, 60].map(sessionSpec),
      ttsCharsTotal: 400,
    });
    assert.equal(r06Bounded.ok, true);
    assert.equal(r06Bounded.sessions, 5);
    assert.equal(r06Bounded.costUnits, 7);
    assert.equal(
      r06Bounded.estimatedUsdMicros,
      Math.round(r06Legacy.reserved_usd * 1_000_000),
    );

    const r03ProbeLegacy = previewBudgetWithReadonlyProbe(["VA-R03"], provider);
    const r03ProbeBounded = estimateBoundedWorkloadBudget({
      provider,
      sessions: [sessionSpec(60), sessionSpec(60)],
      ttsCharsTotal: 800,
    });
    assert.equal(r03ProbeBounded.ok, true);
    assert.equal(r03ProbeBounded.sessions, r03ProbeLegacy.sessions);
    assert.equal(r03ProbeBounded.estimatedUsdMicros, r03ProbeLegacy.usdMicros);

    // B01 synthetic bounded workload: 2 x 60s + 400 TTS + 50,000 Geo quota.
    const b01Expected = 23_850 + 2 * unitMicros + 6_400 + 50_000;
    const b01Bounded = estimateBoundedWorkloadBudget({
      provider,
      sessions: [sessionSpec(60), sessionSpec(60)],
      ttsCharsTotal: 400,
      extraQuotaUsdMicros: 50_000,
    });
    assert.equal(b01Bounded.ok, true);
    assert.equal(b01Bounded.estimatedUsdMicros, b01Expected);
    assert.deepEqual(b01Bounded.breakdownUsdMicros, {
      cloudRunJobComputeUsdMicros: 23_850,
      providerSessionsUsdMicros: 2 * unitMicros,
      ttsSynthesisUsdMicros: 6_400,
      extraQuotaUsdMicros: 50_000,
    });

    // 1 micro-USD short must fail closed with exact shortfall.
    const oneShort = estimateBoundedWorkloadBudget({
      provider,
      sessions: [sessionSpec(60), sessionSpec(60)],
      ttsCharsTotal: 400,
      extraQuotaUsdMicros: 50_000,
      maxBudgetUsdMicros: b01Expected - 1,
    });
    assert.equal(oneShort.ok, false);
    assert.equal(oneShort.reason, "budget_exhausted");
    assert.equal(oneShort.shortfallUsdMicros, 1);
    assert.equal(oneShort.liveAuthorized, false);
    assert.equal(oneShort.reservable, false);
  }

  // Over US$5 ceiling.
  assert.equal(
    estimateBoundedWorkloadBudget({
      provider: "gemini_live",
      sessions: [sessionSpec(60)],
      maxBudgetUsdMicros: 5_000_001,
    }).reason,
    "invalid_cost_ceiling",
  );

  // 9 sessions exceeds envelope cap of 8.
  assert.equal(
    estimateBoundedWorkloadBudget({
      provider: "gemini_live",
      sessions: Array.from({ length: 9 }, () => sessionSpec(60)),
    }).detail_code,
    "session_count_exceeds_envelope",
  );

  // Under-baseline duration or compute envelope must fail closed so fixed
  // per-session overhead and 900s job compute are never discounted.
  for (const provider of ["gemini_live", "openai_realtime"]) {
    for (const durationSeconds of [1, 59]) {
      const shortSession = estimateBoundedWorkloadBudget({
        provider,
        sessions: [sessionSpec(durationSeconds)],
      });
      assert.equal(shortSession.ok, false);
      assert.equal(shortSession.reason, "budget_unverified");
      assert.equal(shortSession.detail_code, "session_bounds_below_baseline");
    }
    for (const jobMaxSeconds of [60, 899]) {
      const shortCompute = estimateBoundedWorkloadBudget({
        provider,
        sessions: [sessionSpec(60)],
        jobMaxSeconds,
      });
      assert.equal(shortCompute.ok, false);
      assert.equal(shortCompute.reason, "budget_unverified");
      assert.equal(shortCompute.detail_code, "compute_envelope_below_baseline");
    }
  }

  // Under-baseline audio or text bounds must fail closed.
  assert.equal(
    estimateBoundedWorkloadBudget({
      provider: "gemini_live",
      sessions: [{ ...sessionSpec(60), audioInputMaxSecondsPerUnit: 19 }],
    }).reason,
    "budget_unverified",
  );
  assert.equal(
    estimateBoundedWorkloadBudget({
      provider: "gemini_live",
      sessions: [{ ...sessionSpec(60), audioOutputMaxSecondsPerUnit: 29 }],
    }).reason,
    "budget_unverified",
  );
  assert.equal(
    estimateBoundedWorkloadBudget({
      provider: "gemini_live",
      sessions: [
        { ...sessionSpec(60), maxContextTextTokensPerSession: 11_999 },
      ],
    }).reason,
    "budget_unverified",
  );

  // Missing pricing fields fail closed.
  assert.equal(
    estimateBoundedWorkloadBudget({
      provider: "gemini_live",
      sessions: [sessionSpec(60)],
      pricing: {
        ...CONSERVATIVE_PRICING_SCHEDULE,
        gemini_live_audio_output_usd_per_million_tokens: undefined,
      },
    }).reason,
    "budget_unverified",
  );
  assert.equal(
    estimateBoundedWorkloadBudget({
      provider: "openai_realtime",
      sessions: [sessionSpec(60)],
      ttsCharsTotal: 400,
      pricing: {
        ...CONSERVATIVE_PRICING_SCHEDULE,
        cloud_tts_usd_per_million_chars: null,
      },
    }).reason,
    "budget_unverified",
  );
  assert.equal(
    estimateBoundedWorkloadBudget({
      provider: "unsupported",
      sessions: [sessionSpec(60)],
    }).reason,
    "budget_unverified",
  );
});

test("estimateBoundedWorkloadBudget refuses OpenAI text tokens beyond the fixed-overhead range (Codex2 #4877)", () => {
  const session = (maxContextTextTokensPerSession) => ({
    durationSeconds: 60,
    audioInputMaxSecondsPerUnit: 20,
    audioOutputMaxSecondsPerUnit: 30,
    maxContextTextTokensPerSession,
  });
  const base =
    CONSERVATIVE_PRICING_SCHEDULE.gemini_live_max_context_text_tokens_per_session;
  const price = (tokens) =>
    estimateBoundedWorkloadBudget({
      provider: "openai_realtime",
      sessions: [session(tokens)],
      ttsCharsTotal: 400,
    });
  // Inside the fixed range the flat per-session overhead still prices it.
  assert.equal(price(base).ok, true);
  assert.equal(price(base).estimatedUsdMicros, 220_250);
  for (const tokens of [base + 1, 1_200_000, 0, -1, Number.NaN, "12000"]) {
    const refused = price(tokens);
    assert.equal(refused.ok, false, String(tokens));
    assert.equal(refused.reason, "budget_unverified", String(tokens));
    assert.equal(
      refused.detail_code,
      "openai_text_tokens_exceed_fixed_overhead_range",
      String(tokens),
    );
    assert.equal(refused.liveAuthorized, false);
  }
  // The legacy reserveRunBudget calculation is unchanged.
  assert.equal(
    reserveRunBudget({
      cases: ["VA-R03"],
      provider: "openai_realtime",
      includes_tts: true,
      dry_run: false,
    }).ok,
    true,
  );
});

test("estimateBoundedWorkloadBudget prices only the locked conservative schedule (Codex2 #4877)", () => {
  const session = (maxContextTextTokensPerSession) => ({
    durationSeconds: 60,
    audioInputMaxSecondsPerUnit: 20,
    audioOutputMaxSecondsPerUnit: 30,
    maxContextTextTokensPerSession,
  });
  const base =
    CONSERVATIVE_PRICING_SCHEDULE.gemini_live_max_context_text_tokens_per_session;
  const run = (provider, pricing, tokens = base) =>
    estimateBoundedWorkloadBudget({
      provider,
      sessions: [session(tokens)],
      ttsCharsTotal: 400,
      ...(pricing ? { pricing } : {}),
    });
  for (const provider of ["gemini_live", "openai_realtime"]) {
    assert.equal(run(provider).ok, true, provider);
    assert.equal(run(provider, CONSERVATIVE_PRICING_SCHEDULE).ok, true);
    // An identical copy is the same schedule.
    assert.equal(run(provider, { ...CONSERVATIVE_PRICING_SCHEDULE }).ok, true);
  }
  // A raised text-token ceiling or a zeroed overhead moves the bound it checks.
  for (const [provider, pricing, tokens] of [
    [
      "openai_realtime",
      {
        ...CONSERVATIVE_PRICING_SCHEDULE,
        gemini_live_max_context_text_tokens_per_session: 1_200_000,
      },
      1_200_000,
    ],
    [
      "openai_realtime",
      {
        ...CONSERVATIVE_PRICING_SCHEDULE,
        openai_realtime_text_overhead_usd_per_session: 0,
      },
      base,
    ],
    [
      "gemini_live",
      {
        ...CONSERVATIVE_PRICING_SCHEDULE,
        gemini_live_audio_input_usd_per_million_tokens: 0.01,
      },
      base,
    ],
    ["gemini_live", { ...CONSERVATIVE_PRICING_SCHEDULE, extra: 1 }, base],
  ]) {
    const result = run(provider, pricing, tokens);
    assert.equal(result.ok, false);
    assert.equal(result.reason, "budget_unverified");
    assert.equal(result.detail_code, "pricing_schedule_not_locked");
    assert.equal(result.liveAuthorized, false);
  }
  // The default stays the audited schedule, and the legacy path is unchanged.
  assert.equal(run("openai_realtime", undefined, 1_200_000).ok, false);
  assert.equal(
    reserveRunBudget({
      cases: ["VA-A01"],
      provider: "gemini_live",
      dry_run: true,
    }).pricing_version,
    CONSERVATIVE_PRICING_SCHEDULE.pricing_version,
  );
});
