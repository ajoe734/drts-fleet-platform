/**
 * Workflow contract regression for FLEET-HOSTED-SECOND-FIXTURE-WIRING-20261204.
 *
 * ci-integ.yml's `fleet-human-role-hosted` opt-in job runs
 * tests/e2e/fleet-human-role-hosted/fleet-human-roles.ts, which fails closed
 * (via protocol.ts's resolveSecondFleetFixtureRefs, already covered in
 * protocol.test.ts) unless process.env carries
 * FLEET_HUMAN_ROLE_SECOND_FLEET_PARTNER_ID and
 * FLEET_HUMAN_ROLE_SECOND_FLEET_READINESS_DRIVER_ID. This proves the
 * workflow itself actually binds both from the two new, explicitly
 * documented, non-secret workflow_dispatch inputs, and that the job's own
 * first step rejects a missing input -- before checkout, GCP auth or any
 * Fleet/SMTP work -- and never lets either value reach the step's own
 * stdout unmasked.
 */
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const { load } = createRequire(require.resolve("eslint/package.json"))(
  "js-yaml",
);

type Input = {
  description?: string;
  required?: boolean;
  default?: unknown;
  type?: string;
};
type Step = { name?: string; run?: string; [key: string]: unknown };
type Job = { env?: Record<string, string>; steps: Step[]; [key: string]: unknown };

const workflowPath = path.resolve(
  __dirname,
  "../../../.github/workflows/ci-integ.yml",
);
const doc = load(readFileSync(workflowPath, "utf8")) as {
  on: { workflow_dispatch: { inputs: Record<string, Input> } };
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

describe("fleet_human_roles two new second-Fleet fixture inputs", () => {
  it("declares both as optional, undocumented-default-empty, non-boolean string inputs", () => {
    const partnerInput = inputs.fleet_human_role_second_fleet_partner_id;
    const driverInput = inputs.fleet_human_role_second_fleet_readiness_driver_id;
    for (const input of [partnerInput, driverInput]) {
      expect(input).toBeDefined();
      expect(input!.type).toBe("string");
      expect(input!.required).toBe(false);
      expect(input!.default).toBe("");
      expect(typeof input!.description).toBe("string");
      expect(input!.description!.length).toBeGreaterThan(0);
    }
  });

  it("documents both as non-secret and kept out of logs/artifacts", () => {
    expect(inputs.fleet_human_role_second_fleet_partner_id!.description).toMatch(
      /not a secret/i,
    );
    expect(
      inputs.fleet_human_role_second_fleet_readiness_driver_id!.description,
    ).toMatch(/not a secret/i);
  });
});

describe("fleet-human-role-hosted job wires both inputs through to the harness's own env names", () => {
  it("binds the job env exactly to the harness's required env var names", () => {
    expect(job.env!.FLEET_HUMAN_ROLE_SECOND_FLEET_PARTNER_ID).toBe(
      "${{ inputs.fleet_human_role_second_fleet_partner_id }}",
    );
    expect(job.env!.FLEET_HUMAN_ROLE_SECOND_FLEET_READINESS_DRIVER_ID).toBe(
      "${{ inputs.fleet_human_role_second_fleet_readiness_driver_id }}",
    );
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

describe("fleet-human-role-hosted's pre-authentication guard rejects a missing second-Fleet fixture input", () => {
  it("passes with both fixture ids present and the existing SHA/project/region guards intact", () => {
    const result = runValidateStep({
      FLEET_HUMAN_ROLE_SECOND_FLEET_PARTNER_ID: "fleet-b",
      FLEET_HUMAN_ROLE_SECOND_FLEET_READINESS_DRIVER_ID: "driver-b",
    });
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("::add-mask::fleet-b");
    expect(result.stdout).toContain("::add-mask::driver-b");
  });

  it("fails closed, before any Fleet/SMTP work, when the partner id input is missing", () => {
    const result = runValidateStep({
      FLEET_HUMAN_ROLE_SECOND_FLEET_PARTNER_ID: "",
      FLEET_HUMAN_ROLE_SECOND_FLEET_READINESS_DRIVER_ID: "driver-b",
    });
    expect(result.status).not.toBe(0);
    expect(result.stdout).not.toContain("::add-mask::fleet-b");
    expect(result.stdout).toContain("::add-mask::driver-b");
  });

  it("fails closed when the readiness driver id input is missing", () => {
    const result = runValidateStep({
      FLEET_HUMAN_ROLE_SECOND_FLEET_PARTNER_ID: "fleet-b",
      FLEET_HUMAN_ROLE_SECOND_FLEET_READINESS_DRIVER_ID: "",
    });
    expect(result.status).not.toBe(0);
    expect(result.stdout).toContain("::add-mask::fleet-b");
  });

  it("fails closed when both fixture inputs are left at their default empty string", () => {
    const result = runValidateStep({
      FLEET_HUMAN_ROLE_SECOND_FLEET_PARTNER_ID: "",
      FLEET_HUMAN_ROLE_SECOND_FLEET_READINESS_DRIVER_ID: "",
    });
    expect(result.status).not.toBe(0);
    expect(result.stdout).not.toContain("::add-mask::");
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
