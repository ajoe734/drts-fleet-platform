"use server";

import { revalidatePath } from "next/cache";
import type {
  TenantInvitationView,
  TenantUserRoleRecord,
} from "@drts/contracts";
import { getTenantClient } from "@/lib/api-client";
import { getServerLocale } from "@/lib/server-locale";
import { t } from "@/lib/translations";
import {
  isNextRedirectError,
  mapTenantUserActionError,
  type TenantUserActionResult,
  validateInviteInput,
  validateResendInvitationInput,
  validateSuspendInput,
  validateUpdateRoleInput,
} from "./user-actions";

function readField(formData: FormData, key: string): string {
  const raw = formData.get(key);
  return typeof raw === "string" ? raw : "";
}

function isTenantUserRoleRecord(value: unknown): value is TenantUserRoleRecord {
  if (!value || typeof value !== "object") {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.userId === "string" &&
    typeof candidate.email === "string" &&
    typeof candidate.roleCode === "string" &&
    typeof candidate.status === "string"
  );
}

function isTenantInvitationView(value: unknown): value is TenantInvitationView {
  if (!value || typeof value !== "object") {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.invitationId === "string" &&
    typeof candidate.deliveryStatus === "string" &&
    typeof candidate.expiresAt === "string"
  );
}

export async function inviteTenantUserAction(
  formData: FormData,
): Promise<TenantUserActionResult> {
  const locale = await getServerLocale();
  const validation = validateInviteInput({
    email: readField(formData, "email"),
    displayName: readField(formData, "displayName"),
    roleCode: readField(formData, "roleCode"),
  });

  if (!validation.ok) {
    return {
      ok: false,
      action: "invite",
      code: validation.code,
      message: t(validation.messageKey, locale),
    };
  }

  try {
    const client = await getTenantClient();
    const created = await client.createTenantUser(validation.value);
    const createdRecord = isTenantUserRoleRecord(created) ? created : undefined;
    const rawInvitation =
      created && typeof created === "object" && "invitation" in created
        ? (created as { invitation?: unknown }).invitation
        : null;
    const invitation = isTenantInvitationView(rawInvitation)
      ? rawInvitation
      : null;

    revalidatePath("/users");
    revalidatePath("/audit");

    return {
      ok: true,
      action: "invite",
      message: t("users.mutation.success.invite", locale, {
        email: createdRecord?.email ?? validation.value.email,
      }),
      ...(createdRecord ? { user: createdRecord } : {}),
      invitation,
    };
  } catch (error) {
    if (isNextRedirectError(error)) {
      throw error;
    }
    const mapped = mapTenantUserActionError(error, "invite", locale);
    return {
      ok: false,
      action: "invite",
      code: mapped.code,
      message: mapped.message,
    };
  }
}

export async function updateTenantUserRoleAction(
  formData: FormData,
): Promise<TenantUserActionResult> {
  const locale = await getServerLocale();
  const validation = validateUpdateRoleInput({
    userId: readField(formData, "userId"),
    roleCode: readField(formData, "roleCode"),
  });

  if (!validation.ok) {
    return {
      ok: false,
      action: "update_role",
      code: validation.code,
      message: t(validation.messageKey, locale),
    };
  }

  try {
    const client = await getTenantClient();
    const updated = await client.updateTenantRole(
      encodeURIComponent(validation.value.userId),
      {
        roleCode: validation.value.roleCode,
      },
    );
    const updatedRecord = isTenantUserRoleRecord(updated) ? updated : undefined;

    revalidatePath("/users");
    revalidatePath("/audit");

    return {
      ok: true,
      action: "update_role",
      message: t("users.mutation.success.updateRole", locale, {
        roleCode: updatedRecord?.roleCode ?? validation.value.roleCode,
      }),
      ...(updatedRecord ? { user: updatedRecord } : {}),
    };
  } catch (error) {
    if (isNextRedirectError(error)) {
      throw error;
    }
    const mapped = mapTenantUserActionError(error, "update_role", locale);
    return {
      ok: false,
      action: "update_role",
      code: mapped.code,
      message: mapped.message,
    };
  }
}

export async function suspendTenantUserAction(
  formData: FormData,
): Promise<TenantUserActionResult> {
  const locale = await getServerLocale();
  const validation = validateSuspendInput({
    userId: readField(formData, "userId"),
    roleCode: readField(formData, "roleCode"),
  });

  if (!validation.ok) {
    return {
      ok: false,
      action: "suspend",
      code: validation.code,
      message: t(validation.messageKey, locale),
    };
  }

  try {
    const client = await getTenantClient();
    const updated = await client.updateTenantRole(
      encodeURIComponent(validation.value.userId),
      {
        roleCode: validation.value.roleCode,
        status: "suspended",
      },
    );
    const updatedRecord = isTenantUserRoleRecord(updated) ? updated : undefined;

    revalidatePath("/users");
    revalidatePath("/audit");

    return {
      ok: true,
      action: "suspend",
      message: t("users.mutation.success.suspend", locale, {
        email: updatedRecord?.email ?? validation.value.userId,
      }),
      ...(updatedRecord ? { user: updatedRecord } : {}),
    };
  } catch (error) {
    if (isNextRedirectError(error)) {
      throw error;
    }
    const mapped = mapTenantUserActionError(error, "suspend", locale);
    return {
      ok: false,
      action: "suspend",
      code: mapped.code,
      message: mapped.message,
    };
  }
}

export async function resendTenantInvitationAction(
  formData: FormData,
): Promise<TenantUserActionResult> {
  const locale = await getServerLocale();
  const validation = validateResendInvitationInput({
    userId: readField(formData, "userId"),
  });

  if (!validation.ok) {
    return {
      ok: false,
      action: "resend_invitation",
      code: validation.code,
      message: t(validation.messageKey, locale),
    };
  }

  try {
    const client = await getTenantClient();
    const rawInvitation = await client.post<TenantInvitationView>(
      `/api/tenant/users/${encodeURIComponent(validation.value.userId)}/invitation/resend`,
    );
    const invitation = isTenantInvitationView(rawInvitation)
      ? rawInvitation
      : null;

    revalidatePath("/users");
    revalidatePath("/audit");

    return {
      ok: true,
      action: "resend_invitation",
      message: t("users.mutation.success.resendInvite", locale),
      invitation,
    };
  } catch (error) {
    if (isNextRedirectError(error)) {
      throw error;
    }
    const mapped = mapTenantUserActionError(error, "resend_invitation", locale);
    return {
      ok: false,
      action: "resend_invitation",
      code: mapped.code,
      message: mapped.message,
    };
  }
}
