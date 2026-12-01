-- V0145__passenger_knowledge_corpus.sql
-- UV-RAG-001: independent Passenger corpus with document/chunk versioning,
-- source/content hashing, approval+retraction audit, effective dates and
-- tenant/line/service-area/product/language scope (SD
-- docs/02-architecture/voice-rag-and-dialogue-governance-20261130.md §3/§4).
--
-- Design principle 6 ("Passenger corpus 與後台管理知識庫隔離") is enforced by
-- giving this corpus its own schema, distinct from both the operational
-- `voice.*` tables (UV-EXEC-002, V0086) and the file-based platform-admin
-- assistant knowledge base
-- (apps/api/src/modules/platform-admin-assistant/knowledge/). Nothing here
-- reads or writes those.
--
-- Every content-bearing row is append-only (new content = new version, new
-- audit row), reusing `voice._make_append_only` (V0086) rather than
-- redefining the same guard. `document_version` never carries a mutable
-- approval_status column -- the governance doc's "核准／撤回稽核" requirement
-- means the audit trail IS the authority, not a column a writer can flip
-- without leaving evidence. `document_version_status` derives the current
-- status by reading the latest audit row per (document_id, version).

CREATE SCHEMA IF NOT EXISTS passenger_knowledge;

CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- 1. document_version (append-only; one row per authored version) ---------
CREATE TABLE IF NOT EXISTS passenger_knowledge.document_version (
  document_id uuid NOT NULL,
  version integer NOT NULL,
  source_uri text NOT NULL,
  source_hash varchar(128) NOT NULL,
  content_hash varchar(128) NOT NULL,
  -- Scope is resolved from the trusted call session (brand/line/service
  -- area/product), never from model/user input (SD §4 step 1). NULL in
  -- line_id/service_area_id/product_code is a deliberate, content-owner-
  -- authored "applies to all X within tenant" breadth, not a missing value;
  -- tenant_id and language are always required.
  tenant_id varchar(100) NOT NULL,
  line_id varchar(100),
  service_area_id uuid REFERENCES ops.service_area_boundaries (service_area_id),
  product_code varchar(100),
  language varchar(20) NOT NULL,
  -- Fixed to 'passenger': this schema never carries back-office/admin
  -- knowledge (SD principle 6). A future admin-visible corpus would be a
  -- different schema, not a different value here.
  visibility varchar(20) NOT NULL DEFAULT 'passenger' CHECK (visibility = 'passenger'),
  title text NOT NULL,
  effective_from timestamptz NOT NULL,
  effective_to timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by varchar(100) NOT NULL,
  PRIMARY KEY (document_id, version),
  CHECK (effective_to IS NULL OR effective_to > effective_from)
);

CREATE INDEX IF NOT EXISTS idx_passenger_knowledge_document_version_scope
  ON passenger_knowledge.document_version (tenant_id, language, effective_from, effective_to);

SELECT voice._make_append_only('passenger_knowledge.document_version');

-- 2. document_audit (append-only approval/retraction evidence) -------------
-- `occurred_at` uses `clock_timestamp()`, not `now()`: `now()`/
-- `transaction_timestamp()` is frozen to the enclosing transaction's start
-- for its whole duration, including nested `DatabaseService.withTransaction`
-- calls that reuse an already-open ambient transaction via SAVEPOINT
-- (apps/api/src/common/db/database.service.ts). A long-lived caller that
-- opens a transaction, waits, then appends a 'retired' row would otherwise
-- stamp that row with a transaction-start time earlier than a concurrent,
-- already-committed 'approved' row it is meant to supersede.
CREATE TABLE IF NOT EXISTS passenger_knowledge.document_audit (
  audit_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  document_id uuid NOT NULL,
  version integer NOT NULL,
  action varchar(20) NOT NULL CHECK (action IN ('submitted', 'approved', 'rejected', 'retired')),
  actor varchar(100) NOT NULL,
  reason text,
  occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  sequence bigserial NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (document_id, version) REFERENCES passenger_knowledge.document_version (document_id, version)
);

-- `sequence` (bigserial) is the authority for "most recent transition", not
-- `occurred_at`: `nextval()` always advances at actual statement-execution
-- time regardless of the calling transaction's own start time, so it stays
-- correctly ordered even when a transition is appended from a long-lived
-- ambient transaction. `occurred_at` is retained for display/audit only.
CREATE INDEX IF NOT EXISTS idx_passenger_knowledge_document_audit_version
  ON passenger_knowledge.document_audit (document_id, version, sequence DESC);

SELECT voice._make_append_only('passenger_knowledge.document_audit');

-- A version's current governance status is whatever its most recent audit
-- row says; a version with no audit row yet has no status (not yet
-- submitted) and so can never match 'approved' in the view below. Ordered
-- by `sequence DESC` (see column comment above) as the sole authority for
-- recency -- `occurred_at` must not be used to pick the latest row.
CREATE OR REPLACE VIEW passenger_knowledge.document_version_status AS
SELECT DISTINCT ON (document_id, version)
  document_id,
  version,
  action AS last_action,
  CASE action
    WHEN 'approved' THEN 'approved'
    WHEN 'retired' THEN 'retired'
    ELSE 'draft'
  END AS approval_status,
  actor AS last_actor,
  reason AS last_reason,
  occurred_at AS status_changed_at
FROM passenger_knowledge.document_audit
ORDER BY document_id, version, sequence DESC;

-- 3. chunk (append-only retrievable units of a document version) ----------
CREATE TABLE IF NOT EXISTS passenger_knowledge.chunk (
  chunk_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  document_id uuid NOT NULL,
  version integer NOT NULL,
  ordinal integer NOT NULL,
  heading text,
  body text NOT NULL,
  -- Exact alias terms (Chinese proper nouns, addresses, service names) for
  -- the precise-match tier of retrieval (SD §4 step 3), kept alongside the
  -- lexical body rather than in a separate table since aliases are part of
  -- this chunk's authored content and version with it.
  aliases text[] NOT NULL DEFAULT '{}',
  content_hash varchar(128) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (document_id, version) REFERENCES passenger_knowledge.document_version (document_id, version),
  UNIQUE (document_id, version, ordinal)
);

CREATE INDEX IF NOT EXISTS idx_passenger_knowledge_chunk_document_version
  ON passenger_knowledge.chunk (document_id, version);

-- Lexical/full-text candidate acceleration (SD §4 step 3: "初期先用
-- PostgreSQL full-text/lexical ... 建立可測版本"). `simple` tsvector tokens
-- on unsegmented Chinese text degrade to one token per CJK run, so the
-- trigram index -- not a tsvector column -- is the useful SQL-side
-- pre-filter here; relevance ranking itself is the pure, DB-free TS baseline
-- in apps/api/src/modules/voice-passenger-knowledge/passenger-knowledge-lexical-search.ts,
-- which is what this task's unit tests exercise. Whether to add pgvector or
-- another vector service is a holdout-measurement decision (SD §4), not made
-- by this migration.
CREATE INDEX IF NOT EXISTS idx_passenger_knowledge_chunk_body_trgm
  ON passenger_knowledge.chunk USING gin (body gin_trgm_ops);

SELECT voice._make_append_only('passenger_knowledge.chunk');

-- Review round 2 fix: `voice._make_append_only` only blocks UPDATE/DELETE/
-- TRUNCATE on `chunk` -- it does nothing to stop a *new* chunk row being
-- INSERTed into a (document_id, version) that has already been submitted
-- (or approved). `document_version.content_hash` is authored from the
-- exact chunk set at submission time (SubmitPassengerKnowledgeDocumentInput
-- in passenger-knowledge.repository.ts); a chunk joining afterward would
-- silently change what a version actually contains without a new version/
-- hash, breaking that invariant. `submitDocumentVersion` already inserts
-- every chunk before its own 'submitted' audit row in the same transaction,
-- so sealing "no chunk insert once any audit row exists for this
-- (document_id, version)" rejects only chunks arriving after that point --
-- never the submission itself -- and does so transactionally: a seal
-- violation raises inside the same INSERT statement/transaction as the
-- attempted chunk write, so it rolls back with it.
CREATE OR REPLACE FUNCTION passenger_knowledge._reject_chunk_after_seal()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  -- UV-RAG-001 concurrency fix: lock the (document_id, version) row before
  -- the EXISTS check below -- the same row, same FOR UPDATE lock
  -- `recordAuditTransition` already takes in passenger-knowledge.repository.ts
  -- before it reads status and writes an approve/reject/retire audit row.
  -- Without this, this trigger's EXISTS check and that audit insert are two
  -- unrelated snapshots: under READ COMMITTED, each is taken fresh at that
  -- statement's own start, so a chunk-insert transaction that starts
  -- (and so snapshots) before a concurrent sealing transaction commits sees
  -- "not sealed yet" and proceeds, even though its own commit lands after
  -- the seal -- a version that is sealed by the time both are done gains a
  -- chunk that was never validated against that state. Taking the identical
  -- lock here makes the two writers mutually exclusive on this row: whoever
  -- arrives first blocks the other until it commits (or rolls back), so by
  -- the time this function's EXISTS check actually runs, it is guaranteed to
  -- see the other writer's committed outcome, never a stale one. This is
  -- the shared serialization boundary -- sealing is now an invariant the
  -- lock enforces across both write paths, not a property of statement
  -- ordering. `document_version` is append-only (no UPDATE/DELETE), so this
  -- lock can only ever contend with another transaction's own FOR UPDATE on
  -- the same row -- never with the append-only guard trigger.
  PERFORM 1 FROM passenger_knowledge.document_version
  WHERE document_id = NEW.document_id AND version = NEW.version
  FOR UPDATE;

  IF EXISTS (
    SELECT 1 FROM passenger_knowledge.document_audit da
    WHERE da.document_id = NEW.document_id AND da.version = NEW.version
  ) THEN
    RAISE EXCEPTION
      'passenger_knowledge.chunk: document % version % is already sealed (has an audit row); new chunks cannot join a submitted/approved version',
      NEW.document_id, NEW.version;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_passenger_knowledge_chunk_seal ON passenger_knowledge.chunk;
CREATE TRIGGER trg_passenger_knowledge_chunk_seal
  BEFORE INSERT ON passenger_knowledge.chunk
  FOR EACH ROW EXECUTE FUNCTION passenger_knowledge._reject_chunk_after_seal();
