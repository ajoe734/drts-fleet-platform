import fs from "node:fs";
import path from "node:path";
import {
  loadSources,
  reconcileEvidence,
  type Inputs,
  type Result,
  type TaskAuthority,
  type TaskAuthorityProjection,
} from "./capability-evidence-reconciliation";

/** SR-ACCEPT-001-DEV-4: single offline entry point wiring the DEV-3 reconciler
 * (./capability-evidence-reconciliation.ts, loadSources/reconcileEvidence) to the
 * live task board. It projects ONLY id/required_acceptance/mutates_canonical from
 * ai-status.json (current tasks) and ai-task-archive.jsonl (archived tasks) --
 * never a full task record -- and keeps that projection separate from the
 * de-identified candidate snapshot and real-check receipts, which are supplied
 * separately via --inputs and are never derived from the task board. This never
 * reads board secrets, contacts a provider, or touches a deployed environment;
 * it is a read-only preflight that reconnects to the parent SR-ACCEPT-001
 * (docs/04-uat/system-remediation-20260906/SR-ACCEPT-001.md) without replacing
 * that card's own delivery or external acceptance.
 */

export type MinimalTaskRecord = {
  id: string;
  required_acceptance?: unknown;
  mutates_canonical?: unknown;
};

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;

const isMinimalTaskRecord = (value: unknown): value is MinimalTaskRecord => {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return isNonEmptyString(v.id);
};

export type AuthoritySourceRead = {
  records: MinimalTaskRecord[];
  invalid: string[];
};

/** Reads only id/required_acceptance/mutates_canonical from the current task board. */
export function readCurrentTaskAuthority(
  statusPath: string,
): AuthoritySourceRead {
  const label = path.basename(statusPath);
  const invalid: string[] = [];
  if (!fs.existsSync(statusPath)) {
    return { records: [], invalid: [`authority:source_missing:${label}`] };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(statusPath, "utf8"));
  } catch {
    return { records: [], invalid: [`authority:source_unreadable:${label}`] };
  }
  const tasks = (parsed as { tasks?: unknown }).tasks;
  if (!Array.isArray(tasks))
    return { records: [], invalid: [`authority:source_malformed:${label}`] };
  const records: MinimalTaskRecord[] = [];
  tasks.forEach((t, i) => {
    if (!isMinimalTaskRecord(t)) {
      invalid.push(`authority:source_malformed_entry:${label}:${i}`);
      return;
    }
    records.push({
      id: t.id,
      required_acceptance: t.required_acceptance,
      mutates_canonical: t.mutates_canonical,
    });
  });
  return { records, invalid };
}

/** Reads only id/required_acceptance/mutates_canonical from the archived task log
 * (JSON Lines: one archived task record per line). */
export function readArchivedTaskAuthority(
  archivePath: string,
): AuthoritySourceRead {
  const label = path.basename(archivePath);
  if (!fs.existsSync(archivePath))
    return { records: [], invalid: [`authority:source_missing:${label}`] };
  const invalid: string[] = [];
  const records: MinimalTaskRecord[] = [];
  const lines = fs
    .readFileSync(archivePath, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0);
  lines.forEach((line, i) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      invalid.push(`authority:source_malformed_entry:${label}:${i}`);
      return;
    }
    if (!isMinimalTaskRecord(parsed)) {
      invalid.push(`authority:source_malformed_entry:${label}:${i}`);
      return;
    }
    records.push({
      id: parsed.id,
      required_acceptance: parsed.required_acceptance,
      mutates_canonical: parsed.mutates_canonical,
    });
  });
  return { records, invalid };
}

export type AuthorityProjectionResult = {
  authority: TaskAuthorityProjection;
  invalid: string[];
};

const sameAuthority = (a: TaskAuthority, b: TaskAuthority): boolean =>
  a.mutates_canonical === b.mutates_canonical &&
  a.required_acceptance.length === b.required_acceptance.length &&
  a.required_acceptance.every((k) => b.required_acceptance.includes(k));

/** Merges independently-labelled minimal task sources into one authority
 * projection. Fails closed: an entry missing a valid required_acceptance/
 * mutates_canonical, or an id declared by more than one source, is reported as
 * invalid and excluded from the resulting authority rather than silently
 * resolved -- the caller must treat it as unknown, never guess a value.
 */
export function projectTaskAuthority(
  sources: readonly { label: string; records: readonly MinimalTaskRecord[] }[],
): AuthorityProjectionResult {
  const invalid: string[] = [];
  const byId = new Map<string, { label: string; authority: TaskAuthority }>();
  const conflicted = new Set<string>();
  for (const { label, records } of sources) {
    for (const record of records) {
      const required = record.required_acceptance;
      const mutates = record.mutates_canonical;
      const valid =
        Array.isArray(required) &&
        required.every(isNonEmptyString) &&
        new Set(required).size === required.length &&
        typeof mutates === "boolean";
      if (!valid) {
        invalid.push(`authority:${record.id}:incomplete:${label}`);
        conflicted.add(record.id);
        continue;
      }
      const authority: TaskAuthority = {
        required_acceptance: required,
        mutates_canonical: mutates,
      };
      const existing = byId.get(record.id);
      if (!existing) {
        byId.set(record.id, { label, authority });
        continue;
      }
      conflicted.add(record.id);
      invalid.push(
        sameAuthority(existing.authority, authority)
          ? `authority:${record.id}:duplicate:${existing.label}_and_${label}`
          : `authority:${record.id}:conflict:${existing.label}_vs_${label}`,
      );
    }
  }
  const authority: Record<string, TaskAuthority> = {};
  for (const [id, entry] of byId)
    if (!conflicted.has(id)) authority[id] = entry.authority;
  return { authority, invalid };
}

/** Reads the separately-supplied, de-identified candidate snapshot and
 * real-check receipts. This file is never generated from the task board;
 * absence of real receipts here is reported as a gap, not inferred. */
export function loadInputs(inputsPath: string): Inputs {
  const parsed = JSON.parse(
    fs.readFileSync(inputsPath, "utf8"),
  ) as Partial<Inputs>;
  if (
    !isNonEmptyString(parsed.system_sha) ||
    !Array.isArray(parsed.tasks) ||
    !Array.isArray(parsed.receipts)
  )
    throw new Error(
      `${inputsPath} must provide system_sha, tasks[], and receipts[]`,
    );
  return {
    system_sha: parsed.system_sha,
    tasks: parsed.tasks,
    receipts: parsed.receipts,
  };
}

export type RunOptions = {
  /** Directory containing ai-status.json and ai-task-archive.jsonl. */
  statusRoot: string;
  /** Path to the separately-supplied de-identified candidate/receipt snapshot. */
  inputsPath: string;
  /** Override for the docs/04-uat/system-remediation-20260906 root (tests only). */
  sourcesRoot?: string;
};

export type RunReport = {
  result: Result;
  invalid: string[];
  passed: boolean;
};

/** Wires the live task authority projection to the existing, unmodified
 * loadSources/reconcileEvidence reconciler. Never hardcodes a pass/fail result:
 * any authority gap, conflict, or reconciliation gap makes `passed` false.
 */
export function runReconciliation(options: RunOptions): RunReport {
  const current = readCurrentTaskAuthority(
    path.join(options.statusRoot, "ai-status.json"),
  );
  const archived = readArchivedTaskAuthority(
    path.join(options.statusRoot, "ai-task-archive.jsonl"),
  );
  const projected = projectTaskAuthority([
    { label: "current", records: current.records },
    { label: "archived", records: archived.records },
  ]);
  const authorityInvalid = [
    ...current.invalid,
    ...archived.invalid,
    ...projected.invalid,
  ];
  const sources = loadSources(projected.authority, options.sourcesRoot);
  const input = loadInputs(options.inputsPath);
  const result = reconcileEvidence(sources, input);
  const invalid = [...authorityInvalid, ...result.invalid];
  return {
    result,
    invalid,
    passed: authorityInvalid.length === 0 && result.passed,
  };
}

type ParsedArgs = {
  statusRoot?: string | undefined;
  inputsPath?: string | undefined;
};

function parseArgs(argv: readonly string[]): ParsedArgs {
  const args: ParsedArgs = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--inputs") args.inputsPath = argv[++i];
    else if (argv[i] === "--status-root") args.statusRoot = argv[++i];
  }
  return args;
}

/** Only row ids, booleans, and the fixed `missing` diagnostic codes -- never
 * board text, capability/issue descriptions, PII, or secrets. */
export function redactedSummary(report: RunReport) {
  const failed = report.result.rows.filter((r) => !r.passed);
  return {
    passed: report.passed,
    row_count: report.result.rows.length,
    invalid: report.invalid,
    failed_rows: Object.fromEntries(failed.map((r) => [r.id, r.missing])),
  };
}

export function main(argv: readonly string[] = process.argv.slice(2)): number {
  const parsed = parseArgs(argv);
  if (!parsed.inputsPath) {
    console.error(
      "usage: run-capability-evidence-reconciliation.ts --inputs <path> [--status-root <path>]",
    );
    return 2;
  }
  const statusRoot =
    parsed.statusRoot ??
    process.env.AI_STATUS_ROOT ??
    process.env.ORCH_STATUS_ROOT ??
    path.resolve(__dirname, "../../../..");
  const report = runReconciliation({
    statusRoot,
    inputsPath: parsed.inputsPath,
  });
  console.log(JSON.stringify(redactedSummary(report), null, 2));
  return report.passed ? 0 : 1;
}

if (
  typeof process.argv[1] === "string" &&
  import.meta.url === new URL(`file://${process.argv[1]}`).href
) {
  process.exitCode = main();
}
