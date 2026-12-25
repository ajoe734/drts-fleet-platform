import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createOperationalEvidenceJournal } from "../../../e2e/operational-evidence-journal";
import {
  formalManifestPath,
  main,
  reconcileRoleJourneyEvidence,
  type Reconciliation,
  type ReconciliationInput,
} from "./role-journey-evidence-reconciliation";

// SR-ACCEPT-001-DEV-10. Every sample here is synthetic: records are generated
// from the formal journey fixture the way operational-browser-acceptance.spec.ts
// and runSetup write them. No deployed artifact is read, and nothing here
// records an acceptance of the parent card SR-ACCEPT-001.
//
// Each counterexample changes one thing in a sample that otherwise passes and
// asserts the exact reason, so an unrelated rejection cannot hide a gap.

type Json = Record<string, unknown>;
type Operation = Json & { kind: string; name: string };
type Journey = Json & { id: string; operations: Operation[] };
type Step = Json & { kind?: string };
type Manifest = Json & {
  candidateSha: string;
  journeys: Journey[];
  retiredSurfaces: Array<Json & { id: string }>;
  documentAcceptance: Json & { id: string; setup: Step[] };
};
type Result = Json & { status: string; startTime: string };
type Spec = Json & {
  id: string;
  title: string;
  ok: boolean;
  tests: Array<
    Json & { status: string; expectedStatus: string; results: Result[] }
  >;
};
type Report = Json & {
  config: { metadata: { gitCommit?: { hash: string } } };
  suites: Array<Json & { specs: Spec[] }>;
  errors: unknown[];
  stats: Json & { expected: number; skipped: number; unexpected: number };
};
type Evidence = Json & { candidateSha: string; evidence: Json[] };
type Sample = {
  expectedSha: string;
  manifest: Manifest;
  evidence: Evidence;
  report: Report;
  applications: string[];
};

const sha = "a1".repeat(20);
const otherSha = "b2".repeat(20);
const root = path.resolve(__dirname, "../../../..");
const runStart = Date.parse("2026-12-20T00:00:00.000Z");
const testSpacingMs = 10_000;
const applications = fs
  .readdirSync(path.join(root, "apps"))
  .filter((name) =>
    fs.existsSync(path.join(root, "apps", name, "package.json")),
  );

const contractTitle =
  "requires a single immutable candidate SHA and complete formal journey manifest";
const retiredTitle = "retired Concierge remains unreachable";
const operationTitle = (id: string) =>
  `${id} executes its declared operational contract`;
const documentTitle = (id: string) =>
  `${id} executes its declared document contract`;
const routeTitle = (id: string) =>
  `${id} route serves the candidate without fixture fallback`;

const formalManifest = () =>
  JSON.parse(fs.readFileSync(formalManifestPath, "utf8")) as Manifest;
const fill = (template: string) =>
  template.replace(/\{\{[^}]+\}\}/g, "synthetic-id");
const url = (pathname: string) =>
  new URL(fill(pathname), "https://surface.example.invalid").toString();

function operationRecords(journey: Journey): Json[] {
  const base = {
    journey: journey.id,
    surface: journey.surface,
    actorScope: journey.actorScope,
  };
  const records: Json[] = [];
  const first = (kind: string, more: Json = {}) =>
    records.push({ kind, visitKey: "c".repeat(64), status: 200, ...more });
  if (journey.firstVisitRefusalEvidence) {
    first("referral-first-refusal-zero-orders", {
      phase: "before-refusal",
      count: 0,
    });
    first("referral-first-refusal-inactive-readback");
    first("referral-first-refusal-zero-orders", {
      phase: "after-refusal",
      count: 0,
    });
    first("referral-first-refusal");
  }
  for (const operation of journey.operations) {
    const own = { ...base, operation: operation.name };
    const readback = operation.readback as Json | undefined;
    const readbackRecord = () => ({
      kind: "mutation-readback",
      ...own,
      requestUrl: url("/request"),
      resultId: "synthetic-id",
      readbackUrl: url("/readback"),
      readbackState: readback!.expectedState,
    });
    if (operation.kind === "intent")
      records.push({
        kind: "cross-app-intent",
        ...own,
        target: url("/dispatch/synthetic-id"),
      });
    else if (operation.kind === "absence")
      records.push({
        kind: "control-absence",
        ...own,
        control: operation.control,
      });
    else if (operation.kind === "navigation") {
      if (operation.name === "explicit-consent") {
        first("referral-first-privacy-post", { status: 303 });
        first("referral-first-privacy-readback");
      }
      if (readback) records.push(readbackRecord());
      records.push({
        kind: "navigation",
        ...own,
        target: url(String(operation.expectedPath)),
      });
    } else if (operation.responseKind === "download")
      records.push({
        kind: "download",
        ...own,
        requestUrl: url("/artifact"),
        contentType: `${String(operation.expectedContentTypeIncludes)}; charset=utf-8`,
      });
    else {
      if (JSON.stringify(operation.before ?? []).includes("referral-fees")) {
        first("referral-first-fee-post");
        first("referral-first-fee-readback");
      }
      records.push(readbackRecord());
    }
  }
  if (journey.firstVisitConsentEvidence) first("referral-same-owner-return");
  return records;
}

function documentRecords(manifest: Manifest): Json[] {
  const acceptance = manifest.documentAcceptance;
  const base = {
    journey: acceptance.id,
    surface: acceptance.surface,
    actorScope: acceptance.actorScope,
  };
  return acceptance.setup.map((step) => {
    if (step.kind === "fleet-editable-case")
      return {
        kind: "setup-fleet-editable-case",
        ...base,
        caseId: "synthetic-id",
        fleetPartnerId: step.expectedFleetPartnerId,
        status: "open",
      };
    if (step.kind === "role-access-probe")
      return {
        kind: "setup-role-access-probe",
        ...base,
        role: step.role,
        method: step.method,
        url: url(String(step.path)),
        status: [step.expectedStatus].flat()[0],
      };
    if (step.kind === "document-upload") {
      const documentType = (step.intentBody as Json).documentType;
      return {
        kind: "setup-document-upload",
        ...base,
        intentUrl: url(String(step.intentPath)),
        confirmUrl: url(String(step.confirmPath)),
        sha256: "d".repeat(64),
        readbackSha256: "d".repeat(64),
        ...(documentType ? { confirmDocumentType: documentType } : {}),
        reviewerDownloadStatus: 200,
        reviewerReadbackSha256: "d".repeat(64),
      };
    }
    return {
      kind: "setup",
      ...base,
      method: step.method,
      url: url(String(step.path)),
      status: 200,
      captures: [],
    };
  });
}

/** One complete, passing run of the formal fixture (or a given variant). */
function sample(manifest: Manifest = formalManifest()): Sample {
  const specs: Spec[] = [];
  const evidence: Json[] = [];
  const add = (title: string, records: Json[]) => {
    const index = specs.length;
    const startedAt = runStart + index * testSpacingMs;
    const id = `synthetic-spec-${index}`;
    specs.push({
      id,
      title,
      ok: true,
      file: "operational-browser-acceptance.spec.ts",
      tests: [
        {
          expectedStatus: "passed",
          status: "expected",
          results: [
            {
              workerIndex: 0,
              retry: 0,
              status: "passed",
              duration: 1_000,
              errors: [],
              startTime: new Date(startedAt).toISOString(),
            },
          ],
        },
      ],
    });
    records.forEach((record, offset) =>
      evidence.push({
        ...record,
        workerIndex: 0,
        retry: 0,
        testId: id,
        candidateSha: sha,
        journalId: "e".repeat(64),
        recordedAt: new Date(startedAt + 50 + offset).toISOString(),
      }),
    );
  };
  add(contractTitle, [{ kind: "fleet-application-session" }]);
  for (const journey of manifest.journeys)
    add(operationTitle(journey.id), operationRecords(journey));
  add(documentTitle(manifest.documentAcceptance.id), documentRecords(manifest));
  for (const journey of manifest.journeys)
    add(routeTitle(journey.id), [
      {
        kind: "route",
        journey: journey.id,
        surface: journey.surface,
        actorScope: journey.actorScope,
        url: url("/"),
      },
    ]);
  add(
    retiredTitle,
    manifest.retiredSurfaces.map(({ id }) => ({
      kind: "retired-surface",
      surface: id,
      url: url("/"),
      status: 404,
    })),
  );
  return {
    expectedSha: sha,
    manifest,
    evidence: {
      candidateSha: sha,
      manifest: "synthetic-manifest.json",
      evidence,
    },
    report: {
      config: { metadata: { gitCommit: { hash: sha } } },
      suites: [{ title: "operational-browser-acceptance.spec.ts", specs }],
      errors: [],
      stats: {
        startTime: new Date(runStart - 500).toISOString(),
        duration: specs.length * testSpacingMs + 1_000,
        expected: specs.length,
        skipped: 0,
        unexpected: 0,
        flaky: 0,
      },
    },
    applications: [...applications],
  };
}

const run = (input: ReconciliationInput) => reconcileRoleJourneyEvidence(input);
const specsOf = (value: Sample) => value.report.suites[0]!.specs;
const specOf = (value: Sample, title: string) =>
  specsOf(value).find((spec) => spec.title === title)!;
/** Every check that did not pass, as "item/check status reasons". */
const gaps = (result: Reconciliation) =>
  result.items.flatMap((item) =>
    item.checks
      .filter((check) => check.status !== "passed")
      .map(
        (check) =>
          `${item.group}:${item.id}/${check.name} ${check.status} ${check.reasons.join("+")}`,
      ),
  );
const outcomes = (result: Reconciliation) =>
  new Set(
    result.items
      .flatMap(({ checks }) => checks)
      .filter(({ status }) => status !== "passed")
      .map(({ status, reasons }) => `${status} ${reasons.join("+")}`),
  );
const passingGroups = (result: Reconciliation) =>
  result.items
    .filter(({ status }) => status === "passed")
    .map(({ group }) => group);
const nonPassingItems = (result: Reconciliation) =>
  result.items
    .filter((item) => item.status !== "passed")
    .map((item) => `${item.group}:${item.id} ${item.status}`);
const find = (value: Sample, match: Json) =>
  value.evidence.evidence.find((record) =>
    Object.entries(match).every(([key, expected]) => record[key] === expected),
  )!;
const drop = (value: Sample, record: Json) => {
  value.evidence.evidence = value.evidence.evidence.filter(
    (candidate) => candidate !== record,
  );
};
function setOutcome(value: Sample, title: string, outcome: "failed" | "skip") {
  const test = specOf(value, title).tests[0]!;
  value.report.stats.expected -= 1;
  if (outcome === "skip") {
    // Playwright reports ok:true for a skipped test.
    test.status = "skipped";
    test.expectedStatus = "skipped";
    test.results[0]!.status = "skipped";
    value.report.stats.skipped += 1;
    return;
  }
  specOf(value, title).ok = false;
  test.status = "unexpected";
  test.results[0]!.status = "failed";
  value.report.stats.unexpected += 1;
}

describe("complete synthetic run of the formal fixture", () => {
  it("lists every journey, the document matrix, each route and the retired surface", () => {
    const value = sample();
    const result = run(value);
    expect(result.problems).toEqual([]);
    expect(gaps(result)).toEqual([]);
    expect(result.verdict).toBe("passed");
    const ids = value.manifest.journeys.map(({ id }) => id);
    expect(ids).toHaveLength(7);
    expect(result.items.map((item) => `${item.group}:${item.id}`)).toEqual([
      "manifest-contract:formal-manifest",
      ...ids.map((id) => `journey:${id}`),
      `document-role-matrix:${value.manifest.documentAcceptance.id}`,
      ...ids.map((id) => `route:${id}`),
      ...value.manifest.retiredSurfaces.map(
        ({ id }) => `retired-surface:${id}`,
      ),
    ]);
    for (const journey of value.manifest.journeys) {
      const item = result.items.find(
        ({ group, id }) => group === "journey" && id === journey.id,
      )!;
      expect(item.checks.map(({ name }) => name)).toEqual(
        expect.arrayContaining(journey.operations.map(({ name }) => name)),
      );
    }
    const matrix = result.items.find(
      ({ group }) => group === "document-role-matrix",
    )!;
    expect(matrix.checks).toHaveLength(
      value.manifest.documentAcceptance.setup.length,
    );
    expect(result.counts.tests).toEqual({
      declared: 17,
      executed: 17,
      passed: 17,
      failed: 0,
      skipped: 0,
      missing: 0,
    });
  });

  it("never concludes the parent acceptance keys and names what it does not cover", () => {
    const result = run(sample());
    expect(result.parentAcceptance).toEqual({
      full_system_role_journey_evidence: "not-concluded",
      full_system_candidate_sha: "not-concluded",
    });
    const covered = result.covered.map(({ application }) => application);
    expect(covered).toEqual([
      "bank-console-web",
      "channel-partner-portal-web",
      "enterprise-dispatch-web",
      "fleet-partner-portal-web",
      "platform-admin-web",
      "referral-embed-web",
      "tenant-console-web",
    ]);
    const uncovered = result.uncovered.map(({ application }) => application);
    expect([...covered, ...uncovered].sort()).toEqual([...applications].sort());
    // The tenant journey only checks a link into Ops; it never opens Ops.
    expect(result.uncovered).toContainEqual({
      application: "ops-console-web",
      reason: "link-target-only",
    });
    for (const application of ["driver-app", "passenger-app"])
      expect(result.uncovered).toContainEqual({
        application,
        reason: "no-declared-journey",
      });
  });

  it("requires both records when a navigation declares a readback", () => {
    const manifest = formalManifest();
    const journey = manifest.journeys[0]!;
    const navigation = journey.operations.find(
      ({ kind }) => kind === "navigation",
    )!;
    navigation.readback = {
      url: "/x",
      idPath: "id",
      statePath: "s",
      expectedState: "ready",
    };
    const complete = sample(manifest);
    expect(run(complete).verdict).toBe("passed");
    for (const kind of ["navigation", "mutation-readback"]) {
      const value = sample(manifest);
      drop(value, find(value, { kind, operation: navigation.name }));
      const result = run(value);
      expect(result.verdict).toBe("rejected");
      expect(gaps(result)).toEqual([
        `journey:${journey.id}/${navigation.name} missing record-kind-mismatch`,
      ]);
    }
  });
});

describe("inputs that cannot be verified", () => {
  it.each(["expectedSha", "manifest", "evidence", "report"] as const)(
    "is unverified without %s",
    (key) => {
      const value: ReconciliationInput = { ...sample(), [key]: undefined };
      const result = run(value);
      expect(result.verdict).toBe("unverified");
      expect(result.problems).toEqual([`input:${key}:missing`]);
      // The contract test needs no record, so the report alone can settle it.
      expect(passingGroups(result)).toEqual(
        key === "evidence" ? ["manifest-contract"] : [],
      );
    },
  );

  it.each([
    ["evidence", []],
    ["evidence", { candidateSha: sha }],
    ["report", null],
    ["report", { suites: [] }],
    ["manifest", "text"],
    ["manifest", { version: 2, journeys: [] }],
  ] as const)("is unverified when %s is malformed (%j)", (key, bad) => {
    const result = run({ ...sample(), [key]: bad } as ReconciliationInput);
    expect(result.verdict).toBe("unverified");
    expect(result.problems).toEqual([`input:${key}:malformed`]);
    // The contract test needs no record, so the report alone can settle it.
    expect(passingGroups(result)).toEqual(
      key === "evidence" ? ["manifest-contract"] : [],
    );
  });

  it.each([sha.slice(0, 7), "0".repeat(40), sha.toUpperCase(), `${sha} `])(
    "needs the full expected SHA, not %j",
    (expectedSha) => {
      const result = run({ ...sample(), expectedSha });
      expect(result.verdict).toBe("unverified");
      expect(result.problems).toEqual(["input:expectedSha:malformed"]);
      expect(result.expectedSha).toBeNull();
    },
  );

  it("is unverified when the report does not say which version it ran", () => {
    const value = sample();
    delete value.report.config.metadata.gitCommit;
    const result = run(value);
    expect(result.verdict).toBe("unverified");
    expect(result.problems).toEqual(["report:version-missing"]);
    expect(result.counts.tests.passed).toBe(0);
  });

  it("is unverified when the uncovered surfaces cannot be listed", () => {
    expect(run({ ...sample(), applications: [] })).toMatchObject({
      verdict: "unverified",
      problems: ["input:applications:missing"],
    });
    expect(
      run({
        ...sample(),
        applications: applications.filter(
          (name) => name !== "bank-console-web",
        ),
      }),
    ).toMatchObject({
      verdict: "unverified",
      problems: ["applications:unmapped:bank-statement-download"],
    });
  });

  it("refuses a fixture that dropped the document matrix or retired list", () => {
    for (const key of ["documentAcceptance", "retiredSurfaces"]) {
      const value = sample();
      delete (value.manifest as Json)[key];
      expect(run(value)).toMatchObject({
        verdict: "unverified",
        problems: ["input:manifest:malformed"],
      });
    }
  });
});

describe("fixture entries without an expectation to compare", () => {
  // Otherwise an absent expectation would equal an absent record field.
  const operation = (value: Sample, kind: string) =>
    value.manifest.journeys
      .flatMap(({ operations }) => operations)
      .find((entry) => (entry.responseKind ?? entry.kind) === kind)!;
  const step = (value: Sample, kind?: string) =>
    value.manifest.documentAcceptance.setup.find(
      (entry) => entry.kind === kind,
    )!;
  it.each([
    ["absence", "control"],
    ["navigation", "expectedPath"],
    ["intent", "expectedPathPattern"],
    ["download", "expectedContentTypeIncludes"],
    ["json", "readback"],
  ])("refuses operation %s without %s", (kind, key) => {
    const value = sample();
    delete operation(value, kind)[key];
    expect(run(value)).toMatchObject({
      verdict: "unverified",
      problems: ["input:manifest:malformed"],
    });
  });

  it.each([
    [undefined, "path"],
    [undefined, "method"],
    ["document-upload", "confirmPath"],
    ["role-access-probe", "role"],
    ["role-access-probe", "expectedStatus"],
    ["fleet-editable-case", "expectedFleetPartnerId"],
  ])("refuses step %s without %s", (kind, key) => {
    const value = sample();
    delete step(value, kind)[key];
    expect(run(value)).toMatchObject({
      verdict: "unverified",
      problems: ["input:manifest:malformed"],
    });
  });

  it("refuses an unusable path pattern or readback state", () => {
    const pattern = sample();
    operation(pattern, "intent").expectedPathPattern = "(";
    const state = sample();
    delete (operation(state, "json").readback as Json).expectedState;
    for (const value of [pattern, state])
      expect(run(value).problems).toEqual(["input:manifest:malformed"]);
  });
});

describe("version binding", () => {
  it("rejects a run of another version", () => {
    const result = run({ ...sample(), expectedSha: otherSha });
    expect(result.verdict).toBe("rejected");
    expect(result.problems).toEqual([
      "evidence:version-mismatch",
      `evidence:record-version-mismatch:${sample().evidence.evidence.length}`,
      "report:version-mismatch",
    ]);
    expect(result.counts.tests.passed).toBe(0);
    expect(result.counts.checks.passed).toBe(0);
  });

  it("rejects each artifact that alone names another version", () => {
    const evidence = sample();
    evidence.evidence.candidateSha = otherSha;
    expect(run(evidence)).toMatchObject({
      verdict: "rejected",
      problems: ["evidence:version-mismatch"],
    });
    expect(run(evidence).counts.checks.passed).toBe(0);

    const report = sample();
    report.report.config.metadata.gitCommit!.hash = otherSha;
    expect(run(report)).toMatchObject({
      verdict: "rejected",
      problems: ["report:version-mismatch"],
    });
    expect(run(report).counts.tests.passed).toBe(0);

    const manifest = sample();
    manifest.manifest.candidateSha = otherSha;
    expect(run(manifest)).toMatchObject({
      verdict: "rejected",
      problems: ["manifest:version-mismatch"],
    });
  });

  it("accepts a materialized manifest that names the expected version", () => {
    const value = sample();
    value.manifest.candidateSha = sha;
    expect(run(value).verdict).toBe("passed");
  });

  it("rejects one record of another version, whatever its kind", () => {
    const operation = sample();
    find(operation, { kind: "download" }).candidateSha = otherSha;
    const operationResult = run(operation);
    expect(operationResult.verdict).toBe("rejected");
    expect(operationResult.problems).toEqual([
      "evidence:record-version-mismatch:1",
    ]);
    expect(gaps(operationResult)).toEqual([
      "journey:bank-statement-download/download missing record-version-mismatch",
    ]);

    const unrelated = sample();
    find(unrelated, { kind: "fleet-application-session" }).candidateSha =
      otherSha;
    const unrelatedResult = run(unrelated);
    expect(unrelatedResult.verdict).toBe("rejected");
    expect(unrelatedResult.problems).toEqual([
      "evidence:record-version-mismatch:1",
    ]);
    expect(gaps(unrelatedResult)).toEqual([]);
  });
});

describe("a record and a passing test are both required", () => {
  it("rejects when any single declared record is missing", () => {
    const total = sample().evidence.evidence.length;
    let removed = 0;
    for (let index = 0; index < total; index += 1) {
      const value = sample();
      const record = value.evidence.evidence[index]!;
      if (record.kind === "fleet-application-session") continue;
      drop(value, record);
      const result = run(value);
      const label = `${String(record.kind)} ${String(record.operation ?? "")}`;
      expect(result.verdict, label).toBe("rejected");
      expect(result.problems, label).toEqual([]);
      expect(gaps(result), label).toHaveLength(1);
      expect(gaps(result)[0], label).toMatch(/ missing record-missing$/);
      removed += 1;
    }
    // 15 operations, 9 first-visit records, 69 steps, 7 routes, 1 retired.
    expect(removed).toBe(101);
  });

  it("names the operation whose record is absent", () => {
    const value = sample();
    drop(value, find(value, { operation: "withdraw" }));
    const result = run(value);
    expect(gaps(result)).toEqual([
      "journey:fleet-submit-read-withdraw-resubmit/withdraw missing record-missing",
    ]);
    expect(nonPassingItems(result)).toEqual([
      "journey:fleet-submit-read-withdraw-resubmit missing",
    ]);
  });

  it("rejects a failed test even though all of its records exist", () => {
    for (const { title } of specsOf(sample())) {
      const value = sample();
      setOutcome(value, title, "failed");
      const result = run(value);
      expect(result.verdict, title).toBe("rejected");
      expect(result.problems, title).toEqual([]);
      expect(outcomes(result), title).toEqual(new Set(["failed test-failed"]));
      expect(result.counts.tests, title).toMatchObject({
        executed: 17,
        passed: 16,
        failed: 1,
        skipped: 0,
      });
    }
  });

  it("shows which operation a failed journey did not reach", () => {
    const value = sample();
    setOutcome(
      value,
      operationTitle("enterprise-create-read-update-cancel"),
      "failed",
    );
    drop(
      value,
      find(value, {
        journey: "enterprise-create-read-update-cancel",
        operation: "cancel",
      }),
    );
    expect(gaps(run(value))).toEqual([
      "journey:enterprise-create-read-update-cancel/create failed test-failed",
      "journey:enterprise-create-read-update-cancel/update failed test-failed",
      "journey:enterprise-create-read-update-cancel/cancel failed test-failed+record-missing",
    ]);
  });

  it("rejects a skipped test although Playwright reports ok:true", () => {
    for (const { title } of specsOf(sample())) {
      const value = sample();
      setOutcome(value, title, "skip");
      expect(specOf(value, title).ok).toBe(true);
      const result = run(value);
      expect(result.verdict, title).toBe("rejected");
      expect(outcomes(result), title).toEqual(
        new Set(["skipped test-skipped"]),
      );
      expect(result.counts.tests, title).toMatchObject({
        executed: 16,
        passed: 16,
        skipped: 1,
      });
    }
  });

  it("counts a listed but never started suite as skipped, not run", () => {
    const value = sample();
    for (const spec of specsOf(value)) {
      spec.tests[0]!.status = "skipped";
      spec.tests[0]!.results = [];
    }
    value.report.stats.skipped = value.report.stats.expected;
    value.report.stats.expected = 0;
    const result = run(value);
    expect(result.verdict).toBe("rejected");
    expect(result.counts.tests).toMatchObject({ executed: 0, skipped: 17 });
  });

  it("rejects records whose test is absent from the report", () => {
    const value = sample();
    const title = operationTitle("bank-statement-download");
    value.report.suites[0]!.specs = specsOf(value).filter(
      (spec) => spec.title !== title,
    );
    value.report.stats.expected -= 1;
    const result = run(value);
    expect(result.verdict).toBe("rejected");
    expect(gaps(result)).toEqual([
      "journey:bank-statement-download/download missing test-missing",
    ]);
    expect(result.counts.tests).toMatchObject({ executed: 16, missing: 1 });
  });

  it("rejects passing tests with no evidence at all", () => {
    const value = sample();
    value.evidence.evidence = [];
    const result = run(value);
    expect(result.verdict).toBe("rejected");
    expect(result.problems).toEqual(["evidence:empty"]);
    expect(result.counts.tests.passed).toBe(17);
    expect(passingGroups(result)).toEqual(["manifest-contract"]);
  });

  it.each([null, {}, [], "text", { kind: "route" }])(
    "rejects a blank or unbound record (%j)",
    (blank) => {
      const value = sample();
      value.evidence.evidence.push(blank as unknown as Json);
      const result = run(value);
      expect(result.verdict).toBe("rejected");
      expect(result.problems).toEqual(["evidence:record-malformed:1"]);
    },
  );

  it.each([
    ["flaky", "flaky", "passed", ["failed", "passed"]],
    ["an expected failure", "expected", "failed", ["failed"]],
    ["timed out", "unexpected", "passed", ["timedOut"]],
    ["interrupted", "unexpected", "passed", ["interrupted"]],
    ["summarised as expected but failed", "expected", "passed", ["failed"]],
    ["expected to fail but passed", "expected", "failed", ["passed"]],
  ] as const)(
    "does not accept a test that was %s",
    (_label, status, expectedStatus, results) => {
      const value = sample();
      const spec = specOf(value, operationTitle("bank-statement-download"));
      const test = spec.tests[0]!;
      const original = test.results[0]!;
      test.status = status;
      test.expectedStatus = expectedStatus;
      test.results = results.map((outcome) => ({
        ...original,
        status: outcome,
      }));
      if (status !== "expected") {
        value.report.stats.expected -= 1;
        value.report.stats[status] = 1;
      }
      const result = run(value);
      expect(result.verdict).toBe("rejected");
      expect(result.problems).toEqual([]);
      expect(gaps(result)).toEqual([
        "journey:bank-statement-download/download failed test-failed",
      ]);
    },
  );
});

describe("records must belong to the declared operation and test", () => {
  const bank = "journey:bank-statement-download/download";
  const bankRecord = (value: Sample) => find(value, { kind: "download" });

  it("rejects a record of another kind", () => {
    const value = sample();
    bankRecord(value).kind = "mutation-readback";
    const result = run(value);
    expect(result.verdict).toBe("rejected");
    expect(result.problems).toEqual(["evidence:undeclared-record:1"]);
    expect(gaps(result)).toEqual([`${bank} missing record-kind-mismatch`]);
  });

  it.each([
    [
      "another test",
      (record: Json, value: Sample) => {
        record.testId = specOf(value, routeTitle("bank-statement-download")).id;
      },
      "record-other-test",
    ],
    [
      "another attempt",
      (record: Json) => {
        record.retry = 1;
      },
      "record-other-attempt",
    ],
    [
      "another worker",
      (record: Json) => {
        record.workerIndex = 3;
      },
      "record-other-attempt",
    ],
    [
      "an earlier run",
      (record: Json) => {
        record.recordedAt = new Date(runStart - 3_600_000).toISOString();
      },
      "record-outside-run",
    ],
    [
      "a later run",
      (record: Json) => {
        record.recordedAt = new Date(runStart + 3_600_000).toISOString();
      },
      "record-outside-run",
    ],
  ])("rejects a record from %s", (_label, change, reason) => {
    const value = sample();
    change(bankRecord(value), value);
    const result = run(value);
    expect(result.verdict).toBe("rejected");
    expect(gaps(result)).toEqual([`${bank} missing ${reason}`]);
  });

  it("accepts a record after startTime plus duration, as beforeAll time is excluded", () => {
    const value = sample();
    bankRecord(value).recordedAt = new Date(
      Date.parse(
        specOf(value, operationTitle("bank-statement-download")).tests[0]!
          .results[0]!.startTime,
      ) + 3_000,
    ).toISOString();
    expect(run(value).verdict).toBe("passed");
  });

  it.each([
    [{ operation: "approve" }, "readbackState", "submitted"],
    [{ operation: "approve" }, "resultId", ""],
    [{ operation: "approve" }, "actorScope", "tenant_admin"],
    [{ operation: "approve" }, "surface", "fleet"],
    [{ kind: "download" }, "contentType", "text/html"],
    [{ kind: "cross-app-intent" }, "target", "https://x.example.invalid/login"],
    [{ kind: "navigation" }, "target", "https://x.example.invalid/login"],
    [{ kind: "control-absence" }, "control", "#other"],
    [{ kind: "route" }, "actorScope", "someone else"],
    [{ kind: "retired-surface" }, "status", 200],
    [{ kind: "setup-role-access-probe", role: "driver" }, "status", 200],
    [{ kind: "setup-document-upload" }, "reviewerReadbackSha256", undefined],
    [{ kind: "setup-document-upload" }, "readbackSha256", "f".repeat(64)],
    [{ kind: "setup-fleet-editable-case" }, "fleetPartnerId", "other"],
    [{ kind: "setup" }, "status", 500],
    [
      { kind: "referral-first-refusal-zero-orders", phase: "after-refusal" },
      "count",
      1,
    ],
    [{ kind: "referral-same-owner-return" }, "visitKey", "f".repeat(64)],
  ] as const)(
    "fails %j when %s contradicts the declaration",
    (match, key, bad) => {
      const value = sample();
      find(value, match)[key] = bad;
      const result = run(value);
      expect(result.verdict).toBe("rejected");
      expect(result.problems).toEqual([]);
      expect(gaps(result)).toHaveLength(1);
      expect(gaps(result)[0]).toMatch(/ failed record-content-mismatch$/);
    },
  );

  it("rejects a duplicated operation record", () => {
    const value = sample();
    value.evidence.evidence.push({ ...bankRecord(value) });
    const result = run(value);
    expect(result.verdict).toBe("rejected");
    expect(gaps(result)).toEqual([`${bank} missing record-duplicated`]);
  });

  it("rejects records the fixture does not declare", () => {
    const operation = sample();
    operation.evidence.evidence.push({
      ...bankRecord(operation),
      operation: "undeclared",
    });
    const step = sample();
    step.evidence.evidence.push({
      ...find(step, { kind: "setup-role-access-probe" }),
    });
    const retired = sample();
    retired.evidence.evidence.push({
      ...find(retired, { kind: "retired-surface" }),
      surface: "undeclared",
    });
    for (const value of [operation, step, retired])
      expect(run(value)).toMatchObject({
        verdict: "rejected",
        problems: ["evidence:undeclared-record:1"],
      });
  });

  it("rejects evidence joined from two journals", () => {
    const value = sample();
    find(value, { kind: "fleet-application-session" }).journalId = "f".repeat(
      64,
    );
    expect(run(value)).toMatchObject({
      verdict: "rejected",
      problems: ["evidence:mixed-journals"],
    });
  });
});

describe("ambiguous or incomplete lists", () => {
  it("rejects a repeated journey id in the fixture", () => {
    const manifest = formalManifest();
    manifest.journeys.push(structuredClone(manifest.journeys[5]!));
    const value = sample();
    value.manifest = manifest;
    const result = run(value);
    expect(result.verdict).toBe("rejected");
    expect(result.problems).toEqual([
      "manifest:duplicate-id:bank-statement-download",
    ]);
    expect(nonPassingItems(result)).toEqual([
      "journey:bank-statement-download missing",
      "journey:bank-statement-download missing",
      "route:bank-statement-download missing",
      "route:bank-statement-download missing",
    ]);
    expect(outcomes(result)).toEqual(new Set(["missing id-duplicated"]));
  });

  it("rejects a repeated operation name inside one journey", () => {
    const value = sample();
    const journey = value.manifest.journeys[5]!;
    journey.operations.push(structuredClone(journey.operations[0]!));
    expect(run(value)).toMatchObject({
      verdict: "rejected",
      problems: ["manifest:duplicate-operation:bank-statement-download"],
    });
  });

  it("rejects two report entries for the same journey", () => {
    const value = sample();
    const spec = specOf(value, operationTitle("bank-statement-download"));
    specsOf(value).push(structuredClone(spec));
    value.report.stats.expected += 1;
    const result = run(value);
    expect(result.verdict).toBe("rejected");
    expect(gaps(result)).toEqual([
      "journey:bank-statement-download/download missing test-ambiguous",
    ]);
  });

  it("rejects a shortened fixture that hides a journey the run executed", () => {
    const value = sample();
    value.manifest.journeys = value.manifest.journeys.slice(0, 6);
    const result = run(value);
    expect(result.verdict).toBe("rejected");
    expect(gaps(result)).toEqual([]);
    expect(result.problems).toEqual([
      "evidence:undeclared-record:2",
      "report:unlisted-tests:2",
    ]);
  });

  it("rejects report-level errors and totals that do not add up", () => {
    const errors = sample();
    errors.report.errors.push({ message: "synthetic" });
    expect(run(errors)).toMatchObject({
      verdict: "rejected",
      problems: ["report:global-errors:1"],
    });
    const totals = sample();
    totals.report.stats.unexpected = 1;
    expect(run(totals)).toMatchObject({
      verdict: "rejected",
      problems: ["report:totals-mismatch"],
    });
  });

  it("does not guess an unknown first-visit declaration", () => {
    const value = sample();
    value.manifest.journeys[0]!.firstVisitConsentEvidence = "something-new";
    const result = run(value);
    expect(result.verdict).toBe("rejected");
    expect(gaps(result)).toEqual([
      "journey:referral-create-read-cancel-receipt/first-visit-consent missing declaration-unknown",
    ]);
  });
});

describe("offline entry point", () => {
  const directories: string[] = [];
  afterEach(() => {
    vi.restoreAllMocks();
    for (const directory of directories.splice(0))
      fs.rmSync(directory, { recursive: true, force: true });
  });
  function files(value: Sample) {
    const directory = fs.mkdtempSync(
      path.join(os.tmpdir(), "sr-accept-001-dev-10-"),
    );
    directories.push(directory);
    const evidence = path.join(directory, "operational-browser-evidence.json");
    const report = path.join(directory, "report.json");
    fs.writeFileSync(evidence, JSON.stringify(value.evidence));
    fs.writeFileSync(report, JSON.stringify(value.report));
    return { directory, evidence, report };
  }
  function invoke(argv: string[]) {
    const lines: string[] = [];
    const capture = (...parts: unknown[]) => {
      lines.push(parts.map(String).join(" "));
    };
    vi.spyOn(console, "log").mockImplementation(capture);
    vi.spyOn(console, "error").mockImplementation(capture);
    const code = main(argv);
    return { code, output: lines.join("\n") };
  }

  it("reads the formal fixture and accepts files written by the real journal", () => {
    const value = sample();
    const { directory, report } = files(value);
    const journal = createOperationalEvidenceJournal(
      directory,
      sha,
      formalManifestPath,
    );
    for (const record of value.evidence.evidence) journal.record(record);
    journal.flush();
    // The real journal stamps the current time, so place the run around it.
    const now = Date.now();
    for (const spec of specsOf(value))
      spec.tests[0]!.results[0]!.startTime = new Date(
        now - 60_000,
      ).toISOString();
    value.report.stats.startTime = new Date(now - 61_000).toISOString();
    value.report.stats.duration = 120_000;
    fs.writeFileSync(report, JSON.stringify(value.report));
    const { code, output } = invoke([
      "--sha",
      sha,
      "--evidence",
      path.join(directory, "operational-browser-evidence.json"),
      "--report",
      report,
    ]);
    const printed = JSON.parse(output) as Reconciliation;
    expect(printed.problems).toEqual([]);
    expect(printed.verdict).toBe("passed");
    expect(code).toBe(0);
  });

  it("returns non-zero and still lists every item when a file is absent", () => {
    const { evidence, report, directory } = files(sample());
    const complete = ["--sha", sha, "--evidence", evidence, "--report", report];
    expect(invoke(complete).code).toBe(0);
    for (const flag of ["--sha", "--evidence", "--report"]) {
      const index = complete.indexOf(flag);
      const { code, output } = invoke(
        complete.filter((_, at) => at !== index && at !== index + 1),
      );
      const printed = JSON.parse(output) as Reconciliation;
      expect(code, flag).toBe(1);
      expect(printed.verdict, flag).toBe("unverified");
      expect(printed.items, flag).toHaveLength(17);
    }
    const absent = invoke([
      ...complete,
      "--manifest",
      path.join(directory, "absent.json"),
    ]);
    expect(absent.code).toBe(1);
    expect(JSON.parse(absent.output)).toMatchObject({
      verdict: "unverified",
      problems: ["input:manifest:missing"],
    });
    expect(invoke([...complete, "--unknown"]).code).toBe(2);
  });

  it("runs as a script, also through a symbolic link", () => {
    const { directory, evidence, report } = files(sample());
    const script = path.join(
      __dirname,
      "role-journey-evidence-reconciliation.ts",
    );
    const link = path.join(directory, "linked.ts");
    fs.symlinkSync(script, link);
    const tsx = createRequire(__filename).resolve("tsx/cli");
    for (const entry of [script, link]) {
      const child = spawnSync(
        process.execPath,
        [
          tsx,
          entry,
          ...["--sha", otherSha, "--evidence", evidence, "--report", report],
        ],
        { encoding: "utf8", timeout: 30_000 },
      );
      expect(child.status).toBe(1);
      expect(JSON.parse(child.stdout)).toMatchObject({ verdict: "rejected" });
    }
  }, 60_000);

  it("prints no token, query string, personal data or file content", () => {
    const value = sample();
    const secrets = [
      "synthetic-token-9f3",
      "person@example.invalid",
      "0900000009",
      "synthetic-error-text",
      "synthetic-kind",
    ];
    const [token, email, phone, errorText, kind] = secrets;
    for (const record of value.evidence.evidence) {
      for (const key of ["url", "target", "requestUrl", "intentUrl"])
        if (typeof record[key] === "string")
          record[key] = `${String(record[key])}?token=${token}&who=${email}`;
      record.note = `${email} ${phone}`;
    }
    value.evidence.evidence.push({
      ...find(value, { kind: "download" }),
      operation: token,
      journey: email,
    });
    value.evidence.evidence.push({ kind });
    find(value, { kind: "retired-surface" }).candidateSha = token;
    specOf(value, routeTitle("bank-statement-download")).title = String(email);
    setOutcome(value, operationTitle("channel-statement-download"), "failed");
    specOf(
      value,
      operationTitle("channel-statement-download"),
    ).tests[0]!.results[0]!.errors = [{ message: errorText }];
    value.report.errors.push({ message: errorText });
    const { evidence, report, directory } = files(value);
    const argv = ["--sha", sha, "--evidence", evidence, "--report", report];
    const rejected = invoke(argv);
    expect(rejected.code).toBe(1);
    expect(rejected.output).not.toContain("://");
    expect(rejected.output).not.toContain("?");
    for (const secret of secrets) expect(rejected.output).not.toContain(secret);

    fs.writeFileSync(evidence, `{"note":"${token}"`);
    const malformed = invoke(argv);
    expect(JSON.parse(malformed.output)).toMatchObject({
      verdict: "unverified",
      problems: expect.arrayContaining(["input:evidence:malformed"]),
    });
    expect(malformed.output).not.toContain(token);
    expect(malformed.output).not.toContain(directory);

    const wrongSha = invoke(["--sha", String(token), ...argv.slice(2)]);
    expect(wrongSha.output).not.toContain(token);
  });
});

describe("agreement with the acceptance spec", () => {
  it("uses the titles and record kinds the spec and runSetup write", () => {
    const spec = fs.readFileSync(
      path.join(root, "tests/e2e/operational-browser-acceptance.spec.ts"),
      "utf8",
    );
    const setup = fs.readFileSync(
      path.join(root, "tests/e2e/operational-document-upload.ts"),
      "utf8",
    );
    const config = fs.readFileSync(
      path.join(root, "playwright.operational-browser-acceptance.config.ts"),
      "utf8",
    );
    for (const title of [
      contractTitle,
      retiredTitle,
      operationTitle("${journey.id}"),
      routeTitle("${journey.id}"),
      documentTitle("c125-document-storage-scan-readback-role-matrix"),
    ])
      expect(spec).toContain(title);
    const kinds = new Set(
      sample()
        .evidence.evidence.map(({ kind }) => String(kind))
        .filter((kind) => kind !== "fleet-application-session"),
    );
    for (const kind of kinds)
      expect(`${spec}${setup}`, kind).toContain(`kind: "${kind}"`);
    expect(config).toContain("test-results/operational-browser/report.json");
  });
});

describe("empty files, skipped cases and SHA mismatches are never counted as covered", () => {
  const emptySha256 =
    "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
  const directories: string[] = [];

  afterEach(() => {
    vi.restoreAllMocks();
    for (const directory of directories.splice(0))
      fs.rmSync(directory, { recursive: true, force: true });
  });

  function writeSampleFiles(value: Sample) {
    const directory = fs.mkdtempSync(
      path.join(os.tmpdir(), "sr-accept-001-dev-11-"),
    );
    directories.push(directory);
    const manifest = path.join(directory, "manifest.json");
    const evidence = path.join(directory, "operational-browser-evidence.json");
    const report = path.join(directory, "report.json");
    fs.writeFileSync(manifest, JSON.stringify(value.manifest));
    fs.writeFileSync(evidence, JSON.stringify(value.evidence));
    fs.writeFileSync(report, JSON.stringify(value.report));
    return { manifest, evidence, report };
  }

  function invoke(argv: string[]) {
    const lines: string[] = [];
    const capture = (...parts: unknown[]) => {
      lines.push(parts.map(String).join(" "));
    };
    vi.spyOn(console, "log").mockImplementation(capture);
    vi.spyOn(console, "error").mockImplementation(capture);
    const code = main(argv);
    const printed = JSON.parse(lines.join("\n")) as Reconciliation & {
      inputSha256: Record<"manifest" | "evidence" | "report", string | null>;
    };
    return { code, printed };
  }

  const passedCoveredJourneys = (result: Reconciliation) =>
    result.covered
      .flatMap(({ journeys }) => journeys)
      .filter(({ status }) => status === "passed");

  it.each(["evidence", "report", "manifest"] as const)(
    "never counts a 0-byte %s file as covered",
    (key) => {
      const paths = writeSampleFiles(sample());
      fs.writeFileSync(paths[key], "");
      const { code, printed } = invoke([
        "--sha",
        sha,
        "--manifest",
        paths.manifest,
        "--evidence",
        paths.evidence,
        "--report",
        paths.report,
      ]);
      expect(code).toBe(1);
      expect(printed.verdict).toBe("unverified");
      expect(printed.problems).toContain(`input:${key}:malformed`);
      expect(printed.inputSha256[key]).toBe(emptySha256);
      expect(printed.counts.checks.passed).toBe(0);
      expect(passedCoveredJourneys(printed)).toEqual([]);
    },
  );

  it("never counts a skipped journey or all-skipped suite as covered", () => {
    const singleSkip = sample();
    setOutcome(singleSkip, operationTitle("bank-statement-download"), "skip");
    const singlePaths = writeSampleFiles(singleSkip);
    const singleResult = invoke([
      "--sha",
      sha,
      "--manifest",
      singlePaths.manifest,
      "--evidence",
      singlePaths.evidence,
      "--report",
      singlePaths.report,
    ]);
    expect(singleResult.code).toBe(1);
    expect(singleResult.printed.verdict).toBe("rejected");
    expect(singleResult.printed.counts.tests).toMatchObject({
      executed: 16,
      skipped: 1,
    });
    const bankEntry = singleResult.printed.covered.find(
      ({ application }) => application === "bank-console-web",
    );
    expect(bankEntry?.journeys).toEqual([
      {
        id: "bank-statement-download",
        actorScope: "bank_program_admin",
        status: "skipped",
      },
    ]);

    const allSkipped = sample();
    for (const spec of specsOf(allSkipped))
      setOutcome(allSkipped, spec.title, "skip");
    const allPaths = writeSampleFiles(allSkipped);
    const allResult = invoke([
      "--sha",
      sha,
      "--manifest",
      allPaths.manifest,
      "--evidence",
      allPaths.evidence,
      "--report",
      allPaths.report,
    ]);
    expect(allResult.code).toBe(1);
    expect(allResult.printed.verdict).toBe("rejected");
    expect(allResult.printed.counts.tests).toMatchObject({
      executed: 0,
      skipped: 17,
    });
    expect(allResult.printed.counts.checks.passed).toBe(0);
    expect(passedCoveredJourneys(allResult.printed)).toEqual([]);
  });

  it.each([
    ["expected SHA differs", () => otherSha],
    [
      "evidence candidateSha differs",
      (value: Sample) => {
        value.evidence.candidateSha = otherSha;
        return sha;
      },
    ],
    [
      "report gitCommit hash differs",
      (value: Sample) => {
        value.report.config.metadata.gitCommit!.hash = otherSha;
        return sha;
      },
    ],
  ] as const)("never counts coverage when %s", (_label, mutate) => {
    const value = sample();
    const expectedSha = mutate(value);
    const paths = writeSampleFiles(value);
    const { code, printed } = invoke([
      "--sha",
      expectedSha,
      "--manifest",
      paths.manifest,
      "--evidence",
      paths.evidence,
      "--report",
      paths.report,
    ]);
    expect(code).toBe(1);
    expect(printed.verdict).toBe("rejected");
    expect(printed.counts.checks.passed).toBe(0);
    expect(passedCoveredJourneys(printed)).toEqual([]);
    for (const journey of printed.covered.flatMap(({ journeys }) => journeys))
      expect(journey.status).toBe("missing");
  });
});
