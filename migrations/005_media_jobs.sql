-- Production jobs for the media worker, and where rendered artifacts are stored (backlog I10).
-- A job is claimed with SKIP LOCKED and a lease, like the outbox: a crashed worker's job
-- becomes claimable again once its lease expires; attempts are counted.
CREATE TYPE job_status AS ENUM ('pending', 'running', 'done', 'failed');

CREATE TABLE media_jobs (
  id           bigserial PRIMARY KEY,
  content_id   text NOT NULL,
  spec         jsonb NOT NULL,            -- episode input: CIR, transcript, claims, targets, recording ref
  status       job_status NOT NULL DEFAULT 'pending',
  attempts     integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  max_attempts integer NOT NULL DEFAULT 3 CHECK (max_attempts > 0),
  lease_owner  text,
  lease_until  timestamptz,
  report       jsonb,
  last_error   text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX media_jobs_ready ON media_jobs (created_at) WHERE status IN ('pending', 'running');

-- Content-addressed: the bytes behind a key never change, so a stored copy is valid forever.
CREATE TABLE artifact_objects (
  artifact_key text NOT NULL REFERENCES artifacts(key),
  store        text NOT NULL,             -- 'vercel-blob', 'fs', ...
  url          text NOT NULL,
  content_type text NOT NULL,
  size_bytes   bigint NOT NULL CHECK (size_bytes >= 0),
  stored_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (artifact_key, store)
);
