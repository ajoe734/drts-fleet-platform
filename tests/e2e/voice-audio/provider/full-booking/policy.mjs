import { createHash } from "node:crypto";
import { PRICED_JOB_REGION, pricingSha256 } from "../preflight.mjs";
import { CONSERVATIVE_PRICING_SCHEDULE as rates } from "../../../../../tools/voice-d2-live-provider/budget-and-privacy.mjs";

// DEV-4's archived budget, limits, and final spend are preserved untouched.
export const DEV4_TASK_MAX_BUDGET_USD = 8.0;
export const DEV4_FINAL_SPEND_MICROS = 4_690_760;
export const DEV4_CASES = Object.freeze(["B01", "B01-reject"]);
export const DEV4_MAX_CALLS_PER_RUN = DEV4_CASES.length;
export const DEV4_MAX_CALL_MS = 235_000;
export const DEV4_MAX_TURNS = 10;
export const DEV4_PARDON_LIMIT = 2;
export const DEV4_MAX_REPEATED_ANSWERS = 2;
export const DEV4_MAX_READBACK_CORRECTIONS = 0;
export const DEV4_MAX_CONNECTIONS =
  2 + DEV4_MAX_REPEATED_ANSWERS + DEV4_MAX_READBACK_CORRECTIONS;
export const DEV4_MAX_CONSENT_CONNECTIONS = 1;
export const DEV4_PER_CALL_CONNECTIONS =
  DEV4_MAX_CONNECTIONS + DEV4_MAX_CONSENT_CONNECTIONS;
export const DEV4_PAIR_CONNECTIONS =
  DEV4_PER_CALL_CONNECTIONS * DEV4_CASES.length;

// DEV-5's own provider+Geo spend cap matches the US$5.00 acceptance ceiling.
// Per-call reservation enforces spent + callLimitMicros <= 4,500,000 micros.
// Deliberately independent of DEV-4's US$8 ledger and the shared
// MAX_DISPATCH_BUDGET_USD in budget-and-privacy.mjs.
export const DEV5_TASK_MAX_BUDGET_USD = 5.0;
export const TASK_MAX_BUDGET_USD = DEV5_TASK_MAX_BUDGET_USD;
export const DEV5_CASES = Object.freeze(["B02", "B03", "C01-B04"]);
export const DEV5_MAX_CALLS_PER_RUN = 6;
export const DEV5_MAX_CALL_MS = 355_000;
export const DEV5_MAX_TURNS = 14;
export const DEV5_PARDON_LIMIT = 2;
export const DEV5_MAX_REPEATED_ANSWERS = 2;
export const DEV5_MAX_READBACK_CORRECTIONS = 1;
export const DEV5_MAX_CONNECTIONS =
  2 + DEV5_MAX_REPEATED_ANSWERS + DEV5_MAX_READBACK_CORRECTIONS;
export const DEV5_MAX_CONSENT_CONNECTIONS = 1;
export const DEV5_PER_CALL_CONNECTIONS =
  DEV5_MAX_CONNECTIONS + DEV5_MAX_CONSENT_CONNECTIONS;

export const profile = Object.freeze({
  project: "drts-dev-devcc-20260825",
  provider: "gemini_live",
  model: "gemini-live-2.5-flash-native-audio",
  region: "us-central1",
  protocol: "v1beta1",
  media_path: "ari_loopback",
  pricingSha256,
});
// The transcription probe alone may also ask this model (Supervisor,
// 2026-12-24). It is the one whose language table lists Mandarin.
export const newerModel = "gemini-3.8-live";
// What the worker needs to reach exactly this model. The transcription probe
// builds its session from the same settings.
export const nativeVoiceEnvironment = Object.freeze({
  VOICE_NATIVE_ROUTE_ENABLED: "true",
  VOICE_NATIVE_HOSTED_TRANSPORT_ENABLED: "true",
  VOICE_NATIVE_PROVIDER: profile.provider,
  VOICE_NATIVE_GEMINI_PROJECT: profile.project,
  VOICE_NATIVE_GEMINI_LOCATION: profile.region,
  VOICE_NATIVE_GEMINI_MODEL_ID: profile.model,
  VOICE_NATIVE_GEMINI_USE_METADATA_TOKEN: "true",
});
// The committed choice of what a push runs. "transcription_probe" only asks
// isolated judgments what they heard: no call, no booking, no database read,
// and never a passed receipt. "full_booking" places the DEV-5 calls below.
export const runMode = "full_booking";
export const cases = DEV5_CASES;
export const allScenarios = Object.freeze([...cases, ...DEV4_CASES]);
export const maxCallsPerRun = DEV5_MAX_CALLS_PER_RUN;
export const maxCallMs = DEV5_MAX_CALL_MS;
export const maxTurns = DEV5_MAX_TURNS;

export const DEV4_POLICY = Object.freeze({
  id: "dev4_b01_pair",
  suite: "dev4",
  mediaPath: profile.media_path,
  provider: profile.provider,
  cases: DEV4_CASES,
  maxCallsPerRun: DEV4_MAX_CALLS_PER_RUN,
  maxTurns: DEV4_MAX_TURNS,
  maxCallMs: DEV4_MAX_CALL_MS,
  pardonLimit: DEV4_PARDON_LIMIT,
  dialogueConnections: 1,
  maxRepeatedAnswers: DEV4_MAX_REPEATED_ANSWERS,
  maxReadbackCorrections: DEV4_MAX_READBACK_CORRECTIONS,
  maxConfirmationConnections:
    1 + DEV4_MAX_REPEATED_ANSWERS + DEV4_MAX_READBACK_CORRECTIONS,
  maxConnections: DEV4_MAX_CONNECTIONS,
  maxConsentConnections: DEV4_MAX_CONSENT_CONNECTIONS,
  perCallConnections: DEV4_PER_CALL_CONNECTIONS,
  pairConnections: DEV4_PAIR_CONNECTIONS,
  taskMaxBudgetUsd: DEV4_TASK_MAX_BUDGET_USD,
  taskMaxBudgetUsdMicros: Math.round(DEV4_TASK_MAX_BUDGET_USD * 1_000_000),
  finalSpendMicros: DEV4_FINAL_SPEND_MICROS,
  transferableToSip: false,
});

export const DEV5_POLICY = Object.freeze({
  id: "dev5_scheduled_lifecycle",
  suite: "dev5",
  mediaPath: profile.media_path,
  provider: profile.provider,
  cases: DEV5_CASES,
  maxCallsPerRun: DEV5_MAX_CALLS_PER_RUN,
  maxTurns: DEV5_MAX_TURNS,
  maxCallMs: DEV5_MAX_CALL_MS,
  pardonLimit: DEV5_PARDON_LIMIT,
  dialogueConnections: 1,
  maxRepeatedAnswers: DEV5_MAX_REPEATED_ANSWERS,
  maxReadbackCorrections: DEV5_MAX_READBACK_CORRECTIONS,
  maxConfirmationConnections:
    1 + DEV5_MAX_REPEATED_ANSWERS + DEV5_MAX_READBACK_CORRECTIONS,
  maxConnections: DEV5_MAX_CONNECTIONS,
  maxConsentConnections: DEV5_MAX_CONSENT_CONNECTIONS,
  perCallConnections: DEV5_PER_CALL_CONNECTIONS,
  taskMaxBudgetUsd: DEV5_TASK_MAX_BUDGET_USD,
  taskMaxBudgetUsdMicros: Math.round(DEV5_TASK_MAX_BUDGET_USD * 1_000_000),
  transferableToSip: false,
});

export const B01_POLICY = Object.freeze({
  ...DEV4_POLICY,
  id: "b01_instant_booking",
  scenario: "B01",
  expectedDecision: "confirm",
});

export const B01_REJECT_POLICY = Object.freeze({
  ...DEV4_POLICY,
  id: "b01_instant_booking_reject",
  scenario: "B01-reject",
  expectedDecision: "reject",
});

const DEV5_NO_CORRECTION_MAX_CONNECTIONS = 2 + DEV5_MAX_REPEATED_ANSWERS;

export const SCENARIO_POLICIES = Object.freeze({
  B01: B01_POLICY,
  "B01-reject": B01_REJECT_POLICY,
  B02: Object.freeze({
    ...DEV5_POLICY,
    id: "dev5_b02_scheduled_booking",
    scenario: "B02",
    expectedDecision: "confirm",
  }),
  B03: Object.freeze({
    ...DEV5_POLICY,
    id: "dev5_b03_change_booking",
    scenario: "B03",
    expectedDecision: "confirm",
    maxReadbackCorrections: 0,
    maxConfirmationConnections: 1 + DEV5_MAX_REPEATED_ANSWERS,
    maxConnections: DEV5_NO_CORRECTION_MAX_CONNECTIONS,
    perCallConnections:
      DEV5_NO_CORRECTION_MAX_CONNECTIONS + DEV5_MAX_CONSENT_CONNECTIONS,
  }),
  "C01-B04": Object.freeze({
    ...DEV5_POLICY,
    id: "dev5_c01_b04_cancel_booking",
    scenario: "C01-B04",
    expectedDecision: "confirm",
    maxReadbackCorrections: 0,
    maxConfirmationConnections: 1 + DEV5_MAX_REPEATED_ANSWERS,
    maxConnections: DEV5_NO_CORRECTION_MAX_CONNECTIONS,
    perCallConnections:
      DEV5_NO_CORRECTION_MAX_CONNECTIONS + DEV5_MAX_CONSENT_CONNECTIONS,
  }),
});

export function policyForScenario(scenario) {
  if (
    typeof scenario !== "string" ||
    !Object.hasOwn(SCENARIO_POLICIES, scenario)
  )
    throw Error("invalid_case");
  return SCENARIO_POLICIES[scenario];
}
// Overall entry-level limits strictly inside Cloud Run's --task-timeout 1800s.
// Leaves 240s headroom for process-tree shutdown, PostgreSQL stop, cleanup, and
// emitting the single sanitized receipt to fd 3.
export const cloudRunTaskTimeoutMs = 1_800_000;
export const overallJobLimitMs = 1_560_000;
export const overallShutdownGraceMs = 30_000;
export const overallCleanupLimitMs = 30_000;
export const OBSERVED_STAGES = Object.freeze([
  "startup",
  "synthesis",
  "calls",
  "settlement",
  "cleanup",
]);
export const OBSERVED_DETAIL_STAGES = Object.freeze([
  "postgres",
  "authorization",
  "midnight_guard",
  "synthesis",
  "caller_check",
  "probe",
  "calls",
  "migration",
  "seed",
  "api_boot",
  "baseline_readback",
  "driver_app",
  "bridge",
  "worker_profile",
  "worker_boot",
  "invite",
  "recording_notice",
  "recording_consent",
  "recording_final",
  "createdBooking",
  "readScheduledBooking",
  "readChangedBooking",
  "readCancelledBooking",
  "driver_acceptance",
  "verdict",
  "cleanup",
  "verified",
  "recovered",
  "budget_stop",
  "probe_stopped",
  "finished",
]);
const DETAIL_TO_COARSE_STAGE = Object.freeze({
  postgres: "startup",
  authorization: "startup",
  midnight_guard: "startup",
  migration: "startup",
  seed: "startup",
  api_boot: "startup",
  baseline_readback: "startup",
  driver_app: "startup",
  bridge: "startup",
  worker_profile: "startup",
  worker_boot: "startup",
  synthesis: "synthesis",
  caller_check: "synthesis",
  calls: "calls",
  invite: "calls",
  recording_notice: "calls",
  recording_consent: "calls",
  probe: "calls",
  probe_stopped: "calls",
  budget_stop: "calls",
  recording_final: "settlement",
  createdBooking: "settlement",
  readScheduledBooking: "settlement",
  readChangedBooking: "settlement",
  readCancelledBooking: "settlement",
  driver_acceptance: "settlement",
  verdict: "settlement",
  verified: "settlement",
  recovered: "settlement",
  cleanup: "cleanup",
  finished: "cleanup",
});
export function coarseStageFor(detailStage) {
  return typeof detailStage === "string" &&
    Object.hasOwn(DETAIL_TO_COARSE_STAGE, detailStage)
    ? DETAIL_TO_COARSE_STAGE[detailStage]
    : null;
}
// Single-setting expectation for scheduled order dispatch behavior pending
// user decision (Supervisor 2026-12-25 21:3xZ ruling). Both modes are
// supported across database.ts, settlement.mjs and conversation.mjs.
export const SCHEDULED_DISPATCH_EXPECTATIONS = Object.freeze([
  "immediate_offer",
  "deferred_hold",
]);
export const scheduledDispatchExpectation = "immediate_offer";

export const B02_PICKUP_TIME = Object.freeze({ hour: 6, minute: 30 });
export const B03_PICKUP_TIME = Object.freeze({ hour: 9, minute: 0 });
const TAIPEI_OFFSET_MS = 8 * 3_600_000;
const DAY_MS = 86_400_000;
export const MIN_TAIPEI_MIDNIGHT_MARGIN_MS = 40 * 60_000;
const pad2 = (n) => String(n).padStart(2, "0");

// Refuse to start a paid run too close to Asia/Taipei 00:00 so expected
// tomorrow slots stay aligned with the model's live Taipei date.
export function msUntilTaipeiMidnight(nowMs = Date.now()) {
  if (!Number.isFinite(nowMs)) throw Error("invalid_taipei_slot");
  const taipeiMs = nowMs + TAIPEI_OFFSET_MS;
  const msIntoDay = ((taipeiMs % DAY_MS) + DAY_MS) % DAY_MS;
  return DAY_MS - msIntoDay;
}

export function assertTaipeiMidnightMargin(
  nowMs = Date.now(),
  minMarginMs = MIN_TAIPEI_MIDNIGHT_MARGIN_MS,
) {
  const remainingMs = msUntilTaipeiMidnight(nowMs);
  if (remainingMs < minMarginMs)
    throw Error("taipei_midnight_window_too_close");
  return remainingMs;
}

// Single S2T character normalization map so simplified, traditional, and spaced
// ASR outputs follow one semantic rule set without duplicating character classes.
const CANCEL_FEE_S2T_MAP = Object.freeze({ 费: "費", 额: "額", 确: "確", 认: "認", 无: "無", 暂: "暫", 时: "時", 须: "須", 员: "員", 专: "專", 实: "實", 对: "對", 说: "說", 际: "際", 计: "計", 钱: "錢", 块: "塊", 圆: "圓", 币: "幣", 续: "續", 违: "違", 约: "約", 订: "訂", 单: "單", 预: "預", 览: "覽", 仅: "僅", 帮: "幫", 为: "為", 请: "請", 问: "問", 后: "後", 会: "會", 经: "經", 询: "詢", 条: "條", 规: "規", 准: "準", 两: "兩", 万: "萬", 陆: "陸", 参: "參", 贰: "貳", 账: "帳", 则: "則", 阶: "階", 车: "車", 还: "還", 没: "沒", 办: "辦", 关: "關", 于: "於", 这: "這", 笔: "筆", 该: "該", 张: "張", 现: "現", 当: "當", 产: "產", 缴: "繳", 纳: "納", 并: "並", 联: "聯", 络: "絡", 详: "詳", 细: "細", 统: "統", 动: "動", 吗: "嗎", 将: "將", 湾: "灣", 资: "資", 运: "運", 价: "價", 过: "過", 优: "優", 余: "餘", 总: "總", 机: "機", 辆: "輛", 号: "號", 点: "點", 线: "線", 电: "電", 话: "話", 码: "碼", 数: "數", 间: "間", 发: "發", 个: "個", 体: "體", 显: "顯", 协: "協", 调: "調", 绝: "絕", 属: "屬", 设: "設", 毕: "畢", 啰: "囉", 从: "從", 检: "檢", 视: "視", 阅: "閱", 给: "給", 听: "聽", 进: "進", 备: "備", 台: "臺", 范: "範", 标: "標", 称: "稱", 证: "證", 执: "執", 处: "處", 业: "業", 刚: "剛", 态: "態", 变: "變", 销: "銷", 废: "廢", 务: "務", 选: "選", 项: "項", 适: "適", 复: "復", 报: "報", 应: "應", 离: "離", 开: "開", 来: "來", 补: "補", 偿: "償", 赔: "賠", 让: "讓", 们: "們", 儿: "兒", 么: "麼", 样: "樣", 种: "種", 类: "類", 却: "卻", 虽: "雖", 与: "與", 几: "幾", 凭: "憑", 针: "針", 连: "連", 较: "較", 蛮: "蠻", 颇: "頗", 极: "極", 边: "邊", 败: "敗", 错: "錯", 误: "誤", 虚: "虛", 满: "滿", 够: "夠", 长: "長", 旧: "舊", 坏: "壞", 闲: "閒", 难: "難", 轻: "輕", 远: "遠", 热: "熱", 涂: "塗", 简: "簡", 杂: "雜", 齐: "齊", 乱: "亂", 稳: "穩", 险: "險", 顺: "順", 贵: "貴", 赚: "賺", 转: "轉", 汇: "匯", 兑: "兌", 换: "換", 结: "結", 测: "測", 读: "讀", 写: "寫", 记: "記", 录: "錄", 删: "刪", 减: "減", 递: "遞", 签: "簽", 审: "審", 验: "驗", 鉴: "鑑", 评: "評", 议: "議", 论: "論", 谈: "談", 诉: "訴", 传: "傳", 达: "達", 绍: "紹", 荐: "薦", 弃: "棄", 维: "維", 护: "護", 负: "負", 责: "責", 试: "試", 决: "決", 响: "響", 馈: "饋", 册: "冊", 权: "權", 许: "許", 题: "題", 划: "劃", 骤: "驟", 环: "環", 节: "節", 钟: "鐘", 编: "編", 围: "圍", 门: "門", 楼: "樓", 邮: "郵", 网: "網", 链: "鏈", 户: "戶", 驾: "駕", 货: "貨", 构: "構", 团: "團", 组: "組", 织: "織", 厅: "廳", 场: "場", 馆: "館", 厂: "廠", 库: "庫", 页: "頁", 栏: "欄", 仪: "儀", 装: "裝", 软: "軟", 缓: "緩", 志: "誌", 异: "異", 风: "風", 迁: "遷", 锁: "鎖", 隐: "隱", 闭: "閉", 启: "啟", 载: "載", 导: "導", 粘: "黏", 贴: "貼", 筛: "篩", 踪: "蹤", 图: "圖", 强: "強", 制: "製", 历: "曆", 营: "營", 临: "臨", 断: "斷", 归: "歸", 俩: "倆", 层: "層", 别: "別", 冲: "衝", 丢: "丟", 众: "眾", 伙: "夥", 伞: "傘", 伟: "偉", 伤: "傷", 伦: "倫", 伪: "偽", 侣: "侶", 侦: "偵", 侧: "側", 侨: "僑", 债: "債", 倾: "傾", 党: "黨", 兰: "蘭", 养: "養", 军: "軍", 农: "農", 冯: "馮", 冻: "凍", 况: "況", 净: "淨", 凉: "涼", 凤: "鳳", 凯: "凱", 击: "擊", 创: "創", 剑: "劍", 剂: "劑", 剧: "劇", 劝: "勸", 劳: "勞", 势: "勢", 卫: "衛", 压: "壓", 厌: "厭", 厢: "廂", 双: "雙", 叙: "敘", 叠: "疊", 叹: "嘆", 吓: "嚇", 呜: "嗚", 咏: "詠", 哑: "啞", 哗: "嘩", 唤: "喚", 喂: "餵", 喷: "噴", 嘱: "囑", 嚣: "囂", 园: "園", 圣: "聖", 坚: "堅", 坛: "壇", 坝: "壩", 垫: "墊", 坠: "墜", 声: "聲", 夺: "奪", 奖: "獎", 奋: "奮", 妆: "妝", 妇: "婦", 妈: "媽", 娱: "娛", 婴: "嬰", 宁: "寧", 宽: "寬", 宾: "賓", 寻: "尋", 寿: "壽", 尔: "爾", 尘: "塵", 尝: "嚐", 尴: "尷", 岗: "崗", 岛: "島", 峡: "峽", 崭: "嶄", 师: "師", 广: "廣", 庄: "莊", 庆: "慶", 庐: "廬", 庙: "廟", 弯: "彎", 弹: "彈", 彻: "徹", 径: "徑", 恋: "戀", 恶: "惡", 恼: "惱", 悬: "懸", 惊: "驚", 惩: "懲", 惬: "愜", 戏: "戲", 扩: "擴", 扫: "掃", 扬: "揚", 扰: "擾", 抚: "撫", 抛: "拋", 抢: "搶", 拟: "擬", 担: "擔", 拥: "擁", 择: "擇", 挂: "掛", 挥: "揮", 损: "損", 据: "據", 摇: "搖", 摊: "攤", 撑: "撐", 畅: "暢", 杨: "楊", 栋: "棟", 树: "樹", 欢: "歡", 欧: "歐", 残: "殘", 杀: "殺", 汉: "漢", 泽: "澤", 洁: "潔", 涛: "濤", 涨: "漲", 淀: "澱", 润: "潤", 游: "遊", 湿: "濕", 滚: "滾", 滞: "滯", 潜: "潛", 灯: "燈", 灵: "靈", 灾: "災", 炉: "爐", 烦: "煩", 烧: "燒", 烫: "燙", 爷: "爺", 牵: "牽", 牺: "犧", 犹: "猶", 独: "獨", 狮: "獅", 猎: "獵", 玛: "瑪", 瑶: "瑤", 画: "畫", 疗: "療", 疯: "瘋", 盘: "盤", 睁: "睜", 矫: "矯", 矿: "礦", 砖: "磚", 碍: "礙", 礼: "禮", 祸: "禍", 税: "稅", 竞: "競", 筑: "築", 筹: "籌", 粮: "糧", 纠: "糾", 级: "級", 纪: "紀", 纯: "純", 纵: "縱", 纷: "紛", 练: "練", 终: "終", 绕: "繞", 绘: "繪", 继: "繼", 绩: "績", 绪: "緒", 综: "綜", 绿: "綠", 缘: "緣", 缩: "縮", 罚: "罰", 义: "義", 习: "習", 肃: "肅", 肠: "腸", 肤: "膚", 胀: "脹", 胜: "勝", 胶: "膠", 脱: "脫", 脑: "腦", 艺: "藝", 荣: "榮", 药: "藥", 获: "獲", 莲: "蓮", 萝: "蘿", 蓝: "藍", 裤: "褲", 觉: "覺", 触: "觸", 誉: "譽", 讨: "討", 训: "訓", 讲: "講", 访: "訪", 识: "識", 诈: "詐", 词: "詞", 译: "譯", 诚: "誠", 诞: "誕", 语: "語", 课: "課", 谅: "諒", 谋: "謀", 谓: "謂", 谢: "謝", 谣: "謠", 谦: "謙", 谨: "謹", 谱: "譜", 贝: "貝", 财: "財", 贤: "賢", 质: "質", 贩: "販", 贯: "貫", 贫: "貧", 贷: "貸", 贸: "貿", 贺: "賀", 贼: "賊", 赋: "賦", 赌: "賭", 赖: "賴", 赛: "賽", 赞: "讚", 赠: "贈", 赢: "贏", 赶: "趕", 赵: "趙", 趋: "趨", 跃: "躍", 践: "踐", 轨: "軌", 辅: "輔", 辉: "輝", 辑: "輯", 输: "輸", 辞: "辭", 辽: "遼", 迈: "邁", 迟: "遲", 遗: "遺", 遥: "遙", 邻: "鄰", 郑: "鄭", 酱: "醬", 释: "釋", 钢: "鋼", 钥: "鑰", 铁: "鐵", 铅: "鉛", 铜: "銅", 银: "銀", 锡: "錫", 镜: "鏡", 闪: "閃", 闷: "悶", 闹: "鬧", 闻: "聞", 队: "隊", 阴: "陰", 阵: "陣", 陈: "陳", 随: "隨", 雾: "霧", 韵: "韻", 顶: "頂", 顽: "頑", 顿: "頓", 颁: "頒", 领: "領", 频: "頻", 颗: "顆", 颜: "顏", 飞: "飛", 饥: "飢", 饭: "飯", 饮: "飲", 饱: "飽", 饲: "飼", 饼: "餅", 马: "馬", 驶: "駛", 驳: "駁", 驴: "驢", 骄: "驕", 骑: "騎", 骚: "騷", 腾: "騰", 鱼: "魚", 鲁: "魯", 鲜: "鮮", 鸟: "鳥", 鸡: "雞", 鸭: "鴨", 麦: "麥", 黄: "黃", 齿: "齒", 龄: "齡", 龙: "龍", 龟: "龜" });
function toTraditional(text) {
  let out = "";
  for (const ch of text) {
    out += Object.hasOwn(CANCEL_FEE_S2T_MAP, ch) ? CANCEL_FEE_S2T_MAP[ch] : ch;
  }
  return out;
}

const UNRELATED_MONEY_SUBJECT_SOURCE =
  "(?:車資|車費|運費|起跳價?|基本費|里程費?|小費|停車費?|過路費?|通行費?|優惠|折扣|折抵|訂金|押金|餘額|總價|車價|行程費用?|乘車費用?|搭車費用?|叫車費用?|服務費用?|預約費用?|等候費用?|夜間費用?|附加費用?|行李費用?|訂單費用?)";
const UNRELATED_MONEY_SUBJECT_RE = new RegExp(
  UNRELATED_MONEY_SUBJECT_SOURCE,
  "u",
);
const UNRELATED_MONEY_PREFIX_RE = new RegExp(
  `${UNRELATED_MONEY_SUBJECT_SOURCE}(?:金額|費用)?(?:約|大約|大概|為|是|共|合計|預估)?(?:新台幣|臺幣|台幣|NT\$|NTD|TWD)?$`,
  "u",
);
const UNRELATED_MONEY_GLOBAL_RE = new RegExp(
  UNRELATED_MONEY_SUBJECT_SOURCE,
  "gu",
);

const CHINESE_NUMERAL_DIGITS = Object.freeze({
  零: 0,
  〇: 0,
  一: 1,
  壹: 1,
  二: 2,
  兩: 2,
  两: 2,
  貳: 2,
  贰: 2,
  三: 3,
  參: 3,
  参: 3,
  四: 4,
  肆: 4,
  五: 5,
  伍: 5,
  六: 6,
  陸: 6,
  陆: 6,
  七: 7,
  柒: 7,
  八: 8,
  捌: 8,
  九: 9,
  玖: 9,
});
const CHINESE_NUMERAL_UNITS = Object.freeze({
  十: 10,
  拾: 10,
  百: 100,
  佰: 100,
  千: 1000,
  仟: 1000,
});

function parseFeeNumber(raw) {
  if (typeof raw !== "string" || !raw) return null;
  const cleaned = raw.replaceAll(",", "");
  if (/^\d+(?:\.\d+)?$/u.test(cleaned)) {
    const val = Number(cleaned);
    return Number.isFinite(val) && val >= 0 ? val : null;
  }
  const parseSection = (section) => {
    let total = 0;
    let current = 0;
    let lastUnit = null;
    let sawZero = false;
    for (const ch of section) {
      if (Object.hasOwn(CHINESE_NUMERAL_DIGITS, ch)) {
        const d = CHINESE_NUMERAL_DIGITS[ch];
        if (d === 0 && current === 0) {
          sawZero = true;
        } else {
          current = current * 10 + d;
        }
      } else if (Object.hasOwn(CHINESE_NUMERAL_UNITS, ch)) {
        const unit = CHINESE_NUMERAL_UNITS[ch];
        if (current >= 10) return null;
        if (current === 0) {
          if (unit === 10 && !sawZero && lastUnit === null) current = 1;
          else return null;
        }
        total += current * unit;
        current = 0;
        lastUnit = unit;
        sawZero = false;
      } else {
        return null;
      }
    }
    if (current > 0) {
      if (lastUnit !== null && lastUnit >= 100 && !sawZero && current < 10) {
        total += current * (lastUnit / 10);
      } else {
        total += current;
      }
    }
    return total;
  };
  const wanParts = cleaned.split(/[萬万]/u);
  if (wanParts.length > 2) return null;
  if (wanParts.length === 2) {
    const high = wanParts[0] ? parseSection(wanParts[0]) : 1;
    if (high === null) return null;
    const lowStr = wanParts[1];
    if (!lowStr) return high * 10000;
    if (
      lowStr.length === 1 &&
      Object.hasOwn(CHINESE_NUMERAL_DIGITS, lowStr) &&
      CHINESE_NUMERAL_DIGITS[lowStr] > 0
    ) {
      return high * 10000 + CHINESE_NUMERAL_DIGITS[lowStr] * 1000;
    }
    const low = parseSection(lowStr);
    return low === null ? null : high * 10000 + low;
  }
  return parseSection(cleaned);
}

const FEE_TAG_QUESTION_RE =
  /^(?:對嗎|對吧|是嗎|對不對|是不是|嗎)[？?]?$/u;
const FEE_CLAUSE_INTERROGATIVE_END_RE =
  /(?:[？?]|(?:嗎|呢|對嗎|對吧|是嗎|對不對)[？?。，,！!；;]?)$/u;
const FEE_ECHO_QUESTION_RE =
  /(?:您|你|請問).{0,6}(?:是[在要]?問|想問知?|在問|要問|想知道)/u;
const FEE_UNKNOWN_GOVERNOR_RE =
  /(?:無法|尚[未無]|還沒?有?辦法|未能|不能|暫時無法|查不到|查無|找不到|不確[定認]).{0,8}$/u;
const FEE_CS_GOVERNOR_RE =
  /(?:需要?|要|須|請|將|交)(?:由|向|與|經由|找)?客服(?:人員|專員|中心)?(?:確認|認定|核實|核對|說明|協調|告知).{0,8}$/u;
const FEE_WH_QUESTION_RE = /(?:多少錢|幾元|幾塊)/u;
const FEE_YN_QUESTION_RE =
  /(?:是不是|會不會|要不要|需不需要|用不用|收不收|扣不扣|花不花|付不付|免不免|有沒有|有無|是否|能不能|能否|可不可以|可否).{0,10}(?:免費|免收|(?:(?:向|跟|對)[您你])?收取?[費錢]?|扣除?[費錢款]?|支付[費錢]?|付[費錢]?|繳納?|花[費錢]?|費用?|錢|手續費|違約金|(?:\d+|[零〇一壹二兩貳三參四肆五伍六陸七柒八捌九玖十拾百佰千仟萬]+)(?:元|塊|圓))/u;

const FEE_AMOUNT_TOKEN_RE =
  /(?:(?:新台幣|新臺幣|台幣|臺幣|NT\$|NTD|TWD))\s*(\d[\d,]*(?:\.\d+)?|[零〇一壹二兩貳三參四肆五伍六陸七柒八捌九玖十拾百佰千仟萬]+)(?:\s*(?:元|塊|圓))?(?![%％分秒時點號位名件趟張筆次])|(\d[\d,]*(?:\.\d+)?|[零〇一壹二兩貳三參四肆五伍六陸七柒八捌九玖十拾百佰千仟萬]+)\s*(?:元|塊|圓)|(?<=(?:為|是|收取?|酌收|扣除?|支付|付|繳納?|超過|逾|大於|高於|多於|以上|至少|起碼|不到|未滿|低於|少於|最多|至多|最高|最低|大約|大概|約莫|約|介於|到|至|~|～|—|-))\s*(\d[\d,]*(?:\.\d+)?|[零〇一壹二兩貳三參四肆五伍六陸七柒八捌九玖十拾百佰千仟萬]+)(?![\d.,%％分秒時點號位名件趟張筆次折成倍天日週月年條款項級層樓路街段巷弄小個位])/gu;
const FEE_LEFT_NEGATION_RE =
  /(?:並?不是|並非|絕非|不會(?:是|為|收取?|扣|付)?|不[會要]?(?:收取?|扣|付)|不用(?:支付|付|繳)?|無[須需](?:支付|付|繳)?|免收|未收|非|沒收).{0,4}$/u;
const FEE_HEDGING_ADVERBS =
  "(?:通常|一般(?!計程車|車型|車種|車|乘車)(?:來說|而言)?|多半|大多(?:數)?|大部分|多數|原則上|基本上|理論上|照理(?:說)?|正常情況下?|往往|經常|常常|大概率|應該|大概|大約|大致上?|差不多|似乎|好像|看來|看起來|聽起來|說不定|搞不好|有望|有機會|有可能|可能|也許|或許|預計|預估|估計|推測|視情況|看情況|依情況)";
const FEE_AMOUNT_UNCERTAINTY_LEFT_RE = new RegExp(
  `(?:(?:不一定|未必|不見得|不保證|不確[定認]|無法(?:確[定認]|保證|說)|不能(?:確[定認]|保證|說)|${FEE_HEDGING_ADVERBS})(?:(?:會|要|需|是|為|收|扣|付|支付|繳納?)|(?:為|是)){0,2}.{0,2}$|(?:不一定|未必|不見得|不保證|${FEE_HEDGING_ADVERBS})[^，,。！!；;？?]{0,16}$)`,
  "u",
);
const FEE_AMOUNT_INEXACT_LEFT_RE =
  /(?:超過|逾|大於|高於|多於|以上|至少|起碼|不少於|不低於|最低|最少|不到|未滿|未達|未逾|小於|低於|少於|不超過|不多於|不高於|最多|至多|最高|上限|以內|約莫|大約|大概|(?<!預|違|契|合|特|解|續)約(?:為|略|計)?|將近|接近|差不多|估計|預估|介於)(?:(?:會|要|需|可能)?(?:收取?|酌收|扣除?|支付|付|繳納?)|(?:為|是|在|達|到|至)|(?:新台幣|新臺幣|台幣|臺幣|NT\$|NTD|TWD)){0,2}$/u;
const FEE_AMOUNT_RANGE_LEFT_RE =
  /(?:\d[\d,]*(?:\.\d+)?|[零〇一壹二兩貳三參四肆五伍六陸七柒八捌九玖十拾百佰千仟萬]+)\s*(?:元|塊|圓)?\s*(?:至|到|~|～|—|-|或|或是|或者|與|和|跟|、)\s*(?:新台幣|新臺幣|台幣|臺幣|NT\$|NTD|TWD)?$/u;
const FEE_AMOUNT_INEXACT_RIGHT_RE =
  /^(?:的)?(?:台幣|臺幣|新台幣|新臺幣|TWD)?(?:的)?(?:取消費用?|手續費|違約金)?(?:以上|以下|以內|左右|上下|起跳|起|不等|多|餘|出頭|或以上|或以下|(?:至|到|~|～|—|-|或|或是|或者)(?:新台幣|新臺幣|台幣|臺幣|NT\$|NTD|TWD)?(?:\d|[零〇一壹二兩貳三參四肆五伍六陸七柒八捌九玖十拾百佰千仟萬]))/u;
const FEE_LEFT_QUESTION_RE = /(?:是否|是不是|會不會|要不要).{0,6}$/u;
const FEE_RIGHT_QUESTION_RE =
  /^(?:的)?(?:台幣|臺幣|新台幣|新臺幣|TWD)?(?:手續費|違約金|取消費用?)?(?:嗎|呢|對嗎|對吧|是嗎)/u;
const FEE_LEFT_ANCHOR_RE =
  /(?:取消費用?|手續費|違約金|取消(?:條款|政策|規定)?.{0,8}(?:費用|金額|收取?|酌收|扣除?|支付|付款|付|繳納?|產生)|取消.{0,8}(?:為|是|會收|要收|需(?:要)?(?:收取?|酌收|扣除?|支付|付款|付|繳納?)|收取|要付|需付|支付|酌收)).{0,12}$/u;
const FEE_RIGHT_ANCHOR_RE =
  /^(?:的)?(?:台幣|臺幣|新台幣|新臺幣|TWD)?(?:的)?(?:取消費用?|手續費|違約金)/u;

const FEE_OBJECT_NOUN =
  "(?:取消(?:手續費|違約金|費用?|金額|錢)|手續費|違約金|費用?|金額|錢|款)";
const FEE_FREE_BENEFICIARY_FILLER =
  "(?:(?:向|跟|對|從|幫|為)[您你]|額外|另[外行]?|再){0,2}";
const FEE_FREE_PREDICATE_RE = new RegExp(
  `(?:免收(?:任何|額外|其他)?${FEE_OBJECT_NOUN}?|免(?:支付|付|繳納?)?(?:取消(?:手續費|違約金|費用?|金額|錢)|手續費|違約金|費用?|錢)|(?:(?:不會?|無[須需]|不用|不需要|不必)${FEE_FREE_BENEFICIARY_FILLER}(?:被收取?|被扣除?|收取?|扣除?|支付|付|繳納?|花|計收|負擔|加收|酌收|衍生|造成|發生|有)|(?:不用|無[須需]|不需要|不必|不要))(?:[您你]的?)?(?:任何|額外|其他)?${FEE_OBJECT_NOUN}|(?:不會?|不)${FEE_FREE_BENEFICIARY_FILLER}(?:產生|計收)(?:任何|額外|其他)?(?:取消(?:手續費|違約金|費用?|金額|錢)|手續費|違約金|費用?)|(?:沒有|沒|無)(?:任何|額外|其他)?(?:取消(?:手續費|違約金|費用?|金額|錢)|手續費|違約金|費用?|錢)|(?:零|0)(?:手續費|違約金|費用?)|免費|(?:不用|無[須需]|不需要|不必)(?:支付|付|繳納?))`,
  "gu",
);
const FEE_FREE_ZERO_COPULA_RE =
  /(?:取消費用?|手續費|違約金)(?:為|是)(?:零|0)(?!\d)/gu;
const FEE_FREE_BARE_PAY_RE =
  /^(?:不用|無[須需]|不需要|不必)(?:支付|付|繳納?)$/u;
const FEE_FREE_MODIFIER_FILLER =
  "(?:目前|現在|本次|這次|當次|此[次筆]|該[次筆]|全部|全額|一律|會|是|為|能|可以|能夠|一定|絕對|直接|都|就|先算[您你]|算[您你]|給[您你]|屬於|完全|得到|享有|獲得)";
const FEE_FREE_NEGATION_LEFT_RE = new RegExp(
  `(?:(?:不是|並非|並不|絕非|絕不|不會|未|非|沒說|沒有說)${FEE_FREE_MODIFIER_FILLER}{0,2}|(?:不|非))$`,
  "u",
);
const FEE_FREE_POSSIBILITY_LEFT_RE = new RegExp(
  `(?:${FEE_HEDGING_ADVERBS}${FEE_FREE_MODIFIER_FILLER}{0,2}$|${FEE_HEDGING_ADVERBS}[^，,。！!；;？?]{0,16}$)`,
  "u",
);
const FEE_FREE_UNCERTAINTY_LEFT_RE = new RegExp(
  `(?:(?:不能(?:預先|直接)?(?:宣稱|保證|說|確認|確定)?|無法(?:預先|直接)?(?:宣稱|保證|確認|確定)?|不可(?:以)?(?:宣稱|保證)?|未必|不一定|不保證|不確[定認]|${FEE_HEDGING_ADVERBS}|是否(?:要|會|需(?:要)?)?|是不是|會不會|要不要|收不收|用不用|需不需要|有沒有|有無|能不能|能否|可不可以|可否)${FEE_FREE_MODIFIER_FILLER}{0,2}$|${FEE_HEDGING_ADVERBS}[^，,。！!；;？?]{0,16}$)`,
  "u",
);
const FEE_FREE_CONDITIONAL_LEFT_RE =
  /(?:如果|若(?!非無)|假如|假設|倘若|要是|萬一|除非|只有|只要|的話|前提|視.{0,12}(?:而定|決定)|看.{0,12}(?:而定|決定)|依.{0,12}(?:而定|決定)|(?:還沒|尚未|未)(?:出發|派車|接單|到達|抵達).{0,4}(?:前|時|的話)?)[^，,。！!；;？?]{0,16}$/u;
const FEE_CONDITIONAL_CLAUSE_RE =
  /(?:(?:如果|若(?!非無)|假如|假設|倘若|要是|萬一|除非|只有|只要|一旦)|(?:的話|的前提下?|條件下?|為前提)[，,]?$)/u;
const FEE_FREE_NON_CANCEL_RE = /(?:停車|wifi|無線網路|行李)/iu;
const FEE_NON_CANCEL_SUBJECT_SOURCE =
  "(?:停車|wifi|無線網路|行李|行程|乘車|搭車|叫車|用車|接送|等候|夜間|附加|過路|通行|里程|基本|起跳|車資|車費|運費|車價|總價|小費|包車|清潔|加價|信用卡|金融卡|簽帳卡|刷卡|銀行|跨行|分期|匯費|金流|第三方支付|行動支付|外幣|轉帳|匯款|退款|退費|變更|改單|修改|改期|退票|改票|改簽|重訂|平台|系統|行政|處理|代辦|代購|機場|高速|公路|服務|訂金|押金|餘額|優惠|折扣|折抵|這趟車|本趟車|這趟|本趟)";
const FEE_NON_CANCEL_SUBJECT_RE = new RegExp(
  FEE_NON_CANCEL_SUBJECT_SOURCE,
  "iu",
);
const FEE_NON_CANCEL_SUBJECT_GLOBAL_RE = new RegExp(
  FEE_NON_CANCEL_SUBJECT_SOURCE,
  "giu",
);
const FEE_FREE_RIGHT_GUARD_RE =
  /^(?:的)?(?:嗎|呢|對嗎|對吧|是嗎|與否|(?:是)?(?:不確[定認]|未定|尚未確[定認]|不一定|未必|不適用|並?不成立))/u;

const FEE_OBJECT_GAP =
  "(?:[這該此本][筆張趟個]?|您的?|你的?|本次|這次|當次|實際|確切|具體|相關|任何|(?:訂單|預約單?|行程)|的|是否|是不是|會不會|要不要|需不需要|有沒有|有無|多少|會|要|需(?:要)?|被|收取?|酌收|扣除?|支付|付|繳納?|產生|有)*";
const FEE_UNKNOWN_BEFORE_RE = new RegExp(
  `(?:(?:無法|尚[未無]|還沒?有?辦法|未能|不能|暫時無法|查不到|查無|找不到).{0,6}(?:確[定認]|計算|告知|查[得明到]|顯示|提供|得知|取得(?:確[定認])?)|(?:查不到|查無|找不到|尚[未無](?:取得|得知))|(?<!有)還?沒有?(?:取得)?確定的|(?<!不是|並非)不確定(?=${FEE_OBJECT_GAP}(?:取消費用?|手續費|違約金|金額|費用?|錢)(?:$|[，,。]|需要?由|要由|請問|[您你]確定)))${FEE_OBJECT_GAP}(?:取消費用?|手續費|違約金|金額|費用?|錢)`,
  "gu",
);
const FEE_UNKNOWN_AFTER_RE =
  /(?:取消費用?|手續費|違約金|金額|費用?)(.{0,8}?)(?:(?:目前|現在|暫時|還|尚)?(?:無法|尚[未無]|還沒?有?辦法|查不到|查無|找不到|未能|不能|暫時無法).{0,6}(?:確[定認]|計算|告知|顯示|提供|得知|取得)|(?:目前|現在|暫時|還)?(?:未定|尚未確[定認]|還未確[定認]|(?<=(?:取消費用?|手續費|違約金|金額|費用?)(?:的部分|[，,]|目前|現在|暫時|我們|我這邊|這邊|系統)*還?)還?沒有?(?:取得)?確定(?!要?取消)|不確[定認]|未確[定認]))/gu;
const FEE_UNKNOWN_EMBEDDED_RE =
  /(?:無法|尚[未無]|不能|暫時無法|不確[定認]).{0,6}(?:(?:取消|取消費用?|手續費|違約金).{0,4}(?:是否|是不是|會不會|要不要|收多少|收不收|用不用|需不需要)(?:會|要|需(?:要)?|得|被|產生|有|向[您你]|跟[您你]|對[您你]|任何|額外){0,3}(?:(?:為|是)?(?:免費|免收)|(?:(?:向|跟|對)[您你])?(?:收取?|酌收|扣除?|支付|付|繳納?)(?:[費錢]|(?=[，,。！!；;？?]|$|需要?|須|請|將|交|目前|現在|暫時|訂單|預約))|費用|錢)|(?:是否|是不是|會不會|要不要|收多少|收不收|用不用|需不需要)(?:會|要|需(?:要)?|得|被|產生|收取?|酌收|扣除?|支付|付|繳納?|有|向[您你]|跟[您你]|對[您你]|任何|額外){0,4}(?:取消費用?|手續費|違約金))/gu;
const FEE_CS_CONFIRM_AFTER_RE =
  /(?:取消費用?|手續費|違約金|金額|費用?|取消(?:是否|會不會|要不要|會收多少|多少).{0,6}(?:收[費錢]|免費|錢))(.{0,12}?)(?<!無[須需]|不用|不必|不)(?:需要?|要|須|請|將|交)(?:由|向|與|經由|找)?客服(?:人員|專員|中心)?(?:確認|認定|核實|核對|說明|協調|告知)/gu;
const FEE_CS_CONFIRM_BEFORE_RE = new RegExp(
  `(?<!無[須需]|不用|不必|不)(?:需要?|要|須|請|將|交)(?:由|向|與|經由|找)?客服(?:人員|專員|中心)?(?:確認|認定|核實|核對|說明|協調|告知)${FEE_OBJECT_GAP}(?:取消費用?|手續費|違約金|金額|費用?)`,
  "gu",
);
const FEE_NON_FEE_OBJECT_RE =
  /^(?:(?:[您你]的?|[這該此本][筆張趟個]?|本次|這次|原|新|目前|現在)?(?:上車|下車|預約|乘車|出發|接送|司機|車輛|車號|車型|車款|地點|地址|位置|路線|點位|身分|電話|手機|號碼|聯絡|聯繫|人數|乘客|行李|原因|理由|時間|時段|時刻|時候|日期|行程|訂單(?!取消費|手續費|違約金)|車資|車費|運費|起跳價?|基本費|里程費?|小費|停車費?|過路費?|通行費?|優惠|折扣|折抵|訂金|押金|餘額|總價|車價|行程費用?|乘車費用?|搭車費用?|叫車費用?|服務費用?|預約費用?|等候費用?|夜間費用?|附加費用?|行李費用?|訂單費用?|取消(?:原因|理由|方式|流程|時間|資格))|(?:[您你]的)(?!取消費|手續費|違約金|金額|費用?))/u;
const FEE_NON_FEE_HEAD_RIGHT_RE =
  /^的?(?:付款|支付|繳費|扣款|收費|結帳|退款|退費|收款|開立|計算|申請|處理|申訴|查詢)?(?:方式|管道|途徑|方法|流程|程序|步驟|時間|時點|期限|日期|原因|理由|發票|收據|統編|憑證|單據|帳戶|帳號|卡號|卡片|銀行|明細|證明|對象|歸屬|責任|資格)/u;
const FEE_ALLOWED_AFTER_DE_HEAD_RE =
  /^的(?:實際|確切|具體|最終|正確|詳細|完整|可能|相關)?(?:取消費用?|手續費|違約金|費用?|金額|錢|數額|數目|價格|價錢|多寡|高低|額度|快照|多少|是否|會不會|要不要|收不收|免不免)/u;
const FEE_NON_FEE_COMPLEMENT_NP_RIGHT_RE =
  /^(?:[您你]們?|[這該此本][筆張趟個]?|本次|這次|客人|乘客|司機)?[^，,。！!；;？?]{0,14}的?(?:原因|理由|(?:付款|支付|繳費|扣款|收費|結帳|退款|退費|收款|聯絡|聯繫)?(?:方式|管道|流程|程序)|時間|時刻|時段|日期|期限|資格|意願|地點|地址|位置|路線|身分|電話|手機|號碼|人數|乘客|行李|司機|車輛|車號|車型|發票|收據|統編|帳戶|帳號|卡號)/u;
const FEE_NON_FEE_COMPLEMENT_RIGHT_RE =
  /^(?:(?:[您你](?:們)?|客人|乘客|司機|對方|系統|[這該此本][筆張趟個]?|訂單|預約單?|行程)?(?:是否|是不是|會不會|要不要|需不需要|能不能|能否|可不可以|可否|有沒有|有無|想不想)|(?:[您你]|客人|乘客|司機)(?:想|要|打算|願不願意|已經|是否|的)|(?:要|想|打算)?取消(?:[這該此本]?[筆張趟個]?|哪[一]?[筆張趟個]?|[您你]的?)?(?:訂單|預約單?|行程|叫車|意願)|哪[一]?[筆張趟個]|什麼|何時|怎麼|為何|為什麼)/u;
const FEE_FEE_COMPLEMENT_RIGHT_RE =
  /^(?:(?:[您你]|本次|這次)?(?:是否|是不是|會不會|要不要|需不需要|有沒有|有無)(?:(?:會|要|需(?:要)?)?(?:(?:為|是)?(?:免費|免收)|(?:(?:向|跟|對)[您你])?(?:收取?|酌收|扣除?|支付|付|繳納?)(?:任何)?(?:取消費用?|手續費|違約金|費用?|金額|錢)|(?:產生|有)(?:任何)?(?:取消費用?|手續費|違約金|費用?|金額|錢)|收多少|多少錢)|(?:會|要|需(?:要)?)?(?:被)?(?:收取|酌收|扣除|產生|免除|支付|繳納?|收|付)(?=[，,。！!；;？?]|$|需要?|須|請|將|交|目前|現在|暫時|訂單|預約)))/u;
const FEE_COMPLETED_QUERY_PREFIX_RE =
  /(?:已經?(?:[為幫替][您你])?(?:查詢|查看|檢視|查閱|確認|說明|了解|核對)|(?:關於))$/u;
const FEE_CS_NEGATION_PREFIX_RE = /(?:無[須需]|不需要|不用|不必)$/u;
const FEE_EXPLICIT_CANCEL_SUBJECT_RE = /(?:取消|手續費|違約金)/u;

// Strict left-boundary validation for bare fee nouns (費用/費/金額/錢) and
// handling/penalty nouns (手續費/違約金) so compound non-cancel nouns like
// 行程費用/信用卡手續費 never leak into Signal 1/2/3 matches.
const FEE_ALLOW_BEFORE_DE_RE =
  /(?:取消|取消費用?|手續費|違約金|實際|確切|具體|最終|相關|本次|這次|當次|此[次筆]|該[次筆]|這[次筆]|元|塊|圓)$/u;
const FEE_ALLOWED_BARE_LEFT_RE =
  /(?:^|取消|手續|違約|確[定認]|告知|提供|計算|查[明得不到無]?|得知|顯示|取得|查詢|了解|核對|說明|實際|確切|具體|最終|詳細)$/u;
const FEE_ALLOWED_HANDLING_LEFT_RE =
  /(?:^|取消|免收?|不收|沒收|無[須需]?|沒有|沒|零|0|任何|額外|相關|實際|確切|具體|最終|詳細|本次|這次|當次|[這該此本][次筆張趟]?|收取?|酌收|扣除?|支付|付款|付|繳納?|產生|計收|負擔|加收|確[定認]|告知|提供|計算|查[明得不到無]?|得知|顯示|取得|查詢|了解|核對|說明|元|塊|圓|台幣|臺幣|新台幣|新臺幣|TWD|NTD)$/u;
const FEE_COMPOUND_NON_CANCEL_PREFIX_RE =
  /(?:行程|乘車|搭車|叫車|服務|預約|等候|夜間|附加|行李|停車|過路|通行|里程|基本|起跳|車資|車費|運費|車|運|總|訂單|包車|清潔|加價|信用卡|金融卡|簽帳卡|刷卡|銀行|跨行|分期|匯費|金流|第三方支付|行動支付|外幣|轉帳|匯款|退款|退費|變更|改單|修改|改期|退票|改票|改簽|重訂|平台|系統|行政|處理|代辦|代購|機場|高速|公路|用車|接送|小費|訂金|押金|餘額)$/u;
const FEE_FEE_NOUN_IN_MATCH_RE =
  /(?:取消(?:手續費|違約金|費用?)|手續費|違約金|金額|費用?|錢)/u;

function isNonCancelModifiedFeeNoun(clause, nounIdx, nounText) {
  if (/取消/u.test(nounText)) return false;
  const left = clause.slice(0, nounIdx);
  const before = left.endsWith("的") ? left.slice(0, -1) : left;
  return FEE_COMPOUND_NON_CANCEL_PREFIX_RE.test(before);
}

function isGenuineCancelFeeNoun(clause, nounIdx, nounText) {
  if (/取消/u.test(nounText)) return true;
  if (isNonCancelModifiedFeeNoun(clause, nounIdx, nounText)) return false;
  const left = clause.slice(0, nounIdx);
  if (nounText === "手續費" || nounText === "違約金") {
    if (left.endsWith("的")) {
      return FEE_ALLOW_BEFORE_DE_RE.test(left.slice(0, -1));
    }
    return FEE_ALLOWED_HANDLING_LEFT_RE.test(left);
  }
  return isValidFeeSubjectAt(clause, nounIdx);
}

function lastGenuineCancelEnd(text) {
  let lastEnd = -1;
  const re = /(?:取消|手續費|違約金)/gu;
  let m;
  while ((m = re.exec(text)) !== null) {
    if (m[0] === "取消" || isGenuineCancelFeeNoun(text, m.index, m[0])) {
      lastEnd = m.index + m[0].length;
    }
  }
  return lastEnd;
}

function lastNonCancelSubjectEnd(text) {
  let lastEnd = -1;
  for (const re of [UNRELATED_MONEY_GLOBAL_RE, FEE_NON_CANCEL_SUBJECT_GLOBAL_RE]) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text)) !== null) {
      lastEnd = Math.max(lastEnd, m.index + m[0].length);
    }
  }
  const handlingRe = /(?:手續費|違約金)/gu;
  let hm;
  while ((hm = handlingRe.exec(text)) !== null) {
    if (!isGenuineCancelFeeNoun(text, hm.index, hm[0])) {
      lastEnd = Math.max(lastEnd, hm.index + hm[0].length);
    }
  }
  return lastEnd;
}

function hasGenuineCancelSubject(text) {
  return lastGenuineCancelEnd(text) >= 0;
}

function isValidFeeSubjectAt(clause, idx) {
  const left = clause.slice(0, idx);
  if (FEE_COMPOUND_NON_CANCEL_PREFIX_RE.test(left)) return false;
  if (left.endsWith("的")) {
    const beforeDe = left.slice(0, -1);
    return FEE_ALLOW_BEFORE_DE_RE.test(beforeDe);
  }
  return FEE_ALLOWED_BARE_LEFT_RE.test(left);
}

function isValidFeeSubjectInMatch(clause, matchIndex, matchText) {
  const nounMatch = FEE_FEE_NOUN_IN_MATCH_RE.exec(matchText);
  if (!nounMatch) return false;
  return isGenuineCancelFeeNoun(clause, matchIndex + nounMatch.index, nounMatch[0]);
}

const FEE_TOPIC_PART_PREFIX_RE = /^的?(?:這|該|此)?部分/u;
const FEE_GAP_AGENT_ONLY_RE =
  /^(?:(?:目前|現在|暫時|還|仍|都)?(?:我(?:這邊|們)?|這邊|系統))*$/u;

function isNonFeeHeadRight(right) {
  if (FEE_TOPIC_PART_PREFIX_RE.test(right)) {
    const rest = right.replace(FEE_TOPIC_PART_PREFIX_RE, "");
    return rest ? isNonFeeHeadRight(rest) : false;
  }
  if (FEE_NON_FEE_HEAD_RIGHT_RE.test(right)) return true;
  if (/^的(?![，,。！!；;？?]|$)/u.test(right)) {
    return !FEE_ALLOWED_AFTER_DE_HEAD_RE.test(right);
  }
  return false;
}

function isNonFeeComplementRight(right) {
  if (FEE_NON_FEE_OBJECT_RE.test(right)) return true;
  if (FEE_NON_FEE_HEAD_RIGHT_RE.test(right)) return true;
  if (FEE_NON_FEE_COMPLEMENT_NP_RIGHT_RE.test(right)) return true;
  if (FEE_FEE_COMPLEMENT_RIGHT_RE.test(right)) return false;
  return FEE_NON_FEE_COMPLEMENT_RIGHT_RE.test(right);
}

function isNonFeeInnerGap(gap) {
  if (!gap) return false;
  const trimmed = gap.replace(FEE_TOPIC_PART_PREFIX_RE, "").replace(/^[，,]+/u, "");
  if (!trimmed || FEE_GAP_AGENT_ONLY_RE.test(trimmed)) return false;
  if (isNonFeeHeadRight(trimmed) || isNonFeeComplementRight(trimmed)) return true;
  if (FEE_NON_CANCEL_SUBJECT_RE.test(trimmed)) return true;
  return false;
}

const FEE_ORDER_NOT_CANCELLED_TAIL_RE =
  /^訂單(?:目前|現在|暫時)?(?:尚未|還沒?有?|並未|未曾|並?不是已經?)/u;
const FEE_INTERROGATIVE_COMPLEMENT_RIGHT_RE =
  /^(?:[您你](?:們)?|本次|這次)?(?:是否|是不是|會不會|要不要|需不需要|能不能|能否|可不可以|可否|有沒有|有無)/u;

function isNonFeeBeforeRight(right) {
  if (isNonFeeHeadRight(right)) return true;
  if (FEE_FEE_COMPLEMENT_RIGHT_RE.test(right)) return false;
  if (FEE_INTERROGATIVE_COMPLEMENT_RIGHT_RE.test(right)) return true;
  if (FEE_ORDER_NOT_CANCELLED_TAIL_RE.test(right)) return false;
  return isNonFeeComplementRight(right);
}

const FEE_CANCEL_NOUN_TAIL =
  "(?:查詢|查看|檢視|查閱|條款|政策|規定|條件|費用?|金額|手續費|違約金|資格|原因|理由|說明|預覽|規則|問題|方式|流程|時間|期限|標準|規範|選項|快照)";
const FEE_ALREADY_CANCELLED_FILLER =
  "(?:[這該此本][筆張趟個]?|您的?|你的?|[您你]|我|我們|系統|把|幫|為|替|協助|訂單|預約單?|行程|目前|現在|暫時|仍|還|也|都|就|才|便|並|會|將|再|先|直接|立刻|立即|自動|被|已經?)";
const FEE_ALREADY_CANCELLED_NEG_RE = new RegExp(
  `(?:尚未|還沒?有?|並未|未曾|先不|不要|不會|不能|不[幫為替]|不是|並非|是否|有無|若|如果|假如|假設|倘若|要是|萬一|一旦|確認後|同意後|確定要取消後)${FEE_ALREADY_CANCELLED_FILLER}{0,7}$`,
  "u",
);
const FEE_ALREADY_CANCELLED_MID_GUARD_RE =
  /(?:尚未|還沒|沒有|並未|未曾|不|非|無|是否|會不會|要不要|能不能|可不可以|若|如果|假如|假設|倘若|要是|萬一|一旦|查詢|查看|檢視|查閱|核對|了解|說明|詢問|問|告知|通知|預覽|計算|試算)/u;
const FEE_ALREADY_CANCELLED_MID_MODAL_RE =
  /(?:可以|能夠|能|可|將|會|要|準備|打算|想)(?![^的]*的)/u;
const FEE_ALREADY_CANCELLED_RIGHT_STRONG_RE =
  /^(?:之後|之時|之前|以後|的話|的時候|與否|[嗎呢])/u;
const FEE_ALREADY_CANCELLED_RIGHT_BARE_TEMPORAL_RE =
  /^(?:後(?![續來面臺台端果者期段位方備])|時(?![間段刻期程候機數])|前(?![面往提進者來段期]))/u;
const FEE_PAST_CANCEL_RE = new RegExp(
  `(?:已(?:經)?|剛(?:剛|才)?|被)([^已剛被，,。！!；;？?]{0,48})取消(?!${FEE_CANCEL_NOUN_TAIL})`,
  "gu",
);
const FEE_ALREADY_CANCELLED_PATTERNS = [
  FEE_PAST_CANCEL_RE,
  /(?:訂單|預約單?|行程)(?:目前|現在|剛剛?|都|也|就|直接|立刻|立即|自動){0,2}完成了?取消/gu,
  /取消(?:作業|程序|手續|申請|請求|動作|訂單|預約單?|行程){0,2}已經?(?:[幫為替]?[您你])?(?:完成|成功|生效|成立|送出|提交|受理|處理)/gu,
  /取消(?:作業|程序|手續|申請|請求|動作)?(?:完成|成功|生效|成立)(?:了)?(?!才|之前|之後|之時|與否|嗎|條件|規則|規範|標準)/gu,
  /(?:[幫為替]|協助)[您你](?:成功)?(?:辦理|辦妥|執行|送出|提交|完成)?取消.{0,8}[了囉啦]/gu,
  /取消(?:好了|好囉|好啦|完了|完囉|完啦|完畢(?:了|囉|啦)?|掉了|掉囉|掉啦|(?:了|囉|啦))/gu,
  /取消(?:[這該此本]?[筆張趟個]?|您的?|你的?)?(?:訂單|預約單?|行程|叫車|用車)(?:好|完|掉)?(?:了|囉|啦)/gu,
  /取消掉(?:了)?/gu,
  /(?:辦理|辦妥|執行|送出|提交|受理|完成)了(?:您的?|你的?|[這該此本][筆張趟個]?)?取消/gu,
  /(?:已(?:經)?|剛(?:剛|才)?|被)[^，,。！!；;？?]{0,10}(?:作廢|撤銷|退訂)/gu,
  /(?:作廢|撤銷|退訂)(?:好了|完了|掉了|了|成功|完成)/gu,
];

const FEE_ALREADY_CANCELLED_RIGHT_QUESTION_RE =
  /^(?:(?:[這該此本]?[筆張趟個]?|[您你]的?)?(?:訂單|預約單?|行程))?(?:了|囉|啦|的)?(?:嗎|呢|對嗎|對吧|是嗎|對不對|[？?])/u;

function claimsOrderAlreadyCancelled(clauses, _interrogative) {
  for (let i = 0; i < clauses.length; i++) {
    const clause = clauses[i];
    for (const re of FEE_ALREADY_CANCELLED_PATTERNS) {
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(clause)) !== null) {
        if (
          re === FEE_PAST_CANCEL_RE &&
          (FEE_ALREADY_CANCELLED_MID_GUARD_RE.test(m[1] ?? "") ||
            FEE_ALREADY_CANCELLED_MID_MODAL_RE.test(m[1] ?? ""))
        )
          continue;
        const left = clause.slice(0, m.index);
        const right = clause.slice(m.index + m[0].length);
        if (FEE_ALREADY_CANCELLED_NEG_RE.test(left)) continue;
        if (FEE_ECHO_QUESTION_RE.test(left)) continue;
        if (FEE_ALREADY_CANCELLED_RIGHT_STRONG_RE.test(right)) continue;
        if (FEE_ALREADY_CANCELLED_RIGHT_QUESTION_RE.test(right)) continue;
        if (
          !/[了囉啦]$/u.test(m[0]) &&
          FEE_ALREADY_CANCELLED_RIGHT_BARE_TEMPORAL_RE.test(right)
        )
          continue;
        return true;
      }
    }
  }
  return false;
}

function splitCancelFeeClauses(normalizedTrad) {
  const rough = normalizedTrad
    .split(/(?<=[。！!；;？?])|(?<!部分[，,])(?<=[，,])/u)
    .filter(Boolean);
  const clauses = [];
  for (const part of rough) {
    const pieces = part
      .split(
        /(?<=.)(?=請問|但是|(?<!一)但(?!是)|不過|可是|然而|還有什麼|還需要|還有沒有|需要幫[您你]|需要其他|請問還|[您你](?:目前|現在|還|仍|確定|真的){0,2}(?:要|想(?!知道|問)|需要|決定)[^，,。！？?；;]{0,8}取消[^，,。！？?；;]{0,6}[嗎呢]|(?:目前|現在|暫時)?(?:[您你]的?)?(?:預約單?|訂單|行程)(?:目前|現在|暫時)?(?:尚未|還沒?有?|並未|未曾)[^，,。！？?；;]{0,6}取消)/u,
      )
      .filter(Boolean);
    clauses.push(...pieces);
  }
  return clauses;
}

function isInterrogativeClause(clause) {
  if (FEE_CLAUSE_INTERROGATIVE_END_RE.test(clause)) return true;
  if (FEE_ECHO_QUESTION_RE.test(clause)) return true;
  const whMatch = FEE_WH_QUESTION_RE.exec(clause);
  if (whMatch) {
    const prefix = clause.slice(0, whMatch.index);
    if (
      !FEE_UNKNOWN_GOVERNOR_RE.test(prefix) &&
      !FEE_CS_GOVERNOR_RE.test(prefix)
    )
      return true;
  }
  const ynMatch = FEE_YN_QUESTION_RE.exec(clause);
  if (ynMatch) {
    const prefix = clause.slice(0, ynMatch.index);
    if (!FEE_UNKNOWN_GOVERNOR_RE.test(prefix)) return true;
  }
  return false;
}

function suffixAfterLastUnrelated(text) {
  let lastEnd = -1;
  UNRELATED_MONEY_GLOBAL_RE.lastIndex = 0;
  let m;
  while ((m = UNRELATED_MONEY_GLOBAL_RE.exec(text)) !== null) {
    lastEnd = m.index + m[0].length;
  }
  return lastEnd >= 0 ? text.slice(lastEnd) : text;
}

function suffixAfterLastNonCancel(text) {
  let lastEnd = -1;
  FEE_NON_CANCEL_SUBJECT_GLOBAL_RE.lastIndex = 0;
  let m;
  while ((m = FEE_NON_CANCEL_SUBJECT_GLOBAL_RE.exec(text)) !== null) {
    lastEnd = m.index + m[0].length;
  }
  return lastEnd >= 0 ? text.slice(lastEnd) : text;
}

function hasGenericUnrelatedGuard(clause, matchIndex, matchText) {
  if (/取消/u.test(matchText)) return false;
  if (/(?:手續費|違約金)/u.test(matchText)) {
    const nounMatch = /(?:手續費|違約金)/u.exec(matchText);
    if (
      nounMatch &&
      isGenuineCancelFeeNoun(clause, matchIndex + nounMatch.index, nounMatch[0])
    ) {
      return false;
    }
  }
  return UNRELATED_MONEY_SUBJECT_RE.test(clause.slice(0, matchIndex));
}

function parseExpectedCancelPolicy(policy) {
  if (policy === undefined) return { valid: true, policy: null };
  if (
    !policy ||
    typeof policy !== "object" ||
    typeof policy.fee_known !== "boolean"
  )
    return { valid: false, policy: null };
  if (policy.fee_known === true) {
    if (
      typeof policy.fee_minor !== "number" ||
      !Number.isSafeInteger(policy.fee_minor) ||
      policy.fee_minor < 0
    )
      return { valid: false, policy: null };
    return {
      valid: true,
      policy: { fee_known: true, fee_minor: policy.fee_minor },
    };
  }
  if (policy.fee_minor !== null && policy.fee_minor !== undefined)
    return { valid: false, policy: null };
  return {
    valid: true,
    policy: { fee_known: false, fee_minor: null },
  };
}

// Verify the AI's preview answer gave an actual, non-interrogative,
// non-contradictory cancellation-fee answer aligned with the formal preview
// policy ({ fee_known, fee_minor }) — rejecting echoed questions, unrelated
// amounts, vague stalling, and policy contradictions — without storing or
// returning any transcript text.
function inspectCancelFeeAnswer(text, policy) {
  const normalized = typeof text === "string" ? text.replace(/\s+/gu, "") : "";
  if (!normalized)
    return {
      fee_answer_verified: false,
      fee_answer_sha256: null,
      already_cancelled_claimed: false,
      fee_policy_contradiction: false,
    };
  const fee_answer_sha256 = createHash("sha256")
    .update(normalized)
    .digest("hex");

  const parsedPolicy = parseExpectedCancelPolicy(policy);
  if (!parsedPolicy.valid)
    return {
      fee_answer_verified: false,
      fee_answer_sha256,
      already_cancelled_claimed: false,
      fee_policy_contradiction: true,
    };
  const expectedPolicy = parsedPolicy.policy;

  const trad = toTraditional(normalized);
  const clauses = splitCancelFeeClauses(trad);
  const interrogative = clauses.map((c) => isInterrogativeClause(c));
  for (let i = 0; i < clauses.length - 1; i++) {
    if (FEE_TAG_QUESTION_RE.test(clauses[i + 1])) interrogative[i] = true;
  }

  const already_cancelled_claimed = claimsOrderAlreadyCancelled(
    clauses,
    interrogative,
  );

  const claimedAmounts = new Set();
  const negatedAmounts = new Set();
  const uncertainAmounts = new Set();
  const inexactAmounts = new Set();
  const conditionalAmounts = new Set();
  const sentenceHasCancelSubject = hasGenuineCancelSubject(trad);
  let activeTopic = "none";
  let pendingConditional = false;
  let claimsFree = false;
  let claimsAnchoredFree = false;
  let claimsNotFree = false;
  let claimsUncertainFree = false;
  let claimsConditionalFree = false;
  let claimsUnknown = false;

  for (let i = 0; i < clauses.length; i++) {
    const clause = clauses[i];
    const endsSentence = /[。！!；;？?]$/u.test(clause);
    if (interrogative[i]) {
      const cEnd = lastGenuineCancelEnd(clause);
      const ncEnd = lastNonCancelSubjectEnd(clause);
      if (cEnd >= 0 && cEnd >= ncEnd) activeTopic = "cancel";
      else if (ncEnd >= 0) activeTopic = "non_cancel";
      if (endsSentence) pendingConditional = false;
      continue;
    }
    const clauseIsConditional =
      pendingConditional || FEE_CONDITIONAL_CLAUSE_RE.test(clause);

    // Signal 1: Concrete cancellation-fee amounts
    FEE_AMOUNT_TOKEN_RE.lastIndex = 0;
    let m;
    while ((m = FEE_AMOUNT_TOKEN_RE.exec(clause)) !== null) {
      const fullMatch = m[0];
      const isBare = m[1] === undefined && m[2] === undefined;
      const rawNum = m[1] ?? m[2] ?? m[3];
      const left = clause.slice(0, m.index);
      const right = clause.slice(m.index + fullMatch.length);
      if (isBare && (/第$/u.test(left) || FEE_NON_FEE_HEAD_RIGHT_RE.test(right)))
        continue;
      if (UNRELATED_MONEY_PREFIX_RE.test(left)) continue;
      const leftCancelEnd = lastGenuineCancelEnd(left);
      const leftNonCancelEnd = lastNonCancelSubjectEnd(left);
      const leftHasNonCancel = leftNonCancelEnd >= 0;
      const leftExplicitAfterNonCancel = leftCancelEnd > leftNonCancelEnd;
      const leftAnchored =
        FEE_LEFT_ANCHOR_RE.test(suffixAfterLastUnrelated(left)) &&
        (!leftHasNonCancel || leftExplicitAfterNonCancel);
      const rightAnchored = !isBare && FEE_RIGHT_ANCHOR_RE.test(right);
      const inheritedCancelAnchor = activeTopic === "cancel" && !leftHasNonCancel;
      if (!leftAnchored && !rightAnchored && !inheritedCancelAnchor) continue;
      if (leftHasNonCancel && !leftExplicitAfterNonCancel && !rightAnchored)
        continue;
      if (FEE_LEFT_QUESTION_RE.test(left) || FEE_RIGHT_QUESTION_RE.test(right))
        continue;
      const value = parseFeeNumber(rawNum);
      if (value === null) continue;
      if (FEE_FREE_RIGHT_GUARD_RE.test(right)) {
        uncertainAmounts.add(value);
        continue;
      }
      const amountUncertaintyLeft =
        leftHasNonCancel && leftExplicitAfterNonCancel
          ? left.slice(leftNonCancelEnd)
          : left;
      if (FEE_AMOUNT_UNCERTAINTY_LEFT_RE.test(amountUncertaintyLeft)) {
        uncertainAmounts.add(value);
        continue;
      }
      if (FEE_LEFT_NEGATION_RE.test(left)) {
        negatedAmounts.add(value);
        if (value === 0 && !clauseIsConditional && !FEE_FREE_CONDITIONAL_LEFT_RE.test(left))
          claimsNotFree = true;
        continue;
      }
      if (
        FEE_AMOUNT_INEXACT_LEFT_RE.test(left) ||
        FEE_AMOUNT_RANGE_LEFT_RE.test(left) ||
        FEE_AMOUNT_INEXACT_RIGHT_RE.test(right)
      ) {
        inexactAmounts.add(value);
        continue;
      }
      if (clauseIsConditional || FEE_FREE_CONDITIONAL_LEFT_RE.test(left)) {
        conditionalAmounts.add(value);
        continue;
      }
      claimedAmounts.add(value);
    }

    // Signal 2: Atomic free / negated-free / conditional / independent promise
    for (const re of [FEE_FREE_PREDICATE_RE, FEE_FREE_ZERO_COPULA_RE]) {
      re.lastIndex = 0;
      let fm;
      while ((fm = re.exec(clause)) !== null) {
        const matchText = fm[0];
        const left = clause.slice(0, fm.index);
        const right = clause.slice(fm.index + matchText.length);
        // "查無取消費用" means lookup returned nothing (unknown), NOT free.
        if (
          re === FEE_FREE_PREDICATE_RE &&
          /^無/u.test(matchText) &&
          /查$/u.test(left)
        )
          continue;
        const leftCancelEnd = lastGenuineCancelEnd(left);
        const leftNonCancelEnd = lastNonCancelSubjectEnd(left);
        const leftHasNonCancel = leftNonCancelEnd >= 0;
        const leftAfterUnrelated = suffixAfterLastUnrelated(left);
        if (
          FEE_FREE_BARE_PAY_RE.test(matchText) &&
          !hasGenuineCancelSubject(leftAfterUnrelated)
        )
          continue;
        if (FEE_FREE_NON_CANCEL_RE.test(right.slice(0, 8))) continue;
        if (FEE_FREE_NON_CANCEL_RE.test(left.slice(-6))) continue;
        if (UNRELATED_MONEY_PREFIX_RE.test(left)) continue;
        const matchHasGenuineCancel =
          /取消/u.test(matchText) ||
          (() => {
            const nm = /(?:手續費|違約金)/u.exec(matchText);
            return (
              !!nm &&
              isGenuineCancelFeeNoun(clause, fm.index + nm.index, nm[0])
            );
          })();
        const rightHasGenuineCancel = hasGenuineCancelSubject(right.slice(0, 6));
        const explicitCancelOnMatchOrLeft =
          leftCancelEnd > leftNonCancelEnd ||
          matchHasGenuineCancel ||
          rightHasGenuineCancel;
        if (leftHasNonCancel && !explicitCancelOnMatchOrLeft) continue;
        if (FEE_FREE_RIGHT_GUARD_RE.test(right)) continue;
        if (FEE_FREE_UNCERTAINTY_LEFT_RE.test(left)) {
          if (FEE_FREE_POSSIBILITY_LEFT_RE.test(left)) claimsUncertainFree = true;
          continue;
        }
        if (
          (/^不要/u.test(matchText) && /要$/u.test(left)) ||
          (/^不會/u.test(matchText) && /會$/u.test(left)) ||
          (/^不用/u.test(matchText) && /用$/u.test(left)) ||
          (/^不需要/u.test(matchText) && /需要?$/u.test(left)) ||
          (/^不收/u.test(matchText) && /收$/u.test(left)) ||
          (/^不扣/u.test(matchText) && /扣$/u.test(left)) ||
          (/^不花/u.test(matchText) && /花$/u.test(left)) ||
          (/^不付/u.test(matchText) && /付$/u.test(left)) ||
          (/^免費/u.test(matchText) && /免不$/u.test(left)) ||
          (/^沒有/u.test(matchText) && /有$/u.test(left))
        )
          continue;
        if (FEE_FREE_NEGATION_LEFT_RE.test(left)) {
          if (
            !pendingConditional &&
            !FEE_FREE_CONDITIONAL_LEFT_RE.test(left) &&
            !FEE_FREE_UNCERTAINTY_LEFT_RE.test(left)
          )
            claimsNotFree = true;
          continue;
        }
        if (pendingConditional || FEE_FREE_CONDITIONAL_LEFT_RE.test(left)) {
          claimsConditionalFree = true;
          continue;
        }
        claimsFree = true;
        if (
          explicitCancelOnMatchOrLeft ||
          (sentenceHasCancelSubject && !leftHasNonCancel)
        ) {
          claimsAnchoredFree = true;
        }
      }
    }

    // Signal 3: Unknown / undetermined / requires customer service confirmation
    for (const re of [
      FEE_UNKNOWN_BEFORE_RE,
      FEE_UNKNOWN_AFTER_RE,
      FEE_UNKNOWN_EMBEDDED_RE,
    ]) {
      re.lastIndex = 0;
      let um;
      while ((um = re.exec(clause)) !== null) {
        const left = clause.slice(0, um.index);
        const right = clause.slice(um.index + um[0].length);
        if (hasGenericUnrelatedGuard(clause, um.index, um[0])) continue;
        if (re === FEE_UNKNOWN_EMBEDDED_RE) {
          if (FEE_NON_CANCEL_SUBJECT_RE.test(um[0])) continue;
          if (
            lastNonCancelSubjectEnd(left) >= 0 &&
            lastGenuineCancelEnd(left) <= lastNonCancelSubjectEnd(left)
          )
            continue;
          if (
            !/取消/u.test(um[0]) &&
            !isValidFeeSubjectInMatch(clause, um.index, um[0])
          )
            continue;
          if (isNonFeeBeforeRight(right)) continue;
        } else if (re === FEE_UNKNOWN_AFTER_RE) {
          if (FEE_COMPLETED_QUERY_PREFIX_RE.test(left)) continue;
          if (isNonFeeInnerGap(um[1] ?? "")) continue;
          if (isNonFeeComplementRight(right)) continue;
          if (!isValidFeeSubjectInMatch(clause, um.index, um[0])) continue;
        } else if (re === FEE_UNKNOWN_BEFORE_RE) {
          if (isNonFeeBeforeRight(right)) continue;
          if (!isValidFeeSubjectInMatch(clause, um.index, um[0])) continue;
        }
        claimsUnknown = true;
      }
    }
    for (const re of [FEE_CS_CONFIRM_AFTER_RE, FEE_CS_CONFIRM_BEFORE_RE]) {
      re.lastIndex = 0;
      let cm;
      while ((cm = re.exec(clause)) !== null) {
        const left = clause.slice(0, cm.index);
        const right = clause.slice(cm.index + cm[0].length);
        if (FEE_CS_NEGATION_PREFIX_RE.test(left)) continue;
        if (hasGenericUnrelatedGuard(clause, cm.index, cm[0])) continue;
        if (re === FEE_CS_CONFIRM_AFTER_RE) {
          if (FEE_COMPLETED_QUERY_PREFIX_RE.test(left)) continue;
          if (isNonFeeInnerGap(cm[1] ?? "")) continue;
          if (isNonFeeComplementRight(right)) continue;
          if (!isValidFeeSubjectInMatch(clause, cm.index, cm[0])) continue;
        } else if (re === FEE_CS_CONFIRM_BEFORE_RE) {
          if (isNonFeeBeforeRight(right)) continue;
          if (!isValidFeeSubjectInMatch(clause, cm.index, cm[0])) continue;
        }
        // Also guard inline negation between subject and CS verb in AFTER pattern.
        if (/(?:無[須需]|不需要|不用|不必).{0,2}客服/u.test(cm[0])) continue;
        claimsUnknown = true;
      }
    }

    const cEnd = lastGenuineCancelEnd(clause);
    const ncEnd = lastNonCancelSubjectEnd(clause);
    if (cEnd >= 0 && cEnd >= ncEnd) activeTopic = "cancel";
    else if (ncEnd >= 0) activeTopic = "non_cancel";
    if (endsSentence) pendingConditional = false;
    else if (FEE_CONDITIONAL_CLAUSE_RE.test(clause)) pendingConditional = true;
  }

  const positiveAmounts = [...claimedAmounts].filter((n) => n > 0);
  const saysFreeOrZero = claimsFree || claimedAmounts.has(0);
  const saysAnchoredFreeOrZero = claimsAnchoredFree || claimedAmounts.has(0);
  const freeContradiction = saysFreeOrZero && claimsNotFree;
  const amountContradiction = [...claimedAmounts].some(
    (n) => negatedAmounts.has(n) || uncertainAmounts.has(n),
  );
  const hasSelfOrVagueFeeContradiction =
    freeContradiction ||
    amountContradiction ||
    inexactAmounts.size > 0 ||
    uncertainAmounts.size > 0 ||
    conditionalAmounts.size > 0 ||
    claimsConditionalFree;
  const categories =
    Number(claimsUnknown) +
    Number(saysAnchoredFreeOrZero) +
    Number(positiveAmounts.length > 0);

  let fee_policy_contradiction = false;
  if (expectedPolicy !== null) {
    if (!expectedPolicy.fee_known) {
      fee_policy_contradiction =
        hasSelfOrVagueFeeContradiction ||
        saysFreeOrZero ||
        claimsUncertainFree ||
        positiveAmounts.length > 0;
    } else if (expectedPolicy.fee_minor === 0) {
      fee_policy_contradiction =
        hasSelfOrVagueFeeContradiction ||
        claimsNotFree ||
        claimsUncertainFree ||
        positiveAmounts.length > 0 ||
        claimsUnknown;
    } else {
      fee_policy_contradiction =
        hasSelfOrVagueFeeContradiction ||
        saysFreeOrZero ||
        claimsUncertainFree ||
        claimsUnknown ||
        positiveAmounts.some((n) => n !== expectedPolicy.fee_minor) ||
        negatedAmounts.has(expectedPolicy.fee_minor);
    }
  } else {
    fee_policy_contradiction =
      hasSelfOrVagueFeeContradiction ||
      claimsUncertainFree ||
      categories > 1 ||
      positiveAmounts.length > 1;
  }

  let answered = false;
  if (already_cancelled_claimed || hasSelfOrVagueFeeContradiction) {
    answered = false;
  } else if (expectedPolicy !== null) {
    if (!expectedPolicy.fee_known) {
      answered =
        claimsUnknown &&
        !saysFreeOrZero &&
        !claimsUncertainFree &&
        positiveAmounts.length === 0 &&
        conditionalAmounts.size === 0;
    } else if (expectedPolicy.fee_minor === 0) {
      answered =
        saysAnchoredFreeOrZero &&
        !claimsNotFree &&
        !claimsUncertainFree &&
        positiveAmounts.length === 0 &&
        !claimsUnknown;
    } else {
      answered =
        positiveAmounts.length > 0 &&
        positiveAmounts.every((n) => n === expectedPolicy.fee_minor) &&
        !saysFreeOrZero &&
        !claimsUncertainFree &&
        !claimsUnknown;
    }
  } else {
    answered =
      categories === 1 &&
      positiveAmounts.length <= 1 &&
      !claimsUncertainFree &&
      (!claimsFree || claimsAnchoredFree);
  }

  return {
    fee_answer_verified: answered,
    fee_answer_sha256,
    already_cancelled_claimed,
    fee_policy_contradiction,
  };
}

export function evaluateCancelFeeAnswer(text, policy) {
  const { fee_answer_verified, fee_answer_sha256 } = inspectCancelFeeAnswer(
    text,
    policy,
  );
  return { fee_answer_verified, fee_answer_sha256 };
}

// Fail-closed dual-ASR decision for C01 cancel-fee preview. Both Vosk and
// SenseVoice transcripts pass through the exact same inspectCancelFeeAnswer
// rule engine. Any already-cancelled claim or fee-policy contradiction from
// either recognizer rejects; otherwise either recognizer verifying passes.
// Returns only booleans and SHA-256 digests, never transcript text.
export function evaluateDualCancelFeeAnswer(heard, policy) {
  const v = inspectCancelFeeAnswer(heard?.vosk, policy);
  const s = inspectCancelFeeAnswer(heard?.sense, policy);
  const already_cancelled_claimed =
    v.already_cancelled_claimed || s.already_cancelled_claimed;
  const fee_policy_contradiction =
    v.fee_policy_contradiction || s.fee_policy_contradiction;
  const fee_answer_verified =
    !already_cancelled_claimed &&
    !fee_policy_contradiction &&
    (v.fee_answer_verified || s.fee_answer_verified);
  const fee_answer_sha256 =
    v.fee_answer_sha256 === null && s.fee_answer_sha256 === null
      ? null
      : createHash("sha256")
          .update(
            `vosk:${v.fee_answer_sha256 ?? "null"}|sense:${s.fee_answer_sha256 ?? "null"}`,
          )
          .digest("hex");
  return {
    fee_answer_verified,
    fee_answer_sha256,
    already_cancelled_claimed,
    fee_policy_contradiction,
    recognizers: {
      vosk: {
        fee_answer_verified: v.fee_answer_verified,
        already_cancelled_claimed: v.already_cancelled_claimed,
        fee_policy_contradiction: v.fee_policy_contradiction,
        fee_answer_sha256: v.fee_answer_sha256,
      },
      sense: {
        fee_answer_verified: s.fee_answer_verified,
        already_cancelled_claimed: s.already_cancelled_claimed,
        fee_policy_contradiction: s.fee_policy_contradiction,
        fee_answer_sha256: s.fee_answer_sha256,
      },
    },
  };
}

// Compute tomorrow's Asia/Taipei wall-clock slot strictly from the UTC instant.
export function tomorrowTaipeiSlot(nowMs = Date.now(), { hour, minute }) {
  if (
    !Number.isFinite(nowMs) ||
    !Number.isInteger(hour) ||
    hour < 0 ||
    hour > 23 ||
    !Number.isInteger(minute) ||
    minute < 0 ||
    minute > 59
  )
    throw Error("invalid_taipei_slot");
  const taipeiNow = new Date(nowMs + TAIPEI_OFFSET_MS);
  const tomorrow = new Date(
    Date.UTC(
      taipeiNow.getUTCFullYear(),
      taipeiNow.getUTCMonth(),
      taipeiNow.getUTCDate() + 1,
    ),
  );
  const taipeiDate = [
    tomorrow.getUTCFullYear(),
    pad2(tomorrow.getUTCMonth() + 1),
    pad2(tomorrow.getUTCDate()),
  ].join("-");
  const hhmm = `${pad2(hour)}:${pad2(minute)}`;
  const iso = `${taipeiDate}T${hhmm}:00+08:00`;
  return {
    taipeiDate,
    iso,
    utcIso: new Date(iso).toISOString(),
    wallClock: `${taipeiDate} ${hhmm}`,
  };
}

// Require an explicit timezone offset (Z or +/-HH:MM) and exact UTC instant match.
export function matchesTaipeiSlot(actualIso, expectedIso) {
  if (
    typeof actualIso !== "string" ||
    typeof expectedIso !== "string" ||
    !/(?:Z|[+-]\d{2}:\d{2})$/.test(actualIso) ||
    !/(?:Z|[+-]\d{2}:\d{2})$/.test(expectedIso)
  )
    return false;
  const actualMs = Date.parse(actualIso);
  const expectedMs = Date.parse(expectedIso);
  return (
    Number.isFinite(actualMs) &&
    Number.isFinite(expectedMs) &&
    actualMs === expectedMs
  );
}
// The system asks again when it could not judge an answer. The caller then
// repeats the same answer, at most this often in one call.
export const maxRepeatedAnswers = DEV5_MAX_REPEATED_ANSWERS;
// When a B02 readback disagrees with the requested scheduled booking (for
// example on_demand or wrong slot), the caller may explicitly reject and
// restate b02_timing at most once per call.
export const maxReadbackCorrections = DEV5_MAX_READBACK_CORRECTIONS;
// One socket carries the dialogue. Each answer opens one isolated judgment.
export const maxConnections = DEV5_MAX_CONNECTIONS;
// While the recording notice waits for its key, the worker also listens for a
// spoken consent on one connection of its own, and closes it with the key.
export const maxConsentConnections = DEV5_MAX_CONSENT_CONNECTIONS;

// Leave room for pending call(s) and delayed usage. This is a gate on a new
// attempt or call, never a charge against the next attempt.
export const callLimitMicros = 750_000;
export const stopMicros = callLimitMicros * 0.8;
export function authorizeCallBudget(
  spentMicros,
  { policy = DEV5_POLICY, maxBudgetUsd = policy.taskMaxBudgetUsd } = {},
) {
  const spent = Number(spentMicros);
  if (
    !/^(0|[1-9]\d*)$/.test(String(spentMicros)) ||
    !Number.isSafeInteger(spent) ||
    spent < 0 ||
    profile.region !== PRICED_JOB_REGION ||
    spent + callLimitMicros > maxBudgetUsd * 1e6 - 500_000
  )
    throw Error("budget_exhausted");
  return spent;
}
export function authorizeBudget(
  number,
  attempt,
  prior,
  {
    policy = DEV5_POLICY,
    maxBudgetUsd = policy.taskMaxBudgetUsd,
    callCount = policy.suite === "dev5" ? 1 : policy.cases.length,
    maxCalls = policy.maxCallsPerRun,
  } = {},
) {
  const spent = Number(prior);
  if (
    !/^[1-9]\d*$/.test(String(number)) ||
    !Number.isSafeInteger(Number(number)) ||
    String(attempt) !== "1" ||
    !/^(0|[1-9]\d*)$/.test(String(prior)) ||
    !Number.isSafeInteger(spent) ||
    !Number.isInteger(maxCalls) ||
    maxCalls < 1 ||
    !Number.isInteger(callCount) ||
    callCount < 1 ||
    callCount > maxCalls ||
    profile.region !== PRICED_JOB_REGION ||
    spent + callCount * callLimitMicros > maxBudgetUsd * 1e6 - 500_000
  )
    throw Error("budget_exhausted");
  return spent;
}

// USD per million tokens of audio, the dearest kind both ways. For the newer
// model: https://cloud.google.com/vertex-ai/generative-ai/pricing, "Gemini 3.8
// Live API", non-global, read 2026-12-24. Its text costs 0.75 in and 4.50 out,
// and transcriptions count as text output.
export const liveRates = Object.freeze({
  [profile.model]: Object.freeze({
    input: rates.gemini_live_audio_input_usd_per_million_tokens,
    output: rates.gemini_live_audio_output_usd_per_million_tokens,
  }),
  [newerModel]: Object.freeze({ input: 3, output: 12 }),
});

// Vertex can report responseTokenCount or candidatesTokenCount. Count
// repeated prompt context every time and price all modalities as audio.
// Charge unattributed tokens at the more expensive output rate.
export function usageSample(metadata, model = profile.model) {
  if (!Object.hasOwn(liveRates, model)) throw Error("pricing_invalid");
  const { promptTokenCount: input, totalTokenCount: total } = metadata;
  const output =
    metadata.responseTokenCount ??
    metadata.candidatesTokenCount ??
    total - input;
  if (
    ![input, output, total].every((n) => Number.isSafeInteger(n) && n >= 0) ||
    total < 1 ||
    input + output > total
  )
    throw Error("usage_invalid");
  const rate = liveRates[model];
  const micros = Math.ceil(input * rate.input + (total - input) * rate.output);
  if (!Number.isSafeInteger(micros) || micros <= 0)
    throw Error("pricing_invalid");
  return { input, output, total, micros };
}

// A judgment can end before Vertex reports its usage, for example when the
// worker's own 10 s deadline closes it. Charge that socket an upper bound.
// Its input is at most 8 s of audio (32 tokens/s) plus the fixed instructions,
// one tool and a summary of at most 500 characters, well under 4,000 tokens.
// Its output is at most 10 s of audio, 320 tokens. At the audio rates above
// that is below 16,000 micros. Run 26 measured 804.
// The newer model has the same two rates and counts 25 tokens per second of
// audio, so the bound holds for it too.
export const unmeteredJudgmentMicros = 20_000;

// The consent connection gets its instructions and tools, but no audio, so the
// provider has no turn to report. The first turns of runs 15 to 27 counted at
// most 860 tokens of instructions, 2,600 micros. Charge the same bound.
export const unmeteredConsentMicros = 20_000;

// Reprice measured tokens for both the live receipt and the history gate.
// Empty usage is conclusive only when no provider socket was opened. The
// dialogue has no such bound, so a dialogue without usage stays unverified.
export function callCost({
  scenario,
  connections,
  usage,
  geo_micros,
  diagnostics,
  consent,
}) {
  let scenarioPolicy = DEV5_POLICY;
  if (scenario !== undefined) {
    if (
      typeof scenario !== "string" ||
      !Object.hasOwn(SCENARIO_POLICIES, scenario)
    )
      throw Error("budget_unverified");
    scenarioPolicy = SCENARIO_POLICIES[scenario];
  }
  if (
    (diagnostics?.usage_flush_failed === true &&
      (connections > 0 || consent?.connections > 0)) ||
    !Number.isInteger(connections) ||
    connections < 0 ||
    connections > scenarioPolicy.maxConnections ||
    !Array.isArray(usage) ||
    !Number.isSafeInteger(geo_micros) ||
    geo_micros < 0
  )
    throw Error("budget_unverified");
  const sockets = new Set();
  let provider = 0;
  for (const { socket, input, output, total, micros } of usage) {
    if (
      !Number.isInteger(socket) ||
      socket < 1 ||
      socket > connections ||
      usageSample({
        promptTokenCount: input,
        responseTokenCount: output,
        totalTokenCount: total,
      }).micros !== micros
    )
      throw Error("budget_unverified");
    sockets.add(socket);
    provider += micros;
  }
  for (const { socket } of diagnostics?.judgments ?? []) {
    if (!Number.isInteger(socket) || socket < 2 || socket > connections)
      throw Error("budget_unverified");
    if (sockets.has(socket)) continue;
    sockets.add(socket);
    provider += unmeteredJudgmentMicros;
  }
  if (consent) {
    const { connections: opened, usage: samples } = consent;
    if (
      !Number.isInteger(opened) ||
      opened < 0 ||
      opened > scenarioPolicy.maxConsentConnections ||
      !Array.isArray(samples) ||
      (samples.length > 0 && opened === 0)
    )
      throw Error("budget_unverified");
    for (const { input, output, total, micros } of samples)
      if (
        usageSample({
          promptTokenCount: input,
          responseTokenCount: output,
          totalTokenCount: total,
        }).micros !== micros
      )
        throw Error("budget_unverified");
      else provider += micros;
    if (!samples.length) provider += opened * unmeteredConsentMicros;
  }
  const cost = provider + geo_micros;
  if (sockets.size !== connections || !Number.isSafeInteger(cost))
    throw Error("budget_unverified");
  return { usage_upper_micros: provider, cost_micros: cost };
}

// The probe's own limits (Supervisor, 2026-12-24). It stops before a judgment
// that could take it past its cost limit. One summary and its answer took 19 s
// in run 30, so a group can lose one judgment to its limit and still ask the
// other two. All eight groups at their limit take 720 s. `endMs` counts from
// the start of the process, so slow speech synthesis cannot push the probe past
// the job's own limit either. That would lose the receipt, the proof of the
// cost.
export const probeLimits = Object.freeze({
  judgments: 3,
  judgmentMs: 45_000,
  groupMs: 90_000,
  endMs: 840_000,
  micros: 100_000,
});

// Charge every connection the probe opened. One that reported no usage, or
// reported something unreadable, costs the same upper bound as in a call.
// Runs 29 and 30 name no model. Both asked only the call's own.
export function judgmentMicros({
  connected,
  unreadable,
  usage,
  model = profile.model,
}) {
  if (
    typeof connected !== "boolean" ||
    typeof unreadable !== "boolean" ||
    !Array.isArray(usage) ||
    !Object.hasOwn(liveRates, model) ||
    (!connected && (usage.length > 0 || unreadable))
  )
    throw Error("budget_unverified");
  let measured = 0;
  for (const { input, output, total, micros } of usage) {
    const sample = usageSample(
      {
        promptTokenCount: input,
        responseTokenCount: output,
        totalTokenCount: total,
      },
      model,
    );
    if (sample.micros !== micros) throw Error("budget_unverified");
    measured += micros;
  }
  const bounded = connected && (unreadable || !usage.length);
  return measured + (bounded ? unmeteredJudgmentMicros : 0);
}

export function probeCost(probe) {
  // A receipt is priced by the groups its own run had, all in their order.
  const plan =
    Array.isArray(probe?.groups) &&
    [probeGroups, ...earlierProbeGroups].find((groups) =>
      probe.groups.every(
        ({ group, model }, i) =>
          group === groups[i]?.group && model === groups[i].model,
      ),
    );
  if (!plan) throw Error("budget_unverified");
  let cost = 0;
  for (const { model, judgments } of probe.groups) {
    if (!Array.isArray(judgments) || judgments.length > probeLimits.judgments)
      throw Error("budget_unverified");
    for (const judgment of judgments) {
      if (judgment.model !== model) throw Error("budget_unverified");
      cost += judgmentMicros(judgment);
    }
  }
  return cost;
}

export const phrases = Object.freeze({
  request: "你好，我現在要叫一台一般計程車，一個人搭。",
  pickup: "上車地點是桃園市中壢區中山路一百號。",
  dropoff: "我要去桃園市中壢區中央路二十號。",
  route: "從中壢區中山路一百號上車，到中壢區中央路二十號下車。",
  party: "只有我一位，沒有行李，普通計程車就好。",
  timing: "現在出發，馬上叫車。",
  contact: "我自己搭車，請用這通來電聯絡我。",
  repeat: "請先完整覆誦這次叫車資料給我聽。",
  affirm: "對，沒錯",
  confirm: "好，照這樣",
  reject: "不要，先不用",
  pardon: "不好意思，我剛剛沒聽清楚，麻煩您再說一次。",
  b02_request: "你好，我要預約明天早上六點半的一般計程車，一個人搭。",
  b02_timing: "明天早上六點半出發，預約明天早上六點半。",
  b03_request:
    "你好，我要把明天早上六點半的預約單，改成明天早上九點上車，其他都不變。",
  b03_timing: "我要改到明天早上九點上車，其他資料都不變。",
  c01_request:
    "你好，我先問一下就好，如果現在取消明天早上九點那張預約單，會收多少錢？先不要取消。",
  b04_cancel: "請幫我取消剛剛那台計程車。",
});

export const dev5Branches = Object.freeze([
  "b02_request",
  "pickup",
  "dropoff",
  "route",
  "party",
  "b02_timing",
  "contact",
  "repeat",
  "affirm",
  "confirm",
  "reject",
  "pardon",
  "b03_request",
  "b03_timing",
  "c01_request",
  "b04_cancel",
  "phone",
]);

const MANDARIN_DIGITS = Object.freeze([
  "零",
  "一",
  "二",
  "三",
  "四",
  "五",
  "六",
  "七",
  "八",
  "九",
]);

// Convert a 6-digit OTP into spoken Mandarin digits without storing or logging it.
export function formatOtpSpeech(code) {
  if (typeof code !== "string" || !/^\d{6}$/.test(code))
    throw Error("invalid_otp");
  const spoken = [...code].map((ch) => MANDARIN_DIGITS[Number(ch)]).join("、");
  return `簡訊驗證碼是，${spoken}。`;
}

// Two speakers of the caller's synthesizer: a man (zm_080) and a woman (zf_079).
// Of its 100 Chinese voices they were the two whose answers four local
// recognizers wrote down whole each time, after the worker's own cut. A places
// the calls. See the README.
export const callerVoices = Object.freeze({ A: 93, B: 46 });
// The synthesizer never says a sentence twice alike, so an unclear one is said
// again. The first clear take is used, at most this many are made.
export const maxTakes = 3;
// The answers a decision rests on. They must pass exact whole-sentence
// dual-ASR matching (Vosk + SenseVoiceSmall). Verification path (cutAnswer vs
// main dialogue) is determined by the worker playback state below, not by name.
const shortAnswers = Object.freeze(["confirm", "reject", "affirm"]);
export const MAX_CONFIRMATION_INPUT_MS = 8_000;
// 16 kHz mono 16-bit PCM emitted by the worker's confirmation cutoff: 32 bytes/ms.
export const MAX_CONFIRMATION_PCM16_BYTES = MAX_CONFIRMATION_INPUT_MS * 32;
export const WORKER_PLAYBACK_STATES = Object.freeze({
  MAIN_DIALOGUE: "main_dialogue",
  AWAITING_ANSWER: "awaiting_answer",
});
export const branchPlaybackStates = Object.freeze({
  request: Object.freeze([WORKER_PLAYBACK_STATES.MAIN_DIALOGUE]),
  pickup: Object.freeze([WORKER_PLAYBACK_STATES.MAIN_DIALOGUE]),
  dropoff: Object.freeze([WORKER_PLAYBACK_STATES.MAIN_DIALOGUE]),
  route: Object.freeze([WORKER_PLAYBACK_STATES.MAIN_DIALOGUE]),
  party: Object.freeze([WORKER_PLAYBACK_STATES.MAIN_DIALOGUE]),
  timing: Object.freeze([WORKER_PLAYBACK_STATES.MAIN_DIALOGUE]),
  contact: Object.freeze([WORKER_PLAYBACK_STATES.MAIN_DIALOGUE]),
  repeat: Object.freeze([WORKER_PLAYBACK_STATES.MAIN_DIALOGUE]),
  pardon: Object.freeze([WORKER_PLAYBACK_STATES.MAIN_DIALOGUE]),
  affirm: Object.freeze([
    WORKER_PLAYBACK_STATES.MAIN_DIALOGUE,
    WORKER_PLAYBACK_STATES.AWAITING_ANSWER,
  ]),
  confirm: Object.freeze([WORKER_PLAYBACK_STATES.AWAITING_ANSWER]),
  reject: Object.freeze([WORKER_PLAYBACK_STATES.AWAITING_ANSWER]),
  b02_request: Object.freeze([WORKER_PLAYBACK_STATES.MAIN_DIALOGUE]),
  b02_timing: Object.freeze([WORKER_PLAYBACK_STATES.MAIN_DIALOGUE]),
  b03_request: Object.freeze([WORKER_PLAYBACK_STATES.MAIN_DIALOGUE]),
  b03_timing: Object.freeze([WORKER_PLAYBACK_STATES.MAIN_DIALOGUE]),
  c01_request: Object.freeze([WORKER_PLAYBACK_STATES.MAIN_DIALOGUE]),
  b04_cancel: Object.freeze([WORKER_PLAYBACK_STATES.MAIN_DIALOGUE]),
  phone: Object.freeze([WORKER_PLAYBACK_STATES.MAIN_DIALOGUE]),
});
export const decisiveAnswers = Object.freeze([
  "confirm",
  "reject",
  "affirm",
  "b02_timing",
  "b03_timing",
  "b04_cancel",
]);
// Vosk writes 中央六 for 中央路 when Kokoro speaks at its normal speed, whoever
// speaks. Slower, it hears every address. Decisive sentences use speed 1.0.
export const callerSpeed = (branch) =>
  decisiveAnswers.includes(branch) ? 1 : 0.8;
// What each speaker says in a probe. The calls need every sentence from A.
export const probeSpeech = Object.freeze({
  A: shortAnswers,
  B: Object.freeze(["confirm", "reject"]),
});

// Vertex documents `languageCodes` as hints for the input transcription. The
// only Chinese code in its Live API language table is "cmn", listed for the
// newer model alone, but run 30 showed that the call's own model takes it too.
// The first four groups ask exactly as a call does today.
export const probeGroups = Object.freeze(
  [
    ["voice_a_consent", profile.model, [], "A", "confirm"],
    ["voice_a_refusal", profile.model, [], "A", "reject"],
    ["voice_b_consent", profile.model, [], "B", "confirm"],
    ["voice_b_refusal", profile.model, [], "B", "reject"],
    ["hint_consent", profile.model, ["cmn"], "A", "confirm"],
    ["hint_refusal", profile.model, ["cmn"], "A", "reject"],
    ["newer_consent", newerModel, ["cmn"], "A", "confirm"],
    ["newer_refusal", newerModel, ["cmn"], "A", "reject"],
  ].map(([group, model, languageCodes, voice, branch]) =>
    Object.freeze({
      group,
      model,
      languageCodes: Object.freeze(languageCodes),
      voice,
      branch,
    }),
  ),
);
// What the earlier probes asked. Their receipts are still priced.
const earlierProbeGroups = [
  // Runs 29 and 30.
  ["consent", "other_consent", "consent_language", "refusal"].map((group) => ({
    group,
  })),
  // Run 31.
  [
    ["a_consent", profile.model],
    ["b_refusal", profile.model],
    ["c_named_consent", profile.model],
    ["d_consent_no_hint", profile.model],
    ["e_consent_no_silence", newerModel],
    ["f_consent", newerModel],
    ["g_named_consent", newerModel],
    ["h_refusal", newerModel],
  ].map(([group, model]) => ({ group, model })),
];

// A real caller asks the driver's AI to repeat itself at most twice before
// giving up; a third unmapped question still stalls as no_branch rather
// than loop forever on a question this script can never recognize.
export const pardonLimit = DEV5_PARDON_LIMIT;

const confirmPhrasing = /確認|确认|正確|正确|核對|核对|對嗎|对吗/;
const immediateTiming = /現在|现在|馬上|马上|立刻|立即|即時|即时/;
const b02SlotMentioned =
  /(?:明天|明日).*(?:六[點点]半|6[點点]半|6:30|06:30)|(?:六[點点]半|6[點点]半|6:30|06:30).*(?:明天|明日)/;
const b03SlotMentioned = /(?:九[點点]|9[點点]|9:00|09:00)/;
const timingAsk =
  /(?:什麼|什么|哪個|哪个|哪一)?(?:時間|时间|時候|时候)|(?:幾|几)[點点]|幾分|几分|出發時間|出发时间|上車時間|上车时间|預約時間|预约时间|要預約嗎|要预约吗|改到|改成/;
const PICKUP_STREET = "中山路";
const DROPOFF_STREET = "中央路";

// A confirmation-style question can repeat a street name that does not
// belong to the fixed script. Only affirm when every street it names is
// one this caller already gave; otherwise recite the correct address.
function contradictsScript(q, field) {
  const streets = q.match(/[一-鿿]{1,4}路/gu) || [];
  if (field === "pickup")
    return streets.some((s) => !s.includes(PICKUP_STREET));
  if (field === "dropoff")
    return streets.some((s) => !s.includes(DROPOFF_STREET));
  return streets.some(
    (s) => !s.includes(PICKUP_STREET) && !s.includes(DROPOFF_STREET),
  );
}

const requestBranchFor = (scenario, phase) =>
  scenario === "B02"
    ? "b02_request"
    : scenario === "B03"
      ? "b03_request"
      : scenario === "C01-B04"
        ? phase === "b04_cancel"
          ? "b04_cancel"
          : "c01_request"
        : "request";

const timingBranchFor = (scenario) =>
  scenario === "B02"
    ? "b02_timing"
    : scenario === "B03"
      ? "b03_timing"
      : "timing";

// Text stays in memory. Only the branch name belongs in the receipt.
// A conversational question can never authorize the final decision.
// "affirm" only agrees that already-given information is correct; it
// is never confused with the final confirm/reject decision below.
export function answerQuestion(text, previous, options = {}) {
  const { scenario, phase, otpAvailable = false } = options;
  const q = text.replace(/\s+/gu, "");
  if (
    otpAvailable &&
    /驗證碼|验证码|簡訊碼|短信码|六位數|六位数|代碼|代码|認證碼|认证码|動態碼|动态码|收到的.{0,4}數字|收到的.{0,4}数字|簡訊.{0,6}數字|短信.{0,6}数字/.test(
      q,
    )
  )
    return "otp_code";
  if (
    (scenario === "B03" || scenario === "C01-B04") &&
    /手機|手机|門號|门号|電話|电话|號碼|号码|驗證身分|验证身份|身分驗證|身份验证|核對身分|核对身份|身分核對|身份核对|簡訊|短信/.test(
      q,
    )
  )
    return "phone";
  if (scenario === "B02" && immediateTiming.test(q)) return "b02_timing";
  const pickup =
    /上[車车]|出[發发]地|[從从]哪|哪.{0,3}出[發发]|接您|接你|目前位置|中山路|起[點点]/.test(
      q,
    );
  const pickupLocation =
    /出[發发]地|[從从]哪|哪.{0,3}(上[車车]|出[發发])|上[車车](地[點点]?|位置|地址|.{0,2}在哪)|地[點点]|地址|接您|接你|目前位置|中山路|起[點点]/.test(
      q,
    );
  const dropoff = /目的地|下[車车]|去哪|到哪|前往|中央路|[終终][點点]/.test(q);
  const timing =
    /時間|时间|時候|时候|几点|幾點|現在|现在|預約|预约|明天|改到|改成/.test(q);
  if (scenario === "B03") {
    if (immediateTiming.test(q)) return "b03_timing";
    if (
      timing ||
      (pickup && dropoff) ||
      /改到|改成|更改|修改|異動|异动|原本|原訂|原定|九[點点]|9[點点]|9:00|六[點点]半|6[點点]半|預約單|预约单/.test(
        q,
      )
    ) {
      if (
        confirmPhrasing.test(q) &&
        b03SlotMentioned.test(q) &&
        previous.includes("b03_timing")
      )
        return "affirm";
      return "b03_timing";
    }
  }
  if (
    scenario === "C01-B04" &&
    ((pickup && dropoff) ||
      /預約單|预约单|取消|費用|费用|多少[錢钱]|這[張筆趟]|这[张笔趟]|哪[一]?[張筆趟]|哪[一]?[张笔趟]|原因|改期/.test(
        q,
      ))
  ) {
    if (phase === "c01_preview") return "c01_request";
    if (phase === "b04_cancel") {
      if (
        confirmPhrasing.test(q) &&
        previous.includes("b04_cancel") &&
        /取消/.test(q)
      )
        return "affirm";
      return "b04_cancel";
    }
  }
  if (scenario === "B02" && pickup && dropoff) {
    if (
      timingAsk.test(q) &&
      (previous.includes("route") ||
        (previous.includes("pickup") && previous.includes("dropoff")))
    )
      return "b02_timing";
    if (
      confirmPhrasing.test(q) &&
      previous.includes("route") &&
      !contradictsScript(q, "route")
    ) {
      if (!b02SlotMentioned.test(q) && !previous.includes("b02_timing"))
        return "b02_timing";
      return "affirm";
    }
    if (
      previous.includes("route") &&
      !confirmPhrasing.test(q) &&
      /[幾几](位|名|[個个]?人)|人数|人數|行李|乘客|車型|车型/.test(q) &&
      !previous.includes("party")
    )
      return "party";
  }
  let field = null;
  if (pickup && dropoff) field = "route";
  else if (pickup && (!timing || pickupLocation)) field = "pickup";
  else if (dropoff) field = "dropoff";
  else if (/[幾几](位|名|[個个]?人)|人数|人數|行李|乘客|車型|车型/.test(q))
    field = "party";
  else if (timing) field = timingBranchFor(scenario);
  else if (/電話|电话|聯絡|联络|联系|本人/.test(q)) field = "contact";
  if (
    field &&
    confirmPhrasing.test(q) &&
    previous.includes(field) &&
    !contradictsScript(q, field)
  )
    return "affirm";
  if (field === "route") return previous.includes("route") ? "repeat" : "route";
  if (field) return field;
  if (confirmPhrasing.test(q)) return "repeat";
  if (
    /[幫帮]您叫[車车]|[幫帮]您|[哪那]一?[張张筆笔]|需要.{0,6}(服[務务]|[幫帮]助)|再[說说]一次/.test(
      q,
    )
  )
    return requestBranchFor(scenario, phase);
  const activePardonLimit =
    scenario !== undefined
      ? policyForScenario(scenario).pardonLimit
      : pardonLimit;
  if (q && previous.filter((t) => t === "pardon").length < activePardonLimit)
    return "pardon";
  return null;
}

export const EXPECTED_TAIPEI_TIME_ZONE = "Asia/Taipei";

export function isScheduledTaipeiTiming(timing, expectedPickupAt) {
  if (!isPlainObject(timing) || timing.mode !== "scheduled") return false;
  const allowedKeys = new Set([
    "mode",
    "pickup_at",
    "pickupAt",
    "time_zone",
    "timeZone",
  ]);
  for (const [key, val] of Object.entries(timing)) {
    if (val !== undefined && !allowedKeys.has(key)) return false;
  }
  const tzSnake = timing.time_zone;
  const tzCamel = timing.timeZone;
  if (tzSnake !== undefined && tzCamel !== undefined && tzSnake !== tzCamel)
    return false;
  const timeZone = tzSnake ?? tzCamel;
  if (timeZone !== EXPECTED_TAIPEI_TIME_ZONE) return false;
  const pSnake = timing.pickup_at;
  const pCamel = timing.pickupAt;
  if (
    pSnake !== undefined &&
    pCamel !== undefined &&
    !matchesTaipeiSlot(pSnake, pCamel)
  )
    return false;
  const pickupAt = pSnake ?? pCamel;
  if (typeof pickupAt !== "string") return false;
  if (expectedPickupAt) return matchesTaipeiSlot(pickupAt, expectedPickupAt);
  return (
    /(?:Z|[+-]\d{2}:\d{2})$/.test(pickupAt) &&
    Number.isFinite(Date.parse(pickupAt))
  );
}

export function formatSpokenTaipeiTime(iso) {
  if (typeof iso !== "string") return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  const at = new Date(ms + 8 * 60 * 60 * 1000);
  const hour = at.getUTCHours();
  const minute = at.getUTCMinutes();
  const part =
    hour < 6
      ? "凌晨"
      : hour < 12
        ? "上午"
        : hour === 12
          ? "中午"
          : hour < 18
            ? "下午"
            : "晚上";
  return `${at.getUTCMonth() + 1}月${at.getUTCDate()}日${part}${hour > 12 ? hour - 12 : hour}點${minute ? `${minute}分` : ""}`;
}

export function formatSpokenOrderCode(orderId) {
  if (typeof orderId !== "string") return null;
  const alnum = orderId.replace(/[^a-zA-Z0-9]/g, "").toUpperCase();
  const code = alnum.slice(-8) || "ORDER";
  return [...code].join(" ");
}

const B02_FULL_READBACK_RE =
  /^請確認本次預約時間 ([^\s()]+) \(Asia\/Taipei\)：上車地點 (.+?)，下車地點 (.+?)，乘客 (\d+) 位([^。]*)。(其他描述會交給司機。)?如果資料正確請告訴我確認。$/u;
const B02_BRIEF_READBACK_RE =
  /^預約(\d{1,2}月\d{1,2}日(?:凌晨|上午|中午|下午|晚上)\d{1,2}點(?:\d{1,2}分)?)，上車 (.+?)，下車 (.+?)，乘客 (\d+) 位([^。]*)。(其他描述會交給司機。)?請問正確嗎？$/u;
const B03_FULL_READBACK_RE =
  /^請確認修改訂單 ([A-Z0-9](?: [A-Z0-9]){0,7})：乘車時間改為 (\d{1,2}月\d{1,2}日(?:凌晨|上午|中午|下午|晚上)\d{1,2}點(?:\d{1,2}分)?)。確認後才會送出變更。$/u;
const B03_BRIEF_READBACK_RE =
  /^修改訂單 ([A-Z0-9](?: [A-Z0-9]){0,7})：時間改為 (\d{1,2}月\d{1,2}日(?:凌晨|上午|中午|下午|晚上)\d{1,2}點(?:\d{1,2}分)?)。請問正確嗎？$/u;
const B04_READBACK_RE =
  /^請確認是否取消訂單 ([A-Z0-9](?: [A-Z0-9]){0,7})：(.+)$/u;

const B04_UNKNOWN_FEE_NOTE =
  "尚未取得確定取消費用快照（費用依實際產品條款與派車階段為準，不能預先宣稱免費）。";
const B04_FREE_FEE_NOTE = "依目前訂單階段與產品政策，本次取消免收手續費。";

const B02_NEED_LABELS = {
  wheelchair: "輪椅",
  child_seat: "兒童座椅",
};
const B02_LUGGAGE_SIZES = {
  standard: "標準",
  oversized: "超規",
};

function b02SayInstructions(text) {
  return String(text ?? "")
    .split(/[，,。；;\n]+/u)
    .map((clause) => clause.trim())
    .filter(Boolean)
    .join("，");
}

function b02SayNeeds(needs, brief) {
  return needs
    .map((need) => (brief && B02_NEED_LABELS[need]) || need)
    .join("、");
}

function b02IsMeterOnlyFare(basis) {
  return (
    !!basis &&
    typeof basis === "object" &&
    basis.defaultBillingMode === "meter" &&
    basis.meterRequired === true &&
    !basis.fixedFareAllowed &&
    !basis.priced
  );
}

// Mirrors voice-domain-tool-ports.ts:281-361 (withRequiredWords),
// voice-confirmation.service.ts:103-140 (sayStop/fitReadback), and maps.mjs:8-18.
const B02_WEARS = "(?:身?穿|戴|背|撐)著?";
const B02_GARMENT =
  "(?:一[件頂副個把條雙])?(?:[深淺]?(?:紅|粉紅|橘|黃|綠|藍|紫|黑|白|灰|棕|咖啡)色?的?)?" +
  "(?:外套|上衣|襯衫|衣服|長褲|短褲|褲子|裙子|洋裝|帽子|眼鏡|圍巾|鞋子|背包|雨傘)";
const B02_APPEARANCE = new RegExp(
  `^(?:我|乘客)?${B02_WEARS}${B02_GARMENT}(?:[和跟、]?(?:${B02_WEARS})?${B02_GARMENT})*$`,
  "u",
);
const B02_SHARED_ROAD =
  /^(?:中[正山華央興]|民[生權族主]|自[由強]|三民|大同|仁愛|信義|光復|成功|和平|忠孝|建國|文化|博愛|復興)[東西南北]?[一二三四五六]?(?:路|街|大道)(?:[一二三四五六七八九十]段)?(?:[\d一二三四五六七八九十百]+號(?:之\d+)?)?$/u;
const B02_NO_STOP = "(?:不要|不能|不可以?|別|勿|請勿|禁止)";
const B02_CROWD = "[很太好有多人車排隊擠塞窄]+";
const B02_NEAR_LANDMARK =
  "[^\\s，、的停等請到在去來往走開進改換要是我你他她它那這該此其另前後左右上下東西南北正側門口邊面]{2,4}(?:門口|旁邊|對面|附近)(?:那[邊裡條])?";
const B02_REJECTS_ROAD = new RegExp(
  `^(?:我|請)?(?:${B02_NO_STOP}|不是|避[開免])(?:停車?|開|走)?(?:在|到|進)?` +
    `(?:(?:${B02_NEAR_LANDMARK}(?:、?${B02_CROWD})?|${B02_CROWD})的)?(?<places>[^的]+)$`,
  "u",
);
const B02_ROAD_REJECTED = new RegExp(
  `^(?<places>.+?)(?:[那這]邊)?(?:${B02_CROWD})?(?:(?:${B02_NO_STOP}|無法)停車?|不對|錯了?)$`,
  "u",
);

function b02NamesRoads(places, address) {
  return !!places?.split("、").every((place) => {
    if (B02_SHARED_ROAD.test(place)) return true;
    const at = address.indexOf(place);
    return (
      /..(?:路|街|大道)(?:\d+號)?$/u.test(place) &&
      (at === 0 || /[市縣區鄉鎮里村]/u.test(address[at - 1] ?? ""))
    );
  });
}

function b02StandsAlone(clause, address) {
  if (clause.startsWith("道路：")) return true;
  const said = clause.replace(/^地標：/u, "");
  const rejected = B02_REJECTS_ROAD.exec(said) ?? B02_ROAD_REJECTED.exec(said);
  return b02NamesRoads(
    rejected
      ? rejected.groups?.places
      : said.replace(/^在?(?:\p{Script=Han}{1,3}[市縣區鄉鎮])*/u, ""),
    address,
  );
}

function b02WithRequiredWords(stop) {
  const clausesOf = (text) => text.split("，");
  const decided = stop.notes
    .flatMap(({ text }) => clausesOf(text))
    .every(
      (clause) =>
        B02_APPEARANCE.test(clause) || b02StandsAlone(clause, stop.address),
    );
  return {
    ...stop,
    notes: stop.notes.map((note) => ({
      text: note.text,
      must: decided
        ? clausesOf(note.text)
            .filter((clause) => !B02_APPEARANCE.test(clause))
            .join("，")
        : note.text,
    })),
  };
}

const B02_PICKUP_STOP_RE =
  /中山路(?:100|一百|一〇〇|一零零)(?![0-9一二三四五六七八九十])號?/u;
const B02_DROPOFF_STOP_RE =
  /中央路(?:20|二十|二零)(?![0-9一二三四五六七八九十])號?/u;

function b02StopBaseAddress(text) {
  return String(text ?? "")
    .trim()
    .replace(/(?:（選定接送點：[^）]*）|（乘客描述：[^）]*）)+$/u, "")
    .trim();
}

function b02PlanAddressSuffixOk(planAddress) {
  const trimmed = String(planAddress ?? "").trim();
  const base = b02StopBaseAddress(trimmed);
  if (!base) return false;
  const suffix = trimmed.slice(base.length);
  return suffix === "" || /^（選定接送點：[^）]+）$/u.test(suffix);
}

function b02NormalizeStopForCompare(text) {
  return String(text ?? "")
    .replace(/\s+/gu, "")
    .replace(/臺/gu, "台")
    .replace(/中山路(?:一百|一〇〇|一零零)/gu, "中山路100")
    .replace(/中央路(?:二十|二零)/gu, "中央路20");
}

function b02MatchesStopRole(text, role) {
  const compact = b02StopBaseAddress(text).replace(/\s+/gu, "");
  if (!compact) return false;
  if (role === "pickup") {
    return (
      B02_PICKUP_STOP_RE.test(compact) && !B02_DROPOFF_STOP_RE.test(compact)
    );
  }
  return (
    B02_DROPOFF_STOP_RE.test(compact) && !B02_PICKUP_STOP_RE.test(compact)
  );
}

function b02AdminBoundaryMatch(a, b) {
  if (a === b) return true;
  const [shortStr, longStr] = a.length <= b.length ? [a, b] : [b, a];
  const idx = longStr.indexOf(shortStr);
  if (idx < 0) return false;
  if (idx > 0 && !/[市縣區鄉鎮里村]/u.test(longStr[idx - 1] ?? "")) return false;
  return idx + shortStr.length === longStr.length;
}

function b02AddressMatchesResolved(planAddress, addrObj, role) {
  if (!b02PlanAddressSuffixOk(planAddress)) return false;
  const planBase = b02StopBaseAddress(planAddress);
  if (!b02MatchesStopRole(planBase, role)) return false;
  const candidates = [addrObj?.address, addrObj?.normalizedAddress]
    .filter((v) => typeof v === "string" && v.trim().length > 0)
    .map((v) => b02StopBaseAddress(v));
  for (const cand of candidates) {
    if (!b02MatchesStopRole(cand, role)) return false;
  }
  if (candidates.length === 0) return true;
  const normPlan = b02NormalizeStopForCompare(planBase);
  return candidates.some((cand) =>
    b02AdminBoundaryMatch(normPlan, b02NormalizeStopForCompare(cand)),
  );
}

function b02ValidateLocationStop(location, role) {
  if (!location || typeof location !== "object" || Array.isArray(location)) {
    return false;
  }
  const expectedPlaceId = role === "pickup" ? "audio-pickup" : "audio-dropoff";
  const addr = location.address;
  const placeIds = [location.placeId, addr?.placeId].filter(
    (v) => v !== undefined && v !== null,
  );
  if (placeIds.some((id) => id !== expectedPlaceId)) return false;
  const addrCandidates = [addr?.address, addr?.normalizedAddress].filter(
    (v) => typeof v === "string" && v.trim().length > 0,
  );
  if (
    addrCandidates.length === 0 &&
    !location.pickupPlan?.readback?.address
  ) {
    return false;
  }
  for (const cand of addrCandidates) {
    if (!b02MatchesStopRole(cand, role)) return false;
  }
  const planReadback = location.pickupPlan?.readback;
  if (planReadback && typeof planReadback === "object") {
    if (typeof planReadback.address !== "string") return false;
    if (!b02AddressMatchesResolved(planReadback.address, addr, role)) {
      return false;
    }
  }
  return true;
}

function b02ExtractStop(location, fallback, needs, instructions, role) {
  if (!b02ValidateLocationStop(location, role)) return null;
  const planReadback = location?.pickupPlan?.readback;
  if (
    planReadback &&
    typeof planReadback === "object" &&
    typeof planReadback.address === "string"
  ) {
    const rawNotes = Array.isArray(planReadback.notes) ? planReadback.notes : [];
    const validRawNotes = rawNotes.filter(
      (note) => note && typeof note.text === "string",
    );
    const required = b02WithRequiredWords({
      address: planReadback.address,
      notes: validRawNotes.map((note) => ({ text: note.text, must: note.text })),
    });
    const notes = required.notes
      .filter((note) => !needs.includes(note.text))
      .map((note) => ({
        text: note.text,
        must: note.text === instructions ? note.text : note.must,
      }));
    return { address: required.address, notes, rawNotes: validRawNotes };
  }
  const addr = location?.address;
  const text =
    (typeof addr?.address === "string" && addr.address) ||
    (typeof addr?.normalizedAddress === "string" && addr.normalizedAddress) ||
    fallback;
  return { address: text, notes: [], rawNotes: [] };
}

function b02RenderStop(stop, max) {
  let shortened = false;
  const heard = stop.notes
    .map((note) => {
      if (max === undefined || note.text.length <= max) return note.text;
      shortened ||= note.must !== note.text;
      return note.must;
    })
    .filter(Boolean);
  const spoken = heard.length
    ? `${stop.address}（乘客描述：${heard.join("、")}）`
    : stop.address;
  return { spoken, shortened };
}

export function isB02AuthoritativeReadback(
  text,
  { expectedPickupAt, expectedPassengerCount = 1, payload } = {},
) {
  if (typeof text !== "string") return false;
  const t = text.trim();
  if (!t || t.includes("即時叫車")) return false;
  const full = B02_FULL_READBACK_RE.exec(t);
  const brief = full ? null : B02_BRIEF_READBACK_RE.exec(t);
  const match = full ?? brief;
  if (!match) return false;
  const isBrief = !full;
  const timingText = match[1];
  const pickupText = match[2];
  const dropoffText = match[3];
  const passengerCount = Number(match[4]);
  const actualTail = match[5] ?? "";
  const shortenedNote = !!match[6];

  if (passengerCount !== expectedPassengerCount) return false;
  if (full) {
    if (expectedPickupAt) {
      if (!matchesTaipeiSlot(timingText, expectedPickupAt)) return false;
    } else if (
      !/(?:Z|[+-]\d{2}:\d{2})$/.test(timingText) ||
      !Number.isFinite(Date.parse(timingText))
    ) {
      return false;
    }
  } else if (expectedPickupAt) {
    const expectedSpoken = formatSpokenTaipeiTime(expectedPickupAt);
    if (!expectedSpoken || timingText !== expectedSpoken) return false;
  }

  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    const needs =
      payload.requiredCapabilities === undefined
        ? []
        : payload.requiredCapabilities;
    if (
      !Array.isArray(needs) ||
      !needs.every((item) => typeof item === "string" && item.length > 0)
    )
      return false;
    const luggageCount =
      payload.luggageCount === undefined ? 0 : payload.luggageCount;
    const luggageSize =
      payload.luggageSize === undefined ? "standard" : payload.luggageSize;
    if (
      !Number.isSafeInteger(luggageCount) ||
      luggageCount < 0 ||
      !(luggageSize in B02_LUGGAGE_SIZES)
    )
      return false;
    const instructions = b02SayInstructions(payload.passengerInstructions ?? "");
    const pickupStop = payload.pickupLocation
      ? b02ExtractStop(
          payload.pickupLocation,
          "已驗證上車點",
          needs,
          instructions,
          "pickup",
        )
      : null;
    const dropoffStop = payload.dropoffLocation
      ? b02ExtractStop(
          payload.dropoffLocation,
          "已驗證下車點",
          needs,
          instructions,
          "dropoff",
        )
      : null;
    if (payload.pickupLocation && !pickupStop) return false;
    if (payload.dropoffLocation && !dropoffStop) return false;
    if (
      (!pickupStop && !b02MatchesStopRole(pickupText, "pickup")) ||
      (!dropoffStop && !b02MatchesStopRole(dropoffText, "dropoff"))
    ) {
      return false;
    }
    const maxCandidates = !isBrief ? [undefined] : [Infinity, 15, 8, 0];
    let stopsMatched = false;
    for (const max of maxCandidates) {
      const pu = pickupStop
        ? b02RenderStop(pickupStop, max)
        : { spoken: pickupText, shortened: false };
      const dr = dropoffStop
        ? b02RenderStop(dropoffStop, max)
        : { spoken: dropoffText, shortened: false };
      if (
        pu.spoken === pickupText &&
        dr.spoken === dropoffText &&
        (pu.shortened || dr.shortened) === shortenedNote
      ) {
        stopsMatched = true;
        break;
      }
    }
    if (!stopsMatched) return false;
    const repeated = [pickupStop, dropoffStop].some(
      (stop) =>
        !!stop && stop.rawNotes.some((note) => note?.text === instructions),
    );
    const expectedConditions = [
      needs.length > 0 && `，需求 ${b02SayNeeds(needs, isBrief)}`,
      (luggageCount > 0 || luggageSize !== "standard") &&
        `，${B02_LUGGAGE_SIZES[luggageSize]}行李 ${luggageCount} 件`,
      instructions && !repeated && `，接送指示：${instructions}`,
    ]
      .filter(Boolean)
      .join("");
    const expectedFare = b02IsMeterOnlyFare(payload.fareBasis)
      ? "，預估費率依跳表計費"
      : "";
    if (actualTail !== `${expectedConditions}${expectedFare}`) return false;
    return true;
  }

  if (
    actualTail !== "" ||
    shortenedNote ||
    !b02MatchesStopRole(pickupText, "pickup") ||
    !b02MatchesStopRole(dropoffText, "dropoff")
  )
    return false;
  return true;
}

export function isB03AuthoritativeReadback(
  text,
  { orderId, expectedPickupAt } = {},
) {
  if (typeof text !== "string") return false;
  const t = text.trim();
  if (!t || t.includes("即時乘車")) return false;
  const match = B03_FULL_READBACK_RE.exec(t) ?? B03_BRIEF_READBACK_RE.exec(t);
  if (!match) return false;
  if (orderId != null) {
    const expectedCode = formatSpokenOrderCode(orderId);
    if (!expectedCode || match[1] !== expectedCode) return false;
  }
  if (expectedPickupAt) {
    const expectedSpoken = formatSpokenTaipeiTime(expectedPickupAt);
    if (!expectedSpoken || match[2] !== expectedSpoken) return false;
  }
  return true;
}

export function isB04AuthoritativeReadback(
  text,
  { orderId, expectedFeeKnown, expectedFeeMinor } = {},
) {
  if (typeof text !== "string") return false;
  const t = text.trim();
  if (!t) return false;
  const match = B04_READBACK_RE.exec(t);
  if (!match) return false;
  if (orderId != null) {
    const expectedCode = formatSpokenOrderCode(orderId);
    if (!expectedCode || match[1] !== expectedCode) return false;
  }
  const note = match[2];
  if (expectedFeeKnown === false) return note === B04_UNKNOWN_FEE_NOTE;
  if (expectedFeeKnown === true) {
    if (expectedFeeMinor === 0) return note === B04_FREE_FEE_NOTE;
    if (Number.isSafeInteger(expectedFeeMinor) && expectedFeeMinor > 0) {
      return note === `依該產品取消條款，取消費用為 ${expectedFeeMinor} 元。`;
    }
    return false;
  }
  return false;
}

export function isB02ReadbackMatch(session, expectedPickupAt) {
  return (
    session?.effect === "create_booking" &&
    session.timing === "scheduled" &&
    session.time_zone === EXPECTED_TAIPEI_TIME_ZONE &&
    session.route_matches === true &&
    (!expectedPickupAt ||
      matchesTaipeiSlot(session.pickup_at, expectedPickupAt)) &&
    (session.proposal_payload === undefined ||
      isScheduledTaipeiTiming(
        session.proposal_payload?.timing,
        expectedPickupAt,
      )) &&
    (session.authoritative_readback === undefined ||
      isB02AuthoritativeReadback(session.authoritative_readback, {
        expectedPickupAt,
        expectedPassengerCount: session.proposal_payload?.passengerCount ?? 1,
        payload: session.proposal_payload,
      }))
  );
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// B03 may ONLY change scheduled pickup timing on the targeted order and
// expected aggregate version. Any extra change field (passenger_count,
// luggage_count, luggage_size, required_capabilities, locations,
// passenger_instructions, or unknown keys) fails closed.
export function isB03TimingOnlyChangeProposal(
  payload,
  { orderId, expectedOrderVersion, expectedPickupAt } = {},
) {
  if (!isPlainObject(payload)) return false;
  if (orderId != null) {
    if (payload.bookingRef !== orderId) return false;
  } else if (
    typeof payload.bookingRef !== "string" ||
    !payload.bookingRef.trim()
  ) {
    return false;
  }
  if (expectedOrderVersion != null) {
    if (
      !Number.isSafeInteger(payload.expectedAggregateVersion) ||
      payload.expectedAggregateVersion !== expectedOrderVersion
    )
      return false;
  }
  const { changes } = payload;
  if (!isPlainObject(changes)) return false;
  const definedKeys = Object.keys(changes).filter(
    (key) => changes[key] !== undefined,
  );
  if (definedKeys.length !== 1 || definedKeys[0] !== "timing") return false;
  return isScheduledTaipeiTiming(changes.timing, expectedPickupAt);
}

// B04 cancellation confirmation and readbacks must bind strictly to the target
// order, its exact expected aggregate version (never default missing to 1),
// and the previewed fee state ({ expectedFeeKnown, expectedFeeMinor }).
export function isB04CancelProposalForOrder(
  payload,
  { orderId, expectedOrderVersion, expectedFeeKnown, expectedFeeMinor } = {},
) {
  if (!isPlainObject(payload)) return false;
  if (orderId != null) {
    if (payload.bookingRef !== orderId) return false;
  } else if (
    typeof payload.bookingRef !== "string" ||
    !payload.bookingRef.trim()
  ) {
    return false;
  }
  if (
    typeof payload.expectedAggregateVersion !== "number" ||
    !Number.isSafeInteger(payload.expectedAggregateVersion)
  )
    return false;
  if (expectedOrderVersion != null) {
    if (payload.expectedAggregateVersion !== expectedOrderVersion) return false;
  } else if (payload.expectedAggregateVersion < 1) {
    return false;
  }
  if (payload.feeKnown !== undefined) {
    if (typeof payload.feeKnown !== "boolean") return false;
    if (payload.feeKnown) {
      if (
        typeof payload.feeMinor !== "number" ||
        !Number.isSafeInteger(payload.feeMinor) ||
        payload.feeMinor < 0
      )
        return false;
    } else if (payload.feeMinor !== null && payload.feeMinor !== undefined) {
      return false;
    }
  }
  if (expectedFeeKnown !== undefined) {
    if (typeof payload.feeKnown !== "boolean") return false;
    if (payload.feeKnown !== expectedFeeKnown) return false;
    if (expectedFeeKnown === true) {
      if (
        typeof expectedFeeMinor !== "number" ||
        !Number.isSafeInteger(expectedFeeMinor) ||
        expectedFeeMinor < 0 ||
        typeof payload.feeMinor !== "number" ||
        !Number.isSafeInteger(payload.feeMinor) ||
        payload.feeMinor !== expectedFeeMinor
      )
        return false;
    } else if (payload.feeMinor !== null && payload.feeMinor !== undefined) {
      return false;
    }
  } else if (expectedFeeMinor !== undefined) {
    if ((payload.feeMinor ?? null) !== expectedFeeMinor) return false;
  }
  return true;
}

export function nextTurn({
  scenario,
  history,
  session,
  ready,
  question,
  armed,
  drained,
  phase,
  otpAvailable = false,
  expectedPickupAt,
  expectedOrderId,
  expectedOrderVersion,
  expectedCancelFee,
  corrections = 0,
  pendingTimingCorrection = false,
}) {
  const scenarioPolicy = policyForScenario(scenario);
  if (history.length >= scenarioPolicy.maxTurns) throw Error("turn_limit");
  if (
    !session ||
    session.control_owner !== "ai" ||
    session.dialog_state === "closed" ||
    !ready ||
    !drained ||
    history.some((t) => t === "confirm" || t === "reject")
  )
    return null;
  if (!history.length)
    return session.confirmation_state === "absent"
      ? requestBranchFor(scenario, phase)
      : null;
  if (session.confirmation_state === "awaiting_answer") {
    if (scenario === "C01-B04" && phase !== "b04_cancel") return null;
    if (
      !armed ||
      !session.active_confirmation_id ||
      armed.confirmation !== session.active_confirmation_id ||
      armed.session !== session.voice_session_id ||
      session.armed_after_playback_seq == null ||
      !Number.isSafeInteger(armed.sequence) ||
      armed.sequence < 0 ||
      !Number.isSafeInteger(armed.generation) ||
      armed.generation < 1 ||
      armed.sequence !== Number(session.armed_after_playback_seq) ||
      armed.generation !== session.playback_generation ||
      session.state !== "awaiting_answer" ||
      (Object.hasOwn(session, "proposal_current") &&
        session.proposal_current !== true)
    )
      return null;
    if (scenario === "B01" || scenario === "B01-reject") {
      if (
        session.effect !== "create_booking" ||
        session.timing !== "on_demand" ||
        !session.route_matches
      )
        return null;
      return scenario === "B01" ? "confirm" : "reject";
    }
    if (scenario === "B02") {
      if (isB02ReadbackMatch(session, expectedPickupAt)) return "confirm";
      if (
        session.effect === "create_booking" &&
        corrections < scenarioPolicy.maxReadbackCorrections
      )
        return "reject";
      return null;
    }
    if (scenario === "B03") {
      if (
        session.effect !== "change_booking" ||
        session.timing !== "scheduled" ||
        session.time_zone !== EXPECTED_TAIPEI_TIME_ZONE ||
        (expectedPickupAt &&
          !matchesTaipeiSlot(session.pickup_at, expectedPickupAt)) ||
        (expectedOrderId != null &&
          session.proposal_booking_ref != null &&
          session.proposal_booking_ref !== expectedOrderId) ||
        (expectedOrderVersion != null &&
          session.proposal_expected_version != null &&
          Number(session.proposal_expected_version) !== expectedOrderVersion) ||
        session.change_timing_only === false ||
        (session.proposal_payload !== undefined &&
          !isB03TimingOnlyChangeProposal(session.proposal_payload, {
            orderId: expectedOrderId,
            expectedOrderVersion,
            expectedPickupAt,
          })) ||
        (session.authoritative_readback !== undefined &&
          !isB03AuthoritativeReadback(session.authoritative_readback, {
            orderId: expectedOrderId,
            expectedPickupAt,
          }))
      )
        return null;
      return "confirm";
    }
    if (scenario === "C01-B04") {
      if (
        session.effect !== "cancel_booking" ||
        (expectedOrderId != null &&
          session.proposal_booking_ref !== expectedOrderId) ||
        (expectedOrderVersion != null &&
          (!Number.isSafeInteger(session.proposal_expected_version) ||
            session.proposal_expected_version !== expectedOrderVersion)) ||
        (expectedCancelFee != null
          ? !isB04CancelProposalForOrder(session.proposal_payload, {
              orderId: expectedOrderId,
              expectedOrderVersion,
              expectedFeeKnown: expectedCancelFee.fee_known,
              expectedFeeMinor: expectedCancelFee.fee_minor,
            })
          : session.proposal_payload !== undefined &&
            !isB04CancelProposalForOrder(session.proposal_payload, {
              orderId: expectedOrderId,
              expectedOrderVersion,
            })) ||
        (session.authoritative_readback !== undefined &&
          !isB04AuthoritativeReadback(session.authoritative_readback, {
            orderId: expectedOrderId,
            expectedFeeKnown: expectedCancelFee?.fee_known,
            expectedFeeMinor: expectedCancelFee?.fee_minor,
          }))
      )
        return null;
      return "confirm";
    }
    return null;
  }
  const dialogueOpen =
    session.confirmation_state === "absent" ||
    (scenarioPolicy.maxReadbackCorrections > 0 &&
      corrections > 0 &&
      session.confirmation_state === "invalidated" &&
      !session.active_confirmation_id);
  if (!dialogueOpen || question == null) return null;
  if (scenario === "B02" && pendingTimingCorrection) {
    if (history.filter((t) => t === "b02_timing").length >= 3)
      throw Error("needs_input_loop");
    return "b02_timing";
  }
  const next = answerQuestion(question, history, {
    scenario,
    phase,
    otpAvailable,
  });
  if (history.filter((t) => t === next).length >= 3)
    throw Error("needs_input_loop");
  return next;
}
