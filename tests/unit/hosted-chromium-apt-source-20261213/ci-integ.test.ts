import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

// Use ESLint's declared YAML dependency without adding a workflow dependency
// (same approach as tests/unit/ci-airport-prepare-phase-attribution.test.ts).
const require = createRequire(import.meta.url);
const { load } = createRequire(require.resolve("eslint/package.json"))(
  "js-yaml",
) as { load: (text: string) => unknown };

type Step = {
  name?: string;
  run?: string;
  env?: Record<string, string>;
  if?: string;
  uses?: string;
  with?: Record<string, unknown>;
  [key: string]: unknown;
};

type Job = {
  steps: Step[];
  needs?: string[];
  if?: string;
  "runs-on"?: string;
  "timeout-minutes"?: number;
  "continue-on-error"?: boolean;
  [key: string]: unknown;
};

const repoRoot = path.resolve(__dirname, "../../..");
const workflowPath = path.join(repoRoot, ".github/workflows/ci-integ.yml");
const workflowText = readFileSync(workflowPath, "utf8");
const { jobs } = load(workflowText) as { jobs: Record<string, Job> };

const uiRouteJob = jobs["ui-route-e2e"]!;
const routeStepName = "Run deterministic 39-route UI suite";
const routeStep = uiRouteJob.steps.find((step) => step.name === routeStepName);

const MS_APT_HEREDOC_START = "sudo python3 - /etc/apt <<'PY_ISOLATE_MS_APT'\n";
const MS_APT_HEREDOC_END = "\nPY_ISOLATE_MS_APT";

function extractMicrosoftAptIsolationScript(runScript: string): string {
  const start = runScript.indexOf(MS_APT_HEREDOC_START);
  if (start === -1) {
    throw new Error(
      "Microsoft APT isolation heredoc marker not found in ui-route-e2e run script",
    );
  }
  const bodyStart = start + MS_APT_HEREDOC_START.length;
  const end = runScript.indexOf(MS_APT_HEREDOC_END, bodyStart);
  if (end === -1) {
    throw new Error(
      "Microsoft APT isolation heredoc terminator not found in ui-route-e2e run script",
    );
  }
  return runScript.slice(bodyStart, end);
}

function runIsolationScript(aptDir: string): {
  status: number | null;
  stdout: string;
  stderr: string;
} {
  const pyScript = extractMicrosoftAptIsolationScript(routeStep?.run ?? "");
  const result = spawnSync("python3", ["-", aptDir], {
    input: pyScript,
    encoding: "utf8",
    timeout: 10_000,
  });
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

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
  // Execute only the real aggregate gate shell; no product, database, or browser starts.
  return spawnSync("bash", ["-e", "-c", expand(step.run)], {
    encoding: "utf8",
    timeout: 5_000,
    env,
  });
}

function writeExecutable(filePath: string, content: string): void {
  writeFileSync(filePath, content, "utf8");
  chmodSync(filePath, 0o755);
}

function runRouteSuiteStepWithShims(options: {
  playwrightInstallExit?: number;
  setupAptFixtures: (aptRoot: string) => void;
}): {
  status: number | null;
  stdout: string;
  stderr: string;
  commands: string[];
  aptRoot: string;
  cleanup: () => void;
} {
  const root = mkdtempSync(path.join(tmpdir(), "ui-route-e2e-shim-"));
  const binDir = path.join(root, "bin");
  const aptRoot = path.join(root, "etc/apt");
  const logFile = path.join(root, "commands.log");

  mkdirSync(binDir, { recursive: true });
  mkdirSync(path.join(aptRoot, "sources.list.d"), { recursive: true });
  options.setupAptFixtures(aptRoot);

  writeExecutable(
    path.join(binDir, "psql"),
    `#!/usr/bin/env bash
echo "psql $*" >> "$SHIM_LOG_FILE"
exit 0
`,
  );

  writeExecutable(
    path.join(binDir, "pnpm"),
    `#!/usr/bin/env bash
echo "pnpm $*" >> "$SHIM_LOG_FILE"
if [ "$*" = "exec playwright install --with-deps chromium" ]; then
  exit "\${FAKE_PLAYWRIGHT_INSTALL_EXIT:-0}"
fi
exit 0
`,
  );

  writeExecutable(
    path.join(binDir, "sudo"),
    `#!/usr/bin/env bash
set -euo pipefail
echo "sudo $*" >> "$SHIM_LOG_FILE"
rewritten=()
for arg in "$@"; do
  if [ "$arg" = "/etc/apt" ]; then
    rewritten+=("$FAKE_APT_ROOT")
  elif [[ "$arg" == /etc/apt/* ]]; then
    rewritten+=("\${FAKE_APT_ROOT}\${arg#/etc/apt}")
  else
    rewritten+=("$arg")
  fi
done
for arg in "\${rewritten[@]}"; do
  if [[ "$arg" == /etc/apt* ]]; then
    echo "Refusing to access real /etc/apt: $arg" >&2
    exit 99
  fi
done
exec "\${rewritten[@]}"
`,
  );

  const result = spawnSync("bash", ["-e", "-c", routeStep?.run ?? ""], {
    cwd: root,
    env: {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH ?? ""}`,
      SHIM_LOG_FILE: logFile,
      FAKE_APT_ROOT: aptRoot,
      FAKE_PLAYWRIGHT_INSTALL_EXIT: String(options.playwrightInstallExit ?? 0),
    },
    encoding: "utf8",
    timeout: 10_000,
  });

  const commands = existsSync(logFile)
    ? readFileSync(logFile, "utf8").split("\n").filter(Boolean)
    : [];

  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    commands,
    aptRoot,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

const UBUNTU_SOURCES = `Types: deb
URIs: http://archive.ubuntu.com/ubuntu/
Suites: noble noble-updates noble-backports
Components: main universe restricted multiverse
Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg

Types: deb
URIs: http://security.ubuntu.com/ubuntu/
Suites: noble-security
Components: main universe restricted multiverse
Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg
`;

const UBUNTU_SOURCES_LIST = [
  "deb [signed-by=/usr/share/keyrings/ubuntu-archive-keyring.gpg] http://us-east-1.ec2.archive.ubuntu.com/ubuntu noble main universe",
  "deb mirror+file:/etc/apt/apt-mirrors.txt noble-updates main",
  "",
].join("\n");

describe("BUREAU-APPROVED-SUPPLY-RENEWAL-WORKFLOW-20261025-DEV: ui-route-e2e hosted Chromium APT contract", () => {
  it("preserves ui-route-e2e job triggers, runner, timeout, DB setup, route commands, and upload step", () => {
    expect(uiRouteJob.needs).toEqual(["candidate", "approval-bridge", "changes"]);
    expect(uiRouteJob.if).toBe(
      "${{ !failure() && !cancelled() && needs.candidate.result == 'success' && needs.changes.result == 'success' && (needs.candidate.outputs.run_full_ci == 'true' || (needs.approval-bridge.result == 'success' && needs.approval-bridge.outputs.run_full_ci == 'true')) && needs.changes.outputs.e2e == 'true' }}",
    );
    expect(uiRouteJob["runs-on"]).toBe("ubuntu-24.04");
    expect(uiRouteJob["timeout-minutes"]).toBe(25);
    expect(uiRouteJob["continue-on-error"]).toBeUndefined();

    expect(routeStep).toBeDefined();
    const runScript = routeStep!.run!;

    const dbDropIdx = runScript.indexOf(
      "DROP DATABASE IF EXISTS drts_route_suite;",
    );
    const migrateIdx = runScript.indexOf("pnpm db:migrate");
    const seedIdx = runScript.indexOf("pnpm db:seed");
    const chromeFindIdx = runScript.indexOf('-iname "*chrome*"');
    const msIsolateIdx = runScript.indexOf(MS_APT_HEREDOC_START);
    const pwInstallIdx = runScript.indexOf(
      "pnpm exec playwright install --with-deps chromium",
    );
    const route1Idx = runScript.indexOf(
      "pnpm exec playwright test -c playwright.deterministic-route-suite.config.ts",
    );
    const route2Idx = runScript.indexOf(
      "pnpm exec playwright test -c playwright.tenant-map-booking.config.ts",
    );
    const route3Idx = runScript.indexOf(
      "pnpm exec playwright test -c playwright.partner-booking-surfaces.config.ts",
    );
    const paxBuildIdx = runScript.indexOf(
      "pnpm --filter @drts/passenger-app-web... build",
    );
    const route5Idx = runScript.indexOf(
      "pnpm exec playwright test -c playwright.passenger-demo.config.ts",
    );

    expect(dbDropIdx).toBeGreaterThan(-1);
    expect(migrateIdx).toBeGreaterThan(dbDropIdx);
    expect(seedIdx).toBeGreaterThan(migrateIdx);
    expect(chromeFindIdx).toBeGreaterThan(seedIdx);
    expect(msIsolateIdx).toBeGreaterThan(chromeFindIdx);
    expect(pwInstallIdx).toBeGreaterThan(msIsolateIdx);
    expect(route1Idx).toBeGreaterThan(pwInstallIdx);
    expect(route2Idx).toBeGreaterThan(route1Idx);
    expect(route3Idx).toBeGreaterThan(route2Idx);
    expect(runScript).not.toContain(
      "playwright.concierge-map-booking.config.ts",
    );
    expect(paxBuildIdx).toBeGreaterThan(route3Idx);
    expect(route5Idx).toBeGreaterThan(paxBuildIdx);

    const uploadStep = uiRouteJob.steps.find(
      (step) => step.name === "Upload passenger demonstration browser results",
    );
    expect(uploadStep).toBeDefined();
    expect(uploadStep!.if).toBe("always()");
    expect(uploadStep!.uses).toBe("actions/upload-artifact@v4");
  });

  it("does not swallow errors on Microsoft APT isolation or Playwright Chromium install, and never relaxes APT verification", () => {
    const runScript = routeStep!.run!;
    const isolationScript = extractMicrosoftAptIsolationScript(runScript);
    expect(isolationScript).toContain(
      "(?i:https?://packages\\.microsoft\\.com)/ubuntu/24\\.04/prod/?",
    );
    expect(isolationScript).not.toContain("(?:/.*)?");
    expect(isolationScript).not.toContain("re.IGNORECASE");

    const lines = runScript.split("\n");
    const isolateLine = lines.find((line) =>
      line.includes("sudo python3 - /etc/apt <<'PY_ISOLATE_MS_APT'"),
    );
    const installLine = lines.find((line) =>
      line.includes("pnpm exec playwright install --with-deps chromium"),
    );
    expect(isolateLine).toBeDefined();
    expect(isolateLine).not.toContain("|| true");
    expect(installLine).toBeDefined();
    expect(installLine).not.toContain("|| true");
    expect(runScript).not.toMatch(/\bset\s+\+e\b/);

    for (const forbidden of [
      "--allow-unauthenticated",
      "--allow-insecure-repositories",
      "AllowInsecureRepositories",
      "AllowUnauthenticated",
      "Trusted=yes",
      "[trusted=yes]",
      "Check-Valid-Until=false",
      "/usr/share/keyrings",
      "/etc/apt/trusted.gpg",
    ]) {
      expect(runScript).not.toContain(forbidden);
    }
  });

  const fullCiPaths = {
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

  describe.each(Object.entries(fullCiPaths))("full-CI path %s", (_name, base) => {
    it.each(["success", "failure", "cancelled", "timed_out"])(
      "preserves branch-protection required aggregate semantics when ui-route-e2e is %s",
      (result) => {
        expect(jobs.e2e!.needs).toContain("ui-route-e2e");
        expect(jobs["ci-integ"]!.needs).toContain("e2e");

        const e2eResult = aggregate(jobs.e2e!, {
          ...base,
          "needs.changes.outputs.e2e": "true",
          "needs.ui-route-e2e.result": result,
        });
        expect(e2eResult.error).toBeUndefined();
        expect(e2eResult.status).toBe(result === "success" ? 0 : 1);

        const ciResult = aggregate(jobs["ci-integ"]!, {
          ...base,
          "needs.changes.outputs.product": "true",
          "needs.changes.outputs.orchestrator": "false",
          "needs.changes.outputs.scope": "product",
          "needs.e2e.result": e2eResult.status === 0 ? "success" : "failure",
        });
        expect(ciResult.error).toBeUndefined();
        expect(ciResult.status).toBe(result === "success" ? 0 : 1);
      },
    );
  });
});

describe("BUREAU-APPROVED-SUPPLY-RENEWAL-WORKFLOW-20261025-DEV: positive APT source isolation cases", () => {
  it("disables pure Microsoft .list and .sources files while leaving Ubuntu sources untouched", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "ms-apt-pure-"));
    try {
      const sourcesDir = path.join(dir, "sources.list.d");
      mkdirSync(sourcesDir, { recursive: true });

      writeFileSync(path.join(dir, "sources.list"), UBUNTU_SOURCES_LIST);
      writeFileSync(path.join(sourcesDir, "ubuntu.sources"), UBUNTU_SOURCES);
      writeFileSync(
        path.join(sourcesDir, "microsoft-prod.list"),
        [
          "deb [arch=amd64 signed-by=/usr/share/keyrings/microsoft.gpg] https://packages.microsoft.com/ubuntu/24.04/prod noble main",
          "deb-src http://packages.microsoft.com/ubuntu/24.04/prod/ noble main",
          "",
        ].join("\n"),
      );
      writeFileSync(
        path.join(sourcesDir, "microsoft-prod.sources"),
        [
          "Types: deb",
          "URIs: https://packages.microsoft.com/ubuntu/24.04/prod",
          "Suites: noble",
          "Components: main",
          "Signed-By: /usr/share/keyrings/microsoft.gpg",
          "",
        ].join("\n"),
      );

      const res = runIsolationScript(dir);
      expect(res.stderr).toBe("");
      expect(res.status).toBe(0);

      expect(existsSync(path.join(sourcesDir, "microsoft-prod.list"))).toBe(
        false,
      );
      expect(
        existsSync(path.join(sourcesDir, "microsoft-prod.list.disabled")),
      ).toBe(true);
      expect(existsSync(path.join(sourcesDir, "microsoft-prod.sources"))).toBe(
        false,
      );
      expect(
        existsSync(path.join(sourcesDir, "microsoft-prod.sources.disabled")),
      ).toBe(true);

      expect(readFileSync(path.join(dir, "sources.list"), "utf8")).toBe(
        UBUNTU_SOURCES_LIST,
      );
      expect(
        readFileSync(path.join(sourcesDir, "ubuntu.sources"), "utf8"),
      ).toBe(UBUNTU_SOURCES);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("comments out only Microsoft lines in mixed .list files in both sources.list and sources.list.d without renaming them", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "ms-apt-mixed-list-"));
    try {
      const sourcesDir = path.join(dir, "sources.list.d");
      mkdirSync(sourcesDir, { recursive: true });

      writeFileSync(
        path.join(dir, "sources.list"),
        [
          "deb [signed-by=/usr/share/keyrings/ubuntu-archive-keyring.gpg] http://archive.ubuntu.com/ubuntu noble main",
          "deb https://packages.microsoft.com/ubuntu/24.04/prod noble main",
          "deb http://security.ubuntu.com/ubuntu noble-security main",
          "",
        ].join("\n"),
      );
      writeFileSync(
        path.join(sourcesDir, "mixed.list"),
        [
          "deb [signed-by=/usr/share/keyrings/ubuntu-archive-keyring.gpg] http://archive.ubuntu.com/ubuntu noble-updates universe",
          "deb [arch=amd64] https://packages.microsoft.com/ubuntu/24.04/prod noble main",
          "",
        ].join("\n"),
      );

      const res = runIsolationScript(dir);
      expect(res.stderr).toBe("");
      expect(res.status).toBe(0);

      expect(existsSync(path.join(dir, "sources.list"))).toBe(true);
      expect(existsSync(path.join(dir, "sources.list.disabled"))).toBe(false);
      expect(existsSync(path.join(sourcesDir, "mixed.list"))).toBe(true);
      expect(existsSync(path.join(sourcesDir, "mixed.list.disabled"))).toBe(
        false,
      );

      expect(readFileSync(path.join(dir, "sources.list"), "utf8")).toBe(
        [
          "deb [signed-by=/usr/share/keyrings/ubuntu-archive-keyring.gpg] http://archive.ubuntu.com/ubuntu noble main",
          "# deb https://packages.microsoft.com/ubuntu/24.04/prod noble main",
          "deb http://security.ubuntu.com/ubuntu noble-security main",
          "",
        ].join("\n"),
      );
      expect(readFileSync(path.join(sourcesDir, "mixed.list"), "utf8")).toBe(
        [
          "deb [signed-by=/usr/share/keyrings/ubuntu-archive-keyring.gpg] http://archive.ubuntu.com/ubuntu noble-updates universe",
          "# deb [arch=amd64] https://packages.microsoft.com/ubuntu/24.04/prod noble main",
          "",
        ].join("\n"),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("isolates Microsoft entries inside mixed multi-stanza and multi-URI .sources files while keeping Ubuntu active and idempotent", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "ms-apt-mixed-sources-"));
    try {
      const sourcesDir = path.join(dir, "sources.list.d");
      mkdirSync(sourcesDir, { recursive: true });

      writeFileSync(
        path.join(sourcesDir, "mixed-stanzas.sources"),
        [
          "Types: deb",
          "URIs: http://archive.ubuntu.com/ubuntu/",
          "Suites: noble",
          "Components: main",
          "Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg",
          "",
          "Types: deb",
          "URIs: https://packages.microsoft.com/ubuntu/24.04/prod",
          "Suites: noble",
          "Components: main",
          "Signed-By: /usr/share/keyrings/microsoft.gpg",
          "",
        ].join("\n"),
      );

      writeFileSync(
        path.join(sourcesDir, "mixed-uris-inline.sources"),
        [
          "Types: deb",
          "URIs: http://archive.ubuntu.com/ubuntu/ https://packages.microsoft.com/ubuntu/24.04/prod",
          "Suites: noble",
          "Components: main",
          "Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg",
          "",
        ].join("\n"),
      );

      writeFileSync(
        path.join(sourcesDir, "mixed-uris-folded.sources"),
        [
          "Types: deb",
          "URIs:",
          " http://archive.ubuntu.com/ubuntu/",
          " https://packages.microsoft.com/ubuntu/24.04/prod",
          "Suites: noble",
          "Components: main",
          "Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg",
          "",
        ].join("\n"),
      );

      const firstRun = runIsolationScript(dir);
      expect(firstRun.stderr).toBe("");
      expect(firstRun.status).toBe(0);

      expect(
        readFileSync(path.join(sourcesDir, "mixed-stanzas.sources"), "utf8"),
      ).toBe(
        [
          "Types: deb",
          "URIs: http://archive.ubuntu.com/ubuntu/",
          "Suites: noble",
          "Components: main",
          "Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg",
          "",
          "# Types: deb",
          "# URIs: https://packages.microsoft.com/ubuntu/24.04/prod",
          "# Suites: noble",
          "# Components: main",
          "# Signed-By: /usr/share/keyrings/microsoft.gpg",
          "",
        ].join("\n"),
      );

      expect(
        readFileSync(
          path.join(sourcesDir, "mixed-uris-inline.sources"),
          "utf8",
        ),
      ).toBe(
        [
          "Types: deb",
          "URIs: http://archive.ubuntu.com/ubuntu/",
          "Suites: noble",
          "Components: main",
          "Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg",
          "",
        ].join("\n"),
      );

      expect(
        readFileSync(
          path.join(sourcesDir, "mixed-uris-folded.sources"),
          "utf8",
        ),
      ).toBe(
        [
          "Types: deb",
          "URIs: http://archive.ubuntu.com/ubuntu/",
          "Suites: noble",
          "Components: main",
          "Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg",
          "",
        ].join("\n"),
      );

      const snapshotStanzas = readFileSync(
        path.join(sourcesDir, "mixed-stanzas.sources"),
        "utf8",
      );
      const snapshotInline = readFileSync(
        path.join(sourcesDir, "mixed-uris-inline.sources"),
        "utf8",
      );
      const snapshotFolded = readFileSync(
        path.join(sourcesDir, "mixed-uris-folded.sources"),
        "utf8",
      );

      const secondRun = runIsolationScript(dir);
      expect(secondRun.stderr).toBe("");
      expect(secondRun.status).toBe(0);
      expect(
        readFileSync(path.join(sourcesDir, "mixed-stanzas.sources"), "utf8"),
      ).toBe(snapshotStanzas);
      expect(
        readFileSync(
          path.join(sourcesDir, "mixed-uris-inline.sources"),
          "utf8",
        ),
      ).toBe(snapshotInline);
      expect(
        readFileSync(
          path.join(sourcesDir, "mixed-uris-folded.sources"),
          "utf8",
        ),
      ).toBe(snapshotFolded);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("accepts case-insensitive scheme and host with optional trailing slash for exact /ubuntu/24.04/prod", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "ms-apt-scheme-host-case-"));
    try {
      const sourcesDir = path.join(dir, "sources.list.d");
      mkdirSync(sourcesDir, { recursive: true });

      writeFileSync(path.join(dir, "sources.list"), UBUNTU_SOURCES_LIST);
      writeFileSync(path.join(sourcesDir, "ubuntu.sources"), UBUNTU_SOURCES);
      writeFileSync(
        path.join(sourcesDir, "upper-host.list"),
        "deb HTTPS://PACKAGES.MICROSOFT.COM/ubuntu/24.04/prod noble main\n",
      );
      writeFileSync(
        path.join(sourcesDir, "mixed-case-trailing.list"),
        "deb HtTp://Packages.Microsoft.Com/ubuntu/24.04/prod/ noble main\n",
      );
      writeFileSync(
        path.join(sourcesDir, "upper-host.sources"),
        [
          "Types: deb",
          "URIs: HTTPS://PACKAGES.MICROSOFT.COM/ubuntu/24.04/prod",
          "Suites: noble",
          "Components: main",
          "",
        ].join("\n"),
      );
      writeFileSync(
        path.join(sourcesDir, "mixed-case-trailing.sources"),
        [
          "Types: deb",
          "URIs: HtTp://Packages.Microsoft.Com/ubuntu/24.04/prod/",
          "Suites: noble",
          "Components: main",
          "",
        ].join("\n"),
      );

      const res = runIsolationScript(dir);
      expect(res.stderr).toBe("");
      expect(res.status).toBe(0);

      for (const file of [
        "upper-host.list",
        "mixed-case-trailing.list",
        "upper-host.sources",
        "mixed-case-trailing.sources",
      ]) {
        expect(existsSync(path.join(sourcesDir, file))).toBe(false);
        expect(existsSync(path.join(sourcesDir, `${file}.disabled`))).toBe(
          true,
        );
      }

      expect(readFileSync(path.join(dir, "sources.list"), "utf8")).toBe(
        UBUNTU_SOURCES_LIST,
      );
      expect(
        readFileSync(path.join(sourcesDir, "ubuntu.sources"), "utf8"),
      ).toBe(UBUNTU_SOURCES);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("BUREAU-APPROVED-SUPPLY-RENEWAL-WORKFLOW-20261025-DEV: negative and error-propagation guardrails", () => {
  it("leaves Ubuntu sources, unrelated third-party repos, comments, and already-disabled entries untouched", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "ms-apt-negative-"));
    try {
      const sourcesDir = path.join(dir, "sources.list.d");
      mkdirSync(sourcesDir, { recursive: true });

      const commentMentionList = [
        "deb http://archive.ubuntu.com/ubuntu noble main # unrelated note about packages.microsoft.com/ubuntu/24.04/prod",
        "# deb https://packages.microsoft.com/ubuntu/24.04/prod noble main",
        "",
      ].join("\n");
      const vscodeList =
        "deb [arch=amd64] https://packages.microsoft.com/repos/vscode stable main\n";
      const prodBetaList =
        "deb https://packages.microsoft.com/ubuntu/24.04/prod-beta noble main\n";
      const dockerSources = [
        "Types: deb",
        "URIs: https://download.docker.com/linux/ubuntu",
        "Suites: noble",
        "Components: stable",
        "",
      ].join("\n");
      const refQuerySources = [
        "Types: deb",
        "URIs: https://example.com/?ref=packages.microsoft.com/ubuntu/24.04/prod",
        "Suites: noble",
        "Components: main",
        "",
      ].join("\n");
      const disabledMsSources = [
        "Types: deb",
        "Enabled: no",
        "URIs: https://packages.microsoft.com/ubuntu/24.04/prod",
        "Suites: noble",
        "Components: main",
        "",
      ].join("\n");

      writeFileSync(path.join(dir, "sources.list"), UBUNTU_SOURCES_LIST);
      writeFileSync(path.join(sourcesDir, "ubuntu.sources"), UBUNTU_SOURCES);
      writeFileSync(
        path.join(sourcesDir, "comment-mention.list"),
        commentMentionList,
      );
      writeFileSync(path.join(sourcesDir, "vscode.list"), vscodeList);
      writeFileSync(path.join(sourcesDir, "prod-beta.list"), prodBetaList);
      writeFileSync(path.join(sourcesDir, "docker.sources"), dockerSources);
      writeFileSync(
        path.join(sourcesDir, "ref-query.sources"),
        refQuerySources,
      );
      writeFileSync(
        path.join(sourcesDir, "disabled-ms.sources"),
        disabledMsSources,
      );

      const res = runIsolationScript(dir);
      expect(res.stderr).toBe("");
      expect(res.status).toBe(0);

      expect(readFileSync(path.join(dir, "sources.list"), "utf8")).toBe(
        UBUNTU_SOURCES_LIST,
      );
      expect(
        readFileSync(path.join(sourcesDir, "ubuntu.sources"), "utf8"),
      ).toBe(UBUNTU_SOURCES);
      expect(
        readFileSync(path.join(sourcesDir, "comment-mention.list"), "utf8"),
      ).toBe(commentMentionList);
      expect(readFileSync(path.join(sourcesDir, "vscode.list"), "utf8")).toBe(
        vscodeList,
      );
      expect(
        readFileSync(path.join(sourcesDir, "prod-beta.list"), "utf8"),
      ).toBe(prodBetaList);
      expect(
        readFileSync(path.join(sourcesDir, "docker.sources"), "utf8"),
      ).toBe(dockerSources);
      expect(
        readFileSync(path.join(sourcesDir, "ref-query.sources"), "utf8"),
      ).toBe(refQuerySources);
      expect(
        readFileSync(path.join(sourcesDir, "disabled-ms.sources"), "utf8"),
      ).toBe(disabledMsSources);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps non-target Microsoft subpaths, path-case variants, double slashes, and query strings enabled untouched", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "ms-apt-subpath-negative-"));
    try {
      const sourcesDir = path.join(dir, "sources.list.d");
      mkdirSync(sourcesDir, { recursive: true });

      const fixtures: Record<string, string> = {
        "prod-preview.list":
          "deb https://packages.microsoft.com/ubuntu/24.04/prod/preview noble main\n",
        "prod-preview.sources": [
          "Types: deb",
          "URIs: https://packages.microsoft.com/ubuntu/24.04/prod/preview",
          "Suites: noble",
          "Components: main",
          "Signed-By: /usr/share/keyrings/microsoft.gpg",
          "",
        ].join("\n"),
        "prod-double-slash.list":
          "deb https://packages.microsoft.com/ubuntu/24.04/prod// noble main\n",
        "prod-double-slash.sources": [
          "Types: deb",
          "URIs: https://packages.microsoft.com/ubuntu/24.04/prod//",
          "Suites: noble",
          "Components: main",
          "",
        ].join("\n"),
        "prod-upper.list":
          "deb https://packages.microsoft.com/ubuntu/24.04/PROD noble main\n",
        "prod-upper.sources": [
          "Types: deb",
          "URIs: https://packages.microsoft.com/ubuntu/24.04/PROD",
          "Suites: noble",
          "Components: main",
          "",
        ].join("\n"),
        "ubuntu-upper.list":
          "deb https://packages.microsoft.com/Ubuntu/24.04/prod noble main\n",
        "ubuntu-upper.sources": [
          "Types: deb",
          "URIs: https://packages.microsoft.com/Ubuntu/24.04/prod",
          "Suites: noble",
          "Components: main",
          "",
        ].join("\n"),
        "prod-beta.sources": [
          "Types: deb",
          "URIs: https://packages.microsoft.com/ubuntu/24.04/prod-beta",
          "Suites: noble",
          "Components: main",
          "",
        ].join("\n"),
        "prod-query.list":
          "deb https://packages.microsoft.com/ubuntu/24.04/prod?channel=preview noble main\n",
      };

      writeFileSync(path.join(dir, "sources.list"), UBUNTU_SOURCES_LIST);
      writeFileSync(path.join(sourcesDir, "ubuntu.sources"), UBUNTU_SOURCES);
      for (const [name, content] of Object.entries(fixtures)) {
        writeFileSync(path.join(sourcesDir, name), content);
      }

      const res = runIsolationScript(dir);
      expect(res.stderr).toBe("");
      expect(res.status).toBe(0);

      expect(readFileSync(path.join(dir, "sources.list"), "utf8")).toBe(
        UBUNTU_SOURCES_LIST,
      );
      expect(
        readFileSync(path.join(sourcesDir, "ubuntu.sources"), "utf8"),
      ).toBe(UBUNTU_SOURCES);

      for (const [name, content] of Object.entries(fixtures)) {
        expect(existsSync(path.join(sourcesDir, name))).toBe(true);
        expect(existsSync(path.join(sourcesDir, `${name}.disabled`))).toBe(
          false,
        );
        expect(readFileSync(path.join(sourcesDir, name), "utf8")).toBe(content);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("isolates only exact /ubuntu/24.04/prod in mixed .list and .sources files while preserving non-target subpaths and path-case variants", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "ms-apt-mixed-subpath-"));
    try {
      const sourcesDir = path.join(dir, "sources.list.d");
      mkdirSync(sourcesDir, { recursive: true });

      writeFileSync(
        path.join(dir, "sources.list"),
        [
          "deb [signed-by=/usr/share/keyrings/ubuntu-archive-keyring.gpg] http://archive.ubuntu.com/ubuntu noble main",
          "deb https://packages.microsoft.com/ubuntu/24.04/prod/preview noble main",
          "deb https://packages.microsoft.com/ubuntu/24.04/PROD noble main",
          "deb https://packages.microsoft.com/ubuntu/24.04/prod-beta noble main",
          "deb https://packages.microsoft.com/ubuntu/24.04/prod noble main",
          "deb HTTPS://PACKAGES.MICROSOFT.COM/ubuntu/24.04/prod/ noble main",
          "",
        ].join("\n"),
      );

      writeFileSync(
        path.join(sourcesDir, "mixed-ms-subpaths.list"),
        [
          "deb http://archive.ubuntu.com/ubuntu noble-updates main",
          "deb https://packages.microsoft.com/ubuntu/24.04/prod/preview noble main",
          "deb https://packages.microsoft.com/ubuntu/24.04/PROD noble main",
          "deb https://packages.microsoft.com/ubuntu/24.04/prod-beta noble main",
          "deb https://packages.microsoft.com/ubuntu/24.04/prod noble main",
          "deb HTTPS://PACKAGES.MICROSOFT.COM/ubuntu/24.04/prod/ noble main",
          "",
        ].join("\n"),
      );

      writeFileSync(
        path.join(sourcesDir, "mixed-ms-stanzas.sources"),
        [
          "Types: deb",
          "URIs: http://archive.ubuntu.com/ubuntu/",
          "Suites: noble",
          "Components: main",
          "Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg",
          "",
          "Types: deb",
          "URIs: https://packages.microsoft.com/ubuntu/24.04/prod/preview",
          "Suites: noble",
          "Components: main",
          "Signed-By: /usr/share/keyrings/microsoft.gpg",
          "",
          "Types: deb",
          "URIs: https://packages.microsoft.com/ubuntu/24.04/PROD",
          "Suites: noble",
          "Components: main",
          "Signed-By: /usr/share/keyrings/microsoft.gpg",
          "",
          "Types: deb",
          "URIs: HTTPS://PACKAGES.MICROSOFT.COM/ubuntu/24.04/prod/",
          "Suites: noble",
          "Components: main",
          "Signed-By: /usr/share/keyrings/microsoft.gpg",
          "",
        ].join("\n"),
      );

      writeFileSync(
        path.join(sourcesDir, "mixed-ms-uris-inline.sources"),
        [
          "Types: deb",
          "URIs: http://archive.ubuntu.com/ubuntu/ https://packages.microsoft.com/ubuntu/24.04/prod/preview https://packages.microsoft.com/ubuntu/24.04/PROD https://packages.microsoft.com/ubuntu/24.04/prod HTTP://Packages.Microsoft.Com/ubuntu/24.04/prod/",
          "Suites: noble",
          "Components: main",
          "Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg",
          "",
        ].join("\n"),
      );

      writeFileSync(
        path.join(sourcesDir, "mixed-ms-uris-folded.sources"),
        [
          "Types: deb",
          "URIs:",
          " http://archive.ubuntu.com/ubuntu/",
          " https://packages.microsoft.com/ubuntu/24.04/prod/preview",
          " https://packages.microsoft.com/ubuntu/24.04/PROD",
          " https://packages.microsoft.com/ubuntu/24.04/prod",
          " HTTP://Packages.Microsoft.Com/ubuntu/24.04/prod/",
          "Suites: noble",
          "Components: main",
          "Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg",
          "",
        ].join("\n"),
      );

      const firstRun = runIsolationScript(dir);
      expect(firstRun.stderr).toBe("");
      expect(firstRun.status).toBe(0);

      expect(existsSync(path.join(dir, "sources.list"))).toBe(true);
      expect(existsSync(path.join(dir, "sources.list.disabled"))).toBe(false);
      expect(existsSync(path.join(sourcesDir, "mixed-ms-subpaths.list"))).toBe(
        true,
      );
      expect(
        existsSync(path.join(sourcesDir, "mixed-ms-subpaths.list.disabled")),
      ).toBe(false);
      expect(
        existsSync(path.join(sourcesDir, "mixed-ms-stanzas.sources")),
      ).toBe(true);
      expect(
        existsSync(path.join(sourcesDir, "mixed-ms-stanzas.sources.disabled")),
      ).toBe(false);

      expect(readFileSync(path.join(dir, "sources.list"), "utf8")).toBe(
        [
          "deb [signed-by=/usr/share/keyrings/ubuntu-archive-keyring.gpg] http://archive.ubuntu.com/ubuntu noble main",
          "deb https://packages.microsoft.com/ubuntu/24.04/prod/preview noble main",
          "deb https://packages.microsoft.com/ubuntu/24.04/PROD noble main",
          "deb https://packages.microsoft.com/ubuntu/24.04/prod-beta noble main",
          "# deb https://packages.microsoft.com/ubuntu/24.04/prod noble main",
          "# deb HTTPS://PACKAGES.MICROSOFT.COM/ubuntu/24.04/prod/ noble main",
          "",
        ].join("\n"),
      );

      expect(
        readFileSync(path.join(sourcesDir, "mixed-ms-subpaths.list"), "utf8"),
      ).toBe(
        [
          "deb http://archive.ubuntu.com/ubuntu noble-updates main",
          "deb https://packages.microsoft.com/ubuntu/24.04/prod/preview noble main",
          "deb https://packages.microsoft.com/ubuntu/24.04/PROD noble main",
          "deb https://packages.microsoft.com/ubuntu/24.04/prod-beta noble main",
          "# deb https://packages.microsoft.com/ubuntu/24.04/prod noble main",
          "# deb HTTPS://PACKAGES.MICROSOFT.COM/ubuntu/24.04/prod/ noble main",
          "",
        ].join("\n"),
      );

      expect(
        readFileSync(path.join(sourcesDir, "mixed-ms-stanzas.sources"), "utf8"),
      ).toBe(
        [
          "Types: deb",
          "URIs: http://archive.ubuntu.com/ubuntu/",
          "Suites: noble",
          "Components: main",
          "Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg",
          "",
          "Types: deb",
          "URIs: https://packages.microsoft.com/ubuntu/24.04/prod/preview",
          "Suites: noble",
          "Components: main",
          "Signed-By: /usr/share/keyrings/microsoft.gpg",
          "",
          "Types: deb",
          "URIs: https://packages.microsoft.com/ubuntu/24.04/PROD",
          "Suites: noble",
          "Components: main",
          "Signed-By: /usr/share/keyrings/microsoft.gpg",
          "",
          "# Types: deb",
          "# URIs: HTTPS://PACKAGES.MICROSOFT.COM/ubuntu/24.04/prod/",
          "# Suites: noble",
          "# Components: main",
          "# Signed-By: /usr/share/keyrings/microsoft.gpg",
          "",
        ].join("\n"),
      );

      const expectedMixedUrisOutput = [
        "Types: deb",
        "URIs: http://archive.ubuntu.com/ubuntu/ https://packages.microsoft.com/ubuntu/24.04/prod/preview https://packages.microsoft.com/ubuntu/24.04/PROD",
        "Suites: noble",
        "Components: main",
        "Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg",
        "",
      ].join("\n");

      expect(
        readFileSync(
          path.join(sourcesDir, "mixed-ms-uris-inline.sources"),
          "utf8",
        ),
      ).toBe(expectedMixedUrisOutput);
      expect(
        readFileSync(
          path.join(sourcesDir, "mixed-ms-uris-folded.sources"),
          "utf8",
        ),
      ).toBe(expectedMixedUrisOutput);

      const snapshotStanzas = readFileSync(
        path.join(sourcesDir, "mixed-ms-stanzas.sources"),
        "utf8",
      );
      const secondRun = runIsolationScript(dir);
      expect(secondRun.stderr).toBe("");
      expect(secondRun.status).toBe(0);
      expect(
        readFileSync(path.join(sourcesDir, "mixed-ms-stanzas.sources"), "utf8"),
      ).toBe(snapshotStanzas);
      expect(
        readFileSync(
          path.join(sourcesDir, "mixed-ms-uris-inline.sources"),
          "utf8",
        ),
      ).toBe(expectedMixedUrisOutput);
      expect(
        readFileSync(
          path.join(sourcesDir, "mixed-ms-uris-folded.sources"),
          "utf8",
        ),
      ).toBe(expectedMixedUrisOutput);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails non-zero when apt root is missing or a matched mixed source file cannot be updated", () => {
    const missingDir = path.join(
      tmpdir(),
      `nonexistent-apt-dir-${Date.now()}-${Math.random()}`,
    );
    const missingRes = runIsolationScript(missingDir);
    expect(missingRes.status).not.toBe(0);
    expect(missingRes.stderr).toContain("APT directory not found");

    const dir = mkdtempSync(path.join(tmpdir(), "ms-apt-readonly-"));
    const mixedList = path.join(dir, "sources.list.d", "mixed.list");
    try {
      mkdirSync(path.dirname(mixedList), { recursive: true });
      writeFileSync(
        mixedList,
        [
          "deb http://archive.ubuntu.com/ubuntu noble main",
          "deb https://packages.microsoft.com/ubuntu/24.04/prod noble main",
          "",
        ].join("\n"),
      );
      chmodSync(mixedList, 0o444);

      const res = runIsolationScript(dir);
      // Skip assertion only impossible if running as root, which never happens in unprivileged tests.
      if (process.getuid && process.getuid() !== 0) {
        expect(res.status).not.toBe(0);
      }
    } finally {
      if (existsSync(mixedList)) {
        chmodSync(mixedList, 0o644);
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("aborts the real ui-route-e2e step without running any route suites when Chromium dependency installation fails", () => {
    const run = runRouteSuiteStepWithShims({
      playwrightInstallExit: 100,
      setupAptFixtures: (aptRoot) => {
        writeFileSync(path.join(aptRoot, "sources.list"), UBUNTU_SOURCES_LIST);
        writeFileSync(
          path.join(aptRoot, "sources.list.d/ubuntu.sources"),
          UBUNTU_SOURCES,
        );
        writeFileSync(
          path.join(aptRoot, "sources.list.d/microsoft-prod.list"),
          "deb https://packages.microsoft.com/ubuntu/24.04/prod noble main\n",
        );
      },
    });
    try {
      expect(run.status).toBe(100);
      expect(
        existsSync(
          path.join(run.aptRoot, "sources.list.d/microsoft-prod.list"),
        ),
      ).toBe(false);
      expect(
        existsSync(
          path.join(run.aptRoot, "sources.list.d/microsoft-prod.list.disabled"),
        ),
      ).toBe(true);
      expect(
        readFileSync(
          path.join(run.aptRoot, "sources.list.d/ubuntu.sources"),
          "utf8",
        ),
      ).toBe(UBUNTU_SOURCES);

      expect(run.commands).toContain(
        "pnpm exec playwright install --with-deps chromium",
      );
      expect(run.commands.some((cmd) => cmd.includes("playwright test"))).toBe(
        false,
      );
      expect(
        run.commands.some((cmd) => cmd.includes("@drts/passenger-app-web")),
      ).toBe(false);
    } finally {
      run.cleanup();
    }
  });

  it("executes all original route suites in exact order after isolating Microsoft APT and installing Chromium", () => {
    const run = runRouteSuiteStepWithShims({
      playwrightInstallExit: 0,
      setupAptFixtures: (aptRoot) => {
        writeFileSync(path.join(aptRoot, "sources.list"), UBUNTU_SOURCES_LIST);
        writeFileSync(
          path.join(aptRoot, "sources.list.d/ubuntu.sources"),
          UBUNTU_SOURCES,
        );
        writeFileSync(
          path.join(aptRoot, "sources.list.d/microsoft-prod.sources"),
          [
            "Types: deb",
            "URIs: https://packages.microsoft.com/ubuntu/24.04/prod",
            "Suites: noble",
            "Components: main",
            "",
          ].join("\n"),
        );
      },
    });
    try {
      expect(run.stderr).toBe("");
      expect(run.status).toBe(0);
      expect(
        existsSync(
          path.join(
            run.aptRoot,
            "sources.list.d/microsoft-prod.sources.disabled",
          ),
        ),
      ).toBe(true);
      expect(
        readFileSync(
          path.join(run.aptRoot, "sources.list.d/ubuntu.sources"),
          "utf8",
        ),
      ).toBe(UBUNTU_SOURCES);

      const pnpmCommands = run.commands.filter((cmd) =>
        cmd.startsWith("pnpm "),
      );
      expect(pnpmCommands).toEqual([
        "pnpm db:migrate",
        "pnpm db:seed",
        "pnpm exec playwright install --with-deps chromium",
        "pnpm exec playwright test -c playwright.deterministic-route-suite.config.ts",
        "pnpm exec playwright test -c playwright.tenant-map-booking.config.ts",
        "pnpm exec playwright test -c playwright.partner-booking-surfaces.config.ts",
        "pnpm --filter @drts/passenger-app-web... build",
        "pnpm exec playwright test -c playwright.passenger-demo.config.ts",
      ]);
    } finally {
      run.cleanup();
    }
  });
});
