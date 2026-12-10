# ADR 0007 — Clips and carousel as first-class episode outputs

## Context
I10 asks for one recording to become **1 post, 3 clips and 1 carousel**, each with the same
guarantees as the post: media QC, rights over every source, factual claims backed by live
evidence, stable intents and a record in the database. Until now the pipeline produced only
full compositions (one per render profile) and sent one intent per account.

## Decision
- **Clips are render profiles.** A profile gets `role: "clip"` and a `sceneIds` subset; the DAG
  already shares scene artifacts, so cutting three clips costs only their own scenes. Clips get
  a length window in QC (`CLIP_LIMITS`: 3–60 s, or the profile's `maxDurationSeconds`).
- **Carousels are a new CIR section** (`carousels[]`, optional, so older CIRs stay valid) and two
  new DAG node kinds: `slide` (a PNG) and `carousel` (a JSON manifest of its slide keys, in order).
  A slide that shows a still of the recording has the recording as an input, so lineage, rights
  and revocation reach the carousel exactly as they reach a video. Text-only slides have no source.
- **Slides are drawn with ffmpeg** (`drawtext`, `expansion=none`, word-wrapped layout in
  `slideLayout`). No new dependency. A templating engine (Playwright/Remotion) remains the plan
  for richer designs; it only has to implement the `slide` node.
- **QC (`media-qc/2`).** Per slide: PNG at the exact size, contrast, text inside the safe area at
  a readable size, *every planned line actually drawn* (catches text the engine drops silently),
  copy length. Per carousel: 2–10 slides plus all slide findings. `qcGuard` now covers
  compositions, slides and carousel manifests; a carousel intent names its manifest in
  `payload.carousel` so a carousel-level failure blocks it even when each slide passed.
- **Claims.** Factual claims stay per content version, so the carousel and clips are blocked by
  the same unsupported or retracted evidence as the post. In addition, scenes and slides that
  *cite* an evidence id that does not exist or was retracted stop approval for the whole episode.
- **Deliverables replace targets.** Each is (account, purpose, output, caption). The intent
  identity is (account, content, purpose), so three clips on one account are three intents
  (`clip:hook`, `clip:method`, `clip:result`) and a re-run never sends any of them twice.
- **`episode_outputs`** (migration 006): one row per (content, version, output) with kind, the
  media a platform receives and the QC result. Constraints keep it honest: a carousel has 2–10
  media, a video is exactly its own artifact, and the QC result it claims must exist in `media_qc`.
- **Storage**: the worker stores slides as `image/png` next to videos; the upload-token broker
  issues tokens for `video/mp4` or `image/png` only, one content-addressed path each.

## Consequences
- Bumping the renderer to `ffmpeg-renderer/2` (for `expansion=none` in title cards too)
  re-renders every scene once; published intents are untouched (they are not re-sent).
- `media-qc/1` results no longer count at dispatch; anything still queued is re-QC'd on its next run.
- Instagram and LinkedIn accept up to 20 carousel items today; we cap at 10 until a real adapter
  confirms each platform's limit (raising it needs a new migration and `QC_VERSION`).
