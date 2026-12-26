import type { LocalizedResource } from "../../lib/locale-config";

/** zh-TW copy for the bureau-review reference page follows the Passenger app's existing translation resources. */
export const t = {
  title: "新北市交通局審查入口",
  statusIntroPrefix:
    "本頁本身唯讀，不提供建立訂單、取消、派遣或司機端操作；下方連結導向的",
  statusIntroAnd: " 與 ",
  statusIntroSuffix: "才是乘客可實際操作的既有入口，沿乘客本人身分登入與操作。",
  accessHeading: "存取方式與範圍",
  accessAvailableIntro:
    "本服務目前可直接用一般瀏覽器開啟，不需要任何 Google 帳號登入、技術權杖或憑證檔案：",
  loginLinkDesc:
    "— 乘客本人登入（手機號碼或既有帳號，依既有驗證方式），非交通局專屬帳號。",
  reviewLinkDesc: "— 既有共享演練操作頁（需負責單位先行啟用）。",
  noPublicUrlPrefix:
    "本環境尚未開放對外的公開網址，一般瀏覽器暫時無法經由本服務的公開網址到達",
  noPublicUrlMid: "。負責單位需先完成網域、DNS 與憑證設定（詳見",
  noPublicUrlSuffix:
    "），本頁才會顯示實際可開啟的網址；在那之前，不應把本頁本身當作已解除 403 的證據。",
  driverScopeNote:
    "司機端的上線演練與調度派遣控制畫面不在這個對外入口的範圍內：即使以上網址已經公開，一般使用者與交通局承辦同仁都無法透過這個入口看到或操作司機端功能，只能使用乘客本人既有的登入、預約與行程頁面。",
  fullConfigPrefix: "完整的部署設定、權限細節與操作指令留在",
  fullConfigSuffix: "，本頁只呈現一般使用者需要知道的存取方式與範圍。",
  currentCasesHeading: "目前操作程序（UC01–UC16）",
  currentCasesIntro:
    "以下共16案、83個操作步驟，逐案列出如何核對、預期結果、已取得的證據及仍缺條件。A／B／C等字母是演練情境代碼；跨版本同字母不是同一訂單，各取消情境也各用獨立訂單。列出步驟不表示已通過；GitHub隔離驗證、共享實跑及正式外部條件分開記錄。",
  currentActorsNote:
    "本開發演練使用合成手機及頁面明示的模擬簡訊碼，不會發送真SMS。乘客使用本人一般登入；調度、司機及客服由負責單位既有授權人員協作。",
  currentEvidenceHeading: "本次資料來源與實跑範圍",
  currentHostedSummary: (tests: number, facts: number, images: number) =>
    `GitHub隔離環境的${tests}個測試通過、0失敗、0略過、0重試，保留${facts}份資料紀錄及${images}張原圖；這不是全部16案通過，與下列共享實跑分開。驗證來源版本：`,
  currentSharedSummary: (tests: number, facts: number, images: number) =>
    `同版共享實跑的${tests}個測試通過、0失敗、0略過、0重試，保留${facts}份資料紀錄及${images}張原圖；測試數不是訂單數，也不是全部16案通過。實跑來源版本：`,
  currentSharedBatchLabel: "；本次驗證批次：",
  currentSharedLimits:
    "本次沒有執行不完整司機／車輛資料的發布情境，也沒有控制共享Google外部故障；各案已明列未執行。付款失敗、低分及其他尚未重跑分支仍保留原版本證據與缺項。模擬簡訊、車司、定位與支付不等於真人運輸或正式憑證。",
  currentDeploymentBatchLabel: "；部署批次：",
  currentIndexLabel: "目前16案索引",
  currentStepsLabel: "目前如何操作／核對：",
  currentVerifiedLabel: "已核對的證據：",
  currentMissingLabel: "仍缺／未涵蓋：",
  sharedRunHeading: "先前已核對的共享實測（61fa）",
  sharedRunSourceLabel: "實測來源版本：",
  sharedRunCheckedAtLabel: "核對時間（UTC）：",
  sharedRunBatchLabel: "驗證批次：",
  sharedRunScope:
    "以下是已完成的核心與加驗流程紀錄。來源版本指這批實測使用的程式，不代表本頁目前執行的版本，也不代表整個驗證批次完成。",
  sharedRunSummary: (
    orders: number,
    coreStages: number,
    additionalStages: number,
    tests: number,
    retries: number,
  ) =>
    `${orders} 張演練新訂單，${coreStages} + ${additionalStages} = ${coreStages + additionalStages} 個階段；${tests} 個測試通過、無失敗或跳過、測試重試 ${retries} 次。這不是全部 16 案通過，也不能與下方歷史步驟合併計算。`,
  sharedRunGroupHeader: "核對項目",
  sharedRunResultHeader: "本次結果",
  sharedRunLimitsHeader: "仍未涵蓋",
  sharedRunChecks: [
    {
      label: "首次登入與條款",
      result:
        "從一般登入頁走手機驗證碼流程並成功登入；首次條款視窗確實出現，同一帳戶保存並讀回條款與隱私版本。簡訊收件來源明示模擬。",
      limits:
        "未勾選、拒絕、錯碼、過期、重寄，以及登出、到期登入狀態仍需各自補驗。正向結果有實際頁面操作與帳戶讀回，但沒有條款視窗原圖。",
    },
    {
      label: "費用、付款與取消",
      result:
        "A、B、E 三單各為演練 TWD85；B 沿同一付款紀錄從首次失敗變為第二次成功。C、D、F、G、H 五張原單取消後均無行程扣款、付款或評價紀錄；抵達後放棄確認不送出取消，確認後三端一致，原車司可供下一單使用。",
      limits:
        "上車後／待補憑證時的取消拒絕仍需原頁面與同單資料補驗；模擬付款不等於真卡清算或退款完成。",
    },
    {
      label: "媒合與接單期限",
      result:
        "90 秒是尚未指派的媒合工作逾時門檻，60 秒是已指派任務的接單期限；依工作與指派狀態適用，不能簡化為即時／預約的二分。本乘客入口仍只提供預約。",
      limits:
        "這兩組流程未完成真實 90 秒媒合逾時驗證；報價到期、接單逾時與拒派恢復的其他專用結果不併入此處的 108 階段。",
    },
    {
      label: "司機、地址與連線恢復",
      result:
        "改派維持原訂單並更新車牌。F 本次使用 Google 地址搜尋與反查，定位拒絕不發反查，超區不建單，恢復合法地址後正常預約及取消。H 暫停模擬定位，原頁顯示延遲並在恢復後更新；G 原司機婉拒後沿同單改派。",
      limits:
        "必要司機資料缺漏、圖資故障／逾時／零候選、送出中斷線或回應遺失、重複請求與跨裝置仍未補齊；G 的新司機行程畫面未收錄。模擬定位不等於實體道路定位。",
    },
    {
      label: "文件、評價、申訴與特殊服務",
      result:
        "A、B 保留同單四份 HTML，其中兩份為完整合成乘車證明，均明標非正式。A 失物案完成內部備註、指派、解決、關閉及五次稽核回執；低分同意聯絡時建案，E 不同意聯絡時無案，改分被拒後原分數不變。歷史重整保留原三單。",
      limits:
        "文件未就緒／失敗後重取、正式開立與業者資料、車資／服務申訴、真人聯繫及物品返還仍待驗。福利／無障礙的產品、資格、供給及適用旅程仍保留，不能用一般預約或合成文件代替。",
    },
    {
      label: "取消、完程與手機提示",
      result:
        "原圖可見 A 完程追蹤已結束；C 取消與 G 婉拒的主狀態正確，演練區顯示目前沒有活動任務。建單前的聯絡手機提示只出現一次，明示登入驗證與聯絡驗證各自獨立，並提供帳號管理連結。",
      limits:
        "C、G 的追蹤卡不在原圖範圍，不能據此宣稱已看見該卡；A 原圖也未顯示完整訂單編號。終態與提示的窄範圍結果不等於全部行程分支完成。",
    },
  ],
  sharedRunCancellationPolicy:
    "現行政策：允許取消時不收取消費，並核對沒有錯扣或額外付款。退款只在有實際已扣款時另行核對；未扣款的取消不需要假造退款。下方歷史原文的「取消費／退款」待驗敘述，不是新增取消費的規則。",
  sharedRunSimulationLimits:
    "車司資格、司機定位、支付與通知的外部來源仍明示模擬；內部訂單、身份、費用、派遣、付款與案件走原流程。本次結果不證明真人運輸、電話接通或正式營運憑證。",
  verifiedCasesHeading: "歷史已驗證案例摘要（48d94）",
  historicalScopeNote:
    "下方 48d94 快照原文完整保留；其中「本版」「已驗」及「尚未覆蓋」均指當時的演練，不直接代表現況。上方較新的實測只補充已核對部分，沒有改寫舊結果或抹除其餘缺項。",
  sourceSnapshotLabel: "來源快照：",
  sourceSnapshotSeparator: "），檢查時間",
  stageGroupHeader: "階段群組",
  stepCountHeader: "步驟數",
  resultHeader: "結果",
  totalLabel: "合計",
  caseListHeading: "歷史案例清單（UC01–UC16，原文封存）",
  caseListIntro:
    "每一案例可展開查看前提、步驟、預期結果、實際驗證內容與尚未覆蓋的部分；狀態文字逐案各自撰寫，不套用單一通過／不通過標籤，避免掩蓋個別案例的實際缺口。",
  scenarioLabel: "情境：",
  preconditionLabel: "前提：",
  stepsLabel: "步驟：",
  expectedLabel: "預期結果：",
  verifiedLabel: "實際驗證：",
  missingLabel: "尚未覆蓋：",
  archiveHeading: "歷史完整原圖與離線封存（48d94）",
  archivePrefix:
    "本頁上方已逐案列出詳細步驟與驗證內容；若需要原始畫面截圖，另有雜湊驗證之離線示範包（",
  archiveMid: "個檔案，SHA-256",
  archiveSuffix:
    "）作為補充，可向負責單位索取；本頁的案例清單本身已是可直接閱讀的完整紀錄，不是離線包的替代摘要。",
} as const;

export const enUS: LocalizedResource<typeof t> = {
  title: "New Taipei City Transportation Department review entry",
  statusIntroPrefix:
    "This reference page is read-only. It does not create or cancel orders, dispatch vehicles or operate the driver interface. The linked ",
  statusIntroAnd: " and ",
  statusIntroSuffix:
    " are the existing interactive passenger entry points. Sign in and operate as the passenger concerned.",
  accessHeading: "Access and scope",
  accessAvailableIntro:
    "This service can currently be opened in an ordinary browser without a Google account, technical token or credential file: ",
  loginLinkDesc:
    "— The passenger's own sign-in, using a phone number or existing account and its existing verification method. This is not a Transportation Department account.",
  reviewLinkDesc:
    "— Existing shared-rehearsal controls, which must first be enabled by the responsible team.",
  noPublicUrlPrefix:
    "This environment has no configured public URL yet. An ordinary browser cannot currently reach ",
  noPublicUrlMid:
    " through a public URL for this service. The responsible team must first configure the domain, DNS and certificate (see ",
  noPublicUrlSuffix:
    "). This page will then show usable URLs. Until then, this page itself is not evidence that the 403 access restriction has been resolved.",
  driverScopeNote:
    "Driver rehearsal and dispatch controls are outside this public entry's scope. Even when the URLs above are public, ordinary users and Transportation Department reviewers cannot view or operate driver functions through this entry. They can use only the passenger's existing sign-in, booking and ride pages.",
  fullConfigPrefix:
    "Complete deployment settings, permission details and operating commands are kept in ",
  fullConfigSuffix:
    ". This page presents only the access information and scope relevant to ordinary users.",
  currentCasesHeading: "Current operating procedures (UC01–UC16)",
  currentCasesIntro:
    "The following 16 cases contain 83 operating steps. Each case lists checks, expected results, available evidence and missing prerequisites. Letters such as A, B and C identify rehearsal scenarios. The same letter in different versions does not identify the same order, and each cancellation scenario uses a separate order. Listed steps do not imply a pass. GitHub-isolated verification, shared-environment runs and formal external prerequisites are recorded separately.",
  currentActorsNote:
    "This development rehearsal uses synthetic phone numbers and explicitly labeled simulated SMS codes; no real SMS is sent. The passenger uses ordinary personal sign-in. Existing authorized dispatch, driver and support staff collaborate on the other roles.",
  currentEvidenceHeading: "Data sources and executed scope for this run",
  currentHostedSummary: (tests: number, facts: number, images: number) =>
    `${tests} tests passed in the GitHub-isolated environment, with 0 failures, 0 skips and 0 retries; ${facts} data records and ${images} original images were retained. This does not mean all 16 cases passed and is separate from the shared-environment runs below. Verification source version: `,
  currentSharedSummary: (tests: number, facts: number, images: number) =>
    `${tests} tests passed in the shared environment on the same version, with 0 failures, 0 skips and 0 retries; ${facts} data records and ${images} original images were retained. The test count is neither an order count nor proof that all 16 cases passed. Executed source version: `,
  currentSharedBatchLabel: "; verification batch: ",
  currentSharedLimits:
    "This run did not execute publication with incomplete driver or vehicle data, or induce a shared Google service failure. Each case explicitly identifies what was not executed. Payment-failure, low-rating and other branches not rerun retain their original-version evidence and gaps. Simulated SMS, drivers, vehicles, locations and payments do not establish real transport or official credentials.",
  currentDeploymentBatchLabel: "; deployment batch: ",
  currentIndexLabel: "Current 16-case index",
  currentStepsLabel: "Current actions and checks: ",
  currentVerifiedLabel: "Checked evidence: ",
  currentMissingLabel: "Missing or outside scope: ",
  sharedRunHeading: "Previously checked shared-environment run (61fa)",
  sharedRunSourceLabel: "Executed source version: ",
  sharedRunCheckedAtLabel: "Checked at (UTC): ",
  sharedRunBatchLabel: "Verification batch: ",
  sharedRunScope:
    "These are completed core and additional flow records. The source version identifies the code used for this run; it does not identify the currently running page version or establish that the entire verification batch is complete.",
  sharedRunSummary: (
    orders: number,
    coreStages: number,
    additionalStages: number,
    tests: number,
    retries: number,
  ) =>
    `${orders} new rehearsal orders, with ${coreStages} + ${additionalStages} = ${coreStages + additionalStages} stages; ${tests} tests passed, with no failures or skips and ${retries} test retries. This does not mean all 16 cases passed, and these counts cannot be combined with the historical steps below.`,
  sharedRunGroupHeader: "Check",
  sharedRunResultHeader: "Result for this run",
  sharedRunLimitsHeader: "Still outside scope",
  sharedRunChecks: [
    {
      label: "First sign-in and terms",
      result:
        "The ordinary phone verification-code flow successfully signed in. The first-use terms dialog appeared, and the same account saved and read back the terms and privacy versions. SMS delivery was explicitly simulated.",
      limits:
        "Unchecked or declined consent, wrong or expired codes, resend, sign-out and expired sessions still need separate checks. The positive result includes actual page actions and account readback, but no original image of the terms dialog.",
    },
    {
      label: "Fares, payments and cancellations",
      result:
        "Orders A, B and E each had a rehearsal fare of TWD85. B used the same payment record from the first failure to the second successful attempt. After cancellation, the five original orders C, D, F, G and H had no ride charge, payment or rating record. Abandoning the arrival-stage cancellation confirmation sent no cancellation; confirming made all three roles agree, and the original vehicle and driver became available for the next order.",
      limits:
        "Cancellation rejection after boarding or while waiting for supporting documents still needs original-page and same-order data checks. Simulated payments do not establish actual card settlement or completed refunds.",
    },
    {
      label: "Matching and acceptance deadlines",
      result:
        "The 90-second threshold is the matching-job timeout before assignment; 60 seconds is the acceptance deadline for an assigned task. They apply according to job and assignment status and cannot be simplified to immediate versus advance booking. This passenger entry still supports advance bookings only.",
      limits:
        "These two flow groups did not complete an actual 90-second matching-timeout check. Other dedicated quote-expiry, acceptance-timeout and rejected-dispatch recovery results are not included in the 108 stages here.",
    },
    {
      label: "Driver, address and connection recovery",
      result:
        "Reassignment kept the original order and updated its license plate. F used Google address search and reverse geocoding in this run. Denying location permission triggered no reverse lookup; an out-of-area address created no order; restoring a valid address allowed normal booking and cancellation. H paused simulated locations, showed a delay on the original page and updated after resuming. G reassigned the same order after the original driver's rejection.",
      limits:
        "Missing required driver data, map failures, timeouts or zero candidates, disconnection or a lost response during submission, duplicate requests and cross-device use remain incomplete. G's replacement-driver ride screen was not captured. Simulated locations do not establish real road positioning.",
    },
    {
      label: "Documents, ratings, complaints and special services",
      result:
        "A and B retained four HTML documents tied to their orders. Two were complete synthetic ride certificates, explicitly marked unofficial. A's lost-property case completed internal notes, assignment, resolution, closure and five audit receipts. A low rating with contact consent created a case; E without contact consent created none. An attempted rating change was rejected and the original score stayed unchanged. Refreshing history retained the original three orders.",
      limits:
        "Document not-ready or failure recovery, official issuance and operator details, fare and service complaints, real contact and return of lost property still need verification. Welfare and accessible-service products, eligibility, supply and applicable journeys remain required; ordinary bookings or synthetic documents do not replace them.",
    },
    {
      label: "Cancellation, completion and phone prompts",
      result:
        "Original images show that A's tracking ended after completion. The main states for C's cancellation and G's rejection were correct, and the rehearsal area showed no active task. The pre-booking contact-phone prompt appeared only once, explicitly separated sign-in verification from contact verification, and offered an account-management link.",
      limits:
        "C and G's tracking cards were outside the original image bounds, so their visibility is unproven. A's original image also did not show its full order ID. These narrow terminal-state and prompt results do not establish every ride branch.",
    },
  ],
  sharedRunCancellationPolicy:
    "Current policy: cancellation has no fee when allowed, with checks for incorrect or additional charges. Refunds are checked separately only when a charge was actually made. An uncharged cancellation needs no fabricated refund. Historical pending checks mentioning cancellation fees or refunds below do not introduce a cancellation-fee rule.",
  sharedRunSimulationLimits:
    "External driver and vehicle qualifications, driver locations, payments and notifications remain explicitly simulated. Internal orders, identity, fares, dispatches, payments and cases use their original flows. These results do not establish real transport, a connected phone call or official operating credentials.",
  verifiedCasesHeading: "Historical verified-case summary (48d94)",
  historicalScopeNote:
    "The original 48d94 snapshot below is preserved in full. Its references to this version, verified results and missing coverage describe that historical rehearsal and do not directly describe current conditions. Newer checks above supplement only what was actually checked; they neither rewrite old results nor erase remaining gaps.",
  sourceSnapshotLabel: "Source snapshot: ",
  sourceSnapshotSeparator: "); checked at ",
  stageGroupHeader: "Stage group",
  stepCountHeader: "Step count",
  resultHeader: "Result",
  totalLabel: "Total",
  caseListHeading: "Historical case list (UC01–UC16, archived original)",
  caseListIntro:
    "Expand each case to read its prerequisites, steps, expected outcomes, actual checks and missing coverage. Status text is written separately for every case rather than replaced with a single pass/fail label that could conceal its specific gaps.",
  scenarioLabel: "Scenario: ",
  preconditionLabel: "Prerequisites: ",
  stepsLabel: "Steps: ",
  expectedLabel: "Expected result: ",
  verifiedLabel: "Actual checks: ",
  missingLabel: "Not yet covered: ",
  archiveHeading:
    "Complete historical original images and offline archive (48d94)",
  archivePrefix:
    "Detailed actions and checks are listed case by case above. Original screenshots are also available in a hash-verified offline demonstration archive (",
  archiveMid: " files, SHA-256 ",
  archiveSuffix:
    ") from the responsible team. The case list on this page is itself a complete readable record, rather than a substitute summary of the offline archive.",
};
