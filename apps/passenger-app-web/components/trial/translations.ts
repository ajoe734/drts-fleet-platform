import type { LocalizedResource } from "../../lib/locale-config";

/** zh-TW copy for the self-serve trial (/trial). */
export const trialT = {
  title: "智行叫車 線上試用",
  intro:
    "這是測試環境，不會派出真實車輛，也不會向您收費。按下開始後，系統會為您建立測試帳號。若進入綠界測試環境，請依提示綁定公開測試卡。",
  stepsTitle: "可以完整體驗",
  steps: [
    "預約叫車並確認車資",
    "派車後查看司機與車輛資訊、即時位置",
    "完成行程並取得電子乘車證明",
    "為行程評分，或提出客訴",
  ],
  start: "開始試用",
  starting: "正在建立測試帳號…",
  verifying:
    "正在驗證測試聯絡手機。兩次模擬簡訊需間隔 60 秒，請留在此頁，系統會自動完成驗證，不必輸入驗證碼。",
  verificationFailed: "測試聯絡手機驗證失敗，請稍後重試。",
  binding: "正在確認測試付款方式…",
  failed: "無法開始試用，請稍後再試。",
  retry: "重試",
  termsLink: "測試環境使用說明",
  bannerLabel: "線上試用",
  bannerTitle: "測試環境",
  bannerBody: "不會派車，也不會扣款",
  bookingNav: "叫車",
  historyNav: "我的行程",
  paymentNav: "付款方式",
  restart: "重新開始",
  consentNotice:
    "這是測試環境的使用說明，僅供體驗叫車流程，不提供實際乘車服務。",
  paymentNotice: "試用帳號使用測試付款卡，不會實際扣款。",
  termsTitle: "測試環境使用說明",
  termsBody: [
    "本網址為智行叫車的測試環境，供體驗叫車流程使用，不提供實際乘車服務。",
    "試用時建立的帳號、預約、行程、付款與評價都是測試資料：不會派出真實車輛、不會實際扣款，也不會發送簡訊或通知給真人。",
    "司機、車輛與付款卡皆為測試資料。綠界測試環境僅可使用公開測試卡。請勿輸入真實的信用卡號、證件號碼或個人資料。",
    "電子乘車證明僅供展示，不能作為報帳或其他正式用途。",
  ],
  backToTrial: "回到試用",
} as const;

export const enUS: LocalizedResource<typeof trialT> = {
  title: "SmartTransport online trial",
  intro:
    "This is a test environment. No real vehicle will be dispatched and you will not be charged. Starting the trial creates a test account. If prompted by ECPay Stage, link a public test card.",
  stepsTitle: "Try the complete journey",
  steps: [
    "Book a ride and confirm the fare",
    "View the assigned driver, vehicle and live location",
    "Complete the ride and receive an electronic ride certificate",
    "Rate the ride or submit a complaint",
  ],
  start: "Start trial",
  starting: "Creating your test account…",
  verifying:
    "Verifying your test phone. Simulated texts must be 60 seconds apart. Stay on this page and we’ll verify it automatically. No code entry is needed.",
  verificationFailed:
    "We couldn’t verify your test phone. Please try again shortly.",
  binding: "Checking your test payment method…",
  failed: "Unable to start the trial. Please try again later.",
  retry: "Try again",
  termsLink: "Test environment information",
  bannerLabel: "Online trial",
  bannerTitle: "Test environment",
  bannerBody: "No vehicle dispatch or charges",
  bookingNav: "Book a ride",
  historyNav: "My rides",
  paymentNav: "Payment methods",
  restart: "Start over",
  consentNotice:
    "This information concerns the test environment, which demonstrates the booking process and does not provide actual transport services.",
  paymentNotice:
    "Trial accounts use a test payment card. No real charge is made.",
  termsTitle: "Test environment information",
  termsBody: [
    "This SmartTransport test environment demonstrates the booking process and does not provide actual transport services.",
    "Accounts, bookings, rides, payments and ratings created during the trial are test data. No real vehicles are dispatched, no real charges are made, and no text messages or notifications are sent to real people.",
    "Drivers, vehicles and payment cards are test data. Use only public test cards on ECPay Stage. Do not enter real card numbers, identification numbers or personal information.",
    "Electronic ride certificates are for demonstration only and cannot be used for reimbursement or any other official purpose.",
  ],
  backToTrial: "Back to trial",
};
