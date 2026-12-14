import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  loadSources,
  reconcileEvidence,
  type Inputs,
  type Receipt,
  type Sources,
} from "./capability-evidence-reconciliation";

// SR-ACCEPT-001-DEV-3 -> parent SR-ACCEPT-001.md preflight/44-issue mapping.
// Base f4d59f777d8d3c2575a6d2035fa016e0d98ca691; #3890 is the archived
// prerequisite index, #3936 an isolated fare regression: neither is live acceptance.
// Sources: coverage.json, source/{capabilities,findings,new-gaps}.json;
// sr-scope-001 checks scope; sr-readiness-001/collect.py produces historical
// readiness.json (never promoted here to an actual runtime receipt).
// Synthetic redacted receipt fixtures exercise the production reconciler; they are
// NOT claims about the actual parent task, deployed version, or provider resources.
// Codex2 review of PR #3953 d17ebe0edd57550cd11604e6db4b0f94c32a3d1f:
// timeout 25s node -e memory probe, 69 tasks / 240 receipts / 178 positive rows;
// 10 F1–F5 negative assertions FAIL (exit 1) on that old candidate. Each F test
// below exercises reconcileEvidence directly and documents the old failure.
// These synthetic redacted manifests/receipts are NOT live acceptance or proof of
// merge ancestry; parent SR-ACCEPT-001 retains those checks and external authority.
// Codex2 second review: PR #3953 SHA 7f6992bbc0d5f16162ee19a3a57fe6e98f8dbd52;
// timeout 35s node -e memory probe, 12 supplemental assertions: 11 fail (exit 1).
// F2: bank omission C005/R15 passes; old PUSH key required and new keys missed;
//     whole ENTRY missing skips four itemized keys. New F2 test checks both rows,
//     deleted card, added/replaced/unknown keys against independent projection.
// F6: PUBLIC forged false canonical flag passes -> new F6 rejects; C003 mock
//     authority explicitly false plus snapshot false is the legitimate exemption.
// F7: Codex2/codex2 self-review passes -> new F7 rejects, distinct Pi passes;
//     nonstandard spellings fail closed (orchestrator identity source ai_status.py:757).
// F8: duplicate task before good copy keeps C001/R01 passed -> new F8 rejects both orders.
// F9: absent declaration throws TypeError -> new F9 diagnoses C001, preserves C003 IAM.
// All tests call reconcileEvidence with synthetic redacted receipts; only the external
// authority boundary is mocked. Initial manifests seed test data, NOT production truth.
// New candidate: timeout 70s node --input-type=module -e startVitest (4.1.4,
// config:false, node, only vitest alias): 17/17 this file, scope/readiness
// combined 39/39, exit 0. timeout 40s node -e TypeScript 5.9.3 compiler API
// strict noEmit (two files): zero diagnostics, exit 0. Prettier and diff --check
// recorded on closeout. No root typecheck/live hosted/merge/parent acceptance.
// F10/F11 review of PR #3953 b2d1d7dd78756c7a10a71b9763ec7f0bea907059:
// Finding | boundary & cited source | old -> new regression | remaining scope
// F10 | taskMissing + both receipt loops; SR-LIVE-PUSH-001.md §6 and
//       tests/e2e/system-remediation/sr-live-push-001/evidence.ts:585-599;
//       old complete() with just readiness-report/TBD/N/A/pending or
//       not_applicable accepted C023/N10, C001/R01, C003, R01, N10.
//       New F10 rejects placeholders by task acceptance key / receipt,
//       preserves redacted references, legitimate exclusion and exemption.
// F11 | validSha + loadSources(source/README.md:7 audit SHA) + per-row
//       system validation; old zero Git candidate/merge, historical/zero
//       system or mutually absent system SHAs passed affected rows.
//       New F11 rejects each; complete() still passes with three distinct SHAs.
// Reproduction on old code + new F10/F11 tests: timeout 70s node --input-type=module
// -e 'startVitest(...)' Vitest 4.1.4, config:false/node/vitest alias:
// 17 pass, F10 + F11 fail, exit 1 (real assertion failures; no external mocks).
// Fixed code, same command: 19/19 exit 0; combined scope/readiness 41/41
// exit 0. TypeScript 5.9.3 strict noEmit two files: 0 diagnostics; ESLint 9.39.4
// equivalent base config with direct .pnpm imports: 0 errors/warnings;
// Prettier 3.8.2 --check and git diff --check: exit 0. The head commit SHA is
// captured in the task handoff. Not run: full root typecheck, live environment,
// real ancestry/CI/merge or parent SR-ACCEPT-001 external acceptance; synthetic
// evidence is an offline preflight only. Broken shared node_modules symlinks
// require direct existing .pnpm packages for offline checks.
// F12 Codex2 review: PR #3959 d47a748bb8c18108b44fe78fb8041549973e46f8
// (generation 9e567ac26a0042f6b14ba97596ce54b7). coverage.json C044
// has no implementation/issue source; its UV-EXEC-028 verification still needs
// the task's locked candidate. unattended-voice-live-telephony-evidence.md:103
// and UV-EXEC-028-UNBLOCK-MANUAL-UNBLOCK.md:121 bind
// live_acceptance_candidate_sha to that task's reviewed candidate, unlike
// SR-LIVE-PUSH-001.md:159 live_candidate_sha (full-system live deployment).
// F12 table (synthetic receipts only; no PSTN/provider/deployment mocked as real):
// Key / source | old d47a748b -> repaired candidate | not verified
// UV / taskMissing, complete() | correct task b* rejected C044 177/178;
//   wrong full-system a* accepted 178/178 -> task b* accepted; a*/c*/stale
//   candidate rejected C044; all three bindings and missing key still checked.
// PUSH / taskMissing, complete() | a* accepted; b*/c*/stale rejected;
//   all three bindings and missing key still checked.
// F1-F11 regressions above remain; no parent SR-ACCEPT-001 or UV-EXEC-028
// external acceptance, actual ancestry, hosted CI, full-root typecheck or merge.
// Repro invocation (cwd = this task worktree; both old/new Vitest 4.1.4):
// timeout 70s node --input-type=module -e 'import fs from "node:fs"; import path from "node:path"; const name=fs.readdirSync("node_modules/.pnpm").find(n=>n.startsWith("vitest@4.1.4_")); const pkg=path.resolve("node_modules/.pnpm",name,"node_modules/vitest"); const {startVitest}=await import(path.join(pkg,"dist/node.js")); const v=await startVitest("test",["tests/unit/system-remediation/sr-accept-001/capability-evidence-reconciliation.test.ts"],{config:false,environment:"node",pool:"forks",maxWorkers:1,alias:{vitest:pkg},testNamePattern:"F12"}); await v?.close();'
// Before code repair (HEAD d47a748b with only new test edits), F12 0/2,
// 19 preexisting tests skipped, exit 1: wrong a* C044 missing=[];
// correct b* C044 failed. After repair: F12 2/2; scoped Vitest
// same invocation without testNamePattern, adding sr-scope-001 and
// sr-readiness-001: 43/43 (21 here), exit 0. New full SHA = task
// handoff candidate; no external endpoints called. TypeScript 5.9.3:
// timeout 40s node -e (compiler API tsconfig strict/noEmit two files; .pnpm
// node/vitest type paths replacing broken root symlinks): 0 diagnostics,
// exit 0. ESLint 9.39.4: timeout 40s node -e (base.mjs equivalent
// @eslint/js + typescript-eslint + prettier/globals through .pnpm): 0
// errors/warnings, exit 0. Prettier 3.8.2 --check two files: exit 0.
// Acceptance mapping: source/coverage 134+44 + C044 no-impl/no-issue and
// SR-LIVE-PUSH C023/N10 -> original source-link tests + F12; candidate,
// reviewer/CI/merge receipts -> F1/F11/F12; live/missing receipts -> F2/F12;
// archived-only/unknown authority, exclusion and no-impl -> F2/F3/F6 and
// original C003/C126 tests. Same-candidate independent review and CI,
// merge ancestry, live PSTN and original parent acceptance stay unverified.
const version = "a".repeat(40);
const taskVersion = "b".repeat(40);
const mergedVersion = "c".repeat(40);
// Offline mock of an independently projected task authority; manifests are a
// fixture seed ONLY, never a runtime authority. Real callers must project current
// canonical archived and active records without using the snapshots under test.
const root = path.resolve(__dirname, "../../../..");
const projection = Object.fromEntries(
  ["system-remediation-20260906", "unattended-voice-booking-20260906"].flatMap(
    (name) => {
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
    },
  ),
) as Record<
  string,
  { required_acceptance: string[]; mutates_canonical: boolean }
>;
// Regression fixture for a requirement added after the initial manifest.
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
const sources = loadSources(projection);
function complete(): Inputs {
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
function row(input: Inputs, id: string, authority: Sources = sources) {
  return reconcileEvidence(authority, input).rows.find((r) => r.id === id)!;
}

describe("SR-ACCEPT-001-DEV-3 authoritative itemized evidence preflight", () => {
  it("loads all 134 capabilities, 44 issues, and coverage links (not direct dependencies)", () => {
    const result = reconcileEvidence(sources, complete());
    expect(result.invalid).toEqual([]);
    expect(complete().tasks).toHaveLength(69);
    expect(complete().receipts).toHaveLength(240);
    expect(result.rows).toHaveLength(178);
    expect(result.rows.filter((r) => r.kind === "capability")).toHaveLength(
      134,
    );
    expect(result.rows.filter((r) => r.kind === "issue")).toHaveLength(44);
    expect(
      new Set(
        result.rows.flatMap((r) => [
          ...r.implementation_tasks,
          ...r.verification_tasks,
        ]),
      ).size,
    ).toBe(69);
    expect(result.passed).toBe(true); // synthetic only, not an actual acceptance
    expect(row(complete(), "C003").implementation_tasks).toEqual([]);
    expect(row(complete(), "C003").verification_tasks.length).toBeGreaterThan(
      0,
    );
    expect(row(complete(), "C003").source_refs).toEqual([]);
    expect(row(complete(), "R01").source_refs).toContain("C001");
  });
  it("requires matching task candidate, independent review, CI and merge even when archived done", () => {
    const input = complete();
    const task = input.tasks.find(
      (t) => t.id === sources.coverage.C001!.verification_tasks[0],
    )!;
    task.reviewed_sha = version;
    task.ci_status = "skipped";
    task.merge_sha = "";
    expect(row(input, "C001").missing).toEqual(
      expect.arrayContaining([
        `task:${task.id}:candidate_review_mismatch`,
        `task:${task.id}:ci_missing_or_mismatch`,
        `task:${task.id}:merge_missing`,
      ]),
    );
    expect(reconcileEvidence(sources, input).passed).toBe(false);
    task.merge_sha = mergedVersion;
    task.merged_candidate_sha = version;
    expect(row(input, "C001").missing).toContain(
      `task:${task.id}:merge_missing`,
    );
  });
  it("rejects wrong full-system or task version, skipped/failed/empty sample and missing readback", () => {
    for (const patch of [
      { system_sha: taskVersion },
      { task_candidate_sha: version },
      { status: "skipped" as const },
      { status: "failed" as const },
      { sample_count: 0 },
      { readback_ref: "" },
      { evidence_ref: "" },
    ]) {
      const input = complete();
      Object.assign(
        input.receipts.find((r) => r.subject_id === "C003")!,
        patch,
      );
      expect(row(input, "C003").passed).toBe(false);
    }
    const input = complete();
    input.receipts.splice(
      input.receipts.findIndex((r) => r.subject_id === "C003"),
      1,
    );
    expect(row(input, "C003").missing).toContain(
      `receipt:${sources.coverage.C003!.verification_tasks[0]}:missing`,
    );
  });
  it("rejects missing issue-specific reproduction even if every capability passed", () => {
    const input = complete();
    input.receipts.splice(
      input.receipts.findIndex((r) => r.subject_id === "N14"),
      1,
    );
    expect(row(input, "N14").passed).toBe(false);
    expect(row(input, "C134").passed).toBe(true);
  });
  it("rejects duplicate, unknown and dangling references without hiding other rows", () => {
    const input = complete();
    const first = input.receipts[0]!;
    input.receipts.push({ ...first });
    input.receipts.push({ ...first, subject_id: "C999" });
    input.receipts.push({ ...first, task_id: "UNKNOWN" });
    const mutated = structuredClone(sources);
    mutated.coverage.C001!.source_refs.push("N99", "R01");
    mutated.coverage.C002!.verification_tasks.push("UNKNOWN");
    const result = reconcileEvidence(mutated, input);
    expect(result.invalid).toEqual(
      expect.arrayContaining([
        "receipt:duplicate:C001/SR-QA-IDENTITY-001",
        "receipt:unknown_subject:C999/SR-QA-IDENTITY-001",
        "receipt:unknown_task:C001/UNKNOWN",
      ]),
    );
    expect(result.rows.find((r) => r.id === "C001")?.missing).toEqual(
      expect.arrayContaining([
        "source:unknown:N99",
        "C001:source:duplicate:R01",
      ]),
    );
    expect(result.rows.find((r) => r.id === "C002")?.missing).toContain(
      "task:UNKNOWN:missing",
    );
    expect(result.passed).toBe(false);
  });
  it("requires source-backed exclusions, while allowing actual out-of-scope items to be N/A", () => {
    const input = complete();
    expect(row(input, "C126").passed).toBe(true);
    const receipt = input.receipts.find((r) => r.subject_id === "C126")!;
    receipt.exclusion_source = "invented decision";
    expect(row(input, "C126").missing).toContain(
      `receipt:${receipt.task_id}:exclusion_unsubstantiated`,
    );
    receipt.exclusion_source = sources.capabilities.find(
      (c) => c.ID === "C126",
    )!["目前證據與限制"];
    receipt.status = "passed";
    expect(row(input, "C126").passed).toBe(false);
    const altered = structuredClone(sources);
    altered.coverage.C126!.implementation_tasks.push("SR-SCOPE-001");
    expect(row(complete(), "C126", altered).missing).toContain(
      "exclusion:implementation_present",
    );
  });
  it("F1: checks every issue's implementation and verification task (review, CI, merge, acceptance)", () => {
    for (const [id, field, issue, diagnostic] of [
      ["SR-PUBLIC-001", "reviewed_sha", "R01", "candidate_review_mismatch"],
      ["SR-QA-DISPATCH-001", "ci_sha", "N14", "ci_missing_or_mismatch"],
      ["SR-PUBLIC-001", "merge_sha", "R01", "merge_missing"],
      [
        "SR-LIVE-ENTRY-001",
        "acceptance_evidence",
        "R01",
        "acceptance:public_dns_tls_readback:missing",
      ],
    ] as const) {
      const input = complete();
      const task = input.tasks.find((t) => t.id === id)!;
      if (field === "ci_sha") task.ci_sha = version;
      else if (field === "acceptance_evidence")
        delete task.acceptance_evidence!.public_dns_tls_readback;
      else Reflect.deleteProperty(task, field);
      expect(row(input, issue).missing).toContain(`task:${id}:${diagnostic}`);
    }
    const input = complete();
    input.tasks.forEach((t) => Reflect.deleteProperty(t, "reviewed_sha"));
    expect(
      reconcileEvidence(sources, input).rows.filter(
        (r) => r.kind === "issue" && !r.passed,
      ),
    ).toHaveLength(44);
    // Old d17ebe0ed: these issue rows passed despite the task failures.
  });
  it("F2: authoritative acceptance keys survive omissions and bind three distinct versions", () => {
    const input = complete();
    const t = input.tasks.find((x) => x.id === "SR-LIVE-ENTRY-001")!;
    delete t.required_acceptance;
    delete t.acceptance_evidence;
    expect(row(input, "C001").missing).toEqual(
      expect.arrayContaining([
        "task:SR-LIVE-ENTRY-001:requirements_mismatch",
        ...sources.taskAuthority[t.id]!.required_acceptance.map(
          (key) => `task:${t.id}:acceptance:${key}:missing`,
        ),
      ]),
    );
    const partial = complete();
    const live = partial.tasks.find((x) => x.id === t.id)!;
    delete live.acceptance_evidence!.public_dns_tls_readback;
    delete live.acceptance_evidence!.legitimate_role_accounts;
    expect(row(partial, "C001").missing).toEqual(
      expect.arrayContaining([
        `task:${t.id}:acceptance:public_dns_tls_readback:missing`,
        `task:${t.id}:acceptance:legitimate_role_accounts:missing`,
      ]),
    );
    const wrong = complete();
    const evidence = wrong.tasks.find(
      (x) => x.id === t.id,
    )!.acceptance_evidence!;
    evidence.live_candidate_sha!.evidence_ref = "d".repeat(40);
    evidence.authorized_environment_change!.system_sha = "d".repeat(40);
    evidence.public_dns_tls_readback!.task_candidate_sha = version;
    evidence.legitimate_role_accounts!.merge_sha = taskVersion;
    expect(row(wrong, "C001").missing).toEqual(
      expect.arrayContaining(
        sources.taskAuthority[t.id]!.required_acceptance.map(
          (key) => `task:${t.id}:acceptance:${key}:version_mismatch`,
        ),
      ),
    );
    // Old d17ebe0ed accepted missing list / foreign live SHA and collapsed missing keys.
  });
  it("F3: absent canonical flag never grants noncanonical exemption", () => {
    const input = complete();
    const t = input.tasks.find((x) => x.id === "SR-PUBLIC-001")!;
    Reflect.deleteProperty(t, "mutates_canonical");
    t.candidate_sha = t.reviewed_sha = t.merge_sha = "not_applicable";
    Reflect.deleteProperty(t, "ci_sha");
    expect(row(input, "C001").missing).toEqual(
      expect.arrayContaining([
        `task:${t.id}:candidate_review_mismatch`,
        `task:${t.id}:ci_missing_or_mismatch`,
      ]),
    );
    // Old d17ebe0ed !mutates_canonical incorrectly accepted this bypass.
  });
  it("F4: source declarations reject repeated/unknown issues and malformed coverage without aborting", () => {
    for (const text of ["R01,R01", "R01,R29,N99", "R01,R29,R999"]) {
      const mutated = structuredClone(sources);
      mutated.capabilities[0]!["需求／證據"] = text;
      expect(row(complete(), "C001", mutated).passed).toBe(false);
    }
    const mutated = structuredClone(sources);
    Reflect.deleteProperty(mutated.coverage.C001!, "verification_tasks");
    const result = reconcileEvidence(mutated, complete());
    expect(result.rows.find((r) => r.id === "C001")!.missing).toContain(
      "verification:invalid",
    );
    expect(result.rows.find((r) => r.id === "C002")!.id).toBe("C002");
    // Old d17ebe0ed passed both source edits and threw on missing verification_tasks.
  });
  it("F5: duplicate receipt fails affected row regardless of insertion order", () => {
    for (const before of [true, false]) {
      const input = complete();
      const at = input.receipts.findIndex(
        (r) => r.subject_id === "R01" && r.task_id === "SR-QA-IDENTITY-001",
      );
      const failed: Receipt = { ...input.receipts[at]!, status: "failed" };
      input.receipts.splice(before ? at : at + 1, 0, failed);
      const result = reconcileEvidence(sources, input);
      expect(result.invalid).toContain(
        "receipt:duplicate:R01/SR-QA-IDENTITY-001",
      );
      expect(result.rows.find((r) => r.id === "R01")!.missing).toContain(
        "receipt:SR-QA-IDENTITY-001:duplicate",
      );
      expect(result.rows.find((r) => r.id === "R01")!.passed).toBe(false);
    }
    // Old d17ebe0ed: failed then passed leaves R01 passed.
  });
  it("only accepts explicit noncanonical not_applicable identity; no requirements stay optional", () => {
    const input = complete();
    const authority = structuredClone(sources);
    authority.taskAuthority = {
      ...authority.taskAuthority,
      [sources.coverage.C003!.verification_tasks[0]!]: {
        required_acceptance: [],
        mutates_canonical: false,
      },
    };
    const t = input.tasks.find(
      (t) => t.id === sources.coverage.C003!.verification_tasks[0],
    )!;
    t.mutates_canonical = false;
    t.candidate_sha = t.reviewed_sha = t.merge_sha = "not_applicable";
    input.receipts
      .filter((r) => r.task_id === t.id)
      .forEach((r) => {
        r.task_candidate_sha = "not_applicable";
      });
    expect(row(input, "C003", authority).passed).toBe(true);
    Reflect.deleteProperty(t, "required_acceptance");
    expect(row(input, "C003", authority).passed).toBe(true); // truly no keys: absent list is allowed
    t.required_acceptance = ["invented-key"];
    expect(row(input, "C003", authority).missing).toContain(
      `task:${t.id}:requirements_mismatch`,
    );
    t.required_acceptance = [];
    t.merge_sha = mergedVersion;
    expect(row(input, "C003", authority).missing).toContain(
      `task:${t.id}:invalid_not_applicable`,
    );
  });
  it("F2: independent current authority rejects omitted, replaced and unknown requirements even with a missing task", () => {
    const input = complete();
    const bank = input.tasks.find((t) => t.id === "SR-BANK-002")!;
    delete bank.required_acceptance;
    delete bank.acceptance_evidence;
    for (const id of ["C005", "R15"]) {
      expect(row(input, id).missing).toEqual(
        expect.arrayContaining([
          "task:SR-BANK-002:requirements_mismatch",
          ...sources.taskAuthority[bank.id]!.required_acceptance.map(
            (key) => `task:${bank.id}:acceptance:${key}:missing`,
          ),
        ]),
      );
    }
    expect(reconcileEvidence(sources, input).passed).toBe(false);
    const replaced = complete();
    const old = replaced.tasks.find((t) => t.id === bank.id)!;
    old.required_acceptance = ["obsolete_bank_key"];
    expect(row(replaced, "C005").missing).toContain(
      `task:${bank.id}:requirements_mismatch`,
    );
    const push = complete();
    const pushTask = push.tasks.find((t) => t.id === "SR-LIVE-PUSH-001")!;
    pushTask.required_acceptance = [
      "push_provider_account",
      "live_candidate_sha",
    ];
    expect(row(push, "C023").missing).toContain(
      "task:SR-LIVE-PUSH-001:requirements_mismatch",
    );
    expect(row(push, "N10").missing).toContain(
      "task:SR-LIVE-PUSH-001:requirements_mismatch",
    );
    const absent = complete();
    absent.tasks.splice(
      absent.tasks.findIndex((t) => t.id === "SR-LIVE-ENTRY-001"),
      1,
    );
    expect(row(absent, "C001").missing).toEqual(
      expect.arrayContaining([
        "task:SR-LIVE-ENTRY-001:missing",
        ...sources.taskAuthority["SR-LIVE-ENTRY-001"]!.required_acceptance.map(
          (key) => `task:SR-LIVE-ENTRY-001:acceptance:${key}:missing`,
        ),
      ]),
    );
    expect(row(absent, "R01").passed).toBe(false);
    const unknown = structuredClone(sources);
    unknown.taskAuthority = { ...unknown.taskAuthority };
    delete (unknown.taskAuthority as Record<string, unknown>)[bank.id];
    expect(row(complete(), "C005", unknown).missing).toContain(
      `task:${bank.id}:authority_unknown`,
    );
    // Old 7f6992bbc: bank omission and missing whole ENTRY card did not itemize keys.
  });
  it("F6: canonical snapshot cannot self-exempt, but matching noncanonical authority can", () => {
    const input = complete();
    const t = input.tasks.find((t) => t.id === "SR-PUBLIC-001")!;
    t.mutates_canonical = false;
    t.candidate_sha = t.reviewed_sha = t.merge_sha = "not_applicable";
    delete t.ci_sha;
    expect(row(input, "C001").missing).toEqual(
      expect.arrayContaining([
        `task:${t.id}:canonical_mismatch`,
        `task:${t.id}:candidate_review_mismatch`,
        `task:${t.id}:ci_missing_or_mismatch`,
      ]),
    );
    expect(row(input, "R01").passed).toBe(false);
    // The matching both-sides-positive exemption is exercised above on C003.
    // Old 7f6992bbc: a forged false flag with not_applicable passed all rows.
  });
  it("F7: owner and reviewer differing only by case are the same person", () => {
    const input = complete();
    const t = input.tasks.find((t) => t.id === "SR-PUBLIC-001")!;
    t.owner = "Codex2";
    t.reviewer = "codex2";
    expect(row(input, "C001").missing).toContain(
      `task:${t.id}:independent_review_missing`,
    );
    expect(row(input, "R01").passed).toBe(false);
    t.reviewer = "Pi";
    expect(row(input, "C001").passed).toBe(true);
    t.reviewer = "codex 2";
    expect(row(input, "C001").missing).toContain(
      `task:${t.id}:independent_review_missing`,
    );
    // Old 7f6992bbc: case alias let self-review through.
  });
  it("F8: duplicate tasks invalidate linked capability and issue in either order", () => {
    for (const before of [true, false]) {
      const input = complete();
      const at = input.tasks.findIndex((t) => t.id === "SR-PUBLIC-001");
      const duplicate = {
        ...input.tasks[at]!,
        status: "blocked",
        reviewed_sha: "",
      };
      input.tasks.splice(before ? at : at + 1, 0, duplicate);
      const result = reconcileEvidence(sources, input);
      expect(result.invalid).toContain("task:duplicate:SR-PUBLIC-001");
      for (const id of ["C001", "R01"])
        expect(result.rows.find((r) => r.id === id)!.missing).toContain(
          "task:SR-PUBLIC-001:duplicate",
        );
    }
    // Old 7f6992bbc: duplicate preceding the valid task left C001/R01 passed.
  });
  it("F10: explicit evidence placeholders are missing, not redacted references", () => {
    for (const placeholder of [
      "readiness-report",
      "TBD",
      "N/A",
      "pending",
      "not_applicable",
    ]) {
      const input = complete();
      const task = input.tasks.find((t) => t.id === "SR-LIVE-PUSH-001")!;
      task.acceptance_evidence!.partner_endpoint_receipt_and_durable_outbox_evidence!.evidence_ref =
        placeholder;
      for (const id of ["C023", "N10"])
        expect(row(input, id).missing).toContain(
          "task:SR-LIVE-PUSH-001:acceptance:partner_endpoint_receipt_and_durable_outbox_evidence:missing",
        );
      expect(reconcileEvidence(sources, input).passed).toBe(false);
    }
    for (const field of ["ci_run_url", "merge_evidence_ref"] as const) {
      const input = complete();
      input.tasks.find((t) => t.id === "SR-PUBLIC-001")![field] =
        "not_applicable";
      for (const id of ["C001", "R01"])
        expect(row(input, id).missing).toContain(
          `task:SR-PUBLIC-001:${field === "ci_run_url" ? "ci_missing_or_mismatch" : "merge_missing"}`,
        );
    }
    for (const [id, field, value, diagnostic] of [
      ["C003", "readback_ref", "not_applicable", "real_check_missing"],
      ["R01", "evidence_ref", "pending", "real_check_missing"],
      ["N10", "readback_ref", "N/A", "real_check_missing"],
    ] as const) {
      const input = complete();
      const receipt = input.receipts.find((r) => r.subject_id === id)!;
      receipt[field] = value;
      expect(row(input, id).missing).toContain(
        `receipt:${receipt.task_id}:${diagnostic}`,
      );
    }
    // The complete fixture already passes with redacted:// references, and C126's
    // source-backed exclusion plus C003's two-sided noncanonical case remain positive.
  });
  it("F11: null Git SHAs and historical audit are not versioned acceptance", () => {
    for (const change of ["merge", "candidate"] as const) {
      const input = complete();
      const t = input.tasks.find((x) => x.id === "SR-PUBLIC-001")!;
      if (change === "merge") t.merge_sha = "0".repeat(40);
      else
        t.candidate_sha =
          t.reviewed_sha =
          t.ci_sha =
          t.merged_candidate_sha =
            "0".repeat(40);
      for (const id of ["C001", "R01"])
        expect(row(input, id).missing).toContain(
          `task:SR-PUBLIC-001:${change === "merge" ? "merge_missing" : "candidate_review_mismatch"}`,
        );
    }
    const historical = JSON.parse(
      fs.readFileSync(
        path.join(
          root,
          "docs/04-uat/system-remediation-20260906/readiness.json",
        ),
        "utf8",
      ),
    ) as {
      historical_audit_sha: string;
    };
    for (const value of [
      "0".repeat(40),
      historical.historical_audit_sha,
      "not_applicable",
    ]) {
      const input = complete();
      const altered = JSON.parse(
        JSON.stringify(input).replaceAll(input.system_sha, value),
      ) as Inputs;
      const result = reconcileEvidence(sources, altered);
      expect(result.invalid).toContain("system:invalid_sha");
      expect(result.rows).toHaveLength(178);
      expect(
        result.rows.every((r) => r.missing.includes("system:invalid_sha")),
      ).toBe(true);
      expect(result.passed).toBe(false);
    }
    const individual = complete();
    const receipt = individual.receipts.find((r) => r.subject_id === "N14")!;
    Reflect.deleteProperty(receipt, "system_sha");
    expect(row(individual, "N14").missing).toContain(
      `receipt:${receipt.task_id}:version_mismatch`,
    );
    const push = individual.tasks.find((t) => t.id === "SR-LIVE-PUSH-001")!;
    Reflect.deleteProperty(
      push.acceptance_evidence!
        .partner_endpoint_receipt_and_durable_outbox_evidence!,
      "system_sha",
    );
    expect(row(individual, "C023").missing).toContain(
      "task:SR-LIVE-PUSH-001:acceptance:partner_endpoint_receipt_and_durable_outbox_evidence:version_mismatch",
    );
    const absent = complete();
    Reflect.deleteProperty(absent, "system_sha");
    absent.receipts.forEach((r) => Reflect.deleteProperty(r, "system_sha"));
    absent.tasks.forEach((t) =>
      Object.values(t.acceptance_evidence ?? {}).forEach((e) =>
        Reflect.deleteProperty(e, "system_sha"),
      ),
    );
    const result = reconcileEvidence(sources, absent);
    for (const id of ["C133", "N14"])
      expect(result.rows.find((r) => r.id === id)!.missing).toContain(
        "system:invalid_sha",
      );
    expect(result.passed).toBe(false);
    // Distinct task candidate b*, merge c*, system a* remain a valid positive fixture.
  });
  it("F12: rejects full-system SHA masquerading as UV's task candidate", () => {
    const input = complete();
    const uv = input.tasks.find((t) => t.id === "UV-EXEC-028")!;
    uv.acceptance_evidence!.live_acceptance_candidate_sha!.evidence_ref =
      version;
    expect(row(input, "C044").missing).toContain(
      "task:UV-EXEC-028:acceptance:live_acceptance_candidate_sha:version_mismatch",
    );
  });
  it("F12: UV task candidate and SR-LIVE deployment candidate remain distinct, version-bound receipts", () => {
    const cases = [
      {
        id: "UV-EXEC-028",
        key: "live_acceptance_candidate_sha",
        rowId: "C044",
        good: taskVersion,
        wrong: version,
      },
      {
        id: "SR-LIVE-PUSH-001",
        key: "live_candidate_sha",
        rowId: "C023",
        good: version,
        wrong: taskVersion,
      },
    ] as const;
    expect(new Set([version, taskVersion, mergedVersion]).size).toBe(3);
    expect(
      reconcileEvidence(sources, complete()).rows.every((r) => r.passed),
    ).toBe(true);
    for (const { id, key, rowId, good, wrong } of cases) {
      const diagnostic = `task:${id}:acceptance:${key}`;
      for (const badRef of [wrong, mergedVersion, "d".repeat(40)]) {
        const input = complete();
        input.tasks.find((t) => t.id === id)!.acceptance_evidence![
          key
        ]!.evidence_ref = badRef;
        expect(row(input, rowId).missing, `${id}: ${badRef}`).toContain(
          `${diagnostic}:version_mismatch`,
        );
      }
      const accepted = complete();
      accepted.tasks.find((t) => t.id === id)!.acceptance_evidence![
        key
      ]!.evidence_ref = good;
      expect(row(accepted, rowId).missing).toEqual([]);
      expect(reconcileEvidence(sources, accepted).passed).toBe(true);
      for (const field of [
        "task_candidate_sha",
        "merge_sha",
        "system_sha",
      ] as const) {
        const input = complete();
        input.tasks.find((t) => t.id === id)!.acceptance_evidence![key]![
          field
        ] = "d".repeat(40);
        expect(row(input, rowId).missing).toContain(
          `${diagnostic}:version_mismatch`,
        );
      }
      const absent = complete();
      delete absent.tasks.find((t) => t.id === id)!.acceptance_evidence![key];
      expect(row(absent, rowId).missing).toContain(`${diagnostic}:missing`);
    }
    // A previous UV task candidate cannot stand in for the locked current
    // candidate or for actual telephony checks: candidate identity alone is
    // necessary, never sufficient (the other required receipts still apply).
    const noTelephony = complete();
    delete noTelephony.tasks.find((t) => t.id === "UV-EXEC-028")!
      .acceptance_evidence!.test_telephony_authorization;
    expect(row(noTelephony, "C044").missing).toContain(
      "task:UV-EXEC-028:acceptance:test_telephony_authorization:missing",
    );
  });
  it("F9: malformed declaration is local to its row; IAM markers remain legal", () => {
    const authority = structuredClone(sources);
    Reflect.deleteProperty(authority.capabilities[0]!, "需求／證據");
    const result = reconcileEvidence(authority, complete());
    expect(result.rows.find((r) => r.id === "C001")!.missing).toContain(
      "source:declaration_invalid",
    );
    expect(result.rows.find((r) => r.id === "C003")!.passed).toBe(true);
    expect(result.rows.find((r) => r.id === "C002")!.id).toBe("C002");
    // Old 7f6992bbc threw TypeError before producing any row results.
  });
});
