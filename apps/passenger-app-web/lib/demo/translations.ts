import type { LocalizedResource } from "../locale-config";

export const DEMO_T = {
  entry: "體驗示範流程",
  mode: "示範模式",
  notice: "登入、地圖、派車與付款均為模擬，操作僅儲存在此瀏覽器。",
  otpHint: "示範驗證碼：123456（手機與 Email 通用）",
  navigation: "示範導覽",
  booking: "預約",
  history: "行程紀錄",
  payment: "付款方式",
  account: "帳號",
  about: "示範說明",
  reset: "重新體驗",
  exit: "離開示範",
  title: "乘客流程示範",
  journey: "先把整趟旅程走一遍",
  introduction:
    "使用虛構帳號、示範地點與示意卡，體驗登入、預約、行程、付款、收據、評價和客訴。",
  login:
    "手機與 Email 驗證碼為 123456。Google、Facebook、LINE 登入將模擬授權後繼續。",
  progression: "行程頁可以手動推進司機抵達與完成，也可以體驗付款失敗後重試。",
  persistence: "示範資料保留在此瀏覽器。示意付款與收據不代表實際交易。",
  storageError: "目前無法儲存示範資料，請允許此網站使用瀏覽器儲存空間後重試。",
  start: "開始／繼續示範",
  addressLoading: "載入地址選擇…",
  addressHint: "選擇虛構示範地點，略過外部地圖服務。",
  selectAddress: "請選擇示範地點",
  pickup: "示範上車地點",
  dropoff: "示範下車地點",
  consentNotice:
    "這是示範同意步驟，僅記錄本機體驗選擇。正式服務條款與隱私政策待接入。",
  termsTitle: "示範服務條款",
  privacyTitle: "示範隱私說明",
  legalBody:
    "此頁用於展示首次登入的同意流程。請使用虛構資料；同意操作只存於目前瀏覽器的示範資料，不代表開通正式服務。",
  privacyBody:
    "示範帳號、預約、示意卡、評價與客訴會儲存在此瀏覽器。重新體驗會重設這些示範資料。外部身分驗證、簡訊及付款均以模擬方式執行。",
  receiptTitle: "示意乘車證明",
  receiptTotal: "總額",
} as const;

export const enUS: LocalizedResource<typeof DEMO_T> = {
  entry: "Try the demo journey",
  mode: "Demo mode",
  notice:
    "Sign-in, maps, dispatch and payment are simulated. Actions are stored only in this browser.",
  otpHint: "Demo verification code: 123456 (mobile and email)",
  navigation: "Demo navigation",
  booking: "Booking",
  history: "Trip history",
  payment: "Payment methods",
  account: "Account",
  about: "About the demo",
  reset: "Restart demo",
  exit: "Exit demo",
  title: "Passenger journey demo",
  journey: "Try the whole journey first",
  introduction:
    "Use a fictional account, demo places and simulated cards to try sign-in, booking, trips, payment, receipts, ratings and complaints.",
  login:
    "The mobile and email verification code is 123456. Google, Facebook and LINE sign-in continue after simulated authorization.",
  progression:
    "On the trip page, advance the simulated driver to arrival and completion, or try a failed payment and retry.",
  persistence:
    "Demo data stays in this browser. Simulated payments and receipts do not represent actual transactions.",
  storageError: "Unable to save demo data. Allow browser storage and retry.",
  start: "Start / continue demo",
  addressLoading: "Loading address selection...",
  addressHint:
    "Choose fictional demo places without using an external map service.",
  selectAddress: "Choose a demo place",
  pickup: "Demo pickup place",
  dropoff: "Demo drop-off place",
  consentNotice:
    "This simulated consent step records only your local demo choice. Production terms and privacy policy are not connected yet.",
  termsTitle: "Demo terms of service",
  privacyTitle: "Demo privacy notice",
  legalBody:
    "This page demonstrates first-sign-in consent. Use fictional data. Consent is stored only in this browser demo and does not activate production service.",
  privacyBody:
    "The demo account, bookings, simulated cards, ratings and complaints are stored in this browser. Restarting clears the demo data. External identity verification, SMS and payment are simulated.",
  receiptTitle: "Simulated ride receipt",
  receiptTotal: "Total",
};
