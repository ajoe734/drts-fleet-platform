import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  linkSync,
  lstatSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  evaluateLayerBEvidence,
  evaluateLayerCEvidence,
  evaluateSyntheticLayerBEvidence,
  evaluateSyntheticLayerCEvidence,
  loadAndEvaluateLayerFromEnv,
  type EvidenceLayer,
  type EvidenceRejection,
  type LayerBAuthorization,
  type LayerCAuthorization,
  type LivePushAcceptanceBundle,
  type VerificationState,
} from "./evidence";
import {
  assembleLayerBEvidence,
  readLayerBPersistentRows,
  type AssembleLayerBEvidenceInput,
  type AssembleLayerBEvidenceResult,
  type LayerBEvidenceSource,
  type LayerBPersistentRows,
  type LayerBReadbackCaptures,
  type LayerBReadbackQueryClient,
} from "./layer-b-readback";
import {
  assembleLayerCEvidence,
  readLayerCPersistentRows,
  type LayerCPersistentRows,
  type LayerCReadbackCaptures,
} from "./layer-c-readback";

/**
 * Operator entrypoint for SR-LIVE-PUSH-001-DEV-7 (handback target:
 * SR-LIVE-PUSH-001): reads the persisted rows, assembles Layer B (and Layer C
 * when requested) and writes one evidence file that `live-push.spec.ts` reads.
 *
 * - Reading, assembling and judging all happen in `layer-b-readback.ts`,
 *   `layer-c-readback.ts` and `evidence.ts`. This file has no SQL and no
 *   evidence rule of its own.
 * - Every input is explicit. A missing input stops the run; nothing is assumed.
 * - Reports hold fixed codes and field paths only: no evidence values, no driver
 *   text, no connection settings.
 * - Writing a file is not acceptance. Exit code 0 needs the formal verdict
 *   `verified`, which synthetic data can never reach.
 */

export const DATABASE_URL_ENV = "DRTS_LIVE_PUSH_DATABASE_URL";

export const COLLECT_EXIT_CODES = Object.freeze({
  /** File written and the formal verdict is `verified` for every layer. */
  verified: 0,
  unexpected: 1,
  /** Arguments, input files or connection settings are missing or invalid. */
  invalidInput: 2,
  /** Evidence is incomplete or contradictory; no file is left behind. */
  evidenceNotAssembled: 3,
  databaseFailed: 4,
  /** The output path is taken or could not be written. */
  outputFailed: 5,
  /** File written, but the formal verdict is not `verified`. */
  writtenNotVerified: 6,
});

const LAYER_OPTION_VALUES: Readonly<Record<string, readonly EvidenceLayer[]>> =
  { B: ["B"], "B,C": ["B", "C"] };
const FULL_SHA_RE = /^[0-9a-f]{40}$/;
const INTERRUPT_EXIT_CODES = { SIGINT: 130, SIGTERM: 143 } as const;
const CONNECT_TIMEOUT_MS = 15_000;
const QUERY_TIMEOUT_MS = 60_000;
const CLOSE_TIMEOUT_MS = 5_000;
// Shorter passwords would match ordinary evidence text by coincidence.
const MIN_PASSWORD_LENGTH_TO_SCAN = 8;

const SINGLE_OPTIONS = [
  "layers",
  "entry-slug",
  "authorization-file",
  "captures-file",
  "evidence-source",
  "is-synthetic",
  "base-sha",
  "candidate-sha",
  "deployed-sha",
  "output",
] as const;
const LIST_OPTIONS = [
  "delivery-outbox-id",
  "expected-non-delivery-outbox-id",
  "order-id",
] as const;
const NO_EXPECTED_NON_DELIVERY = "no-expected-non-delivery";

type SingleOption = (typeof SINGLE_OPTIONS)[number];
type ListOption = (typeof LIST_OPTIONS)[number];

export interface CollectMissingItem {
  source: "caller" | "capture" | "database" | "verdict";
  path: string;
}

export interface CollectIssue {
  code: string;
  path: string;
}

export interface CollectVerdict {
  layer: EvidenceLayer;
  state: VerificationState;
  passed: boolean;
  missingRequirements: string[];
  reasons: Pick<EvidenceRejection, "layer" | "code">[];
}

export type CollectStage =
  | "input"
  | "output"
  | "database"
  | "layer_b"
  | "layer_c"
  | "written"
  | "internal";

export interface CollectReport {
  tool: "collect-live-push-evidence";
  stage: CollectStage;
  fileWritten: boolean;
  exitCode: number;
  layers: readonly EvidenceLayer[];
  missing: CollectMissingItem[];
  issues: CollectIssue[];
  sha256: string | null;
  verdicts: CollectVerdict[];
}

/** Filesystem operations used by the collector; replaceable in tests. */
export interface EvidenceFileOps {
  readText(path: string): string;
  /** True for any existing entry, including a dangling symbolic link. */
  exists(path: string): boolean;
  isDirectory(path: string): boolean;
  /** Creates a new private file and flushes it; fails when it exists. */
  writeNew(path: string, content: string): void;
  /** Gives `from` the name `to` in one step; fails when `to` exists. */
  linkNew(from: string, to: string): void;
  remove(path: string): void;
}

export interface CollectRequest {
  layers: readonly EvidenceLayer[];
  entrySlug: string;
  deliveryOutboxIds: readonly string[];
  expectedNonDeliveryOutboxIds: readonly string[];
  orderIds: readonly string[];
  authorization: {
    layerB?: LayerBAuthorization;
    layerC?: LayerCAuthorization;
  };
  captures: {
    layerB?: LayerBReadbackCaptures;
    layerC?: LayerCReadbackCaptures;
  };
  evidenceSource: LayerBEvidenceSource;
  isSynthetic: boolean;
  baseSha: string;
  candidateSha: string;
  deployedSha: string;
  outputPath: string;
}

export interface CollectDependencies {
  client: LayerBReadbackQueryClient;
  files: EvidenceFileOps;
  now: () => Date;
  /** Source of the independent expected SHA used by the formal loader. */
  env: NodeJS.ProcessEnv;
  /** Values that must never reach the evidence file. */
  forbiddenValues: readonly string[];
}

export interface EvidenceDatabaseConnection {
  client: LayerBReadbackQueryClient;
  close(): Promise<void>;
}

export interface CollectCommandIo {
  files: EvidenceFileOps;
  now: () => Date;
  openConnection(connectionString: string): Promise<EvidenceDatabaseConnection>;
  print(text: string): void;
}

export const nodeEvidenceFileOps: EvidenceFileOps = {
  readText: (path) => readFileSync(path, "utf8"),
  exists(path) {
    return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
  },
  isDirectory(path) {
    return statSync(path, { throwIfNoEntry: false })?.isDirectory() === true;
  },
  writeNew(path, content) {
    const fd = openSync(path, "wx", 0o600);
    try {
      writeFileSync(fd, content, "utf8");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  },
  linkNew: (from, to) => linkSync(from, to),
  remove: (path) => unlinkSync(path),
};

function buildReport(
  stage: CollectStage,
  exitCode: number,
  layers: readonly EvidenceLayer[],
  details: Partial<
    Pick<
      CollectReport,
      "missing" | "issues" | "sha256" | "verdicts" | "fileWritten"
    >
  > = {},
): CollectReport {
  return {
    tool: "collect-live-push-evidence",
    stage,
    fileWritten: details.fileWritten ?? false,
    exitCode,
    layers,
    missing: details.missing ?? [],
    issues: details.issues ?? [],
    sha256: details.sha256 ?? null,
    verdicts: details.verdicts ?? [],
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Assembler paths name a record by its outbox id. Reports use the position the
 * caller gave it instead, so no identifier from the evidence is printed.
 */
function createPathRedactor(request: CollectRequest) {
  const labels = [
    ...request.deliveryOutboxIds.map((id, i) => [id, `delivery#${i + 1}`]),
    ...request.expectedNonDeliveryOutboxIds.map((id, i) => [
      id,
      `expected-non-delivery#${i + 1}`,
    ]),
  ] as [string, string][];
  return (path: string): string => {
    for (const [id, label] of labels) {
      path = path.split(`[${id}]`).join(`[${label}]`);
    }
    return path;
  };
}

/**
 * Verdict paths can contain arbitrary keys, so only the record position is
 * kept (for example `layerB.deliveries[2]`).
 */
function verdictRecordPath(path: string): string {
  const match =
    /(?:^|\.)(layer[BC]\.(?:deliveries|expectedNonDeliveries|deviceDeliveries|dedupeVerifications|clickHandoffs)\[\d+\])/.exec(
      path,
    );
  return match?.[1] ?? "verdict";
}

function uniqueBy<T>(items: readonly T[], key: (item: T) => string): T[] {
  return Array.from(new Map(items.map((item) => [key(item), item])).values());
}

/**
 * Runs the existing verdict for one layer before anything is written. The mode
 * follows the declared provenance; `loadAndEvaluateLayerFromEnv` repeats the
 * formal live verdict on the finished file.
 */
function judgeBeforeWriting(
  layer: EvidenceLayer,
  bundle: LivePushAcceptanceBundle,
  request: CollectRequest,
): Pick<CollectReport, "missing" | "issues"> | null {
  const options = { expectedCandidateSha: request.candidateSha };
  let passed: boolean;
  let result: { missingRequirements: string[]; reasons: EvidenceRejection[] };
  if (request.isSynthetic) {
    const synthetic =
      layer === "B"
        ? evaluateSyntheticLayerBEvidence(bundle, options)
        : evaluateSyntheticLayerCEvidence(bundle, options);
    passed = synthetic.schemaValid;
    result = synthetic;
  } else {
    const live =
      layer === "B"
        ? evaluateLayerBEvidence(bundle, options)
        : evaluateLayerCEvidence(bundle, options);
    passed = live.passed;
    result = live;
  }
  if (passed) return null;
  return {
    missing: result.missingRequirements.map((path) => ({
      source: "verdict",
      path,
    })),
    issues: uniqueBy(
      result.reasons.map(({ code, path }) => ({
        code,
        path: verdictRecordPath(path),
      })),
      (issue) => JSON.stringify([issue.code, issue.path]),
    ),
  };
}

/**
 * Compares the caller's order list with the orders the rows belong to, so a
 * mistyped order cannot be ignored silently.
 */
function compareDeclaredOrders(
  request: CollectRequest,
  bundle: LivePushAcceptanceBundle,
): CollectIssue[] {
  const declared = new Set(request.orderIds);
  const delivered = (bundle.layerB?.deliveries ?? []).map((d) => d.orderId);
  const known = new Set([
    ...delivered,
    ...(bundle.layerB?.expectedNonDeliveries ?? []).map((d) => d.orderId),
  ]);
  const issues: CollectIssue[] = [];
  if (request.orderIds.some((id) => !known.has(id))) {
    issues.push({ code: "order_id_not_in_rows", path: "--order-id" });
  }
  if (delivered.some((id) => !declared.has(id))) {
    issues.push({ code: "delivery_order_not_declared", path: "--order-id" });
  }
  return issues;
}

function containsForbiddenValue(
  content: string,
  forbiddenValues: readonly string[],
): boolean {
  return forbiddenValues.some(
    (value) =>
      value !== "" &&
      (content.includes(value) ||
        content.includes(JSON.stringify(value).slice(1, -1))),
  );
}

/**
 * Writes the whole file under a temporary name in the same directory, then
 * names it. `rename()` would silently replace a file created in the meantime,
 * so the final name is a hard link, which fails when the name is taken. All
 * steps are synchronous: a handled signal cannot stop between them.
 */
function writeEvidenceFile(
  files: EvidenceFileOps,
  outputPath: string,
  content: string,
): { named: boolean; problems: string[] } {
  const temporaryPath = join(
    dirname(outputPath),
    `.${basename(outputPath)}.${randomBytes(8).toString("hex")}.tmp`,
  );
  const problems: string[] = [];
  let named = false;
  try {
    files.writeNew(temporaryPath, content);
    // A short write must not become a complete-looking evidence file.
    if (files.readText(temporaryPath) === content) {
      files.linkNew(temporaryPath, outputPath);
      named = true;
    } else {
      problems.push("write_failed");
    }
  } catch (error) {
    problems.push(
      (error as NodeJS.ErrnoException | null)?.code === "EEXIST"
        ? "output_exists"
        : "write_failed",
    );
  }
  try {
    if (files.exists(temporaryPath)) files.remove(temporaryPath);
  } catch {
    problems.push("temporary_file_not_removed");
  }
  return { named, problems };
}

function checkOutputPath(
  files: EvidenceFileOps,
  outputPath: string,
): string | null {
  try {
    if (files.exists(outputPath)) return "output_exists";
    if (!files.isDirectory(dirname(outputPath))) {
      return "output_directory_missing";
    }
    return null;
  } catch {
    return "output_path_unusable";
  }
}

/** Main flow. The caller owns the database connection. */
export async function collectLivePushEvidence(
  request: CollectRequest,
  deps: CollectDependencies,
): Promise<CollectReport> {
  const { layers } = request;
  const codes = COLLECT_EXIT_CODES;
  const outputProblem = checkOutputPath(deps.files, request.outputPath);
  if (outputProblem) {
    return buildReport("output", codes.outputFailed, layers, {
      issues: [{ code: outputProblem, path: "--output" }],
    });
  }

  let layerBRows: LayerBPersistentRows;
  try {
    layerBRows = await readLayerBPersistentRows(deps.client, request);
  } catch {
    // The driver's error text may contain connection details or row values.
    return buildReport("database", codes.databaseFailed, layers, {
      issues: [{ code: "layer_b_read_failed", path: "database" }],
    });
  }

  const redactPath = createPathRedactor(request);
  const layerBInput: AssembleLayerBEvidenceInput = {
    rows: layerBRows,
    deliveryOutboxIds: request.deliveryOutboxIds,
    expectedNonDeliveryOutboxIds: request.expectedNonDeliveryOutboxIds,
    captures: request.captures.layerB ?? {},
    ...(request.authorization.layerB
      ? { authorization: request.authorization.layerB }
      : {}),
    evidenceSource: request.evidenceSource,
    isSynthetic: request.isSynthetic,
    baseSha: request.baseSha,
    candidateSha: request.candidateSha,
    deployedSha: request.deployedSha,
    generatedAtUtc: deps.now(),
  };
  let layerB: AssembleLayerBEvidenceResult;
  try {
    layerB = assembleLayerBEvidence(layerBInput);
  } catch {
    // Known case: an `http`, `ack` or `activationTransition` capture block that
    // is JSON null makes the assembler throw instead of listing it as missing.
    return buildReport("layer_b", codes.evidenceNotAssembled, layers, {
      issues: [{ code: "layer_b_assembly_failed", path: "layerB" }],
    });
  }
  if (!layerB.ok) {
    return buildReport("layer_b", codes.evidenceNotAssembled, layers, {
      missing: layerB.missing.map(({ source, path }) => ({
        source,
        path: redactPath(path),
      })),
      issues: layerB.issues.map(({ code, path }) => ({
        code,
        path: redactPath(path),
      })),
    });
  }
  const orderIssues = compareDeclaredOrders(request, layerB.bundle);
  const layerBProblems =
    orderIssues.length > 0
      ? { missing: [], issues: orderIssues }
      : judgeBeforeWriting("B", layerB.bundle, request);
  if (layerBProblems) {
    return buildReport(
      "layer_b",
      codes.evidenceNotAssembled,
      layers,
      layerBProblems,
    );
  }

  let bundle: LivePushAcceptanceBundle = layerB.bundle;
  if (layers.includes("C")) {
    let layerCRows: LayerCPersistentRows;
    try {
      layerCRows = await readLayerCPersistentRows(deps.client, request);
    } catch {
      return buildReport("database", codes.databaseFailed, layers, {
        issues: [{ code: "layer_c_read_failed", path: "database" }],
      });
    }
    const layerC = assembleLayerCEvidence({
      evidenceSource: request.evidenceSource,
      isSynthetic: request.isSynthetic,
      candidateSha: request.candidateSha,
      deployedSha: request.deployedSha,
      rows: layerCRows,
      layerBDeliveries: layerB.layerB.deliveries ?? [],
      captures: {
        ...request.captures.layerC,
        ...(request.authorization.layerC
          ? { authorization: request.authorization.layerC }
          : {}),
      },
    });
    if (!layerC.ok) {
      return buildReport("layer_c", codes.evidenceNotAssembled, layers, {
        missing: layerC.missing.map(({ source, path }) => ({ source, path })),
        issues: layerC.issues.map(({ code, path }) => ({ code, path })),
      });
    }
    bundle = { ...layerB.bundle, layerC: layerC.layerC };
    const layerCProblems = judgeBeforeWriting("C", bundle, request);
    if (layerCProblems) {
      return buildReport(
        "layer_c",
        codes.evidenceNotAssembled,
        layers,
        layerCProblems,
      );
    }
  }

  const content = `${JSON.stringify(bundle, null, 2)}\n`;
  if (containsForbiddenValue(content, deps.forbiddenValues)) {
    return buildReport("output", codes.evidenceNotAssembled, layers, {
      issues: [{ code: "connection_secret_in_evidence", path: "evidence" }],
    });
  }
  // The same loader the acceptance spec uses. Only the expected SHA comes from
  // the environment; it is never filled in from this command's own arguments.
  const loaderEnv: NodeJS.ProcessEnv = {
    DRTS_LIVE_PUSH_EVIDENCE_PATH: request.outputPath,
    DRTS_LIVE_PUSH_CANDIDATE_SHA: deps.env.DRTS_LIVE_PUSH_CANDIDATE_SHA,
    CANDIDATE_SHA: deps.env.CANDIDATE_SHA,
  };
  const written = writeEvidenceFile(deps.files, request.outputPath, content);
  if (written.problems.length > 0) {
    return buildReport("output", codes.outputFailed, layers, {
      fileWritten: written.named,
      issues: written.problems.map((code) => ({ code, path: "--output" })),
    });
  }

  const verdicts = layers.map((layer): CollectVerdict => {
    const verdict =
      layer === "B"
        ? loadAndEvaluateLayerFromEnv("B", loaderEnv)
        : loadAndEvaluateLayerFromEnv("C", loaderEnv);
    return {
      layer,
      state: verdict.state,
      passed: verdict.passed,
      missingRequirements: verdict.missingRequirements,
      reasons: uniqueBy(
        verdict.reasons.map((reason) => ({
          layer: reason.layer,
          code: reason.code,
        })),
        (reason) => JSON.stringify([reason.layer, reason.code]),
      ),
    };
  });
  return buildReport(
    "written",
    verdicts.every((verdict) => verdict.passed)
      ? codes.verified
      : codes.writtenNotVerified,
    layers,
    {
      fileWritten: true,
      sha256: createHash("sha256").update(content, "utf8").digest("hex"),
      verdicts,
    },
  );
}

interface ParsedCommand {
  request: Omit<CollectRequest, "authorization" | "captures">;
  authorizationPath: string;
  capturesPath: string;
}

type InputProblems = Pick<CollectReport, "missing" | "issues">;

function parseCommand(
  argv: readonly string[],
):
  | { ok: true; command: ParsedCommand }
  | { ok: false; problems: InputProblems } {
  const problems: InputProblems = { missing: [], issues: [] };
  let values: Record<string, unknown>;
  try {
    values = parseArgs({
      args: [...argv],
      strict: true,
      allowPositionals: false,
      options: {
        ...Object.fromEntries(
          [...SINGLE_OPTIONS, ...LIST_OPTIONS].map((name) => [
            name,
            { type: "string" as const, multiple: true },
          ]),
        ),
        [NO_EXPECTED_NON_DELIVERY]: { type: "boolean" as const },
      },
    }).values;
  } catch {
    // parseArgs repeats the offending text, which could be a pasted secret.
    problems.issues.push({ code: "arguments_not_recognized", path: "argv" });
    return { ok: false, problems };
  }

  const single = (name: SingleOption): string => {
    const given = (values[name] as string[] | undefined) ?? [];
    const value = given[0]?.trim() ?? "";
    if (value === "") {
      problems.missing.push({ source: "caller", path: `--${name}` });
    } else if (given.length > 1) {
      problems.issues.push({ code: "option_repeated", path: `--${name}` });
    }
    return value;
  };
  const list = (name: ListOption): string[] => {
    const given = (values[name] as string[] | undefined) ?? [];
    if (given.some((id) => id.trim() === "")) {
      problems.issues.push({ code: "empty_identifier", path: `--${name}` });
    }
    if (new Set(given).size !== given.length) {
      problems.issues.push({ code: "duplicate_identifier", path: `--${name}` });
    }
    return given;
  };
  const oneOf = <T>(
    name: SingleOption,
    allowed: Readonly<Record<string, T>>,
  ): T | undefined => {
    const value = single(name);
    if (value === "") return undefined;
    if (Object.hasOwn(allowed, value)) return allowed[value];
    problems.issues.push({ code: "invalid_option_value", path: `--${name}` });
    return undefined;
  };
  const fullSha = (name: SingleOption): string => {
    const value = single(name);
    if (value !== "" && !FULL_SHA_RE.test(value)) {
      problems.issues.push({ code: "sha_not_full", path: `--${name}` });
    }
    return value;
  };

  const layers = oneOf("layers", LAYER_OPTION_VALUES);
  const entrySlug = single("entry-slug");
  const deliveryOutboxIds = list("delivery-outbox-id");
  const expectedNonDeliveryOutboxIds = list("expected-non-delivery-outbox-id");
  const orderIds = list("order-id");
  const evidenceSource = oneOf<LayerBEvidenceSource>("evidence-source", {
    live_authorized: "live_authorized",
    synthetic_offline: "synthetic_offline",
  });
  const isSynthetic = oneOf("is-synthetic", { true: true, false: false });
  const baseSha = fullSha("base-sha");
  const candidateSha = fullSha("candidate-sha");
  const deployedSha = fullSha("deployed-sha");
  const authorizationPath = single("authorization-file");
  const capturesPath = single("captures-file");
  const outputPath = single("output");

  if (deliveryOutboxIds.length === 0) {
    problems.missing.push({ source: "caller", path: "--delivery-outbox-id" });
  }
  if (orderIds.length === 0) {
    problems.missing.push({ source: "caller", path: "--order-id" });
  }
  // "None expected" is a statement the caller has to make, not a default.
  const declaresNone = values[NO_EXPECTED_NON_DELIVERY] === true;
  if (expectedNonDeliveryOutboxIds.length === 0 && !declaresNone) {
    problems.missing.push({
      source: "caller",
      path: "--expected-non-delivery-outbox-id",
    });
  }
  if (expectedNonDeliveryOutboxIds.length > 0 && declaresNone) {
    problems.issues.push({
      code: "options_contradict",
      path: `--${NO_EXPECTED_NON_DELIVERY}`,
    });
  }
  if (
    expectedNonDeliveryOutboxIds.some((id) => deliveryOutboxIds.includes(id))
  ) {
    problems.issues.push({
      code: "identifier_in_both_lists",
      path: "--expected-non-delivery-outbox-id",
    });
  }

  if (
    problems.missing.length > 0 ||
    problems.issues.length > 0 ||
    layers === undefined ||
    evidenceSource === undefined ||
    isSynthetic === undefined
  ) {
    return { ok: false, problems };
  }
  return {
    ok: true,
    command: {
      request: {
        layers,
        entrySlug,
        deliveryOutboxIds,
        expectedNonDeliveryOutboxIds,
        orderIds,
        evidenceSource,
        isSynthetic,
        baseSha,
        candidateSha,
        deployedSha,
        outputPath: resolve(outputPath),
      },
      authorizationPath,
      capturesPath,
    },
  };
}

/** Reads `{ "layerB": {...}, "layerC": {...} }`; blocks stay unvalidated. */
function readLayerFile(
  files: EvidenceFileOps,
  path: string,
  option: "--authorization-file" | "--captures-file",
  issues: CollectIssue[],
): { layerB?: unknown; layerC?: unknown } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(files.readText(path));
  } catch {
    // A JSON.parse message quotes the file, so it is not passed on.
    issues.push({ code: "input_file_unreadable", path: option });
    return {};
  }
  if (
    !isPlainObject(parsed) ||
    Object.entries(parsed).some(
      ([key, value]) =>
        (key !== "layerB" && key !== "layerC") || !isPlainObject(value),
    )
  ) {
    issues.push({ code: "input_file_invalid_shape", path: option });
    return {};
  }
  return parsed;
}

function parseConnectionSettings(
  env: NodeJS.ProcessEnv,
): { connectionString: string; forbiddenValues: string[] } | null {
  const connectionString = env[DATABASE_URL_ENV]?.trim() ?? "";
  try {
    const url = new URL(connectionString);
    const passwords = [
      url.password,
      decodeURIComponent(url.password),
      url.searchParams.get("password") ?? "",
      env.PGPASSWORD ?? "",
    ];
    if (
      !["postgres:", "postgresql:"].includes(url.protocol) ||
      // The driver would otherwise fall back to a local default.
      (url.hostname === "" && !url.searchParams.get("host")) ||
      url.pathname.length <= 1
    ) {
      return null;
    }
    return {
      connectionString,
      forbiddenValues: [
        connectionString,
        ...passwords.filter(
          (value) => value.length >= MIN_PASSWORD_LENGTH_TO_SCAN,
        ),
      ],
    };
  } catch {
    return null;
  }
}

/**
 * Command flow: parse arguments, open the connection, run the main flow, close
 * the connection and print one JSON report. Returns the process exit code.
 */
export async function runCollectCommand(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
  io: CollectCommandIo,
): Promise<number> {
  const finish = (report: CollectReport): number => {
    io.print(`${JSON.stringify(report, null, 2)}\n`);
    return report.exitCode;
  };
  const codes = COLLECT_EXIT_CODES;
  let layers: readonly EvidenceLayer[] = [];
  let connection: EvidenceDatabaseConnection | null = null;
  try {
    const parsed = parseCommand(argv);
    if (!parsed.ok) {
      return finish(
        buildReport("input", codes.invalidInput, layers, parsed.problems),
      );
    }
    const { request, authorizationPath, capturesPath } = parsed.command;
    layers = request.layers;

    const inputs: InputProblems = { missing: [], issues: [] };
    const authorization = readLayerFile(
      io.files,
      authorizationPath,
      "--authorization-file",
      inputs.issues,
    ) as CollectRequest["authorization"];
    const captures = readLayerFile(
      io.files,
      capturesPath,
      "--captures-file",
      inputs.issues,
    ) as CollectRequest["captures"];
    if (captures.layerC && "authorization" in captures.layerC) {
      inputs.issues.push({
        code: "authorization_in_captures_file",
        path: "--captures-file",
      });
    }
    const settings = parseConnectionSettings(env);
    if (!settings) {
      if (env[DATABASE_URL_ENV]?.trim()) {
        inputs.issues.push({
          code: "connection_setting_invalid",
          path: DATABASE_URL_ENV,
        });
      } else {
        inputs.missing.push({ source: "caller", path: DATABASE_URL_ENV });
      }
    }
    if (!settings || inputs.issues.length > 0) {
      return finish(buildReport("input", codes.invalidInput, layers, inputs));
    }
    // Checked again right before writing; failing early avoids a wasted read.
    const outputProblem = checkOutputPath(io.files, request.outputPath);
    if (outputProblem) {
      return finish(
        buildReport("output", codes.outputFailed, layers, {
          issues: [{ code: outputProblem, path: "--output" }],
        }),
      );
    }

    try {
      connection = await io.openConnection(settings.connectionString);
    } catch {
      return finish(
        buildReport("database", codes.databaseFailed, layers, {
          issues: [{ code: "connection_failed", path: DATABASE_URL_ENV }],
        }),
      );
    }
    return finish(
      await collectLivePushEvidence(
        { ...request, authorization, captures },
        {
          client: connection.client,
          files: io.files,
          now: io.now,
          env,
          forbiddenValues: settings.forbiddenValues,
        },
      ),
    );
  } catch {
    return finish(
      buildReport("internal", codes.unexpected, layers, {
        issues: [{ code: "unexpected_failure", path: "internal" }],
      }),
    );
  } finally {
    try {
      await connection?.close();
    } catch {
      // The report is already printed; a failed close changes nothing.
    }
  }
}

interface PgClientLike {
  connect(): Promise<unknown>;
  query(
    text: string,
    values?: unknown[],
  ): Promise<{ rows: Record<string, unknown>[] }>;
  end(): Promise<void>;
  on(event: "error", listener: () => void): unknown;
}

async function openPostgresConnection(
  connectionString: string,
): Promise<EvidenceDatabaseConnection> {
  // `pg` is a dependency of the API package, not of the repository root.
  const apiRequire = createRequire(
    new URL("../../../../apps/api/package.json", import.meta.url),
  );
  const { Client } = apiRequire("pg") as {
    Client: new (config: Record<string, unknown>) => PgClientLike;
  };
  const client = new Client({
    connectionString,
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
    query_timeout: QUERY_TIMEOUT_MS,
  });
  // Without a listener, a dropped connection prints the raw driver error.
  client.on("error", () => undefined);
  const close = async () => {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      client.end(),
      new Promise((done) => {
        timer = setTimeout(done, CLOSE_TIMEOUT_MS);
      }),
    ]).finally(() => clearTimeout(timer));
  };
  try {
    await client.connect();
  } catch (error) {
    void client.end().catch(() => undefined);
    throw error;
  }
  return {
    client: {
      async query<TRow>(text: string, values?: readonly unknown[]) {
        const result = await client.query(text, values ? [...values] : []);
        return { rows: result.rows as TRow[] };
      },
    },
    close,
  };
}

if (
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  // Handling the signal keeps it from landing inside the file write.
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => process.exit(INTERRUPT_EXIT_CODES[signal]));
  }
  void runCollectCommand(process.argv.slice(2), process.env, {
    files: nodeEvidenceFileOps,
    now: () => new Date(),
    openConnection: openPostgresConnection,
    print: (text) => process.stdout.write(text),
  }).then(
    (exitCode) => process.exit(exitCode),
    () => process.exit(COLLECT_EXIT_CODES.unexpected),
  );
}
