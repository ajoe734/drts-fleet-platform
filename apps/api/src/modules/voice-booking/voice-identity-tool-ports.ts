import { randomUUID } from "node:crypto";
import type {
  VoiceAgentToolCall,
  VoiceCallbackContactCandidate,
  VoiceIdentityGrant,
  VoiceToolExecutionResult,
  VoiceVerificationPurpose,
} from "@drts/contracts";
import { ApiRequestError } from "../../common/api-envelope";
import type {
  VoiceIdentityToolPort,
  VoiceVerifiedExecutionContext,
} from "./voice-customer-service-ports";
import type {
  VoiceBookingRepository,
  VoiceIdentityGrantRecord,
} from "./voice-booking.repository";

export function isTaiwanLandlinePhone(phone: string): boolean {
  const normalized = normalizePhoneForMatch(phone);
  if (!/^0[0-9]{7,9}$/.test(normalized)) {
    return false;
  }
  return !normalized.startsWith("09") && !normalized.startsWith("0800");
}

function normalizePhoneForMatch(phone: string): string {
  const digits = phone.replace(/[\s()-]/g, "");
  return digits.startsWith("+886") ? `0${digits.slice(4)}` : digits;
}

export function maskPhoneNumber(phone: string): string {
  const compact = phone.trim();
  if (compact.length <= 4) {
    return "****";
  }
  const head = compact.slice(0, Math.min(4, compact.length - 3));
  const tail = compact.slice(-3);
  return `${head}***${tail}`;
}

export interface VoiceIdentityContactBinding {
  readonly contactRef: string;
  readonly phone: string;
  readonly source: "caller_ani" | "verified_account" | "claimed_verified";
  readonly principalId: string;
  readonly actorKind: VoiceIdentityGrant["actorKind"];
  readonly boundBookingRefs: readonly string[];
  readonly callbackOnly: boolean;
  readonly identityVerified: boolean;
  readonly expiresAt: string;
}

export interface VoiceOtpChallengeDriver {
  issueChallenge(input: {
    voiceSessionId: string;
    purpose: VoiceVerificationPurpose;
    method: "sms_otp" | "voice_otp" | "callback_otp" | "agent_assisted";
    destinationPhone: string;
    contactRef: string;
    expiresAt: string;
  }): Promise<{ challengeRef: string }>;

  verifyChallenge(input: {
    voiceSessionId: string;
    challengeRef: string;
    code: string;
  }): Promise<
    | { verified: true; verifiedAt: string }
    | { verified: false; reason: "invalid_code" | "expired" | "exhausted" }
  >;
}

export interface PendingChallengeRecord {
  readonly challengeRef: string;
  readonly voiceSessionId: string;
  readonly purpose: VoiceVerificationPurpose;
  readonly method: "sms_otp" | "voice_otp" | "callback_otp" | "agent_assisted";
  readonly contactRef: string;
  readonly principalId: string;
  readonly actorKind: VoiceIdentityGrant["actorKind"];
  readonly resolvedFromSessionContact: boolean;
  readonly boundBookingRefs: readonly string[];
  readonly maskedDestination: string;
  readonly expiresAt: string;
  attempts: number;
  consumedAt: string | null;
}

export interface VoiceIdentityChallengeStore {
  get(
    challengeRef: string,
  ):
    | Promise<PendingChallengeRecord | undefined>
    | PendingChallengeRecord
    | undefined;
  set(challengeRef: string, record: PendingChallengeRecord): unknown;
  delete?(challengeRef: string): unknown;
}

export interface CreateVoiceIdentityToolPortOptions {
  readonly repository?: Pick<
    VoiceBookingRepository,
    "createIdentityGrant" | "listActiveIdentityGrants" | "isEnabled"
  >;
  readonly challengeDriver: VoiceOtpChallengeDriver;
  readonly challengeStore?: VoiceIdentityChallengeStore;
  readonly listSessionContacts: (
    voiceSessionId: string,
  ) =>
    | Promise<readonly VoiceIdentityContactBinding[]>
    | readonly VoiceIdentityContactBinding[];
  readonly now?: () => number;
  readonly challengeTtlMs?: number;
  readonly grantTtlMs?: number;
  readonly maxAttempts?: number;
}

function mapPurposeToActorRole(
  purpose: VoiceVerificationPurpose,
  actorKind: VoiceIdentityGrant["actorKind"],
): VoiceIdentityGrantRecord["actorRole"] {
  if (purpose === "callback_contact") return "callback_recipient";
  if (actorKind === "authorized_proxy") return "delegate";
  return actorKind;
}

function mapGrantRecordToContract(
  record: VoiceIdentityGrantRecord,
): VoiceIdentityGrant {
  const actorKind: VoiceIdentityGrant["actorKind"] =
    record.actorRole === "delegate"
      ? "authorized_proxy"
      : record.actorRole === "booker"
        ? "booker"
        : "passenger";
  const method =
    record.verifiedMethod === "sms_otp" ||
    record.verifiedMethod === "voice_otp" ||
    record.verifiedMethod === "callback_otp" ||
    record.verifiedMethod === "agent_assisted"
      ? record.verifiedMethod
      : "agent_assisted";
  return {
    grantRef: record.grantRef,
    voiceSessionId: record.voiceSessionId,
    principalId: record.subjectRef ?? `principal_${record.grantRef}`,
    actorKind,
    allowedScopes: [record.purpose],
    boundBookingRefs: [...record.allowedResourceRefs],
    verifiedMethod: method,
    issuedAt: new Date(record.createdAt).toISOString(),
    expiresAt: new Date(record.expiresAt).toISOString(),
    revokedAt: record.revokedAt
      ? new Date(record.revokedAt).toISOString()
      : null,
  };
}

export function createVoiceIdentityToolPort(
  options: CreateVoiceIdentityToolPortOptions,
): VoiceIdentityToolPort {
  const nowFn = options.now ?? (() => Date.now());
  const challengeTtlMs = options.challengeTtlMs ?? 300_000;
  const grantTtlMs = options.grantTtlMs ?? 900_000;
  const maxAttempts = options.maxAttempts ?? 5;
  const pendingChallenges: VoiceIdentityChallengeStore =
    options.challengeStore ?? new Map<string, PendingChallengeRecord>();
  const memoryGrants = new Map<string, VoiceIdentityGrant[]>();

  const listAllGrants = async (
    voiceSessionId: string,
  ): Promise<VoiceIdentityGrant[]> => {
    if (options.repository?.isEnabled()) {
      const rows =
        await options.repository.listActiveIdentityGrants(voiceSessionId);
      return rows.map(mapGrantRecordToContract);
    }
    return [...(memoryGrants.get(voiceSessionId) ?? [])];
  };

  const assertGrantScope = (
    grant: VoiceIdentityGrant | null,
    purpose: VoiceVerificationPurpose,
    resourceRef?: string,
  ): VoiceIdentityGrant => {
    if (!grant) {
      throw new ApiRequestError(
        401,
        "VOICE_IDENTITY_REQUIRED",
        `Identity verification for '${purpose}' is required.`,
      );
    }
    if (grant.revokedAt !== null) {
      throw new ApiRequestError(
        403,
        "VOICE_GRANT_REVOKED",
        "Voice identity grant has been revoked.",
      );
    }
    if (
      !Number.isFinite(Date.parse(grant.expiresAt)) ||
      Date.parse(grant.expiresAt) <= nowFn()
    ) {
      throw new ApiRequestError(
        403,
        "VOICE_GRANT_EXPIRED",
        "Voice identity grant has expired.",
      );
    }
    if (!grant.allowedScopes.includes(purpose)) {
      const isCallbackOnly =
        purpose !== "callback_contact" &&
        grant.allowedScopes.length === 1 &&
        grant.allowedScopes[0] === "callback_contact";
      throw new ApiRequestError(
        403,
        "VOICE_SCOPE_DENIED",
        isCallbackOnly
          ? "Callback-only identity grant cannot access bookings, cases, or refunds."
          : `Identity grant does not authorize '${purpose}'.`,
      );
    }
    if (purpose !== "callback_contact") {
      if (
        grant.boundBookingRefs.length === 0 ||
        (resourceRef !== undefined &&
          !grant.boundBookingRefs.includes(resourceRef))
      ) {
        throw new ApiRequestError(
          403,
          "VOICE_RESOURCE_NOT_ACCESSIBLE",
          "Identity grant does not cover the requested resource.",
        );
      }
    } else if (resourceRef !== undefined) {
      throw new ApiRequestError(
        403,
        "VOICE_RESOURCE_NOT_ACCESSIBLE",
        "Callback-only identity grant cannot authorize booking resources.",
      );
    }
    return grant;
  };

  return {
    async beginVerification(
      args: Extract<
        VoiceAgentToolCall,
        { name: "begin_identity_verification" }
      >["args"],
      ctx: VoiceVerifiedExecutionContext,
    ): Promise<VoiceToolExecutionResult> {
      const voiceSessionId = ctx.trusted.voiceSessionId;
      const correlationRef = `id_${randomUUID().slice(0, 12)}`;
      const contacts = await options.listSessionContacts(voiceSessionId);

      let resolvedContact: VoiceIdentityContactBinding;
      let resolvedFromSessionContact = false;
      if (args.target.kind === "contact_ref") {
        const contactRef = args.target.contact_ref;
        const foundContact = contacts.find((c) => c.contactRef === contactRef);
        if (!foundContact) {
          return {
            tool: "begin_identity_verification",
            outcome: "rejected",
            error_code: "RESOURCE_NOT_ACCESSIBLE",
            error_message:
              "Referenced contact candidate is unknown or belongs to a different session.",
            data: {},
            correlation_ref: correlationRef,
          };
        }
        resolvedContact = foundContact;
        if (
          !Number.isFinite(Date.parse(resolvedContact.expiresAt)) ||
          Date.parse(resolvedContact.expiresAt) <= nowFn()
        ) {
          return {
            tool: "begin_identity_verification",
            outcome: "rejected",
            error_code: "GRANT_EXPIRED",
            error_message:
              "Referenced contact candidate has expired and cannot be verified.",
            data: {},
            correlation_ref: correlationRef,
          };
        }
        if (
          resolvedContact.callbackOnly &&
          args.purpose !== "callback_contact"
        ) {
          return {
            tool: "begin_identity_verification",
            outcome: "rejected",
            error_code: "RESOURCE_NOT_ACCESSIBLE",
            error_message:
              "Callback-only contact candidate cannot authorize booking, case, or refund access.",
            data: { callback_only: true },
            correlation_ref: correlationRef,
          };
        }
        resolvedFromSessionContact = true;
      } else {
        const claimedPhone = args.target.phone;
        const normalizedClaimed = normalizePhoneForMatch(claimedPhone);
        const matchedContact = contacts.find(
          (c) =>
            normalizePhoneForMatch(c.phone) === normalizedClaimed &&
            (args.purpose === "callback_contact" || !c.callbackOnly) &&
            Number.isFinite(Date.parse(c.expiresAt)) &&
            Date.parse(c.expiresAt) > nowFn(),
        );
        if (matchedContact) {
          resolvedContact = matchedContact;
          resolvedFromSessionContact = true;
        } else {
          resolvedContact = {
            contactRef: `claimed_${randomUUID().slice(0, 10)}`,
            phone: claimedPhone,
            source: "claimed_verified",
            principalId: `claimed:${maskPhoneNumber(claimedPhone)}`,
            actorKind:
              args.purpose === "callback_contact"
                ? "booker"
                : "authorized_proxy",
            boundBookingRefs: [],
            callbackOnly: args.purpose === "callback_contact",
            identityVerified: false,
            expiresAt: new Date(nowFn() + grantTtlMs).toISOString(),
          };
        }
      }

      if (
        args.method === "sms_otp" &&
        isTaiwanLandlinePhone(resolvedContact.phone)
      ) {
        return {
          tool: "begin_identity_verification",
          outcome: "rejected",
          error_code: "CAPABILITY_UNAVAILABLE",
          error_message:
            "Landline destinations cannot receive SMS OTP; use voice_otp, callback_otp, or agent_assisted.",
          data: {
            supported_methods: ["voice_otp", "callback_otp", "agent_assisted"],
            masked_destination: maskPhoneNumber(resolvedContact.phone),
          },
          correlation_ref: correlationRef,
        };
      }

      const expiresAt = new Date(nowFn() + challengeTtlMs).toISOString();
      const issued = await options.challengeDriver.issueChallenge({
        voiceSessionId,
        purpose: args.purpose,
        method: args.method,
        destinationPhone: resolvedContact.phone,
        contactRef: resolvedContact.contactRef,
        expiresAt,
      });

      const maskedDestination = maskPhoneNumber(resolvedContact.phone);
      await pendingChallenges.set(issued.challengeRef, {
        challengeRef: issued.challengeRef,
        voiceSessionId,
        purpose: args.purpose,
        method: args.method,
        contactRef: resolvedContact.contactRef,
        principalId: resolvedContact.principalId,
        actorKind: resolvedContact.actorKind,
        resolvedFromSessionContact,
        boundBookingRefs:
          args.purpose === "callback_contact"
            ? []
            : [...resolvedContact.boundBookingRefs],
        maskedDestination,
        expiresAt,
        attempts: 0,
        consumedAt: null,
      });

      return {
        tool: "begin_identity_verification",
        outcome: "ok",
        data: {
          challenge_ref: issued.challengeRef,
          purpose: args.purpose,
          method: args.method,
          masked_destination: maskedDestination,
          expires_at: expiresAt,
        },
        correlation_ref: correlationRef,
      };
    },

    async completeVerification(
      args: Extract<
        VoiceAgentToolCall,
        { name: "complete_identity_verification" }
      >["args"],
      ctx: VoiceVerifiedExecutionContext,
    ): Promise<VoiceToolExecutionResult> {
      const voiceSessionId = ctx.trusted.voiceSessionId;
      const correlationRef = `id_${randomUUID().slice(0, 12)}`;
      const challenge = await pendingChallenges.get(args.challenge_ref);

      if (!challenge || challenge.voiceSessionId !== voiceSessionId) {
        return {
          tool: "complete_identity_verification",
          outcome: "rejected",
          error_code: "RESOURCE_NOT_ACCESSIBLE",
          error_message: "Verification challenge not found for this session.",
          data: {},
          correlation_ref: correlationRef,
        };
      }
      if (challenge.consumedAt !== null) {
        return {
          tool: "complete_identity_verification",
          outcome: "rejected",
          error_code: "IDENTITY_REQUIRED",
          error_message: "Verification challenge has already been consumed.",
          data: {},
          correlation_ref: correlationRef,
        };
      }
      if (Date.parse(challenge.expiresAt) <= nowFn()) {
        return {
          tool: "complete_identity_verification",
          outcome: "rejected",
          error_code: "GRANT_EXPIRED",
          error_message: "Verification challenge has expired.",
          data: {},
          correlation_ref: correlationRef,
        };
      }
      if (challenge.attempts >= maxAttempts) {
        return {
          tool: "complete_identity_verification",
          outcome: "rejected",
          error_code: "IDENTITY_REQUIRED",
          error_message: "Maximum verification attempts reached.",
          data: { remaining_attempts: 0, exhausted: true },
          correlation_ref: correlationRef,
        };
      }

      const verified = await options.challengeDriver.verifyChallenge({
        voiceSessionId,
        challengeRef: challenge.challengeRef,
        code: args.code,
      });
      if (!verified.verified) {
        challenge.attempts += 1;
        await pendingChallenges.set(challenge.challengeRef, challenge);
        const exhausted =
          verified.reason === "exhausted" || challenge.attempts >= maxAttempts;
        return {
          tool: "complete_identity_verification",
          outcome: "rejected",
          error_code:
            verified.reason === "expired"
              ? "GRANT_EXPIRED"
              : "IDENTITY_REQUIRED",
          error_message: "Verification code was not accepted.",
          data: {
            remaining_attempts: Math.max(0, maxAttempts - challenge.attempts),
            exhausted,
          },
          correlation_ref: correlationRef,
        };
      }

      challenge.consumedAt = new Date(nowFn()).toISOString();
      await pendingChallenges.set(challenge.challengeRef, challenge);
      if (
        challenge.purpose !== "callback_contact" &&
        (!challenge.resolvedFromSessionContact ||
          challenge.boundBookingRefs.length === 0)
      ) {
        return {
          tool: "complete_identity_verification",
          outcome: "rejected",
          error_code: "RESOURCE_NOT_ACCESSIBLE",
          error_message:
            "Verified contact is not bound to any accessible booking, case, or refund in this session.",
          data: {
            contact_verified: true,
            grant_issued: false,
          },
          correlation_ref: correlationRef,
        };
      }
      const issuedAt = new Date(nowFn()).toISOString();
      const grantExpiresAt = new Date(nowFn() + grantTtlMs).toISOString();
      const grantRef = `grant_${randomUUID().slice(0, 12)}`;

      let grant: VoiceIdentityGrant;
      if (options.repository?.isEnabled()) {
        const stored = await options.repository.createIdentityGrant({
          grantRef,
          voiceSessionId,
          purpose: challenge.purpose,
          subjectRef: challenge.principalId,
          actorRole: mapPurposeToActorRole(
            challenge.purpose,
            challenge.actorKind,
          ),
          contactRef: challenge.contactRef,
          maskedDestination: challenge.maskedDestination,
          verifiedMethod: challenge.method,
          accountVerified: challenge.purpose !== "callback_contact",
          allowedResourceRefs: [...challenge.boundBookingRefs],
          expiresAt: grantExpiresAt,
        });
        grant = mapGrantRecordToContract(stored);
      } else {
        grant = {
          grantRef,
          voiceSessionId,
          principalId: challenge.principalId,
          actorKind: challenge.actorKind,
          allowedScopes: [challenge.purpose],
          boundBookingRefs: [...challenge.boundBookingRefs],
          verifiedMethod: challenge.method,
          issuedAt,
          expiresAt: grantExpiresAt,
          revokedAt: null,
        };
        const current = memoryGrants.get(voiceSessionId) ?? [];
        current.unshift(grant);
        memoryGrants.set(voiceSessionId, current);
      }

      return {
        tool: "complete_identity_verification",
        outcome: "ok",
        data: {
          grant,
          callback_only: challenge.purpose === "callback_contact",
        },
        correlation_ref: correlationRef,
      };
    },

    async resolveActiveGrant(
      voiceSessionId: string,
      principalGrantRef?: string,
    ): Promise<VoiceIdentityGrant | null> {
      const grants = await listAllGrants(voiceSessionId);
      const nowMs = nowFn();
      const active = grants.filter(
        (g) => g.revokedAt === null && Date.parse(g.expiresAt) > nowMs,
      );
      if (principalGrantRef) {
        return active.find((g) => g.grantRef === principalGrantRef) ?? null;
      }
      return active[0] ?? null;
    },

    assertGrantScope,

    async listCallbackContacts(
      voiceSessionId: string,
    ): Promise<readonly VoiceCallbackContactCandidate[]> {
      const contacts = await options.listSessionContacts(voiceSessionId);
      return contacts.map((contact) => ({
        contactRef: contact.contactRef,
        source: contact.source,
        maskedPhone: maskPhoneNumber(contact.phone),
        callbackOnly: contact.callbackOnly,
        identityVerified: contact.identityVerified,
        expiresAt: contact.expiresAt,
      }));
    },
  };
}
