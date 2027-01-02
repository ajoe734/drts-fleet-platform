import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { describe, expect, it } from "vitest";

// Use ESLint's declared YAML dependency without adding a workflow dependency
// (same approach as tests/unit/ci-airport-prepare-phase-attribution.test.ts).
const require = createRequire(import.meta.url);
const { load } = createRequire(require.resolve("eslint/package.json"))(
  "js-yaml",
) as { load: (text: string) => unknown };

type Job = { if?: string; needs?: string[]; [key: string]: unknown };

const repoRoot = path.resolve(__dirname, "../../..");
function jobsOf(file: string): Record<string, Job> {
  const text = readFileSync(
    path.join(repoRoot, ".github/workflows", file),
    "utf8",
  );
  return (load(text) as { jobs: Record<string, Job> }).jobs;
}

const integ = jobsOf("ci-integ.yml");
const ci = jobsOf("ci.yml");

describe("aggregate job conditions after a cancelled run", () => {
  // An `always()` job is still scheduled after a newer push cancels the run.
  // It then waits for a runner and keeps the cancelled run in its concurrency
  // group, so the PR's new run stays "pending" behind it.
  it.each(["unit", "e2e"])(
    "ci-integ.yml %s is skipped when the run is cancelled",
    (name) => {
      expect(integ[name]?.if).toBe("${{ !cancelled() }}");
    },
  );

  // GitHub reports a skipped job as a passing check. Required checks must keep
  // running in a cancelled run, so they fail there instead of passing. Only the
  // pre-review dev fast check (draft, or unapproved non-ready dev PR) may skip.
  type Ctx = {
    cancelled: boolean;
    event: string;
    draft: boolean;
    base: string;
    action: string;
    gateResult: string; // candidate / scope result
    gateFullCi: string; // candidate / scope run_full_ci
    bridgeFullCi: string;
  };
  function evaluate(expr: string, kind: "integ" | "smoke", c: Ctx): boolean {
    const body = expr.replace(/^\$\{\{\s*/, "").replace(/\s*\}\}$/, "");
    const gate = kind === "integ" ? "candidate" : "scope";
    const lookup = (p: string): unknown => {
      switch (p) {
        case "github.event_name": return c.event;
        case "github.event.pull_request.draft": return c.draft;
        case "github.base_ref": return c.base;
        case "github.event.action": return c.action;
        case `needs.${gate}.result`: return c.gateResult;
        case `needs.${gate}.outputs.run_full_ci`: return c.gateFullCi;
        case "needs.approval-bridge.outputs.run_full_ci": return c.bridgeFullCi;
        default: throw new Error(`Unmodelled context: ${p}`);
      }
    };
    const js = body.replace(/\b(?:github|needs)\.[\w.-]+/g, (m) => `L(${JSON.stringify(m)})`);
    return Boolean(
      new Function("L", "cancelled", `return (${js});`)(lookup, () => c.cancelled),
    );
  }
  const base: Ctx = {
    cancelled: true, event: "pull_request", draft: false, base: "dev",
    action: "synchronize", gateResult: "success", gateFullCi: "true", bridgeFullCi: "",
  };
  const mustRunWhenCancelled: Record<string, Partial<Ctx>> = {
    "full-CI dev PR (ready_for_review)": { action: "ready_for_review" },
    "approved dev PR via bridge": { gateFullCi: "false", bridgeFullCi: "true" },
    "main PR": { base: "main", gateFullCi: "false" },
    push: { event: "push", base: "" , gateFullCi: "false"},
    workflow_dispatch: { event: "workflow_dispatch", base: "", gateFullCi: "false" },
    "ready_for_review gate cancelled": { action: "ready_for_review", gateResult: "cancelled", gateFullCi: "" },
    "ready_for_review gate failed": { action: "ready_for_review", gateResult: "failure", gateFullCi: "" },
  };
  const mayskip: Record<string, Partial<Ctx>> = {
    "draft PR": { draft: true, gateFullCi: "false" },
    "unapproved dev PR fast check": { gateFullCi: "false" },
    "ready_for_review not yet approved": { action: "ready_for_review", gateFullCi: "false" },
  };
  const targets = [
    ["ci-integ", "integ", () => integ["ci-integ"]!.if!],
    ["Smoke acceptance", "smoke", () => ci["smoke-acceptance"]!.if!],
  ] as const;

  describe.each(targets)("required check %s", (_n, kind, getIf) => {
    it("keeps the condition fail-closed (never a bare always)", () => {
      expect(getIf()).toContain("!cancelled()");
    });
    // The approval bridge exists only in ci-integ.yml; ci.yml's scope gate has none.
    const mustRun = Object.entries(mustRunWhenCancelled).filter(
      ([label]) => kind === "integ" || label !== "approved dev PR via bridge",
    );
    it.each(mustRun)(
      "still runs (and so fails closed) under cancelled(): %s",
      (_label, patch) => {
        expect(evaluate(getIf(), kind, { ...base, ...patch })).toBe(true);
      },
    );
    it.each(Object.entries(mayskip))(
      "only the pre-review fast check may skip when cancelled: %s",
      (_label, patch) => {
        expect(evaluate(getIf(), kind, { ...base, ...patch })).toBe(false);
      },
    );
    it.each([...mustRun, ...Object.entries(mayskip)])(
      "always runs when not cancelled: %s",
      (_label, patch) => {
        expect(evaluate(getIf(), kind, { ...base, ...patch, cancelled: false })).toBe(true);
      },
    );
  });

  it("required ci-integ needs unit and e2e", () => {
    expect(integ["ci-integ"]?.needs).toEqual(
      expect.arrayContaining(["unit", "e2e"]),
    );
  });
});
