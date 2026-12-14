import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  loadInputs,
  main,
  projectTaskAuthority,
  readArchivedTaskAuthority,
  readCurrentTaskAuthority,
  runReconciliation,
  type MinimalTaskRecord,
} from "./run-capability-evidence-reconciliation";
import {
  loadSources,
  type Inputs,
  type Receipt,
} from "./capability-evidence-reconciliation";

// SR-ACCEPT-001-DEV-4: tests for the new offline entry point only. The DEV-3
// loadSources/reconcileEvidence business logic keeps its own regression suite
// unchanged in capability-evidence-reconciliation.test.ts. This file proves:
// (a) the live ai-status.json / ai-task-archive.jsonl projection fails closed
// on a missing source, malformed entry, duplicate id, or conflicting id;
// (b) the entry point calls the existing loadSources/reconcileEvidence rather
// than reimplementing reconciliation, both for a complete fixture and for the
// real, current absence of production receipts; (c) the official source
// (ai-status.json/ai-task-archive.jsonl, when present on this machine) covers
// every coverage-referenced task id, counted dynamically rather than hardcoded;
// (d) the CLI entry returns the right exit code and never prints board text.
// Reconnects to parent SR-ACCEPT-001
// (docs/04-uat/system-remediation-20260906/SR-ACCEPT-001.md); this file does
// not record parent acceptance and performs no external/live action.

const root = path.resolve(__dirname, "../../../..");
const version = "a".repeat(40);
const taskVersion = "b".repeat(40);
const mergedVersion = "c".repeat(40);

function makeTmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "sr-accept-001-dev-4-"));
}

function writeStatus(dir: string, tasks: readonly MinimalTaskRecord[]) {
  fs.writeFileSync(path.join(dir, "ai-status.json"), JSON.stringify({ tasks }));
}

function writeArchive(dir: string, tasks: readonly MinimalTaskRecord[]) {
  fs.writeFileSync(
    path.join(dir, "ai-task-archive.jsonl"),
    tasks.map((t) => JSON.stringify(t)).join("\n") + (tasks.length ? "\n" : ""),
  );
}

describe("readCurrentTaskAuthority / readArchivedTaskAuthority: isolated source reads", () => {
  it("reports a missing source file as a gap, not a crash", () => {
    const dir = makeTmpDir();
    const current = readCurrentTaskAuthority(path.join(dir, "ai-status.json"));
    expect(current.records).toEqual([]);
    expect(current.invalid).toEqual([
      "authority:source_missing:ai-status.json",
    ]);
    const archived = readArchivedTaskAuthority(
      path.join(dir, "ai-task-archive.jsonl"),
    );
    expect(archived.records).toEqual([]);
    expect(archived.invalid).toEqual([
      "authority:source_missing:ai-task-archive.jsonl",
    ]);
  });

  it("reports malformed JSON/shape as a gap instead of throwing", () => {
    const dir = makeTmpDir();
    fs.writeFileSync(path.join(dir, "ai-status.json"), "{not json");
    expect(
      readCurrentTaskAuthority(path.join(dir, "ai-status.json")).invalid,
    ).toEqual(["authority:source_unreadable:ai-status.json"]);
    fs.writeFileSync(path.join(dir, "ai-status.json"), JSON.stringify({}));
    expect(
      readCurrentTaskAuthority(path.join(dir, "ai-status.json")).invalid,
    ).toEqual(["authority:source_malformed:ai-status.json"]);
    fs.writeFileSync(
      path.join(dir, "ai-task-archive.jsonl"),
      `not json\n${JSON.stringify({ no_id: true })}\n`,
    );
    expect(
      readArchivedTaskAuthority(path.join(dir, "ai-task-archive.jsonl"))
        .invalid,
    ).toEqual([
      "authority:source_malformed_entry:ai-task-archive.jsonl:0",
      "authority:source_malformed_entry:ai-task-archive.jsonl:1",
    ]);
  });

  it("reads real-shaped records and ignores extra archive-only fields", () => {
    const dir = makeTmpDir();
    writeStatus(dir, [
      { id: "T1", required_acceptance: ["a"], mutates_canonical: true },
    ]);
    const current = readCurrentTaskAuthority(path.join(dir, "ai-status.json"));
    expect(current.invalid).toEqual([]);
    expect(current.records).toEqual([
      { id: "T1", required_acceptance: ["a"], mutates_canonical: true },
    ]);
    fs.writeFileSync(
      path.join(dir, "ai-task-archive.jsonl"),
      `${JSON.stringify({
        id: "T2",
        required_acceptance: ["b"],
        mutates_canonical: false,
        _archived_at: "2026-01-01T00:00:00Z",
        _archived_by: "Supervisor",
        title: "irrelevant board text",
      })}\n`,
    );
    const archived = readArchivedTaskAuthority(
      path.join(dir, "ai-task-archive.jsonl"),
    );
    expect(archived.invalid).toEqual([]);
    expect(archived.records).toEqual([
      { id: "T2", required_acceptance: ["b"], mutates_canonical: false },
    ]);
  });
});

describe("projectTaskAuthority: merges current + archived, fails closed on gaps", () => {
  it("drops entries missing a valid required_acceptance/mutates_canonical", () => {
    const result = projectTaskAuthority([
      { label: "current", records: [{ id: "T1", mutates_canonical: true }] },
    ]);
    expect(result.authority).toEqual({});
    expect(result.invalid).toEqual(["authority:T1:incomplete:current"]);
    // invalidIds is the structured id each `invalid` entry is about; callers
    // scoping by id must use this, never scan the formatted message itself.
    expect(result.invalidIds).toEqual(["T1"]);
  });

  it("flags same-value duplicates across sources and excludes them", () => {
    const record: MinimalTaskRecord = {
      id: "T1",
      required_acceptance: ["a"],
      mutates_canonical: true,
    };
    const result = projectTaskAuthority([
      { label: "current", records: [record] },
      { label: "archived", records: [record] },
    ]);
    expect(result.authority).toEqual({});
    expect(result.invalid).toEqual([
      "authority:T1:duplicate:current_and_archived",
    ]);
  });

  it("flags conflicting required_acceptance/mutates_canonical across sources", () => {
    const differentKeys = projectTaskAuthority([
      {
        label: "current",
        records: [
          { id: "T1", required_acceptance: ["a"], mutates_canonical: true },
        ],
      },
      {
        label: "archived",
        records: [
          {
            id: "T1",
            required_acceptance: ["a", "b"],
            mutates_canonical: true,
          },
        ],
      },
    ]);
    expect(differentKeys.authority).toEqual({});
    expect(differentKeys.invalid).toEqual([
      "authority:T1:conflict:current_vs_archived",
    ]);
    const differentFlag = projectTaskAuthority([
      {
        label: "current",
        records: [
          { id: "T2", required_acceptance: ["a"], mutates_canonical: true },
        ],
      },
      {
        label: "archived",
        records: [
          { id: "T2", required_acceptance: ["a"], mutates_canonical: false },
        ],
      },
    ]);
    expect(differentFlag.authority).toEqual({});
    expect(differentFlag.invalid).toEqual([
      "authority:T2:conflict:current_vs_archived",
    ]);
  });

  it("projects a clean authority from distinct ids across both sources", () => {
    const result = projectTaskAuthority([
      {
        label: "current",
        records: [
          { id: "T1", required_acceptance: ["a"], mutates_canonical: true },
        ],
      },
      {
        label: "archived",
        records: [
          { id: "T2", required_acceptance: [], mutates_canonical: false },
        ],
      },
    ]);
    expect(result.invalid).toEqual([]);
    expect(result.authority).toEqual({
      T1: { required_acceptance: ["a"], mutates_canonical: true },
      T2: { required_acceptance: [], mutates_canonical: false },
    });
  });
});

describe("loadInputs: separately-supplied candidate/receipt snapshot", () => {
  it("rejects a file missing system_sha/tasks/receipts", () => {
    const dir = makeTmpDir();
    const file = path.join(dir, "inputs.json");
    fs.writeFileSync(file, JSON.stringify({ tasks: [], receipts: [] }));
    expect(() => loadInputs(file)).toThrow(/system_sha/);
  });

  it("loads a well-formed snapshot", () => {
    const dir = makeTmpDir();
    const file = path.join(dir, "inputs.json");
    const inputs: Inputs = {
      system_sha: "a".repeat(40),
      tasks: [],
      receipts: [],
    };
    fs.writeFileSync(file, JSON.stringify(inputs));
    expect(loadInputs(file)).toEqual(inputs);
  });
});

// Reuses the committed manifests exactly as the DEV-3 fixture does (an
// independently projected authority, never the snapshot under test), then
// splits it across synthetic ai-status.json / ai-task-archive.jsonl files to
// exercise the new wiring end to end against the real, committed
// docs/04-uat/system-remediation-20260906 sources.
type Authority = { required_acceptance: string[]; mutates_canonical: boolean };

function manifestProjection(): Record<string, Authority> {
  const projection: Record<string, Authority> = Object.fromEntries(
    [
      "system-remediation-20260906",
      "unattended-voice-booking-20260906",
    ].flatMap((name) => {
      const manifest = JSON.parse(
        fs.readFileSync(
          path.join(root, "tools/task-dispatch/manifests", `${name}.json`),
          "utf8",
        ),
      ) as {
        tasks: {
          id: string;
          required_acceptance?: string[];
          mutates_canonical?: boolean;
        }[];
      };
      return manifest.tasks.map(
        (t) =>
          [
            t.id,
            {
              required_acceptance: t.required_acceptance ?? [],
              mutates_canonical: t.mutates_canonical !== false,
            },
          ] as const,
      );
    }),
  );
  projection["SR-BANK-002"] = {
    required_acceptance: [
      "bank_three_role_cross_tenant_html_json_csv",
      "bank_denial_outage_no_seed_fallback",
    ],
    mutates_canonical: true,
  };
  projection["SR-LIVE-PUSH-001"] = {
    required_acceptance: [
      "authorized_partner_test_endpoint",
      "partner_endpoint_receipt_and_durable_outbox_evidence",
      "authorized_test_device",
      "device_delivery_evidence",
      "native_notification_click_fresh_handoff_evidence",
      "live_candidate_sha",
    ],
    mutates_canonical: true,
  };
  return projection;
}

function buildCompleteInputs(sources: ReturnType<typeof loadSources>): Inputs {
  const tasks = [
    ...new Set(
      Object.values(sources.coverage).flatMap((c) => [
        ...c.implementation_tasks,
        ...c.verification_tasks,
      ]),
    ),
  ].map((id) => ({
    id,
    status: "done",
    owner: "Pi",
    reviewer: "Codex2",
    mutates_canonical: true,
    candidate_sha: taskVersion,
    reviewed_sha: taskVersion,
    ci_sha: taskVersion,
    ci_status: "success",
    ci_run_url: "https://example.invalid/synthetic-ci",
    merge_sha: mergedVersion,
    merged_candidate_sha: taskVersion,
    merge_evidence_ref: "redacted://synthetic/merge-pr",
    required_acceptance: sources.taskAuthority[id]?.required_acceptance ?? [],
    acceptance_evidence: Object.fromEntries(
      (sources.taskAuthority[id]?.required_acceptance ?? []).map((key) => [
        key,
        {
          evidence_ref:
            key === "live_acceptance_candidate_sha"
              ? taskVersion
              : key === "live_candidate_sha"
                ? version
                : "redacted://synthetic/acceptance",
          task_candidate_sha: taskVersion,
          merge_sha: mergedVersion,
          system_sha: version,
        },
      ]),
    ),
  }));
  const receipts: Receipt[] = [];
  const add = (subject_id: string, task_id: string, excluded = false) => {
    const cap = sources.capabilities.find((c) => c.ID === subject_id);
    receipts.push({
      subject_id,
      task_id,
      system_sha: version,
      task_candidate_sha: taskVersion,
      status: excluded ? "not_applicable" : "passed",
      sample_count: excluded ? 0 : 2,
      evidence_ref: "redacted://synthetic/receipt",
      readback_ref: excluded ? undefined : "redacted://synthetic/resource",
      exclusion_reason: excluded ? cap?.["缺口／下一個驗收條件"] : undefined,
      exclusion_source: excluded ? cap?.["目前證據與限制"] : undefined,
    });
  };
  for (const [id, cov] of Object.entries(sources.coverage)) {
    const excluded =
      sources.capabilities.find((c) => c.ID === id)?.狀態 === "範圍排除";
    for (const task of cov.verification_tasks) add(id, task, excluded);
  }
  for (const id of [...sources.findings, ...sources.newGaps].map(
    (i) => i.編號 ?? i.ID!,
  )) {
    for (const task of new Set(
      Object.values(sources.coverage)
        .filter((c) => c.source_refs.includes(id))
        .flatMap((c) => c.verification_tasks),
    ))
      add(id, task);
  }
  return { system_sha: version, tasks, receipts };
}

describe("runReconciliation: wires split current/archived authority into the existing reconciler", () => {
  const authority = manifestProjection();
  const sources = loadSources(authority);
  const referencedIds = [
    ...new Set(
      Object.values(sources.coverage).flatMap((c) => [
        ...c.implementation_tasks,
        ...c.verification_tasks,
      ]),
    ),
  ].sort();

  function splitRecords(currentCount: number) {
    const currentIds = referencedIds.slice(0, currentCount);
    const archivedIds = referencedIds.slice(currentCount);
    return {
      currentRecords: currentIds.map((id) => ({ id, ...authority[id]! })),
      archivedRecords: archivedIds.map((id) => ({ id, ...authority[id]! })),
    };
  }

  it("passes when every referenced task resolves across both files and receipts are complete", () => {
    const statusDir = makeTmpDir();
    const { currentRecords, archivedRecords } = splitRecords(9);
    writeStatus(statusDir, currentRecords);
    writeArchive(statusDir, archivedRecords);
    const inputsPath = path.join(makeTmpDir(), "inputs.json");
    fs.writeFileSync(inputsPath, JSON.stringify(buildCompleteInputs(sources)));
    const report = runReconciliation({ statusRoot: statusDir, inputsPath });
    expect(report.invalid).toEqual([]);
    expect(report.passed).toBe(true);
  });

  it("F1 regression: a board task outside this audit's coverage must not block an otherwise-clean pass", () => {
    const statusDir = makeTmpDir();
    const { currentRecords, archivedRecords } = splitRecords(9);
    // OUTSIDE-COVERAGE is not referenced by any capability/issue's
    // implementation_tasks/verification_tasks in coverage.json, and its
    // authority record is itself incomplete (no required_acceptance) --
    // exactly the shape that used to make the whole-board projection
    // report an unrelated `authority:OUTSIDE-COVERAGE:incomplete:current`
    // gap and incorrectly flip the entry point's `passed` to false.
    writeStatus(statusDir, [
      ...currentRecords,
      { id: "OUTSIDE-COVERAGE", mutates_canonical: true },
    ]);
    writeArchive(statusDir, archivedRecords);
    const inputsPath = path.join(makeTmpDir(), "inputs.json");
    fs.writeFileSync(inputsPath, JSON.stringify(buildCompleteInputs(sources)));
    const report = runReconciliation({ statusRoot: statusDir, inputsPath });
    expect(report.result.passed).toBe(true);
    expect(report.invalid).toEqual([]);
    expect(report.passed).toBe(true);
  });

  it("F1 regression: an unrelated board task whose id merely shares a referenced id's prefix must not block an otherwise-clean pass", () => {
    // "SR-PUBLIC-001" is referenced by coverage.json; "SR-PUBLIC-001:followup"
    // is not -- it is a distinct, unrelated board task id that happens to
    // start with the referenced id followed by a colon. Its own authority
    // record is incomplete (no required_acceptance), which used to format as
    // `authority:SR-PUBLIC-001:followup:incomplete:current` -- a string that
    // (incorrectly) starts with `authority:SR-PUBLIC-001:`, the exact prefix
    // a naive scan used to scope invalid entries to referenced ids. Scoping
    // must compare the structured id exactly, not scan the formatted text.
    expect(referencedIds).toContain("SR-PUBLIC-001");
    const statusDir = makeTmpDir();
    const { currentRecords, archivedRecords } = splitRecords(9);
    writeStatus(statusDir, [
      ...currentRecords,
      { id: "SR-PUBLIC-001:followup", mutates_canonical: true },
    ]);
    writeArchive(statusDir, archivedRecords);
    const inputsPath = path.join(makeTmpDir(), "inputs.json");
    fs.writeFileSync(inputsPath, JSON.stringify(buildCompleteInputs(sources)));
    const report = runReconciliation({ statusRoot: statusDir, inputsPath });
    expect(report.result.passed).toBe(true);
    expect(report.invalid).toEqual([]);
    expect(report.passed).toBe(true);
  });

  it("honestly reports every gap and ends non-success when no real receipts exist yet", () => {
    const statusDir = makeTmpDir();
    const { currentRecords, archivedRecords } = splitRecords(9);
    writeStatus(statusDir, currentRecords);
    writeArchive(statusDir, archivedRecords);
    const inputsPath = path.join(makeTmpDir(), "inputs.json");
    const emptyInputs: Inputs = {
      system_sha: version,
      tasks: [],
      receipts: [],
    };
    fs.writeFileSync(inputsPath, JSON.stringify(emptyInputs));
    const report = runReconciliation({ statusRoot: statusDir, inputsPath });
    expect(report.passed).toBe(false);
    expect(report.result.rows.length).toBeGreaterThan(0);
    expect(report.result.rows.every((r) => !r.passed)).toBe(true);
    expect(
      report.result.rows.every((r) =>
        r.missing.some((m) => m.endsWith(":missing")),
      ),
    ).toBe(true);
  });

  it("rejects a wrong task candidate version even through the split authority", () => {
    const statusDir = makeTmpDir();
    const { currentRecords, archivedRecords } = splitRecords(9);
    writeStatus(statusDir, currentRecords);
    writeArchive(statusDir, archivedRecords);
    const inputsPath = path.join(makeTmpDir(), "inputs.json");
    const inputs = buildCompleteInputs(sources);
    inputs.tasks[0]!.reviewed_sha = version;
    fs.writeFileSync(inputsPath, JSON.stringify(inputs));
    const report = runReconciliation({ statusRoot: statusDir, inputsPath });
    expect(report.passed).toBe(false);
    expect(report.invalid).toEqual([]);
    expect(
      report.result.rows.some((r) =>
        r.missing.includes(
          `task:${inputs.tasks[0]!.id}:candidate_review_mismatch`,
        ),
      ),
    ).toBe(true);
  });

  it("fails closed when a task id is duplicated across current and archived", () => {
    const statusDir = makeTmpDir();
    const { currentRecords, archivedRecords } = splitRecords(9);
    const dupId = archivedRecords[0]!.id;
    writeStatus(statusDir, [
      ...currentRecords,
      { id: dupId, ...authority[dupId]! },
    ]);
    writeArchive(statusDir, archivedRecords);
    const inputsPath = path.join(makeTmpDir(), "inputs.json");
    fs.writeFileSync(inputsPath, JSON.stringify(buildCompleteInputs(sources)));
    const report = runReconciliation({ statusRoot: statusDir, inputsPath });
    expect(report.invalid).toContain(
      `authority:${dupId}:duplicate:current_and_archived`,
    );
    expect(report.passed).toBe(false);
  });

  it("fails closed when a task id's required_acceptance conflicts across current and archived", () => {
    const statusDir = makeTmpDir();
    const { currentRecords, archivedRecords } = splitRecords(9);
    const conflictId = archivedRecords[0]!.id;
    writeStatus(statusDir, [
      ...currentRecords,
      {
        id: conflictId,
        required_acceptance: [
          ...authority[conflictId]!.required_acceptance,
          "invented-conflicting-key",
        ],
        mutates_canonical: authority[conflictId]!.mutates_canonical,
      },
    ]);
    writeArchive(statusDir, archivedRecords);
    const inputsPath = path.join(makeTmpDir(), "inputs.json");
    fs.writeFileSync(inputsPath, JSON.stringify(buildCompleteInputs(sources)));
    const report = runReconciliation({ statusRoot: statusDir, inputsPath });
    expect(report.invalid).toContain(
      `authority:${conflictId}:conflict:current_vs_archived`,
    );
    expect(report.passed).toBe(false);
  });

  it("fails closed when a referenced task is registered in neither file", () => {
    const statusDir = makeTmpDir();
    const { currentRecords, archivedRecords } = splitRecords(9);
    const missingId = archivedRecords[0]!.id;
    writeStatus(statusDir, currentRecords);
    writeArchive(
      statusDir,
      archivedRecords.filter((r) => r.id !== missingId),
    );
    const inputsPath = path.join(makeTmpDir(), "inputs.json");
    fs.writeFileSync(inputsPath, JSON.stringify(buildCompleteInputs(sources)));
    const report = runReconciliation({ statusRoot: statusDir, inputsPath });
    expect(report.passed).toBe(false);
    // The task record itself is still supplied (buildCompleteInputs covers
    // every referenced id); what is absent is its authority, so the
    // reconciler must flag identity, not presence.
    expect(
      report.result.rows.some((r) =>
        r.missing.includes(`task:${missingId}:authority_unknown`),
      ),
    ).toBe(true);
  });
});

describe("official source: task coverage only, no real receipts needed or used", () => {
  const statusRoot =
    process.env.AI_STATUS_ROOT ?? process.env.ORCH_STATUS_ROOT ?? root;
  const hasRealBoard =
    fs.existsSync(path.join(statusRoot, "ai-status.json")) &&
    fs.existsSync(path.join(statusRoot, "ai-task-archive.jsonl"));

  it.skipIf(!hasRealBoard)(
    "resolves every coverage-referenced task id from the live board; current+archived counts sum to full coverage",
    () => {
      const current = readCurrentTaskAuthority(
        path.join(statusRoot, "ai-status.json"),
      );
      const archived = readArchivedTaskAuthority(
        path.join(statusRoot, "ai-task-archive.jsonl"),
      );
      expect(current.invalid).toEqual([]);
      expect(archived.invalid).toEqual([]);
      const projected = projectTaskAuthority([
        { label: "current", records: current.records },
        { label: "archived", records: archived.records },
      ]);
      const sources = loadSources(projected.authority);
      const referenced = new Set(
        Object.values(sources.coverage).flatMap((c) => [
          ...c.implementation_tasks,
          ...c.verification_tasks,
        ]),
      );
      expect(referenced.size).toBeGreaterThan(0);
      const unresolved = [...referenced].filter(
        (id) => !Object.hasOwn(projected.authority, id),
      );
      expect(unresolved).toEqual([]);
      const currentIds = new Set(current.records.map((r) => r.id));
      const archivedIds = new Set(archived.records.map((r) => r.id));
      const resolvedViaCurrent = [...referenced].filter((id) =>
        currentIds.has(id),
      ).length;
      const resolvedViaArchived = [...referenced].filter((id) =>
        archivedIds.has(id),
      ).length;
      // Dynamic cross-check, not a hardcoded baseline: every referenced id
      // must resolve through exactly one of the two live sources.
      expect(resolvedViaCurrent + resolvedViaArchived).toBe(referenced.size);
      // Scope by the structured id (invalidIds), never by scanning the
      // formatted message's text -- a record id containing a colon can make
      // an unrelated entry's message start with another id's prefix (see the
      // F1 regression above).
      expect(
        projected.invalid.filter((_entry, i) =>
          referenced.has(projected.invalidIds[i]!),
        ),
      ).toEqual([]);
    },
  );

  if (!hasRealBoard)
    // Honest gap record for environments (e.g. a hosted CI checkout) where
    // ai-status.json / ai-task-archive.jsonl -- both gitignored machine
    // state, never committed -- are not present.
    console.warn(
      `[SR-ACCEPT-001-DEV-4] skipping live-board coverage check: ai-status.json/ai-task-archive.jsonl not found under ${statusRoot}`,
    );
});

describe("main(): CLI entry returns an exit code and a redacted summary", () => {
  it("fails fast with usage when --inputs is missing", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(main([])).toBe(2);
    errorSpy.mockRestore();
  });

  it("prints only ids/booleans/diagnostics, never board text, and exits non-zero on real gaps", () => {
    const authority = manifestProjection();
    const sources = loadSources(authority);
    const referencedIds = [
      ...new Set(
        Object.values(sources.coverage).flatMap((c) => [
          ...c.implementation_tasks,
          ...c.verification_tasks,
        ]),
      ),
    ];
    const statusDir = makeTmpDir();
    writeStatus(
      statusDir,
      referencedIds.map((id) => ({ id, ...authority[id]! })),
    );
    writeArchive(statusDir, []);
    const inputsPath = path.join(makeTmpDir(), "inputs.json");
    const emptyInputs: Inputs = {
      system_sha: version,
      tasks: [],
      receipts: [],
    };
    fs.writeFileSync(inputsPath, JSON.stringify(emptyInputs));
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const code = main(["--inputs", inputsPath, "--status-root", statusDir]);
    expect(code).toBe(1);
    expect(logSpy).toHaveBeenCalledTimes(1);
    const printed = logSpy.mock.calls[0]![0] as string;
    logSpy.mockRestore();
    expect(printed).not.toContain(sources.capabilities[0]!["目前證據與限制"]);
    expect(printed).not.toContain(
      sources.capabilities[0]!["缺口／下一個驗收條件"],
    );
    expect(printed.length).toBeLessThan(200_000);
    expect(JSON.parse(printed)).toHaveProperty("passed", false);
  });
});

describe("F2 regression: CLI output never echoes unverified input content", () => {
  const authority = manifestProjection();
  const sources = loadSources(authority);
  const referencedIds = [
    ...new Set(
      Object.values(sources.coverage).flatMap((c) => [
        ...c.implementation_tasks,
        ...c.verification_tasks,
      ]),
    ),
  ];
  const MARKER = "demo-contact@example.invalid";

  function writeFullStatus(statusDir: string) {
    writeStatus(
      statusDir,
      referencedIds.map((id) => ({ id, ...authority[id]! })),
    );
    writeArchive(statusDir, []);
  }

  it("redacts an unknown-subject receipt id instead of echoing it on stdout", () => {
    const statusDir = makeTmpDir();
    writeFullStatus(statusDir);
    const inputs = buildCompleteInputs(sources);
    // A receipt whose subject_id has not been checked against any known
    // capability/issue id yet -- exactly the not-yet-verified value
    // reconcileEvidence's receipt:unknown_subject diagnostic embeds verbatim.
    inputs.receipts.push({ ...inputs.receipts[0]!, subject_id: MARKER });
    const inputsPath = path.join(makeTmpDir(), "inputs.json");
    fs.writeFileSync(inputsPath, JSON.stringify(inputs));
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const code = main(["--inputs", inputsPath, "--status-root", statusDir]);
    const printed = logSpy.mock.calls[0]?.[0] as string;
    logSpy.mockRestore();
    expect(code).toBe(1);
    expect(printed).not.toContain(MARKER);
    expect(JSON.parse(printed).invalid).toContain("receipt:unknown_subject");
  });

  it("redacts an unknown-task receipt id instead of echoing it on stdout", () => {
    const statusDir = makeTmpDir();
    writeFullStatus(statusDir);
    const inputs = buildCompleteInputs(sources);
    inputs.receipts.push({ ...inputs.receipts[0]!, task_id: MARKER });
    const inputsPath = path.join(makeTmpDir(), "inputs.json");
    fs.writeFileSync(inputsPath, JSON.stringify(inputs));
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const code = main(["--inputs", inputsPath, "--status-root", statusDir]);
    const printed = logSpy.mock.calls[0]?.[0] as string;
    logSpy.mockRestore();
    expect(code).toBe(1);
    expect(printed).not.toContain(MARKER);
    expect(JSON.parse(printed).invalid).toContain("receipt:unknown_task");
  });

  it("redacts a required_acceptance key echoed via the live board's own authority instead of leaking it on stdout/stderr", () => {
    // The live board's `required_acceptance` entries are board-authored free
    // text (often a full sentence describing the acceptance condition), not
    // a fixed identifier -- reconcileEvidence's taskMissing embeds that key
    // verbatim into `task:<id>:acceptance:<key>:missing` once no matching
    // acceptance_evidence is found for it. That key must never reach
    // stdout/stderr, exactly like the caller-supplied receipt ids above.
    const statusDir = makeTmpDir();
    const boardTasks = referencedIds.map((id) => ({ id, ...authority[id]! }));
    const target = boardTasks.find((t) => t.id === "SR-PUBLIC-001")!;
    // An actual LF embedded in the key, not just the marker text -- the
    // regex that redacts this key anchors on `^...$` over the whole string;
    // without matching line terminators, a key spanning a newline used to
    // fail that match entirely and fall through to the raw (leaking) entry.
    target.required_acceptance = ["contact\ndemo-contact@example.invalid"];
    writeStatus(statusDir, boardTasks);
    writeArchive(statusDir, []);
    const inputs = buildCompleteInputs(sources);
    const inputsPath = path.join(makeTmpDir(), "inputs.json");
    fs.writeFileSync(inputsPath, JSON.stringify(inputs));
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const code = main(["--inputs", inputsPath, "--status-root", statusDir]);
    const printed = logSpy.mock.calls[0]?.[0] as string | undefined;
    const printedErrors = errorSpy.mock.calls.map((c) => String(c[0]));
    logSpy.mockRestore();
    errorSpy.mockRestore();
    expect(code).toBe(1);
    expect(printed).toBeDefined();
    expect(printed).not.toContain(MARKER);
    expect(printedErrors.some((line) => line.includes(MARKER))).toBe(false);
  });

  const LINE_TERMINATORS: readonly (readonly [string, string])[] = [
    ["CR", "\r"],
    ["CRLF", "\r\n"],
    ["U+2028", " "],
    ["U+2029", " "],
  ];

  describe.each(LINE_TERMINATORS)(
    "a required_acceptance key containing a %s line terminator must never leak",
    (label, terminator) => {
      const key = `contact${terminator}${MARKER}`;

      it(`redacts the key on the :missing diagnostic (${label})`, () => {
        const statusDir = makeTmpDir();
        const boardTasks = referencedIds.map((id) => ({
          id,
          ...authority[id]!,
        }));
        const target = boardTasks.find((t) => t.id === "SR-PUBLIC-001")!;
        target.required_acceptance = [key];
        writeStatus(statusDir, boardTasks);
        writeArchive(statusDir, []);
        const inputs = buildCompleteInputs(sources);
        const inputsPath = path.join(makeTmpDir(), "inputs.json");
        fs.writeFileSync(inputsPath, JSON.stringify(inputs));
        const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
        const errorSpy = vi
          .spyOn(console, "error")
          .mockImplementation(() => {});
        const code = main(["--inputs", inputsPath, "--status-root", statusDir]);
        const printed = logSpy.mock.calls[0]?.[0] as string | undefined;
        const printedErrors = errorSpy.mock.calls.map((c) => String(c[0]));
        logSpy.mockRestore();
        errorSpy.mockRestore();
        expect(code).toBe(1);
        expect(printed).toBeDefined();
        expect(printed).not.toContain(MARKER);
        expect(printed).not.toContain(key);
        expect(printedErrors.some((line) => line.includes(MARKER))).toBe(false);
      });

      it(`redacts the key on the :version_mismatch diagnostic (${label})`, () => {
        // A valid, non-empty evidence_ref is supplied (so the :missing branch
        // never fires), but evidence.system_sha is a wrong-but-valid-shaped
        // SHA -- exercising the sibling :version_mismatch diagnostic, which
        // embeds the same board-authored key verbatim.
        const statusDir = makeTmpDir();
        const boardTasks = referencedIds.map((id) => ({
          id,
          ...authority[id]!,
        }));
        const target = boardTasks.find((t) => t.id === "SR-PUBLIC-001")!;
        target.required_acceptance = [key];
        writeStatus(statusDir, boardTasks);
        writeArchive(statusDir, []);
        const inputs = buildCompleteInputs(sources);
        const task = inputs.tasks.find((t) => t.id === "SR-PUBLIC-001")!;
        task.required_acceptance = [key];
        task.acceptance_evidence = {
          [key]: {
            evidence_ref: "redacted://synthetic/acceptance",
            task_candidate_sha: taskVersion,
            merge_sha: mergedVersion,
            system_sha: "d".repeat(40),
          },
        };
        const inputsPath = path.join(makeTmpDir(), "inputs.json");
        fs.writeFileSync(inputsPath, JSON.stringify(inputs));
        const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
        const errorSpy = vi
          .spyOn(console, "error")
          .mockImplementation(() => {});
        const code = main(["--inputs", inputsPath, "--status-root", statusDir]);
        const printed = logSpy.mock.calls[0]?.[0] as string | undefined;
        const printedErrors = errorSpy.mock.calls.map((c) => String(c[0]));
        logSpy.mockRestore();
        errorSpy.mockRestore();
        expect(code).toBe(1);
        expect(printed).toBeDefined();
        expect(printed).not.toContain(MARKER);
        expect(printed).not.toContain(key);
        expect(printedErrors.some((line) => line.includes(MARKER))).toBe(false);
      });
    },
  );

  it("never echoes malformed inputs-file content on a JSON parse failure", () => {
    const statusDir = makeTmpDir();
    writeFullStatus(statusDir);
    const inputsPath = path.join(makeTmpDir(), "inputs.json");
    fs.writeFileSync(inputsPath, `{"note":"${MARKER}"} bad`);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const code = main(["--inputs", inputsPath, "--status-root", statusDir]);
    const printedErrors = errorSpy.mock.calls.map((c) => String(c[0]));
    errorSpy.mockRestore();
    expect(code).toBe(1);
    expect(printedErrors.some((line) => line.includes(MARKER))).toBe(false);
  });

  it("exits non-zero without crashing when system_sha is missing", () => {
    const statusDir = makeTmpDir();
    writeFullStatus(statusDir);
    const inputsPath = path.join(makeTmpDir(), "inputs.json");
    fs.writeFileSync(inputsPath, JSON.stringify({ tasks: [], receipts: [] }));
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const code = main(["--inputs", inputsPath, "--status-root", statusDir]);
    errorSpy.mockRestore();
    expect(code).toBe(1);
  });

  it("exits non-zero without crashing when a receipt entry is null", () => {
    const statusDir = makeTmpDir();
    writeFullStatus(statusDir);
    const inputsPath = path.join(makeTmpDir(), "inputs.json");
    fs.writeFileSync(
      inputsPath,
      JSON.stringify({ system_sha: version, tasks: [], receipts: [null] }),
    );
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const code = main(["--inputs", inputsPath, "--status-root", statusDir]);
    errorSpy.mockRestore();
    expect(code).toBe(1);
  });
});

describe("F3 regression: a malformed required_acceptance/sample_count shape in --inputs must fail closed, not pass silently", () => {
  const authority = manifestProjection();
  const sources = loadSources(authority);
  const referencedIds = [
    ...new Set(
      Object.values(sources.coverage).flatMap((c) => [
        ...c.implementation_tasks,
        ...c.verification_tasks,
      ]),
    ),
  ];
  const statusDir = makeTmpDir();
  writeStatus(
    statusDir,
    referencedIds.map((id) => ({ id, ...authority[id]! })),
  );
  writeArchive(statusDir, []);

  function writeTmpInputs(inputs: Inputs): string {
    const inputsPath = path.join(makeTmpDir(), "inputs.json");
    fs.writeFileSync(inputsPath, JSON.stringify(inputs));
    return inputsPath;
  }

  it("rejects a non-array required_acceptance on a task whose live authority contract is legitimately empty", () => {
    // SR-READINESS-001's authority required_acceptance is [] -- with an empty
    // authority list, reconcileEvidence's own mismatch check (the
    // `Array.isArray`/`.some` comparison in taskMissing) can never fire
    // against anything, so a non-array `required_acceptance` on the task
    // snapshot itself would otherwise slip through uncaught.
    expect(authority["SR-READINESS-001"]!.required_acceptance).toEqual([]);
    const inputs = buildCompleteInputs(sources);
    const task = inputs.tasks.find((t) => t.id === "SR-READINESS-001")!;
    (task as unknown as { required_acceptance: unknown }).required_acceptance =
      "invented_key";
    expect(() => loadInputs(writeTmpInputs(inputs))).toThrow(
      /required_acceptance/,
    );
  });

  it("still rejects an array required_acceptance with an unexpected member (pre-existing correct behavior)", () => {
    const inputs = buildCompleteInputs(sources);
    const task = inputs.tasks.find((t) => t.id === "SR-READINESS-001")!;
    task.required_acceptance = ["invented_key"];
    const report = runReconciliation({
      statusRoot: statusDir,
      inputsPath: writeTmpInputs(inputs),
    });
    expect(report.passed).toBe(false);
  });

  it("still accepts an omitted required_acceptance when the live authority contract is empty", () => {
    const inputs = buildCompleteInputs(sources);
    const task = inputs.tasks.find(
      (t) => t.id === "SR-READINESS-001",
    ) as Partial<Inputs["tasks"][number]>;
    delete task.required_acceptance;
    const report = runReconciliation({
      statusRoot: statusDir,
      inputsPath: writeTmpInputs(inputs),
    });
    expect(report.passed).toBe(true);
  });

  it("rejects a not_applicable receipt whose sample_count is not a number", () => {
    const inputs = buildCompleteInputs(sources);
    const receipt = inputs.receipts.find((r) => r.subject_id === "C126")!;
    expect(receipt.status).toBe("not_applicable");
    (receipt as unknown as { sample_count: unknown }).sample_count = {};
    expect(() => loadInputs(writeTmpInputs(inputs))).toThrow(/sample_count/);
  });

  it("rejects a not_applicable receipt whose sample_count key is missing entirely", () => {
    const inputs = buildCompleteInputs(sources);
    const receipt = inputs.receipts.find(
      (r) => r.subject_id === "C126",
    ) as Partial<Receipt>;
    delete receipt.sample_count;
    expect(() => loadInputs(writeTmpInputs(inputs))).toThrow(/sample_count/);
  });

  it("still accepts a not_applicable receipt's legitimate sample_count of 0", () => {
    const inputs = buildCompleteInputs(sources);
    const receipt = inputs.receipts.find((r) => r.subject_id === "C126")!;
    expect(receipt.sample_count).toBe(0);
    const report = runReconciliation({
      statusRoot: statusDir,
      inputsPath: writeTmpInputs(inputs),
    });
    expect(report.passed).toBe(true);
  });

  it("rejects a not_applicable receipt (C126/SR-SCOPE-001) whose sample_count is negative", () => {
    const inputs = buildCompleteInputs(sources);
    const receipt = inputs.receipts.find((r) => r.subject_id === "C126")!;
    expect(receipt.task_id).toBe("SR-SCOPE-001");
    (receipt as unknown as { sample_count: unknown }).sample_count = -1;
    expect(() => loadInputs(writeTmpInputs(inputs))).toThrow(/sample_count/);
  });

  it("rejects a not_applicable receipt (C126/SR-SCOPE-001) whose sample_count is not an integer", () => {
    const inputs = buildCompleteInputs(sources);
    const receipt = inputs.receipts.find((r) => r.subject_id === "C126")!;
    expect(receipt.task_id).toBe("SR-SCOPE-001");
    (receipt as unknown as { sample_count: unknown }).sample_count = 0.5;
    expect(() => loadInputs(writeTmpInputs(inputs))).toThrow(/sample_count/);
  });

  it("rejects a not_applicable receipt whose readback_ref is not a string", () => {
    // Receipt.readback_ref is typed `string | undefined` -- legitimately
    // absent on an excluded receipt, but a wrong-shaped value supplied
    // anyway (an object instead of a string) must fail closed, not pass
    // silently because nothing downstream re-checks its type.
    const inputs = buildCompleteInputs(sources);
    const receipt = inputs.receipts.find((r) => r.subject_id === "C126")!;
    (receipt as unknown as { readback_ref: unknown }).readback_ref = {};
    expect(() => loadInputs(writeTmpInputs(inputs))).toThrow();
  });

  it("rejects a real-check receipt whose exclusion_source is not a string", () => {
    // exclusion_source is typed `string | undefined` and is normally absent
    // on a real (non-excluded) receipt; a wrong-shaped value supplied anyway
    // must still fail closed rather than pass through unexamined.
    const inputs = buildCompleteInputs(sources);
    const receipt = inputs.receipts.find((r) => r.status === "passed")!;
    (receipt as unknown as { exclusion_source: unknown }).exclusion_source = {};
    expect(() => loadInputs(writeTmpInputs(inputs))).toThrow();
  });
});

describe("F4 regression: authority key trimming at projection decides the contract, not snapshot content", () => {
  const authority = manifestProjection();
  const sources = loadSources(authority);
  const referencedIds = [
    ...new Set(
      Object.values(sources.coverage).flatMap((c) => [
        ...c.implementation_tasks,
        ...c.verification_tasks,
      ]),
    ),
  ];

  // Simulates the live board's required_acceptance key gaining a trailing
  // space (as it would before tools/development-orchestrator/bin/ai_status.py
  // :617-621,2940 trims it), synchronized identically onto the board
  // authority, the snapshot task's own required_acceptance, and the
  // acceptance_evidence object's key -- so the key still matches *itself*
  // across all three locations, but no longer matches the fixed key name
  // ("live_candidate_sha" / "live_acceptance_candidate_sha") that DEV-3's
  // taskMissing uses to pick the version field a given key's evidence_ref
  // must actually equal.
  function runWithKeyVariant(opts: {
    taskId: string;
    key: "live_candidate_sha" | "live_acceptance_candidate_sha";
    wrongEvidenceRef: string;
    /** The literal decorated key written to the board authority, the
     * snapshot's own required_acceptance, and its acceptance_evidence key --
     * synchronized identically across all three, as a real board author
     * renaming a key would do. Defaults to a plain trailing space. */
    keyName?: string;
  }): boolean {
    const statusDir = makeTmpDir();
    const keyName = opts.keyName ?? `${opts.key} `;
    const boardTasks = referencedIds.map((id) => ({
      id,
      ...authority[id]!,
    }));
    const boardTarget = boardTasks.find((t) => t.id === opts.taskId)!;
    boardTarget.required_acceptance = boardTarget.required_acceptance.map(
      (k) => (k === opts.key ? keyName : k),
    );
    writeStatus(statusDir, boardTasks);
    writeArchive(statusDir, []);
    const inputs = buildCompleteInputs(sources);
    const task = inputs.tasks.find((t) => t.id === opts.taskId)!;
    task.required_acceptance = (task.required_acceptance ?? []).map((k) =>
      k === opts.key ? keyName : k,
    );
    const evidence = task.acceptance_evidence![opts.key]!;
    delete task.acceptance_evidence![opts.key];
    task.acceptance_evidence![keyName] = {
      ...evidence,
      evidence_ref: opts.wrongEvidenceRef,
    };
    const inputsPath = path.join(makeTmpDir(), "inputs.json");
    fs.writeFileSync(inputsPath, JSON.stringify(inputs));
    return runReconciliation({ statusRoot: statusDir, inputsPath }).passed;
  }

  it("rejects SR-LIVE-PUSH-001's live_candidate_sha pointing at the task version instead of the system version, without a trailing-space bypass (pre-existing correct behavior)", () => {
    expect(
      runWithKeyVariant({
        taskId: "SR-LIVE-PUSH-001",
        key: "live_candidate_sha",
        wrongEvidenceRef: taskVersion,
        keyName: "live_candidate_sha",
      }),
    ).toBe(false);
  });

  it("rejects SR-LIVE-PUSH-001's live_candidate_sha pointing at the task version instead of the system version, even with a trailing space synchronized across board authority, snapshot required_acceptance, and acceptance_evidence", () => {
    expect(
      runWithKeyVariant({
        taskId: "SR-LIVE-PUSH-001",
        key: "live_candidate_sha",
        wrongEvidenceRef: taskVersion,
        keyName: "live_candidate_sha ",
      }),
    ).toBe(false);
  });

  it("rejects UV-EXEC-028's live_acceptance_candidate_sha pointing at the system version instead of the task version, without a trailing-space bypass (pre-existing correct behavior)", () => {
    expect(
      runWithKeyVariant({
        taskId: "UV-EXEC-028",
        key: "live_acceptance_candidate_sha",
        wrongEvidenceRef: version,
        keyName: "live_acceptance_candidate_sha",
      }),
    ).toBe(false);
  });

  it("rejects UV-EXEC-028's live_acceptance_candidate_sha pointing at the system version instead of the task version, even with a trailing space synchronized across board authority, snapshot required_acceptance, and acceptance_evidence", () => {
    expect(
      runWithKeyVariant({
        taskId: "UV-EXEC-028",
        key: "live_acceptance_candidate_sha",
        wrongEvidenceRef: version,
        keyName: "live_acceptance_candidate_sha ",
      }),
    ).toBe(false);
  });

  // Codex2's 2026-12-14 re-review of c40bdb880 found that the fix in that
  // candidate normalized with JS's `String.prototype.trim()`, which strips a
  // different whitespace set than Python's bare `str.strip()` (used by
  // tools/development-orchestrator/bin/ai_status.py :617-621,2940 to decide
  // the board's canonical required_acceptance key names). Five characters
  // Python's strip removes but JS's trim does not -- U+0085 (NEL) and
  // U+001C-U+001F (the file/group/record/unit separators) -- synchronized as
  // a trailing decoration across the board authority, the snapshot's
  // required_acceptance, and its acceptance_evidence key, let a
  // wrong-version evidence_ref for live_candidate_sha/
  // live_acceptance_candidate_sha pass (10/10 reproduced false positives).
  const PYTHON_ONLY_TRAILING_WHITESPACE = [
    ["U+0085 (NEL)", "\u0085"],
    ["U+001C (FS)", "\u001c"],
    ["U+001D (GS)", "\u001d"],
    ["U+001E (RS)", "\u001e"],
    ["U+001F (US)", "\u001f"],
  ] as const;

  it.each(PYTHON_ONLY_TRAILING_WHITESPACE)(
    "rejects SR-LIVE-PUSH-001's live_candidate_sha wrong-version bypass even with a trailing %s synchronized across all three locations",
    (_label, char) => {
      expect(
        runWithKeyVariant({
          taskId: "SR-LIVE-PUSH-001",
          key: "live_candidate_sha",
          wrongEvidenceRef: taskVersion,
          keyName: `live_candidate_sha${char}`,
        }),
      ).toBe(false);
    },
  );

  it.each(PYTHON_ONLY_TRAILING_WHITESPACE)(
    "rejects UV-EXEC-028's live_acceptance_candidate_sha wrong-version bypass even with a trailing %s synchronized across all three locations",
    (_label, char) => {
      expect(
        runWithKeyVariant({
          taskId: "UV-EXEC-028",
          key: "live_acceptance_candidate_sha",
          wrongEvidenceRef: version,
          keyName: `live_acceptance_candidate_sha${char}`,
        }),
      ).toBe(false);
    },
  );

  it("rejects SR-LIVE-PUSH-001's live_candidate_sha wrong-version bypass even with a trailing U+00A0 (NBSP, whitespace to both JS and Python) synchronized across all three locations", () => {
    expect(
      runWithKeyVariant({
        taskId: "SR-LIVE-PUSH-001",
        key: "live_candidate_sha",
        wrongEvidenceRef: taskVersion,
        keyName: "live_candidate_sha ",
      }),
    ).toBe(false);
  });

  // Reverse direction: only the board authority's key gains a leading
  // U+FEFF (BOM/zero-width no-break space) -- the snapshot's own
  // required_acceptance and acceptance_evidence keys are left exactly
  // canonical, unmodified. JS's trim() (unlike Python's strip()) treats
  // U+FEFF as whitespace, so normalizing with JS's trim would collapse the
  // board's decorated key down to the real canonical name -- colliding with
  // the snapshot's untouched key and letting the wrong-version evidence_ref
  // pass. Python's board-writing code never strips U+FEFF, so the real board
  // would never treat these two keys as the same contract item; the
  // projection must not disagree.
  it("rejects SR-LIVE-PUSH-001's live_candidate_sha wrong-version bypass when only the board authority key gains a leading U+FEFF (snapshot keys stay canonical)", () => {
    const statusDir = makeTmpDir();
    const decorated = "﻿" + "live_candidate_sha";
    const boardTasks = referencedIds.map((id) => ({ id, ...authority[id]! }));
    const boardTarget = boardTasks.find((t) => t.id === "SR-LIVE-PUSH-001")!;
    boardTarget.required_acceptance = boardTarget.required_acceptance.map(
      (k) => (k === "live_candidate_sha" ? decorated : k),
    );
    writeStatus(statusDir, boardTasks);
    writeArchive(statusDir, []);
    // Snapshot's own required_acceptance and acceptance_evidence key are
    // left exactly canonical -- only the board authority is decorated.
    const inputs = buildCompleteInputs(sources);
    const task = inputs.tasks.find((t) => t.id === "SR-LIVE-PUSH-001")!;
    task.acceptance_evidence!["live_candidate_sha"]!.evidence_ref = taskVersion;
    const inputsPath = path.join(makeTmpDir(), "inputs.json");
    fs.writeFileSync(inputsPath, JSON.stringify(inputs));
    const report = runReconciliation({ statusRoot: statusDir, inputsPath });
    expect(report.passed).toBe(false);
  });

  it("fails closed, rather than silently picking one, when the board offers both the canonical key and a Python-whitespace-decorated variant of the same key with two different evidence entries", () => {
    const statusDir = makeTmpDir();
    const boardTasks = referencedIds.map((id) => ({ id, ...authority[id]! }));
    const boardTarget = boardTasks.find((t) => t.id === "SR-LIVE-PUSH-001")!;
    const decorated = "\u0085live_candidate_sha";
    boardTarget.required_acceptance = [
      ...boardTarget.required_acceptance,
      decorated,
    ];
    writeStatus(statusDir, boardTasks);
    writeArchive(statusDir, []);
    const inputs = buildCompleteInputs(sources);
    const task = inputs.tasks.find((t) => t.id === "SR-LIVE-PUSH-001")!;
    task.required_acceptance = [...(task.required_acceptance ?? []), decorated];
    task.acceptance_evidence![decorated] = {
      ...task.acceptance_evidence!["live_candidate_sha"]!,
    };
    const inputsPath = path.join(makeTmpDir(), "inputs.json");
    fs.writeFileSync(inputsPath, JSON.stringify(inputs));
    const report = runReconciliation({ statusRoot: statusDir, inputsPath });
    expect(report.passed).toBe(false);
  });
});
