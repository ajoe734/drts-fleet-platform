-- UV-PBX-004-ADMISSION-KILL-SWITCH: one shared, fail-closed PBX admission gate.
-- enabled=true stops NEW calls; existing authorized calls/receipts are retained.
-- Start stopped. An authorized operator uses the existing platform /admin/flags
-- flow to set this global flag false only when the approved voice runtime is ready.
-- Never overwrite an operator's existing choice on a migration retry.
INSERT INTO admin.feature_flags (flag_key, enabled, description, tenant_id, updated_at)
VALUES (
  'voice.admissionStopped',
  true,
  'Stop new PBX voice admission globally; false permits policy-authorized new calls',
  NULL,
  NOW()
)
ON CONFLICT (flag_key) WHERE tenant_id IS NULL DO NOTHING;
