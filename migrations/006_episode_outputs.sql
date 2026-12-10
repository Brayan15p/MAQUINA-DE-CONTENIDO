-- What one episode version produced, by output (backlog I10): the full post, each short
-- clip and each carousel. One row per (content, version, output); a re-run of the same
-- version updates it in place (a newer QC version or renderer may change the result).
CREATE TABLE episode_outputs (
  content_id       text NOT NULL,
  content_version  integer NOT NULL CHECK (content_version >= 1),
  output_id        text NOT NULL,            -- 'composition:<profile>' or 'carousel:<id>'
  kind             text NOT NULL CHECK (kind IN ('post', 'clip', 'carousel')),
  artifact_key     text NOT NULL REFERENCES artifacts(key),
  -- What a platform receives, in order: one video, or the carousel's slide images.
  media_keys       text[] NOT NULL,
  qc_version       text NOT NULL,
  qc_passed        boolean NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (content_id, content_version, output_id),
  CONSTRAINT output_id_matches_kind CHECK (
    (kind = 'carousel') = (output_id LIKE 'carousel:%') AND (kind <> 'carousel') = (output_id LIKE 'composition:%')),
  -- A video post is exactly its own artifact; a carousel is 2 to 10 slide images.
  CONSTRAINT media_shape CHECK (
    CASE WHEN kind = 'carousel' THEN cardinality(media_keys) BETWEEN 2 AND 10
         ELSE media_keys = ARRAY[artifact_key] END),
  -- QC evidence for the output must exist: no row claims a result that was never stored.
  CONSTRAINT qc_recorded FOREIGN KEY (artifact_key, qc_version) REFERENCES media_qc (artifact_key, qc_version)
);
CREATE INDEX episode_outputs_recent ON episode_outputs (updated_at DESC);
