-- Content OS control plane: publication intents, approvals, outbox, budgets,
-- kill switches and an append-only event ledger.
-- See docs/adr/0002-publication-intent.md for the invariants enforced here.

CREATE TABLE accounts (
  id          text PRIMARY KEY,
  platform    text NOT NULL,
  enabled     boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- Kill switches. 'global' stops all dispatch; 'account:<id>' stops one account.
CREATE TABLE control_flags (
  name        text PRIMARY KEY,
  halted      boolean NOT NULL DEFAULT false,
  reason      text,
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TYPE intent_status AS ENUM (
  'draft',       -- editable, not approved for its current payload
  'approved',    -- a valid approval matches the current payload hash
  'queued',      -- in the outbox, waiting for a dispatcher
  'submitting',  -- a dispatcher is calling the platform (side effect in flight)
  'confirmed',   -- platform returned an external id
  'unknown',     -- outcome ambiguous: quarantined until reconciled
  'failed',      -- permanent failure or retry budget exhausted
  'cancelled'
);

-- Stable identity: (account, content, purpose). Independent of slot and version,
-- so rescheduling or editing updates this row instead of creating a duplicate.
CREATE TABLE publication_intents (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id    text NOT NULL REFERENCES accounts(id),
  content_id    text NOT NULL,
  purpose       text NOT NULL,
  payload       jsonb NOT NULL,
  payload_hash  text NOT NULL,
  window_start  timestamptz NOT NULL,
  window_end    timestamptz NOT NULL,
  status        intent_status NOT NULL DEFAULT 'draft',
  revision      integer NOT NULL DEFAULT 1,
  external_id   text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT window_valid CHECK (window_end > window_start),
  CONSTRAINT intent_identity UNIQUE (account_id, content_id, purpose)
);

-- An approval binds a person to one exact payload hash. Any edit changes the
-- hash and therefore silently stops matching; nothing is ever "re-pointed".
CREATE TABLE approvals (
  id            bigserial PRIMARY KEY,
  intent_id     uuid NOT NULL REFERENCES publication_intents(id),
  payload_hash  text NOT NULL,
  approved_by   text NOT NULL,
  approved_at   timestamptz NOT NULL DEFAULT now(),
  revoked_at    timestamptz
);
CREATE INDEX approvals_lookup ON approvals (intent_id, payload_hash) WHERE revoked_at IS NULL;

CREATE TYPE outbox_status AS ENUM ('pending', 'leased', 'done', 'quarantined', 'dead', 'cancelled');

CREATE TABLE outbox (
  id            bigserial PRIMARY KEY,
  intent_id     uuid NOT NULL REFERENCES publication_intents(id),
  payload_hash  text NOT NULL,
  status        outbox_status NOT NULL DEFAULT 'pending',
  available_at  timestamptz NOT NULL DEFAULT now(),
  lease_owner   text,
  lease_until   timestamptz,
  fence         bigint NOT NULL DEFAULT 0,
  attempts      integer NOT NULL DEFAULT 0,
  last_error    text,
  created_at    timestamptz NOT NULL DEFAULT now()
);
-- At most one live outbox entry per intent.
CREATE UNIQUE INDEX outbox_one_live ON outbox (intent_id) WHERE status IN ('pending', 'leased');
CREATE INDEX outbox_ready ON outbox (available_at) WHERE status IN ('pending', 'leased');

-- Append-only ledger. Updates and deletes are rejected by trigger.
CREATE TABLE events (
  id          bigserial PRIMARY KEY,
  intent_id   uuid,
  type        text NOT NULL,
  data        jsonb NOT NULL DEFAULT '{}',
  at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX events_intent ON events (intent_id, id);

CREATE FUNCTION events_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'events ledger is append-only';
END $$;
CREATE TRIGGER events_no_update BEFORE UPDATE OR DELETE ON events
  FOR EACH ROW EXECUTE FUNCTION events_immutable();

-- Budgets in integer micro-units of currency to avoid float drift.
CREATE TABLE budgets (
  scope           text PRIMARY KEY,
  limit_micros    bigint NOT NULL CHECK (limit_micros >= 0),
  reserved_micros bigint NOT NULL DEFAULT 0 CHECK (reserved_micros >= 0),
  spent_micros    bigint NOT NULL DEFAULT 0 CHECK (spent_micros >= 0)
  -- No CHECK on reserved + spent <= limit: reservations are bounded atomically in
  -- reserve(), but real spend is recorded truthfully even when it overshoots,
  -- which then blocks further reservations until the limit is raised.
);

CREATE TYPE reservation_status AS ENUM ('reserved', 'settled', 'released');

CREATE TABLE budget_reservations (
  id             bigserial PRIMARY KEY,
  scope          text NOT NULL REFERENCES budgets(scope),
  amount_micros  bigint NOT NULL CHECK (amount_micros > 0),
  actual_micros  bigint,
  status         reservation_status NOT NULL DEFAULT 'reserved',
  purpose        text NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  closed_at      timestamptz
);
