-- Media QC results per artifact and QC version (backlog I08).
-- A result is immutable evidence of what a given QC version saw; re-running a newer
-- QC version adds a row instead of overwriting.
CREATE TABLE media_qc (
  artifact_key  text NOT NULL REFERENCES artifacts(key),
  qc_version    text NOT NULL,
  passed        boolean NOT NULL,
  findings      jsonb NOT NULL,
  metrics       jsonb NOT NULL DEFAULT '{}',
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (artifact_key, qc_version)
);
