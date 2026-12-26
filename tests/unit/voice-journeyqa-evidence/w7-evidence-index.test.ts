import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const repo = path.resolve(__dirname, "../../..");
const suites = "tests/integration/voice-customer-service";
const w7 = `${suites}/w7-r03-journey-geo.integration.test.ts`;
const historyAuth = `${suites}/r03-history-order-auth.integration.test.ts`;
const indexFile = `${suites}/w7-journey-geo/case-index.json`;
const ledgerFile = `${suites}/w7-journey-geo/hosted-evidence.json`;
const validator = `${suites}/w7-journey-geo/validate-evidence.py`;
const withReadbacks = "passed_with_independent_readbacks";
const assertionsOnly = "hosted_assertions_passed";

type Citation = { path: string; title: string; [run: string]: string };
type Row = {
  case_id: string;
  status: string;
  probe_status: string;
  assertions_execution_status: string;
  assertions: string[];
  tests: Citation[];
};
type Index = { task_id: string; cases: Row[] };
type RunRecord = {
  run_id: number | string;
  checkout_sha: string;
  github_sha: string;
  totals: Record<string, number>;
  files: Record<string, { sha256: string }>;
  cited_tests: Record<
    string,
    Record<string, { reported: number; readback_file?: string }>
  >;
};
type Ledger = { r03_runs: Record<string, RunRecord> };

const temporary: string[] = [];
afterEach(() => {
  for (const dir of temporary.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

// The validator finds the repository from its own location, so a copied tree
// can be changed freely without touching the checked-in index.
function copyTree() {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "w7-index-")));
  temporary.push(root);
  for (const item of [
    suites,
    "tests/fixtures/voice-customer-service",
    "tests/unit/pax-qa-20261009",
    "tests/unit/voice-r03-confirm-utterance-evidence-20261210",
  ])
    cpSync(path.join(repo, item), path.join(root, item), { recursive: true });
  return root;
}

const read = <T>(root: string, file: string) =>
  JSON.parse(readFileSync(path.join(root, file), "utf8")) as T;
const write = (root: string, file: string, value: unknown) => {
  mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  writeFileSync(
    path.join(root, file),
    typeof value === "string" ? value : JSON.stringify(value, null, 2),
  );
};

// Git hooks export GIT_DIR, which would point the validator at this checkout.
const env = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")),
);
function validate(root: string, ...args: string[]) {
  const result = spawnSync("python3", [path.join(root, validator), ...args], {
    cwd: root,
    encoding: "utf8",
    env,
  });
  return { code: result.status, output: result.stdout + result.stderr };
}

function changeRow(root: string, caseId: string, change: (row: Row) => void) {
  const index = read<Index>(root, indexFile);
  const row = index.cases.find((item) => item.case_id === caseId);
  if (!row) throw new Error(`missing ${caseId}`);
  change(row);
  write(root, indexFile, index);
}
const uncredit = (row: Row) => {
  row.probe_status = "not_run";
  row.assertions_execution_status = "not_run";
};
/** Adds an existing or invented citation without claiming any hosted result. */
const cite = (root: string, caseId: string, ...tests: Citation[]) =>
  changeRow(root, caseId, (row) => {
    row.tests.push(...tests);
    uncredit(row);
  });

function plainTitles(root: string, file: string) {
  const source = readFileSync(path.join(root, file), "utf8");
  const titles = [...source.matchAll(/^ *it\(\s*"([^"\\]+)"/gm)].map(
    (match) => match[1]!,
  );
  return titles.filter(
    (title) => titles.indexOf(title) === titles.lastIndexOf(title),
  );
}
function uncitedTitle(root: string, caseId: string, file: string) {
  const cited = read<Index>(root, indexFile)
    .cases.find((row) => row.case_id === caseId)!
    .tests.map((test) => test.title);
  return plainTitles(root, file).find((title) => !cited.includes(title))!;
}

describe("R03 citations in the W7 case index", () => {
  it("accepts the checked-in index", () => {
    const result = validate(repo);
    expect(result.output).toContain("Index valid: 37 exact specification rows");
    expect(result.code).toBe(0);
  });

  it("accepts an existing history authorization test for VA-S01", () => {
    const root = copyTree();
    const title = uncitedTitle(root, "VA-S01", historyAuth);
    cite(root, "VA-S01", { path: historyAuth, title });
    expect(validate(root)).toMatchObject({ code: 0 });
  });

  it("accepts a citation from every file selected by the R03 step in ci-integ.yml", () => {
    const workflow = readFileSync(
      path.join(repo, ".github/workflows/ci-integ.yml"),
      "utf8",
    );
    const pattern = workflow.match(
      /files=\((tests\/integration\/voice-customer-service\/[^)]*)\)/,
    )?.[1];
    expect(pattern).toBeDefined();
    const selected = execFileSync(
      "bash",
      ["-c", `shopt -s nullglob; printf '%s\\n' ${pattern}`],
      { cwd: repo, encoding: "utf8" },
    )
      .trim()
      .split("\n");
    const root = copyTree();
    const citations = selected.flatMap((file) => {
      if (file === w7) return [];
      const title = uncitedTitle(root, "VA-S01", file);
      return title ? [{ path: file, title }] : [];
    });
    expect(citations.length).toBeGreaterThan(10);
    cite(root, "VA-S01", ...citations);
    expect(validate(root)).toMatchObject({ code: 0 });

    const others = readdirSync(path.join(repo, suites))
      .map((name) => `${suites}/${name}`)
      .filter((file) => file.endsWith(".test.ts") && !selected.includes(file));
    expect(others.length).toBeGreaterThan(0);
    for (const file of others) {
      const other = copyTree();
      const [title = "any title"] = plainTitles(other, file);
      cite(other, "VA-S01", { path: file, title });
      const result = validate(other);
      expect(result.output, file).toContain("Unexpected test source");
      expect(result.code).toBe(1);
    }
  });

  it.each([
    [
      "a nested directory",
      `${suites}/nested/r03-copy.integration.test.ts`,
      "Unexpected test source",
    ],
    [
      "a path that leaves the directory",
      `${suites}/../r03-copy.integration.test.ts`,
      "Unexpected test source",
    ],
    [
      "a unit test",
      "tests/unit/voice/r03-copy.integration.test.ts",
      "Unexpected test source",
    ],
    [
      "a file that is not there",
      `${suites}/r03-not-written.integration.test.ts`,
      "Missing test source",
    ],
  ])("rejects %s", (_name, file, message) => {
    const root = copyTree();
    const title = uncitedTitle(root, "VA-S01", historyAuth);
    if (!file.includes("not-written"))
      write(root, file, readFileSync(path.join(root, historyAuth), "utf8"));
    cite(root, "VA-S01", { path: file, title });
    const result = validate(root);
    expect(result.output).toContain(message);
    expect(result.code).toBe(1);
  });

  const invented = `${suites}/r03-invented.integration.test.ts`;
  const source = `
import { it } from "vitest";
import { registerUsed, registerUnused } from "./w7-rebook/invented";
/*
    it("inside a block comment", () => {});
*/
    // it("inside a line comment", () => {});
    it("plain title", () => {});
    it("plain title and more", () => {});
    it("declared twice", () => {});
    it("declared twice", () => {});
    it.skip("always skipped", () => {});
    it.skip.each([["one"]])("skipped row %s", () => {});
    it.todo("never written");
    it.each([["one"], ["two"]])("table row %s", () => {});
    it.each([
      { name: "first (row", call: (value: string) => value },
    ])(
      "object row $name",
      () => {},
    );
    it.skipIf(!process.env.UV_BOOKING_TEST_DATABASE_URL)(
      "needs a database",
      () => {},
    );
registerUsed();
`;
  const helper = `
import { it } from "vitest";
export function registerUsed() {
  for (const scenario of ["commit", "rollback"] as const) {
    it.skipIf(!process.env.CI)("used helper / " + scenario, () => {});
  }
}
export function registerUnused() {
  it("unused helper", () => {});
}
`;
  it.each([
    "plain title",
    "table row %s",
    "object row $name",
    "needs a database",
    "used helper / rollback",
  ])("finds the declared title: %s", (title) => {
    const root = copyTree();
    write(root, invented, source);
    write(root, `${suites}/w7-rebook/invented.ts`, helper);
    cite(root, "VA-S01", { path: invented, title });
    expect(validate(root)).toMatchObject({ code: 0 });
  });

  it.each([
    "plain titl",
    "plain title ",
    "Plain title",
    "table row one",
    "object row first (row",
    "used helper / ",
    "used helper / timeout",
    "unused helper",
    "declared twice",
    "always skipped",
    "skipped row %s",
    "never written",
    "inside a block comment",
    "inside a line comment",
  ])("rejects a title that is not one running test: %s", (title) => {
    const root = copyTree();
    write(root, invented, source);
    write(root, `${suites}/w7-rebook/invented.ts`, helper);
    cite(root, "VA-S01", { path: invented, title });
    const result = validate(root);
    expect(result.output).toContain("Missing exact test title");
    expect(result.code).toBe(1);
  });

  it("rejects a title that belongs to another R03 file", () => {
    const root = copyTree();
    const title = plainTitles(root, historyAuth)[0]!;
    cite(root, "VA-S01", {
      path: `${suites}/r03-qualification.integration.test.ts`,
      title,
    });
    const result = validate(root);
    expect(result.output).toContain("Missing exact test title");
    expect(result.code).toBe(1);
  });

  it("rejects the same test twice in one case but not in two cases", () => {
    const root = copyTree();
    const title = plainTitles(root, historyAuth).find((candidate) =>
      ["VA-S01", "VA-S05"].every((caseId) =>
        read<Index>(root, indexFile)
          .cases.find((row) => row.case_id === caseId)!
          .tests.every((test) => test.title !== candidate),
      ),
    )!;
    cite(root, "VA-S01", { path: historyAuth, title });
    cite(root, "VA-S05", { path: historyAuth, title });
    expect(validate(root)).toMatchObject({ code: 0 });
    cite(root, "VA-S01", { path: historyAuth, title });
    const result = validate(root);
    expect(result.output).toContain("Duplicate citation: VA-S01");
    expect(result.code).toBe(1);
  });

  it("still requires every journey-geo probe to be indexed", () => {
    const root = copyTree();
    const file = path.join(root, w7);
    const source = readFileSync(file, "utf8");
    const title = plainTitles(root, w7)[0]!;
    const index = read<Index>(root, indexFile);
    for (const row of index.cases)
      row.tests = row.tests.filter((test) => test.title !== title);
    const spare = index.cases[0]!.tests[0]!;
    for (const row of index.cases)
      if (row.tests.length === 0) row.tests.push(spare);
    write(root, indexFile, index);
    let result = validate(root);
    expect(result.output).toContain("Unindexed probes");
    expect(result.code).toBe(1);

    // A probe added to the suite cannot stay out of the index either.
    cpSync(path.join(repo, indexFile), path.join(root, indexFile));
    writeFileSync(file, `${source}\n    it("one more probe", () => {});\n`);
    result = validate(root);
    expect(result.output).toContain("W7 probe count/identity mismatch");
    expect(result.code).toBe(1);
  });

  it.each(["passed", "full_pass", withReadbacks, assertionsOnly])(
    "rejects a whole case marked %s",
    (status) => {
      const root = copyTree();
      changeRow(root, "VA-C08", (row) => (row.status = status));
      const result = validate(root);
      expect(result.output).toContain("No full VA pass allowed");
      expect(result.code).toBe(1);
    },
  );
});

describe("hosted labels in the W7 case index", () => {
  /** One cited test with the wanted label, from whichever case has one. */
  function labelled(root: string, label: string) {
    const [run, record] = Object.entries(
      read<Ledger>(root, ledgerFile).r03_runs,
    ).at(-1)!;
    for (const row of read<Index>(root, indexFile).cases)
      for (const test of row.tests)
        if (test.path !== w7 && test[run] === label)
          return { run, record, caseId: row.case_id, test };
    throw new Error(`no ${label} citation`);
  }
  const relabel = (
    root: string,
    { caseId, test }: ReturnType<typeof labelled>,
    change: (cited: Citation, row: Row) => void,
  ) =>
    changeRow(root, caseId, (row) =>
      change(
        row.tests.find(
          (item) => item.path === test.path && item.title === test.title,
        )!,
        row,
      ),
    );

  it("does not let an assertion-only test claim independent readbacks", () => {
    const root = copyTree();
    const found = labelled(root, assertionsOnly);
    relabel(root, found, (cited) => (cited[found.run] = withReadbacks));
    const result = validate(root);
    expect(result.output).toContain("No readback file");
    expect(result.code).toBe(1);
  });

  it.each(["probe_status", "assertions_execution_status"] as const)(
    "does not let %s exceed the weakest cited test",
    (field) => {
      const root = copyTree();
      const found = labelled(root, assertionsOnly);
      relabel(root, found, (_cited, row) => (row[field] = withReadbacks));
      let result = validate(root);
      expect(result.output).toContain("Case label exceeds");
      expect(result.code).toBe(1);

      cpSync(path.join(repo, indexFile), path.join(root, indexFile));
      relabel(root, found, (cited) => delete cited[found.run]);
      result = validate(root);
      expect(result.output).toContain("Case label exceeds");
      expect(result.code).toBe(1);
    },
  );

  it.each(["passed", "verified", ""])(
    "rejects an unknown hosted label: %j",
    (label) => {
      const root = copyTree();
      const found = labelled(root, assertionsOnly);
      relabel(root, found, (cited) => (cited[found.run] = label));
      const result = validate(root);
      expect(result.output).toContain("Unknown hosted label");
      expect(result.code).toBe(1);
    },
  );

  it("rejects a label for a run that is not in the ledger", () => {
    const root = copyTree();
    const found = labelled(root, assertionsOnly);
    relabel(root, found, (cited) => {
      delete cited[found.run];
      cited.hosted_r03_somewhere_else = assertionsOnly;
    });
    const result = validate(root);
    expect(result.output).toContain("Hosted run is not in the ledger");
    expect(result.code).toBe(1);
  });

  it("rejects credit for a test the recorded run did not report", () => {
    const root = copyTree();
    const { run, test } = labelled(root, assertionsOnly);
    const ledger = read<Ledger>(root, ledgerFile);
    delete ledger.r03_runs[run]!.cited_tests[test.path]![test.title];
    write(root, ledgerFile, ledger);
    const result = validate(root);
    expect(result.output).toContain("Test is not in the run record");
    expect(result.code).toBe(1);
  });

  it.each(["failed", "skipped"])(
    "rejects credit from a run with a %s test",
    (state) => {
      const root = copyTree();
      const ledger = read<Ledger>(root, ledgerFile);
      const { run } = labelled(root, assertionsOnly);
      ledger.r03_runs[run]!.totals[state] = 1;
      write(root, ledgerFile, ledger);
      const result = validate(root);
      expect(result.output).toContain("Run record is not a clean pass");
      expect(result.code).toBe(1);
    },
  );

  const caseOf = (root: string, caseId: string) =>
    read<Index>(root, indexFile).cases.find((row) => row.case_id === caseId)!;
  const withoutRuns = ({ path: file, title }: Citation): Citation => ({
    path: file,
    title,
  });
  function rejects(change: (root: string) => void, message: string) {
    const root = copyTree();
    change(root);
    const result = validate(root);
    expect(result.output).toContain(message);
    expect(result.code).toBe(1);
  }

  it("keeps VA-S05 not run while its journey-geo tests cite no run", () => {
    const row = caseOf(repo, "VA-S05");
    expect([row.probe_status, row.assertions_execution_status]).toEqual([
      "not_run",
      "not_run",
    ]);
    const uncited = row.tests.filter((test) => Object.keys(test).length === 2);
    expect(uncited.map((test) => test.path)).toEqual(Array(6).fill(w7));
  });

  it.each([
    ["probe_status", withReadbacks],
    ["probe_status", assertionsOnly],
    ["probe_status", "passed"],
    ["assertions_execution_status", withReadbacks],
    ["assertions_execution_status", assertionsOnly],
    ["assertions_execution_status", "full_pass"],
  ] as const)(
    "rejects VA-S05 with %s %s for journey-geo tests that cite no run",
    (field, label) =>
      rejects(
        (root) => changeRow(root, "VA-S05", (row) => (row[field] = label)),
        "Case label exceeds its weakest cited test: VA-S05",
      ),
  );

  it("rejects a hosted case when one of its journey-geo tests cites no run", () =>
    rejects((root) => {
      const row = caseOf(repo, "VA-C08");
      expect(row.probe_status).toBe(withReadbacks);
      changeRow(root, "VA-C08", ({ tests }) => {
        const index = tests.findIndex((test) => test.path === w7);
        tests[index] = withoutRuns(tests[index]!);
      });
    }, "Case label exceeds its weakest cited test: VA-C08"));

  it.each([w7, historyAuth])(
    "rejects an invented run on a test from %s",
    (file) =>
      rejects((root) => {
        const row = read<Index>(root, indexFile).cases.find((item) =>
          item.tests.some((test) => test.path === file),
        )!;
        changeRow(root, row.case_id, ({ tests }) => {
          tests.find((test) => test.path === file)!.hosted_r03_invented =
            "passed";
        });
      }, "Hosted run is not in the ledger"),
  );

  it.each(["failed", "skipped"])(
    "gives no credit when the latest run before the ledger is %s",
    (label) =>
      rejects(
        (root) =>
          changeRow(root, "VA-G03", ({ tests }) => {
            tests[0]!.hosted_r03_confirmation_rollback_25 = label;
          }),
        "Case label exceeds its weakest cited test: VA-G03",
      ),
  );

  it("rejects a hosted label on a case without tests", () =>
    rejects((root) => {
      const { tests } = caseOf(root, "VA-G03");
      cite(root, "VA-S05", ...tests);
      changeRow(root, "VA-G03", (row) => {
        row.tests = [];
        row.assertions = [];
      });
    }, "Case label exceeds its weakest cited test: VA-G03"));
});

describe("checking a downloaded hosted run", () => {
  const sha256 = (file: string) =>
    createHash("sha256").update(readFileSync(file)).digest("hex");
  type Result = { title: string; status: string };

  /**
   * A made-up run in a temporary repository. It proves how the validator reads
   * a run, and is not database evidence.
   */
  function hostedRun() {
    const root = copyTree();
    const git = (...args: string[]) =>
      execFileSync(
        "git",
        [
          "-c",
          "user.name=test",
          "-c",
          "user.email=test@example.invalid",
          "-c",
          "commit.gpgsign=false",
          "-c",
          "core.hooksPath=/dev/null",
          ...args,
        ],
        { cwd: root, encoding: "utf8", env },
      ).trim();
    git("init", "--quiet");
    git("add", ".");
    git("commit", "--quiet", "-m", "made-up checkout");
    const checkout = git("rev-parse", "HEAD");
    const runId = "1234";
    const index = read<Index>(root, indexFile);
    const ledger = read<Ledger>(root, ledgerFile);
    const [run, record] = Object.entries(ledger.r03_runs).at(-1)!;

    const results = new Map<string, Result[]>();
    for (const name of readdirSync(path.join(root, suites)))
      if (/r03-.*\.integration\.test\.ts$/.test(name))
        results.set(`${suites}/${name}`, []);
    const outcomes = new Map<string, { test: string; readbacks: unknown[] }[]>([
      ["w7-journey-geo-readbacks.json", []],
    ]);
    const cited = new Map<string, Citation>();
    for (const row of index.cases)
      for (const test of row.tests)
        cited.set(`${test.path}\n${test.title}`, test);
    for (const test of cited.values()) {
      const title = test.title.replace(/%\w|\$[\w.]+/g, "made up");
      results.get(test.path)!.push({ title, status: "passed" });
      const entry = record.cited_tests[test.path]?.[test.title];
      if (entry) entry.reported = 1;
      const file =
        test.path === w7
          ? "w7-journey-geo-readbacks.json"
          : entry?.readback_file;
      if (file)
        outcomes.set(file, [
          ...(outcomes.get(file) ?? []),
          { test: title, readbacks: [{ made: "up" }] },
        ]);
    }
    for (const list of results.values())
      if (list.length === 0) list.push({ title: "filler", status: "passed" });

    const artifact = path.join(root, "artifact");
    const save = (fromAnotherRun?: string) => {
      write(
        root,
        "artifact/expected-files.txt",
        [...results.keys()].join("\n"),
      );
      const clean = [...results.values()]
        .flat()
        .every((item) => item.status === "passed");
      write(root, "artifact/postgres-results.json", {
        success: clean,
        testResults: [...results].map(([name, assertionResults]) => ({
          name: `/home/runner/work/${name}`,
          status: assertionResults.every((item) => item.status === "passed")
            ? "passed"
            : "failed",
          assertionResults,
        })),
      });
      for (const [file, tests] of outcomes)
        write(root, `artifact/${file}`, {
          taskId: index.task_id,
          sourceSha: checkout,
          workflowSha: checkout,
          runId: file === fromAnotherRun ? "5678" : runId,
          fullJourneyAcceptance: false,
          syntheticGeoProvider: true,
          databaseMetadata: {
            postgres_version: "16.4",
            postgis_version: 'POSTGIS="3.4.3"',
          },
          outcomes: tests,
        });
      record.run_id = runId;
      record.checkout_sha = checkout;
      record.github_sha = checkout;
      record.files = Object.fromEntries(
        readdirSync(artifact).map((name) => [
          name,
          { sha256: sha256(path.join(artifact, name)) },
        ]),
      );
      write(root, ledgerFile, ledger);
    };
    save();
    const check = (...extra: string[]) =>
      validate(
        root,
        "--results",
        path.join(artifact, "postgres-results.json"),
        "--expected-files",
        path.join(artifact, "expected-files.txt"),
        "--readbacks",
        path.join(artifact, "w7-journey-geo-readbacks.json"),
        "--checkout-sha",
        checkout,
        "--run-id",
        runId,
        ...extra,
      );
    const other = [...cited.values()].find(
      (test) => test.path !== w7 && test[run] === assertionsOnly,
    )!;
    return {
      root,
      checkout,
      ledger,
      record,
      results,
      outcomes,
      save,
      check,
      other,
    };
  }

  it("accepts a complete run, now and as a historical checkout", () => {
    const run = hostedRun();
    const current = run.check();
    expect(current.output).toContain("cited R03 titles");
    expect(current.code).toBe(0);
    const historical = run.check("--source-ref", run.checkout);
    expect(historical.output).toContain("NO credit to current source");
    expect(historical.code).toBe(0);
  });

  it.each(["failed", "pending", "skipped", "todo"])(
    "rejects a run in which a cited test is %s",
    (status) => {
      const run = hostedRun();
      run.results.get(run.other.path)![0]!.status = status;
      run.save();
      const result = run.check();
      expect(result.output).toContain("Full R03 gate failed");
      expect(result.code).toBe(1);
    },
  );

  it("rejects a run that did not report a cited test", () => {
    const run = hostedRun();
    run.results.set(run.other.path, [{ title: "filler", status: "passed" }]);
    run.save();
    const result = run.check();
    expect(result.output).toContain("Cited test missing from hosted results");
    expect(result.code).toBe(1);
  });

  it("rejects a cited test that changed after the run", () => {
    const run = hostedRun();
    const file = path.join(run.root, run.other.path);
    writeFileSync(file, `${readFileSync(file, "utf8")}\n// changed\n`);
    const result = run.check();
    expect(result.output).toContain("Hosted/selected source mismatch");
    expect(result.code).toBe(1);
  });

  it("rejects raw files that differ from the recorded digests", () => {
    const run = hostedRun();
    const file = path.join(run.root, "artifact/postgres-results.json");
    writeFileSync(file, `${readFileSync(file, "utf8")}\n`);
    const result = run.check();
    expect(result.output).toContain("Artifact digest mismatch");
    expect(result.code).toBe(1);
  });

  it("rejects a readback file from outside the recorded artifact", () => {
    const run = hostedRun();
    const copy = path.join(run.root, "elsewhere.json");
    cpSync(path.join(run.root, "artifact/w7-journey-geo-readbacks.json"), copy);
    const result = run.check("--readbacks", copy);
    expect(result.output).toContain("Artifact digest mismatch");
    expect(result.code).toBe(1);
  });

  it("rejects a record that counts more results than the report has", () => {
    const run = hostedRun();
    run.record.cited_tests[run.other.path]![run.other.title]!.reported += 1;
    run.save();
    const result = run.check();
    expect(result.output).toContain("Reported count mismatch");
    expect(result.code).toBe(1);
  });

  it("rejects a recorded checkout that is not the one checked", () => {
    const run = hostedRun();
    run.record.checkout_sha = "0".repeat(40);
    write(run.root, ledgerFile, run.ledger);
    const result = run.check();
    expect(result.output).toContain("Run record SHA mismatch");
    expect(result.code).toBe(1);
  });

  it("rejects a readback file that another run wrote", () => {
    const run = hostedRun();
    const file = [...run.outcomes.keys()].find(
      (name) => name !== "w7-journey-geo-readbacks.json",
    )!;
    run.save(file);
    const result = run.check();
    expect(result.output).toContain(`Readback identity mismatch: ${file}`);
    expect(result.code).toBe(1);
  });

  it("rejects a readback label when the file has no rows for the test", () => {
    const run = hostedRun();
    const [file, tests] = [...run.outcomes].find(
      ([name]) => name !== "w7-journey-geo-readbacks.json",
    )!;
    tests[0]!.readbacks = [];
    run.save();
    const result = run.check();
    expect(result.output).toContain(`Missing independent readbacks: ${file}`);
    expect(result.code).toBe(1);
  });
});
