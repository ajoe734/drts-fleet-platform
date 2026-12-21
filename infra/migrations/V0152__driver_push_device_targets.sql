-- V0152__driver_push_device_targets.sql
-- DRIVER-PUSH-NOTIFICATION-CODE-20261209-DEV-6:
-- Dedicated persistence table for driver urgent-instruction push notification
-- targets, strictly separated from V0078 device authentication credentials
-- (iam.driver_device_bindings / iam.driver_refresh_families).
--
-- Invariants:
-- 1. V0078 auth tables are never altered; binding_id references
--    iam.driver_device_bindings(binding_id) ON DELETE CASCADE so device
--    authentication authority remains the single source of truth.
-- 2. Partial unique indexes enforce at most one active push target per
--    binding and at most one active push target per (provider, token_sha256)
--    across all drivers/bindings while preserving historical revoked and
--    invalidated rows for audit and late-invalidation safety.
-- 3. No raw token value is ever returned by registration/list queries, audit
--    logs, or error objects; token_sha256 guards conditional invalidation.
-- 4. iam.driver_push_registration_requests records processed registration
--    idempotency keys keyed by (driver_id, request_id) with SHA-256 request
--    fingerprints (never raw tokens) so delayed replays cannot resurrect
--    rotated, invalidated, or rebound push tokens.

CREATE TABLE IF NOT EXISTS iam.driver_push_device_targets (
  target_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  driver_id varchar(100) NOT NULL,
  binding_id varchar(100) NOT NULL REFERENCES iam.driver_device_bindings(binding_id) ON DELETE CASCADE,
  device_id varchar(255) NOT NULL,
  platform varchar(10) NOT NULL
    CHECK (platform IN ('ios', 'android')),
  provider varchar(20) NOT NULL DEFAULT 'fcm_v1'
    CHECK (provider = 'fcm_v1'),
  app_id varchar(150) NOT NULL,
  app_version varchar(50) NOT NULL,
  token text NOT NULL,
  token_sha256 varchar(64) NOT NULL
    CHECK (token_sha256 ~ '^[0-9a-f]{64}$'),
  status varchar(20) NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'revoked', 'invalidated')),
  status_reason text NULL,
  registered_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz NULL,
  invalidated_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_driver_push_target_nonblank_ids CHECK (
    btrim(driver_id) <> ''
    AND btrim(binding_id) <> ''
    AND btrim(device_id) <> ''
    AND btrim(app_id) <> ''
    AND btrim(app_version) <> ''
    AND char_length(token) BETWEEN 1 AND 4096
  ),
  CONSTRAINT chk_driver_push_target_status_timestamps CHECK (
    (status = 'active' AND revoked_at IS NULL AND invalidated_at IS NULL)
    OR (status = 'revoked' AND revoked_at IS NOT NULL)
    OR (status = 'invalidated' AND invalidated_at IS NOT NULL)
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_driver_push_device_targets_active_binding
  ON iam.driver_push_device_targets (binding_id)
  WHERE status = 'active';

CREATE UNIQUE INDEX IF NOT EXISTS uq_driver_push_device_targets_active_token
  ON iam.driver_push_device_targets (provider, token_sha256)
  WHERE status = 'active';

CREATE INDEX IF NOT EXISTS idx_driver_push_device_targets_driver_status
  ON iam.driver_push_device_targets (driver_id, status, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_driver_push_device_targets_validation
  ON iam.driver_push_device_targets (driver_id, binding_id, device_id, status);

CREATE INDEX IF NOT EXISTS idx_driver_push_device_targets_token_history
  ON iam.driver_push_device_targets (provider, token_sha256, status);

CREATE TABLE IF NOT EXISTS iam.driver_push_registration_requests (
  driver_id varchar(100) NOT NULL,
  binding_id varchar(100) NOT NULL REFERENCES iam.driver_device_bindings(binding_id) ON DELETE CASCADE,
  request_id varchar(255) NOT NULL,
  request_fingerprint varchar(64) NOT NULL
    CHECK (request_fingerprint ~ '^[0-9a-f]{64}$'),
  target_id uuid NOT NULL REFERENCES iam.driver_push_device_targets(target_id) ON DELETE CASCADE,
  provider varchar(20) NOT NULL DEFAULT 'fcm_v1'
    CHECK (provider = 'fcm_v1'),
  token_sha256 varchar(64) NOT NULL
    CHECK (token_sha256 ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (driver_id, request_id),
  CONSTRAINT chk_driver_push_reg_req_nonblank CHECK (
    btrim(driver_id) <> ''
    AND btrim(binding_id) <> ''
    AND btrim(request_id) <> ''
  )
);

CREATE INDEX IF NOT EXISTS idx_driver_push_registration_requests_target
  ON iam.driver_push_registration_requests (target_id);
