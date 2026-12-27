import type { LocalizedResource } from "../locale-config";

export const PAY_T = {
  title: "付款方式",
  login: "重新登入",
  loading: "正在查詢付款方式…",
  failed: "目前無法確認付款方式，請重新查詢。",
  retry: "重新查詢",
  creditCards: "信用卡",
  empty: "尚未設定付款卡片",
  default: "預設付款卡片",
  makeDefault: "設為預設",
  remove: "刪除",
  removeTitle: "刪除卡片確認",
  removeQuestion: "確定要刪除這張卡片嗎？",
  confirmRemove: "確定刪除",
  cancel: "取消",
  add: "新增信用卡",
  addTitle: "新增信用卡",
  bind: "綁定卡片",
  bindingFailed: "綁定失敗或發卡行拒絕，請改用其他卡片。",
  updateFailed: "付款方式尚未完成更新，請重新查詢或聯絡客服。",
  unknown: "付款操作結果尚未確認，請勿重複綁定；請聯絡客服確認。",
  pending: "卡片綁定尚待確認，未收到完成結果；請勿重複綁定。",
  verify: "此卡片需要付款商的安全驗證，尚未完成綁定。",
  verifyLink: "前往付款商安全驗證",
  returnToAppPaymentMethods: "返回 App 付款方式",
  returnToAppToRetry:
    "若使用手機 App，請點選「返回 App 付款方式」回到 App 確認或重試。",
  returnToAppToRefresh:
    "若使用手機 App，請點選「返回 App 付款方式」回到 App 重新查詢付款方式。",
  verificationReturned:
    "已收到綠界安全驗證回傳，請由下方信用卡清單確認此帳號的實際綁卡結果。",
  verificationReturnedWithoutWebSession:
    "已收到綠界安全驗證回傳；此瀏覽器無網頁登入狀態，請點選「返回 App 付款方式」回到 App 重新查詢同帳號的綁卡結果。",
  verifyUnavailable: "尚未設定核准的安全驗證網址，請聯絡客服。",
  fieldsUnavailable: "尚未設定可用的付款商刷卡元件，目前無法新增卡片。",
  fieldsPlaceholder: "PSP Hosted Fields 刷卡元件位置",
  synthetic: "測試刷卡元件：僅取得合成一次性憑證，不是真實付款證明。",
  back: "返回卡片清單",
  selected: "目前選擇",
  choose: "選擇付款方式",
  noCard: "請先設定付款卡片才能預約叫車",
  afterTrip: "本服務採行程完成後自動扣款，無需車上付款。",
  unpaid: "您有一筆行程扣款失敗，請結清後再繼續叫車。",
  unpaidHelp: "更新卡片不代表款項已結清；原未付款行程請聯絡客服處理。",
  support: "聯絡客服 (02-2944-0985)",
  paymentStatus: "付款狀態",
  expired: "已到期",
  expiry: "到期",
} as const;

export const enUS: LocalizedResource<typeof PAY_T> = {
  title: "Payment methods",
  login: "Sign in again",
  loading: "Loading payment methods...",
  failed: "Unable to confirm payment methods. Please reload.",
  retry: "Reload",
  creditCards: "Credit cards",
  empty: "No payment card set up",
  default: "Default payment card",
  makeDefault: "Set as default",
  remove: "Delete",
  removeTitle: "Confirm card deletion",
  removeQuestion: "Are you sure you want to delete this card?",
  confirmRemove: "Confirm deletion",
  cancel: "Cancel",
  add: "Add credit card",
  addTitle: "Add credit card",
  bind: "Link card",
  bindingFailed:
    "Card linking failed or the issuer declined it. Use another card.",
  updateFailed:
    "The payment method update is incomplete. Reload or contact support.",
  unknown:
    "The payment result is unconfirmed. Do not link the card again; contact support.",
  pending:
    "Card linking is awaiting confirmation. No completion result has been received; do not link it again.",
  verify:
    "This card requires verification by the payment provider. Linking is not complete.",
  verifyLink: "Continue to payment-provider verification",
  returnToAppPaymentMethods: "Return to payment methods in the app",
  returnToAppToRetry:
    "If you use the mobile app, select Return to payment methods in the app to check or try again there.",
  returnToAppToRefresh:
    "If you use the mobile app, select Return to payment methods in the app to check your payment methods again there.",
  verificationReturned:
    "The ECPay security verification has returned. Check the card list below for the actual result on this account.",
  verificationReturnedWithoutWebSession:
    "The ECPay security verification has returned. This browser is not signed in to the website, so select Return to payment methods in the app to check the result for the same account there.",
  verifyUnavailable:
    "An approved verification URL is not configured. Contact support.",
  fieldsUnavailable:
    "Payment-provider card fields are not configured. Cards cannot currently be added.",
  fieldsPlaceholder: "PSP Hosted Fields card component",
  synthetic:
    "Test card fields: provides a synthetic one-time credential only, not proof of a real payment.",
  back: "Back to card list",
  selected: "Current selection",
  choose: "Choose a payment method",
  noCard: "Set up a payment card before booking a ride.",
  afterTrip:
    "Payment is charged automatically after the trip. No payment is needed in the vehicle.",
  unpaid: "A trip payment failed. Settle it before booking another ride.",
  unpaidHelp:
    "Updating your card does not settle the outstanding trip. Contact support about that trip.",
  support: "Contact support (02-2944-0985)",
  paymentStatus: "Payment status",
  expired: "Expired",
  expiry: "Expires",
};
