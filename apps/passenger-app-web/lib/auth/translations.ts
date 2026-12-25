import type { LocalizedResource } from "../locale-config";

/** zh-TW copy follows canonical p5-account-screens.jsx A-01..A-15. */
const zhTW = {
  login: "登入智行叫車",
  welcome: "歡迎使用智行叫車",
  social: "或使用社群帳號快速登入",
  unavailable: "系統維護中，目前未開放任何登入方式。",
  load: "載入中...",
  retry: "重試",
  back: "返回",
  cancel: "取消",
  phone: "手機號碼",
  email: "Email",
  google: "Google",
  facebook: "Facebook",
  line: "LINE",
  phoneLogin: "手機號碼登入",
  emailLogin: "Email 登入",
  phonePrompt: "請輸入您的手機號碼",
  emailPrompt: "請輸入您的 Email",
  request: "取得驗證碼",
  codeTitle: "輸入驗證碼",
  codeLabel: "6 位數驗證碼",
  codeSent: "驗證碼已發送至",
  verify: "驗證",
  resend: "重新發送驗證碼",
  expired: "驗證碼已過期，請重新發送",
  invalid: "驗證碼錯誤",
  attempts: "本次操作剩餘嘗試次數",
  locked: "錯誤次數已達上限，請重新發送驗證碼",
  rate: "發送次數過多，請稍後再試",
  noSms: "系統尚未開通簡訊服務，無法發送驗證碼",
  failed: "操作失敗，請重試",
  conflict: "此身分已綁定於其他智行叫車帳戶。",
  firstLogin: "首次登入",
  consentHeading: "歡迎加入，請同意服務條款",
  consentIntro:
    "為了提供您預約叫車服務，我們需要您同意我們的服務條款與隱私權政策。",
  consent: "我已閱讀並同意",
  terms: "服務條款",
  and: "與",
  privacy: "隱私權政策",
  continue: "繼續",
  refuse: "不同意並登出",
  consentReadFailed: "無法讀取同意紀錄，請重試",
  consentWriteFailed: "儲存失敗，請重試",
  legalUnavailable: "服務條款與隱私權政策目前無法使用，請稍後重試。",
  oauth: "授權登入",
  redirect: "正在導向",
  returnToPassengerApp: "返回智行乘客 App",
  oauthProcessing: "正在驗證授權...",
  oauthSuccess: "登入成功，正在導回應用程式...",
  denied: "您已取消社群帳號授權",
  oauthFailed: "第三方登入失敗，請重試或選擇其他登入方式",
  linkFailed: "綁定失敗，無法連結此身分",
  account: "我的帳號",
  profile: "個人資料",
  name: "顯示名稱",
  contactPhone: "聯絡手機",
  verified: "(已驗證)",
  unverified: "(未驗證)",
  unset: "未設定",
  verifyPhone: "驗證聯絡手機",
  edit: "編輯資料",
  save: "儲存",
  manage: "登入方式管理",
  bound: "已綁定",
  add: "新增綁定",
  link: "綁定",
  unlink: "解除綁定",
  lastIdentity: "無法解除綁定。您的帳號必須至少保留一種登入方式。",
  logout: "登出",
  logoutTitle: "登出確認",
  logoutPrompt: "確定要登出嗎？",
  delete: "刪除帳號",
  deletePrompt: "確認要刪除帳號嗎？",
  deleteWarning: "刪除後，您將無法再登入智行叫車，所有綁定的登入方式都會解除。",
  retained:
    "註：依據法規要求，您過往的行程與財務交易紀錄將依法定年限保留，但會與您的個人身分解除連結。",
  deleteConfirm: "確定刪除帳號",
  debt: "您有尚未結清的款項，請先結清後再執行刪除帳號。",
  deleted: "帳號已刪除",
  deletedSuccess: "帳號已成功刪除",
  home: "返回首頁",
  payments: "付款方式管理",
  history: "行程紀錄",
  changedSession: "登入狀態或聯絡手機已變更，請重新操作。",
  accountDeletionPublicBadge: "公開資訊",
  accountDeletionHeading: "刪除帳號說明與申請入口",
  accountDeletionIntro:
    "本頁說明「智行乘客」App 與乘客網頁的帳號刪除方式、實際清除與保留的資料範圍，以及有未結清款項時的處理方式。帳號刪除須由本人登入後於「我的帳號」操作，本頁不提供免登入直接刪除。",
  accountDeletionAppStepsTitle: "在智行乘客 App 刪除帳號",
  accountDeletionAppStep1: "開啟智行乘客 App 並登入您的帳號。",
  accountDeletionAppStep2: "從預約首頁進入「我的帳號」。",
  accountDeletionAppStep3:
    "點選「刪除帳號」，閱讀說明後點選「確認刪除帳號」（亦可點選「保留帳號」取消）。",
  accountDeletionWebStepsTitle: "在乘客網頁刪除帳號",
  accountDeletionWebStep1:
    "點選下方「前往登入」，以您原本綁定的登入方式完成登入。",
  accountDeletionWebStep2:
    "登入並完成條款同意後，系統會自動回到「我的帳號」；若您已在瀏覽器登入，也可直接點選下方「前往我的帳號」。",
  accountDeletionWebStep3:
    "在「我的帳號」頁面最下方點選「刪除帳號」，閱讀說明後點選「確定刪除帳號」（亦可點選「取消」放棄操作）。",
  accountDeletionActionsTitle: "線上申請入口與客服協助",
  accountDeletionGoLogin: "前往登入",
  accountDeletionGoAccount: "前往我的帳號",
  accountDeletionSupportHint: "若無法登入帳號或需要人工協助，請致電客服專線：",
  accountDeletionSupportCall: "聯絡客服",
  accountDeletionClearedTitle: "刪除後會立即清除或停用的資料",
  accountDeletionClearedProfile:
    "帳號個人資料與聯絡設定：清空顯示名稱、聯絡手機、已驗證手機與已驗證 Email，重設聯絡手機驗證狀態與聯絡同意，並將帳號狀態標記為已刪除。",
  accountDeletionClearedLogins:
    "所有登入方式綁定：刪除已綁定的手機、Email、Google、Facebook、LINE 等登入身分，刪除後無法再以原帳號登入。",
  accountDeletionClearedSessions:
    "登入工作階段與裝置資訊：撤銷所有登入工作階段，並清除工作階段內記錄的裝置瀏覽器資訊（User-Agent）。",
  accountDeletionClearedAppLocal:
    "推播裝置停用與 App 端本機儲存：帳號刪除時會於同一交易將該帳號於伺服器端的所有活躍推播裝置標記為停用（revoked，不刪除紀錄亦不清除原始推播 token）；於 App 內刪除成功後，會一併清除裝置本機的工作階段、待完成綁卡暫存資料與本機推播裝置紀錄（刪除失敗時維持保留）。",
  accountDeletionRetainedTitle: "刪除後仍會保留的資料",
  accountDeletionRetainedAccount:
    "匿名化帳號骨幹與同意版本：保留內部帳號識別碼、建立與刪除時間、曾同意的服務條款／隱私權政策／費用說明版本號，以及已撤銷的工作階段紀錄（不含裝置瀏覽器資訊）。",
  accountDeletionRetainedTrips:
    "行程、預約、派單與電子乘車證明：保留預約紀錄、車資試算快照、歷史訂單（含下單當下寫入訂單的乘客聯絡姓名與電話快照）、派單與通知關聯紀錄，以及電子乘車證明（含上下車地點、時間與車資）。",
  accountDeletionRetainedPayments:
    "付款與綁卡紀錄：保留付款與扣款紀錄；現行帳號刪除流程不會清除既有綁卡代幣紀錄，亦不會自動向金流商發起解除綁卡（如需先移除卡片，請於刪除帳號前在「付款方式管理」自行刪除）。",
  accountDeletionRetainedComplaints:
    "客訴、評價與系統稽核紀錄：保留過往客訴案件、行程評價、相關聯繫同意紀錄與系統稽核日誌。",
  accountDeletionRetainedAuthPush:
    "驗證與推播裝置歷史紀錄：保留 OTP 雜湊驗證紀錄、第三方授權交易紀錄，以及伺服器端推播裝置歷史紀錄（帳號刪除時會將該帳號全部活躍裝置標記為停用，不刪除資料列亦不清除裝置推播 token）。",
  accountDeletionRetentionPeriodNote:
    "上述保留資料之實際保留期間與屆期清理方式尚未定案，將由發版方決定後另行公告於正式隱私權政策。",
  accountDeletionUnpaidTitle: "有未結清款項或未完成行程時無法刪除",
  accountDeletionUnpaidDetail:
    "若帳號仍有尚未完成且未取消的行程，或已完成但尚未成功扣款／退款的行程，系統會拒絕刪除帳號並回滾操作（帳號與目前登入狀態均不會異動）。",
  accountDeletionUnpaidStep1:
    "如有尚未完成的預約或進行中行程，請先等待行程完成並完成扣款，或依現行取消方式取消行程。",
  accountDeletionUnpaidStep2:
    "如有扣款失敗或未結清款項，可先登入後至「付款方式管理」檢視卡片狀態，並致電客服專線協助確認與結清（更新卡片不會自動重新扣款既有的未付款行程）。款項結清後，即可重新執行刪除帳號。",
} as const;
export function t(key: keyof typeof zhTW) {
  return zhTW[key];
}
export function providerLabel(provider: string) {
  return zhTW[provider as keyof typeof zhTW] ?? provider;
}
export function supportCallLabel(phone: string) {
  return `${zhTW.accountDeletionSupportCall} ${phone}`;
}

export { zhTW };

export const enUS: LocalizedResource<typeof zhTW> = {
  login: "Sign in to the passenger app",
  welcome: "Welcome to the passenger app",
  social: "Or sign in with a social account",
  unavailable: "Sign-in methods are currently unavailable during maintenance.",
  load: "Loading...",
  retry: "Retry",
  back: "Back",
  cancel: "Cancel",
  phone: "Mobile number",
  email: "Email",
  google: "Google",
  facebook: "Facebook",
  line: "LINE",
  phoneLogin: "Sign in with mobile number",
  emailLogin: "Sign in with email",
  phonePrompt: "Enter your mobile number",
  emailPrompt: "Enter your email address",
  request: "Get verification code",
  codeTitle: "Enter verification code",
  codeLabel: "6-digit verification code",
  codeSent: "Verification code sent to",
  verify: "Verify",
  resend: "Resend verification code",
  expired: "This code has expired. Request a new code.",
  invalid: "Incorrect verification code",
  attempts: "Attempts remaining for this operation",
  locked: "Attempt limit reached. Request a new code.",
  rate: "Too many requests. Please try again later.",
  noSms: "SMS is not enabled, so a verification code cannot be sent.",
  failed: "The operation failed. Please retry.",
  conflict: "This identity is already linked to another passenger account.",
  firstLogin: "First sign-in",
  consentHeading: "Welcome. Please agree to the terms of service.",
  consentIntro:
    "To provide ride bookings, we need your agreement to our terms of service and privacy policy.",
  consent: "I have read and agree to the",
  terms: "Terms of service",
  and: "and",
  privacy: "Privacy policy",
  continue: "Continue",
  refuse: "Decline and sign out",
  consentReadFailed: "Unable to read your consent record. Please retry.",
  consentWriteFailed: "Unable to save. Please retry.",
  legalUnavailable:
    "The terms of service and privacy policy are unavailable. Please try again later.",
  oauth: "Authorized sign-in",
  redirect: "Redirecting to",
  returnToPassengerApp: "Return to the passenger app",
  oauthProcessing: "Verifying authorization...",
  oauthSuccess: "Signed in. Returning to the app...",
  denied: "You cancelled social-account authorization.",
  oauthFailed:
    "Third-party sign-in failed. Retry or choose another sign-in method.",
  linkFailed: "Unable to link this identity.",
  account: "My account",
  profile: "Personal details",
  name: "Display name",
  contactPhone: "Contact mobile number",
  verified: "(Verified)",
  unverified: "(Unverified)",
  unset: "Not set",
  verifyPhone: "Verify contact mobile number",
  edit: "Edit details",
  save: "Save",
  manage: "Manage sign-in methods",
  bound: "Linked",
  add: "Add sign-in method",
  link: "Link",
  unlink: "Unlink",
  lastIdentity:
    "Unable to unlink. Your account must retain at least one sign-in method.",
  logout: "Sign out",
  logoutTitle: "Confirm sign-out",
  logoutPrompt: "Are you sure you want to sign out?",
  delete: "Delete account",
  deletePrompt: "Are you sure you want to delete your account?",
  deleteWarning:
    "After deletion, you cannot sign in to the passenger app and all linked sign-in methods will be removed.",
  retained:
    "Your past trip and financial transaction records will be retained for the period required by law, but will be disassociated from your identity.",
  deleteConfirm: "Confirm account deletion",
  debt: "Settle outstanding payments before deleting your account.",
  deleted: "Account deleted",
  deletedSuccess: "Your account has been deleted.",
  home: "Return to home",
  payments: "Manage payment methods",
  history: "Trip history",
  changedSession:
    "Your sign-in status or contact mobile number changed. Please try again.",
  accountDeletionPublicBadge: "Public information",
  accountDeletionHeading: "How to delete your account",
  accountDeletionIntro:
    "This page explains how to delete an account used in the passenger app and on the passenger website, which data is actually cleared or kept, and what happens when payments are outstanding. You must sign in and delete the account yourself from My account. This page does not offer deletion without signing in.",
  accountDeletionAppStepsTitle: "Delete your account in the passenger app",
  accountDeletionAppStep1:
    "Open the passenger app and sign in to your account.",
  accountDeletionAppStep2: "From the booking home screen, open My account.",
  accountDeletionAppStep3:
    "Select Delete account, read the explanation, then select the button that confirms the deletion. You can select the button that keeps your account to cancel.",
  accountDeletionWebStepsTitle: "Delete your account on the passenger website",
  accountDeletionWebStep1:
    "Select Go to sign-in below and sign in with a method already linked to your account.",
  accountDeletionWebStep2:
    "After you sign in and agree to the terms, you return to My account automatically. If you are already signed in on this browser, you can select Go to my account below.",
  accountDeletionWebStep3:
    "At the bottom of My account, select Delete account, read the explanation, then select Confirm account deletion. You can select Cancel to stop.",
  accountDeletionActionsTitle: "Online request links and support",
  accountDeletionGoLogin: "Go to sign-in",
  accountDeletionGoAccount: "Go to my account",
  accountDeletionSupportHint:
    "If you cannot sign in or need help from a person, call support:",
  accountDeletionSupportCall: "Call support",
  accountDeletionClearedTitle:
    "Data cleared or disabled immediately after deletion",
  accountDeletionClearedProfile:
    "Personal details and contact settings: your display name, contact mobile number, verified mobile number and verified email are cleared; the contact number verification status and contact consent are reset; and the account is marked as deleted.",
  accountDeletionClearedLogins:
    "All linked sign-in methods: linked identities such as mobile number, email, Google, Facebook and LINE are deleted. You can no longer sign in with the original account.",
  accountDeletionClearedSessions:
    "Sign-in sessions and device information: all sign-in sessions are revoked, and the browser information (User-Agent) recorded in them is cleared.",
  accountDeletionClearedAppLocal:
    "Push devices and data stored in the app: in the same transaction as the deletion, every active push device of the account on the server is marked as disabled (revoked). The records are not deleted and the original push tokens are not cleared. After a successful deletion in the app, the session, unfinished card-linking data and push device record stored on the device are also cleared. They are kept if the deletion fails.",
  accountDeletionRetainedTitle: "Data kept after deletion",
  accountDeletionRetainedAccount:
    "Anonymized account record and agreed versions: the internal account ID, the creation and deletion times, the version numbers of the terms of service, privacy policy and fee information you agreed to, and the revoked session records (without browser information).",
  accountDeletionRetainedTrips:
    "Trips, reservations, dispatch and electronic ride receipts: reservation records, fare estimate snapshots, past orders (including the passenger contact name and phone number saved when the order was placed), related dispatch and notification records, and electronic ride receipts (including pickup and drop-off locations, times and fares).",
  accountDeletionRetainedPayments:
    "Payment and card records: payment and charge records are kept. The current deletion process does not clear existing card token records and does not ask the payment provider to unlink your cards. To remove a card first, delete it under Manage payment methods before you delete your account.",
  accountDeletionRetainedComplaints:
    "Complaints, ratings and system audit records: past complaint cases, trip ratings, related contact consent records and system audit logs.",
  accountDeletionRetainedAuthPush:
    "Verification and push device history: hashed one-time code records, third-party authorization transaction records, and push device history on the server. Deleting the account marks all its active devices as disabled, but does not delete the records or clear the push tokens.",
  accountDeletionRetentionPeriodNote:
    "How long the data above is kept and how it is removed afterwards have not been decided. The publisher will decide and announce this in the official privacy policy.",
  accountDeletionUnpaidTitle:
    "You cannot delete an account with outstanding payments or unfinished trips",
  accountDeletionUnpaidDetail:
    "If the account still has a trip that is neither completed nor cancelled, or a completed trip that has not been successfully charged or refunded, the system refuses the deletion and rolls it back. Your account and current sign-in stay unchanged.",
  accountDeletionUnpaidStep1:
    "If you have an unfinished reservation or a trip in progress, wait for it to be completed and charged, or cancel it in the usual way.",
  accountDeletionUnpaidStep2:
    "If a charge failed or a payment is outstanding, sign in, check your card under Manage payment methods, and call support for help with settling it. Updating a card does not automatically charge earlier unpaid trips again. Once everything is settled, you can delete the account again.",
};
