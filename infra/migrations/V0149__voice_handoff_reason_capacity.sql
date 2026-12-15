-- request_handoff accepts up to 600 characters. The initiator and customer
-- goal stay in summary (jsonb), separate from the unprefixed reason.
-- Operator IDs from callcenter claims and PBX takeover have no 100-character
-- contract limit. Preserve the full identity through claim and redispatch.
ALTER TABLE voice.handoff
  ALTER COLUMN reason TYPE varchar(600),
  ALTER COLUMN agent_id TYPE text;
