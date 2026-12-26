# Production Deploy Rail Spec

Last updated: 2026-05-22
Owner: release engineering
Workflow: `.github/workflows/deploy-prod.yml`
Directive: `docs/00-context/phase1-design-blueprint-completion-directive-20260519.md` §3.9

## Purpose

This document is the canonical production deploy specification for `WF-PROD-001`.

It defines the deploy rail, config gates, Cloud Run service scope, migration path,
post-deploy smoke contract, and the human approval boundary. It does not claim
that production has launched.

## Required GitHub Configuration

### Required repository variables

- `PROD_GCP_PROJECT_ID`
- `PROD_GCP_REGION`
- `PROD_GCP_CLOUDSQL_INSTANCE`
- `PROD_GCP_RUNTIME_SERVICE_ACCOUNT`
- `PROD_PLATFORM_ADMIN_ORIGIN`
- `PROD_OPS_CONSOLE_ORIGIN`
- `PROD_CONTROL_PLANE_API_ORIGIN`
- `PROD_IAP_CLIENT_ID`

### Artifact Registry path inputs

Use one of these shapes:

1. Preferred single-path form:
   - `PROD_ARTIFACT_REGISTRY`
2. Component form:
   - `PROD_ARTIFACT_PROJECT_ID`
   - `PROD_ARTIFACT_REGION`
   - `PROD_ARTIFACT_REPOSITORY`

If the component form is omitted, the workflow falls back to:

- artifact project = `PROD_GCP_PROJECT_ID`
- artifact region = `PROD_GCP_REGION`
- artifact repository = `drts`

At runtime the workflow derives the Docker auth host from the effective
`${REGISTRY}` value, so the single-path form works even when the registry host
does not match `${PROD_ARTIFACT_REGION}-docker.pkg.dev`.

### Optional repository variables

- `PROD_SECRET_PREFIX`
- `PROD_API_ALLOW_UNAUTHENTICATED`
- `PROD_PLATFORM_ADMIN_ALLOW_UNAUTHENTICATED`
- `PROD_OPS_CONSOLE_ALLOW_UNAUTHENTICATED`
- `PROD_GCP_API_SERVICE`
- `PROD_GCP_PLATFORM_ADMIN_SERVICE`
- `PROD_GCP_OPS_CONSOLE_SERVICE`
- `PROD_GCP_MIGRATION_JOB`
- `PROD_GCP_EGRESS_NETWORK` and `PROD_GCP_EGRESS_SUBNET` (set both or
  neither; see "Fixed outbound IP" below)

Defaults:

- `PROD_SECRET_PREFIX` defaults to `drts-prod`
- unauthenticated exposure flags default to `false`
- Cloud Run service/job names default to `drts-api`,
  `drts-platform-admin-web`, `drts-ops-console-web`, and `drts-migrate`

### Required repository secrets

- `PROD_WIF_PROVIDER`
- `PROD_WIF_SERVICE_ACCOUNT`

### Required GitHub environment gate

The workflow targets environment `production`. That environment must retain a
required-reviewer rule so every dispatch pauses for explicit human approval
before any production mutation runs.

## Required GCP Wiring

### Workload Identity Federation

The GitHub deploy identity must be able to impersonate
`PROD_WIF_SERVICE_ACCOUNT` via `PROD_WIF_PROVIDER`.

Minimum effective permissions for the deployer identity:

- Artifact Registry push access
- Cloud Run admin/update access
- Cloud Run Job admin/execute access
- Secret Manager metadata read access
- Cloud Run / IAP IAM mutation access, or a documented manual fallback

### Runtime service account

`PROD_GCP_RUNTIME_SERVICE_ACCOUNT` must be a separate identity from the WIF
deployer service account.

Minimum runtime permissions:

- `roles/cloudsql.client`
- `roles/secretmanager.secretAccessor`
- app-specific runtime roles required by the production services

### Secret Manager mapping

The workflow hard-fails unless these secrets exist in the production GCP
project:

- `${PROD_SECRET_PREFIX}-db-url` -> `DATABASE_URL`
- `${PROD_SECRET_PREFIX}-api-key-salt` -> `API_KEY_SALT`
- `${PROD_SECRET_PREFIX}-jwt-secret` -> `JWT_SECRET`
- `${PROD_SECRET_PREFIX}-controlled-download-signing-secret` -> `CONTROLLED_DOWNLOAD_SIGNING_SECRET`

Optional mapping:

- `${PROD_SECRET_PREFIX}-internal-key` -> `DRTS_INTERNAL_KEY`

### Fixed outbound IP (optional)

Providers that allowlist the caller's source IP, such as Mitake SMS, need the
api to leave through one fixed address. Cloud Run otherwise uses Google's
shared, changing egress pool. The load balancer IP only receives traffic and
cannot be used for this.

Wiring, in the production project and region:

- a custom VPC network and one subnet (at least /26, Private Google Access on)
- a reserved regional static IP
- a Cloud Router with Cloud NAT that covers that subnet and uses only the
  reserved IP
- `roles/compute.networkViewer` for the deployer service account

With `PROD_GCP_EGRESS_NETWORK` and `PROD_GCP_EGRESS_SUBNET` set to the short
network and subnet names, the rail deploys the api (only) with
`--network`, `--subnet` and `--vpc-egress all-traffic`. Verify then rejects an
api revision that does not carry that network and egress setting. With both
unset, deploy commands are unchanged and `gcloud run deploy` keeps whatever
network settings the service already has. A half-set pair, a full resource
path or an invalid name fails the plan.

Current production resources: network `drts-prod-egress-vpc`, subnet
`drts-prod-egress-us-central1`, address `drts-prod-egress-ip`, router
`drts-prod-egress-router`, NAT `drts-prod-egress-nat`. New Direct VPC
instances have no internet for roughly the first 10 to 30 seconds.

### Cloud SQL attachment

`PROD_GCP_CLOUDSQL_INSTANCE` is attached to:

- Cloud Run Job `${PROD_GCP_MIGRATION_JOB:-drts-migrate}`
- Cloud Run service `${PROD_GCP_API_SERVICE:-drts-api}`

## Workflow Graph

`deploy-prod.yml` is `workflow_dispatch` only and accepts:

- `tag` = immutable `prod/vYYYY.MM.DD.N`
- `skip_migration` = `false|true`

Execution graph:

1. `validate-config`
2. `build-push`
3. `migrate` unless `skip_migration=true`
4. `deploy`
5. `health-check`

Protections:

- tag regex enforcement
- origin tag existence check
- required GitHub variable/secret validation
- required Secret Manager entry validation
- serialized production concurrency via `group: deploy-prod`
- environment `production` approval gate

## Build / Artifact Contract

The workflow builds and pushes these images into `${REGISTRY}`:

- `api`
- `migrate`
- `platform-admin-web`
- `ops-console-web`

Tagging model:

- immutable image tag = first 12 chars of the resolved commit SHA
- mutable convenience tag = `latest`

## Production Service Scope

The deploy job updates these Cloud Run services:

- `${PROD_GCP_API_SERVICE:-drts-api}`
- `${PROD_GCP_PLATFORM_ADMIN_SERVICE:-drts-platform-admin-web}`
- `${PROD_GCP_OPS_CONSOLE_SERVICE:-drts-ops-console-web}`

The migration job is:

- `${PROD_GCP_MIGRATION_JOB:-drts-migrate}`

Current production rail scope does not include separate tenant, partner, or
driver Cloud Run services because those surfaces are shipped through other
channels and are not referenced by `.github/workflows/deploy-prod.yml`.

## Standard Deploy Procedure

### Pre-flight

1. Confirm the target tag exists:
   `git ls-remote --tags origin 'refs/tags/prod/v*' | awk '{print $2}' | sort -V`
2. Confirm go/no-go owner and rollback owner from `docs/03-runbooks/phase1-rollout.md`.
3. Confirm the `production` environment reviewer rule is active. Follow the
   [workflow branch selection](prod-deploy-rollback-runbook-20260519.md#select-the-production-workflow-branch) to set `PROD_WORKFLOW_REF` and the immutable `PROD_TAG`.
4. Confirm the Artifact Registry path, Cloud SQL instance, and Secret Manager entries are current.

### Dispatch

Normal deploy:

```bash
gh workflow run deploy-prod.yml --ref "${PROD_WORKFLOW_REF:?}" -f tag="${PROD_TAG:?}"
```

Application-only redeploy without migration:

```bash
gh workflow run deploy-prod.yml --ref "${PROD_WORKFLOW_REF:?}" -f tag="${PROD_TAG:?}" -f skip_migration=true
```

## Post-Deploy Smoke Contract

The workflow proves all of the following before it prints completion URLs:

1. the configured API Cloud Run service `${PROD_GCP_API_SERVICE:-drts-api}` reaches `Ready=True`
2. `GET ${PROD_CONTROL_PLANE_API_ORIGIN}/health` succeeds with an IAP-minted ID token
3. `GET ${PROD_PLATFORM_ADMIN_ORIGIN}/control-plane-proxy/identity/context` succeeds for the configured platform-admin surface `${PROD_GCP_PLATFORM_ADMIN_SERVICE:-drts-platform-admin-web}`
4. `GET ${PROD_OPS_CONSOLE_ORIGIN}/control-plane-proxy/identity/context` succeeds for the configured ops-console surface `${PROD_GCP_OPS_CONSOLE_SERVICE:-drts-ops-console-web}`

Any failure leaves the run red and blocks the production claim.

## Evidence And Non-Claim Rules

Every dispatch must record:

- deployed `prod/v*` tag
- resolved commit SHA
- whether migration ran or was skipped
- workflow run URL
- smoke verdict
- approver / rollback owner

This spec is not enough to claim "production launched". That claim requires:

- a real approved deploy
- post-deploy monitoring evidence
- a rollback drill against a prior prod tag
- the companion artifact in `support/sidecars/WF-PROD-001-LIVE-EXEC/`

## Companion Artifacts

- `docs/03-runbooks/production-rollback-drill-20260519.md`
- `support/sidecars/WF-PROD-001-LIVE-EXEC/`
- `support/sidecars/WF-PROD-001-LIVE-EXEC/PH1GC-PROD-001-CLOSEOUT-20260522.md`
- `docs/03-runbooks/phase1-workflow-acceptance-release-gates.md`
- `docs/ops/branch-strategy.md` §7

## Agency portal release wiring (candidate; not deployed)

The existing directory-based production rail includes `agency-portal-web` on
port 3012 through its existing Dockerfile, image matrix and revision/digest
verification. Staging currently uses a separate inline workflow; this change
does not add Agency to staging or claim staging inheritance.

Required non-secret configuration references are
`PROD_GCP_AGENCY_PORTAL_SERVICE` and `PROD_AGENCY_PORTAL_ORIGIN`. Use the actual
operator-controlled HTTPS origin; no default hostname is prescribed. Include
that origin in the existing `PROD_AUTH_ALLOWED_ORIGINS`. The API derives
`AGENCY_INVITATION_ACCEPT_URL_BASE=<agency-origin>/invite`. Register
`<agency-origin>/api/auth/agency/callback` with the existing OIDC provider used by
`PROD_OIDC_*`; the ordinary Agency PKCE/callback/session/membership paths are
unchanged. If the operator enables the Cloud Run `status.url` run.app fallback
from BUREAU-R13, also include that actual origin in `PROD_AUTH_ALLOWED_ORIGINS`
and register its `/api/auth/agency/callback` with the same provider; the workflow
does not provision DNS or provider redirects. The Agency BFF uses the existing
JWT and BFF state secret references,
`DRTS_API_URL` and `DRTS_API_AUTH_AUDIENCE`, rather than a new auth mechanism.

BUREAU-R13 gives external agency users a separate non-IAP host. Its existing
exposure convention is preserved: `PROD_AGENCY_PORTAL_ALLOW_UNAUTHENTICATED`
defaults to `false`; the operator explicitly sets `true` when publishing the
agency HTTPS host. A private Agency probe uses the actual Cloud Run `status.url` audience,
not a staff IAP client. None of the other ten service exposure/ingress or public
entry policy checks change.

Add `agency-portal-web` to the existing release-smoke config and headers secret:
probe `/api/auth/session`, with a normal API-issued agency session in the
`drts_agency_session` cookie. Use actual non-secret session readback expectations
for `data.active`, `data.identity.realm`, `data.identity.actor_type` and
`data.identity.agency_id`; do not fabricate a token. Release verification also
checks same-SHA `/login` and `/invite` pages and the existing anonymous/invalid
session denial. These are release smoke checks, not a real Google login,
invitation-mail delivery or full Agency report/export acceptance.

All new operator values, provider redirect registration, real smoke sessions,
cloud deployment and hosted checks remain pending. This source candidate adds
no provider values, credentials, endpoint, approval gate or workflow.
