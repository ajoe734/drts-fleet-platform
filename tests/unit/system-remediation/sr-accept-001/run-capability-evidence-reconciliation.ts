import crypto from "node:crypto";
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
  /** Parallel to `invalid`: the exact, structured record id each corresponding
   * entry is about. A diagnostic string's own text must never be scanned (e.g.
   * via `startsWith`) to recover this -- a record id that itself contains a
   * colon (e.g. "SR-PUBLIC-001:followup") can make an unrelated record's
   * formatted message start with another id's prefix. Callers that need to
   * scope invalid entries to a specific set of ids must compare this field by
   * exact membership, never the formatted message. */
  invalidIds: string[];
};

// tools/development-orchestrator/bin/ai_status.py (:617-621,2940) normalizes
// required_acceptance keys with Python's bare `str(value).strip()`, not
// JS's `String.prototype.trim()` -- the two strip different character sets.
// Python's default strip additionally removes U+001C-U+001F (the file/group/
// record/unit separator control characters) and U+0085 (NEL), none of which
// JS's trim treats as whitespace; conversely JS's trim also removes U+FEFF
// (BOM/zero-width no-break space), which Python's strip leaves untouched.
// Using JS's trim() here would let a required_acceptance key decorated with
// one of those five Python-only whitespace characters keep its decoration
// after projection, so it would never collapse to the canonical key name
// ("live_candidate_sha" / "live_acceptance_candidate_sha") that DEV-3's
// taskMissing (capability-evidence-reconciliation.ts) compares by exact,
// literal string equality to pick which version field a key's evidence_ref
// must match -- silently skipping that key-specific check. And it would let
// a key decorated only with a leading U+FEFF collapse to the canonical name
// when the real board (which never strips U+FEFF) would not, making an
// otherwise-rejected decorated key collide with the real one. This strips
// exactly the character set Python's str.strip() strips (and nothing else),
// so the authority projection never disagrees with the board about which
// literal key name is canonical.
// Built from numeric code points, not literal regex/string escapes: two of
// Python's whitespace code points (U+2028, U+2029) are themselves ECMAScript
// line terminators, which a literal source-embedded copy of them would end
// the enclosing statement at, rather than passing through as data.
const PYTHON_WHITESPACE_CODEPOINTS = [
  0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x1c, 0x1d, 0x1e, 0x1f, 0x20, 0x85, 0xa0,
  0x1680, 0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007,
  0x2008, 0x2009, 0x200a, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000,
];
const PYTHON_WHITESPACE = new Set(
  PYTHON_WHITESPACE_CODEPOINTS.map((cp) => String.fromCharCode(cp)),
);

const pythonStrip = (value: string): string => {
  let start = 0;
  let end = value.length;
  while (start < end && PYTHON_WHITESPACE.has(value[start]!)) start++;
  while (end > start && PYTHON_WHITESPACE.has(value[end - 1]!)) end--;
  return value.slice(start, end);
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
  const invalidIds: string[] = [];
  const record_ = (id: string, message: string) => {
    invalid.push(message);
    invalidIds.push(id);
  };
  const byId = new Map<string, { label: string; authority: TaskAuthority }>();
  const conflicted = new Set<string>();
  for (const { label, records } of sources) {
    for (const record of records) {
      const required = record.required_acceptance;
      const mutates = record.mutates_canonical;
      // See pythonStrip above: normalize with the same whitespace set
      // ai_status.py's `str.strip()` uses, before uniqueness is checked, so a
      // key that differs from its canonical form only by leading/trailing
      // whitespace (by Python's definition, not JS's) can never be stored as
      // -- and later treated by DEV-3's taskMissing as -- a distinct
      // acceptance item from the one acceptance_evidence is actually keyed
      // by. Two keys that only differ by such whitespace now collide and
      // fail closed as a duplicate, rather than silently letting whichever
      // one happens to be in the as-supplied snapshot decide the contract.
      const requiredStrings =
        Array.isArray(required) && required.every(isNonEmptyString)
          ? required.map((key) => pythonStrip(key))
          : undefined;
      const valid =
        requiredStrings !== undefined &&
        new Set(requiredStrings).size === requiredStrings.length &&
        typeof mutates === "boolean";
      if (!valid) {
        record_(record.id, `authority:${record.id}:incomplete:${label}`);
        conflicted.add(record.id);
        continue;
      }
      const authority: TaskAuthority = {
        required_acceptance: requiredStrings,
        mutates_canonical: mutates,
      };
      const existing = byId.get(record.id);
      if (!existing) {
        byId.set(record.id, { label, authority });
        continue;
      }
      conflicted.add(record.id);
      record_(
        record.id,
        sameAuthority(existing.authority, authority)
          ? `authority:${record.id}:duplicate:${existing.label}_and_${label}`
          : `authority:${record.id}:conflict:${existing.label}_vs_${label}`,
      );
    }
  }
  const authority: Record<string, TaskAuthority> = {};
  for (const [id, entry] of byId)
    if (!conflicted.has(id)) authority[id] = entry.authority;
  return { authority, invalid, invalidIds };
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** `TaskSnapshot.required_acceptance` is typed `readonly string[]` -- when
 * absent, omission is legitimate (an empty authority contract has nothing to
 * compare against). But when present it must actually be a string array:
 * reconcileEvidence's own mismatch check (capability-evidence-reconciliation.ts,
 * the `required`/`t.required_acceptance` comparison in `taskMissing`) only
 * fires through an `Array.isArray(t.required_acceptance)` branch or a
 * `required.some(...)` scan over a *non-empty* authority list -- so a
 * malformed, non-array `required_acceptance` on a task whose authority
 * contract is legitimately empty would never be compared against anything
 * and would pass unnoticed. Rejecting the wrong shape here, before that
 * function ever sees it, closes the gap without touching its logic. */
const isValidTaskShape = (value: Record<string, unknown>): boolean =>
  !Object.hasOwn(value, "required_acceptance") ||
  (Array.isArray(value.required_acceptance) &&
    value.required_acceptance.every(isNonEmptyString));

/** `Receipt.sample_count` is typed `number` (required, not optional) --
 * reconcileEvidence only re-checks it as `Number.isInteger(...) && >= 1` on
 * the non-excluded ("real check") branch; a `not_applicable` (excluded)
 * receipt's `sample_count` is never type- or range-checked at all, so a
 * malformed value there (an object, the key missing outright, a negative
 * number, or a non-integer like 0.5) would otherwise pass silently. `0`
 * remains valid: it is the legitimate value for an excluded receipt.
 * `readback_ref`/`exclusion_reason`/`exclusion_source` are each typed
 * `string | undefined` -- legitimately omitted, but if present must actually
 * be a string; reconcileEvidence's own comparisons against these fields never
 * re-check their type, so a non-string value (e.g. `{}`) would otherwise
 * compare unequal to the expected string and could, depending on the branch,
 * pass undetected rather than failing closed. */
const isOptionalString = (value: unknown): boolean =>
  value === undefined || typeof value === "string";

const isValidReceiptShape = (value: Record<string, unknown>): boolean =>
  Number.isInteger(value.sample_count) &&
  (value.sample_count as number) >= 0 &&
  isOptionalString(value.readback_ref) &&
  isOptionalString(value.exclusion_reason) &&
  isOptionalString(value.exclusion_source);

/** Reads the separately-supplied, de-identified candidate snapshot and
 * real-check receipts. This file is never generated from the task board;
 * absence of real receipts here is reported as a gap, not inferred. Never
 * throws a message containing the file's own content: a caller-controlled
 * (not-yet-verified) inputs file must not be able to smuggle its payload into
 * an error string that later reaches a log or terminal. */
export function loadInputs(inputsPath: string): Inputs {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(inputsPath, "utf8"));
  } catch {
    throw new Error(`${inputsPath} is not valid JSON`);
  }
  const candidate = parsed as Partial<Inputs>;
  if (
    !isPlainObject(parsed) ||
    !isNonEmptyString(candidate.system_sha) ||
    !Array.isArray(candidate.tasks) ||
    !candidate.tasks.every(isPlainObject) ||
    !candidate.tasks.every((t) => isValidTaskShape(t)) ||
    !Array.isArray(candidate.receipts) ||
    !candidate.receipts.every(isPlainObject) ||
    !candidate.receipts.every((r) => isValidReceiptShape(r))
  )
    throw new Error(
      `${inputsPath} must provide system_sha, tasks[] (with a string[] required_acceptance when present), and receipts[] (with a numeric sample_count)`,
    );
  return {
    system_sha: candidate.system_sha,
    tasks: candidate.tasks as Inputs["tasks"],
    receipts: candidate.receipts as Inputs["receipts"],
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

/** Union of every task id the official coverage.json actually cites (via
 * sources.coverage, the same field reconcileEvidence's taskMissing reads by),
 * independent of whatever the live board additionally contains. */
function referencedTaskIds(sources: {
  coverage: Readonly<
    Record<
      string,
      { implementation_tasks: unknown; verification_tasks: unknown }
    >
  >;
}): Set<string> {
  const ids = new Set<string>();
  for (const cov of Object.values(sources.coverage)) {
    for (const tid of Array.isArray(cov.implementation_tasks)
      ? cov.implementation_tasks
      : [])
      if (isNonEmptyString(tid)) ids.add(tid);
    for (const tid of Array.isArray(cov.verification_tasks)
      ? cov.verification_tasks
      : [])
      if (isNonEmptyString(tid)) ids.add(tid);
  }
  return ids;
}

/** Wires the live task authority projection to the existing, unmodified
 * loadSources/reconcileEvidence reconciler. Never hardcodes a pass/fail result:
 * any authority gap, conflict, or reconciliation gap makes `passed` false.
 *
 * The live board holds far more tasks than the ones this audit's official
 * coverage.json actually cites. A per-id authority gap (incomplete/duplicate/
 * conflict) only matters -- and only blocks `passed` -- for a task id that
 * coverage.json's implementation_tasks/verification_tasks union actually
 * references; reconcileEvidence itself already looks up taskAuthority only by
 * those ids, so scoping here just keeps the pass/fail decision (and anything
 * printed) aligned with what reconcileEvidence can actually use. Whole-source
 * failures (missing/unreadable/malformed file, or an entry too malformed to
 * even carry an id) still block unconditionally: an unidentifiable entry could
 * be a referenced task, so the source as a whole cannot be trusted.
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
  const sources = loadSources(projected.authority, options.sourcesRoot);
  const referenced = referencedTaskIds(sources);
  const scopedProjectedInvalid = projected.invalid.filter((_entry, i) =>
    referenced.has(projected.invalidIds[i]!),
  );
  const authorityInvalid = [
    ...current.invalid,
    ...archived.invalid,
    ...scopedProjectedInvalid,
  ];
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

/** reconcileEvidence (DEV-3, unmodified) derives these specific diagnostic
 * codes from caller-supplied, not-yet-verified `input.tasks`/`input.receipts`
 * content -- a duplicate or unknown id embeds that payload verbatim -- before
 * it has been checked against any known capability/issue/task identity. They
 * must never reach stdout/stderr carrying that payload: only the fixed code
 * may pass through. Every other diagnostic code is built from already-known,
 * official identifiers (capability/issue ids from source/*.json, task ids from
 * coverage.json) and is safe to print as-is. */
const UNVERIFIED_INPUT_INVALID_PREFIXES = [
  "task:duplicate:",
  "receipt:duplicate:",
  "receipt:unknown_subject:",
  "receipt:unknown_task:",
] as const;

function redactUnverifiedInvalid(entries: readonly string[]): string[] {
  const safe: string[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    const prefix = UNVERIFIED_INPUT_INVALID_PREFIXES.find((p) =>
      entry.startsWith(p),
    );
    const code = prefix ? prefix.slice(0, -1) : entry;
    if (!seen.has(code)) {
      seen.add(code);
      safe.push(code);
    }
  }
  return safe;
}

/** reconcileEvidence's `taskMissing` (DEV-3, unmodified) builds
 * `task:<id>:acceptance:<key>:missing`/`:version_mismatch` by embedding the
 * live task authority's own `required_acceptance` key verbatim. That key is
 * board-authored free text (frequently a full Chinese sentence describing the
 * acceptance condition, never a fixed identifier) and is never checked
 * against any known-safe vocabulary before it is embedded -- so it must be
 * treated exactly like the caller-controlled input payloads redacted above,
 * not printed as-is. Only the row id (an already-known capability/issue id)
 * and the fixed suffix are safe; the key itself is replaced with a one-way,
 * deterministic digest, which still lets a reader see *how many* distinct
 * acceptance items are missing/mismatched without ever recovering their text. */
// The key capture uses `[\s\S]` rather than `.` -- a plain `.` never matches a
// line terminator (LF, CR, U+2028, U+2029), so a board-authored key containing
// one would make this whole-string anchored pattern fail to match at all and
// fall through to the `entry` (unredacted) branch below. `[\s\S]` matches any
// character, including every line terminator, closing that gap.
const ACCEPTANCE_KEY_PATTERN =
  /^(task:.+?:acceptance:)([\s\S]+)(:(?:missing|version_mismatch))$/;

function redactAcceptanceKey(key: string): string {
  return crypto.createHash("sha256").update(key).digest("hex").slice(0, 16);
}

function redactMissing(missing: readonly string[]): string[] {
  return missing.map((entry) => {
    const match = ACCEPTANCE_KEY_PATTERN.exec(entry);
    if (match) {
      const [, prefix, key, suffix] = match;
      return `${prefix}${redactAcceptanceKey(key!)}${suffix}`;
    }
    // Any other diagnostic shaped like an acceptance-key embed is still built
    // from the same board-authored, not-yet-verified key -- if the pattern
    // above somehow fails to recognize it, never fall back to the raw entry.
    return entry.includes(":acceptance:")
      ? "task:acceptance:unrecognized"
      : entry;
  });
}

/** Only row ids, booleans, and the fixed `missing` diagnostic codes -- never
 * board text, capability/issue descriptions, PII, or secrets. */
export function redactedSummary(report: RunReport) {
  const failed = report.result.rows.filter((r) => !r.passed);
  return {
    passed: report.passed,
    row_count: report.result.rows.length,
    invalid: redactUnverifiedInvalid(report.invalid),
    failed_rows: Object.fromEntries(
      failed.map((r) => [r.id, redactMissing(r.missing)]),
    ),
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
  // Any failure here (an unreadable/malformed inputs file, or a shape the
  // reconciler cannot safely walk) must end in a fixed, safe diagnostic --
  // never the exception's own message, which could otherwise echo back
  // caller-controlled file content.
  try {
    const report = runReconciliation({
      statusRoot,
      inputsPath: parsed.inputsPath,
    });
    console.log(JSON.stringify(redactedSummary(report), null, 2));
    return report.passed ? 0 : 1;
  } catch {
    console.error(
      "run-capability-evidence-reconciliation: failed to read or parse the supplied inputs/status sources",
    );
    return 1;
  }
}

if (
  typeof process.argv[1] === "string" &&
  import.meta.url === new URL(`file://${process.argv[1]}`).href
) {
  process.exitCode = main();
}
