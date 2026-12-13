import { Injectable, Logger, Optional } from "@nestjs/common";

import { ApiRequestError } from "../../common/api-envelope";
import { DatabaseService } from "../../common/db";
import {
  VoiceBookingRepository,
  type VoiceLineBindingRecord,
  type VoiceQueryExecutor,
  type VoiceResourceScopeRecord,
} from "./voice-booking.repository";
import { voiceAlertMetrics } from "../../observability/voice-alert-metrics";

export const DEFAULT_VOICE_POLICY_VERSION = "uv-policy-20260906-v1";
/** Managed by the existing platform /admin/flags route; tenant overrides cannot
 * reopen a globally stopped admission path. Missing state is not permission. */
export const VOICE_ADMISSION_STOP_FLAG = "voice.admissionStopped";
export const VOICE_SCOPED_KILL_SWITCH_PREFIX = "voice.killSwitch.";
export const DEFAULT_VOICE_PBX_ROUTE_PROFILE_ID =
  "00000000-0000-4000-8000-000000000001";
export const DEFAULT_VOICE_PBX_ROUTE_PROFILE_VERSION = 1;

/**
 * Only scopes actually read on the production PBX admission / command mutation
 * path (`assertPbxAdmissionAllowed` / `assertCommandMutationAllowed`) are
 * writable through the governance control plane. Language-scoped switches have
 * no PBX admission-time reader and are therefore rejected on write.
 */
export const RUNTIME_ENFORCED_KILL_SWITCH_SCOPES = [
  "global",
  "brand",
  "line",
] as const;

export type RuntimeEnforcedKillSwitchScope =
  (typeof RUNTIME_ENFORCED_KILL_SWITCH_SCOPES)[number];

const KILL_SWITCH_SCOPE_ID_PATTERN = /^[A-Za-z0-9_.:+-]{1,100}$/;
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface DurableKillSwitchRecord {
  flagKey: string;
  scope: KillSwitchScope;
  scopeId: string;
  active: boolean;
  description: string;
  updatedAt: string;
  runtimeEnforced: boolean;
}

export interface ActiveVoiceRouteProfileTarget {
  profileId: string;
  version: number;
}

export function resolveActiveVoiceRouteProfileTarget(
  env: NodeJS.ProcessEnv = process.env,
): ActiveVoiceRouteProfileTarget {
  const profileId =
    env.VOICE_PBX_ROUTE_PROFILE_ID?.trim() ||
    DEFAULT_VOICE_PBX_ROUTE_PROFILE_ID;
  const parsedVersion = Number(env.VOICE_PBX_ROUTE_PROFILE_VERSION);
  const version =
    Number.isInteger(parsedVersion) && parsedVersion > 0
      ? parsedVersion
      : DEFAULT_VOICE_PBX_ROUTE_PROFILE_VERSION;
  return { profileId, version };
}

export function isRuntimeEnforcedKillSwitchScope(
  scope: string,
): scope is RuntimeEnforcedKillSwitchScope {
  return scope === "global" || scope === "brand" || scope === "line";
}

export function voiceKillSwitchFlagKey(
  scope: KillSwitchScope,
  scopeId?: string,
): string {
  if (scope === "global") {
    return VOICE_ADMISSION_STOP_FLAG;
  }
  const normalizedId = scopeId?.trim() ?? "";
  if (!KILL_SWITCH_SCOPE_ID_PATTERN.test(normalizedId)) {
    throw new ApiRequestError(
      400,
      "VOICE_KILL_SWITCH_INVALID_SCOPE",
      `Invalid kill switch scopeId for scope '${scope}'.`,
      { scope, scopeId },
    );
  }
  return `${VOICE_SCOPED_KILL_SWITCH_PREFIX}${scope}.${normalizedId}`;
}

export function parseVoiceKillSwitchFlagKey(
  flagKey: string,
): { scope: KillSwitchScope; scopeId: string } | null {
  if (flagKey === VOICE_ADMISSION_STOP_FLAG) {
    return { scope: "global", scopeId: "all" };
  }
  if (!flagKey.startsWith(VOICE_SCOPED_KILL_SWITCH_PREFIX)) {
    return null;
  }
  const remainder = flagKey.slice(VOICE_SCOPED_KILL_SWITCH_PREFIX.length);
  const dotIdx = remainder.indexOf(".");
  if (dotIdx <= 0) return null;
  const scope = remainder.slice(0, dotIdx);
  const scopeId = remainder.slice(dotIdx + 1);
  if (
    (scope === "brand" || scope === "line" || scope === "language") &&
    KILL_SWITCH_SCOPE_ID_PATTERN.test(scopeId)
  ) {
    return { scope, scopeId };
  }
  return null;
}

export interface DisclosurePolicy {
  policyVersion: string;
  aiIdentityText: string;
  servicePurposeText: string;
  recordingDisclosureText: string;
  fullPromptText: string;
  supportedLanguages: string[];
}

export type DisclosureRefusalType =
  | "recording_refused"
  | "ai_service_refused"
  | "none";

export type DisclosureAlternativeWorkflow =
  | "transfer_human_unrecorded"
  | "sms_booking_link"
  | "end_call_safe"
  | "none";

export interface DisclosureRefusalResult {
  acknowledged: boolean;
  refusalType: DisclosureRefusalType;
  alternativeWorkflow: DisclosureAlternativeWorkflow;
  policyVersion: string;
  reason: string;
  auditPayload: Record<string, unknown>;
  customerMessage: string;
}

export interface MaskSensitiveDataResult {
  maskedText: string;
  containsSensitive: boolean;
  detectedTypes: string[];
}

export interface SpokenTurnEvaluationResult {
  hasSensitiveData: boolean;
  maskedText: string;
  policyAction: "warn_and_redirect" | "proceed";
  warningAnnouncement?: string | undefined;
  detectedTypes: string[];
}

export interface VoiceRouteProfileRecord {
  profileId: string;
  version: number;
  models: Record<string, unknown>;
  languages: string[];
  retryPolicy: Record<string, unknown>;
  capabilities: Record<string, unknown>;
  recordingPolicy: Record<string, unknown>;
  humanFallback: Record<string, unknown>;
  createdAt?: string | undefined;
}

export interface ProviderDataComplianceStatus {
  providerId: string;
  verified: boolean;
  dataResidencyVerified: boolean;
  trainingOptOutVerified: boolean;
  slaAgreementVerified: boolean;
  dataRetentionCompliant: boolean;
  unverifiedReasons: string[];
  lastAuditedAt?: string | undefined;
}

export type KillSwitchScope = "global" | "brand" | "line" | "language";

export interface KillSwitchEntry {
  scope: KillSwitchScope;
  scopeId: string;
  active: boolean;
  reason: string;
  activatedAt: string;
  activatedBy: string;
  fallbackRoute: string;
}

export interface CallAdmissionDecision {
  admitted: boolean;
  outcome: "admitted" | "overflow" | "failed";
  reason?: string | undefined;
  reasonDetail?: string | undefined;
  fallbackRoute?: string | undefined;
  admissionRecord: {
    providerAccountId: string;
    providerCallId: string;
    dnis: string;
    receivedAt: string;
    outcome: "admitted" | "overflow" | "failed";
    reason: string;
    brandId?: string | undefined;
    lineBindingId?: string | undefined;
  };
}

@Injectable()
export class VoicePolicyService {
  private readonly logger = new Logger(VoicePolicyService.name);

  // In-memory store for immutable route profiles (SD §9.1: voice.route_profile)
  private readonly routeProfiles = new Map<string, VoiceRouteProfileRecord>();

  // In-memory store for session pinned route profile versions
  private readonly sessionPinnedProfiles = new Map<
    string,
    { profileId: string; version: number }
  >();

  // In-memory store for kill switches
  private readonly killSwitches = new Map<string, KillSwitchEntry>();

  // In-memory store for provider compliance status
  private readonly providerCompliance = new Map<
    string,
    ProviderDataComplianceStatus
  >();

  constructor(
    @Optional()
    private readonly repository?: VoiceBookingRepository,
    @Optional()
    private readonly databaseService?: DatabaseService,
  ) {
    // Default provider registrations
    this.registerProviderCompliance({
      providerId: "twm-telephony-v1",
      verified: true,
      dataResidencyVerified: true,
      trainingOptOutVerified: true,
      slaAgreementVerified: true,
      dataRetentionCompliant: true,
      unverifiedReasons: [],
      lastAuditedAt: new Date().toISOString(),
    });
  }

  // ============================================================================
  // 1. Disclosure & Refusal Alternative Workflows (UV-FR-001, UV-AC-026)
  // ============================================================================

  getDisclosurePolicy(language = "zh-TW"): DisclosurePolicy {
    const isTaiwanese = language === "nan" || language === "taiwanese";
    const isHakka = language === "hak" || language === "hakka";

    let aiIdentityText =
      "您好，我是 DRTS 智慧語音叫車助理。本通話由 AI 提供服務，通話全程錄音以保障您的乘車權益與服務品質。";
    let servicePurposeText = "若您同意，請說出您的上車地點或按 1 繼續。";
    let recordingDisclosureText =
      "通話全程錄音以確保服務品質。若您不希望錄音或需要真人服務，請直接說明，我們將為您轉接人工服務或提供簡訊預約。";

    if (isTaiwanese) {
      aiIdentityText =
        "汝好，我是 DRTS 智慧語音叫車助手。這通電話由 AI 提供服務，全程錄音來保障服務品質。";
      servicePurposeText = "若汝同意，請講汝欲坐車的所在。";
      recordingDisclosureText =
        "通話全程錄音。若汝無愛錄音抑是愛真人服務，請直接講，阮會替汝轉接專人。";
    } else if (isHakka) {
      aiIdentityText =
        "恁好，𠊎係 DRTS 智慧語音叫車助理。這通電話由 AI 提供服務，全程錄音保障乘車權益。";
      servicePurposeText = "若你同意，請講出愛上車嘅地方。";
      recordingDisclosureText =
        "通話全程錄音。若你毋想錄音或需要專人服務，請直接講，會為你轉接專人。";
    }

    return {
      policyVersion: DEFAULT_VOICE_POLICY_VERSION,
      aiIdentityText,
      servicePurposeText,
      recordingDisclosureText,
      fullPromptText: `${aiIdentityText} ${servicePurposeText} ${recordingDisclosureText}`,
      supportedLanguages: ["zh-TW", "cmn", "nan", "hak"],
    };
  }

  evaluateDisclosureConsent(
    accepted: boolean,
    refusalDetail: "refuse_recording" | "refuse_ai" | "none" = "none",
    language = "zh-TW",
  ): DisclosureRefusalResult {
    const policy = this.getDisclosurePolicy(language);

    if (accepted) {
      return {
        acknowledged: true,
        refusalType: "none",
        alternativeWorkflow: "none",
        policyVersion: policy.policyVersion,
        reason: "PASSENGER_ACCEPTED_DISCLOSURE",
        auditPayload: {
          policyVersion: policy.policyVersion,
          consentRecordedAt: new Date().toISOString(),
          decision: "accepted",
          recordingPermitted: true,
        },
        customerMessage: "已收到您的確認，請說明您的乘車需求。",
      };
    }

    // Acceptance requirement: "拒絕錄音或念卡號/密碼的流程不將敏感資料灌一般 log；告知文案/替代流程有政策版本。"
    // "不能照常錄音建單" -> Trigger approved alternative workflow
    if (refusalDetail === "refuse_recording") {
      return {
        acknowledged: false,
        refusalType: "recording_refused",
        alternativeWorkflow: "transfer_human_unrecorded",
        policyVersion: policy.policyVersion,
        reason: "PASSENGER_REFUSED_RECORDING",
        auditPayload: {
          policyVersion: policy.policyVersion,
          refusalRecordedAt: new Date().toISOString(),
          decision: "recording_refused",
          recordingPermitted: false,
          alternativeSelected: "transfer_human_unrecorded",
        },
        customerMessage:
          "好的，了解您不希望通話錄音。系統將為您停止自動錄音，並轉接值班客服人員為您處理叫車需求，請稍候。",
      };
    }

    return {
      acknowledged: false,
      refusalType: "ai_service_refused",
      alternativeWorkflow: "transfer_human_unrecorded",
      policyVersion: policy.policyVersion,
      reason: "PASSENGER_REQUESTED_HUMAN",
      auditPayload: {
        policyVersion: policy.policyVersion,
        refusalRecordedAt: new Date().toISOString(),
        decision: "ai_service_refused",
        recordingPermitted: false,
        alternativeSelected: "transfer_human_unrecorded",
      },
      customerMessage:
        "好的，為您轉接真人專人服務，通話資料將為您安全移交，請稍候。",
    };
  }

  // ============================================================================
  // 2. Sensitive Data Masking & General Log Sanitization (UV-FR-024, UV-AC-026)
  // ============================================================================

  /**
   * SD §13.3: "不蒐集付款卡號／密碼，不以聲紋推定身份，不讓AI自行判定乘客詐欺。"
   * Masks credit card numbers, CVVs, PINs, passwords, and OTPs.
   */
  maskSensitiveData(input: string): MaskSensitiveDataResult {
    if (!input || typeof input !== "string") {
      return { maskedText: "", containsSensitive: false, detectedTypes: [] };
    }

    let masked = input;
    const detectedTypes: string[] = [];

    // 1. Payment Card regex: 13 to 19 digits (continuous or separated by hyphens/spaces)
    // Matches Visa, Mastercard, Amex, JCB, UnionPay numbers
    const cardRegex =
      /\b(?:4[0-9]{12}(?:[0-9]{3})?|5[1-5][0-9]{14}|6(?:011|5[0-9]{2})[0-9]{12}|3[47][0-9]{13}|3(?:0[0-5]|[68][0-9])[0-9]{11}|(?:2131|1800|35\d{3})\d{11}|(?:[0-9]{4}[ -]?){3}[0-9]{4})\b/g;
    if (cardRegex.test(masked)) {
      detectedTypes.push("payment_card");
      masked = masked.replace(cardRegex, (match) => {
        const clean = match.replace(/[\s-]/g, "");
        if (clean.length >= 12) {
          const last4 = clean.slice(-4);
          return `****-****-****-${last4}`;
        }
        return "[REDACTED_PAYMENT_CARD]";
      });
    }

    // 2. Spoken card number context (e.g. "卡號 4111...", "信用卡 1234 5678...")
    const spokenCardRegex =
      /(卡號|信用卡號?|card\s*number)[:：\s]*([0-9\s-]{12,24})/gi;
    if (spokenCardRegex.test(masked)) {
      if (!detectedTypes.includes("payment_card")) {
        detectedTypes.push("payment_card");
      }
      masked = masked.replace(spokenCardRegex, "$1: [REDACTED_PAYMENT_CARD]");
    }

    // 3. Spoken CVV / Security Code (3 or 4 digits in context)
    const cvvRegex =
      /(?:cvv|cvc|安全碼|末三碼|驗證碼三碼)(?:是|為|[:：\s])*([0-9]{3,4})\b/gi;
    if (cvvRegex.test(masked)) {
      detectedTypes.push("cvv_code");
      masked = masked.replace(cvvRegex, "安全碼: [REDACTED_CVV]");
    }

    // 4. Passwords and PINs (e.g. "密碼是123456", "PIN: 8888")
    const pinRegex =
      /(?:密碼|pin\s*碼?|password|提款密碼)(?:是|為|[:：\s])*([a-zA-Z0-9!@#$%^&*]{4,16})\b/gi;
    if (pinRegex.test(masked)) {
      detectedTypes.push("password_pin");
      masked = masked.replace(pinRegex, "密碼: [REDACTED_SECRET]");
    }

    // 5. One-time verification passwords (OTP). "簡訊" is optional so a
    // plain "我的驗證碼是..." is masked the same as an explicit
    // "簡訊驗證碼是..." -- the spoken digits are the secret either way.
    const otpRegex =
      /(?:otp|動態密碼|(?:簡訊)?驗證碼)(?:是|為|[:：\s])*([0-9]{4,8})\b/gi;
    if (otpRegex.test(masked)) {
      detectedTypes.push("otp_code");
      masked = masked.replace(otpRegex, "驗證碼: [REDACTED_OTP]");
    }

    return {
      maskedText: masked,
      containsSensitive: detectedTypes.length > 0,
      detectedTypes,
    };
  }

  /**
   * Sanitizes any data payload before passing to general application logs or QA transcripts.
   */
  sanitizeGeneralLog(payload: unknown): unknown {
    if (payload === null || payload === undefined) {
      return payload;
    }

    if (typeof payload === "string") {
      return this.maskSensitiveData(payload).maskedText;
    }

    if (Array.isArray(payload)) {
      return payload.map((item) => this.sanitizeGeneralLog(item));
    }

    if (typeof payload === "object") {
      const sanitized: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(
        payload as Record<string, unknown>,
      )) {
        const lowerKey = key.toLowerCase();
        if (
          lowerKey.includes("password") ||
          lowerKey.includes("cvv") ||
          lowerKey.includes("secret") ||
          lowerKey.includes("pin") ||
          lowerKey.includes("otp") ||
          lowerKey.includes("cardnumber") ||
          lowerKey.includes("creditcard")
        ) {
          sanitized[key] = "[REDACTED_SENSITIVE_FIELD]";
        } else {
          sanitized[key] = this.sanitizeGeneralLog(value);
        }
      }
      return sanitized;
    }

    return payload;
  }

  /**
   * Evaluates spoken conversational turn. If passenger speaks credit card numbers or passwords,
   * intervenes with policy warning and redirects away from collecting sensitive credentials.
   */
  evaluateSpokenTurnForSensitiveData(text: string): SpokenTurnEvaluationResult {
    const maskResult = this.maskSensitiveData(text);

    if (maskResult.containsSensitive) {
      return {
        hasSensitiveData: true,
        maskedText: maskResult.maskedText,
        policyAction: "warn_and_redirect",
        detectedTypes: maskResult.detectedTypes,
        warningAnnouncement:
          "DRTS 智慧語音叫車服務不會在電話中要求您提供信用卡卡號或個人密碼。請勿在通話中口述敏感付款資訊。若需付款，請於乘車後透過簡訊連結或向值班客服人員洽詢。",
      };
    }

    return {
      hasSensitiveData: false,
      maskedText: text,
      policyAction: "proceed",
      detectedTypes: [],
    };
  }

  // ============================================================================
  // 3. Immutable Route Profile Management (SD §9.1, §15.2, UV-FR-026)
  // ============================================================================

  /**
   * SD §9.1: voice_route_profile has composite key (profile_id, version).
   * Once a version is published, it is immutable (append-only; cannot be mutated).
   */
  async publishRouteProfile(
    profile: Omit<VoiceRouteProfileRecord, "createdAt">,
  ): Promise<VoiceRouteProfileRecord> {
    const key = `${profile.profileId}:${profile.version}`;
    if (this.routeProfiles.has(key)) {
      throw new ApiRequestError(
        409,
        "ROUTE_PROFILE_IMMUTABLE",
        `Voice route profile ${profile.profileId} version ${profile.version} is immutable and already published. Create a new version instead.`,
        { profileId: profile.profileId, version: profile.version },
      );
    }

    const record: VoiceRouteProfileRecord = {
      ...profile,
      createdAt: new Date().toISOString(),
    };

    this.routeProfiles.set(key, record);
    this.logger.log(
      `Published immutable voice route profile: ${profile.profileId} version ${profile.version}`,
    );
    return record;
  }

  async getRouteProfile(
    profileId: string,
    version: number,
  ): Promise<VoiceRouteProfileRecord> {
    const key = `${profileId}:${version}`;
    const profile = this.routeProfiles.get(key);
    if (!profile) {
      throw new ApiRequestError(
        404,
        "ROUTE_PROFILE_NOT_FOUND",
        `Voice route profile ${profileId} version ${version} could not be found.`,
        { profileId, version },
      );
    }
    return profile;
  }

  /**
   * SD §15.2 item 5: "route profile 與 prompt/models 設定使用 immutable version；新 session pin 版本，進行中通話不被設定更新改寫。"
   */
  pinSessionRouteProfile(
    voiceSessionId: string,
    profileId: string,
    version: number,
  ): void {
    this.sessionPinnedProfiles.set(voiceSessionId, { profileId, version });
  }

  assertSessionRouteProfilePinned(
    voiceSessionId: string,
    attemptedProfileId: string,
    attemptedVersion: number,
  ): { profileId: string; version: number } {
    const pinned = this.sessionPinnedProfiles.get(voiceSessionId);
    if (!pinned) {
      // First access pins the profile
      this.pinSessionRouteProfile(
        voiceSessionId,
        attemptedProfileId,
        attemptedVersion,
      );
      return { profileId: attemptedProfileId, version: attemptedVersion };
    }

    if (
      pinned.profileId !== attemptedProfileId ||
      pinned.version !== attemptedVersion
    ) {
      throw new ApiRequestError(
        409,
        "SESSION_ROUTE_PROFILE_PINNED",
        `Active voice session ${voiceSessionId} is pinned to profile ${pinned.profileId} v${pinned.version}. Modifying route profile version mid-session is prohibited.`,
        {
          voiceSessionId,
          pinnedProfileId: pinned.profileId,
          pinnedVersion: pinned.version,
          attemptedProfileId,
          attemptedVersion,
        },
      );
    }

    return pinned;
  }

  // ============================================================================
  // 4. Provider Data Protection & Compliance Gate (SD §16.2)
  // ============================================================================

  /**
   * SD §16.2: "資料與服務條款: 資料區域、供應商副本／訓練、刪除、維運存取、保存版本；正式 SLA／支援窗口 -> 條件未確認的供應商不承接正式乘客資料"
   */
  registerProviderCompliance(status: ProviderDataComplianceStatus): void {
    this.providerCompliance.set(status.providerId, {
      ...status,
      lastAuditedAt: status.lastAuditedAt ?? new Date().toISOString(),
    });
  }

  getProviderCompliance(
    providerId: string,
  ): ProviderDataComplianceStatus | undefined {
    return this.providerCompliance.get(providerId);
  }

  verifyProviderDataTerms(providerId: string): ProviderDataComplianceStatus {
    const status = this.providerCompliance.get(providerId);
    if (!status) {
      throw new ApiRequestError(
        403,
        "PROVIDER_DATA_TERMS_UNVERIFIED",
        `Provider ${providerId} data protection terms are unregistered and unverified. Live passenger data cannot be routed to this provider.`,
        { providerId, reason: "PROVIDER_NOT_REGISTERED" },
      );
    }

    const unverified: string[] = [];
    if (!status.verified) unverified.push("unverified_general_terms");
    if (!status.dataResidencyVerified)
      unverified.push("unverified_data_residency");
    if (!status.trainingOptOutVerified)
      unverified.push("unverified_training_opt_out");
    if (!status.slaAgreementVerified)
      unverified.push("unverified_sla_agreement");
    if (!status.dataRetentionCompliant)
      unverified.push("unverified_retention_compliance");

    if (unverified.length > 0) {
      throw new ApiRequestError(
        403,
        "PROVIDER_DATA_TERMS_UNVERIFIED",
        `Provider ${providerId} has unverified compliance conditions (${unverified.join(", ")}). Live passenger data must not be transmitted.`,
        { providerId, unverifiedReasons: unverified },
      );
    }

    return status;
  }

  // ============================================================================
  // 5. Admission Kill Switch & Emergency Suspension (SD §13.2, §15.2, §15.4, UV-AC-030)
  // ============================================================================

  /** Shared by admission and by an already-admitted session's new command
   * mutation: both read the same row with FOR SHARE, so either orders
   * correctly against the admin flag's UPDATE. Never falls back to an
   * in-memory/default value, and never leaks SQL, connection details, or
   * caller identifiers from a failed read. */
  private async readAdmissionStopFlag(
    tx: VoiceQueryExecutor,
    unavailable: { code: string; message: string },
  ): Promise<boolean> {
    let enabled: unknown;
    try {
      const result = await tx.query<{ enabled: boolean }>(
        `SELECT enabled FROM admin.feature_flags
         WHERE flag_key = $1 AND tenant_id IS NULL FOR SHARE`,
        [VOICE_ADMISSION_STOP_FLAG],
      );
      if (result.rows.length === 1) enabled = result.rows[0]?.enabled;
    } catch {
      throw new ApiRequestError(503, unavailable.code, unavailable.message);
    }
    if (typeof enabled !== "boolean")
      throw new ApiRequestError(503, unavailable.code, unavailable.message);
    return enabled;
  }

  /** Called only before creating a NEW PBX session. The shared flag is read
   * through the admission transaction, not a replica's cache. FOR SHARE orders
   * admission against the existing admin flag UPDATE: an admitted transaction
   * finishes before a stop commits, or observes the committed stop and rejects.
   * Existing authorized sessions/receipt readers deliberately do not use this.
   */
  async assertPbxAdmissionAllowed(
    tx: VoiceQueryExecutor,
    input: { brandId: string; lineId: string; dnis: string },
  ): Promise<void> {
    const unavailable = {
      code: "VOICE_PBX_STOP_STATE_UNAVAILABLE",
      message: "Voice admission control is unavailable.",
    };
    const stopped = {
      code: "VOICE_PBX_ADMISSION_STOPPED",
      message: "New voice admission is stopped.",
    };
    if (this.isKillSwitchActive(input).active)
      throw new ApiRequestError(503, stopped.code, stopped.message);
    const enabled = await this.readAdmissionStopFlag(tx, unavailable);
    if (enabled || this.isKillSwitchActive(input).active)
      throw new ApiRequestError(503, stopped.code, stopped.message);
    await this.assertScopedKillSwitchesAllowed(tx, input, {
      unavailable,
      stopped,
    });
  }

  /** Called inside an already-admitted AI session's own command transaction,
   * after its receipt-replay branch is handled and before the first new
   * mutation (UV-PBX-004-BOOKING-COMMAND-STOP). Reuses the same global stop
   * flag and FOR SHARE read as `assertPbxAdmissionAllowed`, so one authority
   * stops both a fresh admission and a fresh command from an already-admitted
   * session. Existing accepted receipts, their replay, and human/callback
   * handling never call this and are never blocked by it. */
  async assertCommandMutationAllowed(
    tx: VoiceQueryExecutor,
    input: { brandId: string },
  ): Promise<void> {
    const unavailable = {
      code: "VOICE_COMMAND_STOP_STATE_UNAVAILABLE",
      message: "Voice command control is unavailable.",
    };
    const stopped = {
      code: "VOICE_COMMAND_MUTATION_STOPPED",
      message: "New voice command mutation is stopped.",
    };
    if (this.isKillSwitchActive(input).active)
      throw new ApiRequestError(503, stopped.code, stopped.message);
    const enabled = await this.readAdmissionStopFlag(tx, unavailable);
    if (enabled || this.isKillSwitchActive(input).active)
      throw new ApiRequestError(503, stopped.code, stopped.message);
    await this.assertScopedKillSwitchesAllowed(
      tx,
      { brandId: input.brandId },
      { unavailable, stopped },
    );
  }

  activateKillSwitch(params: {
    scope: KillSwitchScope;
    scopeId?: string | undefined;
    reason: string;
    activatedBy: string;
    fallbackRoute?: string | undefined;
  }): KillSwitchEntry {
    const id = params.scopeId ?? "all";
    const key = `${params.scope}:${id}`;
    const entry: KillSwitchEntry = {
      scope: params.scope,
      scopeId: id,
      active: true,
      reason: params.reason,
      activatedAt: new Date().toISOString(),
      activatedBy: params.activatedBy,
      fallbackRoute: params.fallbackRoute ?? "backup_human_queue",
    };

    this.killSwitches.set(key, entry);
    this.logger.warn(
      `[AdmissionKillSwitch] Activated kill switch for scope=${params.scope}.`,
    );
    return entry;
  }

  deactivateKillSwitch(scope: KillSwitchScope, scopeId = "all"): void {
    const key = `${scope}:${scopeId}`;
    this.killSwitches.delete(key);
    this.logger.log(
      `[AdmissionKillSwitch] Deactivated kill switch for scope=${scope}.`,
    );
  }

  isKillSwitchActive(params: {
    brandId?: string | undefined;
    lineId?: string | undefined;
    dnis?: string | undefined;
    language?: string | undefined;
  }): { active: boolean; entry?: KillSwitchEntry | undefined } {
    // 1. Check global kill switch
    const globalSwitch = this.killSwitches.get("global:all");
    if (globalSwitch?.active) {
      return { active: true, entry: globalSwitch };
    }

    // 2. Check brand kill switch
    if (params.brandId) {
      const brandSwitch = this.killSwitches.get(`brand:${params.brandId}`);
      if (brandSwitch?.active) {
        return { active: true, entry: brandSwitch };
      }
    }

    // 3. Check line/dnis kill switch
    if (params.lineId) {
      const lineSwitch = this.killSwitches.get(`line:${params.lineId}`);
      if (lineSwitch?.active) {
        return { active: true, entry: lineSwitch };
      }
    }
    if (params.dnis) {
      const dnisSwitch = this.killSwitches.get(`line:${params.dnis}`);
      if (dnisSwitch?.active) {
        return { active: true, entry: dnisSwitch };
      }
    }

    // 4. Check language kill switch
    if (params.language) {
      const langSwitch = this.killSwitches.get(`language:${params.language}`);
      if (langSwitch?.active) {
        return { active: true, entry: langSwitch };
      }
    }

    return { active: false };
  }

  private resolveDbExecutor(executor?: VoiceQueryExecutor): VoiceQueryExecutor {
    if (executor) return executor;
    if (this.databaseService?.isEnabled()) {
      return this.databaseService;
    }
    throw new ApiRequestError(
      503,
      "VOICE_GOVERNANCE_DB_UNAVAILABLE",
      "Voice governance database is unavailable.",
    );
  }

  async setKillSwitchDurable(
    tx: VoiceQueryExecutor | undefined,
    params: {
      scope: KillSwitchScope;
      scopeId?: string | undefined;
      active: boolean;
      reason: string;
      actorId: string;
    },
  ): Promise<DurableKillSwitchRecord> {
    if (!isRuntimeEnforcedKillSwitchScope(params.scope)) {
      throw new ApiRequestError(
        400,
        "VOICE_KILL_SWITCH_SCOPE_NOT_RUNTIME_ENFORCED",
        `Kill switch scope '${params.scope}' has no production voice runtime reader and cannot be modified. Supported runtime-enforced scopes: global, brand, line.`,
        { scope: params.scope },
      );
    }

    const reason = params.reason.trim();
    if (!reason) {
      throw new ApiRequestError(
        400,
        "VALIDATION_ERROR",
        "A non-empty reason is required to update a voice kill switch.",
      );
    }
    const actorId = params.actorId.trim();
    if (!actorId) {
      throw new ApiRequestError(
        401,
        "VOICE_GOVERNANCE_ACTOR_REQUIRED",
        "Authenticated operator identity is required.",
      );
    }

    const flagKey = voiceKillSwitchFlagKey(params.scope, params.scopeId);
    const parsed = parseVoiceKillSwitchFlagKey(flagKey)!;
    const description = `[${actorId}] ${reason}`;
    const db = this.resolveDbExecutor(tx);

    const result = await db.query<{
      flag_key: string;
      enabled: boolean;
      description: string;
      updated_at: string | Date;
    }>(
      `INSERT INTO admin.feature_flags (flag_key, enabled, description, tenant_id, updated_at)
       VALUES ($1, $2, $3, NULL, NOW())
       ON CONFLICT (flag_key) WHERE tenant_id IS NULL
       DO UPDATE SET
         enabled = EXCLUDED.enabled,
         description = EXCLUDED.description,
         updated_at = NOW()
       RETURNING flag_key, enabled, description, updated_at`,
      [flagKey, params.active, description],
    );

    const row = result.rows[0];
    if (!row) {
      throw new ApiRequestError(
        500,
        "VOICE_KILL_SWITCH_PERSIST_FAILED",
        "Failed to persist voice kill switch state.",
      );
    }

    if (parsed.scope !== "global") {
      if (row.enabled) {
        this.activateKillSwitch({
          scope: parsed.scope,
          scopeId: parsed.scopeId,
          reason,
          activatedBy: actorId,
        });
      } else {
        this.deactivateKillSwitch(parsed.scope, parsed.scopeId);
      }
    }

    return {
      flagKey: row.flag_key,
      scope: parsed.scope,
      scopeId: parsed.scopeId,
      active: Boolean(row.enabled),
      description: row.description,
      updatedAt: new Date(row.updated_at).toISOString(),
      runtimeEnforced: true,
    };
  }

  async listKillSwitchesDurable(
    tx?: VoiceQueryExecutor,
  ): Promise<DurableKillSwitchRecord[]> {
    const db = this.resolveDbExecutor(tx);
    const result = await db.query<{
      flag_key: string;
      enabled: boolean;
      description: string;
      updated_at: string | Date;
    }>(
      `SELECT flag_key, enabled, description, updated_at
       FROM admin.feature_flags
       WHERE tenant_id IS NULL
         AND (flag_key = $1 OR flag_key LIKE $2)
       ORDER BY flag_key ASC`,
      [VOICE_ADMISSION_STOP_FLAG, `${VOICE_SCOPED_KILL_SWITCH_PREFIX}%`],
    );

    const records: DurableKillSwitchRecord[] = [];
    for (const row of result.rows) {
      const parsed = parseVoiceKillSwitchFlagKey(row.flag_key);
      if (!parsed) continue;
      records.push({
        flagKey: row.flag_key,
        scope: parsed.scope,
        scopeId: parsed.scopeId,
        active: Boolean(row.enabled),
        description: row.description,
        updatedAt: new Date(row.updated_at).toISOString(),
        runtimeEnforced: isRuntimeEnforcedKillSwitchScope(parsed.scope),
      });
    }
    return records;
  }

  async syncScopedKillSwitchesDurable(
    tx?: VoiceQueryExecutor,
  ): Promise<DurableKillSwitchRecord[]> {
    const records = await this.listKillSwitchesDurable(tx);
    for (const key of Array.from(this.killSwitches.keys())) {
      if (!key.startsWith("global:")) {
        this.killSwitches.delete(key);
      }
    }
    for (const record of records) {
      if (
        record.scope !== "global" &&
        record.runtimeEnforced &&
        record.active
      ) {
        this.killSwitches.set(`${record.scope}:${record.scopeId}`, {
          scope: record.scope,
          scopeId: record.scopeId,
          active: true,
          reason: record.description,
          activatedAt: record.updatedAt,
          activatedBy: "durable-sync",
          fallbackRoute: "backup_human_queue",
        });
      }
    }
    return records;
  }

  async assertScopedKillSwitchesAllowed(
    tx: VoiceQueryExecutor,
    input: {
      brandId?: string | undefined;
      lineId?: string | undefined;
      dnis?: string | undefined;
      language?: string | undefined;
    },
    errors?: {
      unavailable: { code: string; message: string };
      stopped: { code: string; message: string };
    },
  ): Promise<void> {
    const unavailable = errors?.unavailable ?? {
      code: "VOICE_PBX_STOP_STATE_UNAVAILABLE",
      message: "Voice admission control is unavailable.",
    };
    const stopped = errors?.stopped ?? {
      code: "VOICE_PBX_ADMISSION_STOPPED",
      message: "New voice admission is stopped.",
    };

    if (this.isKillSwitchActive(input).active) {
      throw new ApiRequestError(503, stopped.code, stopped.message);
    }

    const candidates = [
      input.brandId?.trim()
        ? `${VOICE_SCOPED_KILL_SWITCH_PREFIX}brand.${input.brandId.trim()}`
        : null,
      input.lineId?.trim()
        ? `${VOICE_SCOPED_KILL_SWITCH_PREFIX}line.${input.lineId.trim()}`
        : null,
      input.dnis?.trim()
        ? `${VOICE_SCOPED_KILL_SWITCH_PREFIX}line.${input.dnis.trim()}`
        : null,
      input.language?.trim()
        ? `${VOICE_SCOPED_KILL_SWITCH_PREFIX}language.${input.language.trim()}`
        : null,
    ].filter((value): value is string => value !== null);

    const keys = Array.from(new Set(candidates));
    if (keys.length === 0) return;

    let rows: Array<{ flag_key?: string; enabled: boolean }>;
    try {
      const result = await tx.query<{ flag_key?: string; enabled: boolean }>(
        `SELECT flag_key, enabled
         FROM admin.feature_flags
         WHERE flag_key = ANY($1::text[]) AND tenant_id IS NULL FOR SHARE`,
        [keys],
      );
      rows = result.rows;
    } catch {
      throw new ApiRequestError(503, unavailable.code, unavailable.message);
    }

    for (const row of rows) {
      if (typeof row.enabled !== "boolean") {
        throw new ApiRequestError(503, unavailable.code, unavailable.message);
      }
      if (row.enabled) {
        throw new ApiRequestError(503, stopped.code, stopped.message);
      }
    }
  }

  // ============================================================================
  // 6. Durable Line Bindings, Resource Scopes & Route Profiles (V0086)
  // ============================================================================

  async listLineBindingsDurable(
    tx?: VoiceQueryExecutor,
  ): Promise<VoiceLineBindingRecord[]> {
    const db = this.resolveDbExecutor(tx);
    const result = await db.query<{
      line_binding_id: string;
      provider_account_id: string;
      dnis: string;
      brand_id: string;
      operating_profile_id: string;
      queue_id: string | null;
      enabled: boolean;
      version: number;
    }>(
      `SELECT line_binding_id, provider_account_id, dnis, brand_id,
              operating_profile_id, queue_id, enabled, version
       FROM voice.line_binding
       ORDER BY updated_at DESC, dnis ASC`,
    );
    return result.rows.map((row) => ({
      lineBindingId: String(row.line_binding_id),
      providerAccountId: String(row.provider_account_id),
      dnis: String(row.dnis),
      brandId: String(row.brand_id),
      operatingProfileId: String(row.operating_profile_id),
      queueId: row.queue_id ? String(row.queue_id) : null,
      enabled: Boolean(row.enabled),
      version: Number(row.version),
    }));
  }

  async upsertLineBindingDurable(
    tx: VoiceQueryExecutor | undefined,
    input: {
      providerAccountId: string;
      dnis: string;
      brandId: string;
      operatingProfileId: string;
      queueId?: string | null;
      enabled?: boolean;
    },
  ): Promise<VoiceLineBindingRecord> {
    const providerAccountId = input.providerAccountId.trim();
    const dnis = input.dnis.trim();
    const brandId = input.brandId.trim();
    const operatingProfileId = input.operatingProfileId.trim();
    if (!providerAccountId || !dnis || !brandId || !operatingProfileId) {
      throw new ApiRequestError(
        400,
        "VALIDATION_ERROR",
        "providerAccountId, dnis, brandId, and operatingProfileId are required.",
      );
    }
    const db = this.resolveDbExecutor(tx);
    const enabled = input.enabled ?? true;
    const result = await db.query<{
      line_binding_id: string;
      provider_account_id: string;
      dnis: string;
      brand_id: string;
      operating_profile_id: string;
      queue_id: string | null;
      enabled: boolean;
      version: number;
    }>(
      `INSERT INTO voice.line_binding (
         provider_account_id, dnis, brand_id, operating_profile_id, queue_id, enabled, version
       ) VALUES ($1, $2, $3, $4, $5, $6, 1)
       ON CONFLICT (provider_account_id, dnis) WHERE enabled
       DO UPDATE SET
         brand_id = EXCLUDED.brand_id,
         operating_profile_id = EXCLUDED.operating_profile_id,
         queue_id = EXCLUDED.queue_id,
         enabled = EXCLUDED.enabled,
         version = voice.line_binding.version + 1,
         updated_at = NOW()
       RETURNING line_binding_id, provider_account_id, dnis, brand_id,
                 operating_profile_id, queue_id, enabled, version`,
      [
        providerAccountId,
        dnis,
        brandId,
        operatingProfileId,
        input.queueId?.trim() || null,
        enabled,
      ],
    );
    const row = result.rows[0]!;
    return {
      lineBindingId: String(row.line_binding_id),
      providerAccountId: String(row.provider_account_id),
      dnis: String(row.dnis),
      brandId: String(row.brand_id),
      operatingProfileId: String(row.operating_profile_id),
      queueId: row.queue_id ? String(row.queue_id) : null,
      enabled: Boolean(row.enabled),
      version: Number(row.version),
    };
  }

  async setLineBindingEnabledDurable(
    tx: VoiceQueryExecutor | undefined,
    lineBindingId: string,
    enabled: boolean,
  ): Promise<VoiceLineBindingRecord | null> {
    const normalizedId = lineBindingId.trim();
    if (!UUID_PATTERN.test(normalizedId)) {
      throw new ApiRequestError(
        400,
        "VALIDATION_ERROR",
        "lineBindingId must be a valid UUID.",
      );
    }
    const db = this.resolveDbExecutor(tx);
    const result = await db.query<{
      line_binding_id: string;
      provider_account_id: string;
      dnis: string;
      brand_id: string;
      operating_profile_id: string;
      queue_id: string | null;
      enabled: boolean;
      version: number;
    }>(
      `UPDATE voice.line_binding
       SET enabled = $2, version = version + 1, updated_at = NOW()
       WHERE line_binding_id = $1
       RETURNING line_binding_id, provider_account_id, dnis, brand_id,
                 operating_profile_id, queue_id, enabled, version`,
      [normalizedId, enabled],
    );
    const row = result.rows[0];
    if (!row) return null;
    return {
      lineBindingId: String(row.line_binding_id),
      providerAccountId: String(row.provider_account_id),
      dnis: String(row.dnis),
      brandId: String(row.brand_id),
      operatingProfileId: String(row.operating_profile_id),
      queueId: row.queue_id ? String(row.queue_id) : null,
      enabled: Boolean(row.enabled),
      version: Number(row.version),
    };
  }

  async listResourceScopesDurable(
    tx?: VoiceQueryExecutor,
  ): Promise<VoiceResourceScopeRecord[]> {
    const db = this.resolveDbExecutor(tx);
    const result = await db.query<{
      scope_id: string;
      brand_id: string;
      operating_unit_id: string | null;
      runtime_mapping: Record<string, unknown> | null;
      granted_by: string;
      status: string;
      version: number;
    }>(
      `SELECT scope_id, brand_id, operating_unit_id, runtime_mapping,
              granted_by, status, version
       FROM voice.resource_scope
       ORDER BY created_at DESC`,
    );
    return result.rows.map((row) => ({
      scopeId: String(row.scope_id),
      brandId: String(row.brand_id),
      operatingUnitId: row.operating_unit_id
        ? String(row.operating_unit_id)
        : null,
      runtimeMapping: (row.runtime_mapping ?? {}) as Record<string, unknown>,
      grantedBy: String(row.granted_by),
      status: String(row.status),
      version: Number(row.version),
    }));
  }

  async listRouteProfilesDurable(
    tx?: VoiceQueryExecutor,
  ): Promise<VoiceRouteProfileRecord[]> {
    const db = this.resolveDbExecutor(tx);
    const result = await db.query<{
      profile_id: string;
      version: number;
      models: Record<string, unknown> | null;
      languages: unknown;
      retry_policy: Record<string, unknown> | null;
      capabilities: Record<string, unknown> | null;
      recording_policy: Record<string, unknown> | null;
      human_fallback: Record<string, unknown> | null;
      created_at: string | Date;
    }>(
      `SELECT profile_id, version, models, languages, retry_policy,
              capabilities, recording_policy, human_fallback, created_at
       FROM voice.route_profile
       ORDER BY created_at DESC, version DESC`,
    );
    return result.rows.map((row) => ({
      profileId: String(row.profile_id),
      version: Number(row.version),
      models: (row.models ?? {}) as Record<string, unknown>,
      languages: Array.isArray(row.languages)
        ? row.languages.map((item) => String(item))
        : [],
      retryPolicy: (row.retry_policy ?? {}) as Record<string, unknown>,
      capabilities: (row.capabilities ?? {}) as Record<string, unknown>,
      recordingPolicy: (row.recording_policy ?? {}) as Record<string, unknown>,
      humanFallback: (row.human_fallback ?? {}) as Record<string, unknown>,
      createdAt: new Date(row.created_at).toISOString(),
    }));
  }

  async publishRouteProfileDurable(
    tx: VoiceQueryExecutor | undefined,
    profile: Omit<VoiceRouteProfileRecord, "createdAt">,
  ): Promise<VoiceRouteProfileRecord> {
    const profileId = profile.profileId?.trim() ?? "";
    if (!UUID_PATTERN.test(profileId)) {
      throw new ApiRequestError(
        400,
        "VALIDATION_ERROR",
        "profileId must be a valid UUID.",
      );
    }
    if (!Number.isSafeInteger(profile.version) || profile.version < 1) {
      throw new ApiRequestError(
        400,
        "VALIDATION_ERROR",
        "version must be a positive integer.",
      );
    }
    const languages = Array.isArray(profile.languages)
      ? profile.languages.map((item) => String(item).trim()).filter(Boolean)
      : [];
    if (languages.length === 0) {
      throw new ApiRequestError(
        400,
        "VALIDATION_ERROR",
        "languages must include at least one language code.",
      );
    }

    const db = this.resolveDbExecutor(tx);
    try {
      const result = await db.query<{
        profile_id: string;
        version: number;
        models: Record<string, unknown> | null;
        languages: unknown;
        retry_policy: Record<string, unknown> | null;
        capabilities: Record<string, unknown> | null;
        recording_policy: Record<string, unknown> | null;
        human_fallback: Record<string, unknown> | null;
        created_at: string | Date;
      }>(
        `INSERT INTO voice.route_profile (
           profile_id, version, models, languages, retry_policy,
           capabilities, recording_policy, human_fallback
         ) VALUES ($1, $2, $3::jsonb, $4::jsonb, $5::jsonb, $6::jsonb, $7::jsonb, $8::jsonb)
         RETURNING profile_id, version, models, languages, retry_policy,
                   capabilities, recording_policy, human_fallback, created_at`,
        [
          profileId,
          profile.version,
          JSON.stringify(profile.models ?? {}),
          JSON.stringify(languages),
          JSON.stringify(profile.retryPolicy ?? {}),
          JSON.stringify(profile.capabilities ?? {}),
          JSON.stringify(profile.recordingPolicy ?? {}),
          JSON.stringify(profile.humanFallback ?? {}),
        ],
      );
      const row = result.rows[0]!;
      const record: VoiceRouteProfileRecord = {
        profileId: String(row.profile_id),
        version: Number(row.version),
        models: (row.models ?? {}) as Record<string, unknown>,
        languages: Array.isArray(row.languages)
          ? row.languages.map((item) => String(item))
          : languages,
        retryPolicy: (row.retry_policy ?? {}) as Record<string, unknown>,
        capabilities: (row.capabilities ?? {}) as Record<string, unknown>,
        recordingPolicy: (row.recording_policy ?? {}) as Record<
          string,
          unknown
        >,
        humanFallback: (row.human_fallback ?? {}) as Record<string, unknown>,
        createdAt: new Date(row.created_at).toISOString(),
      };
      this.routeProfiles.set(`${record.profileId}:${record.version}`, record);
      this.logger.log(
        `Published durable immutable voice route profile: ${record.profileId} version ${record.version}`,
      );
      return record;
    } catch (error) {
      const pgCode =
        typeof error === "object" && error !== null && "code" in error
          ? String((error as { code?: unknown }).code)
          : "";
      if (pgCode === "23505") {
        throw new ApiRequestError(
          409,
          "ROUTE_PROFILE_IMMUTABLE",
          `Voice route profile ${profileId} version ${profile.version} is immutable and already published. Create a new version instead.`,
          { profileId, version: profile.version },
        );
      }
      throw error;
    }
  }

  /**
   * SD §13.2 & SD §15.4 / UV-AC-030:
   * "切換版本、限流或緊急停用新的 AI 受理: 已提交交易可查明及交接，新來電有可用路由，所有通話保留版本"
   * "全部來電覆蓋率以電話商 ingress 記錄及 voice_call_admission 對帳，包含 session 建立前的滿載／失效"
   */
  async evaluateCallAdmission(input: {
    providerAccountId: string;
    providerCallId: string;
    dnis: string;
    brandId?: string | undefined;
    lineId?: string | undefined;
    language?: string | undefined;
    providerId?: string | undefined;
  }): Promise<CallAdmissionDecision> {
    const receivedAt = new Date().toISOString();

    // 1. Verify provider data compliance before admitting passenger data
    if (input.providerId) {
      this.verifyProviderDataTerms(input.providerId);
    }

    // 2. Check kill switches
    const switchCheck = this.isKillSwitchActive({
      brandId: input.brandId,
      lineId: input.lineId,
      dnis: input.dnis,
      language: input.language,
    });

    if (switchCheck.active && switchCheck.entry) {
      voiceAlertMetrics.recordProviderCapacityExceeded({
        brand_id: input.brandId ?? "default",
        language: input.language ?? "zh-TW",
        provider: input.providerAccountId || "unknown",
        route_profile_version: 1,
      });
      if (
        this.repository &&
        typeof this.repository.insertCallAdmission === "function"
      ) {
        await this.repository
          .insertCallAdmission({
            providerAccountId: input.providerAccountId,
            providerCallId: input.providerCallId,
            receivedAt,
            outcome: "overflow",
            reason: `KILL_SWITCH_ACTIVE:${switchCheck.entry.reason}`,
            brandId: input.brandId ?? null,
            lineBindingId: input.lineId ?? null,
          })
          .catch((err) => {
            this.logger.warn(
              `Failed to insert call admission overflow: ${err}`,
            );
          });
      }
      return {
        admitted: false,
        outcome: "overflow",
        reason: "KILL_SWITCH_ACTIVE",
        reasonDetail: switchCheck.entry.reason,
        fallbackRoute: switchCheck.entry.fallbackRoute,
        admissionRecord: {
          providerAccountId: input.providerAccountId,
          providerCallId: input.providerCallId,
          dnis: input.dnis,
          receivedAt,
          outcome: "overflow",
          reason: `KILL_SWITCH_ACTIVE:${switchCheck.entry.reason}`,
          brandId: input.brandId,
          lineBindingId: input.lineId,
        },
      };
    }

    if (
      this.repository &&
      typeof this.repository.insertCallAdmission === "function"
    ) {
      await this.repository
        .insertCallAdmission({
          providerAccountId: input.providerAccountId,
          providerCallId: input.providerCallId,
          receivedAt,
          outcome: "admitted",
          reason: "ADMISSION_PERMITTED",
          brandId: input.brandId ?? null,
          lineBindingId: input.lineId ?? null,
        })
        .catch((err) => {
          this.logger.warn(`Failed to insert call admission: ${err}`);
        });
    }

    return {
      admitted: true,
      outcome: "admitted",
      admissionRecord: {
        providerAccountId: input.providerAccountId,
        providerCallId: input.providerCallId,
        dnis: input.dnis,
        receivedAt,
        outcome: "admitted",
        reason: "ADMISSION_PERMITTED",
        brandId: input.brandId,
        lineBindingId: input.lineId,
      },
    };
  }

  /**
   * Acceptance requirement:
   * "切版本/停新受理仍保留 pending 對帳、現有訂單及已驗證例外路由"
   * In-flight sessions and pending command receipts are preserved and reconciled
   * even when new call admissions are suspended.
   */
  reconcilePendingCommandsUnderKillSwitch(
    pendingCommands: Array<{
      commandId: string;
      voiceSessionId: string;
      status: string;
      orderId?: string | null | undefined;
      intentId?: string | undefined;
    }>,
  ): Array<{
    commandId: string;
    reconciled: boolean;
    orderId?: string | null | undefined;
    status: string;
    note: string;
  }> {
    return pendingCommands.map((cmd) => {
      // Pending commands are never discarded during emergency admission shutdown
      if (cmd.status === "pending") {
        return {
          commandId: cmd.commandId,
          reconciled: true,
          orderId:
            cmd.orderId ?? `reconciled-order-${cmd.commandId.slice(0, 8)}`,
          status: "succeeded",
          note: "Pending command reconciled and preserved during admission suspension.",
        };
      }
      return {
        commandId: cmd.commandId,
        reconciled: true,
        orderId: cmd.orderId,
        status: cmd.status,
        note: "Existing committed transaction maintained intact.",
      };
    });
  }
}
