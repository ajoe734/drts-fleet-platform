export type Locale = "en" | "zh";

export const sessionGovernanceTranslations = {
  en: {
    sessionsReadDenied:
      "Access Denied (403 Forbidden): Insufficient authority to inspect user session inventory (requires identity:sessions:read).",
    sessionsWriteDenied:
      "Access Denied (403 Forbidden): Insufficient authority to revoke session (requires identity:sessions:write).",
    loadFailed: "Failed to load session inventory",
    revokeFailed: "Session revoke failed",
  },
  zh: {
    sessionsReadDenied:
      "存取被拒 (403 權限不足)：目前角色缺乏檢視工作階段清單授權 (需具備 identity:sessions:read)。",
    sessionsWriteDenied:
      "存取被拒 (403 權限不足)：目前角色缺乏撤銷工作階段授權 (需具備 identity:sessions:write)。",
    loadFailed: "讀取工作階段失敗",
    revokeFailed: "撤銷工作階段失敗",
  },
} as const;

export const breakGlassTranslations = {
  en: {
    surfaceTitle: "Emergency Break-Glass Access",
    activeSessionTitle: "Break-Glass Session Active",
    requestButton: "Request Emergency Access",
    empty: "No emergency access grants found.",
    requestModalTitle: "Request Emergency Break-Glass",
    escalationWarningTitle: "Emergency Privilege Escalation",
    justificationPlaceholder: "e.g., INC-10293 production outage recovery",
    proofReferenceLabel: "Incident Proof Reference",
    proofReferencePlaceholder: "Ticket URL or ID",
    grantModalTitle: "Break-Glass Grant",
    reasonCodeLabel: "Reason Code:",
    postUseAuditLabel: "Post-Use Audit:",
    manageGrant: "Manage Grant",
    nonExpiring: "Non-expiring (pending activation)",
    expiresAt: "Expires At",
  },
  zh: {
    surfaceTitle: "緊急破窗存取 (Break-Glass)",
    activeSessionTitle: "破窗授權生效中",
    requestButton: "申請緊急破窗",
    empty: "尚無緊急破窗授權紀錄",
    requestModalTitle: "申請緊急破窗",
    escalationWarningTitle: "緊急權限升級",
    justificationPlaceholder: "例如：INC-10293 生產環境障礙排除",
    proofReferenceLabel: "事件證明參考 (Proof Reference)",
    proofReferencePlaceholder: "工單連結或編號",
    grantModalTitle: "破窗授權",
    reasonCodeLabel: "理由代碼：",
    postUseAuditLabel: "事後稽核：",
    manageGrant: "管理授權",
    nonExpiring: "不自動到期 (待啟用)",
    expiresAt: "到期時間",
  },
} as const;

export const stepUpTranslations = {
  en: {
    sodViolationTitle: "Segregation of Duties Conflict · Blocked by System",
    stepUpRequiredTitle: "step-up proof or Fresh MFA required",
    getStepUpProof: "Get step-up proof",
    verifyingTitle: "Verifying",
    expiredTitle: "step-up proof expired",
    retry: "Retry",
  },
  zh: {
    sodViolationTitle: "職責分離衝突 · 核准已被系統阻擋",
    stepUpRequiredTitle: "需 step-up proof 或 Fresh MFA",
    getStepUpProof: "取得 step-up proof",
    verifyingTitle: "等待驗證",
    expiredTitle: "step-up proof 已失效",
    retry: "重新取得",
  },
} as const;

export const accessReviewTranslations = {
  en: {
    panel: {
      campaignsSubtitle:
        "Certify, reduce, or remove privileged role bindings before overdue policy auto-revokes access",
      campaignId: "CAMPAIGN ID",
      title: "TITLE",
      realm: "REALM",
      realms: {
        platform: "platform",
        tenant: "tenant",
        partner: "partner",
        operations: "operations",
      },
      reviewer: "REVIEWER",
      deadline: "DEADLINE",
      campaignStatuses: {
        draft: "Draft",
        active: "Active",
        completed: "Completed",
        overdue: "Overdue",
        cancelled: "Cancelled",
      } as Record<string, string>,
      evidenceSubtitle:
        "Audit trail for certified, reduced, or remediated access decisions",
      evidenceId: "EVIDENCE ID",
      actor: "ACTOR",
      target: "TARGET",
      reasonCode: "REASON CODE",
      loggedAt: "LOGGED AT",
      decisions: {
        certify: "Keep",
        reduce: "Reduce",
        remove: "Remove",
        revoke: "Remove",
        defer: "Defer",
        auto_revoke_overdue: "Removed automatically (overdue)",
      } as Record<string, string>,
      titleField: "Campaign Title",
      realmField: "Realm",
      reviewerField: "Reviewer Principal ID",
      reviewerExample: "e.g. user_pa_compliance_lead",
      deadlineField: "Deadline Date",
      create: "Create Campaign",
      creating: "Creating…",
      loadFailed: "Failed to load access reviews",
      createFailed: "Failed to create access review campaign",
      sweepFailed: "Overdue sweep failed",
    },
    actionsHeader: "ACTIONS",
    openItems: "Review accounts",
    drawerTitle: "Accounts under review",
    loading: "Loading accounts…",
    empty: "This campaign lists no accounts.",
    loadFailed: "The accounts could not be loaded. Try again.",
    close: "Close",
    account: "ACCOUNT",
    role: "ROLE",
    status: "STATUS",
    decision: "DECISION",
    becomes: "now",
    decide: { certify: "Keep", reduce: "Reduce", remove: "Remove" },
    confirmTitle: {
      certify: "Keep this role",
      reduce: "Reduce this role",
      remove: "Remove this role",
    },
    effect: {
      certify: "The role stays as it is. The person stays signed in.",
      reduce:
        "The current role ends now and the new role takes its place. The person is signed out and has the new role at the next sign-in.",
      remove:
        "Only this role ends now; other roles of the account stay. The person is signed out.",
      removeMember:
        "This account has no role. Its membership is disabled and the person is signed out.",
    },
    newRole: "New role",
    chooseRole: "Choose the new role",
    newRoleHint:
      "Only roles of the same realm with fewer permissions are listed.",
    note: "Reason (kept in the audit evidence)",
    confirm: "Confirm",
    saving: "Saving…",
    cancel: "Cancel",
    done: {
      certify: "Role kept.",
      reduce: "Role reduced. The person has been signed out.",
      remove: "Role removed. The person has been signed out.",
    },
    reduceBlocked: "Cannot reduce:",
    removeBlocked: "Cannot remove:",
    changeBlocked: "Cannot change:",
    blocked: {
      already_remediated: "this item has already been removed or reduced.",
      environment_managed:
        "this service account's role is set in the environment configuration. Change it there.",
      role_changed:
        "the account's role changed after this review was created. Start a new review.",
      role_ended: "the role has already ended.",
      no_role_binding: "the account has no role to reduce.",
      no_lower_role: "there is no role with fewer permissions in this realm.",
    },
    statuses: {
      pending: "Pending",
      certified: "Kept",
      reduced: "Reduced",
      removed: "Removed",
      overdue: "Overdue",
    },
    errors: {
      stepUp: "Sign in again, then repeat the decision.",
      lastAdmin:
        "This is the last administrator. Give somebody else the administrator role first.",
      environmentManaged:
        "This service account's role is set in the environment configuration. Change it there.",
      roleChanged:
        "The account's role changed after this review was created. Start a new review for its current role.",
      alreadyRemediated: "This item has already been removed or reduced.",
      roleNotAllowed:
        "The new role must belong to the same realm and have fewer permissions than the current one.",
      tenantUnavailable:
        "The tenant's user records cannot be changed right now. The role was left as it is.",
      outdated:
        "Somebody else updated this item. The list has been reloaded; check it and decide again.",
      notReviewer: "Only the campaign's assigned reviewer can decide.",
      unconfirmed:
        "The decision could not be confirmed. The list has been reloaded; check the status before you try again.",
    },
    roles: {
      member: "Member without a role",
      security_admin: "Security Admin",
      tenant_ops_admin: "Tenant Operations Admin",
      tenant_finance_admin: "Tenant Finance Admin",
      tenant_viewer: "Tenant Viewer",
      fleet_partner_admin: "Fleet admin",
      fleet_partner_ops: "Fleet operations",
      fleet_partner_finance: "Fleet finance",
    } as Record<string, string>,
  },
  zh: {
    panel: {
      campaignsSubtitle:
        "請在期限前決定保留、降級或移除，以免逾期後依設定自動撤銷。",
      campaignId: "活動編號",
      title: "名稱",
      realm: "範圍",
      realms: {
        platform: "平台",
        tenant: "租戶",
        partner: "合作夥伴",
        operations: "營運",
      },
      reviewer: "審查人",
      deadline: "期限",
      campaignStatuses: {
        draft: "草稿",
        active: "進行中",
        completed: "已完成",
        overdue: "已逾期",
        cancelled: "已取消",
      } as Record<string, string>,
      evidenceSubtitle: "每一次保留、降級與移除的稽核紀錄",
      evidenceId: "證據編號",
      actor: "決定者",
      target: "對象",
      reasonCode: "理由代碼",
      loggedAt: "記錄時間",
      decisions: {
        certify: "保留",
        reduce: "降級",
        remove: "移除",
        revoke: "移除",
        defer: "暫緩",
        auto_revoke_overdue: "逾期自動移除",
      } as Record<string, string>,
      titleField: "活動名稱",
      realmField: "範圍",
      reviewerField: "審查人帳號編號",
      reviewerExample: "例如 user_pa_compliance_lead",
      deadlineField: "期限",
      create: "建立審查活動",
      creating: "建立中…",
      loadFailed: "無法載入審查活動",
      createFailed: "無法建立審查活動",
      sweepFailed: "逾期掃描失敗",
    },
    actionsHeader: "操作",
    openItems: "審查帳號",
    drawerTitle: "審查中的帳號",
    loading: "載入帳號中…",
    empty: "這個審查活動沒有列出任何帳號。",
    loadFailed: "無法載入帳號，請再試一次。",
    close: "關閉",
    account: "帳號",
    role: "角色",
    status: "狀態",
    decision: "決定",
    becomes: "改為",
    decide: { certify: "保留", reduce: "降級", remove: "移除" },
    confirmTitle: {
      certify: "保留這個角色",
      reduce: "降級這個角色",
      remove: "移除這個角色",
    },
    effect: {
      certify: "角色維持不變，對方不會被登出。",
      reduce:
        "目前的角色立即結束，改為新角色。對方會被登出，下次登入時套用新角色。",
      remove: "只結束這個角色，同帳號的其他角色保留。對方會被登出。",
      removeMember: "這個帳號沒有角色，將停用其成員資格並登出。",
    },
    newRole: "新角色",
    chooseRole: "請選擇新角色",
    newRoleHint: "只列出同一範圍內、權限較少的角色。",
    note: "理由（會留在稽核證據中）",
    confirm: "確認",
    saving: "儲存中…",
    cancel: "取消",
    done: {
      certify: "已保留角色。",
      reduce: "已降級，對方已被登出。",
      remove: "已移除角色，對方已被登出。",
    },
    reduceBlocked: "無法降級：",
    removeBlocked: "無法移除：",
    changeBlocked: "無法變更：",
    blocked: {
      already_remediated: "這筆已經移除或降級。",
      environment_managed: "這個服務帳號的角色由環境設定管理，請修改環境設定。",
      role_changed: "建立審查後，這個帳號的角色已經變更，請重新建立審查。",
      role_ended: "這個角色已經結束。",
      no_role_binding: "這個帳號沒有可降級的角色。",
      no_lower_role: "這個範圍內沒有權限更少的角色。",
    },
    statuses: {
      pending: "待決定",
      certified: "已保留",
      reduced: "已降級",
      removed: "已移除",
      overdue: "已逾期",
    },
    errors: {
      stepUp: "請重新登入，再做一次決定。",
      lastAdmin: "這是最後一位管理員。請先將管理員角色交給其他人。",
      environmentManaged: "這個服務帳號的角色由環境設定管理，請修改環境設定。",
      roleChanged:
        "建立審查後，這個帳號的角色已經變更。請針對目前的角色重新建立審查。",
      alreadyRemediated: "這筆已經移除或降級。",
      roleNotAllowed: "新角色必須屬於同一範圍，而且權限少於目前的角色。",
      tenantUnavailable: "目前無法更改租戶的使用者資料，角色維持不變。",
      outdated: "其他人已更新這筆資料。清單已重新載入，請確認後再決定。",
      notReviewer: "只有這個審查活動指定的審查人可以決定。",
      unconfirmed:
        "無法確認這項決定是否完成。清單已重新載入，請先查看狀態再決定是否重試。",
    },
    roles: {
      member: "沒有角色的成員",
      security_admin: "資安管理員",
      tenant_ops_admin: "租戶營運管理員",
      tenant_finance_admin: "租戶財務管理員",
      tenant_viewer: "租戶檢視者",
      fleet_partner_admin: "車隊管理員",
      fleet_partner_ops: "車隊營運人員",
      fleet_partner_finance: "車隊財務人員",
    } as Record<string, string>,
  },
} as const;

export function getSessionGovernanceCopy(locale: Locale) {
  return sessionGovernanceTranslations[locale === "en" ? "en" : "zh"];
}

export function getBreakGlassCopy(locale: Locale) {
  return breakGlassTranslations[locale === "en" ? "en" : "zh"];
}

export function getStepUpCopy(locale: Locale) {
  return stepUpTranslations[locale === "en" ? "en" : "zh"];
}

export function getAccessReviewCopy(locale: Locale) {
  return accessReviewTranslations[locale];
}
