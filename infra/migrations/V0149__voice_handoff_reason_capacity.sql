-- request_handoff accepts up to 600 characters. The initiator and customer
-- goal stay in summary (jsonb), separate from the unprefixed reason.
-- Operator IDs from callcenter claims and PBX takeover have no 100-character
-- contract limit. Preserve the full identity through claim and redispatch.
ALTER TABLE voice.handoff
  ALTER COLUMN reason TYPE varchar(600),
  ALTER COLUMN agent_id TYPE text;

-- In handoff_wait the caller may replace the queue entry with a callback.
-- Keep the same opaque task_ref through preparation and confirmation. Both
-- the verification challenge and the post-commit receipt use the worker's
-- executionRef ('exec_' plus up to 155 characters) as their causation_ref.
ALTER TABLE voice.intent
  ALTER COLUMN task_ref TYPE varchar(160);
ALTER TABLE voice.proposal
  ALTER COLUMN task_ref TYPE varchar(160);
ALTER TABLE voice.application_event
  ALTER COLUMN task_ref TYPE varchar(160),
  ALTER COLUMN causation_ref TYPE varchar(160);

-- resolve_location(search) is also allowed while waiting and uses the same
-- task_ref contract in its (voice_session_id, task_ref, field) conflict key.
ALTER TABLE voice.location_task
  ALTER COLUMN task_ref TYPE varchar(160);
