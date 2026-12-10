"use client";

import {
  useEffect,
  useId,
  useRef,
  useState,
  useTransition,
  type CSSProperties,
  type FormEvent,
} from "react";
import { useRouter } from "next/navigation";
import type {
  ResourceActionDescriptor,
  TenantRoleCatalogRecord,
  TenantUserRoleRecord,
} from "@drts/contracts";
import { CanvasBtn, CanvasPill, buildCanvasTheme } from "@drts/ui-web";
import { type Locale, t } from "@/lib/translations";
import {
  inviteTenantUserAction,
  resendTenantInvitationAction,
  suspendTenantUserAction,
  updateTenantUserRoleAction,
} from "./actions";
import type {
  TenantUserActionResult,
  TenantUserMutationAction,
} from "./user-actions";

const th = buildCanvasTheme({
  surface: "tenant",
  dark: true,
  density: "compact",
});

const dialogStyle: CSSProperties = {
  width: "min(500px, calc(100vw - 32px))",
  maxHeight: "calc(100dvh - 32px)",
  overflow: "auto",
  boxSizing: "border-box",
  borderRadius: 12,
  border: `1px solid ${th.border}`,
  padding: 22,
  background: th.surface,
  color: th.text,
  fontFamily: th.fontFamily,
};

const fieldStyle: CSSProperties = {
  width: "100%",
  minHeight: 36,
  padding: "7px 10px",
  boxSizing: "border-box",
  borderRadius: 8,
  border: `1px solid ${th.border}`,
  background: th.bgRaised,
  color: th.text,
  fontSize: 13,
  fontFamily: th.fontFamily,
};

const labelStyle: CSSProperties = {
  display: "grid",
  gap: 6,
  fontSize: 12,
  fontWeight: 600,
  color: th.text,
};

const summaryBoxStyle: CSSProperties = {
  display: "grid",
  gap: 4,
  padding: "10px 12px",
  borderRadius: 8,
  border: `1px solid ${th.border}`,
  background: th.surfaceLo,
  fontSize: 12,
};

const hintBoxStyle: CSSProperties = {
  padding: "10px 12px",
  borderRadius: 8,
  border: `1px solid ${th.warn}`,
  background: th.surfaceLo,
  color: th.warn,
  fontSize: 12,
  lineHeight: 1.5,
};

const errorBoxStyle: CSSProperties = {
  display: "grid",
  gap: 6,
  padding: "10px 12px",
  borderRadius: 8,
  border: `1px solid ${th.danger}`,
  background: th.surfaceLo,
  color: th.danger,
  fontSize: 12.5,
  lineHeight: 1.5,
};

const successBoxStyle: CSSProperties = {
  display: "grid",
  gap: 6,
  padding: "10px 12px",
  borderRadius: 8,
  border: `1px solid ${th.success}`,
  background: th.surfaceLo,
  color: th.success,
  fontSize: 12.5,
  lineHeight: 1.5,
};

const monoMetaStyle: CSSProperties = {
  fontFamily: th.monoFamily,
  fontSize: 11,
  color: th.textMuted,
};

const footerStyle: CSSProperties = {
  display: "flex",
  justifyContent: "flex-end",
  gap: 8,
  marginTop: 18,
};

export interface UserActionControlProps {
  descriptor: ResourceActionDescriptor;
  actionKind: TenantUserMutationAction;
  label: string;
  title: string;
  icon?: "plus" | "refresh" | "warn" | "ext" | undefined;
  size?: "xs" | "sm" | "md";
  locale: Locale;
  user?: TenantUserRoleRecord | undefined;
  assignableRoles: TenantRoleCatalogRecord[];
  isLastActiveAdmin?: boolean | undefined;
  isSelf?: boolean | undefined;
}

function defaultInviteRoleCode(
  assignableRoles: TenantRoleCatalogRecord[],
): string {
  const viewer = assignableRoles.find(
    (role) => role.roleCode === "tenant_viewer",
  );
  return viewer?.roleCode ?? assignableRoles[0]?.roleCode ?? "tenant_viewer";
}

function submitLabelKey(
  actionKind: TenantUserMutationAction,
  pending: boolean,
): string {
  if (pending) {
    return "users.modal.submitting";
  }
  switch (actionKind) {
    case "invite":
      return "users.modal.submit.invite";
    case "update_role":
      return "users.modal.submit.updateRole";
    case "suspend":
      return "users.modal.submit.suspend";
    case "resend_invitation":
      return "users.modal.submit.resendInvite";
  }
}

export async function dispatchTenantUserAction(
  actionKind: TenantUserMutationAction,
  formData: FormData,
): Promise<TenantUserActionResult> {
  switch (actionKind) {
    case "invite":
      return inviteTenantUserAction(formData);
    case "update_role":
      return updateTenantUserRoleAction(formData);
    case "suspend":
      return suspendTenantUserAction(formData);
    case "resend_invitation":
      return resendTenantInvitationAction(formData);
  }
}

export function UserActionControl({
  descriptor,
  actionKind,
  label,
  title,
  icon,
  size = "sm",
  locale,
  user,
  assignableRoles,
  isLastActiveAdmin = false,
  isSelf = false,
}: UserActionControlProps) {
  const router = useRouter();
  const titleId = useId();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [open, setOpen] = useState(false);
  const [pending, startTransition] = useTransition();
  const [result, setResult] = useState<TenantUserActionResult | null>(null);

  const danger =
    descriptor.riskLevel === "high" || actionKind === "suspend";
  const variant =
    descriptor.riskLevel === "medium" || actionKind === "invite"
      ? "primary"
      : "secondary";

  useEffect(() => {
    if (open && dialogRef.current && !dialogRef.current.open) {
      dialogRef.current.showModal?.();
    }
  }, [open]);

  const roleOptions: TenantRoleCatalogRecord[] =
    user &&
    !assignableRoles.some((role) => role.roleCode === user.roleCode)
      ? [
          ...assignableRoles,
          {
            roleCode: user.roleCode,
            displayName: user.roleCode,
            description: "",
            assignable: false,
          },
        ]
      : assignableRoles;

  const handleClose = () => {
    if (pending) return;
    dialogRef.current?.close?.();
    setOpen(false);
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pending || result?.ok) return;
    const formData = new FormData(event.currentTarget);
    setResult(null);

    startTransition(async () => {
      try {
        const saved = await dispatchTenantUserAction(actionKind, formData);
        setResult(saved);
        if (saved.ok) {
          router.refresh();
        }
      } catch {
        setResult({
          ok: false,
          action: actionKind,
          code: "UNKNOWN_ERROR",
          message: t("users.mutation.error.generic", locale),
        });
      }
    });
  };

  return (
    <>
      <span title={title}>
        <CanvasBtn
          theme={th}
          size={size}
          variant={danger ? "secondary" : variant}
          danger={danger}
          disabled={!descriptor.enabled}
          icon={icon}
          data-drt-operation={`tenant-user-${actionKind}`}
          onClick={() => {
            if (!descriptor.enabled) return;
            setResult(null);
            setOpen(true);
          }}
        >
          {label}
        </CanvasBtn>
      </span>

      {open ? (
        <dialog
          ref={dialogRef}
          aria-labelledby={titleId}
          onCancel={(event) => {
            if (pending) {
              event.preventDefault();
            } else {
              setOpen(false);
            }
          }}
          style={dialogStyle}
        >
          <h2
            id={titleId}
            style={{
              margin: "0 0 12px",
              fontSize: 16,
              fontWeight: 700,
              color: th.text,
            }}
          >
            {label}
            {user ? ` · ${user.displayName}` : ""}
          </h2>

          <form onSubmit={handleSubmit} style={{ display: "grid", gap: 14 }}>
            {user ? (
              <div style={summaryBoxStyle}>
                <div style={{ fontWeight: 600, color: th.text }}>
                  {user.displayName}
                </div>
                <div style={monoMetaStyle}>{user.email}</div>
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                  <CanvasPill theme={th} tone="info">
                    {user.roleCode}
                  </CanvasPill>
                  <CanvasPill
                    theme={th}
                    tone={
                      user.status === "active"
                        ? "success"
                        : user.status === "invited"
                          ? "warn"
                          : "neutral"
                    }
                  >
                    {user.status}
                  </CanvasPill>
                </div>
              </div>
            ) : null}

            {(actionKind === "update_role" || actionKind === "suspend") &&
            isLastActiveAdmin ? (
              <div style={hintBoxStyle}>
                {t("users.modal.guard.lastAdmin", locale)}
              </div>
            ) : null}

            {(actionKind === "update_role" || actionKind === "suspend") &&
            isSelf ? (
              <div style={hintBoxStyle}>
                {t("users.modal.guard.selfChange", locale)}
              </div>
            ) : null}

            <fieldset
              disabled={pending || Boolean(result?.ok)}
              style={{
                border: 0,
                padding: 0,
                margin: 0,
                display: "grid",
                gap: 12,
              }}
            >
              {actionKind === "invite" ? (
                <>
                  <label style={labelStyle}>
                    <span>{t("users.modal.field.email", locale)} *</span>
                    <input
                      name="email"
                      type="email"
                      required
                      autoComplete="email"
                      placeholder={t(
                        "users.modal.field.emailPlaceholder",
                        locale,
                      )}
                      style={fieldStyle}
                    />
                  </label>
                  <label style={labelStyle}>
                    <span>{t("users.modal.field.displayName", locale)} *</span>
                    <input
                      name="displayName"
                      type="text"
                      required
                      placeholder={t(
                        "users.modal.field.displayNamePlaceholder",
                        locale,
                      )}
                      style={fieldStyle}
                    />
                  </label>
                  <label style={labelStyle}>
                    <span>{t("users.modal.field.role", locale)} *</span>
                    <select
                      name="roleCode"
                      required
                      defaultValue={defaultInviteRoleCode(assignableRoles)}
                      style={fieldStyle}
                    >
                      {roleOptions.length > 0 ? (
                        roleOptions.map((role) => (
                          <option key={role.roleCode} value={role.roleCode}>
                            {role.displayName} ({role.roleCode})
                          </option>
                        ))
                      ) : (
                        <option value="tenant_viewer">tenant_viewer</option>
                      )}
                    </select>
                  </label>
                </>
              ) : null}

              {actionKind === "update_role" && user ? (
                <>
                  <input type="hidden" name="userId" value={user.userId} />
                  <label style={labelStyle}>
                    <span>{t("users.modal.field.newRole", locale)} *</span>
                    <select
                      name="roleCode"
                      required
                      defaultValue={user.roleCode}
                      style={fieldStyle}
                    >
                      {roleOptions.map((role) => (
                        <option key={role.roleCode} value={role.roleCode}>
                          {role.displayName} ({role.roleCode})
                        </option>
                      ))}
                    </select>
                  </label>
                  <p
                    style={{
                      margin: 0,
                      fontSize: 12,
                      color: th.textMuted,
                      lineHeight: 1.5,
                    }}
                  >
                    {t("users.modal.confirm.updateRole", locale)}
                  </p>
                </>
              ) : null}

              {actionKind === "suspend" && user ? (
                <>
                  <input type="hidden" name="userId" value={user.userId} />
                  <input type="hidden" name="roleCode" value={user.roleCode} />
                  <p
                    style={{
                      margin: 0,
                      fontSize: 12.5,
                      color: th.text,
                      lineHeight: 1.6,
                    }}
                  >
                    {t("users.modal.confirm.suspend", locale, {
                      name: user.displayName,
                      email: user.email,
                    })}
                  </p>
                </>
              ) : null}

              {actionKind === "resend_invitation" && user ? (
                <>
                  <input type="hidden" name="userId" value={user.userId} />
                  <p
                    style={{
                      margin: 0,
                      fontSize: 12.5,
                      color: th.text,
                      lineHeight: 1.6,
                    }}
                  >
                    {t("users.modal.confirm.resendInvite", locale, {
                      email: user.email,
                    })}
                  </p>
                </>
              ) : null}
            </fieldset>

            {result ? (
              result.ok ? (
                <div role="status" style={successBoxStyle}>
                  <div>{result.message}</div>
                  {result.invitation ? (
                    <div style={monoMetaStyle}>
                      {t("users.modal.invitationDeliveryMeta", locale, {
                        status: result.invitation.deliveryStatus,
                        expiresAt: result.invitation.expiresAt,
                      })}
                    </div>
                  ) : null}
                </div>
              ) : (
                <div role="alert" style={errorBoxStyle}>
                  <div>{result.message}</div>
                  <div style={monoMetaStyle}>{result.code}</div>
                </div>
              )
            ) : null}

            <div style={footerStyle}>
              <CanvasBtn
                theme={th}
                size="sm"
                variant="secondary"
                type="button"
                disabled={pending}
                onClick={handleClose}
              >
                {t(
                  result?.ok ? "users.modal.close" : "users.modal.cancel",
                  locale,
                )}
              </CanvasBtn>
              {!result?.ok ? (
                <CanvasBtn
                  theme={th}
                  size="sm"
                  variant={danger ? "secondary" : "primary"}
                  danger={danger}
                  type="submit"
                  disabled={pending}
                >
                  {t(submitLabelKey(actionKind, pending), locale)}
                </CanvasBtn>
              ) : null}
            </div>
          </form>
        </dialog>
      ) : null}
    </>
  );
}
