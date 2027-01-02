import type { Locale } from "./translations";

// What /login says for each `error` code the auth route sends it. The page
// shows these after "login.error.title" ("Sign-in did not complete.").
const zh = {
  AUTH_LOGIN_CANCELLED: "您已取消 Google 登入。如要繼續，請重新登入。",
  AUTH_LOGIN_FAILED: "請再試一次。若仍無法登入，請聯絡車行管理者。",
  AUTH_STATE_EXPIRED: "登入已逾時或登入狀態已遺失，請重新登入。",
  AUTH_CALLBACK_UNAVAILABLE: "登入服務暫時無法使用，請稍後再試。",
  // Differentiate the flow the visitor started, never the account's status.
  AUTH_SESSION_EXCHANGE_DENIED:
    "請選擇已綁定車行的 Google 帳號。若是第一次登入，請先開啟邀請信中的連結，接受車行邀請。",
  INVITATION_LOGIN_RETRY:
    "請選擇收到邀請信的 Google 帳號。若已選對仍無法登入，請聯絡車行管理者。也可從原邀請信設定車行密碼，但設定後就無法再用這份邀請綁定 Google。",
  INVITATION_RESTART_REQUIRED: "這次邀請登入已逾時，請重新開啟邀請信中的連結。",
  INVITATION_INVALID:
    "無法接受此邀請，邀請可能已使用、已過期或已撤回。請聯絡邀請您的管理者重新寄送。",
  FLEET_SELECTOR_REQUIRED: "此登入入口尚未設定完成，請聯絡車行管理者。",
};

export type LoginErrorCode = keyof typeof zh;

const en: Record<LoginErrorCode, string> = {
  AUTH_LOGIN_CANCELLED:
    "Google sign-in was cancelled. Sign in again to continue.",
  AUTH_LOGIN_FAILED:
    "Please try again. If it still fails, contact your fleet administrator.",
  AUTH_STATE_EXPIRED:
    "The sign-in expired or its state was lost. Please sign in again.",
  AUTH_CALLBACK_UNAVAILABLE:
    "The sign-in service is temporarily unavailable. Please try again later.",
  AUTH_SESSION_EXCHANGE_DENIED:
    "Choose the Google account linked to your fleet. If this is your first sign-in, open the link in your invitation email to accept it first.",
  INVITATION_LOGIN_RETRY:
    "Choose the Google account that received the invitation. If that account still fails, contact your fleet administrator. You can also set a fleet password from the original email. This uses the invitation, so you cannot use it again to link Google.",
  INVITATION_RESTART_REQUIRED:
    "This sign-in attempt has expired. Reopen the link in your invitation email.",
  INVITATION_INVALID:
    "This invitation cannot be accepted. It may have been used, expired or withdrawn. Ask the administrator who invited you to send a new one.",
  FLEET_SELECTOR_REQUIRED:
    "This sign-in page is not fully set up. Contact your fleet administrator.",
};

/** `error` comes from the URL, so it only selects one of the texts above. */
export function loginErrorMessage(error: unknown, locale: Locale): string {
  const messages = locale === "en" ? en : zh;
  return typeof error === "string" && Object.hasOwn(messages, error)
    ? messages[error as LoginErrorCode]
    : messages.AUTH_LOGIN_FAILED;
}
