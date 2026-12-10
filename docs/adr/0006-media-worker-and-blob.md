# ADR 0006 — Media worker and durable media storage (Vercel Blob)

## Context
I10 needs episodes rendered outside a developer's laptop and the resulting videos viewable from
the operator console. Rendering needs ffmpeg, so it cannot run inside a Vercel function.

## Decision
- **Queue in Postgres** (`media_jobs`, migration 005): claimed with `FOR UPDATE SKIP LOCKED` and a
  lease; a crashed worker's job is reclaimed after the lease; `max_attempts` bounds retries.
  Same pattern as the outbox, no new infrastructure.
- **Worker** (`src/worker/media-worker.ts`): any machine with ffmpeg. Today it runs in GitHub
  Actions (`media-worker.yml`, on demand and every 30 min). It publishes only through `DryRunAdapter`.
- **Storage behind `ObjectStore`**, first implementation **Vercel Blob**. Objects are keyed by
  content hash, uploaded once per (artifact, store) and recorded in `artifact_objects` *before*
  any intent is queued, so nothing is published that we cannot show or audit later.
- **The worker never holds the Blob read-write token.** It authenticates to the console's
  `/api/upload-token` with `WORKER_UPLOAD_SECRET` and gets a 10-minute token valid for one path
  (`media/<sha256>.mp4`), `video/mp4` only, ≤ 512 MB. A leaked worker secret cannot read the DB
  beyond its role nor overwrite anything but content-addressed media.
- **New dependency `@vercel/blob`** (official SDK, no transitive native code). Justification:
  hand-rolling the upload protocol is riskier than the SDK; it is loaded lazily, only when a token is set.
- **Cache hits require local bytes**: the artifact table is shared by all workers but each worker's
  blob directory is not; the engine now re-renders a hit whose file is absent instead of failing.

## Consequences
- Blob URLs are public but unguessable (content hash). Fine for synthetic and pre-publication
  review media; unreleased client media should move to a private store or signed URLs before
  real recordings are processed. Revisit then.
- Swapping to S3/R2 is a new `ObjectStore`, not a pipeline change.
- GitHub Actions minutes are the worker's cost; a long-running worker replaces it when volume grows.
