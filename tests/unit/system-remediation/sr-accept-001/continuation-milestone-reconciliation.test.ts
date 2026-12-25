import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  readContinuationRow,
  reconcileRetirementMilestones,
  retirement,
  retirementMilestones,
} from "./continuation-milestone-reconciliation";

const report = readFileSync(
  resolve(
    __dirname,
    "../../../../docs/04-uat/system-remediation-20260906/final-acceptance.md",
  ),
  "utf8",
);
const row = readContinuationRow(report, "P04")!;
const deliveries = retirementMilestones.filter(
  (item) => item.status === "done",
);

describe("SR-ACCEPT-001-DEV-8 P04 milestone coverage", () => {
  it("joins by label even when the two columns are ordered differently", () => {
    expect(
      reconcileRetirementMilestones({
        ...row,
        milestones: [...row.milestones].reverse(),
      }),
    ).toEqual([]);
  });

  it.each(retirementMilestones)(
    "requires both entries for $id",
    ({ label, id }) => {
      const other = (entry: string) => !entry.startsWith(label + " ");
      const sources = row.sources.filter(other);
      const milestones = row.milestones.filter(other);
      expect(reconcileRetirementMilestones({ ...row, sources })).toContain(id);
      expect(reconcileRetirementMilestones({ ...row, milestones })).toContain(
        "P04:coverage",
      );
      expect(
        reconcileRetirementMilestones({ ...row, sources, milestones }),
      ).toContain(id);
    },
  );

  it.each(["sources", "milestones"] as const)(
    "rejects extra or repeated %s",
    (key) => {
      const entries = row[key];
      for (const extra of [entries[0], "未知子卡"]) {
        expect(
          reconcileRetirementMilestones({
            ...row,
            [key]: [...entries, extra],
          }),
        ).toContain("P04:coverage");
      }
    },
  );

  it("cannot reuse a child's receipt for the full decommission parent", () => {
    const child = row.milestones.find((entry) => entry.includes("PR #4259"))!;
    const milestones = row.milestones.map((entry) =>
      entry.startsWith("完整退役 ")
        ? child.replace("冪等性測試", "完整退役")
        : entry,
    );
    expect(reconcileRetirementMilestones({ ...row, milestones })).toContain(
      "PR #4279",
    );

    const blockedSnapshot = retirementMilestones.map((entry) =>
      entry.id === retirement
        ? {
            label: "完整退役",
            id: retirement,
            status: "blocked" as const,
            candidate_sha: null,
          }
        : entry,
    );
    const blockedSources = row.sources.map((entry) =>
      entry.startsWith("完整退役 ")
        ? `完整退役 ${retirement}（blocked）`
        : entry,
    );
    expect(
      reconcileRetirementMilestones(
        { ...row, sources: blockedSources, milestones },
        blockedSnapshot,
      ),
    ).toContain("P04:candidate");
  });

  it("rejects a duplicated receipt replacing another task without changing the count", () => {
    const first = deliveries[0]!;
    const second = deliveries[1]!;
    const snapshot = retirementMilestones.map((entry) =>
      entry === second ? first : entry,
    );
    expect(reconcileRetirementMilestones(row, snapshot)).toContain(
      "P04:coverage",
    );
    const replacement = row.milestones.find((entry) =>
      entry.startsWith(first.label + " "),
    )!;
    const milestones = row.milestones.map((entry) =>
      entry.startsWith(second.label + " ") ? replacement : entry,
    );
    expect(reconcileRetirementMilestones({ ...row, milestones })).toContain(
      `PR #${second.pr}`,
    );
  });

  it("rejects a swap of complete PR receipts even with every SHA and PR present", () => {
    const milestones = row.milestones.map((entry) =>
      entry.replace(/^(啟動項與翻譯|冪等性測試) /, (label) =>
        label === "啟動項與翻譯 " ? "冪等性測試 " : "啟動項與翻譯 ",
      ),
    );
    expect(reconcileRetirementMilestones({ ...row, milestones })).toEqual(
      expect.arrayContaining(["PR #4239", "PR #4259"]),
    );
  });

  it("rejects a swap of the two child task IDs with their receipts unchanged", () => {
    const sources = row.sources.map((entry) =>
      entry.replace(/-DEV(-2)?（/, (suffix) =>
        suffix === "-DEV（" ? "-DEV-2（" : "-DEV（",
      ),
    );
    expect(reconcileRetirementMilestones({ ...row, sources })).toEqual(
      expect.arrayContaining([retirement + "-DEV", retirement + "-DEV-2"]),
    );
  });
});

describe.each(deliveries)("P04 $id / PR #$pr", (item) => {
  const error = `PR #${item.pr}`;
  const other = deliveries.find((entry) => entry.id !== item.id)!;

  it.each([
    ["PR", error, `PR #${other.pr}`],
    ["candidate", item.candidate_sha, other.candidate_sha],
    ["approval", "同版獨審通過", "未審"],
    ["reviewer", item.reviewer, item.owner],
    ["CI run", String(item.ci), String(other.ci)],
    ["integration run", String(item.integration), String(other.integration)],
    ["integration job", String(item.job), ""],
    ["CI result", "均成功", "未通過"],
    ["merge", item.merge_sha, other.merge_sha],
    ["merge as candidate", item.candidate_sha, item.merge_sha],
    ["candidate as merge", item.merge_sha, item.candidate_sha],
  ] as const)(
    "rejects incorrect or missing %s in its own entry",
    (_, from, to) => {
      const milestones = row.milestones.map((entry) =>
        entry.startsWith(item.label + " ") ? entry.replace(from, to) : entry,
      );
      expect(milestones).not.toEqual(row.milestones);
      expect(reconcileRetirementMilestones({ ...row, milestones })).toEqual([
        error,
      ]);
    },
  );

  it.each([
    { reviewed_sha: "" },
    { reviewed_sha: other.candidate_sha },
    { ci_sha: other.candidate_sha },
    { ci_status: "failure" },
    { ci_status: "pending" },
    { owner: item.reviewer },
  ])(
    "rejects a 同版 claim against a conflicting native receipt %o",
    (change) => {
      const snapshot = retirementMilestones.map((entry) =>
        entry === item ? { ...item, ...change } : entry,
      );
      expect(reconcileRetirementMilestones(row, snapshot)).toEqual([error]);
    },
  );
});
