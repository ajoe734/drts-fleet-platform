/**
 * Workflow contract regression for FLEET-HOSTED-SECOND-FIXTURE-WIRING-20261204.
 *
 * ci-integ.yml's `fleet-human-role-hosted` opt-in job runs
 * tests/e2e/fleet-human-role-hosted/fleet-human-roles.ts, which fails closed
 * (via protocol.ts's resolveSecondFleetFixtureRefs, already covered in
 * protocol.test.ts) unless process.env carries
 * FLEET_HUMAN_ROLE_SECOND_FLEET_PARTNER_ID and
 * FLEET_HUMAN_ROLE_SECOND_FLEET_READINESS_DRIVER_ID. This proves the
 * workflow itself binds both from the two named repository secrets (never a
 * workflow_dispatch input, which GitHub does not mask in step headers or in
 * the dispatched run's own metadata -- see
 * .local/supervisor-monitor-20261202/20261204T0503-fleet-input-log-visibility-evidence.json,
 * which observed the raw value of an unrelated non-secret dispatch input
 * printed in every step header of a real run in this repository), and that
 * the job's own first step rejects a missing value -- before checkout, GCP
 * auth or any Fleet/SMTP work.
 */
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const { load } = createRequire(require.resolve("eslint/package.json"))(
  "js-yaml",
);

type Step = { name?: string; run?: string; [key: string]: unknown };
type Job = { env?: Record<string, string>; steps: Step[]; [key: string]: unknown };

const workflowPath = path.resolve(
  __dirname,
  "../../../.github/workflows/ci-integ.yml",
);
const workflowText = readFileSync(workflowPath, "utf8");
const doc = load(workflowText) as {
  on: { workflow_dispatch: { inputs: Record<string, unknown> } };
  jobs: Record<string, Job>;
};
const inputs = doc.on.workflow_dispatch.inputs;
const job = doc.jobs["fleet-human-role-hosted"]!;
const validateStep = job.steps[0]!;

const GOOD_SHA = "a".repeat(40);
const OTHER_SHA = "b".repeat(40);

function runValidateStep(env: Record<string, string>) {
  return spawnSync("bash", ["-c", validateStep.run!], {
    encoding: "utf8",
    timeout: 5_000,
    env: {
      PATH: process.env.PATH!,
      GITHUB_SHA: GOOD_SHA,
      EXPECTED_DEFINITION_SHA: GOOD_SHA,
      EXPECTED_RUNTIME_SHA: OTHER_SHA,
      DEV_GCP_PROJECT_ID: "drts-dev-devcc-20260825",
      DEV_GCP_REGION: "us-central1",
      ...env,
    },
  });
}

describe("fleet-human-role-hosted sources the second-Fleet fixture from repository secrets, never a workflow_dispatch input", () => {
  it("binds the job env to secrets.*, matching the harness's own required env var names exactly", () => {
    expect(job.env!.FLEET_HUMAN_ROLE_SECOND_FLEET_PARTNER_ID).toBe(
      "${{ secrets.FLEET_HUMAN_ROLE_SECOND_FLEET_PARTNER_ID }}",
    );
    expect(job.env!.FLEET_HUMAN_ROLE_SECOND_FLEET_READINESS_DRIVER_ID).toBe(
      "${{ secrets.FLEET_HUMAN_ROLE_SECOND_FLEET_READINESS_DRIVER_ID }}",
    );
  });

  it("never declares either fixture id as a workflow_dispatch input (not masked there, and visible in run metadata)", () => {
    expect(inputs).not.toHaveProperty("fleet_human_role_second_fleet_partner_id");
    expect(inputs).not.toHaveProperty(
      "fleet_human_role_second_fleet_readiness_driver_id",
    );
    expect(workflowText).not.toMatch(/inputs\.fleet_human_role_second_fleet/);
  });

  it("keeps the job's first step as the pre-authentication, pre-checkout guard", () => {
    expect(validateStep.name).toBe(
      "Validate immutable definition and current dev target before authentication",
    );
    const checkoutIndex = job.steps.findIndex(
      (step) => step.uses === "actions/checkout@v4",
    );
    expect(checkoutIndex).toBe(1);
  });
});

describe("fleet-human-role-hosted's pre-authentication guard rejects a missing second-Fleet fixture secret", () => {
  it("passes with both fixture ids present and the existing SHA/project/region guards intact", () => {
    const result = runValidateStep({
      FLEET_HUMAN_ROLE_SECOND_FLEET_PARTNER_ID: "fleet-b",
      FLEET_HUMAN_ROLE_SECOND_FLEET_READINESS_DRIVER_ID: "driver-b",
    });
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  it("fails closed, before any Fleet/SMTP work, when the partner id secret is missing", () => {
    const result = runValidateStep({
      FLEET_HUMAN_ROLE_SECOND_FLEET_PARTNER_ID: "",
      FLEET_HUMAN_ROLE_SECOND_FLEET_READINESS_DRIVER_ID: "driver-b",
    });
    expect(result.status).not.toBe(0);
  });

  it("fails closed when the readiness driver id secret is missing", () => {
    const result = runValidateStep({
      FLEET_HUMAN_ROLE_SECOND_FLEET_PARTNER_ID: "fleet-b",
      FLEET_HUMAN_ROLE_SECOND_FLEET_READINESS_DRIVER_ID: "",
    });
    expect(result.status).not.toBe(0);
  });

  it("fails closed when both fixture secrets are unset (the real, pre-grant default)", () => {
    const result = runValidateStep({
      FLEET_HUMAN_ROLE_SECOND_FLEET_PARTNER_ID: "",
      FLEET_HUMAN_ROLE_SECOND_FLEET_READINESS_DRIVER_ID: "",
    });
    expect(result.status).not.toBe(0);
  });

  it("still enforces the original SHA, project and region guards unchanged", () => {
    const result = runValidateStep({
      FLEET_HUMAN_ROLE_SECOND_FLEET_PARTNER_ID: "fleet-b",
      FLEET_HUMAN_ROLE_SECOND_FLEET_READINESS_DRIVER_ID: "driver-b",
      EXPECTED_DEFINITION_SHA: OTHER_SHA,
    });
    expect(result.status).not.toBe(0);
  });
});
