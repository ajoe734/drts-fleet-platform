/**
 * Curated Taiwan ride-hailing colloquial synonym / paraphrase catalog (UV-RAG-004).
 *
 * `UV-RAG-004` measured that pure 2-gram character overlap misses colloquial zh-TW
 * passenger phrasings (e.g. 「貓咪／毛小孩／外出籃」 vs 「小型寵物／提籠」,
 * 「登機箱」 vs 「標準行李」, 「半夜兩點」 vs 「夜間／營業時間」).
 * This catalog lets content admins and submitters attach curated, reviewable
 * exact aliases when authoring passenger knowledge documents without bypassing
 * the human-approval workflow or pre-retrieval scope filter.
 */

export interface ColloquialAliasRule {
  readonly category: string;
  readonly triggers: readonly string[];
  readonly aliases: readonly string[];
}

export const COLLOQUIAL_ALIAS_RULES: readonly ColloquialAliasRule[] = [
  {
    category: "pet_transport",
    triggers: ["寵物", "提籠", "動物", "導盲犬", "貓", "狗"],
    aliases: [
      "毛小孩",
      "貓咪",
      "狗狗",
      "外出籃",
      "寵物籠",
      "寵物箱",
      "帶貓坐車",
      "帶狗搭車",
      "寵物友善",
    ],
  },
  {
    category: "luggage_capacity",
    triggers: ["行李", "件數", "尺寸", "後車廂", "超規"],
    aliases: [
      "登機箱",
      "行李箱",
      "大件行李",
      "手提行李",
      "拖運行李",
      "推車",
      "嬰兒車",
    ],
  },
  {
    category: "operating_hours",
    triggers: ["營業", "服務時間", "時段", "營運時間", "夜間", "預約時間"],
    aliases: [
      "半夜",
      "凌晨",
      "深夜",
      "幾點開",
      "幾點打烊",
      "幾點開始",
      "24小時",
      "半夜叫車",
      "凌晨叫車",
    ],
  },
  {
    category: "accessibility_wheelchair",
    triggers: ["輪椅", "無障礙", "輔具", "博愛", "通用計程車"],
    aliases: [
      "通用計程車",
      "行動不便",
      "福祉車",
      "電動輪椅",
      "助行器",
      "無障礙車",
    ],
  },
  {
    category: "cancellation_and_fees",
    triggers: ["取消", "取消費", "空趟", "等候費", "車資"],
    aliases: [
      "退單",
      "沒搭車",
      "違約金",
      "空趟費",
      "改期",
      "逾時取消",
      "取消要錢嗎",
    ],
  },
  {
    category: "lost_and_found",
    triggers: ["遺失物", "遺失", "協尋", "失物"],
    aliases: [
      "掉東西",
      "忘在車上",
      "東西不見",
      "手機掉了",
      "錢包遺失",
      "找東西",
    ],
  },
  {
    category: "child_seat_and_airport",
    triggers: ["兒童", "安全座椅", "機場", "高鐵", "接機", "送機"],
    aliases: ["嬰兒座椅", "汽座", "安全椅", "機場接送", "桃機", "航廈"],
  },
];

function normalizeForMatch(text: string): string {
  return text.trim().toLowerCase();
}

/**
 * Suggests deduplicated zh-TW colloquial aliases based on a chunk's heading and body,
 * omitting aliases that are already attached or identical to the normalized input.
 */
export function suggestColloquialAliases(input: {
  heading?: string | null | undefined;
  body: string;
  existingAliases?: readonly string[] | undefined;
}): string[] {
  const combined = normalizeForMatch(`${input.heading ?? ""} ${input.body}`);
  if (!combined) {
    return [];
  }

  const existingNormalized = new Set(
    (input.existingAliases ?? [])
      .map((item) => normalizeForMatch(item))
      .filter((item) => item.length > 0),
  );

  const suggestions: string[] = [];
  const seen = new Set<string>();

  for (const rule of COLLOQUIAL_ALIAS_RULES) {
    const matched = rule.triggers.some((trigger) =>
      combined.includes(normalizeForMatch(trigger)),
    );
    if (!matched) {
      continue;
    }
    for (const alias of rule.aliases) {
      const normalizedAlias = normalizeForMatch(alias);
      if (
        normalizedAlias.length === 0 ||
        existingNormalized.has(normalizedAlias) ||
        seen.has(normalizedAlias)
      ) {
        continue;
      }
      seen.add(normalizedAlias);
      suggestions.push(alias);
    }
  }

  return suggestions;
}
