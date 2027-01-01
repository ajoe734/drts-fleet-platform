import type { LocalizedResource } from "../../lib/locale-config";

/** zh-TW review copy follows the Passenger app's existing translation resources. */
export const t = {
  operationFailed:
    "操作未完成，請檢查演練配置或稍後重試；沒有切換至本機假訂單。",
  entryTitle: "交通局同單審查演練",
  sharedOrderIntro:
    "乘客、調度、司機共用 API 與資料庫中的同一張訂單。每一輪新建三筆獨立訂單，畫面上的 UUID 是跨視窗核對依據。",
  simulationNotice:
    "簡訊、車司資格、司機 GPS、通知均為明示模擬；選址預設固定演練點，也可切換一般地址與目前位置。不出車、不扣款、不通知真人，下載非正式憑證。",
  disabled: "此環境尚未啟用共享演練，或目前仍在本機 demo。",
  enterShared: "進入共享後端演練（保留本機 demo 資料）",
  passengerAccount: "乘客演練帳戶",
  signedIn: "已登入乘客",
  bindStep: "1. 綁定演練付款方式",
  bookStep: "2. 選新北起訖與未來預約時間，試算並確認叫車",
  historyStep: "3. 歷史與取消紀錄",
  logout: "登出／換乘客",
  phoneRange: "演練手機（0900000000–0900000099）",
  phoneLabel: "演練手機",
  smsInboxNotice:
    "這是合成 SMS 收件匣，驗證碼不會發給真人。驗證後建立真正演練帳戶與 session。",
  consent: "我了解本次模擬範圍，並同意",
  termsLink: "演練條款與隱私說明",
  requestSms: "取得模擬簡訊",
  smsCode: "模擬簡訊驗證碼：",
  ordinaryLoginHint:
    "本環境使用模擬簡訊。演練請輸入 0900000000–0900000099，驗證碼會顯示於本頁。",
  ordinarySmsNotice: "模擬簡訊收件匣；未發送真實簡訊。請輸入下方驗證碼。",
  ordinarySmsCodeLabel: "模擬簡訊驗證碼",
  ordinaryConsentNotice:
    "本次同意的是共享演練條款與隱私說明，僅供模擬流程，不提供實際運輸服務。",
  codeExpiry: "（5 分鐘有效）",
  login: "驗證並登入演練帳戶",
  requestAgain: "重新取得",
  stepsTitle: "三視窗操作順序",
  driverWindow: "開啟真 Driver 演練視窗",
  opsWindow: "開啟已授權 Ops 操作視窗",
  copyOrderStep: "乘客確認叫車後，複製行程網址中的 UUID。",
  dispatchStep:
    "在已登入的 Ops「派遣」找到此 UUID，建立派遣並指派合格演練車司；改派與無車沿現有操作。",
  driverStep:
    "司機用有效裝置註冊碼登入 Driver Web，任務確認同 UUID，依序接單、出發、抵達、開始、完成。模擬位置須開啟並推進，才能累積 tracker 里程。",
  updatesStep:
    "乘客保持行程頁，觀察即時狀態；暫停位置可觀察過期，停網後恢復可觀察重連。",
  journeysStep:
    "第一單正常付款與五星；第二單選擇首次扣款失敗情境，完程後確認原單依政策重試與低分案件；第三單取消後回歷史讀回。",
  localDemo: "原本機功能示範",
  termsTitle: "共享演練條款與隱私說明",
  termsVersion:
    "版本 review-terms-v1 / review-privacy-v1。本入口供審查演練，不提供實際運輸服務。",
  termsPersistence:
    "僅使用合成聯絡資料。演練帳戶、預約、派遣、司機任務、測試付款、評價及內部案件寫入共享開發資料庫，由授權演練人員操作與讀取；重新整理不會刪除。",
  termsSimulation:
    "簡訊、車司資格、司機定位及通知為模擬。付款方式依頁面標示，使用綠界測試環境時只可使用公開測試卡；選址可用固定演練點，或一般地址與瀏覽器目前位置，圖資依本環境設定。無實際派車、收款或真人通知。請勿輸入真卡號、證件、電話或真實乘車個資。下載文件不供正式報帳，不代表已取得營運許可。",
  backToReview: "回演練入口",
  recordFailed: "無法讀取本人同單演練紀錄，請重新登入後重試。",
  recordTitle: "演練紀錄・非正式憑證",
  recordOrderId: "訂單 UUID：",
  recordStatus: "狀態：",
  recordPayment: "；付款：",
  notCharged: "未扣款",
  recordAttempts: "；扣款次數：",
  downloadHtml: "下載演練紀錄 HTML",
  backToRide: "回同單行程",
  bannerLabel: "同單審查演練",
  bannerTitle: "同單審查演練・真實後端資料",
  bannerSimulation:
    "簡訊、車司資格、司機定位與通知為模擬；選址方式依叫車頁選項。不出車、不扣真款、不通知真人。下載資料非正式憑證。",
  leadTimeNotice:
    "演練預約前置時間為 1 分鐘；請依畫面設定未來時間，實際等到預約時間才開始。車資依當下日夜間費率計算。",
  reviewNav: "演練操作",
  bookingNav: "預約",
  historyNav: "歷史",
  paymentNav: "演練付款方式",
  rideLabel: "演練同單核對",
  realOrderId: "真實訂單 UUID：",
  rideNotice:
    "調度與司機視窗必須核對同一 UUID。請核對此訂單的測試付款結果與扣款次數。",
  retryFailed: "補繳未完成，請確認登入與付款配置後重試。",
  checkingPayment: "正在確認付款狀態",
  retryPayment: "依既有政策重試演練付款",
  downloadRecord: "下載同單演練紀錄（非正式憑證）",
  pspScenario: "模擬 PSP 結果（新綁的付款方式）",
  pspLabel: "模擬 PSP 結果",
  captureSuccess: "完程扣款成功",
  captureRetry: "首次完程扣款失敗，依政策補繳成功",
  captureNotice:
    "結果隨本次演練 token 保存；每張訂單各自重試，不修改已建立訂單。",
} as const;

export const enUS: LocalizedResource<typeof t> = {
  operationFailed:
    "The action was not completed. Check the rehearsal configuration or try again later. No local mock order has been substituted.",
  entryTitle: "Transport Bureau shared-order rehearsal",
  sharedOrderIntro:
    "Passenger, dispatcher and driver use the same order in the API and database. Each run creates three separate orders. Match the UUID shown in each window.",
  simulationNotice:
    "SMS, driver and vehicle qualifications, driver GPS and notifications are explicitly simulated. Fixed rehearsal locations are selected by default; ordinary addresses and your current location are also available. No vehicle is dispatched, no real charge or notification is made, and downloaded records are unofficial.",
  disabled:
    "Shared rehearsal is not enabled in this environment, or local demo mode is still active.",
  enterShared: "Enter shared-backend rehearsal (keep local demo data)",
  passengerAccount: "Passenger rehearsal account",
  signedIn: "Signed-in passenger",
  bindStep: "1. Link a rehearsal payment method",
  bookStep:
    "2. Select New Taipei pickup and destination locations and a future booking time, then quote and confirm",
  historyStep: "3. Ride history and cancellations",
  logout: "Sign out / switch passenger",
  phoneRange: "Rehearsal phone number (0900000000–0900000099)",
  phoneLabel: "Rehearsal phone number",
  smsInboxNotice:
    "This is a synthetic SMS inbox. No code is sent to a real person. Verification creates a real rehearsal account and session.",
  consent: "I understand the simulation scope and agree to the",
  termsLink: "rehearsal terms and privacy information",
  requestSms: "Get simulated SMS",
  smsCode: "Simulated SMS verification code: ",
  ordinaryLoginHint:
    "This environment uses simulated SMS. Enter 0900000000–0900000099 for the rehearsal; the verification code will appear on this page.",
  ordinarySmsNotice:
    "Simulated SMS inbox. No real SMS was sent. Enter the code below.",
  ordinarySmsCodeLabel: "Simulated SMS verification code",
  ordinaryConsentNotice:
    "This consent covers the shared-rehearsal terms and privacy information. The rehearsal simulates the process and does not provide actual transport services.",
  codeExpiry: " (valid for 5 minutes)",
  login: "Verify and sign in to the rehearsal account",
  requestAgain: "Get another code",
  stepsTitle: "Three-window operating sequence",
  driverWindow: "Open the real Driver rehearsal window",
  opsWindow: "Open the authorized Ops window",
  copyOrderStep:
    "After confirming the passenger booking, copy the UUID from the ride URL.",
  dispatchStep:
    "In the signed-in Ops Dispatch page, find this UUID, create the dispatch and assign a qualified rehearsal driver and vehicle. Use the existing actions for reassignment or no available vehicle.",
  driverStep:
    "Sign in to Driver Web with a valid device registration code. Match the task UUID, then accept, depart, arrive, start and complete the ride in order. Enable and advance simulated locations so the tracker can accumulate distance.",
  updatesStep:
    "Keep the passenger ride page open to observe live status. Pause locations to observe stale data; disconnect and reconnect the network to observe recovery.",
  journeysStep:
    "Order one: successful payment and a five-star rating. Order two: select the first-attempt failure scenario, complete the ride, verify the scheduled retry and submit a low-rating case. Order three: cancel and read it back in history.",
  localDemo: "Original local feature demo",
  termsTitle: "Shared-rehearsal terms and privacy information",
  termsVersion:
    "Versions review-terms-v1 / review-privacy-v1. This entry is for review rehearsals and does not provide actual transport services.",
  termsPersistence:
    "Use synthetic contact information only. Rehearsal accounts, bookings, dispatches, driver tasks, test payments, ratings and internal cases are stored in the shared development database and accessed by authorized rehearsal staff. Refreshing does not delete them.",
  termsSimulation:
    "SMS, driver and vehicle qualifications, driver locations and notifications are simulated. Check the payment page and use only a public test card on ECPay Stage. Choose fixed rehearsal locations, ordinary addresses or your browser's current location; map services follow this environment's configuration. No real dispatch, charge or notification occurs. Do not enter real card numbers, identification details, phone numbers or passenger personal data. Downloads are not reimbursement documents and do not establish an operating permit.",
  backToReview: "Back to rehearsal entry",
  recordFailed:
    "Unable to read your shared-order rehearsal record. Sign in again and retry.",
  recordTitle: "Rehearsal record · unofficial document",
  recordOrderId: "Order UUID: ",
  recordStatus: "Status: ",
  recordPayment: "; payment: ",
  notCharged: "Not charged",
  recordAttempts: "; charge attempts: ",
  downloadHtml: "Download rehearsal record as HTML",
  backToRide: "Back to this ride",
  bannerLabel: "Shared-order review rehearsal",
  bannerTitle: "Shared-order review rehearsal · real backend data",
  bannerSimulation:
    "SMS, driver and vehicle qualifications, driver locations and notifications are simulated. Location selection follows the booking page options. No real dispatch, charge or notification occurs. Downloads are unofficial records.",
  leadTimeNotice:
    "The rehearsal booking lead time is 1 minute. Choose a future time on the page and wait until that time to start. Fares use the applicable day or night rate.",
  reviewNav: "Rehearsal controls",
  bookingNav: "Book",
  historyNav: "History",
  paymentNav: "Rehearsal payment methods",
  rideLabel: "Match this rehearsal order",
  realOrderId: "Real order UUID: ",
  rideNotice:
    "Dispatcher and driver windows must show this same UUID. Check the test payment result and attempt count for this order.",
  retryFailed:
    "Payment retry was not completed. Check your sign-in and payment configuration, then try again.",
  checkingPayment: "Checking payment status",
  retryPayment: "Retry rehearsal payment under the existing policy",
  downloadRecord: "Download shared-order rehearsal record (unofficial)",
  pspScenario: "Simulated PSP result (newly linked payment method)",
  pspLabel: "Simulated PSP result",
  captureSuccess: "Successful charge on ride completion",
  captureRetry:
    "First completion charge fails; payment retry succeeds under the policy",
  captureNotice:
    "The result is saved with this rehearsal token. Each order is retried independently; existing orders are not changed.",
};

export const paymentNotice = {
  "zh-TW": { fake: "付款採用模擬 PSP。", ecpay: "付款使用綠界測試環境。" },
  "en-US": {
    fake: "Payments use a simulated PSP.",
    ecpay: "Payments use ECPay Stage.",
  },
} as const;
