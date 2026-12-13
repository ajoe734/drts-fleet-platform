import {
  defaultSmsHttpTransport,
  formatTaiwanOtpBody,
  maskTaiwanPhone,
  type SmsDeliveryStatus,
  type SmsFailureCategory,
  type SmsPort,
  type SmsSendResult,
  type TwilioHttpResponse,
  type TwilioHttpTransport,
} from "./sms-common";

export const DEFAULT_MITAKE_API_URL =
  "https://smsapi.mitake.com.tw/api/mtk/SmSend";

export interface MitakeSmsConfig {
  username: string;
  password: string;
  apiUrl: string;
  timeoutMs: number;
}

export interface MitakeSendResponse {
  msgid: string | null;
  statuscode: string | null;
  accountPoint: number | null;
}

const TAIWAN_MOBILE_E164_CAPTURE = /^\+886(9[0-9]{8})$/;
const TAIWAN_MOBILE_LOCAL_PATTERN = /^(09[0-9]{8})$/;
const CREDENTIAL_STATUS_CODES = new Set([
  "c",
  "d",
  "e",
  "f",
  "k",
  "m",
  "n",
  "p",
  "s",
]);

function isValidCredentialValue(value: string): boolean {
  return value.length > 0 && !/[\r\n]/.test(value);
}

function isValidHttpsApiUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === "https:" && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

export function normalizeMitakeTaiwanMobile(target: string): string | null {
  if (typeof target !== "string") {
    return null;
  }
  const trimmed = target.trim();
  const e164Match = TAIWAN_MOBILE_E164_CAPTURE.exec(trimmed);
  if (e164Match) {
    return `0${e164Match[1]}`;
  }
  const localMatch = TAIWAN_MOBILE_LOCAL_PATTERN.exec(trimmed);
  if (localMatch?.[1]) {
    return localMatch[1];
  }
  return null;
}

export function parseMitakeSendResponse(raw: string): MitakeSendResponse {
  const fields = new Map<string, string>();
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || (line.startsWith("[") && line.endsWith("]"))) {
      continue;
    }
    const eqIndex = line.indexOf("=");
    if (eqIndex <= 0) {
      continue;
    }
    const key = line.slice(0, eqIndex).trim().toLowerCase();
    const value = line.slice(eqIndex + 1).trim();
    fields.set(key, value);
  }

  const msgid = fields.get("msgid") || null;
  const statuscode = fields.get("statuscode") || null;
  const rawPoint = fields.get("accountpoint");
  const accountPoint =
    rawPoint !== undefined && /^-?[0-9]+$/.test(rawPoint)
      ? Number(rawPoint)
      : null;

  return { msgid, statuscode, accountPoint };
}

export function classifyMitakeStatusCode(
  statuscode: string | null,
  httpStatus: number | null,
):
  | { ok: true; deliveryStatus: SmsDeliveryStatus }
  | { ok: false; failureCategory: SmsFailureCategory } {
  if (httpStatus === 401 || httpStatus === 403) {
    return { ok: false, failureCategory: "credential_error" };
  }
  if (httpStatus !== null && (httpStatus < 200 || httpStatus >= 300)) {
    return { ok: false, failureCategory: "temporary_failure" };
  }

  const code = statuscode?.trim() ?? "";
  if (code === "0") {
    return { ok: true, deliveryStatus: "queued" };
  }
  if (code === "1" || code === "2") {
    return { ok: true, deliveryStatus: "sent" };
  }
  if (code === "4") {
    return { ok: true, deliveryStatus: "delivered" };
  }
  if (code === "v") {
    return { ok: false, failureCategory: "invalid_number" };
  }
  if (CREDENTIAL_STATUS_CODES.has(code)) {
    return { ok: false, failureCategory: "credential_error" };
  }
  return { ok: false, failureCategory: "temporary_failure" };
}

/**
 * Resolves Mitake SMS configuration using an all-or-nothing rule.
 */
export function mitakeSmsConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): MitakeSmsConfig | null {
  const username = env.MITAKE_USERNAME?.trim() ?? "";
  const password = env.MITAKE_PASSWORD?.trim() ?? "";
  if (!isValidCredentialValue(username) || !isValidCredentialValue(password)) {
    return null;
  }
  if (
    env.PASSENGER_OTP_PEPPER !== undefined &&
    env.PASSENGER_OTP_PEPPER.trim().length < 32
  ) {
    return null;
  }

  const apiUrl = env.MITAKE_API_URL?.trim() || DEFAULT_MITAKE_API_URL;
  if (!isValidHttpsApiUrl(apiUrl)) {
    return null;
  }

  let timeoutMs = 10_000;
  if (env.MITAKE_HTTP_TIMEOUT_MS !== undefined) {
    const parsedTimeout = Number(env.MITAKE_HTTP_TIMEOUT_MS);
    if (
      !Number.isSafeInteger(parsedTimeout) ||
      parsedTimeout < 500 ||
      parsedTimeout > 30_000
    ) {
      return null;
    }
    timeoutMs = parsedTimeout;
  }

  return Object.freeze({
    username,
    password,
    apiUrl,
    timeoutMs,
  });
}

export class MitakeSmsAdapter implements SmsPort {
  private readonly config: MitakeSmsConfig | null;
  private readonly transport: TwilioHttpTransport;
  private readonly now: () => number;

  constructor(
    config: MitakeSmsConfig | null,
    transport: TwilioHttpTransport = defaultSmsHttpTransport,
    now: () => number = () => Date.now(),
  ) {
    this.config =
      config &&
      isValidCredentialValue(config.username) &&
      isValidCredentialValue(config.password) &&
      isValidHttpsApiUrl(config.apiUrl) &&
      Number.isSafeInteger(config.timeoutMs) &&
      config.timeoutMs >= 500 &&
      config.timeoutMs <= 30_000
        ? Object.freeze({ ...config })
        : null;
    this.transport = transport;
    this.now = now;
  }

  availability(): "available" | "not_configured" {
    return this.config ? "available" : "not_configured";
  }

  async sendOtp(
    target: string,
    code: string,
    expiresAt: string,
  ): Promise<SmsSendResult> {
    return this.sendMessage(target, () =>
      formatTaiwanOtpBody(code, expiresAt, this.now()),
    );
  }

  async sendDriverOnboarding(
    target: string,
    body: string,
  ): Promise<SmsSendResult> {
    return this.sendMessage(target, () => {
      if (typeof body !== "string" || !body.trim()) {
        throw new Error("empty_sms_body");
      }
      // Mitake SmSend encodes line breaks using ASCII 0x06 in smbody.
      return body.replace(/\r?\n/g, "\x06");
    });
  }

  private async sendMessage(
    target: string,
    buildBody: () => string,
  ): Promise<SmsSendResult> {
    if (!this.config) {
      return { status: "not_configured" };
    }
    const normalizedInput = typeof target === "string" ? target.trim() : "";
    const dstaddr = normalizeMitakeTaiwanMobile(normalizedInput);
    const maskedTarget = maskTaiwanPhone(
      dstaddr ? `+886${dstaddr.slice(1)}` : normalizedInput,
    );
    if (!dstaddr) {
      return {
        status: "failed",
        provider: "mitake",
        failureCategory: "invalid_number",
        maskedTarget,
      };
    }

    let bodyText: string;
    try {
      bodyText = buildBody();
    } catch {
      return {
        status: "failed",
        provider: "mitake",
        failureCategory: "temporary_failure",
        maskedTarget,
      };
    }

    // CharsetURL=UTF8 MUST be in the URL query string rather than the form body.
    const endpointUrl = new URL(this.config.apiUrl);
    endpointUrl.searchParams.set("CharsetURL", "UTF8");

    const params = new URLSearchParams({
      username: this.config.username,
      password: this.config.password,
      dstaddr,
      smbody: bodyText,
    });

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.config.timeoutMs);

    let response: TwilioHttpResponse;
    let rawBody = "";
    try {
      response = await this.transport(endpointUrl.toString(), {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
          Accept: "text/plain",
        },
        body: params.toString(),
        signal: controller.signal,
      });
      try {
        rawBody = await response.text();
      } catch {
        rawBody = "";
      }
    } catch {
      // Timeout, AbortError, DNS or socket failure -> temporary_failure.
      // Never echo underlying error text, credentials, or OTP payload.
      return {
        status: "failed",
        provider: "mitake",
        failureCategory: "temporary_failure",
        maskedTarget,
      };
    } finally {
      clearTimeout(timer);
    }

    const parsed = parseMitakeSendResponse(rawBody);
    const classification = classifyMitakeStatusCode(
      parsed.statuscode,
      response.status,
    );
    if (classification.ok && parsed.msgid) {
      return {
        status: "sent",
        provider: "mitake",
        messageSid: parsed.msgid,
        deliveryStatus: classification.deliveryStatus,
        ...(parsed.statuscode ? { providerStatusCode: parsed.statuscode } : {}),
        httpStatus: response.status,
        maskedTarget,
      };
    }

    const failureCategory = classification.ok
      ? "temporary_failure"
      : classification.failureCategory;
    return {
      status: "failed",
      provider: "mitake",
      failureCategory,
      ...(parsed.statuscode ? { providerStatusCode: parsed.statuscode } : {}),
      httpStatus: response.status,
      maskedTarget,
    };
  }
}
