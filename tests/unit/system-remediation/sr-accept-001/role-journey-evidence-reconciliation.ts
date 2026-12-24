import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

/** SR-ACCEPT-001-DEV-10: offline check of one deployed operational journey run.
 *
 * Reads the formal journey fixture plus the two files that run leaves behind
 * (operational-browser-evidence.json and Playwright's report.json) and decides,
 * operation by operation, whether the declared journey really ran and passed.
 * A pass needs both sides: the test passed in report.json, and that same test
 * wrote a record of the declared kind for the expected version.
 *
 * Reconnects to the parent card SR-ACCEPT-001
 * (docs/04-uat/system-remediation-20260906/SR-ACCEPT-001.md). Its owner runs:
 *
 *   npx tsx tests/unit/system-remediation/sr-accept-001/role-journey-evidence-reconciliation.ts \
 *     --sha <full expected sha> --evidence <operational-browser-evidence.json> \
 *     --report <report.json> [--manifest <fixture of that version>]
 *
 * --manifest defaults to the fixture in this checkout. If the fixture changed
 * after the expected version, pass the one from `git show <sha>:<fixture>`.
 *
 * A journey's own setup steps are preconditions, not operations, so they
 * are not itemised; for the document role matrix the steps are the contract.
 *
 * A pass covers this batch of journeys on this version only. It never concludes
 * the parent keys full_system_role_journey_evidence or full_system_candidate_sha.
 * This tool downloads nothing, deploys nothing and contacts no environment.
 *
 * Output holds only names from the fixture, fixed codes, counts and digests.
 * Values from the two run files are compared but never printed: they carry full
 * URLs, resource ids and error text.
 */

type Json = Record<string, unknown>;

export type Status = "passed" | "failed" | "skipped" | "missing";
export type Verdict = "passed" | "rejected" | "unverified";
export type Check = { name: string; status: Status; reasons: string[] };
export type Item = {
  group:
    | "manifest-contract"
    | "journey"
    | "document-role-matrix"
    | "route"
    | "retired-surface";
  id: string;
  surface?: string;
  actorScope?: string;
  status: Status;
  checks: Check[];
};
export type Counts = {
  declared: number;
  executed: number;
  passed: number;
  failed: number;
  skipped: number;
  missing: number;
};
export type Reconciliation = {
  parentTask: "SR-ACCEPT-001";
  verdict: Verdict;
  expectedSha: string | null;
  problems: string[];
  /** tests: Playwright tests. checks: declared operations/steps needing a record. */
  counts: { tests: Counts; checks: Counts };
  items: Item[];
  covered: Array<{
    application: string;
    journeys: Array<{ id: string; actorScope: string; status: Status }>;
  }>;
  uncovered: Array<{
    application: string;
    reason: "link-target-only" | "no-declared-journey";
  }>;
  parentAcceptance: {
    full_system_role_journey_evidence: "not-concluded";
    full_system_candidate_sha: "not-concluded";
  };
};
/** `undefined` means the input was not supplied; anything unusable is malformed. */
export type ReconciliationInput = {
  expectedSha: unknown;
  manifest: unknown;
  evidence: unknown;
  report: unknown;
  /** Application directory names, used to list what no journey opens. */
  applications: readonly string[];
};

const root = path.resolve(__dirname, "../../../..");
export const formalManifestPath = path.join(
  root,
  "tests/e2e/fixtures/operational-browser-journeys.json",
);

const specFile = "operational-browser-acceptance.spec.ts";
const candidatePlaceholder = "__SET_DRTS_CANDIDATE_SHA__";
// Test titles as registered by operational-browser-acceptance.spec.ts.
const contractTitle =
  "requires a single immutable candidate SHA and complete formal journey manifest";
const retiredTitle = "retired Concierge remains unreachable";
const operationTitle = (id: string) =>
  `${id} executes its declared operational contract`;
const documentTitle = (id: string) =>
  `${id} executes its declared document contract`;
const routeTitle = (id: string) =>
  `${id} route serves the candidate without fixture fallback`;

/** Kinds the spec writes once per declared operation, route or retired surface. */
const operationKinds = new Set([
  "mutation-readback",
  "download",
  "navigation",
  "cross-app-intent",
  "control-absence",
]);
/** Kinds runOperationalDocumentAcceptance (runSetup) writes, by step kind. */
const stepRecordKinds: Readonly<Record<string, string>> = {
  http: "setup",
  "document-upload": "setup-document-upload",
  "role-access-probe": "setup-role-access-probe",
  "fleet-editable-case": "setup-fleet-editable-case",
};
const stepKinds = new Set(Object.values(stepRecordKinds));

// Both files are stamped by the same machine; this only absorbs clock steps.
const clockToleranceMs = 1_000;

const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isText = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0;
const isFullSha = (value: unknown): value is string =>
  typeof value === "string" &&
  /^[0-9a-f]{40}$/.test(value) &&
  !/^0+$/.test(value);
/** Only short plain names may reach the output. */
const isName = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length <= 80 &&
  /^[a-z0-9]+(?:[ _-][a-z0-9]+)*$/i.test(value);
const pathnameOf = (value: unknown): string | null => {
  try {
    return new URL(String(value)).pathname;
  } catch {
    return null;
  }
};
/** `{{variable}}` in a fixture path stands for one resolved path segment. */
const matchesTemplate = (template: unknown, url: unknown): boolean => {
  const pathname = pathnameOf(url);
  if (!isText(template) || pathname === null) return false;
  // A wholly captured value (a signed download URL) has no fixed shape.
  if (/^\{\{[^}]+\}\}$/.test(template)) return true;
  const pattern = (template.split(/[?#]/, 1)[0] ?? "")
    .split(/\{\{[^}]+\}\}/)
    .map((literal) => literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("[^/]+");
  return new RegExp(`^${pattern}$`).test(pathname);
};

// ---------------------------------------------------------------- fixture

type Operation = Json & { kind: string; name: string };
type Journey = Json & {
  id: string;
  surface: string;
  actorScope: string;
  baseUrlEnv: string;
  operations: Operation[];
};
type Step = Json & { kind?: string };
type Manifest = {
  candidateSha: unknown;
  journeys: Journey[];
  retired: Array<{ id: string }>;
  document: {
    id: string;
    surface: string;
    actorScope: string;
    setup: Step[];
  };
};

const isPattern = (value: unknown): boolean => {
  try {
    return isText(value) && Boolean(new RegExp(value));
  } catch {
    return false;
  }
};
const isReadback = (value: unknown): boolean =>
  isObject(value) && value.expectedState !== undefined;
/** Every expectation compared later must exist: a missing one would otherwise
 * equal a missing record field and pass. */
const isOperation = (value: unknown): value is Operation => {
  if (!isObject(value) || !isName(value.name) || !isText(value.control))
    return false;
  switch (value.kind) {
    case "absence":
      return true;
    case "intent":
      return isPattern(value.expectedPathPattern);
    case "navigation":
      return (
        isText(value.expectedPath) &&
        (value.readback === undefined || isReadback(value.readback))
      );
    case "request":
      return value.responseKind === "download"
        ? isText(value.expectedContentTypeIncludes)
        : value.responseKind === "json" && isReadback(value.readback);
    default:
      return false;
  }
};
const isJourney = (value: unknown): value is Journey =>
  isObject(value) &&
  isName(value.id) &&
  isName(value.surface) &&
  isName(value.actorScope) &&
  isText(value.baseUrlEnv) &&
  Array.isArray(value.operations) &&
  value.operations.length > 0 &&
  value.operations.every(isOperation);
const isStep = (value: unknown): value is Step => {
  if (!isObject(value)) return false;
  switch (stepKind(value)) {
    case "http":
      return isText(value.path) && isText(value.method);
    case "document-upload":
      return isText(value.intentPath) && isText(value.confirmPath);
    case "role-access-probe":
      return (
        isText(value.role) &&
        isText(value.path) &&
        isText(value.method) &&
        value.expectedStatus !== undefined
      );
    case "fleet-editable-case":
      return isText(value.expectedFleetPartnerId);
    default:
      return false;
  }
};
const stepKind = (step: Json) => String(step.kind ?? "http");

/** Null when any list the spec executes is absent, empty or not understood. */
function readManifest(value: unknown): Manifest | null {
  if (!isObject(value) || value.version !== 2) return null;
  const { journeys, retiredSurfaces, documentAcceptance: document } = value;
  if (
    !Array.isArray(journeys) ||
    journeys.length === 0 ||
    !journeys.every(isJourney) ||
    !Array.isArray(retiredSurfaces) ||
    retiredSurfaces.length === 0 ||
    !retiredSurfaces.every(
      (entry): entry is { id: string } => isObject(entry) && isName(entry.id),
    ) ||
    !isObject(document) ||
    !isName(document.id) ||
    !isName(document.surface) ||
    !isName(document.actorScope) ||
    !Array.isArray(document.setup) ||
    document.setup.length === 0 ||
    !document.setup.every(isStep)
  )
    return null;
  return {
    candidateSha: value.candidateSha,
    journeys,
    retired: retiredSurfaces,
    document: {
      id: document.id,
      surface: document.surface,
      actorScope: document.actorScope,
      setup: document.setup,
    },
  };
}

const repeated = (values: readonly string[]) => [
  ...new Set(values.filter((value, index) => values.indexOf(value) !== index)),
];

// ----------------------------------------------------------------- report

type Attempt = { testId: string; retry: unknown; workerIndex: unknown } & {
  startedAt: number;
};
type TestState = { status: Status; reasons: string[]; attempt?: Attempt };
type Report = {
  find: (title: string) => TestState;
  titles: string[];
  endedAt: number;
};

function readSpecs(suites: readonly unknown[]): Json[] | null {
  const specs: Json[] = [];
  for (const suite of suites) {
    if (!isObject(suite)) return null;
    const own = suite.specs ?? [];
    const nested = suite.suites ?? [];
    if (!Array.isArray(own) || !Array.isArray(nested)) return null;
    if (!own.every(isObject)) return null;
    const below = readSpecs(nested);
    if (!below) return null;
    specs.push(...own, ...below);
  }
  return specs;
}

function testState(specs: readonly Json[]): TestState {
  if (specs.length === 0)
    return { status: "missing", reasons: ["test-missing"] };
  const [spec] = specs;
  const tests = Array.isArray(spec!.tests) ? spec!.tests : [];
  const test: unknown = tests[0];
  if (specs.length > 1 || tests.length !== 1 || !isObject(test))
    return { status: "missing", reasons: ["test-ambiguous"] };
  const results = Array.isArray(test.results)
    ? test.results.filter(isObject)
    : [];
  const last = results.at(-1);
  const startedAt = Date.parse(String(last?.startTime));
  const attempt =
    last && isText(spec!.id) && Number.isFinite(startedAt)
      ? {
          attempt: {
            testId: spec!.id,
            retry: last.retry,
            workerIndex: last.workerIndex,
            startedAt,
          },
        }
      : {};
  // spec.ok is also true for skipped and flaky tests, so it is never used.
  if (test.status === "skipped")
    return { status: "skipped", reasons: ["test-skipped"], ...attempt };
  const passed =
    test.status === "expected" &&
    test.expectedStatus === "passed" &&
    results.length === 1 &&
    last?.status === "passed";
  return passed
    ? { status: "passed", reasons: [], ...attempt }
    : { status: "failed", reasons: ["test-failed"], ...attempt };
}

function readReport(value: unknown, problems: string[]): Report | null {
  if (
    !isObject(value) ||
    !Array.isArray(value.suites) ||
    !Array.isArray(value.errors) ||
    !isObject(value.stats)
  )
    return null;
  const all = readSpecs(value.suites);
  const { stats } = value;
  const endedAt =
    Date.parse(String(stats.startTime)) + Number(stats.duration ?? NaN);
  if (!all || !Number.isFinite(endedAt)) return null;
  if (value.errors.length > 0)
    problems.push(`report:global-errors:${value.errors.length}`);
  const totals = { expected: 0, unexpected: 0, flaky: 0, skipped: 0 };
  for (const spec of all)
    for (const test of Array.isArray(spec.tests) ? spec.tests : []) {
      const status = isObject(test) ? String(test.status) : "";
      if (Object.hasOwn(totals, status))
        totals[status as keyof typeof totals]++;
    }
  if (Object.entries(totals).some(([key, total]) => stats[key] !== total))
    problems.push("report:totals-mismatch");
  const titleOf = (spec: Json) =>
    path.posix.basename(String(spec.file)) === specFile
      ? String(spec.title)
      : "";
  return {
    endedAt,
    titles: all.map(titleOf),
    find: (title) => testState(all.filter((spec) => titleOf(spec) === title)),
  };
}

/** Playwright writes the checked-out commit into config.metadata on CI. */
function reportVersion(value: unknown): unknown {
  const config = isObject(value) ? value.config : undefined;
  const metadata = isObject(config) ? config.metadata : undefined;
  const commit = isObject(metadata) ? metadata.gitCommit : undefined;
  return isObject(commit) ? commit.hash : undefined;
}

// --------------------------------------------------------------- evidence

type Entry = Json & { kind: string; testId: string };
type Expectation = {
  kind: string;
  /** Does this record speak about the declared operation or step? */
  about: (record: Entry) => boolean;
  /** Does it state what the fixture declares? */
  agrees: (record: Entry) => boolean;
  /** Consume records one by one: equal-looking steps each need their own. */
  consume?: true;
};

const isEntry = (value: unknown): value is Entry =>
  isObject(value) &&
  isText(value.kind) &&
  isText(value.candidateSha) &&
  isText(value.testId) &&
  isText(value.journalId) &&
  Number.isInteger(value.retry) &&
  Number.isInteger(value.workerIndex) &&
  Number.isFinite(Date.parse(String(value.recordedAt)));

/** Why a record is not evidence from this very test run, or null. */
function bindingGap(
  record: Entry,
  attempt: Attempt,
  sha: string,
  endedAt: number,
): string | null {
  if (record.candidateSha !== sha) return "record-version-mismatch";
  if (record.testId !== attempt.testId) return "record-other-test";
  if (
    record.retry !== attempt.retry ||
    record.workerIndex !== attempt.workerIndex
  )
    return "record-other-attempt";
  // The upper bound is the end of the run, not startTime + duration: Playwright
  // leaves beforeAll/afterAll time out of a test's duration.
  const at = Date.parse(String(record.recordedAt));
  return at < attempt.startedAt - clockToleranceMs ||
    at > endedAt + clockToleranceMs
    ? "record-outside-run"
    : null;
}

function operationExpectations(
  journey: Journey,
  operation: Operation,
): Expectation[] {
  const expectation = (
    kind: string,
    agrees: (record: Entry) => boolean,
  ): Expectation => ({
    kind,
    about: (record) =>
      record.journey === journey.id && record.operation === operation.name,
    agrees: (record) =>
      record.surface === journey.surface &&
      record.actorScope === journey.actorScope &&
      agrees(record),
  });
  const { readback } = operation;
  const readbackExpectation = () =>
    expectation(
      "mutation-readback",
      (record) =>
        isObject(readback) &&
        record.readbackState === readback.expectedState &&
        Boolean(record.resultId),
    );
  switch (operation.kind) {
    case "intent":
      return [
        expectation("cross-app-intent", (record) =>
          new RegExp(String(operation.expectedPathPattern)).test(
            pathnameOf(record.target) ?? "",
          ),
        ),
      ];
    case "absence":
      return [
        expectation(
          "control-absence",
          (record) => record.control === operation.control,
        ),
      ];
    case "navigation":
      return [
        ...(readback ? [readbackExpectation()] : []),
        expectation(
          "navigation",
          (record) => pathnameOf(record.target) === operation.expectedPath,
        ),
      ];
    default:
      return operation.responseKind === "download"
        ? [
            expectation("download", (record) =>
              String(record.contentType).includes(
                String(operation.expectedContentTypeIncludes),
              ),
            ),
          ]
        : [readbackExpectation()];
  }
}

/** First-visit records carry no journey id; the test id and visitKey bind them. */
function firstVisitExpectations(
  declaration: string,
  visitKey: unknown,
): Expectation[] {
  const expectation = (kind: string, phase?: string): Expectation => ({
    kind,
    about: (record) => phase === undefined || record.phase === phase,
    agrees: (record) =>
      isText(visitKey) &&
      record.visitKey === visitKey &&
      (phase === undefined || record.count === 0),
  });
  switch (declaration) {
    case "fallback-inactive-same-subject-zero-orders":
      return [
        expectation("referral-first-refusal-zero-orders", "before-refusal"),
        expectation("referral-first-refusal-inactive-readback"),
        expectation("referral-first-refusal-zero-orders", "after-refusal"),
        expectation("referral-first-refusal"),
      ];
    case "privacy-fee-return-same-owner":
      return [
        expectation("referral-first-privacy-post"),
        expectation("referral-first-privacy-readback"),
        expectation("referral-first-fee-post"),
        expectation("referral-first-fee-readback"),
        expectation("referral-same-owner-return"),
      ];
    default:
      return [];
  }
}

function stepExpectation(
  document: Manifest["document"],
  step: Step,
): Expectation {
  const kind = stepKind(step);
  const status = (record: Entry) => Number(record.status);
  const [about, agrees]: [
    (record: Entry) => boolean,
    (record: Entry) => boolean,
  ] = (() => {
    switch (kind) {
      case "document-upload": {
        const { documentType } = isObject(step.intentBody)
          ? step.intentBody
          : {};
        return [
          (record) =>
            matchesTemplate(step.intentPath, record.intentUrl) &&
            matchesTemplate(step.confirmPath, record.confirmUrl) &&
            record.confirmDocumentType === documentType,
          (record) =>
            isText(record.sha256) &&
            record.readbackSha256 === record.sha256 &&
            (!step.reviewerBaseUrlEnv ||
              (record.reviewerDownloadStatus === 200 &&
                record.reviewerReadbackSha256 === record.sha256)),
        ];
      }
      case "role-access-probe":
        return [
          (record) =>
            record.role === step.role &&
            record.method === step.method &&
            matchesTemplate(step.path, record.url),
          (record) => [step.expectedStatus].flat().includes(record.status),
        ];
      case "fleet-editable-case":
        return [
          () => true,
          (record) => record.fleetPartnerId === step.expectedFleetPartnerId,
        ];
      default:
        return [
          (record) =>
            record.method === step.method &&
            matchesTemplate(step.path, record.url),
          (record) => status(record) >= 200 && status(record) < 400,
        ];
    }
  })();
  return {
    kind: stepRecordKinds[kind]!,
    consume: true,
    about: (record) => record.journey === document.id && about(record),
    agrees: (record) =>
      record.surface === document.surface &&
      record.actorScope === document.actorScope &&
      agrees(record),
  };
}

/** Index into documentAcceptance.setup plus its fixture-declared descriptor. */
function stepName(step: Step, index: number): string {
  const body = isObject(step.intentBody) ? step.intentBody : {};
  return [
    `setup[${index}]`,
    stepKind(step),
    ...[step.role, body.documentType, step.method].filter(isName),
  ].join(" ");
}

// ------------------------------------------------------------- applications

/** DRTS_DEV_BANK_CONSOLE_BASE_URL -> bank-console-web, if it exists. */
function applicationFor(
  baseUrlEnv: unknown,
  applications: readonly string[],
): string | undefined {
  const slug = /^DRTS_DEV_([A-Z0-9_]+)_BASE_URL$/
    .exec(String(baseUrlEnv))?.[1]
    ?.toLowerCase()
    .replaceAll("_", "-");
  return applications.find(
    (name) => slug !== undefined && [slug, `${slug}-web`].includes(name),
  );
}

export function listApplications(repositoryRoot = root): string[] {
  const directory = path.join(repositoryRoot, "apps");
  if (!fs.existsSync(directory)) return [];
  return fs
    .readdirSync(directory)
    .filter((name) => fs.existsSync(path.join(directory, name, "package.json")))
    .sort();
}

// ------------------------------------------------------------ reconciliation

const worst = (statuses: readonly Status[]): Status =>
  (["failed", "missing", "skipped"] as const).find((status) =>
    statuses.includes(status),
  ) ?? "passed";

function count(statuses: readonly Status[]): Counts {
  const of = (status: Status) =>
    statuses.filter((candidate) => candidate === status).length;
  return {
    declared: statuses.length,
    executed: of("passed") + of("failed"),
    passed: of("passed"),
    failed: of("failed"),
    skipped: of("skipped"),
    missing: of("missing"),
  };
}

export function reconcileRoleJourneyEvidence(
  input: ReconciliationInput,
): Reconciliation {
  /** Inputs that cannot be judged at all, as opposed to judged and refused. */
  const unverifiable: string[] = [];
  const problems: string[] = [];
  const unusable = (name: string, value: unknown) =>
    unverifiable.push(
      `input:${name}:${value === undefined ? "missing" : "malformed"}`,
    );

  const sha = isFullSha(input.expectedSha) ? input.expectedSha : null;
  if (!sha) unusable("expectedSha", input.expectedSha);

  const manifest = readManifest(input.manifest);
  if (!manifest) unusable("manifest", input.manifest);
  else if (
    sha &&
    manifest.candidateSha !== candidatePlaceholder &&
    manifest.candidateSha !== sha
  )
    problems.push("manifest:version-mismatch");

  // Evidence: keep well-formed records; refuse the file for any foreign one.
  const evidence =
    isObject(input.evidence) && Array.isArray(input.evidence.evidence)
      ? input.evidence
      : null;
  const raw: unknown[] = Array.isArray(evidence?.evidence)
    ? evidence.evidence
    : [];
  const records = raw.filter(isEntry);
  let evidenceUsable = Boolean(sha && evidence);
  if (!evidence) unusable("evidence", input.evidence);
  else {
    if (sha && evidence.candidateSha !== sha) {
      problems.push("evidence:version-mismatch");
      evidenceUsable = false;
    }
    if (raw.length === 0) problems.push("evidence:empty");
    if (records.length < raw.length)
      problems.push(`evidence:record-malformed:${raw.length - records.length}`);
    const foreign = records.filter((record) => record.candidateSha !== sha);
    if (sha && foreign.length > 0)
      problems.push(`evidence:record-version-mismatch:${foreign.length}`);
    if (new Set(records.map(({ journalId }) => journalId)).size > 1)
      problems.push("evidence:mixed-journals");
  }

  const reportProblems: string[] = [];
  const report = readReport(input.report, reportProblems);
  let reportUsable = Boolean(sha && report);
  if (!report) unusable("report", input.report);
  else if (sha) {
    const version = reportVersion(input.report);
    if (version !== sha) {
      reportUsable = false;
      if (isText(version)) reportProblems.unshift("report:version-mismatch");
      else unverifiable.push("report:version-missing");
    }
  }

  const testStates = new Map<string, TestState>();
  const testFor = (title: string, duplicated = false): TestState => {
    const state: TestState = duplicated
      ? { status: "missing", reasons: ["id-duplicated"] }
      : reportUsable
        ? report!.find(title)
        : { status: "missing", reasons: ["report-unusable"] };
    testStates.set(title, state);
    return state;
  };

  const consumed = new Set<Entry>();
  const recordGap = (
    { kind, about, agrees, consume }: Expectation,
    attempt: Attempt,
  ): string | null => {
    if (!evidenceUsable) return "evidence-unusable";
    const candidates = records.filter(
      (record) =>
        record.kind === kind && about(record) && !consumed.has(record),
    );
    const bound = candidates.filter(
      (record) => bindingGap(record, attempt, sha!, report!.endedAt) === null,
    );
    const [match] = bound;
    if (!match) {
      const [stray] = candidates;
      if (stray) return bindingGap(stray, attempt, sha!, report!.endedAt);
      return operationKinds.has(kind) &&
        records.some(
          (record) => operationKinds.has(record.kind) && about(record),
        )
        ? "record-kind-mismatch"
        : "record-missing";
    }
    if (consume) consumed.add(match);
    else if (bound.length > 1) return "record-duplicated";
    return agrees(match) ? null : "record-content-mismatch";
  };
  /** The test result decides first; a passing test still needs its records. */
  const judge = (
    name: string,
    test: TestState,
    expectations: readonly Expectation[],
  ): Check => {
    const gaps = test.attempt
      ? expectations
          .map((expectation) => recordGap(expectation, test.attempt!))
          .filter((gap) => gap !== null)
      : [];
    const status =
      test.status !== "passed"
        ? test.status
        : gaps.length === 0 && (test.attempt || expectations.length === 0)
          ? "passed"
          : gaps.length > 0 &&
              gaps.every((gap) => gap === "record-content-mismatch")
            ? "failed"
            : "missing";
    return { name, status, reasons: [...test.reasons, ...new Set(gaps)] };
  };

  const items: Item[] = [];
  const add = (item: Omit<Item, "status">) =>
    items.push({
      ...item,
      status: worst(item.checks.map(({ status }) => status)),
    });

  if (manifest) {
    const { journeys, document, retired } = manifest;
    const duplicates = new Set([
      ...repeated([...journeys.map(({ id }) => id), document.id]),
      ...repeated(retired.map(({ id }) => id)),
    ]);
    for (const id of duplicates) problems.push(`manifest:duplicate-id:${id}`);

    add({
      group: "manifest-contract",
      id: "formal-manifest",
      checks: [judge("test", testFor(contractTitle), [])],
    });

    const declared = new Set<string>();
    const key = (...parts: unknown[]) => JSON.stringify(parts);
    for (const journey of journeys) {
      const test = testFor(
        operationTitle(journey.id),
        duplicates.has(journey.id),
      );
      const names = repeated(journey.operations.map(({ name }) => name));
      if (names.length > 0)
        problems.push(`manifest:duplicate-operation:${journey.id}`);
      const checks = journey.operations.map((operation) => {
        const expectations = operationExpectations(journey, operation);
        for (const { kind } of expectations)
          declared.add(key(kind, journey.id, operation.name));
        return judge(
          operation.name,
          names.includes(operation.name)
            ? { status: "missing", reasons: ["id-duplicated"] }
            : test,
          expectations,
        );
      });
      const visitKey = records.find(
        ({ kind, testId }) =>
          kind.startsWith("referral-first-") && testId === test.attempt?.testId,
      )?.visitKey;
      for (const [name, declaration] of [
        ["first-visit-refusal", journey.firstVisitRefusalEvidence],
        ["first-visit-consent", journey.firstVisitConsentEvidence],
      ] as const) {
        if (declaration === undefined) continue;
        const expectations = firstVisitExpectations(
          String(declaration),
          visitKey,
        );
        checks.push(
          expectations.length > 0
            ? judge(name, test, expectations)
            : { name, status: "missing", reasons: ["declaration-unknown"] },
        );
      }
      add({
        group: "journey",
        id: journey.id,
        surface: journey.surface,
        actorScope: journey.actorScope,
        checks,
      });
    }

    const documentTest = testFor(
      documentTitle(document.id),
      duplicates.has(document.id),
    );
    add({
      group: "document-role-matrix",
      id: document.id,
      surface: document.surface,
      actorScope: document.actorScope,
      checks: document.setup.map((step, index) =>
        judge(stepName(step, index), documentTest, [
          stepExpectation(document, step),
        ]),
      ),
    });

    for (const journey of journeys) {
      declared.add(key("route", journey.id));
      add({
        group: "route",
        id: journey.id,
        surface: journey.surface,
        actorScope: journey.actorScope,
        checks: [
          judge(
            "route",
            testFor(routeTitle(journey.id), duplicates.has(journey.id)),
            [
              {
                kind: "route",
                about: (record) => record.journey === journey.id,
                agrees: (record) =>
                  record.surface === journey.surface &&
                  record.actorScope === journey.actorScope,
              },
            ],
          ),
        ],
      });
    }

    const retiredTest = testFor(retiredTitle);
    for (const { id } of retired) {
      declared.add(key("retired-surface", id));
      add({
        group: "retired-surface",
        id,
        checks: [
          judge(
            "unreachable",
            duplicates.has(id)
              ? { status: "missing", reasons: ["id-duplicated"] }
              : retiredTest,
            [
              {
                kind: "retired-surface",
                about: (record) => record.surface === id,
                agrees: (record) => record.status === 404,
              },
            ],
          ),
        ],
      });
    }

    // A record or test this fixture does not know means the run used another
    // list, so a clean result here would hide part of what was executed.
    if (evidenceUsable) {
      const journeyIds = new Set(journeys.map(({ id }) => id));
      const undeclared = records.filter((record) => {
        const { kind, journey, operation, surface } = record;
        if (operationKinds.has(kind))
          return !declared.has(key(kind, journey, operation));
        if (kind === "route") return !declared.has(key(kind, journey));
        if (kind === "retired-surface")
          return !declared.has(key(kind, surface));
        if (!stepKinds.has(kind) || journeyIds.has(String(journey)))
          return false;
        return journey !== document.id
          ? true
          : documentTest.attempt !== undefined && !consumed.has(record);
      });
      if (undeclared.length > 0)
        problems.push(`evidence:undeclared-record:${undeclared.length}`);
    }
    if (reportUsable) {
      const unlisted = report!.titles.filter((title) => !testStates.has(title));
      if (unlisted.length > 0)
        reportProblems.push(`report:unlisted-tests:${unlisted.length}`);
    }
  }
  problems.push(...reportProblems);

  const applications = [...new Set(input.applications)].filter(isName).sort();
  if (applications.length === 0)
    unverifiable.push("input:applications:missing");
  const opened = new Map<string, Reconciliation["covered"][number]>();
  const linked = new Set<string>();
  for (const journey of manifest?.journeys ?? []) {
    for (const operation of journey.operations) {
      const target = applicationFor(operation.targetBaseUrlEnv, applications);
      if (target) linked.add(target);
    }
    const application = applicationFor(journey.baseUrlEnv, applications);
    if (!application) {
      if (applications.length > 0)
        unverifiable.push(`applications:unmapped:${journey.id}`);
      continue;
    }
    const entry = opened.get(application) ?? { application, journeys: [] };
    entry.journeys.push({
      id: journey.id,
      actorScope: journey.actorScope,
      status: worst(
        items.filter(({ id }) => id === journey.id).map(({ status }) => status),
      ),
    });
    opened.set(application, entry);
  }

  const tests = [...testStates.values()].map(({ status }) => status);
  const checks = items
    .filter(({ group }) => group !== "manifest-contract")
    .flatMap((item) => item.checks.map(({ status }) => status));
  const allPassed =
    items.length > 0 && items.every(({ status }) => status === "passed");
  return {
    parentTask: "SR-ACCEPT-001",
    verdict:
      unverifiable.length > 0
        ? "unverified"
        : problems.length === 0 && allPassed
          ? "passed"
          : "rejected",
    expectedSha: sha,
    problems: [...unverifiable, ...problems],
    counts: { tests: count(tests), checks: count(checks) },
    items,
    covered: applications.flatMap((name) => opened.get(name) ?? []),
    uncovered: applications
      .filter((name) => !opened.has(name))
      .map((application) => ({
        application,
        reason: linked.has(application)
          ? "link-target-only"
          : "no-declared-journey",
      })),
    parentAcceptance: {
      full_system_role_journey_evidence: "not-concluded",
      full_system_candidate_sha: "not-concluded",
    },
  };
}

// ------------------------------------------------------------- entry point

/** Never reports a read or parse error's own text: it can quote the file. */
function loadJson(file: string | undefined): {
  value: unknown;
  sha256: string | null;
} {
  if (file === undefined || !fs.existsSync(file))
    return { value: undefined, sha256: null };
  try {
    const content = fs.readFileSync(file);
    return {
      sha256: crypto.createHash("sha256").update(content).digest("hex"),
      value: (() => {
        try {
          return JSON.parse(content.toString("utf8")) as unknown;
        } catch {
          return null;
        }
      })(),
    };
  } catch {
    return { value: null, sha256: null };
  }
}

/** Exit code: 0 passed, 1 rejected or unverified, 2 unknown argument. */
export function main(argv: readonly string[] = process.argv.slice(2)): number {
  const options = new Map<string, string | undefined>();
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index]!;
    if (!["--sha", "--evidence", "--report", "--manifest"].includes(flag)) {
      console.error(
        "usage: role-journey-evidence-reconciliation.ts --sha <full sha> --evidence <path> --report <path> [--manifest <path>]",
      );
      return 2;
    }
    options.set(flag, argv[index + 1]);
  }
  const manifest = loadJson(options.get("--manifest") ?? formalManifestPath);
  const evidence = loadJson(options.get("--evidence"));
  const report = loadJson(options.get("--report"));
  const result = reconcileRoleJourneyEvidence({
    expectedSha: options.get("--sha"),
    manifest: manifest.value,
    evidence: evidence.value,
    report: report.value,
    applications: listApplications(),
  });
  console.log(
    JSON.stringify(
      {
        ...result,
        inputSha256: {
          manifest: manifest.sha256,
          evidence: evidence.sha256,
          report: report.sha256,
        },
      },
      null,
      2,
    ),
  );
  return result.verdict === "passed" ? 0 : 1;
}

// Resolve links first: a script that silently skips main() would exit 0.
if (
  typeof process.argv[1] === "string" &&
  fs.existsSync(process.argv[1]) &&
  import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href
) {
  process.exitCode = main();
}
