// Only the two §3 rows carry continuation evidence. References in earlier
// snapshots (including the superseded PR) cannot fill gaps in these rows.
export function readContinuationRow(markdown: string, id: "P04" | "P10") {
  const section = markdown.match(/^## 3\.[\s\S]*?(?=^## 4\.)/m)?.[0] ?? "";
  const rows = section
    .split(/\r?\n/)
    .filter((line) => line.startsWith(`| ${id} |`));
  if (rows.length !== 1) return;
  const line = rows[0]!.replaceAll("`", "").trimEnd();
  const cells = line
    .split("|")
    .slice(1, -1)
    .map((cell) => cell.trim());
  if (
    !line.endsWith("|") ||
    cells.length !== 6 ||
    cells[1] !== (id === "P04" ? "C13" : "C15")
  )
    return;
  const [history = "", ...sources] = cells[3]!.split("<br>");
  return {
    line,
    summary: cells[2]!,
    history,
    sources,
    milestones: cells[4]!.split("<br>"),
    conclusion: cells[5]!,
  };
}

type Milestone = { label: string; id: string } & (
  | { status: "blocked"; candidate_sha: null }
  | {
      status: "done";
      pr: number;
      owner: string;
      candidate_sha: string;
      reviewer: string;
      reviewed_sha: string;
      ci_sha: string;
      ci_status: string;
      ci: number;
      integration: number;
      job: number;
      merge_sha: string;
    }
);

// Offline projection of ai-status show, the matching approval, PR head,
// successful Actions runs and reachable dev merge at f4da54d68 (see §8).
// The single SHA printed with 同版 must cover both review and CI.
export const retirement = "RETIRED-WEB-SHELLS-DECOMMISSION-20261220";
export const retirementMilestones: readonly Milestone[] = [
  {
    label: "測試遷移",
    id: "RETIRED-WEB-SHELLS-TEST-MIGRATION-20261220",
    status: "done",
    pr: 4246,
    owner: "Codex2",
    candidate_sha: "20dbc294c70db23a2158774b124f9b9740026630",
    reviewer: "Codex",
    reviewed_sha: "20dbc294c70db23a2158774b124f9b9740026630",
    ci_sha: "20dbc294c70db23a2158774b124f9b9740026630",
    ci_status: "success",
    ci: 50709909506,
    integration: 50709909492,
    job: 156557210968,
    merge_sha: "149d6d74e78fff795588f6decae65692855053f2",
  },
  {
    label: "完整退役",
    id: retirement,
    status: "done",
    pr: 4279,
    owner: "Gemini",
    candidate_sha: "bc2cdad0321b83a136aaa54f99e70f94975d4f14",
    reviewer: "Codex",
    reviewed_sha: "bc2cdad0321b83a136aaa54f99e70f94975d4f14",
    ci_sha: "bc2cdad0321b83a136aaa54f99e70f94975d4f14",
    ci_status: "success",
    ci: 50790502183,
    integration: 50790502253,
    job: 156761870725,
    merge_sha: "2dbddac6c45e6c934cb239bcdf304a4f8b6a583e",
  },
  {
    label: "啟動項與翻譯",
    id: retirement + "-DEV",
    status: "done",
    pr: 4239,
    owner: "Codex",
    candidate_sha: "a6d51a509f4d066a76c1e77bda0287b0096ad26a",
    reviewer: "Gemini",
    reviewed_sha: "a6d51a509f4d066a76c1e77bda0287b0096ad26a",
    ci_sha: "a6d51a509f4d066a76c1e77bda0287b0096ad26a",
    ci_status: "success",
    ci: 50703563214,
    integration: 50703563330,
    job: 156524813985,
    merge_sha: "1057366f3faa280cf7c67522ae32a72aa7f96716",
  },
  {
    label: "冪等性測試",
    id: retirement + "-DEV-2",
    status: "done",
    pr: 4259,
    owner: "Gemini",
    candidate_sha: "cca23b73a646b004945948b436661dd919a8f365",
    reviewer: "Pi",
    reviewed_sha: "cca23b73a646b004945948b436661dd919a8f365",
    ci_sha: "cca23b73a646b004945948b436661dd919a8f365",
    ci_status: "success",
    ci: 50732851989,
    integration: 50732851990,
    job: 156600660707,
    merge_sha: "17f421cb1d96b44bfbdc2f8b8b4a3a331e507bc5",
  },
];

type Row = NonNullable<ReturnType<typeof readContinuationRow>>;

export function reconcileRetirementMilestones(
  row: Row,
  snapshot: readonly Milestone[] = retirementMilestones,
): string[] {
  const errors: string[] = [];
  // Match each labelled source and its own receipt exactly once, regardless
  // of display order. An extra, duplicate or conflicting entry is evidence drift.
  const { sources, milestones } = row;
  if (
    new Set(snapshot.map((item) => item.id)).size !== snapshot.length ||
    sources.length !== snapshot.length ||
    milestones.length !== snapshot.length
  )
    errors.push("P04:coverage");
  for (const item of snapshot) {
    if (!sources.includes(`${item.label} ${item.id}（${item.status}）`))
      errors.push(item.id);
    if (item.status === "blocked") {
      if (
        item.candidate_sha !== null ||
        !milestones.includes(`${item.label} 尚無正式候選，未合併`)
      )
        errors.push("P04:candidate");
      continue;
    }
    const receipt =
      `${item.label} PR #${item.pr} 候選 ${item.candidate_sha}，` +
      `${item.reviewer} 同版獨審通過，同版 CI ${item.ci}、` +
      `ci-integ ${item.integration}（job ${item.job}）均成功，dev 已合併 ${item.merge_sha}`;
    if (
      !item.owner ||
      !item.reviewer ||
      item.owner === item.reviewer ||
      !/^[0-9a-f]{40}$/.test(item.candidate_sha) ||
      item.reviewed_sha !== item.candidate_sha ||
      item.ci_sha !== item.candidate_sha ||
      item.ci_status !== "success" ||
      !/^[0-9a-f]{40}$/.test(item.merge_sha) ||
      item.merge_sha === item.candidate_sha ||
      !milestones.includes(receipt)
    )
      errors.push(`PR #${item.pr}`);
  }
  return errors;
}
