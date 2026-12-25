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
import {
  readContinuationRow,
  reconcileRetirementMilestones,
  retirement,
} from "./continuation-milestone-reconciliation";

const uat = resolve(__dirname, "../../../../docs/04-uat");
const read = (file: string) => readFileSync(resolve(uat, file), "utf8");
const report = read("system-remediation-20260906/final-acceptance.md");
const boundaryFile = "av-roc-recorder-capability-boundary-20261220.md";
const boundary = read(boundaryFile);
const runbook = read(
  "../03-runbooks/project-supervisor-continuation-20261220.md",
);

// P10 remains on the DEV-7 snapshot at e80b7f808.
const av = "AV-ROC-RECORDER-SIM-REAL-BOUNDARY-20261220";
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
  for (const id of ["P04", "P10"] as const) {
    const row = readContinuationRow(markdown, id);
    if (!row) {
      errors.push(`${id}:row`);
      continue;
    }
    const { line, history, sources, conclusion } = row;
    const historicalIds =
      history.match(/\b[A-Z][A-Z0-9]+(?:-[A-Z0-9]+)+\b/g) ?? [];
    if (
      !history.startsWith("歷史映射未核實、待補") ||
      !conclusion.startsWith("未解") ||
      !conclusion.includes("禁止臆造工作 ID")
    ) {
      errors.push(`${id}:history`);
    }
    if (
      /歷史映射已核實|驗收通過|驗收完成|已通過驗收|\bpass\b|均無現行|無可掛接之現行任務/i.test(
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
      errors.push(...reconcileRetirementMilestones(row));
      // §3.1 carries the narrative. Keep the overall disposition separate
      // from the per-task claims, including any appended claim of completion.
      if (
        !runbook.includes(`| P04 | ${row.summary} | [C13](#c13) |`) ||
        /已合併|已驗收|已完成/.test(history) ||
        conclusion !==
          "未解。完整退役主卡（PR #4279）已合併歸檔，惟子卡不得冒充完整退役；退休 host 404 尚未線上實測（待驗）。禁止臆造工作 ID。"
      )
        errors.push("P04:retirement");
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
      const evidence = row.milestones.join("<br>");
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

describe("SR-ACCEPT-001 continuation sources", () => {
  it("matches the two runbook mappings, #4232 boundary and verified PR milestones", () => {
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
    ["P04", retirement + "-DEV-2", "", retirement + "-DEV-2"],
    ["P10", av, "", av],
    ["P10", boundaryFile, "other.md", "P10:boundary"],
    ["P04", "SYS-UI-005", retirement + "-DEV", "P04:history"],
    ["P04", "REFERRAL-EMBED-MIGRATE-20260616", retirement, "P04:history"],
    ["P04", "待補", "待補。歷史映射已核實", "P04:contradiction"],
    ["P10", "待補", "待補。歷史映射已核實", "P10:contradiction"],
    ["P10", "舊規格未列原卡 ID", "原卡 " + av, "P10:history"],
    [
      "P10",
      "舊規格未列原卡 ID",
      "均無現行 AV／ROC／Recorder 任務",
      "P10:contradiction",
    ],
    ["P04", "#4246", "#4233", "PR #4246"],
    ["P04", "#4259", "#4239", "PR #4259"],
    ["P04", "Gemini 同版獨審通過", "未審", "PR #4239"],
    ["P04", "均成功", "未通過", "PR #4246"],
    [
      "P04",
      "done",
      "integrating",
      "RETIRED-WEB-SHELLS-TEST-MIGRATION-20261220",
    ],
    [
      "P04",
      "完整退役 `RETIRED-WEB-SHELLS-DECOMMISSION-20261220`（`done`）",
      "完整退役 `RETIRED-WEB-SHELLS-DECOMMISSION-20261220`（`blocked`）",
      retirement,
    ],
    ["P04", "PR #4279", "PR #4259", "PR #4279"],
    [
      "P04",
      "bc2cdad0321b83a136aaa54f99e70f94975d4f14",
      "cca23b73a646b004945948b436661dd919a8f365",
      "PR #4279",
    ],
    [
      "P04",
      "2dbddac6c45e6c934cb239bcdf304a4f8b6a583e",
      "17f421cb1d96b44bfbdc2f8b8b4a3a331e507bc5",
      "PR #4279",
    ],
    ["P04", "惟子卡不得冒充完整退役", "子卡合併即完整退役", "P04:retirement"],
    ["P04", "尚未線上實測（待驗）", "線上實測通過", "P04:retirement"],
    ["P04", "已合併歸檔", "驗收通過", "P04:retirement"],
    ["P04", "未解。", "已解。", "P04:history"],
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
