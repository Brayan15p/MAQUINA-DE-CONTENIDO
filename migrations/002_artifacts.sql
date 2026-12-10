-- Content-addressed artifact registry with lineage (backlog I03).
-- key = hash(kind, renderer version, recipe, input keys); see src/production/dag.ts.

CREATE TABLE artifacts (
  key           text PRIMARY KEY CHECK (key ~ '^[0-9a-f]{64}$'),
  kind          text NOT NULL,
  path          text NOT NULL,
  size_bytes    bigint NOT NULL CHECK (size_bytes >= 0),
  bytes_sha256  text NOT NULL CHECK (bytes_sha256 ~ '^[0-9a-f]{64}$'),
  created_at    timestamptz NOT NULL DEFAULT now()
);

-- Edges point from an artifact to what it consumed. input_key may name a raw
-- source, which is not an artifact row, so there is no foreign key on it.
CREATE TABLE artifact_inputs (
  artifact_key  text NOT NULL REFERENCES artifacts(key),
  input_key     text NOT NULL,
  position      integer NOT NULL,
  PRIMARY KEY (artifact_key, position)
);
CREATE INDEX artifact_inputs_by_input ON artifact_inputs (input_key);
