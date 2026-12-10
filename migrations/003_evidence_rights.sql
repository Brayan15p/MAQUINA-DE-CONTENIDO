-- Proof and rights ledger (backlog I04).
-- Evidence backs claims; rights grants authorize use of sources. Both are
-- append-mostly: retraction and revocation are recorded, never deleted.

CREATE TABLE evidence (
  id             text PRIMARY KEY,
  kind           text NOT NULL CHECK (kind IN ('experiment', 'document', 'dataset', 'observation', 'interview')),
  title          text NOT NULL,
  source_uri     text,
  -- sha256 of the captured bytes (report, CSV, screenshot), when there are bytes.
  source_sha256  text CHECK (source_sha256 ~ '^[0-9a-f]{64}$'),
  captured_at    timestamptz NOT NULL,
  recorded_by    text NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT evidence_locatable CHECK (source_uri IS NOT NULL OR source_sha256 IS NOT NULL)
);

CREATE TABLE evidence_retractions (
  evidence_id   text PRIMARY KEY REFERENCES evidence(id),
  reason        text NOT NULL,
  retracted_by  text NOT NULL,
  retracted_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE claims (
  id               bigserial PRIMARY KEY,
  content_id       text NOT NULL,
  content_version  integer NOT NULL CHECK (content_version >= 1),
  text             text NOT NULL CHECK (length(trim(text)) > 0),
  -- factual claims must be backed by evidence; opinions and predictions are labelled as such.
  kind             text NOT NULL CHECK (kind IN ('factual', 'opinion', 'prediction')),
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (content_id, content_version, text)
);
CREATE INDEX claims_by_content ON claims (content_id, content_version);

CREATE TABLE claim_evidence (
  claim_id     bigint NOT NULL REFERENCES claims(id),
  evidence_id  text NOT NULL REFERENCES evidence(id),
  -- where in the evidence: page, row range, timestamp, figure.
  locator      text NOT NULL,
  PRIMARY KEY (claim_id, evidence_id)
);

-- A grant authorizes using one subject (a source's sha256) on some platforms for a time window.
-- No grant means no right: absence blocks, it does not allow.
CREATE TABLE rights_grants (
  id             bigserial PRIMARY KEY,
  subject_key    text NOT NULL CHECK (subject_key ~ '^[0-9a-f]{64}$'),
  holder         text NOT NULL,
  license        text NOT NULL,
  -- NULL = every platform.
  platforms      text[],
  commercial     boolean NOT NULL,
  valid_from     timestamptz NOT NULL,
  valid_until    timestamptz,
  revoked_at     timestamptz,
  revoke_reason  text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT grant_window CHECK (valid_until IS NULL OR valid_until > valid_from),
  CONSTRAINT revoke_has_reason CHECK ((revoked_at IS NULL) = (revoke_reason IS NULL))
);
CREATE INDEX rights_by_subject ON rights_grants (subject_key);

-- Only revocation may change a grant, and only once.
CREATE FUNCTION rights_grants_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'rights grants cannot be deleted; revoke instead';
  END IF;
  IF OLD.revoked_at IS NOT NULL THEN
    RAISE EXCEPTION 'grant % is already revoked', OLD.id;
  END IF;
  IF (NEW.subject_key, NEW.holder, NEW.license, NEW.platforms, NEW.commercial, NEW.valid_from, NEW.valid_until)
     IS DISTINCT FROM
     (OLD.subject_key, OLD.holder, OLD.license, OLD.platforms, OLD.commercial, OLD.valid_from, OLD.valid_until) THEN
    RAISE EXCEPTION 'grant terms are immutable; issue a new grant';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER rights_grants_immutable BEFORE UPDATE OR DELETE ON rights_grants
  FOR EACH ROW EXECUTE FUNCTION rights_grants_guard();

-- Platform of each account drives rights scope checks.
CREATE INDEX accounts_platform ON accounts (platform);
