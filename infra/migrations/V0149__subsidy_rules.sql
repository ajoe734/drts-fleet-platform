-- One platform-wide policy. Version numbers identify drafts too and are
-- never recycled when a draft is deleted. No seed policies.
CREATE TABLE IF NOT EXISTS billing.subsidy_rules (
  version integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  kind text NOT NULL DEFAULT 'platform_discount_reimbursement'
    CHECK (kind = 'platform_discount_reimbursement'),
  effective_from timestamptz NOT NULL,
  effective_to timestamptz,
  published_at timestamptz,
  published_by text,
  publish_reason text,
  -- Preserve the V0080 archival boundary. As in V0118, keep an audit
  -- reference and write its record in the same transaction without an FK.
  audit_id uuid UNIQUE,
  CHECK (effective_to IS NULL OR effective_from < effective_to),
  CHECK (
    (published_at IS NULL AND published_by IS NULL AND publish_reason IS NULL AND audit_id IS NULL)
    OR
    (published_at IS NOT NULL AND published_by ~ '[^[:space:]]' AND published_by IS NOT NULL
     AND publish_reason ~ '[^[:space:]]' AND publish_reason IS NOT NULL AND audit_id IS NOT NULL)
  ),
  -- Covers concurrent publishers across replicas as well as unbounded ends.
  CONSTRAINT subsidy_rules_no_overlap EXCLUDE USING gist (
    tstzrange(effective_from, effective_to, '[)') WITH &&
  ) WHERE (published_at IS NOT NULL)
);

CREATE OR REPLACE FUNCTION billing.guard_published_subsidy_rule()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.published_at IS NOT NULL THEN
    RAISE EXCEPTION 'Published subsidy rule versions are immutable' USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS guard_published_subsidy_rule ON billing.subsidy_rules;
CREATE TRIGGER guard_published_subsidy_rule BEFORE UPDATE OR DELETE ON billing.subsidy_rules
FOR EACH ROW EXECUTE FUNCTION billing.guard_published_subsidy_rule();
