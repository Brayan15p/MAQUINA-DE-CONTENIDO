/**
 * Runs synthetic episodes end to end against DATABASE_URL (migrating it first), with the
 * DryRunAdapter only: one clean episode, one without rights over its recording.
 *   DATABASE_URL=... npx tsx scripts/seed-demo.ts
 */
import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPool } from "../src/lib/db.js";
import { migrate } from "../src/lib/migrate.js";
import { DryRunAdapter } from "../src/distribution/adapter.js";
import { recordEvidence } from "../src/provenance/evidence.js";
import { runEpisode } from "../src/pipeline/episode.js";
import { SYNTHETIC_ACCOUNTS, SYNTHETIC_EVIDENCE, syntheticEpisode, syntheticRecording } from "../src/pipeline/synthetic.js";

const db = createPool();
await migrate(db);
for (const [id, platform] of SYNTHETIC_ACCOUNTS) {
  await db.query("INSERT INTO accounts (id, platform) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING", [id, platform]);
}
if (!(await db.query("SELECT 1 FROM evidence WHERE id = $1", [SYNTHETIC_EVIDENCE.id])).rowCount) await recordEvidence(db, { ...SYNTHETIC_EVIDENCE });

const dir = await mkdtemp(join(tmpdir(), "seed-"));
const adapter = new DryRunAdapter();
const a = await syntheticRecording(dir, 10);
const b = await syntheticRecording(await mkdtemp(join(dir, "b-")), 11);
await mkdir(dir, { recursive: true });
for (const [rec, contentId, rights] of [[a, "CNT-AGENTES-01", true], [b, "CNT-SIN-DERECHOS", false]] as const) {
  const r = await runEpisode(db, adapter, syntheticEpisode(rec, dir, { contentId, rights }));
  console.log(contentId, r.stages.map((s) => `${s.stage}:${s.ok ? "ok" : "x"}`).join(" "));
}
await db.end();
