import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Db } from "../src/lib/db.js";
import { DryRunAdapter } from "../src/distribution/adapter.js";
import { recordEvidence } from "../src/provenance/evidence.js";
import { SYNTHETIC_ACCOUNTS, SYNTHETIC_EVIDENCE } from "../src/pipeline/synthetic.js";
import { FsObjectStore } from "../src/storage/object-store.js";
import { enqueueJob, MediaWorker } from "../src/worker/media-worker.js";
import { freshDb } from "./helpers.js";

let db: Db;
let dir: string;

before(async () => {
  db = await freshDb();
  for (const [id, platform] of SYNTHETIC_ACCOUNTS) await db.query("INSERT INTO accounts (id, platform) VALUES ($1, $2)", [id, platform]);
  await recordEvidence(db, { ...SYNTHETIC_EVIDENCE });
  dir = await mkdtemp(join(tmpdir(), "worker-"));
});
after(async () => {
  await db.end();
  await rm(dir, { recursive: true, force: true });
});

test("a job is rendered, stored durably before anything is queued, and published (dry-run)", { timeout: 180_000 }, async () => {
  const adapter = new DryRunAdapter();
  const worker = new MediaWorker(db, new FsObjectStore(join(dir, "store")), adapter, { workerId: "w1" });
  const id = await enqueueJob(db, { contentId: "CNT-W-1", rights: true, recording: { kind: "synthetic", seconds: 10 } });
  const o = await worker.runOnce();
  assert.equal(o.status, "done", JSON.stringify(o));
  if (o.status !== "done") return;
  assert.equal(o.jobId, id);
  // 1 post + 3 clips (video) and 4 carousel slides (images), each stored once by content hash.
  assert.equal(Object.keys(o.stored).length, 8);
  for (const url of Object.values(o.stored)) assert.ok(existsSync(fileURLToPath(url)), url);
  const objects = await db.query<{ kind: string; content_type: string; n: number }>(
    `SELECT x.kind, a.content_type, count(*)::int AS n FROM artifact_objects a JOIN artifacts x ON x.key = a.artifact_key
      GROUP BY 1, 2 ORDER BY 1`);
  assert.deepEqual(objects.rows, [
    { kind: "composition", content_type: "video/mp4", n: 4 },
    { kind: "slide", content_type: "image/png", n: 4 },
  ]);
  for (const url of Object.values(o.stored)) assert.match(url, /\.(mp4|png)$/);
  assert.equal(adapter.sent.size, 5);
  const job = await db.query("SELECT status, attempts FROM media_jobs WHERE id = $1", [id]);
  assert.deepEqual(job.rows[0], { status: "done", attempts: 1 });
  assert.equal((await worker.runOnce()).status, "idle", "nothing left to do");
});

test("a recording whose bytes do not match its hash is rejected; the job retries then fails", { timeout: 60_000 }, async () => {
  const worker = new MediaWorker(db, new FsObjectStore(join(dir, "store")), new DryRunAdapter(), {
    workerId: "w2", fetchRecording: async () => Buffer.from("tampered"),
  });
  const id = await enqueueJob(db, { contentId: "CNT-W-2", rights: true, recording: { kind: "url", url: "https://example.invalid/r.mp4", sha256: "0".repeat(64) } });
  const outcomes = await worker.drain();
  assert.deepEqual(outcomes.map((o) => o.status), ["failed", "failed", "failed"]);
  assert.match((outcomes[0] as { error: string }).error, /hash mismatch/);
  const job = await db.query("SELECT status, attempts FROM media_jobs WHERE id = $1", [id]);
  assert.deepEqual(job.rows[0], { status: "failed", attempts: 3 });
});

test("a job abandoned by a crashed worker is reclaimed after its lease expires", { timeout: 180_000 }, async () => {
  const id = await enqueueJob(db, { contentId: "CNT-W-3", rights: true, recording: { kind: "synthetic", seconds: 10 } });
  // Simulate a worker that claimed the job and died.
  await db.query("UPDATE media_jobs SET status = 'running', attempts = 1, lease_owner = 'dead', lease_until = now() - interval '1 second' WHERE id = $1", [id]);
  const o = await new MediaWorker(db, new FsObjectStore(join(dir, "store")), new DryRunAdapter(), { workerId: "w3" }).runOnce();
  assert.equal(o.status, "done", JSON.stringify(o));
  const job = await db.query("SELECT attempts, lease_owner FROM media_jobs WHERE id = $1", [id]);
  assert.deepEqual(job.rows[0], { attempts: 2, lease_owner: "w3" });
});
