import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { describe, expect, it } from "vitest";

// Use ESLint's declared YAML dependency without adding a workflow dependency.
const require = createRequire(import.meta.url);
const { load } = createRequire(require.resolve("eslint/package.json"))(
  "js-yaml",
);

type Step = {
  name?: string;
  if?: string;
  uses?: string;
  run?: string;
  with?: Record<string, string>;
  env?: Record<string, string>;
};
const workflowPath = path.resolve(
  __dirname,
  "../../../.github/workflows/bootstrap-first-platform-admin.yml",
);
const raw = readFileSync(workflowPath, "utf8");
const workflow = load(raw) as {
  on: { workflow_dispatch: { inputs: Record<string, { options?: string[] }> } };
  jobs: {
    bootstrap: {
      environment: string;
      env: Record<string, string>;
      steps: Step[];
    };
  };
};
const job = workflow.jobs.bootstrap;
const step = (name: string) => {
  const found = job.steps.find((s) => s.name === name);
  expect(found, name).toBeDefined();
  return found!;
};

describe("bootstrap-first-platform-admin workflow", () => {
  it("never takes the email as a workflow input (public repo and logs)", () => {
    const inputs = workflow.on.workflow_dispatch.inputs;
    expect(Object.keys(inputs).sort()).toEqual(["reason", "target"]);
    expect(inputs.target!.options).toEqual(["staging", "production"]);
    // The address only reaches the job from Secret Manager.
    expect(raw).toContain(
      "BOOTSTRAP_ADMIN_EMAIL=${SECRET_PREFIX}-bootstrap-admin-email:latest",
    );
    expect(raw).not.toMatch(/BOOTSTRAP_ADMIN_EMAIL=\$\{\{/);
  });

  it("runs under the target's GitHub environment so its reviewer gate applies", () => {
    expect(job.environment).toBe("${{ inputs.target }}");
  });

  it("selects staging or production configuration explicitly, with no cross-target fallback", () => {
    expect(raw).not.toMatch(/inputs\.target == '[a-z]+' && (vars|secrets)\./);
    const cfg = step("Validate input and resolve target configuration").run!;
    expect(cfg).toContain('project="$STAGING_PROJECT_ID"');
    expect(cfg).toContain('project="$PROD_PROJECT_ID"');
    expect(cfg).toContain("Missing ${TARGET} configuration");
    const staging = step("Authenticate to staging");
    const production = step("Authenticate to production");
    expect(staging.if).toContain("inputs.target == 'staging'");
    expect(staging.with!.workload_identity_provider).toContain(
      "secrets.STAGING_WIF_PROVIDER",
    );
    expect(production.if).toContain("inputs.target == 'production'");
    expect(production.with!.workload_identity_provider).toContain(
      "secrets.PROD_WIF_PROVIDER",
    );
  });

  it("rejects reasons that could carry an address or break the env delimiter", () => {
    const cfg = step("Validate input and resolve target configuration").run!;
    expect(cfg).toContain('"$REASON" == *"@"*');
    expect(cfg).toContain('"$REASON" == *"~"*');
  });

  it("runs the CLI from the serving API revision's digest and database secret version, with the runtime identity", () => {
    const resolve = step(
      "Resolve the serving API revision, its image and database secret",
    ).run!;
    expect(resolve).toContain('t.get("percent",0)==100');
    expect(resolve).toContain("@sha256:[a-f0-9]{64}$");
    expect(resolve).toContain("-db-url:[1-9][0-9]*$");
    const run = step("Run the bootstrap job").run!;
    expect(run).toContain('--image "$IMAGE"');
    expect(run).toContain("--args dist/cli/bootstrap-first-platform-admin.js");
    expect(run).toContain('--service-account "$RUNTIME_SA"');
    expect(run).toContain("DATABASE_URL=${DB_SECRET}");
    expect(run).toContain("BOOTSTRAP_EVIDENCE_REF=${RUN_URL}");
    expect(run).toContain("--max-retries 0");
    expect(run).toContain("--async");
    // Zero counts are omitted from execution status; positional value()
    // output would shift a lone failedCount into the succeeded slot.
    expect(run).not.toContain("value(status.succeededCount");
    expect(run).toContain('int(s.get("failedCount") or 0)>0');
  });

  it("reads this execution's own JSON result and removes the job definition afterwards", () => {
    const show = step("Show the job result (masked email only)");
    expect(show.run).toContain(
      'run.googleapis.com/execution_name\\"=\\"${EXECUTION}',
    );
    expect(show.run).toContain('["jsonPayload"]');
    const remove = step("Remove the one-off job definition");
    expect(remove.if).toContain("always()");
    expect(remove.run).toContain('gcloud run jobs delete "$JOB_NAME"');
  });

  it("refuses to print job output that still contains an address", () => {
    const show = step("Show the job result (masked email only)").run!;
    expect(show).toContain("refusing to print it");
  });
});
