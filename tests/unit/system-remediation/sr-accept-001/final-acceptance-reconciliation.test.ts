import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

type IssueRow = { 編號?: string; ID?: string };
type CapabilityRow = {
  ID: string;
  狀態: string;
  目前證據與限制: string;
  "缺口／下一個驗收條件": string;
};
type CoverageMap = Record<
  string,
  {
    implementation_tasks: string[];
    verification_tasks: string[];
    source_refs: string[];
  }
>;

type MarkdownTable = {
  headers: string[];
  rows: Record<string, string>[];
};

const REPO_ROOT = path.resolve(__dirname, "../../../..");
const UAT_DIR = path.join(REPO_ROOT, "docs/04-uat/system-remediation-20260906");

const BARE_PLACEHOLDERS = new Set([
  "",
  "-",
  "—",
  "–",
  "tbd",
  "tba",
  "n/a",
  "na",
  "none",
  "todo",
  "null",
  "undefined",
]);

const EXPECTED_SPECIFIED_TASKS: ReadonlyArray<{
  taskId: string;
  sha: string;
}> = [
  {
    taskId: "PROD-INVENTORY-AUDIENCE-AND-AGENCY-20261123",
    sha: "1c48a4ef3d98beafaf1ab6c1c567651908f34717",
  },
  {
    taskId: "SHARED-DEV-RELEASE-WORKFLOW-REPAIR-20261123",
    sha: "44f2a2665c8f3108d3d8b7986c75ac9c207ca291",
  },
  {
    taskId: "SR-LIVE-MAIL-001",
    sha: "d579f74831c16b24edde920083fa8e3360f454fc",
  },
  {
    taskId: "SR-LIVE-OPS-001",
    sha: "89502f7fc0ebf920db5143ef9568b9ad3d03a04d",
  },
  {
    taskId: "UV-EXEC-028",
    sha: "f4952385c4cfdbea142e426b33e5cd5d40b4e7a4",
  },
  {
    taskId: "SR-LIVE-INVOICE-MAIL-20261007",
    sha: "3f9a9afc5b9b002423ea97ddfc24ab9ac05c8310",
  },
  {
    taskId: "SR-LIVE-GLOBAL-UX-20261007",
    sha: "e7e6b85f98561e6b419d198c657018e038f2eefe",
  },
];

const PARENT_DEPENDS_ON = [
  "SR-RELEASE-001",
  "SR-LIVE-ENTRY-001",
  "SR-LIVE-MAIL-001",
  "SR-LIVE-PUSH-001",
  "SR-LIVE-DOC-001",
  "SR-LIVE-FINANCE-001",
  "SR-LIVE-MAP-001",
  "SR-LIVE-DRIVER-001",
  "SR-LIVE-FORWARD-001",
  "SR-LIVE-OPS-001",
  "UV-EXEC-028",
  "SR-LIVE-INVOICE-MAIL-20261007",
  "SR-LIVE-GLOBAL-UX-20261007",
  "UV-EXEC-029",
  "PUSH-CHANNEL-PG-QA-20261006",
  "SR-GCP-ARTIFACT-ACTIVATION-20261004",
  "C125-REAL-UPLOAD-STORAGE-20261005",
  "SR-OPS-CAPACITY-FAILCLOSED-20261012",
  "PAX-ACCOUNT-SESSION-20261009",
  "PAX-FARE-QUOTE-20261009",
] as const;

type SharedDevReceiptExpectation = {
  runId: string;
  headSha: string;
  headShaShort: string;
  deployedSha: string;
  deployedShaShort: string;
  distinctHeadAndDeployed: boolean;
  overallConclusion: "success" | "failure";
  deployAndMigrationTokens: readonly string[];
  forbidMigrationSuccess: boolean;
  operationalConclusion: "success" | "failure";
  quoteExpiryConclusion: "success" | "failure";
  artifactTokens?: readonly string[];
};

const EXPECTED_SHARED_DEV_DEPLOY_RECEIPTS: readonly SharedDevReceiptExpectation[] =
  [
    {
      runId: "49451297242",
      headSha: "e7c5cccddeb0ab35f5c6de1bb2618ab4d6700b4d",
      headShaShort: "e7c5cccd",
      deployedSha: "1a245e19e00bc62a1c4f4794f7da03d6568e0baa",
      deployedShaShort: "1a245e19",
      distinctHeadAndDeployed: true,
      overallConclusion: "failure",
      deployAndMigrationTokens: ["Deploy services", "success", "DB migration"],
      forbidMigrationSuccess: false,
      operationalConclusion: "failure",
      quoteExpiryConclusion: "success",
    },
    {
      runId: "50708287957",
      headSha: "06dfb32bc7bb8697c1198f05a2c0b4bf26706f8d",
      headShaShort: "06dfb32b",
      deployedSha: "06dfb32bc7bb8697c1198f05a2c0b4bf26706f8d",
      deployedShaShort: "06dfb32b",
      distinctHeadAndDeployed: false,
      overallConclusion: "success",
      deployAndMigrationTokens: [
        "Deploy services",
        "success",
        "DB migration",
        "skipped",
      ],
      forbidMigrationSuccess: true,
      operationalConclusion: "success",
      quoteExpiryConclusion: "success",
    },
    {
      runId: "50778152332",
      headSha: "bdc5955a34c36902631ab49f0a3843e17495b085",
      headShaShort: "bdc5955a",
      deployedSha: "bdc5955a34c36902631ab49f0a3843e17495b085",
      deployedShaShort: "bdc5955a",
      distinctHeadAndDeployed: false,
      overallConclusion: "failure",
      deployAndMigrationTokens: ["Deploy services", "success", "DB migration"],
      forbidMigrationSuccess: false,
      operationalConclusion: "success",
      quoteExpiryConclusion: "failure",
    },
    {
      runId: "51560880604",
      headSha: "1e57a54869ea6a17f5418d46a9ce986a2087b65e",
      headShaShort: "1e57a548",
      deployedSha: "1e57a54869ea6a17f5418d46a9ce986a2087b65e",
      deployedShaShort: "1e57a548",
      distinctHeadAndDeployed: false,
      overallConclusion: "success",
      deployAndMigrationTokens: [
        "Deploy services",
        "success",
        "DB migration",
        "159362206492",
        "150",
        "新套用 0",
      ],
      forbidMigrationSuccess: false,
      operationalConclusion: "success",
      quoteExpiryConclusion: "success",
      artifactTokens: [
        "24/24",
        "15 項入口檢查",
        "`17760625833`，17/17 過",
        "`17760859769`，3/3 過",
        "`17762530743`，1/1 過",
        "`17762855263`，1/1 過",
        "`17762861502`，1/1 過",
        "`17760223146`，1/1 過",
      ],
    },
    {
      runId: "51767835731",
      headSha: "a8a8440a91ed3a017dd55e4f47660e9f7bf948ef",
      headShaShort: "a8a8440a",
      deployedSha: "a8a8440a91ed3a017dd55e4f47660e9f7bf948ef",
      deployedShaShort: "a8a8440a",
      distinctHeadAndDeployed: false,
      overallConclusion: "success",
      deployAndMigrationTokens: [
        "Deploy services",
        "success",
        "DB migration",
        "160057063064",
        "drts-dev-migrate-cj444",
        "150",
        "新套用 0",
      ],
      forbidMigrationSuccess: false,
      operationalConclusion: "success",
      quoteExpiryConclusion: "success",
      artifactTokens: [
        "24/24",
        "15 項入口檢查",
        "`17847324032`，17/17 過",
        "`17849855696`，3/3 過",
        "`17849377065`，1/1 過",
        "`17849713331`，1/1 過",
        "`17850036167`，1/1 過",
        "`17849210887`，1/1 過",
      ],
    },
  ];

const PARENT_UNFINISHED_DEPENDENCIES = [
  "SR-LIVE-ENTRY-001",
  "SR-LIVE-MAIL-001",
  "SR-LIVE-PUSH-001",
  "SR-LIVE-DOC-001",
  "SR-LIVE-FINANCE-001",
  "SR-LIVE-DRIVER-001",
  "SR-LIVE-FORWARD-001",
  "SR-LIVE-OPS-001",
  "UV-EXEC-028",
  "SR-LIVE-INVOICE-MAIL-20261007",
  "SR-LIVE-GLOBAL-UX-20261007",
  "UV-EXEC-029",
] as const;

const SHARED_DEV_REQUIRED_COLS = [
  "Run ID",
  "Head SHA",
  "實際部署 SHA",
  "整體結論",
  "部署與 DB Migration",
  "操作驗收 Job 結果",
  "Quote-expiry 驗收 Job 結果",
  "Artifact 涵蓋角色與案例數",
  "查核時間（UTC）",
  "能支持的範圍",
  "不能支持的範圍",
] as const;

function stripLeadingTicks(value: string): string {
  return value.trim().replace(/^`+/, "");
}

function splitTableLine(line: string): string[] {
  const trimmed = line.trim();
  const body = trimmed.replace(/^\|/, "").replace(/\|$/, "");
  return body.split("|").map((cell) => cell.trim());
}

function isSeparatorLine(line: string): boolean {
  const cells = splitTableLine(line);
  return cells.length > 0 && cells.every((c) => /^:?-{3,}:?$/.test(c));
}

function extractSection(markdown: string, headingPrefix: string): string {
  const lines = markdown.split(/\r?\n/);
  const start = lines.findIndex((line) => line.startsWith(headingPrefix));
  if (start === -1) {
    throw new Error(`Missing section heading: ${headingPrefix}`);
  }
  const headingLevel = headingPrefix.match(/^#+/)?.[0].length ?? 2;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    const m = lines[i]?.match(/^(#+)\s/);
    if (m?.[1] && m[1].length <= headingLevel) {
      end = i;
      break;
    }
  }
  return lines.slice(start, end).join("\n");
}

function tryExtractSection(
  markdown: string,
  headingPrefix: string,
): string | null {
  try {
    return extractSection(markdown, headingPrefix);
  } catch {
    return null;
  }
}

function extractTables(sectionMarkdown: string): MarkdownTable[] {
  const lines = sectionMarkdown.split(/\r?\n/);
  const tables: MarkdownTable[] = [];
  let i = 0;
  while (i < lines.length) {
    const headerLine = lines[i] ?? "";
    const sepLine = lines[i + 1] ?? "";
    if (
      headerLine.trim().startsWith("|") &&
      sepLine.trim().startsWith("|") &&
      isSeparatorLine(sepLine)
    ) {
      const headers = splitTableLine(headerLine);
      const rows: Record<string, string>[] = [];
      i += 2;
      while (i < lines.length && (lines[i] ?? "").trim().startsWith("|")) {
        const cells = splitTableLine(lines[i] ?? "");
        if (cells.length !== headers.length) {
          throw new Error(
            `Column count mismatch (${cells.length} vs ${headers.length}) at row: ${lines[i]}`,
          );
        }
        const record: Record<string, string> = {};
        headers.forEach((h, idx) => {
          record[h] = cells[idx] ?? "";
        });
        rows.push(record);
        i += 1;
      }
      tables.push({ headers, rows });
      continue;
    }
    i += 1;
  }
  return tables;
}

function isSubstantiveCell(value: string | undefined): boolean {
  if (!value) return false;
  const trimmed = value.trim();
  return trimmed.length > 0 && !BARE_PLACEHOLDERS.has(trimmed.toLowerCase());
}

function validateFinalAcceptanceDocument(
  finalAcceptanceMd: string,
  sources: {
    findings: IssueRow[];
    newGaps: IssueRow[];
    capabilities: CapabilityRow[];
    coverage: CoverageMap;
  },
): string[] {
  const errors: string[] = [];

  if (
    !finalAcceptanceMd.includes("不得宣稱母卡外部 live 驗收完成") ||
    !finalAcceptanceMd.includes("尚未完成")
  ) {
    errors.push("missing_parent_non_claim_disclaimer");
  }
  for (const dep of PARENT_DEPENDS_ON) {
    if (!finalAcceptanceMd.includes(dep)) {
      errors.push(`missing_parent_dependency:${dep}`);
    }
  }

  // Section 1: 44 issues
  const issueSection = extractSection(finalAcceptanceMd, "## 1.");
  const issueTables = extractTables(issueSection);
  if (issueTables.length !== 1) {
    errors.push(`issue_table_count:${issueTables.length}`);
  } else {
    const issueRows = issueTables[0]!.rows;
    const expectedIssues = [...sources.findings, ...sources.newGaps].map(
      (x) => x.編號 ?? x.ID ?? "",
    );
    const seenIssues = new Set<string>();
    const issueToCaps = new Map<string, string[]>();
    for (const [cid, entry] of Object.entries(sources.coverage)) {
      for (const ref of entry.source_refs) {
        const list = issueToCaps.get(ref) ?? [];
        list.push(cid);
        issueToCaps.set(ref, list);
      }
    }

    if (issueRows.length !== 44) {
      errors.push(`issue_row_count:${issueRows.length}`);
    }

    const requiredCols = [
      "問題 ID",
      "對應能力 ID",
      "關聯任務（實作 / 驗收）",
      "候選 SHA",
      "獨立審查（review）",
      "CI run",
      "Merge SHA",
      "Live 證據狀態",
    ];
    for (const row of issueRows) {
      const iid = row["問題 ID"] ?? "";
      if (!iid || seenIssues.has(iid)) {
        errors.push(`issue_duplicate_or_empty:${iid}`);
      }
      seenIssues.add(iid);
      for (const col of requiredCols) {
        if (!isSubstantiveCell(row[col])) {
          errors.push(`issue_empty_col:${iid}:${col}`);
        }
      }
      const expectedCaps = (issueToCaps.get(iid) ?? []).sort();
      const actualCaps = (row["對應能力 ID"] ?? "")
        .split(/[,，\s]+/)
        .filter((x) => /^C\d{3}$/.test(x))
        .sort();
      if (JSON.stringify(actualCaps) !== JSON.stringify(expectedCaps)) {
        errors.push(`issue_cap_mismatch:${iid}`);
      }
      const taskText = row["關聯任務（實作 / 驗收）"] ?? "";
      if (
        taskText.includes("SR-LIVE-") &&
        !(row["Live 證據狀態"] ?? "").includes("待驗")
      ) {
        errors.push(`issue_live_not_marked_pending:${iid}`);
      }
    }
    for (const expectedId of expectedIssues) {
      if (!seenIssues.has(expectedId)) {
        errors.push(`issue_missing:${expectedId}`);
      }
    }
  }

  // Section 5: unverified full_system keys (checked before capability pass guard)
  const unverifiedSection = extractSection(finalAcceptanceMd, "## 5.");
  const unverifiedTables = extractTables(unverifiedSection);
  let fullSystemKeysUnverified = true;
  if (unverifiedTables.length !== 1 || unverifiedTables[0]!.rows.length !== 2) {
    errors.push("unverified_table_invalid");
  } else {
    for (const key of [
      "full_system_candidate_sha",
      "full_system_role_journey_evidence",
    ]) {
      const row = unverifiedTables[0]!.rows.find((r) =>
        (r["驗收鍵"] ?? "").includes(key),
      );
      if (!row) {
        errors.push(`unverified_key_missing:${key}`);
        continue;
      }
      const state = row["核實狀態"] ?? "";
      if (state !== "未核實、待補") {
        errors.push(`unverified_key_bad_state:${key}`);
        fullSystemKeysUnverified = false;
      }
      const sourcesCol =
        row["已查核來源（看板、ai-task-archive.jsonl、既有 PR）"] ?? "";
      for (const requiredSource of [
        "看板",
        "ai-task-archive.jsonl",
        "既有 PR",
      ]) {
        if (!sourcesCol.includes(requiredSource)) {
          errors.push(`unverified_key_missing_source:${key}:${requiredSource}`);
        }
      }
    }
  }

  // Section 2: 134 capabilities
  const capSection = extractSection(finalAcceptanceMd, "## 2.");
  const capTables = extractTables(capSection);
  if (capTables.length !== 2) {
    errors.push(`cap_table_count:${capTables.length}`);
  } else {
    const summaryRows = capTables[0]!.rows;
    const capRows = capTables[1]!.rows;
    const counts = { pass: 0, "deferred-excluded": 0, 待驗: 0 };
    const seenCaps = new Set<string>();
    const excludedSet = new Set(
      sources.capabilities
        .filter((c) => c.狀態 === "範圍排除")
        .map((c) => c.ID),
    );

    if (capRows.length !== 134) {
      errors.push(`cap_row_count:${capRows.length}`);
    }

    for (const row of capRows) {
      const cid = row["能力 ID"] ?? "";
      if (!cid || seenCaps.has(cid)) {
        errors.push(`cap_duplicate_or_empty:${cid}`);
      }
      seenCaps.add(cid);
      const status = row["總驗收狀態"] ?? "";
      if (
        status !== "pass" &&
        status !== "deferred-excluded" &&
        status !== "待驗"
      ) {
        errors.push(`cap_invalid_status:${cid}:${status}`);
      } else {
        counts[status] += 1;
      }
      const reason = row["來源理由／待驗缺口"] ?? "";
      if (!isSubstantiveCell(reason)) {
        errors.push(`cap_empty_reason:${cid}`);
      }
      if (status === "deferred-excluded") {
        if (!excludedSet.has(cid)) {
          errors.push(`cap_unauthorized_exclusion:${cid}`);
        }
        if (
          !reason.includes("SR-SCOPE-001") &&
          !reason.includes("capabilities.json")
        ) {
          errors.push(`cap_exclusion_missing_source:${cid}`);
        }
      }
      if (excludedSet.has(cid) && status !== "deferred-excluded") {
        errors.push(`cap_excluded_wrong_status:${cid}:${status}`);
      }
      if (fullSystemKeysUnverified && status === "pass") {
        errors.push(`cap_premature_pass:${cid}`);
      }
    }

    for (const c of sources.capabilities) {
      if (!seenCaps.has(c.ID)) {
        errors.push(`cap_missing:${c.ID}`);
      }
    }

    if (counts.pass + counts["deferred-excluded"] + counts["待驗"] !== 134) {
      errors.push("cap_total_not_134");
    }

    const summaryMap = new Map(
      summaryRows.map((r) => [r["總驗收狀態"] ?? "", Number(r["筆數"])]),
    );
    if (
      summaryMap.get("pass") !== counts.pass ||
      summaryMap.get("deferred-excluded") !== counts["deferred-excluded"] ||
      summaryMap.get("待驗") !== counts["待驗"] ||
      summaryMap.get("總計") !== 134
    ) {
      errors.push("cap_summary_mismatch");
    }
  }

  // Section 3: P01-P10
  const pSection = extractSection(finalAcceptanceMd, "## 3.");
  const pTables = extractTables(pSection);
  if (pTables.length !== 1) {
    errors.push(`p_table_count:${pTables.length}`);
  } else {
    const pRows = pTables[0]!.rows;
    if (pRows.length !== 10) {
      errors.push(`p_row_count:${pRows.length}`);
    }
    for (let idx = 1; idx <= 10; idx += 1) {
      const pid = `P${String(idx).padStart(2, "0")}`;
      const row = pRows.find((r) => r["原索引"] === pid);
      if (!row) {
        errors.push(`p_missing:${pid}`);
        continue;
      }
      for (const value of Object.values(row)) {
        if (!isSubstantiveCell(value)) {
          errors.push(`p_empty_col:${pid}`);
        }
      }
      if (pid === "P02") {
        const statusCol = row["對應原任務與現況"] ?? "";
        const prCol = row["候選／合併與 PR 狀態"] ?? "";
        if (
          !statusCol.includes(
            "`DRIVER-AUTO-ACCEPT-RADIUS-IN-DISPATCH-20261209` (`done`, 1/1",
          ) ||
          !prCol.includes("f315fbe141cc543dca44b3efaf5b68dedc52a6e2")
        ) {
          errors.push("p02_archived_status_mismatch");
        }
      }
      if (pid === "P05") {
        const statusCol = row["對應原任務與現況"] ?? "";
        const prCol = row["候選／合併與 PR 狀態"] ?? "";
        if (
          !statusCol.includes("`SR-LIVE-DRIVER-001-DEV` (`done`") ||
          !statusCol.includes(
            "`DRIVER-OPS-INSTRUCTION-AND-ACTION-RECEIPTS-20261209` (`done`, 1/1",
          ) ||
          !statusCol.includes("`SR-LIVE-DRIVER-001` (`blocked`, 0/4)") ||
          !statusCol.includes(
            "`NATIVE-SIGNED-BUILD-READBACK-20261123` (`blocked`, 0/1)",
          ) ||
          !statusCol.includes("`PAX-NATIVE-STORE-20261009` (`blocked`, 0/1)") ||
          !statusCol.includes(
            "`PAX-NATIVE-PRODUCTION-CONNECTION-READBACK-20261123` (`blocked`, 0/1)",
          ) ||
          !prCol.includes("ecb0b823607dd84f787a83fad339f98d5f7a04be") ||
          !prCol.includes("4580909b4f6cdf6459e843719a3c6aa075f701d3")
        ) {
          errors.push("p05_archived_status_mismatch");
        }
      }
      if (pid === "P08") {
        const statusCol = row["對應原任務與現況"] ?? "";
        const prCol = row["候選／合併與 PR 狀態"] ?? "";
        if (
          !statusCol.includes(
            "`BUREAU-R11-EXISTING-TRIP-RECORD-SOURCE-FOLLOWTHROUGH-20261025` (`done`, 4/4",
          ) ||
          !statusCol.includes(
            "`BUREAU-R13-AGENCY-PORTAL-DEPLOY-WIRING-20261025` (`done`, 3/3",
          ) ||
          !prCol.includes("f8c4ecadffebffb98e4e7a73b8528eceaf0f4e8a") ||
          !prCol.includes("a8bf713947fdc2fb1267559f0a62bcea676824cd") ||
          /非現行[^）]*直接祖先/.test(prCol)
        ) {
          errors.push("p08_archived_status_mismatch");
        }
      }
      if (pid === "P04" || pid === "P10") {
        const conclusion = row["對帳結論與未解缺口"] ?? "";
        const statusCol = row["對應原任務與現況"] ?? "";
        const [history, ...continuations] = statusCol.split("<br>");
        if (
          !history?.includes("歷史映射未核實") ||
          !conclusion.startsWith("未解") ||
          !conclusion.includes("禁止臆造工作 ID")
        ) {
          errors.push(`p_unverified_guard_missing:${pid}`);
        }
        const taskPrefix =
          pid === "P04" ? "RETIRED-WEB-SHELLS-" : "AV-ROC-RECORDER-";
        if (
          !continuations.some((line) => line.includes(taskPrefix)) ||
          /均無現行|無可掛接之現行任務/.test(Object.values(row).join(" "))
        ) {
          errors.push(`p_continuation_missing:${pid}`);
        }
        if (pid === "P10" && !conclusion.includes("mock")) {
          errors.push("p10_mock_guard_missing");
        }
        if (pid === "P10" && !conclusion.includes("實車未驗收")) {
          errors.push("p10_real_vehicle_guard_missing");
        }
      }
    }
  }

  // Section 4: 7 specified merged/prerequisite tasks
  const spec7Section = extractSection(finalAcceptanceMd, "## 4.");
  const spec7Tables = extractTables(spec7Section);
  if (spec7Tables.length !== 1 || spec7Tables[0]!.rows.length !== 7) {
    errors.push("spec7_table_invalid");
  } else {
    for (const expected of EXPECTED_SPECIFIED_TASKS) {
      const row = spec7Tables[0]!.rows.find(
        (r) => r["任務 ID"] === expected.taskId,
      );
      if (!row) {
        errors.push(`spec7_missing:${expected.taskId}`);
        continue;
      }
      if (!(row["候選／審查／CI／合併版本"] ?? "").includes(expected.sha)) {
        errors.push(`spec7_sha_mismatch:${expected.taskId}`);
      }
      const hitCaps: string[] = [];
      const hitIssues = new Set<string>();
      for (const [cid, entry] of Object.entries(sources.coverage)) {
        if (
          entry.implementation_tasks.includes(expected.taskId) ||
          entry.verification_tasks.includes(expected.taskId)
        ) {
          hitCaps.push(cid);
          entry.source_refs.forEach((r) => hitIssues.add(r));
        }
      }
      const actualHitCaps = (row["直接命中之能力（coverage.json）"] ?? "")
        .split(/[,，\s]+/)
        .filter((x) => /^C\d{3}$/.test(x))
        .sort();
      const actualHitIssues = (row["直接命中之問題（coverage.json）"] ?? "")
        .split(/[,，\s]+/)
        .filter((x) => /^[RN]\d{2}$/.test(x))
        .sort();
      if (JSON.stringify(actualHitCaps) !== JSON.stringify(hitCaps.sort())) {
        errors.push(`spec7_cap_hit_mismatch:${expected.taskId}`);
      }
      if (
        JSON.stringify(actualHitIssues) !==
        JSON.stringify([...hitIssues].sort())
      ) {
        errors.push(`spec7_issue_hit_mismatch:${expected.taskId}`);
      }
    }
  }

  // Sections 6-10: preserve DEV-6 through DEV-9 and DEV-12 records
  for (const [heading, token, label] of [
    ["## 6.", "SR-ACCEPT-001-DEV-6", "DEV-6"],
    ["## 7.", "SR-ACCEPT-001-DEV-7", "DEV-7"],
    ["## 8.", "SR-ACCEPT-001-DEV-8", "DEV-8"],
    ["## 9.", "SR-ACCEPT-001-DEV-9", "DEV-9"],
    ["## 10.", "SR-ACCEPT-001-DEV-12", "DEV-12"],
  ] as const) {
    const sec = tryExtractSection(finalAcceptanceMd, heading);
    if (!sec || !sec.includes(token)) {
      errors.push(`missing_prior_dev_section:${label}`);
    }
  }

  // Section 5 -> Section 9 & Section 11 links
  if (
    !unverifiedSection.includes("#9-sr-accept-001-dev-9") ||
    !unverifiedSection.includes("§9") ||
    !EXPECTED_SHARED_DEV_DEPLOY_RECEIPTS.every((r) =>
      unverifiedSection.includes(r.runId),
    )
  ) {
    errors.push("unverified_section_missing_s9_link");
  }
  if (
    !unverifiedSection.includes("#11-sr-accept-001-dev-13") ||
    !unverifiedSection.includes("§11")
  ) {
    errors.push("unverified_section_missing_s11_link");
  }

  // Section 9: shared-dev deploy-dev receipts
  const s9Section = tryExtractSection(finalAcceptanceMd, "## 9.");
  if (!s9Section) {
    errors.push("shared_dev_receipts_section_missing");
  } else {
    const s91Section = tryExtractSection(s9Section, "### 9.1");
    const s9Tables = s91Section ? extractTables(s91Section) : [];
    if (s9Tables.length !== 1) {
      errors.push("shared_dev_receipts_table_invalid");
    } else {
      const rows = s9Tables[0]!.rows;
      if (rows.length !== EXPECTED_SHARED_DEV_DEPLOY_RECEIPTS.length) {
        errors.push("shared_dev_receipts_table_invalid");
      }
      const seenRunIds = new Set<string>();
      for (const row of rows) {
        const rid = (row["Run ID"] ?? "").replace(/`/g, "").trim();
        if (!rid || seenRunIds.has(rid)) {
          errors.push(`shared_dev_receipt_duplicate_or_empty:${rid}`);
        }
        seenRunIds.add(rid);
        for (const col of SHARED_DEV_REQUIRED_COLS) {
          if (!isSubstantiveCell(row[col])) {
            errors.push(`shared_dev_receipt_empty_col:${rid}:${col}`);
          }
        }
      }

      for (const expected of EXPECTED_SHARED_DEV_DEPLOY_RECEIPTS) {
        const row = rows.find(
          (r) =>
            (r["Run ID"] ?? "").replace(/`/g, "").trim() === expected.runId,
        );
        if (!row) {
          errors.push(`shared_dev_receipt_missing:${expected.runId}`);
          continue;
        }

        const headCell = row["Head SHA"] ?? "";
        if (
          !headCell.includes(expected.headSha) ||
          (expected.distinctHeadAndDeployed &&
            headCell.includes(expected.deployedShaShort))
        ) {
          errors.push(`shared_dev_receipt_head_sha_mismatch:${expected.runId}`);
        }

        const deployedCell = row["實際部署 SHA"] ?? "";
        if (
          !deployedCell.includes(expected.deployedSha) ||
          (expected.distinctHeadAndDeployed &&
            deployedCell.includes(expected.headShaShort))
        ) {
          errors.push(
            `shared_dev_receipt_deployed_sha_mismatch:${expected.runId}`,
          );
        }

        const overallCell = row["整體結論"] ?? "";
        const overallLead = stripLeadingTicks(overallCell)
          .match(/^(success|failure)\b/i)?.[1]
          ?.toLowerCase();
        if (
          overallLead !== expected.overallConclusion ||
          (expected.overallConclusion === "failure" &&
            (/整體(?:結論)?(?:為|：|:)\s*(?:success|成功|通過)/i.test(
              overallCell,
            ) ||
              /^(?:success|passed|成功|通過)/i.test(
                stripLeadingTicks(overallCell),
              )))
        ) {
          errors.push(`shared_dev_receipt_overall_mismatch:${expected.runId}`);
        }

        const deployMigCell = row["部署與 DB Migration"] ?? "";
        if (
          !expected.deployAndMigrationTokens.every((tok) =>
            deployMigCell.includes(tok),
          ) ||
          (expected.forbidMigrationSuccess &&
            /DB migration[^；;]*success/i.test(deployMigCell))
        ) {
          errors.push(
            `shared_dev_receipt_deploy_migration_mismatch:${expected.runId}`,
          );
        }

        const opLead = stripLeadingTicks(row["操作驗收 Job 結果"] ?? "")
          .match(/^(success|failure)\b/i)?.[1]
          ?.toLowerCase();
        if (opLead !== expected.operationalConclusion) {
          errors.push(
            `shared_dev_receipt_operational_mismatch:${expected.runId}`,
          );
        }

        const qeLead = stripLeadingTicks(
          row["Quote-expiry 驗收 Job 結果"] ?? "",
        )
          .match(/^(success|failure)\b/i)?.[1]
          ?.toLowerCase();
        if (qeLead !== expected.quoteExpiryConclusion) {
          errors.push(
            `shared_dev_receipt_quote_expiry_mismatch:${expected.runId}`,
          );
        }

        if (expected.artifactTokens) {
          const artifactCell = row["Artifact 涵蓋角色與案例數"] ?? "";
          if (
            !expected.artifactTokens.every((tok) => artifactCell.includes(tok))
          ) {
            errors.push(
              `shared_dev_receipt_artifact_mismatch:${expected.runId}`,
            );
          }
        }

        const checkTimeCell = row["查核時間（UTC）"] ?? "";
        if (
          !/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?Z/.test(checkTimeCell) &&
          !checkTimeCell.includes("待驗")
        ) {
          errors.push(
            `shared_dev_receipt_check_time_invalid:${expected.runId}`,
          );
        }

        const cannotSupportCell = row["不能支持的範圍"] ?? "";
        if (
          expected.runId === "51767835731" &&
          (headCell.includes("1e57a548") ||
            deployedCell.includes("1e57a548") ||
            !cannotSupportCell.includes("不得沿用 `1e57a548`") ||
            !cannotSupportCell.includes("1/16") ||
            !cannotSupportCell.includes("15/16"))
        ) {
          errors.push("shared_dev_receipt_cross_version_mix:51767835731");
        }
        if (
          !cannotSupportCell.includes("full_system_candidate_sha") ||
          !cannotSupportCell.includes("full_system_role_journey_evidence") ||
          !cannotSupportCell.includes("待驗")
        ) {
          errors.push(
            `shared_dev_receipt_parent_boundary_missing:${expected.runId}`,
          );
        }

        if (
          fullSystemKeysUnverified &&
          Object.values(row).some((cell) =>
            /full_system_(?:candidate_sha|role_journey_evidence)[^。；;]*(?:已通過|驗收通過|已核實)/.test(
              cell,
            ),
          )
        ) {
          errors.push(
            `shared_dev_receipt_premature_parent_claim:${expected.runId}`,
          );
        }
      }
    }

    const s92Section = tryExtractSection(s9Section, "### 9.2");
    if (
      !s92Section ||
      !s92Section.includes("51027807261") ||
      !s92Section.includes("51560880604") ||
      !s92Section.includes("取代")
    ) {
      errors.push("shared_dev_s92_supersede_note_missing");
    }
    if (
      !s92Section ||
      !s92Section.includes("51767835731") ||
      !s92Section.includes("a8a8440a") ||
      !s92Section.includes("不得沿用")
    ) {
      errors.push("shared_dev_s92_dev13_note_missing");
    }
  }

  // Section 10: SR-ACCEPT-001-DEV-12 1e57a548 same-version reconciliation & failures
  const s10Section = tryExtractSection(finalAcceptanceMd, "## 10.");
  if (!s10Section || !s10Section.includes("SR-ACCEPT-001-DEV-12")) {
    errors.push("dev12_section_missing");
  } else {
    for (const [token, code] of [
      ["5bf6597f95551912fa7dda39ee84b983aa641920", "dev12_missing_dev11_sha"],
      ["#4447", "dev12_missing_pr4447"],
      [
        "shared-dev-release-workflow-repair-20261123.md",
        "dev12_missing_evidence_doc",
      ],
      ["role-journey-evidence-reconciliation.ts", "dev12_missing_recon_tool"],
      ["17760625833", "dev12_missing_recon_artifact"],
      ["1e57a54869ea6a17f5418d46a9ce986a2087b65e", "dev12_missing_target_sha"],
      ["Travel", "dev12_missing_travel_gap"],
      ["機場雙向", "dev12_missing_airport_gap"],
      ["跨月客訴", "dev12_missing_cross_month_gap"],
      ["目前沒有專責卡", "dev12_missing_no_dedicated_card"],
    ] as const) {
      if (!s10Section.includes(token)) {
        errors.push(code);
      }
    }
    if (
      !s10Section.includes("不得以部署全綠抵銷") &&
      !s10Section.includes("不以部署全綠抵銷")
    ) {
      errors.push("dev12_missing_non_offset_statement");
    }

    const s102Section = tryExtractSection(s10Section, "### 10.2");
    if (!s102Section) {
      errors.push("dev12_s102_missing");
    } else {
      const s102Lines = s102Section.split(/\r?\n/);
      const exitCodeLine = s102Lines.find((l) =>
        /^\s*-\s*\*\*退出碼\*\*：/.test(l),
      );
      if (
        !exitCodeLine ||
        !/^\s*-\s*\*\*退出碼\*\*：`0`\s*$/.test(exitCodeLine)
      ) {
        errors.push("dev12_s102_exit_code_mismatch");
      }

      const verdictLine = s102Lines.find((l) =>
        /^\s*-\s*\*\*判定（`verdict`）\*\*：/.test(l),
      );
      if (
        !verdictLine ||
        !/^\s*-\s*\*\*判定（`verdict`）\*\*：`passed`\s*$/.test(verdictLine)
      ) {
        errors.push("dev12_s102_verdict_mismatch");
      }

      const problemsLine = s102Lines.find((l) =>
        /^\s*-\s*\*\*問題／原因碼（`problems`）\*\*：/.test(l),
      );
      if (
        !problemsLine ||
        !/^\s*-\s*\*\*問題／原因碼（`problems`）\*\*：`\[\]`\s*$/.test(
          problemsLine,
        )
      ) {
        errors.push("dev12_s102_problems_mismatch");
      }

      const testCountsLine = s102Lines.find((l) =>
        /^\s*-\s*\*\*`counts\.tests`\*\*：/.test(l),
      );
      if (
        !testCountsLine ||
        ![
          "`declared=17`",
          "`executed=17`",
          "`passed=17`",
          "`failed=0`",
          "`skipped=0`",
          "`missing=0`",
        ].every((tok) => testCountsLine.includes(tok))
      ) {
        errors.push("dev12_s102_test_counts_mismatch");
      }

      const checkCountsLine = s102Lines.find((l) =>
        /^\s*-\s*\*\*`counts\.checks`\*\*：/.test(l),
      );
      if (
        !checkCountsLine ||
        ![
          "`declared=94`",
          "`executed=94`",
          "`passed=94`",
          "`failed=0`",
          "`skipped=0`",
          "`missing=0`",
        ].every((tok) => checkCountsLine.includes(tok))
      ) {
        errors.push("dev12_s102_check_counts_mismatch");
      }

      const parentAcceptanceLine = s102Lines.find((l) =>
        /^\s*-\s*\*\*`parentAcceptance`\*\*：/.test(l),
      );
      if (
        !parentAcceptanceLine ||
        ![
          '`full_system_role_journey_evidence: "not-concluded"`',
          '`full_system_candidate_sha: "not-concluded"`',
        ].every((tok) => parentAcceptanceLine.includes(tok))
      ) {
        errors.push("dev12_s102_parent_acceptance_mismatch");
      }
    }

    const s103Section = tryExtractSection(s10Section, "### 10.3");
    if (!s103Section) {
      errors.push("dev12_s103_missing");
    } else {
      const s103Tables = extractTables(s103Section);
      const table = s103Tables[0];
      if (s103Tables.length !== 1 || !table || table.rows.length !== 3) {
        errors.push("dev12_s103_table_invalid");
      } else {
        const expectedFailures = [
          {
            runId: "51641455383",
            jobId: "159624911760",
            artifactId: "17789713518",
          },
          {
            runId: "51659619007",
            jobId: "159685377430",
            artifactId: "17798387426",
          },
          {
            runId: "51691883768",
            jobId: "159792053316",
            artifactId: "17811174601",
          },
        ] as const;

        for (const expected of expectedFailures) {
          const row = table.rows.find(
            (r) =>
              (r["Run ID"] ?? "").replace(/`/g, "").trim() === expected.runId,
          );
          if (!row) {
            errors.push(`dev12_missing_failure_${expected.runId}`);
            continue;
          }
          const conclusionCell = row["結論"] ?? "";
          const conclusionLead = stripLeadingTicks(conclusionCell)
            .match(/^(success|failure)\b/i)?.[1]
            ?.toLowerCase();
          if (
            conclusionLead !== "failure" ||
            /\bsuccess\b|成功|通過/i.test(conclusionCell)
          ) {
            errors.push(`dev12_s103_conclusion_mismatch:${expected.runId}`);
          }
          if (!(row["工作流／Job"] ?? "").includes(expected.jobId)) {
            errors.push(`dev12_s103_job_mismatch:${expected.runId}`);
          }
          if (!(row["成品 ID"] ?? "").includes(expected.artifactId)) {
            errors.push(`dev12_s103_artifact_mismatch:${expected.runId}`);
          }
          if (expected.runId === "51659619007") {
            const summaryCell = row["摘要與分離說明"] ?? "";
            if (!summaryCell.includes("159685377428")) {
              errors.push("dev12_missing_separate_job_159685377428");
            } else if (
              !summaryCell.includes("17800133084") ||
              !/159685377428[^。；;]*`?success`?/.test(summaryCell)
            ) {
              errors.push("dev12_s103_separate_job_mismatch:159685377428");
            }
          }
        }
      }
    }
  }

  // Section 11: SR-ACCEPT-001-DEV-13 a8a8440a, G1-G8, telephony & doc boundaries
  const s11Section = tryExtractSection(finalAcceptanceMd, "## 11.");
  if (!s11Section || !s11Section.includes("SR-ACCEPT-001-DEV-13")) {
    errors.push("dev13_section_missing");
  } else {
    for (const [token, code] of [
      ["2b2be54cec81599278d786dccad15236f6c75c42", "dev13_missing_base_sha"],
      ["fc3cc58ca998e87ec1480bcaf27d300e439b7546", "dev13_missing_dev12_sha"],
      [
        "faedba87afd4145d7d1e3f2960839cbc9be95929",
        "dev13_missing_source_faedba87",
      ],
      [
        "5aa3009506ccc9191984a34dd0aea4b3f2de5449",
        "dev13_missing_source_5aa30095",
      ],
      [
        "e7b3ece6f3f72056b97247c319122f5852dd302a",
        "dev13_missing_source_e7b3ece6",
      ],
    ] as const) {
      if (!s11Section.includes(token)) {
        errors.push(code);
      }
    }

    // §11.1 version-isolated receipt table
    const s111Section = tryExtractSection(s11Section, "### 11.1");
    const s111Tables = s111Section ? extractTables(s111Section) : [];
    const s111Table = s111Tables[0];
    if (s111Tables.length !== 1 || !s111Table || s111Table.rows.length !== 10) {
      errors.push("dev13_s111_table_invalid");
    } else {
      const expectedRuns = [
        {
          runId: "51767835731",
          deployedSha: "a8a8440a",
          toolSha: "a8a8440a",
          tokens: ["22/22", "success"],
          conclusionLead: "success",
        },
        {
          runId: "51846716282",
          deployedSha: "a8a8440a",
          toolSha: "027bca00",
          tokens: ["17872464785", "13/13"],
          conclusionLead: "success",
        },
        {
          runId: "51846612545",
          deployedSha: "a8a8440a",
          toolSha: "992b9b92",
          tokens: ["17872881058", "44 步", "模擬驗證器"],
          conclusionLead: "success",
        },
        {
          runId: "51835851409",
          deployedSha: "a8a8440a",
          toolSha: "54424d44",
          tokens: ["17868842219", "91/38/0", "11/4/0", "pending", "fa775c52"],
          conclusionLead: "pending",
          forbidTokens: ["225e9f77"],
        },
        {
          runId: "51843935205",
          deployedSha: "a8a8440a",
          toolSha: "54424d44",
          tokens: ["17872341463", "PREREQUISITE_MISSING", "0/4/0/0"],
          conclusionLead: "failure",
        },
        {
          runId: "51819101783",
          deployedSha: "a8a8440a",
          toolSha: "2d4e8bba",
          tokens: ["17861914466", "待原卡判定"],
          conclusionLead: "pending",
        },
        {
          runId: "51868383202",
          deployedSha: "a8a8440a",
          toolSha: "160359359747",
          tokens: ["17880554310", "160359359747"],
          conclusionLead: "failure",
        },
        {
          runId: "51870902718",
          deployedSha: "a8a8440a",
          toolSha: "5aa30095",
          tokens: [
            "160367633762",
            "17881612885",
            "380",
            "5",
            "official_acceptance_satisfied: false",
          ],
          conclusionLead: "success",
        },
        {
          runId: "51871442058",
          deployedSha: "a8a8440a",
          toolSha: "5aa30095",
          tokens: ["160369363015", "17881319904", "0 筆", "0/5"],
          conclusionLead: "failure",
        },
        {
          runId: "51738461453",
          deployedSha: "4000daf4e8f929e4c5f8d60692b33dc19a3eaed5",
          toolSha: "4000daf4",
          tokens: ["17831034989", "ari_loopback", "隔離 Job"],
          conclusionLead: "simulation",
          forbidDeployedTokens: ["a8a8440a", "b07cbe24", "1e57a548"],
        },
      ] as const;

      for (const expected of expectedRuns) {
        const row = s111Table.rows.find(
          (r) =>
            (r["Run ID"] ?? "").replace(/`/g, "").trim() === expected.runId,
        );
        if (!row) {
          errors.push(`dev13_s111_missing_run:${expected.runId}`);
          continue;
        }
        const deployedCell = row["受測／部署 SHA"] ?? "";
        const toolCell = row["工具 SHA／Job"] ?? "";
        const resultCell = row["結論"] ?? "";
        const detailCell = row["成品／實測分母與界線"] ?? "";
        const rowAll = Object.values(row).join(" ");

        if (expected.runId === "51738461453") {
          if (
            !deployedCell.includes(expected.deployedSha) ||
            ("forbidDeployedTokens" in expected &&
              expected.forbidDeployedTokens.some((tok) =>
                deployedCell.includes(tok),
              ))
          ) {
            errors.push("dev13_cross_version_mix:51738461453");
          }
        } else {
          if (
            !deployedCell.includes(expected.deployedSha) ||
            deployedCell.includes("1e57a548")
          ) {
            errors.push(`dev13_cross_version_mix:${expected.runId}`);
          }
          if (
            "forbidTokens" in expected &&
            expected.forbidTokens.some((tok) => rowAll.includes(tok))
          ) {
            errors.push(`dev13_cross_version_mix:${expected.runId}`);
          }
        }

        if (!toolCell.includes(expected.toolSha)) {
          errors.push(`dev13_s111_tool_mismatch:${expected.runId}`);
        }
        const lead = stripLeadingTicks(resultCell)
          .match(/^(success|failure|pending|simulation)\b/i)?.[1]
          ?.toLowerCase();
        if (lead !== expected.conclusionLead) {
          errors.push(`dev13_s111_conclusion_mismatch:${expected.runId}`);
        }
        if (
          !expected.tokens.every(
            (tok) => detailCell.includes(tok) || rowAll.includes(tok),
          )
        ) {
          errors.push(`dev13_s111_detail_mismatch:${expected.runId}`);
        }
      }
    }

    // §11.2 a8a8440a role-journey-evidence-reconciliation.ts results
    const s112Section = tryExtractSection(s11Section, "### 11.2");
    if (!s112Section) {
      errors.push("dev13_s112_missing");
    } else {
      const s112Lines = s112Section.split(/\r?\n/);
      const findLine = (labelRe: RegExp) =>
        s112Lines.find((l) => labelRe.test(l));

      const shaLine = findLine(/^\s*-\s*\*\*目標版本（`expectedSha`）\*\*：/);
      if (
        !shaLine ||
        !shaLine.includes("`a8a8440a91ed3a017dd55e4f47660e9f7bf948ef`") ||
        shaLine.includes("1e57a548")
      ) {
        errors.push("dev13_s112_cross_version_sha");
      }

      const artifactLine = findLine(/^\s*-\s*\*\*核對附件\*\*：/);
      if (
        !artifactLine ||
        !artifactLine.includes("`17847324032`") ||
        artifactLine.includes("17760625833")
      ) {
        errors.push("dev13_s112_cross_version_artifact");
      }

      const exitCodeLine = findLine(/^\s*-\s*\*\*退出碼\*\*：/);
      if (
        !exitCodeLine ||
        !/^\s*-\s*\*\*退出碼\*\*：`0`\s*$/.test(exitCodeLine)
      ) {
        errors.push("dev13_s112_exit_code_mismatch");
      }

      const verdictLine = findLine(/^\s*-\s*\*\*判定（`verdict`）\*\*：/);
      if (
        !verdictLine ||
        !/^\s*-\s*\*\*判定（`verdict`）\*\*：`passed`\s*$/.test(verdictLine)
      ) {
        errors.push("dev13_s112_verdict_mismatch");
      }

      const problemsLine = findLine(
        /^\s*-\s*\*\*問題／原因碼（`problems`）\*\*：/,
      );
      if (
        !problemsLine ||
        !/^\s*-\s*\*\*問題／原因碼（`problems`）\*\*：`\[\]`\s*$/.test(
          problemsLine,
        )
      ) {
        errors.push("dev13_s112_problems_mismatch");
      }

      const testCountsLine = findLine(/^\s*-\s*\*\*`counts\.tests`\*\*：/);
      if (
        !testCountsLine ||
        ![
          "`declared=17`",
          "`executed=17`",
          "`passed=17`",
          "`failed=0`",
          "`skipped=0`",
          "`missing=0`",
        ].every((tok) => testCountsLine.includes(tok))
      ) {
        errors.push("dev13_s112_test_counts_mismatch");
      }

      const checkCountsLine = findLine(/^\s*-\s*\*\*`counts\.checks`\*\*：/);
      if (
        !checkCountsLine ||
        ![
          "`declared=94`",
          "`executed=94`",
          "`passed=94`",
          "`failed=0`",
          "`skipped=0`",
          "`missing=0`",
        ].every((tok) => checkCountsLine.includes(tok))
      ) {
        errors.push("dev13_s112_check_counts_mismatch");
      }

      const parentAcceptanceLine = findLine(
        /^\s*-\s*\*\*`parentAcceptance`\*\*：/,
      );
      if (
        !parentAcceptanceLine ||
        ![
          '`full_system_role_journey_evidence: "not-concluded"`',
          '`full_system_candidate_sha: "not-concluded"`',
        ].every((tok) => parentAcceptanceLine.includes(tok))
      ) {
        errors.push("dev13_s112_parent_acceptance_mismatch");
      }
    }

    // §11.3 Both G1-G8 tables (16 rows: 1/16 passed, 15/16 pending)
    const s113Section = tryExtractSection(s11Section, "### 11.3");
    if (!s113Section) {
      errors.push("dev13_s113_missing");
    } else {
      for (const tok of [
        "1/16 通過",
        "15/16 待驗",
        "1/8 通過, 7/8 待驗",
        "0/8 通過, 8/8 待驗",
      ]) {
        if (!s113Section.includes(tok)) {
          errors.push(`dev13_s113_summary_mismatch:${tok}`);
        }
      }
      const s113Tables = extractTables(s113Section);
      if (s113Tables.length !== 2) {
        errors.push("dev13_s113_table_count_invalid");
      } else {
        const set1 = s113Tables[0]!;
        const set2 = s113Tables[1]!;
        if (set1.rows.length !== 8 || set2.rows.length !== 8) {
          errors.push("dev13_s113_row_count_invalid");
        } else {
          const checkGateTable = (
            table: MarkdownTable,
            setName: "set1" | "set2",
            expectedPassed: ReadonlySet<string>,
            requiredRowTokens: Record<string, readonly string[]>,
            forbiddenRowTokens: Record<string, readonly string[]> = {},
          ) => {
            for (let idx = 1; idx <= 8; idx += 1) {
              const gate = `G${idx}`;
              const row = table.rows.find(
                (r) =>
                  (r["Gate"] ?? r["Gap"] ?? "").replace(/`/g, "").trim() ===
                  gate,
              );
              if (!row) {
                errors.push(`dev13_g1_g8_missing:${setName}:${gate}`);
                continue;
              }
              const verCell = (row["判定"] ?? "").replace(/\*+/g, "").trim();
              const expectedVerdict = expectedPassed.has(gate)
                ? "通過"
                : "待驗";
              if (verCell !== expectedVerdict) {
                errors.push(`dev13_g1_g8_verdict_mismatch:${setName}:${gate}`);
              }
              const deployedCol = row["部署版本"] ?? "";
              if (
                !deployedCol.includes("a8a8440a") ||
                deployedCol.includes("1e57a548")
              ) {
                errors.push(`dev13_g1_g8_cross_version:${setName}:${gate}`);
              }
              const rowText = Object.values(row).join(" ");
              for (const tok of requiredRowTokens[gate] ?? []) {
                if (!rowText.includes(tok)) {
                  errors.push(
                    `dev13_g1_g8_token_missing:${setName}:${gate}:${tok}`,
                  );
                }
              }
              for (const tok of forbiddenRowTokens[gate] ?? []) {
                if (rowText.includes(tok)) {
                  errors.push(`dev13_g1_g8_cross_version:${setName}:${gate}`);
                }
              }
            }
          };

          checkGateTable(set1, "set1", new Set(["G6"]), {
            G2: ["51871442058"],
            G3: ["51868383202"],
            G4: ["11/4/0/0"],
            G5: ["0/0/0/0"],
            G8: ["0/4/0/0", "51843935205"],
          });
          checkGateTable(
            set2,
            "set2",
            new Set(),
            {
              G1: ["0/9/0/0"],
              G2: ["fa775c52"],
              G6: ["91/38/0/0", "11/4/0/0"],
              G8: ["0/4/0/0", "PREREQUISITE_MISSING"],
            },
            {
              G2: ["225e9f77"],
            },
          );
        }
      }
    }

    // §11.4 UV-EXEC-028-DEV-10 telephony isolation boundary
    const s114Section = tryExtractSection(s11Section, "### 11.4");
    if (!s114Section) {
      errors.push("dev13_s114_missing");
    } else {
      for (const tok of [
        "4000daf4e8f929e4c5f8d60692b33dc19a3eaed5",
        "b07cbe2477073672ad583184bd4271cbcc0de642",
        "ari_loopback",
        "test_harness_capture",
        "asterisk_evidence: false",
        "六個未完成驗收鍵全部不登錄",
      ]) {
        if (!s114Section.includes(tok)) {
          errors.push(`dev13_s114_token_missing:${tok}`);
        }
      }
      if (
        /51738461453[^。\n]*(?:等同於|實測|證明)\s*`?(?:b07cbe24|a8a8440a)/.test(
          s114Section,
        )
      ) {
        errors.push("dev13_telephony_version_mismatch");
      }
      const s114Tables = extractTables(s114Section);
      const telTable = s114Tables[0];
      if (s114Tables.length !== 1 || !telTable || telTable.rows.length !== 6) {
        errors.push("dev13_s114_table_invalid");
      } else {
        const expectedTelKeys = [
          ["test_telephony_authorization", "不足"],
          ["sandbox_dispatch_isolation_evidence", "部分足夠"],
          ["live_bidirectional_recording_evidence", "不足"],
          ["live_barge_in_dtmf_transfer_evidence", "不足"],
          ["per_language_holdout_results", "不足"],
          ["n_and_1_5n_load_results", "不足"],
        ] as const;

        for (const [key, expectedStart] of expectedTelKeys) {
          const row = telTable.rows.find(
            (r) => (r["驗收鍵"] ?? "").replace(/`/g, "").trim() === key,
          );
          if (!row) {
            errors.push(`dev13_telephony_key_missing:${key}`);
            continue;
          }
          const conclusion = (row["結論"] ?? "").replace(/\*+/g, "").trim();
          if (expectedStart === "部分足夠") {
            if (
              !conclusion.startsWith("部分足夠") ||
              !conclusion.includes("未登錄") ||
              /^(?:足夠|通過|實測通過|已登錄|passed)/i.test(conclusion) ||
              /(?:^|[^不未無])已登錄/.test(conclusion)
            ) {
              errors.push(`dev13_telephony_sim_misclassified:${key}`);
            }
          } else {
            if (
              !conclusion.startsWith("不足") ||
              /(?:^|[^不未無])(?:通過|實測通過|已登錄|足夠)|passed/i.test(
                conclusion,
              )
            ) {
              errors.push(`dev13_telephony_sim_misclassified:${key}`);
            }
          }
        }
      }
    }

    // §11.5 SR-LIVE-DOC-001-DEV-8 document acceptance boundary
    const s115Section = tryExtractSection(s11Section, "### 11.5");
    if (!s115Section) {
      errors.push("dev13_s115_missing");
    } else {
      if (
        !s115Section.includes("51760018513") ||
        !s115Section.includes("不得補") ||
        !s115Section.includes("1e57a548")
      ) {
        errors.push("dev13_doc_cross_version_reuse");
      }
      if (
        !s115Section.includes("billing.phase1_tenant_invoices") ||
        !s115Section.includes("billing.tenant_invoices")
      ) {
        errors.push("dev13_doc_root_cause_missing");
      }
      const s115Tables = extractTables(s115Section);
      const runTable = s115Tables[0];
      const keyTable = s115Tables[1];
      if (
        s115Tables.length !== 2 ||
        !runTable ||
        runTable.rows.length !== 2 ||
        !keyTable ||
        keyTable.rows.length !== 4
      ) {
        errors.push("dev13_s115_table_invalid");
      } else {
        const bankRow = runTable.rows.find(
          (r) => (r["Run ID"] ?? "").replace(/`/g, "").trim() === "51870902718",
        );
        if (!bankRow) {
          errors.push("dev13_doc_missing_run:51870902718");
        } else {
          const bankText = Object.values(bankRow).join(" ");
          if (
            !bankText.includes("380") ||
            !bankText.includes("5") ||
            !bankText.includes("略過") ||
            !bankText.includes("official_acceptance_satisfied: false") ||
            bankText.includes("official_acceptance_satisfied: true") ||
            /正式驗收通過|formal\s*acceptance\s*passed/i.test(bankText)
          ) {
            errors.push("dev13_doc_skipped_cases_misclassified:51870902718");
          }
        }

        const liveRow = runTable.rows.find(
          (r) => (r["Run ID"] ?? "").replace(/`/g, "").trim() === "51871442058",
        );
        if (!liveRow) {
          errors.push("dev13_doc_missing_run:51871442058");
        } else {
          const liveConclusion = stripLeadingTicks(liveRow["整體結論"] ?? "")
            .match(/^(success|failure)\b/i)?.[1]
            ?.toLowerCase();
          const liveText = Object.values(liveRow).join(" ");
          if (liveConclusion !== "failure" || !liveText.includes("0 筆")) {
            errors.push("dev13_doc_zero_invoice_misclassified:51871442058");
          }
          if (
            !liveText.includes("0/5") ||
            !liveText.includes("未執行") ||
            /[1-5]\/5\s*(?:通過|過|passed)/i.test(liveText)
          ) {
            errors.push("dev13_doc_skipped_cases_misclassified:51871442058");
          }
        }

        for (const key of [
          "authorized_storage_and_signer",
          "role_scoped_artifact_download",
          "independent_signature_verification",
          "live_candidate_sha",
        ] as const) {
          const row = keyTable.rows.find(
            (r) => (r["原卡驗收鍵"] ?? "").replace(/`/g, "").trim() === key,
          );
          if (!row) {
            errors.push(`dev13_doc_key_missing:${key}`);
            continue;
          }
          const state = (row["狀態"] ?? "").replace(/\*+/g, "").trim();
          if (
            state !== "未登錄（待驗）" ||
            /已通過|已登錄|正式通過|passed/i.test(state)
          ) {
            errors.push(`dev13_doc_key_premature_pass:${key}`);
          }
        }
      }
    }

    // §11.6 Parent SR-ACCEPT-001 12 unfinished dependencies
    const s116Section = tryExtractSection(s11Section, "### 11.6");
    const s116Tables = s116Section ? extractTables(s116Section) : [];
    const depTable = s116Tables[0];
    if (
      s116Tables.length !== 1 ||
      !depTable ||
      depTable.rows.length !== PARENT_UNFINISHED_DEPENDENCIES.length
    ) {
      errors.push("dev13_s116_table_invalid");
    } else {
      for (const depId of PARENT_UNFINISHED_DEPENDENCIES) {
        const row = depTable.rows.find(
          (r) => (r["相依任務 ID"] ?? "").replace(/`/g, "").trim() === depId,
        );
        if (!row) {
          errors.push(`dev13_parent_unfinished_dep_mismatch:${depId}`);
          continue;
        }
        const statusCell = (row["看板狀態"] ?? "").replace(/`/g, "").trim();
        if (statusCell !== "blocked" && statusCell !== "acceptance") {
          errors.push(`dev13_parent_unfinished_dep_mismatch:${depId}`);
        }
      }
    }
  }

  return errors;
}

function loadCanonicalInputs() {
  const readJson = <T>(relPath: string): T =>
    JSON.parse(fs.readFileSync(path.join(UAT_DIR, relPath), "utf8")) as T;
  return {
    srAcceptMd: fs.readFileSync(path.join(UAT_DIR, "SR-ACCEPT-001.md"), "utf8"),
    finalAcceptanceMd: fs.readFileSync(
      path.join(UAT_DIR, "final-acceptance.md"),
      "utf8",
    ),
    findings: readJson<IssueRow[]>("source/findings.json"),
    newGaps: readJson<IssueRow[]>("source/new-gaps.json"),
    capabilities: readJson<CapabilityRow[]>("source/capabilities.json"),
    coverage: readJson<CoverageMap>("coverage.json"),
  };
}

describe("SR-ACCEPT-001-DEV-6 offline final-acceptance reconciliation", () => {
  it("preserves SR-ACCEPT-001.md 107 prerequisites, 44-issue mapping, and DEV-6 handback record", () => {
    const { srAcceptMd, coverage, findings, newGaps } = loadCanonicalInputs();

    const activeSection = extractSection(srAcceptMd, "## 尚待核實的前置");
    const activeTables = extractTables(activeSection);
    expect(activeTables.length).toBeGreaterThanOrEqual(2);
    expect(activeTables[0]!.rows).toHaveLength(15);
    expect(activeTables[1]!.rows).toHaveLength(7);

    const archiveSection = extractSection(srAcceptMd, "## 歸檔前置的版本核對");
    const archiveTables = extractTables(archiveSection);
    expect(archiveTables.length).toBeGreaterThanOrEqual(2);
    expect(archiveTables[0]!.rows).toHaveLength(88);
    expect(archiveTables[1]!.rows).toHaveLength(4);
    expect(15 + 88 + 4).toBe(107);

    const mappingSection = extractSection(srAcceptMd, "## 44 項問題對應的能力");
    const mappingTables = extractTables(mappingSection);
    expect(mappingTables[0]!.rows).toHaveLength(44);
    const expectedIds = [...findings, ...newGaps].map(
      (x) => x.編號 ?? x.ID ?? "",
    );
    expect(mappingTables[0]!.rows.map((r) => r["問題"])).toEqual(expectedIds);
    for (const row of mappingTables[0]!.rows) {
      const iid = row["問題"] ?? "";
      const mappedCaps = (row["能力 ID"] ?? "")
        .split(/[,，\s]+/)
        .filter((x) => /^C\d{3}$/.test(x))
        .sort();
      const expectedCaps = Object.entries(coverage)
        .filter(([, entry]) => entry.source_refs.includes(iid))
        .map(([cid]) => cid)
        .sort();
      expect(mappedCaps).toEqual(expectedCaps);
    }

    expect(srAcceptMd).toContain("SR-ACCEPT-001-DEV 前置版");
    expect(srAcceptMd).toContain("SR-ACCEPT-001-DEV-6 比對與接回紀錄");
    expect(srAcceptMd).toContain("a9fe501a14bc84e17fd06f0c7728892095e9c16d");
    expect(srAcceptMd).toContain("e2dd20654caaec53fc2a282738672a0ef6aade13");
    expect(srAcceptMd).toContain("eb22694eab4892f529301f83df3aca917da50f55");
  });

  it("validates final-acceptance.md across 44 issues, 134 capabilities, P01-P10, 7 specified tasks, and unverified keys", () => {
    const { finalAcceptanceMd, findings, newGaps, capabilities, coverage } =
      loadCanonicalInputs();

    const errors = validateFinalAcceptanceDocument(finalAcceptanceMd, {
      findings,
      newGaps,
      capabilities,
      coverage,
    });
    expect(errors).toEqual([]);
  });

  it("rejects empty or placeholder cells in any of the 44-issue evidence columns", () => {
    const { finalAcceptanceMd, findings, newGaps, capabilities, coverage } =
      loadCanonicalInputs();

    const mutated = finalAcceptanceMd.replace(
      /^(\| R02 \|[^|]*\|[^|]*\|[^|]*\|[^|]*\|)[^|]*(\|.*)$/m,
      "$1 — $2",
    );
    expect(mutated).not.toBe(finalAcceptanceMd);
    const errors = validateFinalAcceptanceDocument(mutated, {
      findings,
      newGaps,
      capabilities,
      coverage,
    });
    expect(errors).toContain("issue_empty_col:R02:CI run");
  });

  it("rejects 134-capability sum mismatch, unauthorized exclusions, and premature pass claims", () => {
    const { finalAcceptanceMd, findings, newGaps, capabilities, coverage } =
      loadCanonicalInputs();

    const wrongStatus = finalAcceptanceMd.replace(
      /(\| C001 \|[^\n]*\| )待驗( \| )/,
      "$1pass$2",
    );
    const passErrors = validateFinalAcceptanceDocument(wrongStatus, {
      findings,
      newGaps,
      capabilities,
      coverage,
    });
    expect(passErrors).toContain("cap_premature_pass:C001");
    expect(passErrors).toContain("cap_summary_mismatch");

    const badExclusion = finalAcceptanceMd.replace(
      /(\| C001 \|[^\n]*\| )待驗( \| )/,
      "$1deferred-excluded$2",
    );
    const exclErrors = validateFinalAcceptanceDocument(badExclusion, {
      findings,
      newGaps,
      capabilities,
      coverage,
    });
    expect(exclErrors).toContain("cap_unauthorized_exclusion:C001");
  });

  it.each(["P04", "P10"])(
    "keeps %s history unresolved alongside current work",
    (id) => {
      const sources = loadCanonicalInputs();
      const row = new RegExp(`^\\| ${id} \\|.*$`, "m");
      const mutated = sources.finalAcceptanceMd.replace(row, (line) =>
        line.replace("歷史映射未核實", "歷史映射已核實"),
      );
      expect(validateFinalAcceptanceDocument(mutated, sources)).toContain(
        `p_unverified_guard_missing:${id}`,
      );
    },
  );

  it.each(["full_system_candidate_sha", "full_system_role_journey_evidence"])(
    "requires checked sources and pending status for %s",
    (key) => {
      const sources = loadCanonicalInputs();
      const row = new RegExp("^\\| `" + key + "` \\|.*$", "m");
      const mutate = (from: string, to: string) =>
        sources.finalAcceptanceMd.replace(row, (line) =>
          line.replace(from, to),
        );
      expect(
        validateFinalAcceptanceDocument(
          mutate("ai-task-archive.jsonl", "local-note-only"),
          sources,
        ),
      ).toContain(`unverified_key_missing_source:${key}:ai-task-archive.jsonl`);
      expect(
        validateFinalAcceptanceDocument(
          mutate("未核實、待補", "驗收通過"),
          sources,
        ),
      ).toContain(`unverified_key_bad_state:${key}`);
    },
  );
});

describe("SR-ACCEPT-001-DEV-9 shared-dev deploy-dev receipt reconciliation", () => {
  const mutateReceiptRow = (
    md: string,
    runId: string,
    transform: (cells: string[]) => string[],
  ): string => {
    const rowRe = new RegExp(`^\\| \`?${runId}\`? \\|.*$`, "m");
    const mutated = md.replace(rowRe, (line) => {
      const cells = splitTableLine(line);
      return `| ${transform(cells).join(" | ")} |`;
    });
    expect(mutated).not.toBe(md);
    return mutated;
  };

  it("validates §9 three deploy-dev receipts, §5 link, DEV-6..DEV-8 sections, and 44/134 counts", () => {
    const sources = loadCanonicalInputs();
    expect(
      validateFinalAcceptanceDocument(sources.finalAcceptanceMd, sources),
    ).toEqual([]);
  });

  it("rejects flipping 49451297242 overall or operational job failure to success", () => {
    const sources = loadCanonicalInputs();
    const overallFlip = mutateReceiptRow(
      sources.finalAcceptanceMd,
      "49451297242",
      (cells) => {
        const next = [...cells];
        next[3] = (next[3] ?? "").replace("failure", "success");
        return next;
      },
    );
    expect(validateFinalAcceptanceDocument(overallFlip, sources)).toContain(
      "shared_dev_receipt_overall_mismatch:49451297242",
    );

    const opFlip = mutateReceiptRow(
      sources.finalAcceptanceMd,
      "49451297242",
      (cells) => {
        const next = [...cells];
        next[5] = (next[5] ?? "").replace("failure", "success");
        return next;
      },
    );
    expect(validateFinalAcceptanceDocument(opFlip, sources)).toContain(
      "shared_dev_receipt_operational_mismatch:49451297242",
    );
  });

  it("rejects flipping 50778152332 overall or quote-expiry failure to success", () => {
    const sources = loadCanonicalInputs();
    const overallFlip = mutateReceiptRow(
      sources.finalAcceptanceMd,
      "50778152332",
      (cells) => {
        const next = [...cells];
        next[3] = (next[3] ?? "").replace("failure", "success");
        return next;
      },
    );
    expect(validateFinalAcceptanceDocument(overallFlip, sources)).toContain(
      "shared_dev_receipt_overall_mismatch:50778152332",
    );

    const qeFlip = mutateReceiptRow(
      sources.finalAcceptanceMd,
      "50778152332",
      (cells) => {
        const next = [...cells];
        next[6] = (next[6] ?? "").replace("failure", "success");
        return next;
      },
    );
    expect(validateFinalAcceptanceDocument(qeFlip, sources)).toContain(
      "shared_dev_receipt_quote_expiry_mismatch:50778152332",
    );
  });

  it("rejects marking 50708287957 skipped DB migration as success", () => {
    const sources = loadCanonicalInputs();
    const migFlip = mutateReceiptRow(
      sources.finalAcceptanceMd,
      "50708287957",
      (cells) => {
        const next = [...cells];
        next[4] = (next[4] ?? "").replace("skipped", "success");
        return next;
      },
    );
    expect(validateFinalAcceptanceDocument(migFlip, sources)).toContain(
      "shared_dev_receipt_deploy_migration_mismatch:50708287957",
    );
  });

  it("rejects collapsing 49451297242 deployed SHA to head SHA or swapping other run head SHAs", () => {
    const sources = loadCanonicalInputs();
    const collapsed = mutateReceiptRow(
      sources.finalAcceptanceMd,
      "49451297242",
      (cells) => {
        const next = [...cells];
        next[2] = "`e7c5cccddeb0ab35f5c6de1bb2618ab4d6700b4d`（`e7c5cccd`）";
        return next;
      },
    );
    expect(validateFinalAcceptanceDocument(collapsed, sources)).toContain(
      "shared_dev_receipt_deployed_sha_mismatch:49451297242",
    );

    for (const [runId, wrongSha] of [
      ["50708287957", "bdc5955a34c36902631ab49f0a3843e17495b085"],
      ["50778152332", "06dfb32bc7bb8697c1198f05a2c0b4bf26706f8d"],
    ] as const) {
      const swapped = mutateReceiptRow(
        sources.finalAcceptanceMd,
        runId,
        (cells) => {
          const next = [...cells];
          next[1] = `\`${wrongSha}\``;
          return next;
        },
      );
      expect(validateFinalAcceptanceDocument(swapped, sources)).toContain(
        `shared_dev_receipt_head_sha_mismatch:${runId}`,
      );
    }
  });

  it.each(["full_system_candidate_sha", "full_system_role_journey_evidence"])(
    "rejects flipping parent acceptance key %s to 已通過",
    (key) => {
      const sources = loadCanonicalInputs();
      const row = new RegExp("^\\| `" + key + "` \\|.*$", "m");
      const mutated = sources.finalAcceptanceMd.replace(row, (line) =>
        line.replace("未核實、待補", "已通過"),
      );
      expect(mutated).not.toBe(sources.finalAcceptanceMd);
      expect(validateFinalAcceptanceDocument(mutated, sources)).toContain(
        `unverified_key_bad_state:${key}`,
      );
    },
  );

  it("rejects removing §5 -> §9 link or deleting DEV-8 section", () => {
    const sources = loadCanonicalInputs();
    const noLink = sources.finalAcceptanceMd.replace(
      "#9-sr-accept-001-dev-9",
      "#removed-link",
    );
    expect(noLink).not.toBe(sources.finalAcceptanceMd);
    expect(validateFinalAcceptanceDocument(noLink, sources)).toContain(
      "unverified_section_missing_s9_link",
    );

    const noDev8 = sources.finalAcceptanceMd.replace(
      /## 8\.[\s\S]*?(?=## 9\.)/,
      "",
    );
    expect(noDev8).not.toBe(sources.finalAcceptanceMd);
    expect(validateFinalAcceptanceDocument(noDev8, sources)).toContain(
      "missing_prior_dev_section:DEV-8",
    );
  });
});

describe("SR-ACCEPT-001-DEV-12 1e57a548 deploy, role-journey, and P02/P04/P05/P08 reconciliation", () => {
  const mutateReceiptRow = (
    md: string,
    runId: string,
    transform: (cells: string[]) => string[],
  ): string => {
    const rowRe = new RegExp(`^\\| \`?${runId}\`? \\|.*$`, "m");
    const mutated = md.replace(rowRe, (line) => {
      const cells = splitTableLine(line);
      return `| ${transform(cells).join(" | ")} |`;
    });
    expect(mutated).not.toBe(md);
    return mutated;
  };

  it("validates §9.1 four deploy-dev receipts including 51560880604, §9.2 supersede note, and §10", () => {
    const sources = loadCanonicalInputs();
    expect(
      validateFinalAcceptanceDocument(sources.finalAcceptanceMd, sources),
    ).toEqual([]);
  });

  it("rejects flipping 51560880604 overall, operational, or quote-expiry success to failure", () => {
    const sources = loadCanonicalInputs();
    const overallFlip = mutateReceiptRow(
      sources.finalAcceptanceMd,
      "51560880604",
      (cells) => {
        const next = [...cells];
        next[3] = (next[3] ?? "").replace("success", "failure");
        return next;
      },
    );
    expect(validateFinalAcceptanceDocument(overallFlip, sources)).toContain(
      "shared_dev_receipt_overall_mismatch:51560880604",
    );

    const opFlip = mutateReceiptRow(
      sources.finalAcceptanceMd,
      "51560880604",
      (cells) => {
        const next = [...cells];
        next[5] = (next[5] ?? "").replace("success", "failure");
        return next;
      },
    );
    expect(validateFinalAcceptanceDocument(opFlip, sources)).toContain(
      "shared_dev_receipt_operational_mismatch:51560880604",
    );

    const qeFlip = mutateReceiptRow(
      sources.finalAcceptanceMd,
      "51560880604",
      (cells) => {
        const next = [...cells];
        next[6] = (next[6] ?? "").replace("success", "failure");
        return next;
      },
    );
    expect(validateFinalAcceptanceDocument(qeFlip, sources)).toContain(
      "shared_dev_receipt_quote_expiry_mismatch:51560880604",
    );
  });

  it("rejects changing 51560880604 migration 新套用 0 to 新套用 1", () => {
    const sources = loadCanonicalInputs();
    const migFlip = mutateReceiptRow(
      sources.finalAcceptanceMd,
      "51560880604",
      (cells) => {
        const next = [...cells];
        next[4] = (next[4] ?? "").replace("新套用 0", "新套用 1");
        return next;
      },
    );
    expect(validateFinalAcceptanceDocument(migFlip, sources)).toContain(
      "shared_dev_receipt_deploy_migration_mismatch:51560880604",
    );
  });

  it("rejects removing §9.2 original 51027807261 note or 51560880604 supersede note", () => {
    const sources = loadCanonicalInputs();
    const noOrig = sources.finalAcceptanceMd.replace(
      "51027807261",
      "00000000000",
    );
    expect(noOrig).not.toBe(sources.finalAcceptanceMd);
    expect(validateFinalAcceptanceDocument(noOrig, sources)).toContain(
      "shared_dev_s92_supersede_note_missing",
    );

    const s9Start = sources.finalAcceptanceMd.indexOf("### 9.2");
    const s93Start = sources.finalAcceptanceMd.indexOf("### 9.3");
    expect(s9Start).toBeGreaterThan(-1);
    expect(s93Start).toBeGreaterThan(s9Start);
    const noSupersede =
      sources.finalAcceptanceMd.slice(0, s9Start) +
      sources.finalAcceptanceMd
        .slice(s9Start, s93Start)
        .replaceAll("51560880604", "00000000000") +
      sources.finalAcceptanceMd.slice(s93Start);
    expect(validateFinalAcceptanceDocument(noSupersede, sources)).toContain(
      "shared_dev_s92_supersede_note_missing",
    );
  });

  it("rejects deleting DEV-9 section", () => {
    const sources = loadCanonicalInputs();
    const noDev9 = sources.finalAcceptanceMd.replace(
      /## 9\.[\s\S]*?(?=## 10\.)/,
      "",
    );
    expect(noDev9).not.toBe(sources.finalAcceptanceMd);
    expect(validateFinalAcceptanceDocument(noDev9, sources)).toContain(
      "missing_prior_dev_section:DEV-9",
    );
  });

  it.each(["51641455383", "51659619007", "51691883768", "159685377428"])(
    "rejects removing %s from §10",
    (id) => {
      const sources = loadCanonicalInputs();
      const s10Start = sources.finalAcceptanceMd.indexOf("## 10.");
      expect(s10Start).toBeGreaterThan(-1);
      const mutated =
        sources.finalAcceptanceMd.slice(0, s10Start) +
        sources.finalAcceptanceMd.slice(s10Start).replaceAll(id, "00000000000");
      expect(mutated).not.toBe(sources.finalAcceptanceMd);
      expect(validateFinalAcceptanceDocument(mutated, sources)).toContain(
        id === "159685377428"
          ? "dev12_missing_separate_job_159685377428"
          : `dev12_missing_failure_${id}`,
      );
    },
  );

  it("rejects changing §10.2 verdict from passed to failed", () => {
    const sources = loadCanonicalInputs();
    const s10Start = sources.finalAcceptanceMd.indexOf("### 10.2");
    expect(s10Start).toBeGreaterThan(-1);
    const mutated =
      sources.finalAcceptanceMd.slice(0, s10Start) +
      sources.finalAcceptanceMd
        .slice(s10Start)
        .replace(
          "**判定（`verdict`）**：`passed`",
          "**判定（`verdict`）**：`failed`",
        );
    expect(mutated).not.toBe(sources.finalAcceptanceMd);
    expect(validateFinalAcceptanceDocument(mutated, sources)).toContain(
      "dev12_s102_verdict_mismatch",
    );
  });

  it("rejects changing §10.2 counts.tests to 16/17 or counts.checks to 90/94", () => {
    const sources = loadCanonicalInputs();
    const s10Start = sources.finalAcceptanceMd.indexOf("### 10.2");
    expect(s10Start).toBeGreaterThan(-1);
    const badTests =
      sources.finalAcceptanceMd.slice(0, s10Start) +
      sources.finalAcceptanceMd
        .slice(s10Start)
        .replace(
          "`executed=17`、`passed=17`、`failed=0`",
          "`executed=17`、`passed=16`、`failed=1`",
        );
    expect(badTests).not.toBe(sources.finalAcceptanceMd);
    expect(validateFinalAcceptanceDocument(badTests, sources)).toContain(
      "dev12_s102_test_counts_mismatch",
    );

    const badChecks =
      sources.finalAcceptanceMd.slice(0, s10Start) +
      sources.finalAcceptanceMd
        .slice(s10Start)
        .replace(
          "`executed=94`、`passed=94`、`failed=0`",
          "`executed=94`、`passed=90`、`failed=4`",
        );
    expect(badChecks).not.toBe(sources.finalAcceptanceMd);
    expect(validateFinalAcceptanceDocument(badChecks, sources)).toContain(
      "dev12_s102_check_counts_mismatch",
    );
  });

  it.each(["full_system_candidate_sha", "full_system_role_journey_evidence"])(
    "rejects changing §10.2 parentAcceptance %s to concluded",
    (key) => {
      const sources = loadCanonicalInputs();
      const s10Start = sources.finalAcceptanceMd.indexOf("### 10.2");
      expect(s10Start).toBeGreaterThan(-1);
      const mutated =
        sources.finalAcceptanceMd.slice(0, s10Start) +
        sources.finalAcceptanceMd
          .slice(s10Start)
          .replace(`${key}: "not-concluded"`, `${key}: "concluded"`);
      expect(mutated).not.toBe(sources.finalAcceptanceMd);
      expect(validateFinalAcceptanceDocument(mutated, sources)).toContain(
        "dev12_s102_parent_acceptance_mismatch",
      );
    },
  );

  it.each(["51641455383", "51659619007", "51691883768"])(
    "rejects flipping §10.3 failure run %s conclusion to success",
    (runId) => {
      const sources = loadCanonicalInputs();
      const mutated = mutateReceiptRow(
        sources.finalAcceptanceMd,
        runId,
        (cells) => {
          const next = [...cells];
          next[2] = "`success`";
          return next;
        },
      );
      expect(validateFinalAcceptanceDocument(mutated, sources)).toContain(
        `dev12_s103_conclusion_mismatch:${runId}`,
      );
    },
  );

  it("rejects changing §9.1 51560880604 artifact case count from 17/17 to 16/17", () => {
    const sources = loadCanonicalInputs();
    const mutated = sources.finalAcceptanceMd.replace(
      "`17760625833`，17/17 過",
      "`17760625833`，16/17 過",
    );
    expect(mutated).not.toBe(sources.finalAcceptanceMd);
    expect(validateFinalAcceptanceDocument(mutated, sources)).toContain(
      "shared_dev_receipt_artifact_mismatch:51560880604",
    );
  });

  it("rejects reverting §3 P02/P05/P08 archived statuses or restoring false P08 ancestor note", () => {
    const sources = loadCanonicalInputs();

    const badP02 = sources.finalAcceptanceMd.replace(
      "`DRIVER-AUTO-ACCEPT-RADIUS-IN-DISPATCH-20261209` (`done`, 1/1",
      "`DRIVER-AUTO-ACCEPT-RADIUS-IN-DISPATCH-20261209` (`blocked`, 0/1",
    );
    expect(badP02).not.toBe(sources.finalAcceptanceMd);
    expect(validateFinalAcceptanceDocument(badP02, sources)).toContain(
      "p02_archived_status_mismatch",
    );

    const badP05 = sources.finalAcceptanceMd.replace(
      "`DRIVER-OPS-INSTRUCTION-AND-ACTION-RECEIPTS-20261209` (`done`, 1/1",
      "`DRIVER-OPS-INSTRUCTION-AND-ACTION-RECEIPTS-20261209` (`blocked`, 0/1",
    );
    expect(badP05).not.toBe(sources.finalAcceptanceMd);
    expect(validateFinalAcceptanceDocument(badP05, sources)).toContain(
      "p05_archived_status_mismatch",
    );

    const badP08Status = sources.finalAcceptanceMd.replace(
      "`BUREAU-R11-EXISTING-TRIP-RECORD-SOURCE-FOLLOWTHROUGH-20261025` (`done`, 4/4",
      "`BUREAU-R11-EXISTING-TRIP-RECORD-SOURCE-FOLLOWTHROUGH-20261025` (`blocked`, 0/4",
    );
    expect(badP08Status).not.toBe(sources.finalAcceptanceMd);
    expect(validateFinalAcceptanceDocument(badP08Status, sources)).toContain(
      "p08_archived_status_mismatch",
    );

    const badP08Row = mutateReceiptRow(
      sources.finalAcceptanceMd,
      "P08",
      (cells) => {
        const next = [...cells];
        next[4] = `${next[4] ?? ""}（註：本機淺層／歷史檢查顯示該二舊合併 SHA 非現行 \`origin/dev\` \`297b68ab\` 之直接祖先）`;
        return next;
      },
    );
    expect(validateFinalAcceptanceDocument(badP08Row, sources)).toContain(
      "p08_archived_status_mismatch",
    );
  });
});

describe("SR-ACCEPT-001-DEV-13 a8a8440a, G1-G8, telephony/doc boundaries, and cross-version regressions", () => {
  const mutateRowInSection = (
    md: string,
    sectionHeading: string,
    rowKey: string,
    transform: (cells: string[]) => string[],
  ): string => {
    const start = md.indexOf(sectionHeading);
    expect(start).toBeGreaterThan(-1);
    const level = sectionHeading.match(/^#+/)?.[0].length ?? 3;
    const rest = md.slice(start + sectionHeading.length);
    const nextHeadingOffset = rest.search(new RegExp(`\\n#{1,${level}}\\s`));
    const end =
      nextHeadingOffset === -1
        ? md.length
        : start + sectionHeading.length + nextHeadingOffset + 1;
    const section = md.slice(start, end);
    const rowRe = new RegExp(`^\\| \`?${rowKey}\`? \\|.*$`, "m");
    const updatedSection = section.replace(rowRe, (line) => {
      const cells = splitTableLine(line);
      return `| ${transform(cells).join(" | ")} |`;
    });
    expect(updatedSection).not.toBe(section);
    return md.slice(0, start) + updatedSection + md.slice(end);
  };

  it("validates §9.1 five deploy-dev receipts including 51767835731, §5 -> §11 link, and all §11 subsections", () => {
    const sources = loadCanonicalInputs();
    expect(
      validateFinalAcceptanceDocument(sources.finalAcceptanceMd, sources),
    ).toEqual([]);
  });

  it("rejects deleting DEV-12 section or removing §5 -> §11 link", () => {
    const sources = loadCanonicalInputs();
    const noDev12 = sources.finalAcceptanceMd.replace(
      /## 10\.[\s\S]*?(?=## 11\.)/,
      "",
    );
    expect(noDev12).not.toBe(sources.finalAcceptanceMd);
    expect(validateFinalAcceptanceDocument(noDev12, sources)).toContain(
      "missing_prior_dev_section:DEV-12",
    );

    const noS11Link = sources.finalAcceptanceMd.replace(
      "#11-sr-accept-001-dev-13",
      "#removed-s11-link",
    );
    expect(noS11Link).not.toBe(sources.finalAcceptanceMd);
    expect(validateFinalAcceptanceDocument(noS11Link, sources)).toContain(
      "unverified_section_missing_s11_link",
    );
  });

  it("rejects flipping 51767835731 overall/operational/quote-expiry/migration/artifact values in §9.1", () => {
    const sources = loadCanonicalInputs();
    const overallFlip = mutateRowInSection(
      sources.finalAcceptanceMd,
      "### 9.1",
      "51767835731",
      (cells) => {
        const next = [...cells];
        next[3] = (next[3] ?? "").replace("success", "failure");
        return next;
      },
    );
    expect(validateFinalAcceptanceDocument(overallFlip, sources)).toContain(
      "shared_dev_receipt_overall_mismatch:51767835731",
    );

    const opFlip = mutateRowInSection(
      sources.finalAcceptanceMd,
      "### 9.1",
      "51767835731",
      (cells) => {
        const next = [...cells];
        next[5] = (next[5] ?? "").replace("success", "failure");
        return next;
      },
    );
    expect(validateFinalAcceptanceDocument(opFlip, sources)).toContain(
      "shared_dev_receipt_operational_mismatch:51767835731",
    );

    const qeFlip = mutateRowInSection(
      sources.finalAcceptanceMd,
      "### 9.1",
      "51767835731",
      (cells) => {
        const next = [...cells];
        next[6] = (next[6] ?? "").replace("success", "failure");
        return next;
      },
    );
    expect(validateFinalAcceptanceDocument(qeFlip, sources)).toContain(
      "shared_dev_receipt_quote_expiry_mismatch:51767835731",
    );

    const migFlip = mutateRowInSection(
      sources.finalAcceptanceMd,
      "### 9.1",
      "51767835731",
      (cells) => {
        const next = [...cells];
        next[4] = (next[4] ?? "").replace("新套用 0", "新套用 1");
        return next;
      },
    );
    expect(validateFinalAcceptanceDocument(migFlip, sources)).toContain(
      "shared_dev_receipt_deploy_migration_mismatch:51767835731",
    );

    const artFlip = mutateRowInSection(
      sources.finalAcceptanceMd,
      "### 9.1",
      "51767835731",
      (cells) => {
        const next = [...cells];
        next[7] = (next[7] ?? "").replace(
          "`17847324032`，17/17 過",
          "`17847324032`，16/17 過",
        );
        return next;
      },
    );
    expect(validateFinalAcceptanceDocument(artFlip, sources)).toContain(
      "shared_dev_receipt_artifact_mismatch:51767835731",
    );
  });

  it("rejects cross-version mixing between 1e57a548, a8a8440a, 4000daf4e, and b07cbe24", () => {
    const sources = loadCanonicalInputs();

    const s91Mix = mutateRowInSection(
      sources.finalAcceptanceMd,
      "### 9.1",
      "51767835731",
      (cells) => {
        const next = [...cells];
        next[2] = "`1e57a54869ea6a17f5418d46a9ce986a2087b65e`（`1e57a548`）";
        return next;
      },
    );
    const s91Errors = validateFinalAcceptanceDocument(s91Mix, sources);
    expect(s91Errors).toContain(
      "shared_dev_receipt_deployed_sha_mismatch:51767835731",
    );
    expect(s91Errors).toContain(
      "shared_dev_receipt_cross_version_mix:51767835731",
    );

    const s112ShaMix = sources.finalAcceptanceMd.replace(
      "**目標版本（`expectedSha`）**：`a8a8440a91ed3a017dd55e4f47660e9f7bf948ef`",
      "**目標版本（`expectedSha`）**：`1e57a54869ea6a17f5418d46a9ce986a2087b65e`",
    );
    expect(s112ShaMix).not.toBe(sources.finalAcceptanceMd);
    expect(validateFinalAcceptanceDocument(s112ShaMix, sources)).toContain(
      "dev13_s112_cross_version_sha",
    );

    const s112ArtMix = sources.finalAcceptanceMd.replace(
      "**核對附件**：`17847324032`",
      "**核對附件**：`17760625833`",
    );
    expect(s112ArtMix).not.toBe(sources.finalAcceptanceMd);
    expect(validateFinalAcceptanceDocument(s112ArtMix, sources)).toContain(
      "dev13_s112_cross_version_artifact",
    );

    const oldBOrder = mutateRowInSection(
      sources.finalAcceptanceMd,
      "### 11.1",
      "51835851409",
      (cells) => {
        const next = [...cells];
        next[4] = (next[4] ?? "").replace("fa775c52", "225e9f77");
        return next;
      },
    );
    expect(validateFinalAcceptanceDocument(oldBOrder, sources)).toContain(
      "dev13_cross_version_mix:51835851409",
    );

    const telShaMix = mutateRowInSection(
      sources.finalAcceptanceMd,
      "### 11.1",
      "51738461453",
      (cells) => {
        const next = [...cells];
        next[1] = "`b07cbe2477073672ad583184bd4271cbcc0de642`（非 `a8a8440a`）";
        return next;
      },
    );
    expect(validateFinalAcceptanceDocument(telShaMix, sources)).toContain(
      "dev13_cross_version_mix:51738461453",
    );

    const docOldRunReuse = sources.finalAcceptanceMd.replace(
      "51760018513",
      "00000000000",
    );
    expect(docOldRunReuse).not.toBe(sources.finalAcceptanceMd);
    const s115Start = sources.finalAcceptanceMd.indexOf("### 11.5");
    const s116Start = sources.finalAcceptanceMd.indexOf("### 11.6");
    expect(s115Start).toBeGreaterThan(-1);
    expect(s116Start).toBeGreaterThan(s115Start);
    const docReuseMutated =
      sources.finalAcceptanceMd.slice(0, s115Start) +
      sources.finalAcceptanceMd
        .slice(s115Start, s116Start)
        .replaceAll("51760018513", "00000000000") +
      sources.finalAcceptanceMd.slice(s116Start);
    expect(validateFinalAcceptanceDocument(docReuseMutated, sources)).toContain(
      "dev13_doc_cross_version_reuse",
    );
  });

  it("rejects zero-invoice and zero-sample items marked as success or passed", () => {
    const sources = loadCanonicalInputs();

    const docLiveFlip = mutateRowInSection(
      sources.finalAcceptanceMd,
      "### 11.5",
      "51871442058",
      (cells) => {
        const next = [...cells];
        next[2] = "`success`";
        return next;
      },
    );
    expect(validateFinalAcceptanceDocument(docLiveFlip, sources)).toContain(
      "dev13_doc_zero_invoice_misclassified:51871442058",
    );

    for (const key of [
      "authorized_storage_and_signer",
      "role_scoped_artifact_download",
      "independent_signature_verification",
      "live_candidate_sha",
    ] as const) {
      const keyFlip = mutateRowInSection(
        sources.finalAcceptanceMd,
        "### 11.5",
        key,
        (cells) => {
          const next = [...cells];
          next[1] = "已通過";
          return next;
        },
      );
      expect(validateFinalAcceptanceDocument(keyFlip, sources)).toContain(
        `dev13_doc_key_premature_pass:${key}`,
      );
    }

    const s113Start = sources.finalAcceptanceMd.indexOf("### 11.3");
    const s114Start = sources.finalAcceptanceMd.indexOf("### 11.4");
    expect(s113Start).toBeGreaterThan(-1);
    expect(s114Start).toBeGreaterThan(s113Start);
    const s113 = sources.finalAcceptanceMd.slice(s113Start, s114Start);
    const set2Marker = s113.indexOf("#### 11.3.2");
    expect(set2Marker).toBeGreaterThan(-1);

    // Flip Set 1 G5 (0/0/0/0) and G8 (0/4/0/0) to 通過
    for (const gate of ["G5", "G8"] as const) {
      const s1Part = s113
        .slice(0, set2Marker)
        .replace(
          new RegExp(
            `^(\\| \`?${gate}\`? \\|.*\\|\\s*)\\*\\*待驗\\*\\*(\\s*\\|)$`,
            "m",
          ),
          "$1**通過**$2",
        );
      expect(s1Part).not.toBe(s113.slice(0, set2Marker));
      const mutated =
        sources.finalAcceptanceMd.slice(0, s113Start) +
        s1Part +
        s113.slice(set2Marker) +
        sources.finalAcceptanceMd.slice(s114Start);
      expect(validateFinalAcceptanceDocument(mutated, sources)).toContain(
        `dev13_g1_g8_verdict_mismatch:set1:${gate}`,
      );
    }

    // Flip Set 2 G1 (0/9/0/0) and G8 (0/4/0/0) to 通過, and G1 deployed SHA to 1e57a548
    for (const gate of ["G1", "G8"] as const) {
      const s2Part = s113
        .slice(set2Marker)
        .replace(
          new RegExp(
            `^(\\| \`?${gate}\`? \\|.*\\|\\s*)\\*\\*待驗\\*\\*(\\s*\\|)$`,
            "m",
          ),
          "$1**通過**$2",
        );
      expect(s2Part).not.toBe(s113.slice(set2Marker));
      const mutated =
        sources.finalAcceptanceMd.slice(0, s113Start) +
        s113.slice(0, set2Marker) +
        s2Part +
        sources.finalAcceptanceMd.slice(s114Start);
      expect(validateFinalAcceptanceDocument(mutated, sources)).toContain(
        `dev13_g1_g8_verdict_mismatch:set2:${gate}`,
      );
    }

    const s2Mix = s113
      .slice(set2Marker)
      .replace(
        /^(\| `?G1`? \|[^|]*\|[^|]*\|)\s*`?a8a8440a`?\s*(\|)/m,
        "$1 `1e57a548` $2",
      );
    expect(s2Mix).not.toBe(s113.slice(set2Marker));
    const g1CrossMix =
      sources.finalAcceptanceMd.slice(0, s113Start) +
      s113.slice(0, set2Marker) +
      s2Mix +
      sources.finalAcceptanceMd.slice(s114Start);
    expect(validateFinalAcceptanceDocument(g1CrossMix, sources)).toContain(
      "dev13_g1_g8_cross_version:set2:G1",
    );
  });

  it("rejects classifying simulated or isolated telephony evidence as live passed", () => {
    const sources = loadCanonicalInputs();

    const sandboxFlip = mutateRowInSection(
      sources.finalAcceptanceMd,
      "### 11.4",
      "sandbox_dispatch_isolation_evidence",
      (cells) => {
        const next = [...cells];
        next[1] = "足夠（已登錄）";
        return next;
      },
    );
    expect(validateFinalAcceptanceDocument(sandboxFlip, sources)).toContain(
      "dev13_telephony_sim_misclassified:sandbox_dispatch_isolation_evidence",
    );

    for (const key of [
      "test_telephony_authorization",
      "live_bidirectional_recording_evidence",
      "live_barge_in_dtmf_transfer_evidence",
      "per_language_holdout_results",
      "n_and_1_5n_load_results",
    ] as const) {
      const keyFlip = mutateRowInSection(
        sources.finalAcceptanceMd,
        "### 11.4",
        key,
        (cells) => {
          const next = [...cells];
          next[1] = "實測通過";
          return next;
        },
      );
      expect(validateFinalAcceptanceDocument(keyFlip, sources)).toContain(
        `dev13_telephony_sim_misclassified:${key}`,
      );
    }
  });

  it("rejects treating skipped or pending cases as formal acceptance passed", () => {
    const sources = loadCanonicalInputs();

    const bankTrue = mutateRowInSection(
      sources.finalAcceptanceMd,
      "### 11.5",
      "51870902718",
      (cells) => {
        const next = [...cells];
        next[3] = (next[3] ?? "").replace(
          "official_acceptance_satisfied: false",
          "official_acceptance_satisfied: true",
        );
        return next;
      },
    );
    expect(validateFinalAcceptanceDocument(bankTrue, sources)).toContain(
      "dev13_doc_skipped_cases_misclassified:51870902718",
    );

    const liveSkippedFlip = mutateRowInSection(
      sources.finalAcceptanceMd,
      "### 11.5",
      "51871442058",
      (cells) => {
        const next = [...cells];
        next[3] = (next[3] ?? "").replace("0/5", "5/5 通過");
        return next;
      },
    );
    expect(validateFinalAcceptanceDocument(liveSkippedFlip, sources)).toContain(
      "dev13_doc_skipped_cases_misclassified:51871442058",
    );

    const s113Start = sources.finalAcceptanceMd.indexOf("### 11.3");
    const s114Start = sources.finalAcceptanceMd.indexOf("### 11.4");
    const s113 = sources.finalAcceptanceMd.slice(s113Start, s114Start);
    const set2Marker = s113.indexOf("#### 11.3.2");

    const s1G4Flip = s113
      .slice(0, set2Marker)
      .replace(/^(\| `?G4`? \|.*\|\s*)\*\*待驗\*\*(\s*\|)$/m, "$1**通過**$2");
    expect(s1G4Flip).not.toBe(s113.slice(0, set2Marker));
    expect(
      validateFinalAcceptanceDocument(
        sources.finalAcceptanceMd.slice(0, s113Start) +
          s1G4Flip +
          s113.slice(set2Marker) +
          sources.finalAcceptanceMd.slice(s114Start),
        sources,
      ),
    ).toContain("dev13_g1_g8_verdict_mismatch:set1:G4");

    const s2G6Flip = s113
      .slice(set2Marker)
      .replace(/^(\| `?G6`? \|.*\|\s*)\*\*待驗\*\*(\s*\|)$/m, "$1**通過**$2");
    expect(s2G6Flip).not.toBe(s113.slice(set2Marker));
    expect(
      validateFinalAcceptanceDocument(
        sources.finalAcceptanceMd.slice(0, s113Start) +
          s113.slice(0, set2Marker) +
          s2G6Flip +
          sources.finalAcceptanceMd.slice(s114Start),
        sources,
      ),
    ).toContain("dev13_g1_g8_verdict_mismatch:set2:G6");
  });

  it("rejects marking any of the 12 unfinished parent dependencies in §11.6 as done", () => {
    const sources = loadCanonicalInputs();
    const depFlip = mutateRowInSection(
      sources.finalAcceptanceMd,
      "### 11.6",
      "SR-LIVE-DOC-001",
      (cells) => {
        const next = [...cells];
        next[1] = "`done`";
        return next;
      },
    );
    expect(validateFinalAcceptanceDocument(depFlip, sources)).toContain(
      "dev13_parent_unfinished_dep_mismatch:SR-LIVE-DOC-001",
    );
  });
});
