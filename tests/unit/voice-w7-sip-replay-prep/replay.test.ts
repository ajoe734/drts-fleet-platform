import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { candidateSha, replayBatch, replayCase, selectedCases } from "./replay";

const cases = selectedCases();
const sha = candidateSha();
const requested = process.env.REPLAY_CASE;
if (requested && !cases.some((c) => c.case_id === requested))
  throw new Error(`Unknown REPLAY_CASE: ${requested}`);

it("selects the unchanged authoritative 44-case denominator and emits actual observations", async () => {
  const report = await replayBatch(sha, requested);
  if (process.env.REPLAY_REPORT) {
    const file = path.resolve(process.env.REPLAY_REPORT);
    if (!file.includes("/.local/"))
      throw new Error("REPLAY_REPORT must be under .local/");
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(report, null, 2) + "\n");
  }
  expect(report.denominator).toMatchObject({
    total: 44,
    unique: 44,
    excluded: 0,
    owners: { "VCS-JOURNEYQA-001": 36, "VCS-LANGGEOQA-001": 8 },
    levels: {
      D1_contract_unit: 44,
      D1_real_db: 34,
      D2_formal_composition_live_provider: 44,
      D3_live_telephony_pstn: 44,
      D3_human_audio_stratified: 6,
    },
  });
  expect(report.denominator.human_audio_not_acquired).toEqual([
    "VA-G01",
    "VA-G02",
    "VA-G04",
    "VA-G05",
    "VA-G06",
    "VA-G07",
  ]);
  expect(report.execution.full_acceptance_passed).toBe(0);
  expect(
    report.results.every(
      (r) =>
        r.pending.some((p) => p.detail.startsWith("D2_")) &&
        r.pending.some((p) => p.detail.startsWith("D3_")),
    ),
  ).toBe(true);
  for (const result of report.results)
    expect(
      result.assertions.filter((a) => !a.passed),
      JSON.stringify(
        {
          case: result.case_id,
          failures: result.assertions.filter((a) => !a.passed),
        },
        null,
        2,
      ),
    ).toEqual([]);
  if (!requested)
    for (const group of ["L", "B", "C", "S", "G"])
      expect(
        report.results
          .filter((r) => r.case_id.startsWith(`VA-${group}`))
          .some((r) => r.steps.some((s) => s.observations.length)),
      ).toBe(true);
});

describe("observed production behavior for each source script (partial D1 only)", () => {
  for (const c of cases.filter((c) => !requested || c.case_id === requested)) {
    it(c.case_id, async () => {
      const result = await replayCase(c, sha);
      expect(result.assertions.filter((a) => !a.passed)).toEqual([]);
      expect(result.steps.map((s) => s.source.step)).toEqual(
        c.reproducible_inputs.turns_or_steps.map((s) => s.step),
      );
      expect(result.full_service_still_unverified).toBe(true);
      expect(
        result.negative_coverage.every(
          (n) => n.full_scenario_status === "pending",
        ),
      ).toBe(true);
      expect(result.pending.length).toBeGreaterThan(0);
    });
  }
});

describe("runner failure detection against an originally passing C02 contract replay", () => {
  const original = cases.find((c) => c.case_id === "VA-C02")!;
  it("actually passes post-readback confirmation and one invocation before corruption", async () => {
    const r = await replayCase(original, sha);
    expect(r.d1_observation_status).toBe("passed");
    const confirm = r.steps
      .flatMap((s) => s.observations)
      .find((o) => o.tool === "respond_to_confirmation")!;
    expect(confirm.output).toMatchObject({
      outcome: "ok",
      data: { status: "accepted" },
    });
    expect(confirm.effects).toHaveLength(1);
  });
  it("rejects reordered readback/caller input through missing actual boundary execution", async () => {
    const r = await replayCase(original, sha, {
      input: (c) => {
        c.reproducible_inputs.turns_or_steps.reverse();
      },
    });
    expect(r.status).toBe("failed");
    expect(
      r.assertions.find(
        (a) =>
          a.check ===
          "script requires exact completed confirmation boundary count",
      ),
    ).toMatchObject({ passed: false, observed: 0, expected: 1 });
  });
  it.each(["outcome", "tool", "side_effect"] as const)(
    "rejects a corrupted observed %s",
    async (corruption) => {
      const r = await replayCase(original, sha, {
        observation: (o) => {
          if (o.tool !== "respond_to_confirmation") return;
          if (corruption === "outcome")
            (o.output as { outcome: string }).outcome = "rejected";
          else if (corruption === "tool") o.tool = "execute_policy_refund";
          else o.effects.push({ effect: "unexpected_refund" });
        },
      });
      expect(r.status).toBe("failed");
      expect(
        r.assertions
          .filter((a) => !a.passed)
          .some(
            (a) => a.check !== "source step sequence and content preserved",
          ),
      ).toBe(true);
    },
  );
  it("missing utterance evidence fails production confirmation instead of being counted passed", async () => {
    const r = await replayCase(original, sha, { omitEvidence: true });
    expect(r.status).toBe("failed");
    expect(
      r.steps
        .flatMap((s) => s.observations)
        .find((o) => o.tool === "respond_to_confirmation")!.output,
    ).toMatchObject({
      outcome: "rejected",
      error_code: "CONFIRMATION_SOURCE_AMBIGUOUS",
    });
  });
  it("missing required readback fails the observed boundary count", async () => {
    const r = await replayCase(original, sha, {
      input: (c) => {
        c.reproducible_inputs.turns_or_steps =
          c.reproducible_inputs.turns_or_steps.filter(
            (s) => s.modality !== "authoritative_readback",
          );
      },
    });
    expect(r.status).toBe("failed");
    expect(
      r.assertions.find(
        (a) =>
          a.check ===
          "script requires exact completed confirmation boundary count",
      )!.passed,
    ).toBe(false);
  });
  it("tampered caller correction cannot submit the otherwise valid booking", async () => {
    const r = await replayCase(original, sha, {
      input: (c) => {
        c.reproducible_inputs.turns_or_steps[2]!.content_or_event =
          "等等，改九點！";
      },
    });
    expect(r.status).toBe("failed");
    expect(
      r.assertions.find((a) => a.check === "caller decision binding"),
    ).toMatchObject({
      passed: false,
      observed: "correct",
      expected: "confirm",
    });
  });
  it("does not turn missing stratified human audio into a synthetic pass", async () => {
    const c = cases.find((c) => c.case_id === "VA-G01")!;
    const r = await replayCase(c, sha);
    expect(r.status).toBe("partial");
    expect(r.pending).toContainEqual(
      expect.objectContaining({
        kind: "missing_data",
        detail: expect.stringContaining("not_acquired"),
      }),
    );
    expect(r.full_service_still_unverified).toBe(true);
  });
  it("rejects unsupported case IDs rather than silently running a different case", async () => {
    await expect(replayBatch(sha, "VA-C06")).rejects.toThrow(
      "Unknown selected case",
    );
  });
});
