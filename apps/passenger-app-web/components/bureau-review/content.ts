// Snapshot of the already-validated, hash-verified shared rehearsal run.
// This is read-only reference data for the PAX-BUREAU-BROWSER-ENTRY-20261018
// page; it is not fetched live and does not call any API. Refreshing it to a
// newer accepted run, or to a corrected case readback, is a separate,
// reviewed content update — see
// .local/passenger-bureau-handoff-20261018T143118Z/cases.json for the
// authoritative per-case source this file mirrors.

export const BUREAU_REVIEW_SOURCE = {
  release: "publish/v2026.10.18.4",
  sourceSha: "48d9488c43f16a25d9e6c356e891f2c3433552b2",
  checkedAtUtc: "2026-10-18T14:37:25Z",
  offlinePackage: {
    path: ".local/passenger-transport-bureau-review-20261015/bureau-demo-package/bureau-demo-offline-v2026.10.18.4-48d94.zip",
    sha256: "e5250c8d018495c7ba29b6c27e5ea62c0b41e34c8745e7652820eb93ca6c183c",
    fileEntries: 744,
  },
} as const;

export interface BureauReviewStageGroup {
  readonly label: string;
  readonly count: number;
  readonly allSingleAttemptPassed: boolean;
}

// own_readback_of_raw_stage_groups from the 2026-10-18 shared-dev verification
// pass; 163 stages total across the five groups below.
export const BUREAU_REVIEW_STAGE_GROUPS: readonly BureauReviewStageGroup[] = [
  { label: "A B C 主流程", count: 48, allSingleAttemptPassed: true },
  { label: "D E F G H 分支", count: 60, allSingleAttemptPassed: true },
  { label: "I 報價到期", count: 13, allSingleAttemptPassed: true },
  { label: "K 接單逾時", count: 21, allSingleAttemptPassed: true },
  { label: "L 拒派後恢復", count: 21, allSingleAttemptPassed: true },
];

export const BUREAU_REVIEW_TOTAL_STAGES = BUREAU_REVIEW_STAGE_GROUPS.reduce(
  (sum, group) => sum + group.count,
  0,
);

export interface BureauReviewCase {
  readonly id: string;
  readonly title: string;
  // Deliberately a free-text status, not an enum: UC01's "normal trip
  // verified, first-activation still pending" and UC16's "not offered by
  // this product entry" each need their own exact wording, not a shared
  // passed/partial/outside_scope label that would misrepresent either one
  // (entry-R2-case-fidelity-finding.md).
  readonly status: string;
  readonly scenarios: string;
  readonly preconditions: string;
  readonly steps: readonly string[];
  readonly expected: string;
  readonly verified: string;
  readonly missing: string;
}

// Mirrors .local/passenger-bureau-handoff-20261018T143118Z/cases.json
// verbatim (16 cases); that file is the authoritative corrected source after
// entry-R2-case-fidelity-finding.md. Do not re-summarize or re-label these
// into coarser categories here.
export const BUREAU_REVIEW_CASES: readonly BureauReviewCase[] = [
  {
    id: "UC01",
    title: "首次使用與正常預約搭乘",
    status: "正常旅程已驗 首次開通待補",
    scenarios: "A",
    preconditions:
      "主持人已取得私人環境存取；準備合成乘客、付款方式與車司。新戶流程另用從未同意條款的帳戶驗證。",
    steps: [
      "從一般登入頁輸入合成手機，取得演練收件碼，走原 OTP 登入。",
      "新戶應閱讀並同意條款與隱私；回訪者讀取既有同意。本版實跑使用已同意的回訪帳戶。",
      "選新北示範上、下車地點及有效未來時間，試算車資，閱讀並勾選本次費用確認後預約。",
      "調度用乘客原訂單建立派遣，司機接受並前往；乘客核對車牌與司機。",
      "司機抵達後實際等到預約時間，再開始、完成行程。",
      "乘客確認付款結果，查看歷史與演練乘車文件，送出五星。",
    ],
    expected:
      "同一訂單依序走到完程、付款與評價；預約時間之前不能藉演練跳過時間條件。",
    verified:
      "A 真後端同單完成，0.23 公里、108 秒、演練 TWD85、付款一次成功、五星；OTP 驗證回201。",
    missing:
      "本版未出現首次條款視窗，不能將回訪登入當作首次開通已驗。新戶拒絕條款、錯碼、過期、重寄、登出與 session 到期需補測。",
  },
  {
    id: "UC02",
    title: "回訪登入付款方式與歷史恢復",
    status: "部分已驗",
    scenarios: "A B C",
    preconditions: "使用已有條款同意、乘車紀錄與演練付款方式的回訪帳戶。",
    steps: [
      "重新登入一般乘客入口。",
      "檢查既有付款方式及預設選項。",
      "前往歷史列表，開啟已完成與已取消的原訂單。",
      "重整頁面，核對訂單、付款、評價與取消狀態仍一致。",
      "補測更換預設卡、登出再登入及另一裝置回訪。",
    ],
    expected: "回訪與重整保留真後端資料；每一歷史項目開啟正確原單。",
    verified:
      "本版 A B C 三個不同訂單在重整後的歷史均可查，C 保持取消；帳戶讀回既有同意。",
    missing:
      "預設卡切換、刪卡與在途付款關係、跨裝置回訪、到期 session 恢復未完整展示。",
  },
  {
    id: "UC03",
    title: "費用告知與未勾選確認",
    status: "演練已驗",
    scenarios: "D 及 A B",
    preconditions:
      "有效地點、未來預約時間及報價；從未勾選當次費用確認的狀態開始。",
    steps: [
      "試算車資，閱讀費用範圍與當次說明。",
      "保留費用確認未勾選，觀察確認鍵停用。",
      "勾選確認後送出預約。",
      "若修改地點或重新報價，重新檢查當次確認狀態。",
    ],
    expected: "未確認當次費用時不能建單；新的報價不能沿用舊確認。",
    verified: "D 已驗未勾選不能下單、勾選後真建單；I 重新報價後舊確認清除。",
    missing:
      "演練費用確認已驗；正式營運的條款及費用文案採認仍需另處理，不將演練文字當正式定稿。",
  },
  {
    id: "UC04",
    title: "預約時間錯誤與報價過期",
    status: "演練已驗",
    scenarios: "D I",
    preconditions: "演練預約最少提前1分鐘；報價效期維持原15分鐘。",
    steps: [
      "在原表單輸入過去時間，確認拒絕而且不發出報價。",
      "輸入未來但不足最少提前時間的時段，確認拒絕。",
      "改為有效時間取得報價，暫不送出；真實等待原15分鐘到期。",
      "檢查原表單保留地點與時間，但舊報價失效，使用舊報價的建單請求被拒絕。",
      "重新試算、重新勾選費用確認，建立唯一新單。",
      "取消新單並由乘客與調度查回同一訂單。",
    ],
    expected:
      "拒絕無效時間及過期報價；原草稿可恢復；過期報價不產生訂單，新報價只建一單。",
    verified:
      "I 真實等待902244毫秒，舊報價回400 FARE_QUOTE_EXPIRED且關聯訂單為0，新報價只建立一筆；未改時鐘。",
    missing:
      "跨午夜、日期切換及不同裝置時區未由本輪完整覆蓋。1分鐘為演練設定，不能當正式營運規則。",
  },
  {
    id: "UC05",
    title: "各階段取消與取消確認",
    status: "取消狀態已驗 費用邊界待補",
    scenarios: "F C D H",
    preconditions: "各階段各用獨立新單，不在已取消的舊單上假造下一階段。",
    steps: [
      "F 建單但尚未派遣時取消，查回原單。",
      "C 指派後、司機接受前取消，確認司機不能再接受。",
      "D 司機接受後由乘客取消，三端核對原單。",
      "H 司機抵達後先關閉取消確認，再開啟並確認取消。",
      "查回取消歷史、付款與評價是否產生，確認原車司可供下一筆訂單使用。",
    ],
    expected:
      "放棄確認不取消；確認後三端為同一取消結果、舊任務不能繼續，原單歷史保留。",
    verified:
      "F 未派遣、C 接受前、D 接受後、H 抵達後均實跑；H 放棄再確認及車司釋放後供 E 使用已驗。",
    missing:
      "完整取消費、退款、各時間邊界及上車後的取消限制未完整驗證；司機黃色模擬區仍可能顯示等待接單。",
  },
  {
    id: "UC06",
    title: "無車拒接接單逾時與拒派恢復",
    status: "部分已驗",
    scenarios: "C G K L",
    preconditions:
      "主持人能使用原演練準備頁控制合成供給；保持原業務期限與真後端規則。",
    steps: [
      "C 先維持無車，查空候選及待重派狀態，恢復供給後在原單繼續。",
      "G 司機先保留不送出拒接，再真正婉拒，由調度重派原單。",
      "K 顯示任務後不接受、不拒絕，實際等原60秒接單期限及背景排程處理。",
      "K 檢查原任務失效，在同一訂單建立新的派遣與任務，接受後取消。",
      "L 候選顯示後暫停供給，發出指派取得真409；恢復供給後沿原單與原派遣重新指派，接受後取消。",
    ],
    expected:
      "無供給、拒接、逾時與資格變更均顯示可理解的狀態；恢復沿原訂單，舊任務不能繼續。",
    verified:
      "C、G、K、L均有本版結果；K 自計時啟動到觀察逾時74613毫秒，沿用原60秒政策；L 真409為 ELIGIBILITY_CHANGED_BEFORE_ASSIGNMENT。",
    missing:
      "即時叫車90秒媒合逾時仍未驗，不能用預約接單60秒替代；G 更換後的 B 司機畫面未收錄。",
  },
  {
    id: "UC07",
    title: "改派後重新核對司機與車牌",
    status: "演練已驗",
    scenarios: "A G",
    preconditions: "已建單並有可指派的兩組合成車司，保留原訂單編號。",
    steps: [
      "A 在一般調度頁先指派 B，再改派 A；期間讓乘客短暫離線。",
      "乘客恢復連線，檢查更新後司機、車牌與改派提示。",
      "確認舊任務已取消、新任務仍屬同一訂單。",
      "G 在原乘客頁確認新車牌 SIM-2001 完整可見。",
      "現場上車前再次核對實車與畫面資訊。",
    ],
    expected: "車牌更新清楚且完整；舊司機不得執行新任務；訂單維持唯一。",
    verified:
      "A 一般調度建立、指派與改派，以及五個司機狀態自動同步已驗；G 原乘客頁完整顯示 SIM-2001。",
    missing: "真人核對實車、實體證照與現場接送不在本次 Web 演練證據內。",
  },
  {
    id: "UC08",
    title: "司機資料不足與聯絡不可用",
    status: "部分已驗",
    scenarios: "D",
    preconditions: "司機已接受原單；外部電話服務缺席情境由演練配置呈現。",
    steps: [
      "在已接單頁查看車牌、司機及資格資訊。",
      "按聯絡司機，走原訂單聯絡命令。",
      "外部電話無法使用時查看明確提示、客服入口及重試選項。",
      "補測缺少司機或車輛必要欄位時的畫面與處置，避免顯示不完整指派卡。",
    ],
    expected: "聯絡不可用時明確說明並提供替代；資料不足不能顯示為已完整核實。",
    verified:
      "D 聯絡 API 回201，乘客原頁顯示無法直接聯絡及客服／重試；未把客服撥接冒作司機接通。",
    missing:
      "資料缺漏的實際觸發、逐欄揭露與真電話接通未驗；API201只證命令處理，不代表真人通話。",
  },
  {
    id: "UC09",
    title: "定位拒絕超區地址與圖資故障",
    status: "部分已驗",
    scenarios: "F",
    preconditions:
      "切換一般選址模式，清除固定演練地點，使用原地址搜尋與定位權限流程。",
    steps: [
      "拒絕瀏覽器定位，確認沒有發出反查。",
      "授權明示的模擬座標，走原反查與地址搜尋。",
      "從真供應商候選選取地點，檢查地址與座標一致。",
      "選台中超出本服務區的目的地，試算取得不服務，確認無報價快照、無建單。",
      "改回可服務地點，重新試算、返回修改、確認建單，再取消及查回。",
    ],
    expected: "定位拒絕可轉手動選址；超區不能建單；改合法地址可恢復原流程。",
    verified: "F 定位拒絕、真 Google 反查／路線、超區拒絕及恢復均已實跑。",
    missing:
      "圖資斷線／逾時／零候選、同名地址消歧、實體 GNSS與原生底圖未完整驗；固定選點不能當真實地址輸入的證據。",
  },
  {
    id: "UC10",
    title: "位置延遲離線與重連",
    status: "部分已驗",
    scenarios: "A H",
    preconditions: "乘客停留原行程頁；司機定位從明示模擬來源進入真正追蹤管線。",
    steps: [
      "A 讓乘客離線時改派，恢復連線後核對新車牌與原訂單。",
      "H 保持原乘客頁，暫停定位來源直到顯示更新延遲。",
      "恢復來源後確認讀到新的司機位置與正常新鮮度。",
      "司機抵達後確認不再顯示舊接客倒數；取消後查看三端結果。",
    ],
    expected:
      "過期位置有提示；恢復時以後端最新狀態為準，不能虛構未收到的軌跡或延用舊 ETA。",
    verified:
      "A 離線改派重連及 GPS freshness、H 原頁定位過期與恢復已驗，抵達後取消也已驗。",
    missing:
      "送出建單時斷線、重複點擊、長期離線、背景被系統終止及各角色同時斷線未完整演練。",
  },
  {
    id: "UC11",
    title: "扣款失敗欠款拒約與補繳",
    status: "演練已驗",
    scenarios: "B",
    preconditions: "綁定首次失敗、後續可成功的演練付款方式，走完整真後端行程。",
    steps: [
      "完成行程後檢查付款失敗提示與未付金額。",
      "有欠款時嘗試再次預約，查看拒絕。",
      "依既有重試政策等待並執行演練補繳。",
      "確認沿同一付款紀錄由第1次失敗變為第2次成功。",
      "回歷史查看同單已付結果，再進評價。",
    ],
    expected: "補繳保留原訂單與付款編號，不藉重建訂單或重送完程重複扣款。",
    verified:
      "B 同一 paymentId 由 failed／attempt1 變 captured／attempt2，TWD85；欠款拒約與補繳已驗。",
    missing:
      "本項通過限模擬 PSP；真卡授權、清算、重複回調與退款等正式金流另驗。",
  },
  {
    id: "UC12",
    title: "乘車文件下載與未就緒恢復",
    status: "部分已驗",
    scenarios: "A B",
    preconditions:
      "已完程的原訂單，保存後端權威快照；下載品明標演練非正式憑證。",
    steps: [
      "從原行程開啟乘車文件。",
      "核對訂單、車隊、遮碼司機資料、車牌、上下車時間、路線、里程及車資支付。",
      "下載演練 HTML 與 E04，重整後再開同一訂單。",
      "補測文件尚未就緒、暫時失敗及重取，檢查說明與重試入口。",
    ],
    expected:
      "文件與原訂單及付款一致，未就緒不顯示為正式開立完成；演練品始終清楚標識。",
    verified:
      "A B 共保存4份完整HTML，含兩份合成E04及兩份演練紀錄；同單歷史與下載已驗。",
    missing:
      "本版沒有獨立觸發未就緒再恢復；正式業者資料、正式開立及營運採認未完成。",
  },
  {
    id: "UC13",
    title: "高分評價與送出後不可修改",
    status: "部分已驗",
    scenarios: "A E",
    preconditions:
      "已完程並符合原付款／評價規則，保留第一次送出前後的同單狀態。",
    steps: [
      "A 選五星並送出，查看感謝畫面與原單。",
      "E 送出兩星後重整，檢查評價入口消失。",
      "E 再次改分請求應被拒絕，查回第一次分數與聯絡意願。",
      "補測 A 五星送出後再改分與連續重送。",
    ],
    expected: "每一單維持原評價規則，送出後不能任意覆寫第一次評價或聯絡意願。",
    verified:
      "A 五星成功；E 重整隱藏入口，真 BFF 改分回409且原兩星／拒絕聯絡維持。",
    missing:
      "A 五星再次改分未獨立請求；各星等、標籤、文字與快速重送仍需按原需求補驗。",
  },
  {
    id: "UC14",
    title: "低分評價與客服聯絡意願",
    status: "演練已驗",
    scenarios: "B E",
    preconditions: "兩筆分開的已完程訂單，分別驗同意與拒絕客服聯絡。",
    steps: [
      "B 選一星，勾選願意聯絡並送出。",
      "調度／客服查同一訂單的新案件與聯絡意願。",
      "E 選兩星，保持不願聯絡並送出。",
      "用真案件查詢確認 E 無案件，重整與改分被拒後意願仍一致。",
    ],
    expected: "同意時保留意願並建立對應案件；拒絕聯絡不憑空產生同類客服案件。",
    verified:
      "B 一星／contact=true 建同單案；E 兩星／contact=false 且真 Ops API無案件。",
    missing:
      "真人客服接案、聯繫成功與通知送達仍未驗，不能由建立案件推斷已聯絡本人。",
  },
  {
    id: "UC15",
    title: "遺失物車資與服務申訴",
    status: "部分已驗",
    scenarios: "A 及 B",
    preconditions:
      "由原已完成訂單發起案件；使用合成描述，清楚區分內部處理與真實服務。",
    steps: [
      "A 從原行程開啟遺失物表單並送出，核對原訂單連結。",
      "一般客服在清單找到同案，填備註、指派處理。",
      "填明示演練結果後解決及關閉。",
      "查五筆真歷程、匯出準備及五次稽核回執，開啟實際稽核頁。",
      "另補車資爭議、服務申訴及真人聯繫／物品交還案例。",
    ],
    expected:
      "案件、每次狀態與稽核都能追回同一訂單；系統結案不能當作真實物品已返還。",
    verified:
      "A 遺失物已完成一般客服內部備註／指派／解決／關閉與五次真回執；B 低分建案另證。",
    missing:
      "車資／服務類案件、真人聯繫、失物認領及實物返還未演；語音回撥、錄音與背景持久化尚有未完成內部接線。",
  },
  {
    id: "UC16",
    title: "福利優惠與輪椅無障礙服務",
    status: "本展示未提供",
    scenarios: "無",
    preconditions:
      "先核對原服務產品、優惠資格、車隊與可用無障礙車司，不能用一般車硬代。",
    steps: [
      "確認入口是否提供福利／優惠及輪椅／無障礙服務選擇。",
      "若納入審查，補資格、適用區域、費用與可用供給資料。",
      "以對應服務產品走選址、預約、派遣、上下車與完程。",
      "另驗無可用專車、資格不符、取消及照護者協助等分支。",
    ],
    expected: "服務選擇、資格、報價與真正車司能力一致；未支援時明確說明。",
    verified: "目前一般預約入口未提供此選項，本輪無完整驗證。",
    missing:
      "屬本展示未覆蓋項目，原全系統範圍保留；不能用本展示範圍外等同需求已完成或永久排除。",
  },
];

/** English rendering of the same historical evidence; not a new verification run. */
export const BUREAU_REVIEW_STAGE_GROUPS_EN: readonly BureauReviewStageGroup[] =
  [
    { label: "A B C main journeys", count: 48, allSingleAttemptPassed: true },
    { label: "D E F G H branches", count: 60, allSingleAttemptPassed: true },
    { label: "I quote expiry", count: 13, allSingleAttemptPassed: true },
    { label: "K acceptance timeout", count: 21, allSingleAttemptPassed: true },
    {
      label: "L recovery after assignment refusal",
      count: 21,
      allSingleAttemptPassed: true,
    },
  ];

export const BUREAU_REVIEW_CASES_EN: readonly BureauReviewCase[] = [
  {
    id: "UC01",
    title: "First use and a normal reserved ride",
    status: "Normal journey verified; first activation still pending",
    scenarios: "A",
    preconditions:
      "The facilitator has private-environment access and prepares synthetic passenger, payment, vehicle and driver data. Verify first-use consent separately with an account that has never accepted the terms.",
    steps: [
      "Enter a synthetic mobile number on the normal sign-in page, obtain the rehearsal delivery code and use the original OTP sign-in flow.",
      "A new user should read and accept the terms and privacy policy; a returning user reads existing consent. This run used a returning account with prior consent.",
      "Select the New Taipei demo pickup and drop-off places and a valid future time, get a fare estimate, read and acknowledge the current fees, then book.",
      "Dispatch creates an assignment for the passenger's original order. The driver accepts and approaches; the passenger checks the plate and driver.",
      "After arrival, the driver actually waits until the reserved time before starting and completing the trip.",
      "The passenger checks payment, opens history and rehearsal ride documents, and submits five stars.",
    ],
    expected:
      "The same order progresses through completion, payment and rating. The rehearsal must not bypass the reservation-time condition.",
    verified:
      "A completed the same order through the real backend: 0.23 km, 108 seconds, rehearsal TWD85, payment succeeded on the first attempt and five stars. OTP verification returned 201.",
    missing:
      "No first-use terms dialog appeared in this run; returning-user sign-in does not verify first activation. New-user refusal, incorrect and expired codes, resend, sign-out and session expiry still need verification.",
  },
  {
    id: "UC02",
    title: "Returning sign-in, payment methods and history restoration",
    status: "Partially verified",
    scenarios: "A B C",
    preconditions:
      "Use a returning account with existing terms consent, trip records and a rehearsal payment method.",
    steps: [
      "Sign in again through the normal passenger entry.",
      "Check existing payment methods and the default selection.",
      "Open history and inspect the original completed and cancelled orders.",
      "Refresh the page and confirm order, payment, rating and cancellation states remain consistent.",
      "Also verify changing the default card, signing out and back in, and returning on another device.",
    ],
    expected:
      "Returning and refreshing retain real backend data. Each history item opens its correct original order.",
    verified:
      "The three distinct A B C orders remained available in history after refresh. C remained cancelled, and the account read back existing consent.",
    missing:
      "Default-card changes, card deletion in relation to in-progress payments, cross-device return and expired-session recovery were not fully demonstrated.",
  },
  {
    id: "UC03",
    title: "Fee disclosure and an unchecked acknowledgement",
    status: "Verified in rehearsal",
    scenarios: "D 及 A B",
    preconditions:
      "Use valid places, a future reservation time and a quote. Begin without acknowledging the current fees.",
    steps: [
      "Get a fare estimate and read the fee scope and current disclosure.",
      "Leave the fee acknowledgement unchecked and observe that confirmation is disabled.",
      "Acknowledge the fees and submit the booking.",
      "After changing places or getting a new quote, check the current acknowledgement again.",
    ],
    expected:
      "An order cannot be created without acknowledging the current fees. A new quote cannot reuse an old acknowledgement.",
    verified:
      "D verified that an unchecked acknowledgement prevents booking and that checking it creates a real order. I cleared the old acknowledgement after a new quote.",
    missing:
      "The rehearsal acknowledgement was verified. Operational approval of the final terms and fee wording is separate; rehearsal text is not a final approved version.",
  },
  {
    id: "UC04",
    title: "Invalid reservation times and quote expiry",
    status: "Verified in rehearsal",
    scenarios: "D I",
    preconditions:
      "The rehearsal uses a 1-minute minimum advance-booking time and the original 15-minute quote validity.",
    steps: [
      "Enter a past time in the original form and confirm refusal without a quote request.",
      "Enter a future time that falls short of the minimum lead time and confirm refusal.",
      "Use a valid time to get a quote but do not submit. Actually wait for the original 15-minute expiry.",
      "Check that the form retains places and time while the old quote expires, and that a creation request using it is refused.",
      "Get a new quote, acknowledge the fees again and create exactly one new order.",
      "Cancel the new order and read back that same order from passenger and dispatch views.",
    ],
    expected:
      "Invalid times and expired quotes are refused, and the draft can recover. An expired quote creates no order; the new quote creates only one.",
    verified:
      "I actually waited 902244 ms. The old quote returned 400 FARE_QUOTE_EXPIRED with 0 linked orders; the new quote created one order. The clock was not changed.",
    missing:
      "Midnight crossings, date changes and different device time zones were not fully covered. The 1-minute value is a rehearsal setting, not an operational rule.",
  },
  {
    id: "UC05",
    title: "Cancellation stages and confirmation",
    status: "Cancellation states verified; fee boundaries still pending",
    scenarios: "F C D H",
    preconditions:
      "Use a separate fresh order at each stage; do not fabricate a later stage on an already cancelled order.",
    steps: [
      "F cancels after creation but before dispatch, then reads back the original order.",
      "C cancels after assignment but before driver acceptance, then confirms the driver cannot accept.",
      "D cancels from the passenger view after driver acceptance; all three roles check the original order.",
      "H closes the cancellation confirmation after driver arrival, then opens it again and confirms cancellation.",
      "Read cancellation history, payment and rating outcomes, and confirm the original vehicle and driver can serve the next order.",
    ],
    expected:
      "Dismissing confirmation does not cancel. Confirming gives all three roles the same cancellation result, prevents the old task from continuing and retains original-order history.",
    verified:
      "F before dispatch, C before acceptance, D after acceptance and H after arrival were exercised. H dismissing and then confirming, and release of the vehicle and driver for E, were verified.",
    missing:
      "Full cancellation fees, refunds, timing boundaries and post-pickup restrictions were not fully verified. The driver's yellow simulation area may still show waiting for acceptance.",
  },
  {
    id: "UC06",
    title: "No vehicle, rejection, acceptance timeout and assignment recovery",
    status: "Partially verified",
    scenarios: "C G K L",
    preconditions:
      "The facilitator can control synthetic supply through the original rehearsal preparation page. Preserve the original business deadlines and real backend rules.",
    steps: [
      "C initially has no supply: read empty candidates and redispatch-required state, then restore supply and continue the original order.",
      "G first leaves the rejection unsubmitted, then actually declines. Dispatch reassigns the original order.",
      "K displays the task without accepting or rejecting, then actually waits for the original 60-second acceptance deadline and background scheduler.",
      "K checks the expired task, creates a new dispatch and task for the same order, accepts and then cancels.",
      "L pauses supply after candidates appear, attempts assignment and gets a real 409. Restore supply, assign through the original order and dispatch, accept and cancel.",
    ],
    expected:
      "No supply, rejection, timeout and eligibility changes have understandable states. Recovery continues the original order; the old task cannot continue.",
    verified:
      "C, G, K and L have results in this version. K observed timeout after 74613 ms from starting its timer, retaining the original 60-second policy. L returned the real 409 ELIGIBILITY_CHANGED_BEFORE_ASSIGNMENT.",
    missing:
      "The 90-second immediate-ride matching timeout was not verified and cannot be replaced by a 60-second reservation acceptance timeout. G did not capture replacement driver B's screen.",
  },
  {
    id: "UC07",
    title: "Rechecking the driver and plate after reassignment",
    status: "Verified in rehearsal",
    scenarios: "A G",
    preconditions:
      "Create an order with two assignable synthetic vehicle-and-driver pairs, retaining the original order ID.",
    steps: [
      "A assigns B and then reassigns to A in the normal dispatch page, briefly taking the passenger offline during the change.",
      "After reconnecting, the passenger checks the updated driver, plate and reassignment notice.",
      "Confirm the old task is cancelled and the new task still belongs to the same order.",
      "G checks that the full new plate SIM-2001 is visible on the original passenger page.",
      "Before boarding, check the actual vehicle against the screen again.",
    ],
    expected:
      "The updated plate is clear and complete. The old driver cannot perform the new task, and the order remains unique.",
    verified:
      "A verified normal dispatch creation, assignment, reassignment and automatic synchronization of five driver states. G showed the full SIM-2001 plate on the original passenger page.",
    missing:
      "Human checks against the actual vehicle, physical credentials and on-site pickup are outside this Web rehearsal evidence.",
  },
  {
    id: "UC08",
    title: "Incomplete driver information and unavailable contact",
    status: "Partially verified",
    scenarios: "D",
    preconditions:
      "The driver has accepted the original order. The rehearsal configuration represents unavailable external telephone service.",
    steps: [
      "On the accepted-trip page, inspect the plate, driver and eligibility information.",
      "Choose contact driver and use the original-order contact command.",
      "When external calling is unavailable, inspect the explanation, support entry and retry option.",
      "Also verify the display and handling of missing required driver or vehicle fields so an incomplete assignment card is not presented as complete.",
    ],
    expected:
      "Unavailable contact is clearly explained with an alternative. Incomplete data must not be represented as fully verified.",
    verified:
      "D's contact API returned 201. The original passenger page showed that direct contact was unavailable, with support and retry. A support call was not presented as a connected driver call.",
    missing:
      "Actual missing-data triggers, disclosure of each field and a real connected call were not verified. API 201 proves command handling, not a human conversation.",
  },
  {
    id: "UC09",
    title: "Location refusal, out-of-area addresses and map failures",
    status: "Partially verified",
    scenarios: "F",
    preconditions:
      "Switch to normal place selection, clear fixed rehearsal places and use the original address search and geolocation-permission flow.",
    steps: [
      "Refuse browser location access and confirm that no reverse-geocoding request is sent.",
      "Authorize the explicitly simulated coordinates and use original reverse geocoding and address search.",
      "Choose a candidate from the real provider and check that address and coordinates agree.",
      "Choose a Taichung destination outside the service area and get a not-serviceable result, with no quote snapshot or order.",
      "Return to a serviceable place, get a new estimate, go back to edit, confirm booking, then cancel and read back.",
    ],
    expected:
      "Location refusal permits manual place selection. Out-of-area locations cannot create an order; a valid address restores the original flow.",
    verified:
      "F exercised location refusal, real Google reverse geocoding and routing, out-of-area refusal and recovery.",
    missing:
      "Map disconnection, timeout, zero candidates, same-name address disambiguation, physical GNSS and the native base map were not fully verified. Fixed selections do not prove real address input.",
  },
  {
    id: "UC10",
    title: "Location delay, offline operation and reconnection",
    status: "Partially verified",
    scenarios: "A H",
    preconditions:
      "The passenger stays on the original trip page. Driver locations enter the real tracking pipeline from an explicitly simulated source.",
    steps: [
      "A reassigns while the passenger is offline, then checks the new plate and original order after reconnection.",
      "H stays on the original passenger page and pauses the location source until delayed updates are shown.",
      "Restore the source and confirm a new driver position and normal freshness are read.",
      "After driver arrival, confirm the old pickup countdown is no longer shown. After cancellation, check all three roles.",
    ],
    expected:
      "Stale positions are identified. Recovery uses the latest backend state without inventing unreceived tracks or retaining an obsolete ETA.",
    verified:
      "A verified offline reassignment, reconnection and GPS freshness. H verified stale positions and recovery on the original page, followed by cancellation after arrival.",
    missing:
      "Disconnection during booking submission, repeated clicks, extended offline operation, background termination and simultaneous disconnection of all roles were not fully exercised.",
  },
  {
    id: "UC11",
    title: "Failed payment, debt-based booking refusal and repayment",
    status: "Verified in rehearsal",
    scenarios: "B",
    preconditions:
      "Link a rehearsal payment method that fails first and succeeds later, then complete the real backend trip.",
    steps: [
      "After trip completion, check the failed-payment message and unpaid amount.",
      "Attempt another booking while payment is outstanding and inspect the refusal.",
      "Wait according to the existing retry policy and perform the rehearsal repayment.",
      "Confirm the same payment record changes from failure on attempt 1 to success on attempt 2.",
      "Check the same order's paid result in history, then proceed to rating.",
    ],
    expected:
      "Repayment retains the original order and payment IDs. It does not recreate the order or resubmit completion to charge twice.",
    verified:
      "B's same paymentId changed from failed/attempt1 to captured/attempt2 for TWD 85. Booking refusal while in debt and repayment were verified.",
    missing:
      "This result uses a simulated PSP. Real-card authorization, settlement, duplicate callbacks, refunds and other production payment behavior require separate verification.",
  },
  {
    id: "UC12",
    title: "Ride-document downloads and recovery when not ready",
    status: "Partially verified",
    scenarios: "A B",
    preconditions:
      "Use original completed orders with authoritative backend snapshots. Downloads must be marked as rehearsal documents, not official records.",
    steps: [
      "Open ride documents from the original trip.",
      "Check order, fleet, masked driver details, plate, pickup and drop-off times, route, distance, fare and payment.",
      "Download the rehearsal HTML and E04, refresh and reopen the same order.",
      "Also exercise documents that are not ready, temporary failures and retrieval retries, checking the explanation and retry entry.",
    ],
    expected:
      "Documents agree with the original order and payment. Not-ready documents are not shown as officially issued, and rehearsal documents remain clearly marked.",
    verified:
      "A and B retained 4 complete HTML files: two synthetic E04 documents and two rehearsal records. Same-order history and downloads were verified.",
    missing:
      "This version did not independently trigger not-ready recovery. Official operator data, official issuance and operational acceptance remain incomplete.",
  },
  {
    id: "UC13",
    title: "High ratings and immutability after submission",
    status: "Partially verified",
    scenarios: "A E",
    preconditions:
      "Complete the trip and meet the original payment and rating rules. Retain same-order state before and after the first submission.",
    steps: [
      "A selects five stars and submits, then checks the thank-you screen and original order.",
      "E submits two stars, refreshes and checks that the rating entry disappears.",
      "A second rating-change request for E must be refused. Read back the first score and contact preference.",
      "Also exercise changing A's five-star rating after submission and rapid repeated submissions.",
    ],
    expected:
      "Each order retains its original rating rules. Submission must not arbitrarily overwrite the first rating or contact preference.",
    verified:
      "A submitted five stars. E hid the entry after refresh; a real BFF change request returned 409 and retained the original two stars and refusal of contact.",
    missing:
      "No independent request tried changing A's five-star rating. All star values, tags, text and rapid repeated submissions still need verification against the original requirements.",
  },
  {
    id: "UC14",
    title: "Low ratings and consent to support contact",
    status: "Verified in rehearsal",
    scenarios: "B E",
    preconditions:
      "Use two separate completed orders to verify agreement and refusal of support contact.",
    steps: [
      "B selects one star, agrees to contact and submits.",
      "Dispatch or support reads the new case and contact preference for that same order.",
      "E selects two stars, leaves contact refused and submits.",
      "Query real cases to confirm E has none, and that refresh and a refused rating change preserve the preference.",
    ],
    expected:
      "Agreement retains consent and creates the corresponding case. Refusal does not invent a support case of that kind.",
    verified:
      "B's one-star/contact=true result created a same-order case. E had two stars/contact=false and no case in the real Ops API.",
    missing:
      "Human support acceptance, successful contact and notification delivery were not verified. Creating a case does not prove the person was contacted.",
  },
  {
    id: "UC15",
    title: "Lost property, fare disputes and service complaints",
    status: "Partially verified",
    scenarios: "A 及 B",
    preconditions:
      "Open cases from original completed orders using synthetic descriptions. Distinguish internal processing from real-world service.",
    steps: [
      "A opens and submits the lost-property form from the original trip, checking the original-order link.",
      "Normal support finds the same case, adds notes and assigns handling.",
      "Record an explicitly simulated outcome, then resolve and close the case.",
      "Read five real history entries, export preparation and five audit acknowledgements, and open the actual audit page.",
      "Separately exercise fare disputes, service complaints, human contact and physical return of property.",
    ],
    expected:
      "The case, every state and audit record trace back to the same order. System closure does not prove the physical item was returned.",
    verified:
      "A completed internal normal-support notes, assignment, resolution and closure for lost property, with five real acknowledgements. B separately demonstrated case creation from a low rating.",
    missing:
      "Fare and service cases, human contact, lost-property claims and physical return were not exercised. Voice callbacks, recordings and background persistence still have incomplete internal wiring.",
  },
  {
    id: "UC16",
    title: "Welfare discounts and wheelchair-accessible service",
    status: "Not offered by this demonstration",
    scenarios: "無",
    preconditions:
      "Check the original service product, discount eligibility, fleet and available accessible vehicles and drivers. Do not substitute an ordinary vehicle.",
    steps: [
      "Check whether the entry offers welfare or discount options and wheelchair-accessible service.",
      "If included in review, provide eligibility, service areas, fees and available supply data.",
      "Use the corresponding service product for place selection, booking, dispatch, boarding, alighting and completion.",
      "Also exercise no available specialist vehicle, ineligibility, cancellation and caregiver assistance.",
    ],
    expected:
      "The selected service, eligibility and quote agree with actual vehicle and driver capabilities. Unsupported service is clearly explained.",
    verified:
      "The current normal reservation entry does not offer this option, and this run did not fully verify it.",
    missing:
      "This demonstration did not cover the item, but the original full-system scope remains. Being outside this demonstration does not make the requirement complete or permanently exclude it.",
  },
];
