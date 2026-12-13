-- V0147__voice_continuous_llm_multi_task.sql
-- VOICE-LLM-REDESIGN-20261207:
-- 1. Remove one-order-per-call uniqueness constraints while preserving
--    per-action/per-intent deduplication (`uq_phase1_owned_orders_voice_intent`).
-- 2. Extend `voice.session` with conversation_mode, active_confirmation_id,
--    reply_language_preference, and updated dialog_state/control_owner checks.
-- 3. Extend `voice.intent` as durable task/action identity (not an intent
--    classifier) and add `voice.call_resource_link` with historical backfill.
-- 4. Add `voice.proposal`, `voice.identity_grant`, `voice.location_task`,
--    and append-only `voice.application_event`.
-- 5. Extend `voice.confirmation` with proposal binding, confirmation purpose,
--    causal utterance refs, speech_llm method, and single active slot index.
-- 6. Extend `voice.handoff` for waiting-mode, takeover lease rebind, and
--    durable media activation acknowledgement before `connected`.

-- ---------------------------------------------------------------------------
-- 1. Relax single-order-per-call cardinality, keep per-action dedup
-- ---------------------------------------------------------------------------
DROP INDEX IF EXISTS ops.ops_orders_call_id_unique;
DO $$
BEGIN
  IF to_regclass('ops.orders') IS NOT NULL THEN
    CREATE INDEX IF NOT EXISTS idx_ops_orders_call_id
      ON ops.orders (call_id)
      WHERE call_id IS NOT NULL;
  END IF;
END $$;

DROP INDEX IF EXISTS ops.uq_phase1_owned_orders_call_id;
CREATE INDEX IF NOT EXISTS idx_phase1_owned_orders_call_id
  ON ops.phase1_owned_orders (call_id)
  WHERE call_id IS NOT NULL;

DROP INDEX IF EXISTS crm.uq_phase1_call_sessions_linked_order;
CREATE INDEX IF NOT EXISTS idx_phase1_call_sessions_linked_order
  ON crm.phase1_call_sessions (linked_order_id)
  WHERE linked_order_id IS NOT NULL;

DROP INDEX IF EXISTS voice.uq_voice_intent_session_create;
CREATE INDEX IF NOT EXISTS idx_voice_intent_session_action
  ON voice.intent (voice_session_id, action, created_at DESC);

-- ---------------------------------------------------------------------------
-- 2. Extend voice.session
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  c record;
BEGIN
  FOR c IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'voice.session'::regclass
      AND contype = 'c'
      AND (
        pg_get_constraintdef(oid) LIKE '%dialog_state%'
        OR pg_get_constraintdef(oid) LIKE '%control_owner%'
      )
  LOOP
    EXECUTE format('ALTER TABLE voice.session DROP CONSTRAINT %I', c.conname);
  END LOOP;
END $$;

ALTER TABLE voice.session
  ADD CONSTRAINT chk_voice_session_dialog_state CHECK (
    dialog_state IN (
      'admitted', 'greeting', 'collecting', 'resolving', 'confirming',
      'committing', 'reconciling', 'awaiting_dispatch', 'reporting',
      'handoff_wait', 'handoff_pending', 'connecting', 'human_controlled',
      'callback_pending', 'closed'
    )
  ),
  ADD CONSTRAINT chk_voice_session_control_owner CHECK (
    control_owner IN ('ai', 'coordinator', 'handoff', 'human', 'none')
  );

ALTER TABLE voice.session
  ADD COLUMN IF NOT EXISTS conversation_mode varchar(30) NOT NULL DEFAULT 'active',
  ADD COLUMN IF NOT EXISTS active_confirmation_id uuid,
  ADD COLUMN IF NOT EXISTS reply_language_preference varchar(20);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'voice.session'::regclass
      AND conname = 'chk_voice_session_conversation_mode'
  ) THEN
    ALTER TABLE voice.session
      ADD CONSTRAINT chk_voice_session_conversation_mode CHECK (
        conversation_mode IN (
          'active', 'handoff_wait', 'connecting', 'human', 'closing', 'closed'
        )
      );
  END IF;
END $$;

UPDATE voice.session
SET conversation_mode = CASE
  WHEN dialog_state = 'closed' THEN 'closed'
  WHEN control_owner = 'human' OR dialog_state = 'human_controlled' THEN 'human'
  WHEN dialog_state = 'connecting' OR control_owner = 'coordinator' THEN 'connecting'
  WHEN dialog_state IN ('handoff_wait', 'handoff_pending') THEN 'handoff_wait'
  ELSE 'active'
END
WHERE conversation_mode = 'active'
  AND (
    dialog_state IN ('closed', 'human_controlled', 'connecting', 'handoff_wait', 'handoff_pending')
    OR control_owner IN ('human', 'coordinator')
  );

-- ---------------------------------------------------------------------------
-- 3. Extend voice.intent (durable task / operation identity)
-- ---------------------------------------------------------------------------
ALTER TABLE voice.intent
  ADD COLUMN IF NOT EXISTS task_ref varchar(120),
  ADD COLUMN IF NOT EXISTS operation_ref varchar(120),
  ADD COLUMN IF NOT EXISTS effect varchar(60),
  ADD COLUMN IF NOT EXISTS target_resource_type varchar(40),
  ADD COLUMN IF NOT EXISTS target_resource_ref varchar(120);

UPDATE voice.intent
SET
  task_ref = COALESCE(task_ref, 'task_' || intent_id::text),
  operation_ref = COALESCE(operation_ref, 'op_' || intent_id::text),
  effect = COALESCE(
    effect,
    CASE action
      WHEN 'create_owned_order' THEN 'create_booking'
      ELSE action
    END
  ),
  target_resource_type = COALESCE(
    target_resource_type,
    CASE WHEN bound_order_id IS NOT NULL THEN 'order' ELSE NULL END
  ),
  target_resource_ref = COALESCE(target_resource_ref, bound_order_id)
WHERE task_ref IS NULL OR operation_ref IS NULL OR effect IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_voice_intent_session_operation_ref
  ON voice.intent (voice_session_id, operation_ref)
  WHERE operation_ref IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_voice_intent_task_ref
  ON voice.intent (voice_session_id, task_ref)
  WHERE task_ref IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 4. Multi-resource call_resource_link + historical backfill
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS voice.call_resource_link (
  link_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  voice_session_id uuid NOT NULL REFERENCES voice.session (voice_session_id),
  call_id varchar(100) NOT NULL,
  intent_id uuid REFERENCES voice.intent (intent_id),
  resource_type varchar(40) NOT NULL CHECK (
    resource_type IN ('order', 'customer_case', 'refund', 'callback', 'operation')
  ),
  resource_ref varchar(120) NOT NULL,
  ownership_source varchar(40) NOT NULL DEFAULT 'receipt_bound',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_voice_call_resource_link_unique
  ON voice.call_resource_link (voice_session_id, resource_type, resource_ref);
CREATE INDEX IF NOT EXISTS idx_voice_call_resource_link_call
  ON voice.call_resource_link (call_id, resource_type);

INSERT INTO voice.call_resource_link (
  voice_session_id, call_id, intent_id, resource_type, resource_ref, ownership_source
)
SELECT DISTINCT
  i.voice_session_id,
  s.call_id,
  i.intent_id,
  'order',
  i.bound_order_id,
  'backfill_intent'
FROM voice.intent AS i
JOIN voice.session AS s ON s.voice_session_id = i.voice_session_id
WHERE i.bound_order_id IS NOT NULL
ON CONFLICT (voice_session_id, resource_type, resource_ref) DO NOTHING;

INSERT INTO voice.call_resource_link (
  voice_session_id, call_id, intent_id, resource_type, resource_ref, ownership_source
)
SELECT DISTINCT
  i.voice_session_id,
  r.call_id,
  r.intent_id,
  'order',
  r.order_id,
  'backfill_receipt'
FROM voice.command_receipt AS r
JOIN voice.intent AS i ON i.intent_id = r.intent_id
WHERE r.order_id IS NOT NULL
ON CONFLICT (voice_session_id, resource_type, resource_ref) DO NOTHING;

INSERT INTO voice.call_resource_link (
  voice_session_id, call_id, intent_id, resource_type, resource_ref, ownership_source
)
SELECT DISTINCT
  s.voice_session_id,
  c.call_id,
  NULL::uuid,
  'order',
  c.linked_order_id,
  'backfill_call_session'
FROM crm.phase1_call_sessions AS c
JOIN voice.session AS s ON s.voice_session_id = c.voice_session_id
WHERE c.linked_order_id IS NOT NULL
ON CONFLICT (voice_session_id, resource_type, resource_ref) DO NOTHING;

-- ---------------------------------------------------------------------------
-- 5. voice.proposal
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS voice.proposal (
  proposal_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  proposal_ref varchar(120) UNIQUE NOT NULL,
  voice_session_id uuid NOT NULL REFERENCES voice.session (voice_session_id),
  intent_id uuid NOT NULL REFERENCES voice.intent (intent_id),
  task_ref varchar(120) NOT NULL,
  operation_ref varchar(120) NOT NULL,
  proposal_version integer NOT NULL CHECK (proposal_version >= 1),
  effect varchar(60) NOT NULL CHECK (
    effect IN (
      'create_booking', 'change_booking', 'cancel_booking',
      'create_customer_case', 'append_customer_case',
      'execute_policy_refund', 'submit_refund_review', 'schedule_callback'
    )
  ),
  resource_refs jsonb NOT NULL DEFAULT '[]'::jsonb,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  payload_hash varchar(128) NOT NULL,
  resource_versions jsonb NOT NULL DEFAULT '{}'::jsonb,
  policy_version varchar(120) NOT NULL,
  identity_grant_ref varchar(120),
  location_evidence_refs jsonb NOT NULL DEFAULT '[]'::jsonb,
  amount_minor integer,
  currency varchar(10),
  amount_basis varchar(20) CHECK (amount_basis IS NULL OR amount_basis IN ('fixed', 'estimate')),
  authoritative_readback text NOT NULL,
  readback_version varchar(80) NOT NULL,
  confirmation_purpose varchar(60) NOT NULL,
  status varchar(30) NOT NULL DEFAULT 'prepared' CHECK (
    status IN (
      'prepared', 'presenting', 'awaiting_confirmation',
      'confirmed', 'invalidated', 'expired', 'consumed'
    )
  ),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_voice_proposal_session_task
  ON voice.proposal (voice_session_id, task_ref, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_voice_proposal_operation
  ON voice.proposal (operation_ref, proposal_version DESC);

DROP TRIGGER IF EXISTS trg_touch_voice_proposal ON voice.proposal;
CREATE TRIGGER trg_touch_voice_proposal
BEFORE UPDATE ON voice.proposal
FOR EACH ROW EXECUTE FUNCTION admin.touch_updated_at();

-- ---------------------------------------------------------------------------
-- 6. Extend voice.confirmation
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  c record;
BEGIN
  FOR c IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'voice.confirmation'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) LIKE '%confirmation_method%'
  LOOP
    EXECUTE format('ALTER TABLE voice.confirmation DROP CONSTRAINT %I', c.conname);
  END LOOP;
END $$;

ALTER TABLE voice.confirmation
  ADD CONSTRAINT chk_voice_confirmation_method CHECK (
    confirmation_method IN ('speech', 'dtmf', 'speech_llm')
  );

ALTER TABLE voice.confirmation
  ADD COLUMN IF NOT EXISTS proposal_id uuid REFERENCES voice.proposal (proposal_id),
  ADD COLUMN IF NOT EXISTS confirmation_purpose varchar(60) NOT NULL DEFAULT 'create_booking',
  ADD COLUMN IF NOT EXISTS source_utterance_refs jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS decision varchar(20),
  ADD COLUMN IF NOT EXISTS playback_generation integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS armed_after_playback_seq bigint;

-- Enforce at most one active confirmation slot per voice session.
CREATE UNIQUE INDEX IF NOT EXISTS uq_voice_confirmation_session_active_slot
  ON voice.confirmation (voice_session_id)
  WHERE state IN ('readback_playing', 'awaiting_answer');

-- ---------------------------------------------------------------------------
-- 7. voice.identity_grant & voice.location_task & voice.application_event
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS voice.identity_grant (
  grant_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  grant_ref varchar(120) UNIQUE NOT NULL,
  voice_session_id uuid NOT NULL REFERENCES voice.session (voice_session_id),
  purpose varchar(40) NOT NULL CHECK (
    purpose IN ('booking_access', 'case_access', 'refund_access', 'callback_contact')
  ),
  subject_ref varchar(120),
  actor_role varchar(30) NOT NULL CHECK (
    actor_role IN ('passenger', 'booker', 'delegate', 'callback_recipient')
  ),
  contact_ref varchar(120),
  masked_destination varchar(120),
  verified_method varchar(40) NOT NULL,
  account_verified boolean NOT NULL DEFAULT false,
  allowed_resource_refs jsonb NOT NULL DEFAULT '[]'::jsonb,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_voice_identity_grant_session
  ON voice.identity_grant (voice_session_id, purpose, expires_at DESC);

CREATE TABLE IF NOT EXISTS voice.location_task (
  location_task_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  location_task_ref varchar(120) UNIQUE NOT NULL,
  voice_session_id uuid NOT NULL REFERENCES voice.session (voice_session_id),
  task_ref varchar(120) NOT NULL,
  field varchar(20) NOT NULL CHECK (field IN ('pickup', 'dropoff')),
  resolution_version integer NOT NULL DEFAULT 1,
  resolution_state varchar(40) NOT NULL DEFAULT 'collecting_clues' CHECK (
    resolution_state IN (
      'collecting_clues', 'candidates', 'selection_required',
      'resolved', 'operationally_validated'
    )
  ),
  current_clues jsonb NOT NULL DEFAULT '[]'::jsonb,
  rejected_candidate_refs jsonb NOT NULL DEFAULT '[]'::jsonb,
  candidates jsonb NOT NULL DEFAULT '[]'::jsonb,
  selected_candidate_ref varchar(120),
  location_ref varchar(120),
  location_kind varchar(40),
  resolved_location jsonb,
  pickup_plan jsonb,
  operational_status varchar(30) NOT NULL DEFAULT 'not_checked' CHECK (
    operational_status IN ('not_checked', 'needs_input', 'eligible', 'ineligible', 'unknown')
  ),
  expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_voice_location_task_field
  ON voice.location_task (voice_session_id, task_ref, field);

DROP TRIGGER IF EXISTS trg_touch_voice_location_task ON voice.location_task;
CREATE TRIGGER trg_touch_voice_location_task
BEFORE UPDATE ON voice.location_task
FOR EACH ROW EXECUTE FUNCTION admin.touch_updated_at();

CREATE TABLE IF NOT EXISTS voice.application_event (
  application_event_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_ref varchar(120) UNIQUE NOT NULL,
  voice_session_id uuid NOT NULL REFERENCES voice.session (voice_session_id),
  event_sequence bigint NOT NULL,
  task_ref varchar(120),
  operation_ref varchar(120),
  handoff_ref varchar(120),
  resource_version varchar(120),
  causation_ref varchar(120),
  event_type varchar(80) NOT NULL,
  public_projection jsonb NOT NULL DEFAULT '{}'::jsonb,
  occurred_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_voice_application_event_seq
  ON voice.application_event (voice_session_id, event_sequence);

SELECT voice._make_append_only('voice.application_event');

-- ---------------------------------------------------------------------------
-- 8. Extend voice.handoff for waiting-mode, lease rebind, and media ack
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  c record;
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'voice' AND table_name = 'handoff' AND column_name = 'queue_status'
  ) THEN
    FOR c IN
      SELECT conname
      FROM pg_constraint
      WHERE conrelid = 'voice.handoff'::regclass
        AND contype = 'c'
        AND pg_get_constraintdef(oid) LIKE '%queue_status%'
    LOOP
      EXECUTE format('ALTER TABLE voice.handoff DROP CONSTRAINT %I', c.conname);
    END LOOP;

    ALTER TABLE voice.handoff
      ADD CONSTRAINT ck_voice_handoff_queue_status CHECK (
        queue_status IN (
          'queued', 'ringing', 'assigned', 'bridging', 'connecting', 'connected',
          'unanswered', 'caller_dropped', 'agent_dropped', 'cancelled',
          'unavailable', 'recovering', 'failed', 'completed'
        )
      );
  END IF;
END $$;

ALTER TABLE voice.handoff
  ADD COLUMN IF NOT EXISTS handoff_status varchar(30) NOT NULL DEFAULT 'queued',
  ADD COLUMN IF NOT EXISTS rebound_lease_epoch integer,
  ADD COLUMN IF NOT EXISTS media_ack_at timestamptz,
  ADD COLUMN IF NOT EXISTS media_ack_version integer,
  ADD COLUMN IF NOT EXISTS cancelled_at timestamptz,
  ADD COLUMN IF NOT EXISTS replaced_by_callback_id uuid REFERENCES voice.callback_task (task_id);

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'voice' AND table_name = 'handoff' AND column_name = 'queue_status'
  ) THEN
    UPDATE voice.handoff
    SET handoff_status = CASE queue_status
      WHEN 'queued' THEN 'queued'
      WHEN 'assigned' THEN 'ringing'
      WHEN 'bridging' THEN 'connecting'
      WHEN 'connected' THEN 'connected'
      WHEN 'cancelled' THEN 'cancelled'
      WHEN 'failed' THEN 'unavailable'
      WHEN 'completed' THEN 'connected'
      ELSE 'queued'
    END
    WHERE handoff_status = 'queued' AND queue_status <> 'queued';
  END IF;
END $$;
