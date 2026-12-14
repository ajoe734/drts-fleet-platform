-- V0086: several voice.session rows can reference the same CRM call. Keep
-- one counter on that parent, outside the replaceable JSON snapshot. It
-- lives and is purged with the call, never with a connection or session.
-- Three is the hard cap in GeoProviderConfigService.googleDestinations().
ALTER TABLE crm.phase1_call_sessions
  ADD COLUMN IF NOT EXISTS voice_destinations_used smallint NOT NULL DEFAULT 0
    CHECK (voice_destinations_used BETWEEN 0 AND 3),
  ADD COLUMN IF NOT EXISTS voice_destinations_limit smallint NOT NULL DEFAULT 3
    CHECK (voice_destinations_limit BETWEEN 0 AND 3);

-- A zero ceiling seals the call, even if a later CRM snapshot is stale.
-- Preserve charges and the lowest limit observed across rolling restarts.
CREATE OR REPLACE FUNCTION voice.guard_geo_call_budget()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.voice_destinations_used := GREATEST(OLD.voice_destinations_used, NEW.voice_destinations_used);
  NEW.voice_destinations_limit := LEAST(OLD.voice_destinations_limit, NEW.voice_destinations_limit);
  IF OLD.status = 'closed' OR NEW.status = 'closed'
     OR OLD.record->>'status' = 'closed' OR NEW.record->>'status' = 'closed'
     OR OLD.record->>'endedAt' IS NOT NULL OR NEW.record->>'endedAt' IS NOT NULL THEN
    NEW.voice_destinations_limit := 0;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_guard_geo_call_budget ON crm.phase1_call_sessions;
CREATE TRIGGER trg_guard_geo_call_budget
BEFORE UPDATE ON crm.phase1_call_sessions
FOR EACH ROW EXECUTE FUNCTION voice.guard_geo_call_budget();

-- VoiceSessionService.closeSessionWithFinalizeRecording ends the session
-- without necessarily closing CRM. Seal its parent in the same transaction
-- so neither a sibling session nor later cleanup can reopen the allowance.
CREATE OR REPLACE FUNCTION voice.end_geo_call_budget()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE crm.phase1_call_sessions
     SET voice_destinations_limit = 0
   WHERE call_id = NEW.call_id AND voice_destinations_limit > 0;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_end_geo_call_budget ON voice.session;
CREATE TRIGGER trg_end_geo_call_budget
AFTER INSERT OR UPDATE OF dialog_state, media_state, conversation_mode ON voice.session
FOR EACH ROW WHEN (NEW.dialog_state = 'closed' OR NEW.media_state = 'ended'
                   OR NEW.conversation_mode IN ('closing', 'closed'))
EXECUTE FUNCTION voice.end_geo_call_budget();

-- A pre-migration close can also leave an active CRM snapshot. Seal it
-- before the closed session is cleaned up. Only the new ceiling changes.
UPDATE crm.phase1_call_sessions c
   SET voice_destinations_limit = 0
 WHERE c.status = 'active' AND c.voice_destinations_limit > 0
   AND EXISTS (
     SELECT 1 FROM voice.session s
      WHERE s.call_id = c.call_id
        AND (s.dialog_state = 'closed' OR s.media_state = 'ended'
             OR s.conversation_mode IN ('closing', 'closed'))
   );
