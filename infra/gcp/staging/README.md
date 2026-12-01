# GCP Staging Environment

`staging` is the strict production rehearsal. It deploys only `prod/v*`
candidate tags, through the **same release rail as production**
(`operations/verification/production-release-rail/`). `deploy-staging.yml`
runs that rail with `RAIL_TIER=staging`.

- Operator runbook, flow, sign-off checklist and rollback:
  [`docs/03-runbooks/staging-release-rehearsal-20261130.md`](../../../docs/03-runbooks/staging-release-rehearsal-20261130.md)
- Gate in the release flow: `docs/ops/branch-strategy.md` §5, Gate 3.5
- Executable source of truth: `.github/workflows/deploy-staging.yml` and the rail
  code. If this file and the workflow disagree, the workflow wins.

## Target

| Item         | Value                                                                                                                                            |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| GCP project  | `drts-stg-devcc-20260825` (`STAGING_GCP_PROJECT_ID`), region `us-central1`                                                                       |
| Runtime mode | `NODE_ENV=production`, `APP_ENV=DRTS_ENV=staging`, `AUTH_MODE=production`                                                                        |
| Services     | the 11 production surfaces. Names come from `STAGING_GCP_<SURFACE>_SERVICE` and match the production names (`drts-api`, `platform-admin-web`, …) |
| Images       | built from the tag into the staging project's own Artifact Registry `drts` (`STAGING_ARTIFACT_*`), pinned by digest                              |
| Database     | Cloud SQL `drts-stg-db` (`STAGING_GCP_CLOUDSQL_INSTANCE`); migrated by the `drts-migrate` job from the same tag                                  |
| Secrets      | Secret Manager prefix `drts-staging-` (`STAGING_SECRET_PREFIX`), frozen to numeric versions before deploy                                        |

## Phase 1 topology (Cloud Run URLs)

Staging has no load balancer or custom domain yet. Phase 2 moves it to the
production topology (global HTTPS LB and per-surface serverless NEGs behind
IAP); see the runbook §7.

| Surface                                                                                                 | Exposure                                                                                                                                                                                                                                                                                                  |
| ------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `api`                                                                                                   | private (`--no-allow-unauthenticated`). Only the runtime identity is `roles/run.invoker`. The web BFFs mint ID tokens with audience `STAGING_IAP_CLIENT_ID`                                                                                                                                               |
| platform-admin, ops-console, bank-console, channel-partner-portal                                       | Cloud Run IAP (`--iap`). The IAP service agent is invoker. Exactly the people in the staging environment secret `STAGING_IAP_AUTHORIZED_EMAILS` hold `roles/iap.httpsResourceAccessor` (removals revoke). Each service verifies its own IAP audience; the api accepts the list of these console audiences |
| tenant-console, enterprise-dispatch, agency-portal, fleet-partner-portal, passenger-app, referral-embed | public (`--allow-unauthenticated`). The first four sign users in themselves; passenger and referral entry are designed to be anonymous                                                                                                                                                                    |

## Identities

- **Deployer**:
  - GitHub WIF (`STAGING_WIF_PROVIDER`, `STAGING_WIF_SERVICE_ACCOUNT`) →
    `github-actions-deployer@drts-stg-devcc-20260825`.
  - Roles:
    - `run.admin`, `iap.admin`, `browser`, `cloudsql.viewer`;
    - `secretmanager.secretAccessor` plus `viewer` (the rail validates and freezes secrets);
    - `artifactregistry.writer` on the staging `drts` repository;
    - `iam.serviceAccountUser` on the runtime account.
- **Runtime**:
  - `drts-stg-runtime@drts-stg-devcc-20260825`.
  - Roles: `cloudsql.client`, `secretmanager.secretAccessor`, log and metric writer, object access on the two artifact buckets, and invoker on `drts-stg-scanner`.
  - It must never be the deployer.
- **Workload registry**: `drts-staging-workload-identity-google-service-principals`
  binds the runtime account to the API audience. A missing registry fails the
  deploy before any mutation.

## Supporting resources

- GCS `drts-stg-devcc-20260825-document-artifacts` and
  `drts-stg-devcc-20260825-remittance-proofs` (private, uniform access).
- `drts-stg-scanner`, the ClamAV gateway. It was provisioned with
  `operations/deployment/provision-dev-artifact-backends.py` against the staging
  project, using the reviewed scanner images copied by digest.

## Third parties in phase 1

- **Payments**: ECPay sandbox, using the public test merchant.
- **Email and SMS**: not sent. Driver onboarding notifications are off.
- **Maps**: mock tiles.
- **Google sign-in**: until a staging OAuth client exists, staging reuses the dev
  client. That client has no staging redirect URIs, so Google sign-in fails
  there. Password + TOTP sign-in works.

Never store personal data (emails) in GitHub _variables_: `deploy-staging.yml`
passes all variables to the rail as step environment, which the public Actions
log prints. Email lists live in environment secrets.

The older per-service YAML files in this directory (`api-service.yaml`, …) are
historical references from the pre-rail staging workflow. The rail does not
read them.
