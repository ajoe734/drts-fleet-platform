# Runbook: Privileged Access Review Campaigns and Remediation (`IAM-GOV-001`)

- **Status**: Production Operational Runbook
- **Owner**: `Gemini2`
- **Reviewer**: `Claude`
- **Reference**: `docs/02-architecture/stage1-5-identity-access-account-security-hardening-plan-20260801.md`

---

## 1. Overview

Privileged access review campaigns ensure that all administrative and high-privilege memberships, roles, and access credentials across platform, tenant, partner, and operations realms are periodically certified by assigned scope owners. Uncertified or excessive access must be remediated via role reduction or complete access removal, triggering immediate session revocation and producing immutable audit evidence.

---

## 2. Access Review Campaign Lifecycle

### 2.1 Campaign Creation & Durable Scope Ownership

Campaigns can be created for specific realms (`platform`, `tenant`, `partner`, `operations`) or bounded to a specific tenant (`tenantId`).

- **Durable Campaign Record**: Each campaign specifies:
  - `campaignId`: Durable unique campaign identifier (`arc_...`).
  - `title`: Descriptive campaign title (e.g. `2026 Q3 Privileged Tenant Access Review`).
  - `realm`: Scope boundary (`platform` | `tenant` | `partner` | `operations`).
  - `tenantId`: Optional tenant boundary filter.
  - `reviewerPrincipalId`: Principal ID of the designated reviewer/owner responsible for certification.
  - `deadlineAt`: ISO timestamp deadline for certification completion.
  - `overduePolicy`: `alert_only` or `auto_revoke`.
  - `status`: `draft` | `active` | `completed` | `overdue` | `cancelled`.

### 2.2 Review Item Auto-Population

Upon campaign creation, all active memberships and role bindings within the defined scope are automatically enumerated into review items (`ar_...`). Each item records:

- Target principal ID (`targetPrincipalId`)
- Target membership ID & role binding ID
- Target role code (`roleCode`)
- Current review status (`pending`, `certified`, `reduced`, `removed`, `overdue`)
- Optimistic concurrency version (`version`)
- What can be decided right now (`remediation`, computed on every read and never stored): `reducibleRoleCodes`, and the reason when `remove` or `reduce` is not possible

The `operations` campaign realm matches memberships stored with realm `ops` (campaign, API and DB keep `operations`). Every effective role binding becomes its own item. When no active membership is in scope the campaign has zero items; it never falls back to listing all principals, so an overdue `auto_revoke` sweep affects no one.

---

## 3. Certification & Remediation Workflow

Reviewers interact with access reviews via `/api/platform-admin/access-reviews` or `/api/identity/access-reviews`.

### 3.1 Certification Options

| Decision            | Action Taken                                                                                    | Target Role State          | Session State           |
| ------------------- | ----------------------------------------------------------------------------------------------- | -------------------------- | ----------------------- |
| `certify`           | Confirms current access is legitimate and necessary.                                            | Retained                   | Unchanged               |
| `reduce`            | Ends the reviewed role and creates the role in `reducedRoleCode`.                               | Replaced by the lower role | **Immediately Revoked** |
| `remove` / `revoke` | Ends the reviewed role only. An item without a role (`member`) disables the membership instead. | Ended                      | **Immediately Revoked** |
| `defer`             | Defers review decision for re-evaluation before campaign deadline.                              | Pending                    | Unchanged               |

Ending a role sets `validTo`; the row stays. Other roles of the same account are not touched, except that an active temporary grant of the _same_ role is ended too, because it would keep handing the role out.

**Where a login takes its role from.** The decision changes the record each login reads:

| Realm                    | Login reads                      | Changed by the decision                                                          |
| ------------------------ | -------------------------------- | -------------------------------------------------------------------------------- |
| `platform`, `operations` | `iam.identity_role_bindings`     | The binding                                                                      |
| `partner` (fleet)        | `iam.identity_role_bindings`     | The binding                                                                      |
| `tenant`                 | `admin.phase1_tenant_user_roles` | That row and its mirrored binding. `remove` sets the tenant user to `suspended`. |

When `remove` leaves an invited fleet staff member without an active fleet role, Google sign-in returns HTTP 403 (`IAM_MEMBERSHIP_NOT_ACTIVE`). The `fleet_staff_invitation` link remains available for re-invitation but cannot grant a restricted session.

An active general partner identity link can still grant restricted access (`partner:read`, `partner:write`) after role removal. The review does not cover the link itself. Deactivate that link to end this access.

**Rules for `reduce`.** `reducedRoleCode` is required; there is no default. The new role must belong to the same realm and its permissions must be a strict subset of the reviewed role's. Send one of the item's `reducibleRoleCodes`. A time limit on the old role also applies to the new one.

**Refusals.** Nothing is changed when a decision is refused:

| Code                                         | HTTP | What to do                                                                                                                                                   |
| -------------------------------------------- | ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ACCESS_REVIEW_REDUCED_ROLE_REQUIRED`        | 400  | Choose the lower role.                                                                                                                                       |
| `ACCESS_REVIEW_REDUCED_ROLE_NOT_ALLOWED`     | 422  | Choose one of `reducibleRoleCodes`.                                                                                                                          |
| `IAM_LAST_ADMIN_PROTECTION`                  | 409  | Give somebody else the administrator role first. The built-in platform account does not count as an administrator.                                           |
| `ACCESS_REVIEW_ENVIRONMENT_MANAGED`          | 409  | The role of this service account comes from `WORKLOAD_IDENTITY_GOOGLE_SERVICE_PRINCIPALS` and would return at its next sign-in. Change that setting instead. |
| `ACCESS_REVIEW_ROLE_CHANGED`                 | 409  | The role changed after the campaign was created. Start a new campaign.                                                                                       |
| `ACCESS_REVIEW_ALREADY_REMEDIATED`           | 409  | A removed or reduced item is final. Start a new campaign.                                                                                                    |
| `ACCESS_REVIEW_TENANT_AUTHORITY_UNAVAILABLE` | 503  | The tenant's user records cannot be changed; try again later.                                                                                                |
| Conflict without a code                      | 409  | Somebody else decided first (`expectedVersion` is outdated). Reload the item.                                                                                |

Platform reviewers need a step-up proof for `platform:access-reviews:decide`; the Platform Admin page (Users → Access Reviews → Review accounts) requests it.

### 3.2 Tenant Boundary Enforcement

All review decisions strictly enforce tenant boundaries:

- A reviewer operating in a tenant context (`actor.tenantId`) can only query and decide review items matching their `tenantId`.
- Cross-tenant review mutation attempts by non-platform actors are immediately rejected with `403 Forbidden` (`AUTHZ_REALM_DENIED` / `IAM_ACCESS_REVIEW_CROSS_TENANT_DENIED`).

### 3.3 Session Revocation Mechanics

When a decision of `remove` or `reduce` (or auto-remediation on overdue) is executed, these steps run in one database transaction. If any of them fails, none is kept:

1. The role is ended or replaced (§3.1).
2. `AccessReviewService` calls `IdentityRepository.revokeSessionsForPrincipal(targetPrincipalId, reason, actorId)`. All active sessions and refresh families for `targetPrincipalId` are marked `status = 'revoked'` with timestamp and reason.
3. The review item sets `sessionRevoked = true` and `remediatedAt = now`, and the evidence record is written.

Subsequent API calls using existing tokens/sessions for `targetPrincipalId` fail closed with `SESSION_REVOKED`.

---

## 4. Overdue Policy & Auto-Remediation

Campaigns that pass their `deadlineAt` without all items being resolved transition to `overdue` status during the overdue evaluation sweep (`POST /api/platform-admin/access-reviews/overdue-sweep`).

### 4.1 Overdue Evaluation Rules

1. Any campaign with `status = 'active'` and `deadlineAt < now` is marked `status = 'overdue'`.
2. All uncertified items with `status = 'pending'` in the campaign are marked `status = 'overdue'`.
3. An audit event `access_review.overdue_alert` is emitted to the security events log.
4. **Auto-Revoke Policy Execution**:
   - If `overduePolicy === 'auto_revoke'`, every overdue item gets the same treatment as `remove`:
     - The role ends and the target principal's sessions are revoked.
     - Item status is set to `removed` and `sessionRevoked = true`.
     - An immutable evidence record with `decision = 'auto_revoke_overdue'` is appended.
   - Each item succeeds or fails on its own. A refused or failed item keeps its role and sessions, stays `overdue`, and raises the critical security event `access_review.overdue_auto_revoke_failed`. Its `reasonCode` is the refusal code from §3.1 (for example `IAM_LAST_ADMIN_PROTECTION` or `ACCESS_REVIEW_ENVIRONMENT_MANAGED`), or `ACCESS_REVIEW_OVERDUE_AUTO_REVOKE_FAILED`.
   - The next sweep does **not** retry an `overdue` item. Resolve the cause, then have the assigned reviewer decide it.

---

## 5. Immutable Evidence & Verification

Every campaign creation, certification decision, reduction, removal, and overdue remediation generates an append-only evidence record in `iam.access_review_evidence` and records a security event in `admin.security_events`.

### 5.1 Evidence Record Schema

- `evidenceId`: Unique evidence ID (`evd_...`).
- `campaignId` & `reviewId`: Context pointers.
- `actorPrincipalId`: Principal ID of the decision maker (or `system_overdue_sweep`).
- `targetPrincipalId`: Target user reviewed.
- `tenantId`: Tenant context.
- `decision`: `certify` | `reduce` | `remove` | `auto_revoke_overdue` | `defer`.
- `beforeState` & `afterState`: Complete JSON snapshot of review item state changes. After `reduce`, `remove` and `auto_revoke_overdue` they also hold what was really changed: `role` (`roleBindingId`, `roleCode`, `validFrom`, `validTo`), `membership` status, `tenantUser` (role and status) for tenants, and, where it applies, `endedRole` and `endedGrantIds`.
- `sessionRevoked`: Boolean flag confirming session invalidation.
- `reasonCode` & `reasonText`: Mutation metadata.
- `createdAt`: Immutable ISO timestamp.

### 5.2 Verification Queries

Review evidence is queryable via API:

```bash
# Platform Admin Evidence Query
GET /api/platform-admin/access-reviews/evidence?campaignId=arc_12345678&tenantId=tenant-01

# Tenant Scoped Evidence Query
GET /api/identity/access-reviews/evidence?decision=remove
```

---

## 6. Operational Checklist for Security Audits

- [ ] Confirm quarterly review campaigns are scheduled with valid `reviewerPrincipalId` and `deadlineAt`.
- [ ] Verify all high-privilege platform and tenant roles are included in campaign auto-population.
- [ ] Validate that all `remove` and `reduce` decisions reflect `sessionRevoked = true` in evidence logs, and that `afterState.role.validTo` (`remove`) or `afterState.endedRole.validTo` (`reduce`) is set.
- [ ] Follow up every `access_review.overdue_auto_revoke_failed` event; the sweep does not retry it.
- [ ] Execute `POST /api/platform-admin/access-reviews/overdue-sweep` periodically via cron to catch expired reviews.
- [ ] Query evidence logs to generate audit sign-off reports for compliance verification.
