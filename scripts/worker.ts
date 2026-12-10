/**
 * Media worker entry point. Migrates, optionally enqueues the demo jobs, then drains the queue.
 * Storage: Vercel Blob via the console's upload-token broker when CONSOLE_URL and
 * WORKER_UPLOAD_SECRET are set, else ./media-store on disk.
 * Publishing: DryRunAdapter only.
 *   DATABASE_URL=... [CONSOLE_URL=... WORKER_UPLOAD_SECRET=...] npx tsx scripts/worker.ts [--demo] [--migrate]
 */
import { hostname } from "node:os";
import { createPool } from "../src/lib/db.js";
import { migrate, pendingMigrations } from "../src/lib/migrate.js";
import { DryRunAdapter } from "../src/distribution/adapter.js";
import { recordEvidence } from "../src/provenance/evidence.js";
import { SYNTHETIC_ACCOUNTS, SYNTHETIC_EVIDENCE } from "../src/pipeline/synthetic.js";
import { FsObjectStore, VercelBlobStore } from "../src/storage/object-store.js";
import { enqueueJob, MediaWorker } from "../src/worker/media-worker.js";

const db = createPool();
// Production workers have no DDL rights; migrations are a deploy step (npm run migrate as owner).
if (process.argv.includes("--migrate")) await migrate(db);
const pending = await pendingMigrations(db);
if (pending.length) {
  console.error(`schema is behind: run migrations first (${pending.join(", ")})`);
  process.exit(2);
}

if (process.argv.includes("--demo")) {
  for (const [id, platform] of SYNTHETIC_ACCOUNTS) {
    await db.query("INSERT INTO accounts (id, platform) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING", [id, platform]);
  }
  if (!(await db.query("SELECT 1 FROM evidence WHERE id = $1", [SYNTHETIC_EVIDENCE.id])).rowCount) await recordEvidence(db, { ...SYNTHETIC_EVIDENCE });
  const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, "");
  await enqueueJob(db, { contentId: `CNT-DEMO-${stamp}`, title: "¿Qué agente gana?", rights: true, recording: { kind: "synthetic", seconds: 10 } });
  await enqueueJob(db, { contentId: `CNT-SIN-DERECHOS-${stamp}`, rights: false, recording: { kind: "synthetic", seconds: 11 } });
}

const { CONSOLE_URL, WORKER_UPLOAD_SECRET } = process.env;
const store = CONSOLE_URL && WORKER_UPLOAD_SECRET ? new VercelBlobStore(CONSOLE_URL, WORKER_UPLOAD_SECRET) : new FsObjectStore("media-store");
console.log(`storage: ${store.name}`);
const worker = new MediaWorker(db, store, new DryRunAdapter(), {
  workerId: `${hostname()}-${process.pid}`,
  fetchRecording: async (url) => {
    const r = await fetch(url);
    if (!r.ok) throw new Error(`recording download failed: HTTP ${r.status}`);
    return Buffer.from(await r.arrayBuffer());
  },
});
let failed = 0;
for (const o of await worker.drain()) {
  if (o.status === "done") console.log(`job ${o.jobId} done`, o.report.stages.map((s) => `${s.stage}:${s.ok ? "ok" : "x"}`).join(" "), o.stored);
  if (o.status === "failed") { failed++; console.error(`job ${o.jobId} failed${o.willRetry ? " (will retry)" : ""}: ${o.error}`); }
}
await db.end();
process.exit(failed ? 1 : 0);
