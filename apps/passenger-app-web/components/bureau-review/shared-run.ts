import type { BureauReviewCase } from "./content";

// Fixed evidence metadata, not the revision currently serving this page.
// The two completed suites are qualified separately from the rest of the run.
export const BUREAU_REVIEW_SHARED_RUN = {
  evidenceSourceSha: "61fa7cf44fb25d8be36634357fa3549286b96b84",
  workflowRunId: 39187969683,
  checkedAtUtc: "2026-10-19T02:49:02Z",
  orderCount: 8,
  coreStages: 48,
  additionalStages: 60,
  testCount: 2,
  testRetries: 0,
  artifacts: [
    {
      id: 12159932019,
      completedAtUtc: "2026-10-19T02:34:38Z",
      sha256:
        "811c3c323aede0aecb4fbed1849ec8f7f1dfd06fa72d7ead3da4c9ab58833ef0",
    },
    {
      id: 12159612755,
      completedAtUtc: "2026-10-19T02:41:46Z",
      sha256:
        "c81bd40a3e8cc97ff7f1f82aabce89fa6b7756fe1271d1882a1202058a731da7",
    },
  ],
} as const;

// Hosted definition evidence and actual shared runtime are separate records.
// The shared eight tests include two explicit unexecuted subbranches.
export const BUREAU_REVIEW_CURRENT_EVIDENCE = {
  hosted: {
    sourceSha: "2fd89764be352843bfa545158a7083add5197029",
    actualCheckoutSha: "93bd948e1d6ddc837587e0fa9f2c50ac7c529f49",
    workflowRunId: 39225527925,
    testCount: 8,
    failedCount: 0,
    skippedCount: 0,
    testRetries: 0,
    factCount: 25,
    imageCount: 36,
    artifactId: 12176230958,
  },
  shared: {
    sourceSha: "4cf8eadadb4e74e736c1c5f88286645e0fa84aa0",
    definitionSha: "2fd89764be352843bfa545158a7083add5197029",
    deploymentRunId: 39229683109,
    deploymentStatus: "deployed_health_passed_operational_fleet_failed",
    deploymentSuccessJobs: 18,
    deploymentFailedJobs: 1,
    builtinPassengerSuitesExecuted: 0,
    status: "checked",
    workflowRunId: 39233244101,
    jobId: 117996060055,
    checkedAtUtc: "2026-10-19T10:10:55Z",
    testCount: 8,
    failedCount: 0,
    skippedCount: 0,
    testRetries: 0,
    factCount: 26,
    imageCount: 33,
    explicitUnexecutedBranches: 2,
    artifactId: 12179385626,
    artifactSha256:
      "8f2941d1f25a0953a9c1237aeaa75a4f427da80f2398d7e8b9db410458a91074",
  },
} as const;

// Current operating procedures. The original16 historical cases stay frozen
// in content.ts; listing a procedure is not a claim that it passed.
export const BUREAU_REVIEW_CURRENT_CASES: readonly BureauReviewCase[] = [
  {
    id: "UC01",
    title: "首次使用與正常預約搭乘",
    status: "本版共享首次、回訪與OTP負向已核對；正式外部條件仍待",
    scenarios: "A",
    preconditions:
      "使用獨立新戶及回訪帳戶，合成手機的簡訊收件來源明示模擬；正常預約須符合原時間條件。",
    steps: [
      "從一般登入頁輸入合成手機，使用頁面標示的「模擬簡訊驗證碼」完成原 OTP 登入；本環境未發送真實簡訊。",
      "首次使用時閱讀條款與隱私說明，勾選後繼續並確認同意已儲存；回訪時確認讀回既有有效同意。首次與回訪分開核對，實跑範圍以本案證據及缺漏為準。",
      "選新北示範上、下車地點及有效未來時間，試算車資，閱讀並勾選本次費用確認後預約。",
      "調度用乘客原訂單建立派遣，司機接受並前往；乘客核對車牌與司機。",
      "司機抵達後實際等到預約時間，再開始、完成行程。",
      "乘客確認付款結果，查看歷史與演練乘車文件，送出五星。",
      "另用獨立帳戶核對首次同意門檻：未勾時不能繼續，勾選後可繼續，再取消勾選應停用；選「不同意並登出」後返回登入入口，原登入狀態不能再讀帳戶。",
      "用另一帳戶連續五次輸入錯誤驗證碼，核對剩餘次數4、3、2、1與第五次後鎖定。",
      "分開核對原60秒冷卻後重送，以及取碼後真實等301秒過期：舊驗證資料應被拒絕，新碼可登入；過期時驗證鍵及六個輸入欄應停用，重新取碼後可恢復。",
    ],
    expected:
      "同一訂單依序走到完程、付款與評價；預約時間之前不能藉演練跳過時間條件。",
    verified:
      "4cf8共享實跑確認首次勾選門檻、拒絕後登出且讀帳戶回401、五次錯碼鎖定、原60秒重送、真實等301秒後的過期拒絕與重取恢復，以及同帳戶有效同意回訪；同版原單正常完程、付款與五星也已核對。2fd897隔離驗證另存。",
    missing:
      "自然登入期限到期及舊條款／隱私版本過期後重新同意仍缺。圖片只證明實際拍到的狀態，其他狀態依操作紀錄核對；真實簡訊送達及正式條款採認另驗。",
  },
  {
    id: "UC02",
    title: "回訪登入付款方式與歷史恢復",
    status: "本版共享帳戶、付款方式與另一瀏覽器恢復已核對",
    scenarios: "A B C",
    preconditions:
      "同一乘客本人帳戶已有付款方式及歷史；另一瀏覽器的登入恢復與兩支實體手機分開核對。",
    steps: [
      "重新登入一般乘客入口。",
      "檢查既有付款方式及預設選項。",
      "前往歷史列表，開啟已完成與已取消的原訂單。",
      "重整頁面，核對訂單、付款、評價與取消狀態仍一致。",
      "補測更換預設卡、登出再登入及另一裝置回訪。",
    ],
    expected: "回訪與重整保留真後端資料；每一歷史項目開啟正確原單。",
    verified:
      "4cf8共享實跑確認兩張本人付款方式、唯一預設切換、放棄刪除不送請求、使用中的卡片刪除被拒及取消後刪除；另一瀏覽器登入後恢復同帳戶與同一原單，改用其他帳戶不能取用原請求。",
    missing:
      "另一瀏覽器不等於兩支實體手機；真實簡訊、真實支付服務及自然登入到期後恢復仍缺。綁卡前的選址圖不能當作兩張卡與預設切換的原圖。",
  },
  {
    id: "UC03",
    title: "費用告知與未勾選確認",
    status: "本版共享費用重確認與原請求唯一建單已核對",
    scenarios: "D 及 A B",
    preconditions:
      "取得有效報價，從未勾選本次費用確認開始；重新報價後重新核對。",
    steps: [
      "試算車資，閱讀費用範圍與當次說明。",
      "保留費用確認未勾選，觀察確認鍵停用。",
      "勾選確認後送出預約。",
      "若修改地點或重新報價，重新檢查當次確認狀態。",
    ],
    expected: "未確認當次費用時不能建單；新的報價不能沿用舊確認。",
    verified:
      "4cf8共享實跑確認草稿重載、重新報價後清除舊費用確認、未勾不能叫車、重新選本人付款方式，以及新確認後以同一原請求恢復唯一訂單。",
    missing: "正式營運費用與條款文案採認仍待，不以演練文字代替。",
  },
  {
    id: "UC04",
    title: "預約時間錯誤與報價過期",
    status: "本版共享午夜草稿已核對；15分鐘報價到期分列",
    scenarios: "D I",
    preconditions:
      "保留原報價15分鐘效期及實際提前時間政策；演練1分鐘設定不等於正式營運規則。",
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
      "4cf8共享實跑確認合法午夜草稿保存／重載與重新報價。2fd897的獨立隔離驗證另真等15分鐘報價到期後恢復；這不是本次共享八測試的內容。",
    missing:
      "本版共享的完整15分鐘報價到期流程尚未執行；完整跨裝置／跨時區及正式提前時間規則組合仍未全部覆蓋。",
  },
  {
    id: "UC05",
    title: "各階段取消與取消確認",
    status: "本版共享行程中拒絕取消及正常完程已核對；其餘階段分列",
    scenarios: "F C D H",
    preconditions:
      "各取消階段使用獨立新單；不改已取消舊單製造下一階段；直接取消拒絕由驗證人員沿原乘客身分核對。",
    steps: [
      "F 建單但尚未派遣時取消，查回原單。",
      "C 指派後、司機接受前取消，確認司機不能再接受。",
      "D 司機接受後由乘客取消，三端核對原單。",
      "H 司機抵達後先關閉取消確認，再開啟並確認取消。",
      "查回取消歷史、付款與評價是否產生，確認原車司可供下一筆訂單使用。",
      "另用一筆正常開始的行程，檢查行程中取消入口應停用並說明原因；找不到按鈕不能當作已驗停用。",
      "由驗證人員以同一乘客登入身分直接送出取消請求，核對409與原訂單、任務、費用及付款未被改變；GitHub隔離驗證與共享同版實跑分開記錄。",
    ],
    expected:
      "放棄確認不取消；確認後三端為同一取消結果、舊任務不能繼續，原單歷史保留。",
    verified:
      "4cf8共享原單行程中取消鍵確實停用，同乘客身分直接取消回409 ORDER_NOT_CANCELABLE，原訂單／任務／指派／付款不變；之後同單正常完程。其他本次原單在允許的上車前階段正常取消，沒有強制改狀態或行程扣款。61fa接受前／後與抵達後放棄及確認取消仍保留為舊共享證據。",
    missing:
      "本次未重跑全部接受前／後、抵達後取消確認組合。允許取消時不收取消費；退款僅適用已實際扣款。待補憑證仍缺可達拍照及上傳入口，不可塞假憑證或改任務狀態。",
  },
  {
    id: "UC06",
    title: "無車拒接接單逾時與拒派恢復",
    status: "本版共享90秒媒合恢復已核對；60秒接單與拒派分列",
    scenarios: "C G K L",
    preconditions:
      "區分尚未指派的90秒媒合工作與已指派任務的60秒接單期限；保持原背景排程，不手動觸發逾時。",
    steps: [
      "C 先維持無車，查空候選及待重派狀態，恢復供給後在原單繼續。",
      "G 司機先保留不送出拒接，再真正婉拒，由調度重派原單。",
      "K 顯示任務後不接受、不拒絕，實際等原60秒接單期限及背景排程處理。",
      "K 檢查原任務失效，在同一訂單建立新的派遣與任務，接受後取消。",
      "L 候選顯示後暫停供給，發出指派取得真409；恢復供給後沿原單與原派遣重新指派，接受後取消。",
      "另沿既有一般即時訂單流程建新單，由調度正常派遣後保持不指派，等原90秒政策及背景排程判定媒合逾時；再沿同一原始訂單正常重派並由司機接受。",
      "記錄當時是否有供給候選，分開核對「有候選但未指派」與「無供給」。此流程不是在乘客預約頁新增即時選項，也不能用60秒接單逾時代替。",
    ],
    expected:
      "無供給、拒接、逾時與資格變更均顯示可理解的狀態；恢復沿原訂單，舊任務不能繼續。",
    verified:
      "4cf8共享沿既有一般即時訂單流程真等90秒媒合政策與背景排程，實際103723毫秒讀到逾時，再沿同一原單恢復、接單及正常取消。2fd897另有60秒接單逾時與拒派恢復的獨立隔離通過紀錄；乘客預約入口沒有新增即時服務選項。",
    missing:
      "本次共享未執行60秒接單逾時及拒派409恢復。有候選但未指派不等於無供給；合成供給控制不證明真實市場或真人接送。",
  },
  {
    id: "UC07",
    title: "改派後重新核對司機與車牌",
    status: "本版共享改派、重連與正常完程已核對；實車仍待",
    scenarios: "A G",
    preconditions:
      "需負責單位既有授權的調度及兩組合成車司協作；乘客始終保留原訂單。",
    steps: [
      "在一般調度頁先指派一位演練司機，再改派另一位；期間讓乘客短暫離線。",
      "乘客恢復連線，檢查更新後司機、車牌與改派提示。",
      "確認舊任務已取消、新任務仍屬同一訂單。",
      "在原乘客頁完整核對更新後的車牌，並與調度及新司機畫面比對。",
      "現場上車前再次核對實車與畫面資訊。",
    ],
    expected: "車牌更新清楚且完整；舊司機不得執行新任務；訂單維持唯一。",
    verified:
      "4cf8共享原單舊司機任務取消、新司機接受／前往／抵達／開始，離線重連後同單正常完程；乘客、新舊司機與調度關係讀回及主頁完成／追蹤結束原圖均已保存。",
    missing: "真人實車、實體證照及現場上車核對仍缺，合成車牌不能代替。",
  },
  {
    id: "UC08",
    title: "司機資料不足與聯絡不可用",
    status: "缺車色拒派僅隔離已驗；本版共享缺資料情境未執行",
    scenarios: "D",
    preconditions:
      "資料不足由既有可達驗證條件準備；不能把只有API201當作電話已接通。",
    steps: [
      "在已接單頁查看車牌、司機及資格資訊。",
      "按聯絡司機，走原訂單聯絡命令。",
      "外部電話無法使用時查看明確提示、客服入口及重試選項。",
      "補測缺少司機或車輛必要欄位時的畫面與處置，避免顯示不完整指派卡。",
    ],
    expected: "聯絡不可用時明確說明並提供替代；資料不足不能顯示為已完整核實。",
    verified:
      "2fd897隔離驗證確認必要車色缺漏時拒絕指派、原單沒有指派司機。本次4cf8共享沒有正常發布不完整揭露資料的操作，已明記該分支未執行。61fa聯絡不可用提示、客服及重試仍屬舊共享證據，未表示真人通話成功。",
    missing:
      "本版共享缺資料情境未執行；其餘必要欄位、司機資料缺漏與聯絡故障組合仍缺。登入及聯絡手機獨立，未要求SMS聯絡驗證不得冒作阻擋預約。真人通話及真資格資料仍待。",
  },
  {
    id: "UC09",
    title: "定位拒絕超區地址與圖資故障",
    status: "本版共享固定地點報價已核對；外部圖資故障未執行",
    scenarios: "F",
    preconditions:
      "一般選址與固定選點分開；外部圖資故障只控制供應商邊界，內部驗證、費用及建單維持原流程。",
    steps: [
      "拒絕瀏覽器定位，確認沒有發出反查。",
      "授權明示的模擬座標，走原反查與地址搜尋。",
      "從真供應商候選選取地點，檢查地址與座標一致。",
      "選台中超出本服務區的目的地，試算取得不服務，確認無報價快照、無建單。",
      "改回可服務地點，重新試算、返回修改、確認建單，再取消及查回。",
    ],
    expected: "定位拒絕可轉手動選址；超區不能建單；改合法地址可恢復原流程。",
    verified:
      "4cf8共享沿固定演練地點走真報價、草稿及建單；本次沒有替換Google外部來源，受控故障分支明記未執行。2fd897隔離另通過圖資斷線／逾時／零候選、消歧與恢復；61fa真Google反查／搜尋／路線及超區恢復仍是舊共享證據。",
    missing:
      "本版共享受控外部供應商故障及一般Google選址全流程未在本次八測試重跑；不能把隔離受控故障當共享Google實際故障。實體GNSS、原生底圖、道路導航未驗，恢復圖不能代替每張故障圖。",
  },
  {
    id: "UC10",
    title: "位置延遲離線與重連",
    status: "本版共享三端斷線、原請求恢復及中性地圖提示已核對",
    scenarios: "A H",
    preconditions:
      "保留原訂單與原叫車請求；回應不明時重試同一請求，不另建行程。背景定位外部來源仍明示模擬。",
    steps: [
      "A 讓乘客離線時改派，恢復連線後核對新車牌與原訂單。",
      "H 保持原乘客頁，暫停定位來源直到顯示更新延遲。",
      "恢復來源後確認讀到新的司機位置與正常新鮮度。",
      "司機抵達後確認不再顯示舊接客倒數；取消後查看三端結果。",
      "另在行程開始後的同一原行程中讓乘客頁斷線至少65秒，重連後比對原訂單、最新狀態、位置新鮮度及可用操作；GitHub隔離驗證不能代替共享同版實跑、手機系統關閉應用程式或數小時斷網。",
    ],
    expected:
      "過期位置有提示；恢復時以後端最新狀態為準，不能虛構未收到的軌跡或延用舊 ETA。",
    verified:
      "4cf8共享三端真離線67015毫秒後恢復原單／任務／指派／金流。真建單已完成但瀏覽器遺失回應後，重載及另一瀏覽器仍沿原請求取得同一訂單；改內容回409、其他帳戶不能取用。原圖顯示「目前沒有可顯示的地圖資料」與同請求重試，沒有聲稱已取得司機位置。",
    missing:
      "數小時長離線、手機系統關閉應用程式或終止背景運作仍缺。處理結果不明時應沿原請求重試；其他稽核紀錄及通知是否送達須另驗。",
  },
  {
    id: "UC11",
    title: "扣款失敗欠款拒約與補繳",
    status: "本版正常付款已核對；付款失敗及補繳保留舊證據",
    scenarios: "B",
    preconditions:
      "使用明示模擬的付款方式，保留原訂單與付款編號；不重新完程或新建訂單來補繳。",
    steps: [
      "完成行程後檢查付款失敗提示與未付金額。",
      "有欠款時嘗試再次預約，查看拒絕。",
      "依既有重試政策等待並執行演練補繳。",
      "確認沿同一付款紀錄由第1次失敗變為第2次成功。",
      "回歷史查看同單已付結果，再進評價。",
    ],
    expected: "補繳保留原訂單與付款編號，不藉重建訂單或重送完程重複扣款。",
    verified:
      "4cf8共享本次正常完程單的演練付款為85元，沒有另執行B付款失敗與補繳。61fa B沿同一付款紀錄由第1次失敗至第2次成功、欠款拒約及補繳保留；2fd897原核心與加驗的隔離通過紀錄亦另列。",
    missing:
      "本版共享B付款失敗／補繳的原頁面與同一付款讀回尚未執行。真卡授權、清算、退款、重複付款通知及多個處理程序同時執行仍須另驗，不把模擬支付當正式通過。",
  },
  {
    id: "UC12",
    title: "乘車文件下載與未就緒恢復",
    status: "本版共享未就緒、離線重試與同單文件恢復已核對",
    scenarios: "A B",
    preconditions:
      "使用未完程與正常完程的同一原單，保存付款及不可變快照；下載品須明標演練非正式。",
    steps: [
      "從原行程開啟乘車文件。",
      "核對訂單、車隊、遮碼司機資料、車牌、上下車時間、路線、里程及車資支付。",
      "下載明標演練的HTML紀錄與合成E04，重整後再開同一原訂單；不得視為正式開立憑證。",
      "在未完程原單核對準備中提示、斷線失敗及重試入口；恢復連線後仍沿同一原單重取，正常完程後再核對文件。",
    ],
    expected:
      "文件與原訂單及付款一致，未就緒不顯示為正式開立完成；演練品始終清楚標識。",
    verified:
      "4cf8共享未完程原單顯示文件準備中，斷線失敗後有重試，恢復仍為未就緒；正常完程後同一原單文件恢復，付款與不可變快照讀回一致。",
    missing:
      "正式E04開立業者、行程當時所屬業者、已結清付款連結、總額及通行費規格仍待確認。圖上PDF／HTML按鈕不等於已查驗下載檔內容，合成文件不能當正式開立。",
  },
  {
    id: "UC13",
    title: "高分評價與送出後不可修改",
    status: "本版共享五星不可覆寫已核對；其他星等分列",
    scenarios: "A E",
    preconditions:
      "正常完程且符合原付款／評價規則，保留首次送出前後的同單資料。",
    steps: [
      "A 選五星並送出，查看感謝畫面與原單。",
      "E 送出兩星後重整，檢查評價入口消失。",
      "E 再次改分請求應被拒絕，查回第一次分數與聯絡意願。",
      "五星送出後核對再次改分被拒且原評價不變；連續重送及其他評價組合仍須按原條件分開檢查。",
    ],
    expected: "每一單維持原評價規則，送出後不能任意覆寫第一次評價或聯絡意願。",
    verified:
      "4cf8共享原完程單五星後以1星及4星重送均回409；重整隱藏評價入口，原五星及不要求聯絡保持。61fa E兩星及拒絕改分仍是舊共享證據。",
    missing: "其他合法星等、標籤、留言及快速重送組合未因本次五星分支全部通過。",
  },
  {
    id: "UC14",
    title: "低分評價與客服聯絡意願",
    status: "低分聯絡意願保留舊共享證據；本版分支未執行",
    scenarios: "B E",
    preconditions:
      "兩筆獨立完程訂單分別核對願意與不願聯絡，不以另行車資／服務申訴替代低分自動建案。",
    steps: [
      "B 選一星，勾選願意聯絡並送出。",
      "調度／客服查同一訂單的新案件與聯絡意願。",
      "E 選兩星，保持不願聯絡並送出。",
      "用真案件查詢確認 E 無案件，重整與改分被拒後意願仍一致。",
    ],
    expected: "同意時保留意願並建立對應案件；拒絕聯絡不憑空產生同類客服案件。",
    verified:
      "61fa B一星同意聯絡建立同單案、E兩星拒絕聯絡無案保留；2fd897原核心與加驗的隔離流程亦通過。4cf8本次五星不要求聯絡及另行車資／服務申訴，不能替代B／E低分分支。",
    missing:
      "本版共享B／E低分頁面與案件讀回尚未執行；真人客服接案、實際聯繫及通知送達未證明，建案不代表已聯繫本人。",
  },
  {
    id: "UC15",
    title: "遺失物車資與服務申訴",
    status: "本版共享車資／服務各完整五筆歷程已核對；真人處理仍待",
    scenarios: "A 及 B",
    preconditions:
      "從原完程訂單建立各自案件；後台四個操作由負責單位既有客服授權人員處理，描述明示演練。",
    steps: [
      "A 從原行程開啟遺失物表單並送出，核對原訂單連結。",
      "一般客服在清單找到同案，填備註、指派處理。",
      "填明示演練結果後解決及關閉。",
      "查回本案建立、備註、指派、解決與關閉的五筆歷程；A歷史遺失物核對五次稽核回執，車資／服務本輪各核對四筆後續回執，再核對匯出準備狀態及實際稽核頁。",
      "分別從同一原訂單送出車資爭議與服務申訴，沿各自案件核對相同歷程；真人聯繫、失物認領及物品交還另行核對。",
    ],
    expected:
      "案件、每次狀態與稽核都能追回同一訂單；系統結案不能當作真實物品已返還。",
    verified:
      "4cf8共享同一完程單建立車資與服務兩案，各經備註、指派、解決及關閉，保留建立加四動作的精確五筆歷程，以及各四筆後續完成回執與稽核編號。61fa遺失物五次原回執仍屬舊共享證據，不與本輪四次混計。",
    missing:
      "本次沒有重跑遺失物分支；真人聯繫、電話與錄音、實際爭議處理、失物認領及物品返還均未執行，系統結案不代表物品已歸還。",
  },
  {
    id: "UC16",
    title: "福利優惠與輪椅無障礙服務",
    status: "福利與無障礙完整旅程未驗；原需求保留",
    scenarios: "無",
    preconditions:
      "先確認原福利方案、資格、產品、區域、費用權威及真正具設備／能力的無障礙車司；不得以一般合成車替代。",
    steps: [
      "確認入口是否提供福利／優惠及輪椅／無障礙服務選擇。",
      "依原需求核對福利／優惠及輪椅／無障礙服務的資格、適用區域、費用與可用車司供給；缺少的條件保留為待補，不能排除原需求。",
      "具備相應資格與真正車司設備／能力後，以對應服務產品走選址、預約、派遣、上下車與完程；一般合成車不得代替。",
      "另驗無可用專車、資格不符、取消及照護者協助等分支。",
    ],
    expected: "服務選擇、資格、報價與真正車司能力一致；未支援時明確說明。",
    verified:
      "既有七種服務產品、資格／權益與輪椅能力需求的規格對應已有程式核對；2fd897隔離及4cf8共享八測試均沒有真正福利資格或無障礙車司完整正向旅程。一般預約、無福利參考值與合成車司不構成本案通過。",
    missing:
      "福利方案／身分／區域／費用、真正合格供給、完整選址至完程，以及無專車／資格不符／取消／照護者協助均待。原轉人工提示只證明系統拒絕處理，不能聲稱轉介成功、可用專車或永久排除原需求。",
  },
];

export const BUREAU_REVIEW_CURRENT_CASES_EN: readonly BureauReviewCase[] = [
  {
    id: "UC01",
    title: "First use and a normal booked ride",
    status:
      "Shared first-use, returning-user and negative OTP checks recorded for this version; formal external prerequisites remain",
    scenarios: "A",
    preconditions:
      "Use separate new and returning accounts with synthetic phone numbers and an explicitly simulated SMS inbox. Normal bookings must meet the existing time requirements.",
    steps: [
      "On the ordinary sign-in page, enter a synthetic phone number and use the labeled simulated SMS code to complete the original OTP sign-in. This environment sends no real SMS.",
      "On first use, read the terms and privacy information, check consent, continue and confirm that consent was saved. On return, confirm the existing valid consent is read back. Verify first use and return separately; the evidence and gaps below define the executed scope.",
      "Select rehearsal pickup and destination locations in New Taipei and a valid future time. Get a fare quote, read and accept the current fare confirmation, then book.",
      "The dispatcher creates a dispatch for the passenger's original order. The driver accepts and heads to pickup; the passenger checks the license plate and driver.",
      "After arrival, actually wait until the booked time before starting and completing the ride.",
      "The passenger checks payment, views history and the rehearsal ride document, then submits five stars.",
      "With a separate account, verify the first-use consent requirement: continuing is disabled while unchecked, enabled after checking and disabled again after unchecking. Choose Decline and sign out, return to sign-in and verify the original session can no longer read the account.",
      "With another account, enter a wrong code five times. Check remaining attempts of 4, 3, 2 and 1, followed by locking after the fifth attempt.",
      "Separately check resending after the original 60-second cooldown and expiry after actually waiting 301 seconds from code issuance. Old verification data must be rejected and a new code must permit sign-in. At expiry, disable Verify and all six inputs; requesting another code must restore them.",
    ],
    expected:
      "The same order reaches completion, payment and rating in sequence. Rehearsal controls must not bypass the booked-time requirement.",
    verified:
      "The 4cf8 shared run checked first-use consent selection, sign-out after declining with account readback returning 401, five wrong-code lockout, the original 60-second resend, expiry rejection after a real 301-second wait, recovery by obtaining another code and a return using the same account's valid consent. Normal completion, payment and five stars on the same-version original order were also checked. The 2fd897 isolated verification is separate.",
    missing:
      "Natural session expiry and renewed consent after old terms or privacy versions expire remain unchecked. Images establish only the states actually captured; other states use action records. Real SMS delivery and formal acceptance of the terms require separate verification.",
  },
  {
    id: "UC02",
    title: "Returning sign-in, payment methods and history recovery",
    status:
      "Shared account, payment-method and other-browser recovery checked for this version",
    scenarios: "A B C",
    preconditions:
      "The passenger's own account already has a payment method and history. Recovery in another browser is checked separately from using two physical phones.",
    steps: [
      "Sign in again through the ordinary passenger entry.",
      "Check existing payment methods and the default selection.",
      "Open the original completed and cancelled orders from history.",
      "Refresh and verify consistent order, payment, rating and cancellation states.",
      "Additionally check changing the default card, signing out and in again, and returning on another device.",
    ],
    expected:
      "Returning and refreshing retain real backend data. Each history entry opens the correct original order.",
    verified:
      "The 4cf8 shared run checked two payment methods belonging to the passenger, switching the unique default, abandoning deletion without a request, rejection of deleting an in-use card and deletion after cancellation. Sign-in in another browser restored the same account and original order; a different account could not access the original request.",
    missing:
      "Another browser is not two physical phones. Real SMS, real payment services and recovery after natural session expiry remain unchecked. A location-selection image taken before card linking does not prove the two cards or default switch were pictured.",
  },
  {
    id: "UC03",
    title: "Fare disclosure and unchecked confirmation",
    status:
      "Shared fare reconfirmation and a unique order from the original request checked for this version",
    scenarios: "D 及 A B",
    preconditions:
      "Obtain a valid quote, starting with the current fare confirmation unchecked. Check again after requoting.",
    steps: [
      "Get a fare estimate and read its scope and current explanation.",
      "Leave fare confirmation unchecked and observe the disabled confirmation button.",
      "Check confirmation and submit the booking.",
      "After changing locations or requoting, check the current confirmation state again.",
    ],
    expected:
      "No order can be created without accepting the current fare. A new quote cannot reuse old consent.",
    verified:
      "The 4cf8 shared run checked draft reload, clearing old fare consent after requoting, inability to book while unchecked, reselecting the passenger's own payment method and recovering a unique order through the same original request after renewed consent.",
    missing:
      "Formal operating fare and terms wording still need acceptance. Rehearsal wording does not replace it.",
  },
  {
    id: "UC04",
    title: "Invalid booking times and quote expiry",
    status:
      "Shared midnight draft checked for this version; 15-minute quote expiry listed separately",
    scenarios: "D I",
    preconditions:
      "Keep the original 15-minute quote validity and actual advance-booking policy. The rehearsal 1-minute setting is not a formal operating rule.",
    steps: [
      "Enter a past time in the original form. Verify rejection without a quote request.",
      "Enter a future time that does not meet the minimum lead time and verify rejection.",
      "Choose a valid time and obtain a quote without submitting. Actually wait for the original 15-minute expiry.",
      "Check that locations and time stay in the original form, the old quote expires and order creation using that quote is rejected.",
      "Requote, accept the fare again and create one unique new order.",
      "Cancel the new order and read back that same order as passenger and dispatcher.",
    ],
    expected:
      "Reject invalid times and expired quotes. Recover the original draft; an expired quote creates no order, and the new quote creates only one.",
    verified:
      "The 4cf8 shared run checked saving, reloading and requoting a valid midnight draft. The separate 2fd897 isolated verification actually waited 15 minutes for quote expiry and recovery; this was not part of the eight shared tests in this run.",
    missing:
      "The complete 15-minute quote-expiry flow has not run in this shared version. Complete cross-device, cross-time-zone and formal lead-time combinations remain outside full coverage.",
  },
  {
    id: "UC05",
    title: "Cancellation at each stage and its confirmation",
    status:
      "In-ride cancellation rejection and normal completion checked in this shared version; other stages listed separately",
    scenarios: "F C D H",
    preconditions:
      "Use a separate new order for each cancellation stage. Do not alter a previously cancelled order to manufacture the next stage. Verification staff check direct cancellation rejection using the original passenger identity.",
    steps: [
      "For F, cancel after booking but before dispatch, then read back the original order.",
      "For C, cancel after assignment but before driver acceptance, then verify the driver can no longer accept.",
      "For D, the passenger cancels after driver acceptance; all three roles check the original order.",
      "For H, after driver arrival, dismiss the cancellation confirmation first, then reopen and confirm it.",
      "Read cancellation history and check for payment or rating records. Confirm the original driver and vehicle can serve the next order.",
      "On a separate normally started ride, verify that in-ride cancellation is disabled with an explanation. An absent button is not evidence of a checked disabled state.",
      "Verification staff send a cancellation request directly using the same passenger session. Check 409 and that the original order, task, fare and payment stay unchanged. Record GitHub-isolated verification separately from shared execution on the same version.",
    ],
    expected:
      "Dismissing confirmation does not cancel. Confirming gives all three roles the same cancellation outcome, prevents continuation of the old task and retains original order history.",
    verified:
      "The 4cf8 shared original ride showed a disabled cancellation button. Direct cancellation by the same passenger returned 409 ORDER_NOT_CANCELABLE without changing the original order, task, assignment or payment; the same ride then completed normally. Other original orders in this run were cancelled normally at permitted pre-boarding stages, without forced status changes or ride charges. The 61fa before/after-acceptance and arrival-stage dismissal/confirmation results remain older shared evidence.",
    missing:
      "This run did not repeat every before/after-acceptance and arrival confirmation combination. Allowed cancellation has no fee; refunds apply only to actual charges. A reachable photo and upload entry for pending supporting documents is still missing; do not insert fake documents or alter task status.",
  },
  {
    id: "UC06",
    title:
      "No vehicle, driver rejection, acceptance timeout and assignment recovery",
    status:
      "Shared 90-second matching recovery checked for this version; 60-second acceptance and rejected assignment listed separately",
    scenarios: "C G K L",
    preconditions:
      "Distinguish a 90-second matching job without assignment from a 60-second acceptance deadline for an assigned task. Keep the original background scheduling; do not trigger timeouts manually.",
    steps: [
      "For C, keep supply unavailable initially, check empty candidates and pending reassignment, then restore supply and continue the original order.",
      "For G, first retain the task without sending rejection, then have the driver actually decline and the dispatcher reassign the original order.",
      "For K, neither accept nor reject the visible task. Actually wait for the original 60-second acceptance deadline and background processing.",
      "For K, check invalidation of the old task. Create a new dispatch and task on the same order, accept it and then cancel.",
      "For L, pause supply after candidates appear and send an assignment to receive a real 409. Restore supply, reassign through the original order and dispatch, accept and then cancel.",
      "Separately create a new order through the existing ordinary immediate-order flow. Dispatch normally but leave it unassigned, wait for the original 90-second policy and background matching timeout, then re-dispatch that original order normally and have the driver accept.",
      "Record whether supply candidates existed. Check candidates-without-assignment separately from no supply. This flow does not add an immediate-ride option to the passenger advance-booking page and cannot be replaced by a 60-second acceptance timeout.",
    ],
    expected:
      "No supply, rejection, timeout and changed qualifications have understandable states. Recovery retains the original order and prevents continuation of old tasks.",
    verified:
      "The 4cf8 shared run used the existing ordinary immediate-order flow, actually waited for the 90-second policy and background scheduler, read timeout after 103723 milliseconds and recovered, accepted and cancelled the same original order. Separate 2fd897 isolated results cover 60-second acceptance timeout and assignment-rejection recovery. No immediate-service option was added to the passenger booking entry.",
    missing:
      "This shared run did not execute 60-second acceptance timeout or rejected-assignment 409 recovery. Candidates without assignment are not no supply. Synthetic supply control does not establish a real market or real passenger transport.",
  },
  {
    id: "UC07",
    title: "Recheck driver and license plate after reassignment",
    status:
      "Shared reassignment, reconnection and normal completion checked for this version; real vehicles remain",
    scenarios: "A G",
    preconditions:
      "Existing authorized dispatch staff and two sets of synthetic drivers and vehicles must collaborate. The passenger always retains the original order.",
    steps: [
      "Assign one rehearsal driver through ordinary dispatch, then reassign another while briefly taking the passenger offline.",
      "Reconnect the passenger and check the updated driver, license plate and reassignment message.",
      "Confirm cancellation of the old task and that the new task belongs to the same order.",
      "Check the full updated plate on the original passenger page against dispatcher and replacement-driver screens.",
      "Before boarding in person, check the actual vehicle against the screen again.",
    ],
    expected:
      "The updated plate is clear and complete. The old driver cannot perform the new task, and the order stays unique.",
    verified:
      "In 4cf8 shared execution, the original driver's task was cancelled and the new driver accepted, departed, arrived and started. The same order completed normally after offline recovery. Readbacks linking passenger, both drivers and dispatch, and original images of the main completion/tracking-ended page, were retained.",
    missing:
      "Real drivers, vehicles, physical credentials and an in-person pre-boarding check remain. Synthetic plates do not replace them.",
  },
  {
    id: "UC08",
    title: "Incomplete driver data and unavailable contact",
    status:
      "Missing-color assignment rejection checked only in isolation; incomplete-data scenario not executed in this shared version",
    scenarios: "D",
    preconditions:
      "Prepare incomplete data through an existing reachable verification condition. An API201 alone does not establish a connected phone call.",
    steps: [
      "On the accepted-task page, view the license plate, driver and qualification details.",
      "Choose Contact driver and use the original order contact command.",
      "When the external call service is unavailable, check the explicit message, support entry and retry option.",
      "Additionally check presentation and handling of missing required driver or vehicle fields, avoiding an incomplete assignment card.",
    ],
    expected:
      "Explain unavailable contact and offer an alternative. Incomplete information must not appear fully verified.",
    verified:
      "The 2fd897 isolated check rejected assignment when required vehicle color was missing and left the original order without an assigned driver. The 4cf8 shared run had no normal action for publishing incomplete disclosure data; that branch is explicitly unexecuted. The 61fa unavailable-contact message, support and retry results remain older shared evidence and do not establish a connected real call.",
    missing:
      "The incomplete-data scenario did not run in this shared version. Other required-field, missing-driver-data and contact-failure combinations remain. Sign-in and contact phone numbers are independent; a contact-SMS check that is not required must not be invented as a booking restriction. Real calls and actual qualifications remain unchecked.",
  },
  {
    id: "UC09",
    title: "Denied location, out-of-area addresses and map failures",
    status:
      "Shared fixed-location quote checked for this version; external map failure not executed",
    scenarios: "F",
    preconditions:
      "Keep ordinary address selection separate from fixed points. Control an external map failure only at the provider boundary; retain the normal internal validation, fare and booking flows.",
    steps: [
      "Deny browser location and verify that no reverse lookup is sent.",
      "Allow explicitly simulated coordinates and use the original reverse lookup and address search.",
      "Select a location from real provider candidates and check matching address and coordinates.",
      "Choose a destination in Taichung, outside this service area. Get a no-service quote result and verify no quote snapshot or order is created.",
      "Return to a serviceable location, requote, go back to edit, confirm booking, then cancel and read back.",
    ],
    expected:
      "Denied location permits manual selection. Out-of-area requests cannot create orders; a valid address restores the original flow.",
    verified:
      "The 4cf8 shared run used fixed rehearsal points with real quotes, drafts and order creation. Google was not replaced in this run; controlled-failure branches are explicitly unexecuted. The 2fd897 isolated run separately passed map disconnection, timeout, zero candidates, disambiguation and recovery. The 61fa actual Google reverse-lookup, search, route and out-of-area recovery results remain older shared evidence.",
    missing:
      "Controlled external-provider failures and the complete ordinary Google selection flow were not repeated in these eight shared tests. An isolated controlled failure is not a shared Google outage. Physical GNSS, native base maps and road navigation remain unchecked; a recovery image does not replace each failure image.",
  },
  {
    id: "UC10",
    title: "Delayed locations, offline use and reconnection",
    status:
      "Three-role disconnection, original-request recovery and neutral map messaging checked in this shared version",
    scenarios: "A H",
    preconditions:
      "Retain the original order and booking request. Retry that request when the outcome is unknown rather than creating another ride. External background locations remain explicitly simulated.",
    steps: [
      "For A, reassign while the passenger is offline. Reconnect and check the new plate and original order.",
      "For H, keep the original passenger page open and pause location input until delayed updates are shown.",
      "Resume input and check fresh driver locations and normal freshness.",
      "After arrival, verify the old pickup countdown is no longer shown. After cancellation, check all three roles' results.",
      "Separately disconnect the passenger page for at least 65 seconds after the same original ride starts. Reconnect and compare the original order, latest status, location freshness and available actions. GitHub-isolated verification does not replace shared execution on the same version, a phone OS closing the app or hours without connectivity.",
    ],
    expected:
      "Flag stale locations and recover using the latest backend state. Do not invent unreceived tracking points or retain an old ETA.",
    verified:
      "The 4cf8 shared run took all three roles offline for 67015 milliseconds and recovered the original order, task, assignment and payment. After actual booking succeeded but the browser lost its response, reload and another browser obtained the same order through the original request. Changed content returned 409 and another account could not access it. Original images showed No map data currently available and same-request retry; they did not claim a driver location was obtained.",
    missing:
      "Hours offline, the phone OS closing the app or terminating background activity remain unchecked. Retry the original request when its outcome is unknown. Other audit records and delivery of notifications require separate checks.",
  },
  {
    id: "UC11",
    title: "Failed charge, unpaid-balance booking refusal and payment retry",
    status:
      "Normal payment checked for this version; failure and retry retain older evidence",
    scenarios: "B",
    preconditions:
      "Use an explicitly simulated payment method and retain the original order and payment IDs. Do not complete again or create another order to retry payment.",
    steps: [
      "After completing the ride, check the failed-payment message and unpaid amount.",
      "Try booking again with an unpaid balance and check the rejection.",
      "Wait and perform rehearsal repayment under the existing retry policy.",
      "Check that the same payment record moves from the first failed attempt to the second successful one.",
      "Read the paid result for the same order in history, then continue to rating.",
    ],
    expected:
      "Payment retry retains the original order and payment IDs. Recreating the order or resubmitting completion must not cause duplicate charges.",
    verified:
      "The 4cf8 shared normal completed ride had a rehearsal payment of 85. The B failure and retry were not separately executed. The 61fa B result retains the same payment record from first failure to second success, unpaid-balance booking refusal and repayment; 2fd897 original core and additional isolated results are listed separately.",
    missing:
      "The B failed-payment/retry original page and same-payment readback have not executed in this shared version. Real card authorization, settlement, refunds, duplicate payment notifications and concurrent processing require separate verification. Simulated payments do not establish formal acceptance.",
  },
  {
    id: "UC12",
    title: "Ride-document download and not-ready recovery",
    status:
      "Not-ready, offline retry and same-order document recovery checked in this shared version",
    scenarios: "A B",
    preconditions:
      "Use the same original order before and after normal completion. Preserve its payment and immutable snapshot. Downloads must be explicitly labeled rehearsal and unofficial.",
    steps: [
      "Open the ride document from the original ride.",
      "Check the order, fleet, masked driver details, plate, boarding and alighting times, route, distance, fare and payment.",
      "Download the explicitly labeled rehearsal HTML record and synthetic E04. Refresh and reopen the same original order; do not treat them as officially issued certificates.",
      "On the uncompleted original order, check the preparing message, disconnected failure and retry entry. Reconnect and retrieve through the same order, then check the document again after normal completion.",
    ],
    expected:
      "The document matches the original order and payment. Not-ready must not appear officially issued; rehearsal documents stay clearly labeled.",
    verified:
      "The 4cf8 shared uncompleted order showed a preparing document. Offline failure offered retry; after recovery it remained not ready. Following normal completion, the same order's document recovered with consistent payment and immutable-snapshot readbacks.",
    missing:
      "The official E04 issuer, operator responsible at ride time, settled-payment link, total and toll specification still need confirmation. PDF/HTML buttons in an image do not establish checked download contents; synthetic documents do not establish official issuance.",
  },
  {
    id: "UC13",
    title: "High ratings and immutability after submission",
    status:
      "Five-star overwrite rejection checked in this shared version; other ratings listed separately",
    scenarios: "A E",
    preconditions:
      "Complete normally and meet the original payment/rating rules. Retain same-order data from before and after the first submission.",
    steps: [
      "For A, select five stars, submit and view the thank-you screen and original order.",
      "For E, submit two stars, refresh and check that the rating entry disappears.",
      "For E, check that another rating-change request is rejected and read back the first score and contact consent.",
      "After five stars, check rejection of changes and retention of the original rating. Repeated rapid submissions and other rating combinations still require separate checks under the original conditions.",
    ],
    expected:
      "Each order retains its original rating rules. Submission cannot arbitrarily overwrite the first rating or contact preference.",
    verified:
      "After five stars on the 4cf8 shared completed order, one-star and four-star resubmissions both returned 409. Refresh hid the rating entry and retained five stars and no contact request. The 61fa E two-star and rejected-change results remain older shared evidence.",
    missing:
      "Other valid scores, tags, comments and rapid-resubmission combinations are not all passed by this five-star branch.",
  },
  {
    id: "UC14",
    title: "Low ratings and consent to support contact",
    status:
      "Low-rating contact preferences retain older shared evidence; this-version branch not executed",
    scenarios: "B E",
    preconditions:
      "Use two separate completed orders to check agreement and refusal of contact. A separately submitted fare or service complaint does not replace automatic low-rating case creation.",
    steps: [
      "For B, select one star, agree to contact and submit.",
      "Dispatch/support checks the new case and contact preference on the same order.",
      "For E, select two stars, leave contact declined and submit.",
      "Use a real case query to confirm E has no case. Check the same preference after refresh and a rejected rating change.",
    ],
    expected:
      "Agreement retains consent and creates the corresponding case. Refusing contact must not invent the same type of support case.",
    verified:
      "The 61fa B one-star/contact-consent same-order case and E two-star/no-contact/no-case results are retained. The 2fd897 original core and additional isolated flows also passed. Five stars without a contact request and separately submitted fare/service complaints in 4cf8 do not replace the B/E low-rating branches.",
    missing:
      "The B/E low-rating pages and case readbacks have not executed in this shared version. Real support acceptance, actual contact and notification delivery remain unproven. Creating a case does not establish contact with the passenger.",
  },
  {
    id: "UC15",
    title: "Lost property, fare disputes and service complaints",
    status:
      "Complete five-event histories for shared fare and service cases checked in this version; real handling remains",
    scenarios: "A 及 B",
    preconditions:
      "Create separate cases from the original completed order. Existing authorized support staff perform the four administrative actions, with descriptions explicitly labeled rehearsal.",
    steps: [
      "For A, open and submit the lost-property form from the original ride and check its original-order link.",
      "Ordinary support staff finds the same case, adds a note and assigns it.",
      "Enter an explicitly simulated outcome, resolve and close the case.",
      "Read back its five events: creation, note, assignment, resolution and closure. The historical A lost-property result checks five audit receipts; this fare/service run checks four subsequent receipts per case, followed by export readiness and the actual audit page.",
      "Separately submit a fare dispute and service complaint from the same original order and check each case through the same history. Verify real contact, lost-property identification and item return separately.",
    ],
    expected:
      "Each case, state change and audit entry traces to the same order. System closure does not establish physical return of an item.",
    verified:
      "The 4cf8 shared completed order created separate fare and service cases. Both went through note, assignment, resolution and closure, retaining exactly five events including creation, plus four subsequent completion receipts and audit identifiers per case. The 61fa five original lost-property receipts remain older shared evidence and are not combined with this run's four.",
    missing:
      "The lost-property branch was not rerun. Real contact, calls and recordings, actual dispute handling, lost-property identification and item return were not executed. Closing a system case does not mean an item was returned.",
  },
  {
    id: "UC16",
    title: "Welfare benefits and wheelchair-accessible services",
    status:
      "Complete welfare and accessibility journeys unverified; original requirements retained",
    scenarios: "無",
    preconditions:
      "First confirm the original welfare program, eligibility, product, area, authoritative fare and genuinely equipped and capable accessible drivers and vehicles. Ordinary synthetic vehicles must not replace them.",
    steps: [
      "Check whether the entry offers welfare/benefit and wheelchair/accessible-service choices.",
      "Under the original requirements, check eligibility, applicable area, fares and available qualified driver/vehicle supply for welfare/benefit and wheelchair/accessibility services. Keep missing prerequisites outstanding; do not exclude the original requirement.",
      "With the corresponding eligibility and genuine driver/vehicle equipment and capability, use the appropriate service product through location selection, booking, dispatch, boarding, alighting and completion. Ordinary synthetic vehicles do not replace it.",
      "Separately check unavailable dedicated vehicles, ineligibility, cancellation and caregiver assistance.",
    ],
    expected:
      "Service selection, eligibility, quote and actual driver/vehicle capability agree. Explain explicitly when unsupported.",
    verified:
      "Existing code checks map the specifications for seven service products, eligibility/benefits and wheelchair capability. Neither the 2fd897 isolated nor the eight 4cf8 shared tests completed a genuinely eligible welfare or accessible-driver/vehicle positive journey. An ordinary booking, an absent welfare reference and synthetic supply do not pass this case.",
    missing:
      "Welfare program, identity, area and fares; genuinely qualified supply; the full location-to-completion flow; and unavailable dedicated vehicles, ineligibility, cancellation and caregiver assistance remain. The original human-assistance message proves only system refusal. It does not prove successful referral or available dedicated vehicles, or permanently exclude the requirement.",
  },
];
