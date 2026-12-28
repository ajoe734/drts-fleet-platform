import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { describe, expect, it } from "vitest";

// Use ESLint's declared YAML dependency without adding a workflow dependency.
const require = createRequire(import.meta.url);
const { load } = createRequire(require.resolve("eslint/package.json"))(
  "js-yaml",
);
type Step = { name?: string; run?: string; [key: string]: unknown };
type Job = {
  steps: Step[];
  needs: string[];
  if: string;
  "timeout-minutes": number;
  [key: string]: unknown;
};
const { jobs } = load(
  readFileSync(
    path.resolve(__dirname, "../../.github/workflows/ci-integ.yml"),
    "utf8",
  ),
) as { jobs: Record<string, Job> };
const airport = jobs["ui-airport-shared-order-e2e"]!;

function commands(script: string): string {
  return script
    .replace(/[ \t]*\\\n\s*/g, " ")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"))
    .join("\n");
}

// The original ordered shell contract, grouped at costly operation boundaries.
const phaseCommands = [
  `PGPASSWORD=postgres psql postgresql://postgres:postgres@localhost:5432/postgres -v ON_ERROR_STOP=1 -c 'DROP DATABASE IF EXISTS drts_route_suite;' -c 'CREATE DATABASE drts_route_suite;'`,
  "pnpm db:migrate",
  "pnpm db:seed",
  String.raw`mkdir -p .artifacts/pax-review-airport-shared-order
sudo find /etc/apt/sources.list.d -maxdepth 1 -type f \( -iname "*google*" -o -iname "*chrome*" \) -exec mv "{}" "{}.disabled" \; || true
pnpm exec playwright install --with-deps chromium`,
  `EXPO_PUBLIC_API_URL=/api/review-driver-api EXPO_PUBLIC_REVIEW_DEMO=true EXPO_PUBLIC_REVIEW_BASE_PATH=/review-driver pnpm --filter @drts/driver-app exec expo export -p web --output-dir dist
mkdir -p apps/passenger-app-web/public/review-driver
cp -R apps/driver-app/dist/. apps/passenger-app-web/public/review-driver/`,
  "pnpm --filter @drts/passenger-app-web... build",
  "DRTS_API_URL=http://127.0.0.1:3001 pnpm --filter @drts/partner-booking-web... build",
  "DRTS_API_URL=http://127.0.0.1:3001 NEXT_PUBLIC_API_URL=/control-plane-proxy pnpm --filter @drts/tenant-console-web... build",
  "EXPO_PUBLIC_API_URL=http://127.0.0.1:3001 EXPO_PUBLIC_REVIEW_DEMO=true EXPO_PUBLIC_REVIEW_BASE_PATH= pnpm --filter @drts/driver-app exec expo export -p web --output-dir dist",
  "pnpm exec tsc -p tests/unit/pax-review-shared-order-demo-20261015/tsconfig.driver-tests.json --noEmit",
  "pnpm exec vitest run --config tests/unit/pax-review-shared-order-demo-20261015/driver-vitest.config.ts",
];
const prepareStart = airport.steps.findIndex((step) =>
  step.run?.includes("DROP DATABASE IF EXISTS drts_route_suite;"),
);
const seedStart = airport.steps.findIndex(
  (step) =>
    step.name ===
    "Seed normal tenant sessions immediately before shared-order acceptance",
);
const phases = airport.steps.slice(prepareStart, seedStart);

function aggregate(job: Job, values: Record<string, string>) {
  const expand = (text: string) =>
    text.replace(/\$\{\{\s*(needs\.[\w.-]+)\s*\}\}/g, (_, key: string) => {
      if (key in values) return values[key]!;
      if (key.endsWith(".result")) return "success";
      throw new Error(`Missing aggregate context: ${key}`);
    });
  const step = job.steps[0] as unknown as {
    run: string;
    env?: Record<string, string>;
  };
  const env: Record<string, string> = { PATH: process.env.PATH ?? "" };
  for (const [k, v] of Object.entries(step.env ?? {})) env[k] = expand(String(v));
  // Execute only the real gate shell. No product, database or browser starts.
  return spawnSync("bash", ["-e", "-c", expand(step.run)], {
    encoding: "utf8",
    timeout: 5_000,
    env,
  });
}

describe("normal airport hosted Prepare attribution", () => {
  it("exposes each costly operation as a distinct named Actions step", () => {
    expect(prepareStart).toBeGreaterThan(-1);
    expect(seedStart).toBeGreaterThan(prepareStart);
    expect(phases).toHaveLength(phaseCommands.length);
    expect(new Set(phases.map((step) => step.name)).size).toBe(phases.length);
    for (const step of phases) {
      expect(step.name).toEqual(expect.stringMatching(/airport/i));
      expect(Object.keys(step).sort()).toEqual(["name", "run"]);
    }
    expect(phases.map((step) => commands(step.run!))).toEqual(phaseCommands);
  });

  it("preserves every original command, flag, inline environment and output in order", () => {
    expect(commands(phases.map((step) => step.run).join("\n"))).toBe(
      phaseCommands.join("\n"),
    );
    expect(airport.needs).toEqual(["candidate", "approval-bridge", "changes"]);
    expect(airport.if).toBe(
      "${{ !failure() && !cancelled() && needs.candidate.result == 'success' && needs.changes.result == 'success' && (needs.candidate.outputs.run_full_ci == 'true' || (needs.approval-bridge.result == 'success' && needs.approval-bridge.outputs.run_full_ci == 'true')) && needs.changes.outputs.e2e == 'true' }}",
    );
    expect(airport["timeout-minutes"]).toBe(40);
    expect(airport["continue-on-error"]).toBeUndefined();
  });

  it("keeps the fresh session seed, both normal journeys and mandatory upload after Prepare", () => {
    expect(airport.steps.slice(seedStart)).toEqual([
      {
        name: "Seed normal tenant sessions immediately before shared-order acceptance",
        run: expect.any(String),
      },
      {
        name: "Run both normal airport same-order directions",
        run: "pnpm exec playwright test -c playwright.pax-review-airport-shared-order.config.ts\n",
      },
      {
        name: "Upload normal airport same-order evidence",
        if: "always()",
        uses: "actions/upload-artifact@v4",
        with: {
          name: "pax-review-airport-shared-order-${{ github.run_id }}",
          path: ".artifacts/pax-review-airport-shared-order",
          "include-hidden-files": true,
          "if-no-files-found": "error",
          "retention-days": 14,
        },
      },
    ]);
    expect(commands(airport.steps[seedStart]!.run!)).toBe(
      "./apps/api/node_modules/.bin/tsx tests/e2e/system-remediation/sr-qa-tenant-001/appmodule-acceptance-seed.ts",
    );
  });

  const paths = {
    direct: {
      "needs.candidate.outputs.run_full_ci": "true",
      "needs.candidate.outputs.needs_approval_wait": "false",
      "needs.candidate.outputs.approval_verified": "true",
      "needs.approval-bridge.result": "skipped",
      "needs.approval-bridge.outputs.run_full_ci": "",
    },
    "approval-bridge": {
      "needs.candidate.outputs.run_full_ci": "false",
      "needs.candidate.outputs.needs_approval_wait": "false",
      "needs.candidate.outputs.approval_verified": "true",
      "needs.approval-bridge.result": "success",
      "needs.approval-bridge.outputs.run_full_ci": "true",
    },
  } as const;
  describe.each(Object.entries(paths))("full-CI path %s", (_name, base) => {
    it.each(["success", "failure", "cancelled", "timed_out"])(
      "retains the actual E2E and ci-integ aggregate behavior for airport %s",
      (result) => {
        expect(jobs.e2e!.needs).toContain("ui-airport-shared-order-e2e");
        expect(jobs["ci-integ"]!.needs).toContain("e2e");
        const e2e = aggregate(jobs.e2e!, {
          ...base,
          "needs.changes.outputs.e2e": "true",
          "needs.ui-airport-shared-order-e2e.result": result,
        });
        expect(e2e.error).toBeUndefined();
        expect(e2e.status).toBe(result === "success" ? 0 : 1);
        const ci = aggregate(jobs["ci-integ"]!, {
          ...base,
          "needs.changes.outputs.product": "true",
          "needs.changes.outputs.orchestrator": "false",
          "needs.changes.outputs.scope": "product",
          "needs.e2e.result": e2e.status === 0 ? "success" : "failure",
        });
        expect(ci.error).toBeUndefined();
        expect(ci.status).toBe(result === "success" ? 0 : 1);
      },
    );
  });

  it("fails closed when full CI never ran and no approval was verified", () => {
    const ci = aggregate(jobs["ci-integ"]!, {
      "needs.candidate.outputs.run_full_ci": "false",
      "needs.candidate.outputs.needs_approval_wait": "true",
      "needs.candidate.outputs.approval_verified": "false",
      "needs.approval-bridge.result": "skipped",
      "needs.approval-bridge.outputs.run_full_ci": "",
      "needs.changes.outputs.product": "true",
      "needs.changes.outputs.orchestrator": "false",
      "needs.changes.outputs.scope": "product",
      "needs.e2e.result": "success",
    });
    expect(ci.status).toBe(1);
  });
});
