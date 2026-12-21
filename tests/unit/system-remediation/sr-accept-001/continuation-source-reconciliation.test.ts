import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildUiRefreshMetadata,
  type UiReadModelOptions,
} from "../../../../apps/api/src/common/ui-read-model";
import {
  rocPageReadback,
  supportsRocEvidenceClaim,
} from "../../../../apps/roc-console-web/lib/roc-evidence-boundary";

const uat = resolve(__dirname, "../../../../docs/04-uat");
const read = (file: string) => readFileSync(resolve(uat, file), "utf8");
const report = read("system-remediation-20260906/final-acceptance.md");
const boundaryFile = "av-roc-recorder-capability-boundary-20261220.md";
const boundary = read(boundaryFile);
const runbook = read(
  "../03-runbooks/project-supervisor-continuation-20261220.md",
);

// Board and GitHub snapshot at dev e80b7f808. CI must not need the live
// supervisor, network access or Git history to verify this dated report.
const migration = "RETIRED-WEB-SHELLS-TEST-MIGRATION-20261220";
const retirement = "RETIRED-WEB-SHELLS-DECOMMISSION-20261220";
const child = retirement + "-DEV";
const av = "AV-ROC-RECORDER-SIM-REAL-BOUNDARY-20261220";
const migrationHead = "20dbc294c70db23a2158774b124f9b9740026630";
const childHead = "a6d51a509f4d066a76c1e77bda0287b0096ad26a";
const avHead = "89d2eff991558952591989b0f84d0fd4f6a9c7e3";
const avMerge = "3de02deb020e09e843c546ebc57238ec7eca821d";

function input(
  source: NonNullable<UiReadModelOptions["source"]>,
  usingFallback = false,
) {
  return {
    payload: {
      refresh: buildUiRefreshMetadata({ source, staleAfterMs: 5000 }),
    },
    usingFallback,
  };
}

// Check the claim attached to each source in the actual row, even when
// the primary request is fresh and only a secondary input limits the page.
function matchesRocBoundary(conclusion: string): boolean {
  const statements = conclusion.split("。");
  const primary = input("live");
  const fallback = input("live", true);
  const cases = [
    ["sandbox", input("sandbox"), "simulation"],
    ["ROC fallback", fallback, "simulation"],
    ["live", primary, "unverified"],
    ["cache", input("cache"), "unverified"],
    ["static", input("static"), "unverified"],
  ] as const;
  return cases.every(([label, secondary, expected]) => {
    const readback = rocPageReadback(primary, secondary);
    const claim = statements.find((s) => s.includes(label));
    return (
      readback.evidenceScope === expected &&
      claim?.endsWith(" " + readback.evidenceScope) &&
      supportsRocEvidenceClaim(readback, "simulation") ===
        (expected === "simulation") &&
      !supportsRocEvidenceClaim(readback, "real_vehicle")
    );
  });
}

function reconcile(markdown: string): string[] {
  const errors: string[] = [];
  const section = markdown.match(/^## 3\.[\s\S]*?(?=^## 4\.)/m)?.[0] ?? "";
  for (const [id, instruction] of [
    ["P04", "C13"],
    ["P10", "C15"],
  ] as const) {
    const rows = section
      .split(/\r?\n/)
      .filter((line) => line.startsWith(`| ${id} |`));
    const line = (rows[0] ?? "").replaceAll("`", "");
    const cells = line
      .split("|")
      .slice(1, -1)
      .map((cell) => cell.trim());
    if (rows.length !== 1 || cells.length !== 6 || cells[1] !== instruction) {
      errors.push(`${id}:row`);
      continue;
    }
    const [history = "", ...sources] = cells[3]!.split("<br>");
    const historicalIds =
      history.match(/\b[A-Z][A-Z0-9]+(?:-[A-Z0-9]+)+\b/g) ?? [];
    const milestones = cells[4]!.split("<br>");
    const conclusion = cells[5]!;
    if (
      !history.startsWith("歷史映射未核實、待補") ||
      !conclusion.startsWith("未解") ||
      !conclusion.includes("禁止臆造工作 ID")
    ) {
      errors.push(`${id}:history`);
    }
    if (
      /驗收通過|驗收完成|已通過驗收|\bpass\b|均無現行|無可掛接之現行任務/i.test(
        line,
      )
    ) {
      errors.push(`${id}:contradiction`);
    }

    if (id === "P04") {
      if (
        historicalIds.length !== 2 ||
        !historicalIds.includes("REFERRAL-EMBED-MIGRATE-20260616") ||
        !historicalIds.includes("SYS-UI-005")
      ) {
        errors.push("P04:history");
      }
      if (
        sources.length !== 3 ||
        milestones.length !== 3 ||
        !conclusion.includes("完整退役未驗收") ||
        /已合併|已驗收/.test(line)
      ) {
        errors.push("P04:retirement");
      }
      for (const [label, task, pr, head, reviewer] of [
        ["測試遷移", migration, 4246, migrationHead, "Codex"],
        ["退役子卡", child, 4239, childHead, "Gemini"],
      ] as const) {
        if (!sources.includes(`${label} ${task}（integrating）`))
          errors.push(task);
        const milestone = milestones.find((entry) =>
          entry.startsWith(`${label} PR #${pr} `),
        );
        if (
          !milestone?.includes(`候選 ${head}，${reviewer} 獨審通過`) ||
          !milestone.endsWith("CI 未完成，OPEN 未合併")
        )
          errors.push(`PR #${pr}`);
      }
      if (!sources.includes(`完整退役 ${retirement}（backlog）`))
        errors.push(retirement);
      if (!milestones.includes("完整退役 尚無候選，未合併"))
        errors.push("P04:backlog");
    } else {
      if (
        !history.includes("舊規格未列原卡 ID") ||
        historicalIds.length !== 0
      ) {
        errors.push("P10:history");
      }
      if (!sources.includes(`能力邊界 ${av}（done）`)) errors.push(av);
      if (
        sources.length !== 2 ||
        !sources.some((s) => s.endsWith(`](../${boundaryFile})`))
      ) {
        errors.push("P10:boundary");
      }
      const evidence = cells[4]!;
      if (
        !evidence.startsWith(
          `能力邊界 PR #4232 候選 ${avHead}，Pi 同版獨審通過`,
        ) ||
        !evidence.includes(
          "CI 50702460120（job 156460039034）與 ci-integ 50702460116 均成功",
        ) ||
        !evidence.endsWith(`dev 已合併 ${avMerge}`)
      )
        errors.push("PR #4232");
      if (
        !conclusion.includes("僅能力邊界已驗收，實車未驗收") ||
        !conclusion.includes("C128 保留 Phase 2 範圍排除") ||
        !/mock command[^。]*in-memory recorder[^。]*僅限 simulation。/.test(
          conclusion,
        ) ||
        !matchesRocBoundary(conclusion) ||
        !conclusion.includes("拒絕 real_vehicle") ||
        /實車已|實車通過|實車驗收通過|認列實車|當作實車|可作為實車/.test(line)
      ) {
        errors.push("P10:vehicle");
      }
    }
  }
  return errors;
}

describe("SR-ACCEPT-001-DEV-7 continuation sources", () => {
  it("matches the two runbook mappings, #4232 boundary and verified PR milestones", () => {
    expect(runbook).toMatch(/^\| P04 \|.*\[C13\]\(#c13\)/m);
    expect(runbook).toMatch(/^\| P10 \|.*\[C15\]\(#c15\)/m);
    expect(boundary).toContain(`任務 \`${av}\` 對應 [C15 / P10`);
    expect(boundary).toContain("/pull/4232)");
    expect(boundary).toContain("實車驗收尚未執行");
    expect(reconcile(report)).toEqual([]);
  });

  it("rejects swapped simulation and vehicle labels even if all three scope labels are still present", () => {
    const swapped = report.replace(/^\| P10 \|.*$/m, (line) =>
      line.replace(/simulation|real_vehicle/g, (scope) =>
        scope === "simulation" ? "real_vehicle" : "simulation",
      ),
    );
    expect(reconcile(swapped)).toContain("P10:vehicle");
  });

  it.each([
    ["P04", migration, "", migration],
    ["P04", retirement, "", retirement],
    ["P04", child, "", child],
    ["P10", av, "", av],
    ["P10", boundaryFile, "other.md", "P10:boundary"],
    ["P04", "SYS-UI-005", child, "P04:history"],
    ["P04", "REFERRAL-EMBED-MIGRATE-20260616", migration, "P04:history"],
    ["P10", "舊規格未列原卡 ID", "原卡 " + av, "P10:history"],
    [
      "P10",
      "舊規格未列原卡 ID",
      "均無現行 AV／ROC／Recorder 任務",
      "P10:contradiction",
    ],
    ["P04", "#4246", "#4233", "PR #4246"],
    ["P04", migrationHead, childHead, "PR #4246"],
    ["P04", childHead, migrationHead, "PR #4239"],
    ["P04", "OPEN 未合併", "已合併", "PR #4246"],
    ["P04", "CI 未完成", "CI 已通過", "PR #4246"],
    ["P04", "backlog", "done", retirement],
    ["P04", "尚無候選", "候選 " + childHead, "P04:backlog"],
    ["P04", "完整退役未驗收", "完整退役驗收通過", "P04:retirement"],
    ["P10", avHead, avMerge, "PR #4232"],
    ["P10", "Pi 同版獨審通過", "Codex2 同版獨審通過", "PR #4232"],
    ["P10", "50702460116", "50702460120", "PR #4232"],
    ["P10", avMerge, "", "PR #4232"],
    ["P10", "ROC fallback", "正式回執", "P10:vehicle"],
    ["P10", "simulation", "real_vehicle", "P10:vehicle"],
    ["P10", "現有讀回拒絕", "現有讀回接受", "P10:vehicle"],
    ["P10", "unverified", "simulation", "P10:vehicle"],
    ["P10", "實車未驗收", "實車驗收通過", "P10:vehicle"],
    ["P10", "實車未驗收", "實車未驗收。實車已通過", "P10:vehicle"],
  ] as const)(
    "rejects %s drift from '%s' to '%s'",
    (id, from, to, expected) => {
      // Only change the real row. Other sections still contain valid references.
      const mutated = report.replace(
        new RegExp(`^\\| ${id} \\|.*$`, "m"),
        (line) => line.replace(from, to),
      );
      expect(mutated).not.toBe(report);
      expect(reconcile(mutated)).toContain(expected);
    },
  );
});
