-- One Google subject may hold one independently invited tenant identity
-- and one Fleet staff identity. All other principals participate in BOTH
-- unique indexes, so they still conflict with either identity. Use IS NOT
-- TRUE to keep missing source refs and missing emails in the protected set.
-- The verifier normalizes both Google issuer spellings to this HTTPS URL.
BEGIN;

CREATE UNIQUE INDEX IF NOT EXISTS uq_identity_subject_except_fleet
  ON iam.identity_principals (issuer, subject)
  WHERE (
    issuer = 'https://accounts.google.com'
    AND principal_type = 'human'
    AND email_verified
    AND btrim(email_normalized) <> ''
    AND source_ref = 'jwt_principal:partner:' || principal_id
  ) IS NOT TRUE;

CREATE UNIQUE INDEX IF NOT EXISTS uq_identity_subject_except_tenant
  ON iam.identity_principals (issuer, subject)
  WHERE (
    issuer = 'https://accounts.google.com'
    AND principal_type = 'human'
    AND email_verified
    AND btrim(email_normalized) <> ''
    AND source_ref ~ '^tenant_user_role:[^:]+:principal$'
  ) IS NOT TRUE;

-- Unscoped lookups must be able to detect two matches efficiently.
CREATE INDEX IF NOT EXISTS idx_identity_principals_issuer_subject
  ON iam.identity_principals (issuer, subject);

ALTER TABLE iam.identity_principals
  DROP CONSTRAINT IF EXISTS uq_identity_principals_issuer_subject;

COMMIT;
