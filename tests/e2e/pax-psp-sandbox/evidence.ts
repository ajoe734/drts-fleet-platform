/**
 * PAX-PSP-SANDBOX-EVIDENCE-20261101 & PAX-PRODUCT-ORDER-ECPAY-STAGE-20261123 —
 * masked evidence recording for the ECPay Stage product-order flow on a
 * GitHub-hosted runner.
 *
 * Rules enforced here (task spec §4):
 * - card numbers keep only the last four digits;
 * - BindCardID, MerchantMemberID, MerchantTradeNo and TradeNo keep only the
 *   first 12 hex characters of their SHA-256;
 * - HashKey, HashIV, MerchantID, the token key ring, merchant tokens and pay
 *   tokens never reach the evidence files (a final scan fails closed);
 * - GitHub log masking (`::add-mask::`) is emitted for every runtime secret.
 *
 * The recording fetch only observes the calls the merged EcpayPaymentProvider
 * makes; request construction, encryption and response handling stay in the
 * adapter. It decrypts responses with the merged ecpay-cipher helper solely to
 * record HTTP status / TransCode / RtnCode per call and register any new
 * sensitive tokens with Redactor.
 */
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  decryptEcpayData,
  normalizeEcpayEnvelopeInput,
  verifyAndUnwrapEcpayEnvelope,
} from "../../../apps/api/src/modules/passenger-app/payment/ecpay-cipher";
import type { EcpayFetchFn } from "../../../apps/api/src/modules/passenger-app/payment/ecpay-payment-provider";
import type { PaymentCapturePolicy } from "../../../apps/api/src/modules/passenger-app/payment/payment-capture.policy";

export const EVIDENCE_SCHEMA = "pax-psp-sandbox-evidence/v1";

export const EVIDENCE_DIR = path.resolve(
  process.env.PAX_PSP_SANDBOX_EVIDENCE_DIR ?? ".artifacts/pax-psp-sandbox",
);

/** ECPay's publicly documented Stage test card (developers.ecpay.com.tw/9163). */
export const STAGE_TEST_CARD = Object.freeze({
  number: "4311952222222222",
  cvv: "222",
  otp: "1234",
  last4: "2222",
  // Synthetic cardholder name for the SDK's required #CardholderName field;
  // not a real person, so it is never registered with the redactor.
  holderName: "PSPTEST",
});

export function digest12(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex").slice(0, 12);
}

/** Emits GitHub log masks; harmless (and silent) outside Actions. */
export function maskInLog(value: string | null | undefined): void {
  if (!value || process.env.GITHUB_ACTIONS !== "true") return;
  for (const line of value.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length >= 3) process.stdout.write(`::add-mask::${trimmed}\n`);
  }
}

export class Redactor {
  private readonly secrets = new Set<string>();

  constructor(values: Iterable<string | null | undefined> = []) {
    for (const value of values) this.add(value);
  }

  add(value: string | null | undefined): void {
    if (!value) return;
    const trimmed = value.trim();
    if (trimmed.length >= 4) this.secrets.add(trimmed);
    maskInLog(trimmed);
  }

  /** Every registered secret, longest first (so substrings never leak). */
  private ordered(): string[] {
    return [...this.secrets].sort((a, b) => b.length - a.length);
  }

  text(input: unknown, maxLength = 300): string {
    let out = typeof input === "string" ? input : String(input ?? "");
    for (const secret of this.ordered())
      out = out.split(secret).join("[REDACTED]");
    // Any 12+ digit run (with optional separators) is treated as a PAN.
    out = out.replace(/\d(?:[ -]?\d){11,}/g, "[DIGITS]");
    return out.length > maxLength ? `${out.slice(0, maxLength)}…` : out;
  }

  /** Returns the first leak found in a serialized artifact, if any. */
  findLeak(serialized: string): string | null {
    for (const secret of this.ordered()) {
      if (serialized.includes(secret)) return "registered_secret";
    }
    const digitsOnly = serialized.replace(/[\s-]/g, "");
    if (digitsOnly.includes(STAGE_TEST_CARD.number)) return "full_card_number";
    return null;
  }
}

export type Scalar = string | number | boolean | null;

export interface EcpayCallRecord {
  step: string;
  endpoint: string;
  host: string;
  startedAt: string;
  durationMs: number;
  httpStatus: number | null;
  transCode: number | null;
  transMsg: string | null;
  rtnCode: number | null;
  rtnMsg: string | null;
  responseVerified: boolean;
  /** Masked fields only: *_sha12 digests, last4, non-identifying status. */
  fields: Record<string, Scalar>;
  error: string | null;
}

export interface StepRecord {
  name: string;
  status: "passed" | "failed" | "skipped";
  startedAt: string;
  finishedAt: string | null;
  outcome: Record<string, Scalar>;
  error: string | null;
}

/** Records steps in the order they ran; one recorder per receipt. */
export class StageStepRecorder {
  readonly steps: StepRecord[] = [];
  /** Name of the running step; the recording fetch stamps it on every call. */
  current = "init";

  constructor(
    private readonly redactor: Redactor,
    private readonly runStep: <T>(
      name: string,
      body: () => Promise<T>,
    ) => Promise<T>,
  ) {}

  /**
   * `failedAs` is for a step whose business result is a failure the scenario
   * asked for (a declined capture). Its record says `failed` and why, while the
   * flow itself continues.
   */
  async step<T>(
    name: string,
    body: (outcome: StepRecord["outcome"]) => Promise<T>,
    failedAs?: (value: T) => string | null,
  ): Promise<T> {
    this.current = name;
    const record: StepRecord = {
      name,
      status: "failed",
      startedAt: new Date().toISOString(),
      finishedAt: null,
      outcome: {},
      error: null,
    };
    this.steps.push(record);
    try {
      const value = await this.runStep(name, () => body(record.outcome));
      const failure = failedAs?.(value) ?? null;
      if (failure === null) record.status = "passed";
      else record.error = this.redactor.text(failure);
      return value;
    } catch (err) {
      record.error = this.redactor.text(
        err instanceof Error ? err.message : err,
      );
      throw err;
    } finally {
      record.finishedAt = new Date().toISOString();
    }
  }

  skipped(name: string, reason: string): void {
    const now = new Date().toISOString();
    this.steps.push({
      name,
      status: "skipped",
      startedAt: now,
      finishedAt: now,
      outcome: { reason },
      error: null,
    });
  }
}

export interface ProductFindingRecord {
  id: string;
  component: string;
  normalUseCase: string;
  symptom: string;
  rootCause: string;
  recommendedFixScope: string;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function stringField(value: unknown): string | null {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return null;
}

/** Registers any secret identifiers found inside a decrypted ECPay payload. */
export function registerDecryptedSecrets(
  data: Record<string, unknown>,
  redactor?: Redactor,
): {
  bindCardId: string | null;
  tradeNo: string | null;
  merchantTradeNo: string | null;
  merchantMemberId: string | null;
} {
  const scopes = [
    data,
    asRecord(data.OrderInfo),
    asRecord(data.CardInfo),
    asRecord(data.ConsumerInfo),
    asRecord(data.RtnValue),
    asRecord(data.ThreeDInfo),
  ].filter((scope): scope is Record<string, unknown> => scope !== null);
  let bindCardId: string | null = null;
  let tradeNo: string | null = null;
  let merchantTradeNo: string | null = null;
  let merchantMemberId: string | null = null;

  for (const scope of scopes) {
    const bId = stringField(scope.BindCardID);
    if (bId) {
      bindCardId = bindCardId ?? bId;
      redactor?.add(bId);
    }
    const tNo = stringField(scope.TradeNo);
    if (tNo) {
      tradeNo = tradeNo ?? tNo;
      redactor?.add(tNo);
    }
    const mtn = stringField(scope.MerchantTradeNo);
    if (mtn) {
      merchantTradeNo = merchantTradeNo ?? mtn;
      redactor?.add(mtn);
    }
    const mmId = stringField(scope.MerchantMemberID);
    if (mmId) {
      merchantMemberId = merchantMemberId ?? mmId;
      redactor?.add(mmId);
    }
    const token = stringField(scope.Token);
    if (token) redactor?.add(token);
    const threeDUrl = stringField(scope.ThreeDURL);
    if (threeDUrl) redactor?.add(threeDUrl);
  }
  return { bindCardId, tradeNo, merchantTradeNo, merchantMemberId };
}

function collectAmountFieldNames(data: Record<string, unknown>): string[] {
  const names = new Set<string>();
  const visited = new WeakSet<object>();

  function visit(obj: Record<string, unknown>, prefix: string, depth: number) {
    if (depth > 4 || visited.has(obj)) return;
    visited.add(obj);
    for (const [key, value] of Object.entries(obj)) {
      const fullPath = prefix ? `${prefix}.${key}` : key;
      if (/amount|amt/i.test(key)) {
        names.add(fullPath);
      }
      const nested = asRecord(value);
      if (nested) {
        visit(nested, fullPath, depth + 1);
      }
    }
  }

  visit(data, "", 0);
  return [...names].sort();
}

const MAX_CLOSE_DATA_ENTRIES = 20;

function isNonNullish(value: unknown): boolean {
  return value !== undefined && value !== null;
}

function isSafeMaskedStatusScalar(
  value: string,
  allowLeadingMinus = false,
): boolean {
  const pattern = allowLeadingMinus
    ? /^-?[A-Za-z0-9_一-鿿]{1,24}$/
    : /^[A-Za-z0-9_一-鿿]{1,24}$/;
  return pattern.test(value) && !/\d{10,}/.test(value);
}

function maskedNonNegativeInt(value: unknown): string | "invalid" {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value >= 0 && value <= 999_999_999
      ? String(value)
      : "invalid";
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (/^\d{1,9}$/.test(trimmed)) {
      const parsed = Number(trimmed);
      if (
        Number.isSafeInteger(parsed) &&
        parsed >= 0 &&
        parsed <= 999_999_999
      ) {
        return String(parsed);
      }
    }
  }
  return "invalid";
}

function firstNonNullishEntry(
  candidates: ReadonlyArray<{
    source: string;
    value: unknown;
  }>,
): { source: string; value: unknown } | null {
  for (const candidate of candidates) {
    if (isNonNullish(candidate.value)) {
      return candidate;
    }
  }
  return null;
}

/** Extracts only masked/non-sensitive response facts from a decrypted Data. */
export function maskedResponseFields(
  data: Record<string, unknown>,
  redactor?: Redactor,
  options?: {
    includeCaptureAmountFields?: boolean;
    includeReadbackStatusSource?: boolean;
    includeCreditLifecycleFields?: boolean;
  },
): Record<string, Scalar> {
  registerDecryptedSecrets(data, redactor);
  const fields: Record<string, Scalar> = {};
  const orderInfo = asRecord(data.OrderInfo);
  const cardInfo = asRecord(data.CardInfo);
  const consumerInfo = asRecord(data.ConsumerInfo);
  const rtnValue = asRecord(data.RtnValue);
  const scopes = [data, orderInfo, cardInfo, consumerInfo, rtnValue].filter(
    (scope): scope is Record<string, unknown> => scope !== null,
  );
  const digestKeys: Record<string, string> = {
    BindCardID: "bindCardId_sha12",
    MerchantMemberID: "merchantMemberId_sha12",
    MerchantTradeNo: "merchantTradeNo_sha12",
    TradeNo: "tradeNo_sha12",
  };
  const includeCaptureAmountFields =
    options?.includeCaptureAmountFields === true;
  const includeReadbackStatusSource =
    options?.includeReadbackStatusSource === true;
  const includeCreditLifecycleFields =
    options?.includeCreditLifecycleFields === true;
  const scalarKeys = [
    ...(includeReadbackStatusSource ? [] : ["TradeStatus"]),
    ...(includeCreditLifecycleFields ? [] : ["Status", "CloseStatus"]),
    "TotalAmount",
    ...(includeCaptureAmountFields ? ["TradeAmt", "Amount"] : []),
  ];
  for (const scope of scopes) {
    for (const [key, outKey] of Object.entries(digestKeys)) {
      const value = stringField(scope[key]);
      if (value && fields[outKey] === undefined)
        fields[outKey] = digest12(value);
    }
    const card4 = stringField(scope.Card4No);
    if (card4 && /^\d{4}$/.test(card4) && fields.card_last4 === undefined)
      fields.card_last4 = card4;
    for (const key of scalarKeys) {
      const value = stringField(scope[key]);
      if (value && isSafeMaskedStatusScalar(value)) {
        const outKey = `${key.charAt(0).toLowerCase()}${key.slice(1)}`;
        if (fields[outKey] === undefined) fields[outKey] = value;
      }
    }
  }
  if (includeReadbackStatusSource) {
    // Match EcpayPaymentProvider.readCapture precedence exactly:
    // OrderInfo.TradeStatus ?? data.TradeStatus (do not fall back on non-nullish "").
    const hit = firstNonNullishEntry([
      { source: "OrderInfo.TradeStatus", value: orderInfo?.TradeStatus },
      { source: "TradeStatus", value: data.TradeStatus },
    ]);
    if (hit) {
      const val = stringField(hit.value);
      if (val && isSafeMaskedStatusScalar(val, true)) {
        fields.tradeStatus = val;
        fields.tradeStatusSource = hit.source;
      }
    }
  }
  if (includeCreditLifecycleFields) {
    let hasLifecycleProvenance = rtnValue !== null;

    // Status: RtnValue.Status ?? RtnValue.status, else top-level Status.
    // Never fall back from a non-nullish RtnValue.Status/status to top-level Status.
    const rtnStatusHit = rtnValue
      ? firstNonNullishEntry([
          { source: "RtnValue.Status", value: rtnValue.Status },
          { source: "RtnValue.status", value: rtnValue.status },
        ])
      : null;
    const statusHit =
      rtnStatusHit ??
      (isNonNullish(data.Status)
        ? { source: "Status", value: data.Status }
        : null);
    if (statusHit) {
      const val = stringField(statusHit.value);
      if (val && isSafeMaskedStatusScalar(val)) {
        fields.status = val;
        fields.statusSource = statusHit.source;
        hasLifecycleProvenance = true;
      }
    }

    if (rtnValue !== null) {
      const rtnAmountHit = firstNonNullishEntry([
        { source: "RtnValue.amount", value: rtnValue.amount },
        { source: "RtnValue.Amount", value: rtnValue.Amount },
      ]);
      if (rtnAmountHit) {
        fields.rtnValueAmount = maskedNonNegativeInt(rtnAmountHit.value);
        fields.rtnValueAmountSource = rtnAmountHit.source;
      }

      const hasUpperCloseData = isNonNullish(rtnValue.CloseData);
      const hasLowerCloseData =
        !hasUpperCloseData && isNonNullish(rtnValue.close_data);
      const closeDataRaw = hasUpperCloseData
        ? rtnValue.CloseData
        : hasLowerCloseData
          ? rtnValue.close_data
          : undefined;
      const closeEntries = Array.isArray(closeDataRaw)
        ? closeDataRaw.filter(
            (entry): entry is Record<string, unknown> =>
              asRecord(entry) !== null,
          )
        : [];
      fields.rtnValueCloseDataCount = closeEntries.length;
      if (closeEntries.length > 0) {
        fields.rtnValueCloseDataSource = hasUpperCloseData
          ? "RtnValue.CloseData"
          : "RtnValue.close_data";
        const capped =
          closeEntries.length > MAX_CLOSE_DATA_ENTRIES
            ? closeEntries.slice(0, MAX_CLOSE_DATA_ENTRIES)
            : closeEntries;
        if (closeEntries.length > MAX_CLOSE_DATA_ENTRIES) {
          fields.rtnValueCloseDataTruncated = true;
        }
        const statuses: string[] = [];
        const amounts: string[] = [];
        for (const entry of capped) {
          const entryStatusHit = firstNonNullishEntry([
            { source: "status", value: entry.status },
            { source: "Status", value: entry.Status },
          ]);
          if (!entryStatusHit) {
            statuses.push("none");
          } else {
            const rawStatus = stringField(entryStatusHit.value);
            if (!rawStatus) {
              statuses.push("none");
            } else if (isSafeMaskedStatusScalar(rawStatus)) {
              statuses.push(rawStatus);
            } else {
              statuses.push("unrecognized");
            }
          }
          const entryAmountHit = firstNonNullishEntry([
            { source: "amount", value: entry.amount },
            { source: "Amount", value: entry.Amount },
          ]);
          amounts.push(
            entryAmountHit
              ? maskedNonNegativeInt(entryAmountHit.value)
              : "inherit",
          );
        }
        fields.rtnValueCloseDataStatuses = statuses.join(",");
        fields.rtnValueCloseDataAmounts = amounts.join(",");
      }
    }

    // CloseStatus precedence matches parseCreditLifecycle (ecpay-payment-provider.ts:1462-1467).
    // When any product CloseStatus is non-nullish it shadows TradeState; do not emit TradeState.
    // When absent, record tagged RtnValue.CloseStatus (ignored by product) and TradeState separately.
    const productCloseStatusHit = firstNonNullishEntry([
      { source: "CardInfo.CloseStatus", value: cardInfo?.CloseStatus },
      { source: "OrderInfo.CloseStatus", value: orderInfo?.CloseStatus },
      { source: "CloseStatus", value: data.CloseStatus },
    ]);
    if (productCloseStatusHit) {
      const val = stringField(productCloseStatusHit.value);
      if (val && isSafeMaskedStatusScalar(val)) {
        fields.closeStatus = val;
        fields.closeStatusSource = productCloseStatusHit.source;
      } else {
        fields.closeStatus = "unrecognized";
        fields.closeStatusSource = productCloseStatusHit.source;
      }
      hasLifecycleProvenance = true;
    } else {
      if (isNonNullish(rtnValue?.CloseStatus)) {
        const val = stringField(rtnValue?.CloseStatus);
        if (val && isSafeMaskedStatusScalar(val)) {
          fields.closeStatus = val;
          fields.closeStatusSource = "RtnValue.CloseStatus";
          hasLifecycleProvenance = true;
        }
      }
      const tradeStateHit = firstNonNullishEntry([
        { source: "OrderInfo.TradeState", value: orderInfo?.TradeState },
        { source: "TradeState", value: data.TradeState },
      ]);
      if (tradeStateHit) {
        const val = stringField(tradeStateHit.value);
        if (val && isSafeMaskedStatusScalar(val)) {
          fields.tradeState = val;
          fields.tradeStateSource = tradeStateHit.source;
          hasLifecycleProvenance = true;
        }
      }
    }

    const refundStatusHit = firstNonNullishEntry([
      { source: "OrderInfo.RefundStatus", value: orderInfo?.RefundStatus },
      { source: "CardInfo.RefundStatus", value: cardInfo?.RefundStatus },
      { source: "RefundStatus", value: data.RefundStatus },
      { source: "OrderInfo.CancelStatus", value: orderInfo?.CancelStatus },
      { source: "CardInfo.CancelStatus", value: cardInfo?.CancelStatus },
      { source: "CancelStatus", value: data.CancelStatus },
      { source: "OrderInfo.BackStatus", value: orderInfo?.BackStatus },
      { source: "CardInfo.BackStatus", value: cardInfo?.BackStatus },
      { source: "BackStatus", value: data.BackStatus },
    ]);
    if (refundStatusHit) {
      const val = stringField(refundStatusHit.value);
      if (val && isSafeMaskedStatusScalar(val, true)) {
        fields.refundStatus = val;
        fields.refundStatusSource = refundStatusHit.source;
        hasLifecycleProvenance = true;
      }
    }

    if (hasLifecycleProvenance) {
      const refundAmountHit = firstNonNullishEntry([
        { source: "OrderInfo.RefundAmount", value: orderInfo?.RefundAmount },
        { source: "CardInfo.RefundAmount", value: cardInfo?.RefundAmount },
        { source: "RefundAmount", value: data.RefundAmount },
        { source: "OrderInfo.TotalAmount", value: orderInfo?.TotalAmount },
        { source: "TotalAmount", value: data.TotalAmount },
      ]);
      if (refundAmountHit) {
        fields.refundAmount = maskedNonNegativeInt(refundAmountHit.value);
        fields.refundAmountSource = refundAmountHit.source;
      }
      fields.rtnValuePresent = rtnValue !== null;
    }
  }
  if (includeCaptureAmountFields) {
    const amountFieldNames = collectAmountFieldNames(data);
    fields.responseAmountFieldNames =
      amountFieldNames.length > 0 ? amountFieldNames.join(",") : "none";
  }
  const threeD = asRecord(data.ThreeDInfo);
  const threeDUrl =
    stringField(threeD?.ThreeDURL) ?? stringField(data.ThreeDURL);
  if (threeDUrl) fields.threeDUrl_present = true;
  if (stringField(data.Token)) fields.merchantToken_present = true;
  return fields;
}

/**
 * Decrypts a raw OrderResultURL / ReturnURL callback body solely to register
 * its secrets (`BindCardID`, `TradeNo`, `MerchantTradeNo`, `MerchantMemberID`)
 * with Redactor and return `bindCardId` for `finally`-block cleanup safety.
 */
export function extractCallbackBindCardIdAndRegister(params: {
  raw: string;
  merchantId: string;
  hashKey: string;
  hashIv: string;
  redactor: Redactor;
}): {
  bindCardId: string | null;
  tradeNo: string | null;
  merchantTradeNo: string | null;
  merchantMemberId: string | null;
} {
  try {
    const unwrapped = verifyAndUnwrapEcpayEnvelope({
      envelope: params.raw,
      merchantId: params.merchantId,
      hashKey: params.hashKey,
      hashIv: params.hashIv,
    });
    return registerDecryptedSecrets(unwrapped.data, params.redactor);
  } catch {
    return {
      bindCardId: null,
      tradeNo: null,
      merchantTradeNo: null,
      merchantMemberId: null,
    };
  }
}

/**
 * Describes the *structure* of a raw OrderResultURL/ReturnURL callback body
 * without reading any field value: only key names, nesting kind, and
 * lengths. Used to diagnose `verifyNotification` failures against the real
 * ECPay Stage wire format without risking a PAN, token, or HashKey/HashIV
 * leak into evidence artifacts.
 */
export function describeCallbackBodyShape(raw: string): Record<string, Scalar> {
  const trimmed = raw.trim();
  if (trimmed.startsWith("{")) {
    let keys: string[] | null = null;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
        keys = Object.keys(parsed as Record<string, unknown>);
    } catch {
      keys = null;
    }
    return {
      callbackBodyKind: "json",
      callbackBodyLength: trimmed.length,
      callbackTopLevelKeys: keys ? keys.sort().join(",") : "unparseable",
    };
  }
  const params = new URLSearchParams(trimmed);
  const formKeys = [...params.keys()].sort();
  const resultData = params.get("ResultData");
  const rpHeaderRaw = params.get("RpHeader") ?? params.get("RqHeader");
  let resultDataKind: Scalar = null;
  if (resultData !== null) {
    const rd = resultData.trim();
    if (rd.startsWith("{")) {
      try {
        JSON.parse(rd);
        resultDataKind = "json_object";
      } catch {
        resultDataKind = "json_parse_failed";
      }
    } else {
      resultDataKind = /^[A-Za-z0-9+/]+=*$/.test(rd) ? "base64_like" : "other";
    }
  }
  return {
    callbackBodyKind: "form",
    callbackBodyLength: trimmed.length,
    callbackFormKeys: formKeys.join(","),
    callbackHasResultData: resultData !== null,
    callbackResultDataKind: resultDataKind,
    callbackHasFlatHeaderField: rpHeaderRaw !== null,
  };
}

/**
 * Narrows exactly which stage of `verifyAndUnwrapEcpayEnvelope` rejects a
 * real ECPay callback, by calling the same exported, unmodified helpers
 * (`normalizeEcpayEnvelopeInput`, `decryptEcpayData`) step by step instead of
 * the combined function, which only ever throws one generic error. Records
 * field *names*, booleans, lengths and a clock-skew delta only — never a
 * field value.
 */
export function diagnoseEnvelopeVerification(params: {
  raw: string;
  merchantId: string;
  hashKey: string;
  hashIv: string;
  nowSeconds?: number;
}): Record<string, Scalar> {
  const { raw, merchantId, hashKey, hashIv } = params;
  const nowSeconds = params.nowSeconds ?? Math.floor(Date.now() / 1000);
  const out: Record<string, Scalar> = {};

  let record: Record<string, unknown>;
  try {
    record = normalizeEcpayEnvelopeInput(raw);
  } catch {
    out.diag_normalize_ok = false;
    return out;
  }
  out.diag_normalize_ok = true;
  out.diag_record_keys = Object.keys(record).sort().join(",");

  const merchantIdField = record.MerchantID;
  out.diag_merchantId_field_kind = typeof merchantIdField;
  out.diag_merchantId_matches =
    typeof merchantIdField === "string" &&
    merchantIdField.trim() === merchantId.trim();

  let headerRaw: unknown = record.RpHeader ?? record.RqHeader;
  out.diag_header_field_kind = typeof headerRaw;
  if (typeof headerRaw === "string") {
    try {
      headerRaw = JSON.parse(headerRaw.trim());
      out.diag_header_string_parsed_ok = true;
    } catch {
      out.diag_header_string_parsed_ok = false;
    }
  }
  const headerIsObject =
    !!headerRaw && typeof headerRaw === "object" && !Array.isArray(headerRaw);
  out.diag_header_is_object = headerIsObject;
  if (headerIsObject) {
    const headerRecord = headerRaw as Record<string, unknown>;
    out.diag_timestamp_present = headerRecord.Timestamp !== undefined;
    const timestamp = Number(headerRecord.Timestamp);
    out.diag_timestamp_is_safe_integer = Number.isSafeInteger(timestamp);
    if (Number.isSafeInteger(timestamp)) {
      out.diag_timestamp_skew_seconds = Math.abs(nowSeconds - timestamp);
      out.diag_timestamp_within_window =
        Math.abs(nowSeconds - timestamp) <= 600;
    }
  }

  const transCodeField = record.TransCode;
  out.diag_transCode_field_present = transCodeField !== undefined;
  if (transCodeField !== undefined) {
    out.diag_transCode_is_safe_integer = Number.isSafeInteger(
      Number(transCodeField),
    );
  }

  const cipherText = record.Data ?? record.ResultData;
  out.diag_data_field_kind =
    cipherText === undefined ? "missing" : typeof cipherText;
  if (typeof cipherText === "string") {
    const trimmedCipherText = cipherText.trim();
    out.diag_data_field_length = trimmedCipherText.length;
    out.diag_data_field_base64_like = /^[A-Za-z0-9+/]+={0,2}$/.test(
      trimmedCipherText,
    );
  }
  try {
    const decrypted = decryptEcpayData(cipherText, hashKey, hashIv);
    out.diag_decrypt_ok = true;
    out.diag_decrypted_keys = Object.keys(decrypted).sort().join(",");
  } catch {
    out.diag_decrypt_ok = false;
  }
  return out;
}

/** What the recording fetch sends through; the global `fetch` by default. */
export type StageTransport = (
  url: string,
  init: RequestInit,
) => Promise<Response>;

const CAPTURE_ENDPOINT = "/Merchant/CreatePaymentWithCardID";
const CAPTURE_READBACK_ENDPOINT = "/1.0.0/Cashier/QueryTrade";
const CREDIT_DETAIL_QUERY_ENDPOINT = "/1.0.0/CreditDetail/QueryTrade";

export function createRecordingFetch(params: {
  merchantId: string;
  hashKey: string;
  hashIv: string;
  redactor: Redactor;
  records: EcpayCallRecord[];
  currentStep: () => string;
  transport?: StageTransport;
}): EcpayFetchFn {
  const { merchantId, hashKey, hashIv, redactor, records, currentStep } =
    params;
  const transport: StageTransport =
    params.transport ?? ((url, init) => fetch(url, init));
  return async (url, init) => {
    const started = Date.now();
    const target = new URL(url);
    const record: EcpayCallRecord = {
      step: currentStep(),
      endpoint: target.pathname,
      host: target.host,
      startedAt: new Date(started).toISOString(),
      durationMs: 0,
      httpStatus: null,
      transCode: null,
      transMsg: null,
      rtnCode: null,
      rtnMsg: null,
      responseVerified: false,
      fields: {},
      error: null,
    };
    try {
      const response = await transport(url, init);
      record.httpStatus = response.status;
      const text = await response.text();
      let body: unknown;
      let parsed = false;
      try {
        body = JSON.parse(text);
        parsed = true;
      } catch {
        record.error = "response_not_json";
      }
      const outer = asRecord(body);
      if (outer) {
        const transCode = Number(outer.TransCode);
        record.transCode = Number.isSafeInteger(transCode) ? transCode : null;
        record.transMsg =
          typeof outer.TransMsg === "string"
            ? redactor.text(outer.TransMsg)
            : null;
        try {
          const unwrapped = verifyAndUnwrapEcpayEnvelope({
            envelope: outer,
            merchantId,
            hashKey,
            hashIv,
          });
          record.responseVerified = true;
          const rtnCode = Number(unwrapped.data.RtnCode);
          record.rtnCode = Number.isSafeInteger(rtnCode) ? rtnCode : null;
          record.rtnMsg =
            typeof unwrapped.data.RtnMsg === "string"
              ? redactor.text(unwrapped.data.RtnMsg)
              : null;
          record.fields = maskedResponseFields(unwrapped.data, redactor, {
            includeCaptureAmountFields:
              target.pathname.endsWith(CAPTURE_ENDPOINT) ||
              target.pathname === CAPTURE_READBACK_ENDPOINT,
            includeReadbackStatusSource:
              target.pathname === CAPTURE_READBACK_ENDPOINT,
            includeCreditLifecycleFields:
              target.pathname === CREDIT_DETAIL_QUERY_ENDPOINT,
          });
        } catch {
          record.error = record.error ?? "response_envelope_unverifiable";
        }
      }
      record.durationMs = Date.now() - started;
      records.push(record);
      return {
        ok: response.ok,
        status: response.status,
        async json() {
          if (!parsed) throw new Error("ECPay response was not JSON.");
          return body;
        },
      };
    } catch (err) {
      record.durationMs = Date.now() - started;
      record.error = redactor.text(
        err instanceof Error ? `${err.name}: ${err.message}` : err,
      );
      records.push(record);
      throw err;
    }
  };
}

/** One capture request exactly as the product sent it, identifiers masked. */
export interface CaptureRequestRecord {
  sentAt: string;
  host: string;
  endpoint: string;
  merchantTradeNo_sha12: string | null;
  totalAmount: number | null;
  need3D: number | null;
}

/** A fault the test caused. ECPay answered; the product never saw the answer. */
export interface FaultInjectionRecord {
  injected: true;
  kind: "capture_response_discarded_after_receipt";
  injectedBy: "test_transport";
  endpoint: string;
  host: string;
  requestSentAt: string;
  /** True only once ECPay's complete HTTP response had arrived. */
  requestDelivered: boolean;
  responseReceivedAt: string | null;
  upstreamHttpStatus: number | null;
  upstreamResponseBytes: number | null;
  errorGivenToProduct: string;
}

export interface ScenarioTransport {
  transport: StageTransport;
  captureRequests: CaptureRequestRecord[];
  fault(): FaultInjectionRecord | null;
  /**
   * Trade ECPay authorized, taken from its own response. Used only to void a
   * charge the product does not know about; never written to a receipt.
   */
  authorizedTrade(): { merchantTradeNo: string; tradeNo: string } | null;
}

/**
 * Sits between the recording fetch and the network: notes every capture request
 * and, when asked, throws away the first capture response after receiving it.
 */
export function createScenarioTransport(params: {
  merchantId: string;
  hashKey: string;
  hashIv: string;
  redactor: Redactor;
  discardFirstCaptureResponse: boolean;
  transport?: StageTransport;
}): ScenarioTransport {
  const { merchantId, hashKey, hashIv, redactor } = params;
  const network: StageTransport =
    params.transport ?? ((url, init) => fetch(url, init));
  const captureRequests: CaptureRequestRecord[] = [];
  let fault: FaultInjectionRecord | null = null;
  let authorizedTrade: ReturnType<ScenarioTransport["authorizedTrade"]> = null;

  function describeRequest(target: URL, init: RequestInit) {
    const sent: CaptureRequestRecord = {
      sentAt: new Date().toISOString(),
      host: target.host,
      endpoint: target.pathname,
      merchantTradeNo_sha12: null,
      totalAmount: null,
      need3D: null,
    };
    const data = decryptEcpayData(
      asRecord(JSON.parse(String(init.body)))?.Data,
      hashKey,
      hashIv,
    );
    const { merchantTradeNo } = registerDecryptedSecrets(data, redactor);
    if (merchantTradeNo) sent.merchantTradeNo_sha12 = digest12(merchantTradeNo);
    const amount = Number(asRecord(data.OrderInfo)?.TotalAmount);
    sent.totalAmount = Number.isSafeInteger(amount) ? amount : null;
    const need3D = Number(data.Need3D);
    sent.need3D = Number.isSafeInteger(need3D) ? need3D : null;
    return sent;
  }

  function rememberAuthorizedTrade(body: string): void {
    try {
      const { data } = verifyAndUnwrapEcpayEnvelope({
        envelope: JSON.parse(body),
        merchantId,
        hashKey,
        hashIv,
      });
      const { merchantTradeNo, tradeNo } = registerDecryptedSecrets(
        data,
        redactor,
      );
      if (Number(data.RtnCode) === 1 && merchantTradeNo && tradeNo)
        authorizedTrade = { merchantTradeNo, tradeNo };
    } catch {
      // Not a verified answer, so there is no trade to void.
    }
  }

  return {
    captureRequests,
    fault: () => fault,
    authorizedTrade: () => authorizedTrade,
    async transport(url, init) {
      const target = new URL(url);
      if (!target.pathname.endsWith(CAPTURE_ENDPOINT))
        return network(url, init);
      const sent = describeRequest(target, init);
      captureRequests.push(sent);
      if (!params.discardFirstCaptureResponse || fault) {
        const response = await network(url, init);
        rememberAuthorizedTrade(await response.clone().text());
        return response;
      }

      const timeout = new DOMException(
        "injected_test_fault_capture_response_discarded",
        "TimeoutError",
      );
      const record: FaultInjectionRecord = {
        injected: true,
        kind: "capture_response_discarded_after_receipt",
        injectedBy: "test_transport",
        endpoint: sent.endpoint,
        host: sent.host,
        requestSentAt: sent.sentAt,
        requestDelivered: false,
        responseReceivedAt: null,
        upstreamHttpStatus: null,
        upstreamResponseBytes: null,
        errorGivenToProduct: timeout.name,
      };
      fault = record;
      const response = await network(url, init);
      const body = await response.text();
      record.requestDelivered = true;
      record.responseReceivedAt = new Date().toISOString();
      record.upstreamHttpStatus = response.status;
      record.upstreamResponseBytes = Buffer.byteLength(body, "utf8");
      rememberAuthorizedTrade(body);
      throw timeout;
    },
  };
}

export interface SandboxEvidence {
  schema: typeof EVIDENCE_SCHEMA;
  taskId:
    | "PAX-PSP-SANDBOX-EVIDENCE-20261101"
    | "PAX-PRODUCT-ORDER-ECPAY-STAGE-20261123";
  acceptanceKey:
    | "pax-psp_sandbox_bind_and_charge_evidence"
    | "hosted_same_product_order_stage_binding_capture_and_ledger";
  candidateSha: string;
  runUrl: string | null;
  runId: string | null;
  runAttempt: string | null;
  startedAt: string;
  finishedAt: string | null;
  environment: Record<string, Scalar>;
  callbackDelivery?: Record<string, Scalar>;
  productOrder?: Record<string, Scalar>;
  paymentOutcome?: Record<string, Scalar>;
  productFindings?: ProductFindingRecord[];
  steps: StepRecord[];
  calls: EcpayCallRecord[];
  screenshots: string[];
  refund: Record<string, Scalar>;
  acceptance: Record<string, Scalar>;
}

/** In run order: declined goes last because the provider remembers a refused
 * BindCardID for the rest of the process. */
export const STAGE_SCENARIOS = [
  "timeout",
  "duplicate_callback",
  "declined",
] as const;
export type StageScenario = (typeof STAGE_SCENARIOS)[number];

export function scenarioReceiptFileName(scenario: StageScenario): string {
  return `evidence-${scenario.replaceAll("_", "-")}.json`;
}

export type TimeoutResolution =
  | "unresolved_readback_pending"
  | "resolved_captured_via_readback"
  | "resolved_failed_via_readback";

export interface ScenarioLedgerRecord {
  orderId: string;
  paymentId: string;
  status: string;
  amountMinor: number;
  rowCount: number;
}

export interface ScenarioCleanupRecord {
  cardBinding: "removed" | "never_bound" | "not_removed";
  cardRemovedBy: "product_controller" | "test_direct_call" | null;
  cardRemovedInStep: string | null;
  bindingAuthorizationCancelled: boolean;
  capturedAmount: "returned" | "nothing_captured" | "not_returned";
  capturedAmountReturnedInStep: string | null;
  errors: string[];
}

/**
 * Receipt of one non-success scenario. Section names and value shapes follow
 * `PaymentScenarioReceipt` in sr-live-finance-001/evidence.ts, so the evaluator
 * can read it without any value being derived afterwards.
 *
 * `calls` holds what the product sent, plus the fallback card removal of step 10,
 * which that step marks as `fallbackDirectUnbind`. The test's own calls that
 * shape or undo a scenario (removing the card before a declined capture, voiding
 * a charge the product never found) are kept apart in `testInitiatedCalls`.
 */
export interface StageScenarioReceipt {
  schema: typeof EVIDENCE_SCHEMA;
  taskId: "SR-LIVE-FINANCE-001-DEV-4";
  scenario: StageScenario;
  timeoutResolution: TimeoutResolution | null;
  candidateSha: string;
  runUrl: string | null;
  runId: string | null;
  runAttempt: string | null;
  startedAt: string;
  finishedAt: string | null;
  environment: Record<string, Scalar>;
  capturePolicy: PaymentCapturePolicy;
  callbackDelivery: Record<string, Scalar>;
  productOrder: Record<string, Scalar>;
  paymentOutcome: Record<string, Scalar>;
  dualLedger: {
    chargeRecord: ScenarioLedgerRecord & {
      providerCaptureRef_sha12: string | null;
      idempotencyKey: string | null;
      idempotencyOutcome: string | null;
    };
    billingPayment: ScenarioLedgerRecord & {
      providerPaymentRef_sha12: string | null;
    };
    electronicReceipt: Record<string, Scalar>;
  } | null;
  refund: Record<string, Scalar>;
  decline: Record<string, Scalar> | null;
  faultInjection: FaultInjectionRecord | null;
  duplicateDelivery: Record<string, Scalar> | null;
  captureRequests: CaptureRequestRecord[];
  steps: StepRecord[];
  calls: EcpayCallRecord[];
  testInitiatedCalls: EcpayCallRecord[];
  screenshots: string[];
  productFindings: ProductFindingRecord[];
  cleanup: ScenarioCleanupRecord;
  acceptance: Record<string, Scalar>;
  /** Fields the evaluator reads for this scenario that no source provided. */
  missingFields: string[];
  /** Why the scenario does not count; empty when every check passed. */
  scenarioFailures: string[];
}

const DIGEST12 = /^[0-9a-f]{12}$/;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
/** ECPay 10300066: result still being confirmed, so not a refusal. */
const CAPTURE_PENDING_RTN_CODE = 10300066;

const REQUIRED_FIELDS = [
  "candidateSha",
  "runUrl",
  "runId",
  "runAttempt",
  "environment.runner",
  "productOrder.orderId",
  "productOrder.paymentId",
  "productOrder.paymentMethodId",
  "productOrder.cardLast4",
  "productOrder.currency",
  "productOrder.amountMinor",
  "productOrder.amountTwd",
  "productOrder.captureIdempotencyKey",
  "callbackDelivery.mode",
  "callbackDelivery.fabricatedCallbackUsed",
  "callbackDelivery.verifiedByProductController",
  "callbackDelivery.forwardedControllerHttpStatus",
  "callbackDelivery.diagDecryptOk",
  "callbackDelivery.diagMerchantIdMatches",
  "callbackDelivery.merchantMemberIdMatches",
  "callbackDelivery.replayCount",
  "callbackDelivery.bindingCallbackReplayIdempotent",
  "callbackDelivery.pspTokensRowCountAfterReplay",
  "callbackDelivery.captureReplayZeroExtraPspCalls",
  "paymentOutcome.status",
  "paymentOutcome.merchantTradeNo_sha12",
  "paymentOutcome.attemptCount",
  "paymentOutcome.readbackCount",
  "dualLedger.chargeRecord.status",
  "dualLedger.chargeRecord.amountMinor",
  "dualLedger.chargeRecord.rowCount",
  "dualLedger.chargeRecord.idempotencyKey",
  "dualLedger.chargeRecord.idempotencyOutcome",
  "dualLedger.billingPayment.status",
  "dualLedger.billingPayment.amountMinor",
  "dualLedger.billingPayment.rowCount",
  "dualLedger.electronicReceipt.orderId",
  "dualLedger.electronicReceipt.verified",
] as const;

/** `null` is a recorded answer here, so only an absent field is missing. */
const NULLABLE_FIELDS = [
  "paymentOutcome.errorCode",
  "paymentOutcome.providerCaptureRef_sha12",
  "paymentOutcome.tradeNo_sha12",
  "paymentOutcome.nextOperation",
  "dualLedger.chargeRecord.providerCaptureRef_sha12",
  "dualLedger.billingPayment.providerPaymentRef_sha12",
] as const;

const CAPTURED_FIELDS = [
  "paymentOutcome.providerCaptureRef_sha12",
  "paymentOutcome.tradeNo_sha12",
  "dualLedger.chargeRecord.providerCaptureRef_sha12",
  "dualLedger.billingPayment.providerPaymentRef_sha12",
  "dualLedger.electronicReceipt.receiptHtmlContainsMaskedCard",
  "dualLedger.electronicReceipt.receiptPdfMagicHeader",
] as const;

function readPath(source: unknown, dotted: string): unknown {
  return dotted
    .split(".")
    .reduce<unknown>((node, key) => asRecord(node)?.[key], source);
}

function expectsCapture(receipt: StageScenarioReceipt): boolean {
  return (
    receipt.scenario === "duplicate_callback" ||
    receipt.timeoutResolution === "resolved_captured_via_readback"
  );
}

function callsTo(
  calls: readonly EcpayCallRecord[],
  endpoint: string,
): EcpayCallRecord[] {
  return calls.filter((call) => call.endpoint === endpoint);
}

export interface CaptureResponseAmounts {
  hasPrimaryAmount: boolean;
  values: unknown[];
}

function hasPresentField(
  fields: Record<string, unknown>,
  key: string,
): boolean {
  return (
    Object.hasOwn(fields, key) &&
    fields[key] !== undefined &&
    fields[key] !== null
  );
}

function parseResponseAmountFieldNames(raw: unknown): string[] {
  if (typeof raw !== "string") {
    return [];
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === "none") {
    return [];
  }
  return trimmed
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

function fieldPathLeaf(fieldPath: string): string {
  const dot = fieldPath.lastIndexOf(".");
  return dot === -1 ? fieldPath : fieldPath.slice(dot + 1);
}

/**
 * Extracts verifiable capture response amount values from masked
 * `08_capture_with_card_id` call fields without renaming raw fields:
 * - `totalAmount` is always accepted as a primary amount (legacy contract).
 * - `tradeAmt` is primary only when `responseAmountFieldNames` uniquely maps
 *   `TradeAmt` to `OrderInfo.TradeAmt`.
 * - `amount` is cross-check only (never primary) when
 *   `responseAmountFieldNames` uniquely maps `Amount` to `CardInfo.Amount`.
 */
export function extractCaptureResponseAmounts(
  fields: Record<string, unknown>,
): CaptureResponseAmounts {
  const fieldNames = parseResponseAmountFieldNames(
    fields.responseAmountFieldNames,
  );
  const tradeAmtPaths = fieldNames.filter(
    (name) => fieldPathLeaf(name) === "TradeAmt",
  );
  const amountPaths = fieldNames.filter(
    (name) => fieldPathLeaf(name) === "Amount",
  );
  const hasOrderInfoTradeAmt =
    tradeAmtPaths.length === 1 && tradeAmtPaths[0] === "OrderInfo.TradeAmt";
  const hasUniqueCardInfoAmount =
    amountPaths.length === 1 && amountPaths[0] === "CardInfo.Amount";

  const values: unknown[] = [];
  let hasPrimaryAmount = false;
  if (hasPresentField(fields, "totalAmount")) {
    hasPrimaryAmount = true;
    values.push(fields.totalAmount);
  }
  if (hasOrderInfoTradeAmt && hasPresentField(fields, "tradeAmt")) {
    hasPrimaryAmount = true;
    values.push(fields.tradeAmt);
  }
  if (hasUniqueCardInfoAmount && hasPresentField(fields, "amount")) {
    values.push(fields.amount);
  }
  return { hasPrimaryAmount, values };
}

/** Lists absent evaluator fields. It never fills one in. */
export function findMissingScenarioFields(
  receipt: StageScenarioReceipt,
): string[] {
  const missing = new Set<string>();
  const captured = expectsCapture(receipt);
  for (const field of [
    ...REQUIRED_FIELDS,
    ...(captured ? CAPTURED_FIELDS : []),
  ])
    if ((readPath(receipt, field) ?? null) === null) missing.add(field);
  for (const field of NULLABLE_FIELDS)
    if (readPath(receipt, field) === undefined) missing.add(field);

  const capture = callsTo(receipt.calls, CAPTURE_ENDPOINT)[0];
  if (
    receipt.scenario === "duplicate_callback" &&
    !(
      capture?.fields &&
      extractCaptureResponseAmounts(capture.fields).hasPrimaryAmount
    )
  )
    missing.add("calls.08_capture_with_card_id.totalAmount");
  if (receipt.scenario === "declined") {
    if ((capture?.rtnCode ?? null) === null)
      missing.add("calls.08_capture_with_card_id.rtnCode");
    if ((receipt.paymentOutcome.errorCode ?? null) === null)
      missing.add("paymentOutcome.errorCode");
  }
  if (receipt.scenario === "timeout" && receipt.timeoutResolution === null)
    missing.add("timeoutResolution");
  return [...missing];
}

/**
 * Every reason this receipt does not show its scenario; empty means it does.
 * This is the run's own pass/fail check, not the finance acceptance.
 */
export function evaluateStageScenario(receipt: StageScenarioReceipt): string[] {
  const failures: string[] = [];
  const check = (ok: boolean, code: string) => {
    if (!ok) failures.push(code);
  };
  const { productOrder: order, callbackDelivery: callback } = receipt;
  const { paymentOutcome: outcome, cleanup } = receipt;
  const orderId = String(order.orderId ?? "");
  const captured = expectsCapture(receipt);
  const captureCalls = callsTo(receipt.calls, CAPTURE_ENDPOINT);
  const readbackCalls = callsTo(receipt.calls, CAPTURE_READBACK_ENDPOINT);
  const capture = captureCalls[0];

  check(/^[0-9a-f]{40}$/.test(receipt.candidateSha), "candidate_sha_invalid");
  check(UUID.test(orderId), "order_missing");
  check(
    order.paymentId === `pax-payment:${orderId}` &&
      order.captureIdempotencyKey === `pax:capture:${orderId}`,
    "payment_not_linked_to_order",
  );
  check(
    callback.fabricatedCallbackUsed === false &&
      callback.verifiedByProductController === true &&
      callback.diagDecryptOk === true &&
      callback.merchantMemberIdMatches === true,
    "binding_callback_not_verified",
  );
  check(
    Number(callback.replayCount) >= 1 &&
      callback.bindingCallbackReplayIdempotent === true &&
      callback.pspTokensRowCountAfterReplay === 1,
    "binding_replay_not_idempotent",
  );
  check(
    callback.captureReplayZeroExtraPspCalls === true,
    "capture_replay_not_verified",
  );
  check(
    receipt.captureRequests.length === 1 &&
      captureCalls.length === 1 &&
      outcome.attemptCount === 1,
    "capture_not_sent_exactly_once",
  );
  const sent = receipt.captureRequests[0];
  check(
    sent !== undefined &&
      DIGEST12.test(sent.merchantTradeNo_sha12 ?? "") &&
      sent.merchantTradeNo_sha12 === outcome.merchantTradeNo_sha12 &&
      sent.totalAmount === order.amountTwd,
    "capture_request_does_not_match_order",
  );

  const charge = receipt.dualLedger?.chargeRecord;
  const billing = receipt.dualLedger?.billingPayment;
  check(
    charge?.rowCount === 1 && billing?.rowCount === 1,
    "ledger_row_count_not_one",
  );
  check(
    charge !== undefined &&
      billing !== undefined &&
      charge.orderId === orderId &&
      billing.orderId === orderId &&
      charge.paymentId === order.paymentId &&
      billing.paymentId === order.paymentId &&
      charge.status === billing.status &&
      charge.amountMinor === order.amountMinor &&
      billing.amountMinor === order.amountMinor &&
      charge.providerCaptureRef_sha12 === billing.providerPaymentRef_sha12,
    "ledgers_disagree",
  );

  if (captured) {
    check(
      outcome.status === "completed" &&
        outcome.errorCode === null &&
        outcome.nextOperation === null &&
        charge?.idempotencyOutcome === "completed",
      "capture_not_completed",
    );
    check(
      DIGEST12.test(String(outcome.providerCaptureRef_sha12)) &&
        outcome.providerCaptureRef_sha12 === charge?.providerCaptureRef_sha12,
      "capture_reference_missing",
    );
    check(
      receipt.dualLedger?.electronicReceipt.verified === true,
      "electronic_receipt_not_verified",
    );
  } else {
    check(
      outcome.providerCaptureRef_sha12 === null &&
        charge?.providerCaptureRef_sha12 === null &&
        billing?.providerPaymentRef_sha12 === null,
      "uncaptured_payment_has_capture_reference",
    );
  }

  if (receipt.scenario === "declined") {
    check(
      capture?.httpStatus === 200 &&
        capture.responseVerified &&
        capture.error === null &&
        capture.rtnCode !== null &&
        capture.rtnCode !== 1 &&
        capture.rtnCode !== CAPTURE_PENDING_RTN_CODE,
      "decline_is_not_a_verified_provider_refusal",
    );
    check(
      outcome.status === "failed" &&
        ["invalid_method", "card_declined"].includes(
          String(outcome.errorCode),
        ) &&
        outcome.errorCode === receipt.decline?.ledgerErrorCode,
      "decline_error_code_unexpected",
    );
    check(
      charge?.status === "manual_recovery" &&
        charge.idempotencyOutcome === "failed" &&
        outcome.nextOperation === null &&
        outcome.readbackCount === 0 &&
        readbackCalls.length === 0,
      "decline_ledger_state_unexpected",
    );
    check(
      receipt.decline?.isIssuerDecline === false &&
        receipt.decline.cardRemovalConfirmed === true,
      "decline_cause_not_recorded",
    );
  }

  if (receipt.scenario === "timeout") {
    const fault = receipt.faultInjection;
    check(
      fault?.injected === true &&
        fault.requestDelivered &&
        fault.upstreamHttpStatus === 200,
      "timeout_request_not_delivered",
    );
    check(
      capture !== undefined &&
        capture.httpStatus === null &&
        !capture.responseVerified &&
        capture.rtnCode === null &&
        capture.error !== null,
      "timeout_capture_recorded_as_answered",
    );
    check(
      receipt.timeoutResolution === "resolved_captured_via_readback",
      `timeout_not_captured_via_readback:${receipt.timeoutResolution ?? "none"}`,
    );
    const lastReadback = readbackCalls.at(-1);
    check(
      readbackCalls.length >= 1 &&
        readbackCalls.length === outcome.readbackCount &&
        lastReadback?.responseVerified === true &&
        lastReadback.fields.merchantTradeNo_sha12 ===
          outcome.merchantTradeNo_sha12 &&
        lastReadback.fields.tradeNo_sha12 === outcome.tradeNo_sha12,
      "timeout_result_not_from_readback",
    );
  } else {
    check(receipt.faultInjection === null, "unexpected_fault_injection");
  }

  if (receipt.scenario === "duplicate_callback") {
    const duplicate = receipt.duplicateDelivery;
    check(
      Number(duplicate?.orderResultReplays) >= 2 &&
        Number(duplicate?.callbackReplays) >= 2 &&
        DIGEST12.test(String(duplicate?.signedBody_sha12)) &&
        duplicate?.sameSignedBody === true,
      "duplicate_callback_not_delivered_twice",
    );
    check(
      Number(duplicate?.tripCompletedEventReplays) >= 1,
      "trip_completion_not_replayed",
    );
    check(
      duplicate?.extraEcpayCalls === 0 &&
        duplicate.databaseRowsUnchanged === true &&
        duplicate.boundCardRowCount === 1,
      "duplicate_callback_changed_state",
    );
  }

  check(
    cleanup.cardBinding === "removed",
    `cleanup_card_binding_${cleanup.cardBinding}`,
  );
  check(
    cleanup.bindingAuthorizationCancelled,
    "cleanup_binding_authorization_not_cancelled",
  );
  check(
    !captured || cleanup.cardRemovedBy === "product_controller",
    "cleanup_card_not_removed_by_product",
  );
  check(
    cleanup.capturedAmount === "returned" ||
      (!captured && cleanup.capturedAmount === "nothing_captured"),
    `cleanup_captured_amount_${cleanup.capturedAmount}`,
  );
  for (const error of cleanup.errors) failures.push(`cleanup_error:${error}`);

  for (const step of receipt.steps) {
    const refusalAsked =
      step.name === "08_capture_with_card_id" &&
      receipt.scenario === "declined";
    if (step.status === "failed" && !refusalAsked)
      failures.push(`step_failed:${step.name}`);
  }
  return failures;
}

/**
 * Checks that the receipts of one run are separate payments on one candidate.
 * `receipts` maps a file name to its parsed content, `null` when unreadable.
 */
export function crossCheckStageReceipts(
  receipts: Readonly<Record<string, unknown>>,
  expected: { candidateSha: string; runId: string | null },
): string[] {
  const failures: string[] = [];
  const seen = new Map<string, string>();
  for (const [file, value] of Object.entries(receipts)) {
    const receipt = asRecord(value);
    if (!receipt || receipt.schema !== EVIDENCE_SCHEMA) {
      failures.push(`receipt_missing_or_withheld:${file}`);
      continue;
    }
    if (receipt.candidateSha !== expected.candidateSha)
      failures.push(`candidate_sha_differs:${file}`);
    if (receipt.runId !== expected.runId)
      failures.push(`run_id_differs:${file}`);
    for (const field of [
      "productOrder.orderId",
      "productOrder.paymentId",
      "productOrder.paymentMethodId",
      "environment.passengerId",
    ]) {
      const id = stringField(readPath(receipt, field));
      if (id === null) {
        failures.push(`${field}_missing:${file}`);
        continue;
      }
      const other = seen.get(`${field}=${id}`);
      if (other) failures.push(`${field}_shared:${other},${file}`);
      seen.set(`${field}=${id}`, file);
    }
  }
  return failures;
}

/** Returns false when the leak scan withheld the content. */
export function writeJsonArtifact(
  redactor: Redactor,
  fileName: string,
  value: unknown,
  directory: string = EVIDENCE_DIR,
): boolean {
  mkdirSync(directory, { recursive: true });
  let serialized = `${JSON.stringify(value, null, 2)}\n`;
  const leak = redactor.findLeak(serialized);
  if (leak) {
    // Fail closed: never persist an artifact that would carry a secret/PAN.
    serialized = `${JSON.stringify({ error: "artifact_withheld_leak_detected", kind: leak })}\n`;
  }
  writeFileSync(path.join(directory, fileName), serialized, "utf8");
  return leak === null;
}

function cell(value: Scalar | undefined): string {
  if (value === undefined || value === null) return "—";
  return String(value).replace(/\|/g, "\\|");
}

function stepTable(steps: readonly StepRecord[]): string[] {
  const lines = [
    "| step | status | finished | outcome | error |",
    "| --- | --- | --- | --- | --- |",
  ];
  for (const step of steps) {
    const outcome = Object.entries(step.outcome)
      .map(([key, value]) => `${key}=${cell(value)}`)
      .join("<br>");
    lines.push(
      `| ${step.name} | ${step.status} | ${cell(step.finishedAt)} | ${outcome || "—"} | ${cell(step.error)} |`,
    );
  }
  return lines;
}

function callTable(calls: readonly EcpayCallRecord[]): string[] {
  const lines = [
    "| time | step | endpoint | HTTP | TransCode | RtnCode | RtnMsg | masked fields |",
    "| --- | --- | --- | --- | --- | --- | --- | --- |",
  ];
  for (const call of calls) {
    const fields = Object.entries(call.fields)
      .map(([key, value]) => `${key}=${cell(value)}`)
      .join("<br>");
    lines.push(
      `| ${call.startedAt} | ${call.step} | \`${call.host}${call.endpoint}\` | ${cell(call.httpStatus)} | ${cell(call.transCode)} | ${cell(call.rtnCode)} | ${cell(call.rtnMsg ?? call.error)} | ${fields || "—"} |`,
    );
  }
  return lines;
}

export function renderScenarioSummaryMarkdown(
  receipt: StageScenarioReceipt,
): string {
  const lines = [
    `# ${receipt.taskId} — ECPay Stage scenario \`${receipt.scenario}\``,
    "",
    `- candidate SHA: \`${receipt.candidateSha}\``,
    `- run: ${receipt.runUrl ?? "(local)"}`,
    `- started: ${receipt.startedAt} / finished: ${receipt.finishedAt ?? "—"}`,
    `- scenario checks passed: **${receipt.scenarioFailures.length === 0}**`,
    `- failures: ${receipt.scenarioFailures.join(", ") || "none"}`,
    `- missing evaluator fields: ${receipt.missingFields.join(", ") || "none"}`,
  ];
  if (receipt.timeoutResolution)
    lines.push(`- timeout resolution: ${receipt.timeoutResolution}`);
  const sections: Array<[string, object | null | undefined]> = [
    ["Decline", receipt.decline],
    ["Injected fault (caused by the test)", receipt.faultInjection],
    ["Duplicate delivery", receipt.duplicateDelivery],
    ["Callback delivery", receipt.callbackDelivery],
    ["Product order", receipt.productOrder],
    ["Payment outcome", receipt.paymentOutcome],
    ["Charge record", receipt.dualLedger?.chargeRecord],
    ["Billing payment", receipt.dualLedger?.billingPayment],
    ["Electronic receipt", receipt.dualLedger?.electronicReceipt],
    ["Refund", receipt.refund],
    ["Cleanup", receipt.cleanup],
  ];
  for (const [title, section] of sections) {
    if (!section) continue;
    lines.push("", `## ${title}`, "");
    for (const [key, value] of Object.entries(section))
      lines.push(
        `- ${key}: ${cell(Array.isArray(value) ? value.join(", ") : value)}`,
      );
  }
  lines.push("", "## Steps", "", ...stepTable(receipt.steps));
  lines.push("", "## ECPay calls", "");
  lines.push(...callTable(receipt.calls));
  if (receipt.testInitiatedCalls.length > 0) {
    lines.push("", "## ECPay calls the test made to set up or undo", "");
    lines.push(...callTable(receipt.testInitiatedCalls));
  }
  return `${lines.join("\n")}\n`;
}

export function renderSummaryMarkdown(evidence: SandboxEvidence): string {
  const lines: string[] = [];
  lines.push(`# ${evidence.taskId} — ECPay Stage product-order evidence`);
  lines.push("");
  lines.push(`- candidate SHA: \`${evidence.candidateSha}\``);
  lines.push(`- run: ${evidence.runUrl ?? "(local)"}`);
  lines.push(
    `- started: ${evidence.startedAt} / finished: ${evidence.finishedAt ?? "—"}`,
  );
  lines.push(
    `- acceptance satisfied: **${cell(evidence.acceptance.satisfied)}**`,
  );
  lines.push(
    `- hosted_same_product_order_stage_binding_capture_and_ledger: **${cell(evidence.acceptance.hosted_same_product_order_stage_binding_capture_and_ledger)}**`,
  );
  lines.push("");
  lines.push("## Steps");
  lines.push("");
  lines.push(...stepTable(evidence.steps));
  if (evidence.callbackDelivery) {
    lines.push("");
    lines.push("## Callback Delivery Provenance");
    lines.push("");
    for (const [key, value] of Object.entries(evidence.callbackDelivery))
      lines.push(`- ${key}: ${cell(value)}`);
  }
  if (evidence.productOrder) {
    lines.push("");
    lines.push("## Same Product Order, Receipt & Dual Payment Ledger");
    lines.push("");
    for (const [key, value] of Object.entries(evidence.productOrder))
      lines.push(`- ${key}: ${cell(value)}`);
  }
  if (evidence.paymentOutcome) {
    lines.push("");
    lines.push("## Payment Outcome");
    lines.push("");
    for (const [key, value] of Object.entries(evidence.paymentOutcome))
      lines.push(`- ${key}: ${cell(value)}`);
  }
  lines.push("");
  lines.push("## ECPay calls (via merged EcpayPaymentProvider)");
  lines.push("");
  lines.push(...callTable(evidence.calls));
  lines.push("");
  lines.push("## Refund (per PAX-PSP-ADAPTER-20261009 refund rule)");
  lines.push("");
  for (const [key, value] of Object.entries(evidence.refund))
    lines.push(`- ${key}: ${cell(value)}`);
  if (evidence.productFindings && evidence.productFindings.length > 0) {
    lines.push("");
    lines.push("## Product-Side Findings (Reported to Maintenance Line)");
    lines.push("");
    for (const finding of evidence.productFindings) {
      lines.push(
        `- **${finding.id}** (\`${finding.component}\`): ${finding.symptom} — Normal use case: ${finding.normalUseCase}. Root cause: ${finding.rootCause}. Recommended fix scope: \`${finding.recommendedFixScope}\`.`,
      );
    }
  }
  lines.push("");
  lines.push("## Acceptance");
  lines.push("");
  for (const [key, value] of Object.entries(evidence.acceptance))
    lines.push(`- ${key}: ${cell(value)}`);
  lines.push("");
  return `${lines.join("\n")}\n`;
}

export function writeEvidence(
  redactor: Redactor,
  evidence: SandboxEvidence,
): void {
  writeJsonArtifact(redactor, "evidence.json", evidence);
  let summary = renderSummaryMarkdown(evidence);
  if (redactor.findLeak(summary)) {
    summary = "# Evidence summary withheld: leak detected by final scan.\n";
  }
  writeFileSync(path.join(EVIDENCE_DIR, "summary.md"), summary, "utf8");
}

/**
 * Evaluates and writes one scenario receipt. Returns the failures, including a
 * withheld file, so the caller can fail its test after the file is on disk.
 */
export function writeScenarioReceipt(
  redactor: Redactor,
  receipt: StageScenarioReceipt,
  flowError: string | null,
  directory: string = EVIDENCE_DIR,
): string[] {
  receipt.missingFields = findMissingScenarioFields(receipt);
  receipt.scenarioFailures = [
    ...(flowError === null ? [] : [`flow_error:${redactor.text(flowError)}`]),
    ...evaluateStageScenario(receipt),
  ];
  receipt.acceptance.scenario_checks_passed =
    receipt.scenarioFailures.length === 0;
  const fileName = scenarioReceiptFileName(receipt.scenario);
  const written = writeJsonArtifact(redactor, fileName, receipt, directory);
  let summary = renderScenarioSummaryMarkdown(receipt);
  if (!written || redactor.findLeak(summary))
    summary = `# Scenario ${receipt.scenario} summary withheld: leak detected by final scan.\n`;
  writeFileSync(
    path.join(
      directory,
      fileName.replace(/^evidence-(.*)\.json$/, "summary-$1.md"),
    ),
    summary,
    "utf8",
  );
  return written
    ? receipt.scenarioFailures
    : [...receipt.scenarioFailures, "receipt_withheld_leak_detected"];
}
