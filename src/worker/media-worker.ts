/**
 * Media worker: claims a production job, runs the episode pipeline, stores the rendered
 * videos and carousel slides durably and records where they are. Publishing still goes only through the
 * adapter it is given (DryRunAdapter in every entry point of this repository).
 */
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Db } from "../lib/db.js";
import { recordEvent } from "../lib/db.js";
import type { PlatformAdapter } from "../distribution/adapter.js";
import { runEpisode, type EpisodeReport, type OutputFile } from "../pipeline/episode.js";
import { syntheticEpisode, syntheticRecording } from "../pipeline/synthetic.js";
import type { ObjectStore } from "../storage/object-store.js";

/** What a job asks for. Recordings are synthetic or fetched from a URL and checked against their hash. */
export interface JobSpec {
  contentId: string;
  title?: string;
  /** Whether the uploader holds rights over the recording. Without them the pipeline must block. */
  rights: boolean;
  recording: { kind: "synthetic"; seconds: number } | { kind: "url"; url: string; sha256: string };
}

export async function enqueueJob(db: Db, spec: JobSpec): Promise<string> {
  const r = await db.query<{ id: string }>("INSERT INTO media_jobs (content_id, spec) VALUES ($1, $2) RETURNING id", [spec.contentId, spec]);
  await recordEvent(db, null, "job.enqueued", { jobId: r.rows[0]!.id, contentId: spec.contentId });
  return r.rows[0]!.id;
}

export type JobOutcome =
  | { status: "idle" }
  | { status: "done"; jobId: string; report: EpisodeReport; stored: Record<string, string> }
  | { status: "failed"; jobId: string; error: string; willRetry: boolean };

export class MediaWorker {
  constructor(
    private readonly db: Db,
    private readonly store: ObjectStore,
    private readonly adapter: PlatformAdapter,
    private readonly opts: { workerId: string; leaseMs?: number; fetchRecording?: (url: string) => Promise<Buffer> },
  ) {}

  /** Claim one job (pending, or running with an expired lease) and run it to completion. */
  async runOnce(): Promise<JobOutcome> {
    const leaseMs = this.opts.leaseMs ?? 15 * 60_000;
    // Jobs whose lease expired on their last allowed attempt are failed, not retried forever.
    await this.db.query(
      `UPDATE media_jobs SET status = 'failed', last_error = coalesce(last_error, 'lease expired'), updated_at = now()
        WHERE status = 'running' AND lease_until < now() AND attempts >= max_attempts`,
    );
    const claimed = await this.db.query<{ id: string; spec: JobSpec; attempts: number; max_attempts: number }>(
      `UPDATE media_jobs SET status = 'running', attempts = attempts + 1, lease_owner = $1,
              lease_until = now() + make_interval(secs => $2 / 1000.0), updated_at = now()
        WHERE id = (SELECT id FROM media_jobs
                     WHERE (status = 'pending' OR (status = 'running' AND lease_until < now())) AND attempts < max_attempts
                     ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 1)
        RETURNING id, spec, attempts, max_attempts`,
      [this.opts.workerId, leaseMs],
    );
    const job = claimed.rows[0];
    if (!job) return { status: "idle" };
    await recordEvent(this.db, null, "job.started", { jobId: job.id, contentId: job.spec.contentId, attempt: job.attempts, worker: this.opts.workerId });

    const dir = await mkdtemp(join(tmpdir(), `job-${job.id}-`));
    try {
      const rec = await this.recording(job.spec, dir);
      const stored: Record<string, string> = {};
      const report = await runEpisode(this.db, this.adapter, syntheticEpisode(rec, dir, job.spec), {
        afterQc: async (outputs) => {
          for (const o of Object.values(outputs)) {
            for (const f of o.files) stored[f.key] = await this.persist(f.key, f.path, f.contentType);
          }
        },
      });
      await this.db.query(
        "UPDATE media_jobs SET status = 'done', report = $2, lease_until = NULL, last_error = NULL, updated_at = now() WHERE id = $1",
        [job.id, JSON.stringify({ stages: report.stages, stored })],
      );
      await recordEvent(this.db, null, "job.done", { jobId: job.id, contentId: job.spec.contentId });
      return { status: "done", jobId: job.id, report, stored };
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      const willRetry = job.attempts < job.max_attempts;
      await this.db.query(
        "UPDATE media_jobs SET status = $2, last_error = $3, lease_until = NULL, updated_at = now() WHERE id = $1",
        [job.id, willRetry ? "pending" : "failed", error],
      );
      await recordEvent(this.db, null, "job.failed", { jobId: job.id, contentId: job.spec.contentId, error, willRetry });
      return { status: "failed", jobId: job.id, error, willRetry };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  async drain(max = 100): Promise<JobOutcome[]> {
    const out: JobOutcome[] = [];
    for (let i = 0; i < max; i++) {
      const o = await this.runOnce();
      if (o.status === "idle") break;
      out.push(o);
    }
    return out;
  }

  private async recording(spec: JobSpec, dir: string): Promise<{ path: string; sha256: string }> {
    if (spec.recording.kind === "synthetic") return syntheticRecording(dir, spec.recording.seconds);
    if (!this.opts.fetchRecording) throw new Error("this worker cannot fetch recordings");
    const bytes = await this.opts.fetchRecording(spec.recording.url);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    if (sha256 !== spec.recording.sha256) throw new Error(`recording hash mismatch: expected ${spec.recording.sha256.slice(0, 12)}, got ${sha256.slice(0, 12)}`);
    const path = join(dir, "recording.mp4");
    await writeFile(path, bytes);
    return { path, sha256 };
  }

  /** Upload once per (artifact, store); content addressing makes a stored copy valid forever. */
  private async persist(key: string, path: string, contentType: OutputFile["contentType"]): Promise<string> {
    const known = await this.db.query<{ url: string }>("SELECT url FROM artifact_objects WHERE artifact_key = $1 AND store = $2", [key, this.store.name]);
    if (known.rows[0]) return known.rows[0].url;
    const o = await this.store.put(key, path, contentType);
    await this.db.query(
      `INSERT INTO artifact_objects (artifact_key, store, url, content_type, size_bytes) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (artifact_key, store) DO NOTHING`,
      [key, this.store.name, o.url, contentType, o.sizeBytes],
    );
    return o.url;
  }
}
