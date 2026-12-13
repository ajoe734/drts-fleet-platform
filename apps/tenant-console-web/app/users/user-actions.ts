import type {
  IdentityContext,
  ResourceActionDescriptor,
  TenantInvitationView,
  TenantUserRoleRecord,
} from "@drts/contracts";
import { ApiClientError } from "@drts/api-client";
import { type Locale, t } from "@/lib/translations";

export type TenantUserMutationAction =
  | "invite"
  | "update_role"
  | "suspend"
  | "resend_invitation";

export type TenantUserActionKind = TenantUserMutationAction | "refresh";

export type TenantUserActionResult =
  | {
      ok: true;
      action: TenantUserMutationAction;
      message: string;
      user?: TenantUserRoleRecord;
      invitation?: TenantInvitationView | null;
    }
  | {
      ok: false;
      action: TenantUserMutationAction;
      code: string;
      message: string;
    };

export type TenantUserActionErrorInfo = {
  code: string;
  message: string;
};

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function isTenantAdminRoleCode(roleCode: string): boolean {
  const normalized = roleCode.trim().toLowerCase();
  return (
    normalized === "tc_admin" ||
    normalized === "tenant_admin" ||
    normalized === "admin"
  );
}

export function normalizeTenantUserAction(
  action: string,
): TenantUserActionKind | null {
  switch (action) {
    case "invite":
    case "create_user":
    case "create_tenant_user":
      return "invite";
    case "update_role":
    case "role":
    case "update_tenant_role":
      return "update_role";
    case "suspend":
      return "suspend";
    case "resend_invitation":
    case "resend_invite":
      return "resend_invitation";
    case "refresh":
      return "refresh";
    default:
      return null;
  }
}

export function isTenantUserMutationAction(
  action: string,
): action is TenantUserMutationAction {
  const normalized = normalizeTenantUserAction(action);
  return normalized !== null && normalized !== "refresh";
}

export function canManageTenantUsers(
  identity: IdentityContext | null,
): boolean {
  if (!identity) {
    return false;
  }
  if (
    identity.realm === "platform" ||
    identity.realm === "system" ||
    identity.actorType === "platform_admin" ||
    identity.actorType === "system" ||
    identity.roleFamilies?.includes("platform")
  ) {
    return true;
  }
  return (
    Array.isArray(identity.scopes) && identity.scopes.includes("tenant:write")
  );
}

export function resolvePageAvailableActions(
  supplied: ResourceActionDescriptor[],
  identity: IdentityContext | null,
): ResourceActionDescriptor[] {
  if (supplied.length > 0) {
    return supplied;
  }

  const canManage = canManageTenantUsers(identity);
  return [
    {
      action: "invite",
      enabled: canManage,
      ...(canManage ? {} : { disabledReasonCode: "AUTH_SCOPE_DENIED" }),
      riskLevel: "medium",
    },
    {
      action: "refresh",
      enabled: true,
      riskLevel: "low",
    },
  ];
}

export function resolveUserRowActions(
  user: TenantUserRoleRecord & {
    availableActions?: ResourceActionDescriptor[];
  },
  identity: IdentityContext | null,
): ResourceActionDescriptor[] {
  if (Array.isArray(user.availableActions) && user.availableActions.length > 0) {
    return user.availableActions;
  }

  const canManage = canManageTenantUsers(identity);
  const actions: ResourceActionDescriptor[] = [];

  if (user.status === "invited") {
    actions.push({
      action: "resend_invitation",
      enabled: canManage,
      ...(canManage ? {} : { disabledReasonCode: "AUTH_SCOPE_DENIED" }),
      riskLevel: "low",
    });
  }

  actions.push({
    action: "update_role",
    enabled: canManage,
    ...(canManage ? {} : { disabledReasonCode: "AUTH_SCOPE_DENIED" }),
    riskLevel: "medium",
  });

  if (!canManage) {
    actions.push({
      action: "suspend",
      enabled: false,
      disabledReasonCode: "AUTH_SCOPE_DENIED",
      riskLevel: "high",
    });
  } else if (user.status === "suspended") {
    actions.push({
      action: "suspend",
      enabled: false,
      disabledReasonCode: "USER_ALREADY_SUSPENDED",
      riskLevel: "high",
    });
  } else {
    actions.push({
      action: "suspend",
      enabled: true,
      riskLevel: "high",
    });
  }

  return actions;
}

export function isLastActiveTenantAdmin(
  user: TenantUserRoleRecord,
  allUsers: readonly TenantUserRoleRecord[],
): boolean {
  if (!isTenantAdminRoleCode(user.roleCode) || user.status !== "active") {
    return false;
  }

  const otherActiveAdmins = allUsers.filter(
    (candidate) =>
      candidate.userId !== user.userId &&
      isTenantAdminRoleCode(candidate.roleCode) &&
      candidate.status === "active",
  );
  return otherActiveAdmins.length === 0;
}

export function isSelfTenantUser(
  user: TenantUserRoleRecord,
  identity: IdentityContext | null,
): boolean {
  const actorId = identity?.actorId?.trim();
  if (!actorId) {
    return false;
  }
  return (
    actorId === user.userId ||
    actorId.toLowerCase() === user.email.trim().toLowerCase()
  );
}

export function validateInviteInput(input: {
  email: string;
  displayName: string;
  roleCode: string;
}):
  | {
      ok: true;
      value: { email: string; displayName: string; roleCode: string };
    }
  | { ok: false; code: string; messageKey: string } {
  const email = input.email.trim().toLowerCase();
  const displayName = input.displayName.trim();
  const roleCode = input.roleCode.trim();

  if (!email) {
    return {
      ok: false,
      code: "VALIDATION_ERROR",
      messageKey: "users.mutation.validation.emailRequired",
    };
  }
  if (!EMAIL_PATTERN.test(email)) {
    return {
      ok: false,
      code: "VALIDATION_ERROR",
      messageKey: "users.mutation.validation.emailInvalid",
    };
  }
  if (!displayName) {
    return {
      ok: false,
      code: "VALIDATION_ERROR",
      messageKey: "users.mutation.validation.displayNameRequired",
    };
  }
  if (!roleCode) {
    return {
      ok: false,
      code: "VALIDATION_ERROR",
      messageKey: "users.mutation.validation.roleRequired",
    };
  }

  return {
    ok: true,
    value: { email, displayName, roleCode },
  };
}

export function validateUpdateRoleInput(input: {
  userId: string;
  roleCode: string;
}):
  | { ok: true; value: { userId: string; roleCode: string } }
  | { ok: false; code: string; messageKey: string } {
  const userId = input.userId.trim();
  const roleCode = input.roleCode.trim();

  if (!userId) {
    return {
      ok: false,
      code: "VALIDATION_ERROR",
      messageKey: "users.mutation.validation.userRequired",
    };
  }
  if (!roleCode) {
    return {
      ok: false,
      code: "VALIDATION_ERROR",
      messageKey: "users.mutation.validation.roleRequired",
    };
  }

  return { ok: true, value: { userId, roleCode } };
}

export function validateSuspendInput(input: {
  userId: string;
  roleCode: string;
}):
  | { ok: true; value: { userId: string; roleCode: string } }
  | { ok: false; code: string; messageKey: string } {
  return validateUpdateRoleInput(input);
}

export function validateResendInvitationInput(input: {
  userId: string;
}):
  | { ok: true; value: { userId: string } }
  | { ok: false; code: string; messageKey: string } {
  const userId = input.userId.trim();
  if (!userId) {
    return {
      ok: false,
      code: "VALIDATION_ERROR",
      messageKey: "users.mutation.validation.userRequired",
    };
  }
  return { ok: true, value: { userId } };
}

export function isNextRedirectError(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return false;
  }
  const candidate = error as { digest?: unknown; message?: unknown };
  if (
    typeof candidate.digest === "string" &&
    candidate.digest.startsWith("NEXT_REDIRECT")
  ) {
    return true;
  }
  if (
    typeof candidate.message === "string" &&
    candidate.message.startsWith("NEXT_REDIRECT:")
  ) {
    return true;
  }
  return false;
}

type ExtractedApiError = {
  code: string;
  statusCode: number | null;
  apiMessage: string | null;
};

function isApiClientErrorLike(error: unknown): error is {
  statusCode: number;
  code: string;
  apiMessage: string;
  rawBody?: string;
} {
  if (error instanceof ApiClientError) {
    return true;
  }
  if (!error || typeof error !== "object") {
    return false;
  }
  const candidate = error as Record<string, unknown>;
  return (
    candidate.name === "ApiClientError" &&
    typeof candidate.statusCode === "number" &&
    typeof candidate.code === "string" &&
    typeof candidate.apiMessage === "string"
  );
}

function parseJsonErrorPayload(rawBody: string): {
  code: string | null;
  apiMessage: string | null;
} | null {
  if (!rawBody.trim()) {
    return null;
  }
  try {
    const parsed = JSON.parse(rawBody) as {
      error?: { code?: unknown; message?: unknown };
      code?: unknown;
      message?: unknown;
    };
    const code =
      typeof parsed.error?.code === "string"
        ? parsed.error.code.trim()
        : typeof parsed.code === "string"
          ? parsed.code.trim()
          : null;
    const apiMessage =
      typeof parsed.error?.message === "string"
        ? parsed.error.message.trim()
        : typeof parsed.message === "string"
          ? parsed.message.trim()
          : null;
    if (code || apiMessage) {
      return { code: code || null, apiMessage: apiMessage || null };
    }
  } catch {
    return null;
  }
  return null;
}

export function extractApiErrorDetails(error: unknown): ExtractedApiError {
  if (isApiClientErrorLike(error)) {
    const directCode = error.code.trim() || `HTTP_${error.statusCode}`;
    const directMessage = error.apiMessage.trim() || null;
    if (/^HTTP_\d+$/.test(directCode) && typeof error.rawBody === "string") {
      const fromRaw = parseJsonErrorPayload(error.rawBody);
      if (fromRaw?.code) {
        return {
          code: fromRaw.code,
          statusCode: error.statusCode,
          apiMessage: fromRaw.apiMessage ?? directMessage,
        };
      }
    }
    return {
      code: directCode,
      statusCode: error.statusCode,
      apiMessage: directMessage,
    };
  }

  if (error instanceof Error) {
    const match = error.message.match(/^API error (\d+):\s*([\s\S]+)$/);
    if (match) {
      const statusCode = Number(match[1]);
      const rawBody = match[2] ?? "";
      const fromRaw = parseJsonErrorPayload(rawBody);
      if (fromRaw) {
        return {
          code:
            fromRaw.code ??
            (Number.isNaN(statusCode) ? "UNKNOWN_ERROR" : `HTTP_${statusCode}`),
          statusCode: Number.isNaN(statusCode) ? null : statusCode,
          apiMessage: fromRaw.apiMessage,
        };
      }
      return {
        code: Number.isNaN(statusCode) ? "UNKNOWN_ERROR" : `HTTP_${statusCode}`,
        statusCode: Number.isNaN(statusCode) ? null : statusCode,
        apiMessage: rawBody.trim() || null,
      };
    }

    return {
      code: "UNKNOWN_ERROR",
      statusCode: null,
      apiMessage: error.message.trim() || null,
    };
  }

  return {
    code: "UNKNOWN_ERROR",
    statusCode: null,
    apiMessage: null,
  };
}

export function mapTenantUserActionError(
  error: unknown,
  action: TenantUserMutationAction,
  locale: Locale,
): TenantUserActionErrorInfo {
  const { code, statusCode, apiMessage } = extractApiErrorDetails(error);
  const normalizedCode = code.toUpperCase();

  switch (normalizedCode) {
    case "TENANT_USER_EXISTS":
      return {
        code: normalizedCode,
        message: t("users.mutation.error.duplicateInvite", locale),
      };
    case "TENANT_LAST_ADMIN_REQUIRED":
    case "CANNOT_REMOVE_LAST_ADMIN":
      return {
        code: normalizedCode,
        message: t("users.mutation.error.lastAdminRequired", locale),
      };
    case "TENANT_SELF_ROLE_CHANGE_DENIED":
      return {
        code: normalizedCode,
        message: t("users.mutation.error.selfRoleChangeDenied", locale),
      };
    case "SELF_ELEVATION_FORBIDDEN":
      return {
        code: normalizedCode,
        message: t("users.mutation.error.selfElevationForbidden", locale),
      };
    case "STEP_UP_REQUIRED":
      return {
        code: normalizedCode,
        message: t("users.mutation.error.stepUpRequired", locale),
      };
    case "AUTH_SCOPE_DENIED":
    case "AUTH_REALM_DENIED":
    case "TENANT_SCOPE_MISMATCH":
    case "FORBIDDEN":
      return {
        code: normalizedCode,
        message: t("users.mutation.error.permissionDenied", locale),
      };
    case "AUTHENTICATION_REQUIRED":
    case "AUTH_REQUIRED":
      return {
        code: normalizedCode,
        message: t("users.mutation.error.authRequired", locale),
      };
    case "TENANT_INVITATION_NOT_PENDING":
      return {
        code: normalizedCode,
        message: t("users.mutation.error.invitationNotPending", locale),
      };
    case "IDENTITY_AUTHORITY_UNAVAILABLE":
      return {
        code: normalizedCode,
        message: t("users.mutation.error.identityAuthorityUnavailable", locale),
      };
    case "TENANT_USER_NOT_FOUND":
      return {
        code: normalizedCode,
        message: t("users.mutation.error.userNotFound", locale),
      };
    case "TENANT_ROLE_UNSUPPORTED":
      return {
        code: normalizedCode,
        message: t("users.mutation.error.roleUnsupported", locale),
      };
    case "VALIDATION_ERROR":
    case "INVALID_INPUT":
      return {
        code: normalizedCode,
        message: apiMessage
          ? t("users.mutation.error.validationDetail", locale, {
              detail: apiMessage,
            })
          : t("users.mutation.error.validationFailed", locale),
      };
    default:
      break;
  }

  if (statusCode === 403) {
    return {
      code: normalizedCode,
      message: t("users.mutation.error.permissionDenied", locale),
    };
  }
  if (statusCode === 401) {
    return {
      code: normalizedCode,
      message: t("users.mutation.error.authRequired", locale),
    };
  }
  if (statusCode === 400) {
    return {
      code: normalizedCode,
      message: apiMessage
        ? t("users.mutation.error.validationDetail", locale, {
            detail: apiMessage,
          })
        : t("users.mutation.error.validationFailed", locale),
    };
  }

  return {
    code: normalizedCode,
    message: apiMessage
      ? t("users.mutation.error.actionFailedDetail", locale, {
          action: t(`users.action.${actionKeySegment(action)}`, locale),
          detail: apiMessage,
        })
      : t("users.mutation.error.generic", locale),
  };
}

function actionKeySegment(action: TenantUserMutationAction): string {
  switch (action) {
    case "invite":
      return "invite";
    case "update_role":
      return "updateRole";
    case "suspend":
      return "suspend";
    case "resend_invitation":
      return "resendInvite";
  }
}
