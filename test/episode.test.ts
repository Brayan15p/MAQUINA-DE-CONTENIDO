import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Db } from "../src/lib/db.js";
import { DryRunAdapter } from "../src/distribution/adapter.js";
import { recordEvidence, retractEvidence } from "../src/provenance/evidence.js";
import { runEpisode } from "../src/pipeline/episode.js";
import { SYNTHETIC_ACCOUNTS, SYNTHETIC_EVIDENCE, syntheticEpisode, syntheticRecording } from "../src/pipeline/synthetic.js";
import { freshDb } from "./helpers.js";

let db: Db;
let dir: string;
let rec: { path: string; sha256: string };

before(async () => {
  db = await freshDb();
  for (const [id, platform] of SYNTHETIC_ACCOUNTS) await db.query("INSERT INTO accounts (id, platform) VALUES ($1, $2)", [id, platform]);
  await recordEvidence(db, { ...SYNTHETIC_EVIDENCE });
  dir = await mkdtemp(join(tmpdir(), "episode-"));
  rec = await syntheticRecording(dir);
});
after(async () => {
  await db.end();
  await rm(dir, { recursive: true, force: true });
});

test("an episode goes from recording to (dry-run) publication on every target", { timeout: 180_000 }, async () => {
  const adapter = new DryRunAdapter();
  const r = await runEpisode(db, adapter, syntheticEpisode(rec, dir, { contentId: "CNT-E2E-1" }));
  assert.deepEqual(r.stages.map((s) => [s.stage, s.ok]), [
    ["render", true], ["qc", true], ["qc", true], ["provenance", true], ["approval", true], ["dispatch", true],
  ], JSON.stringify(r.stages));
  assert.deepEqual(Object.values(r.outcomes).map((o) => o.finalStatus), ["confirmed", "confirmed"]);
  assert.equal(adapter.sent.size, 2, "exactly one send per target account");
  const trail = await db.query("SELECT type FROM events WHERE type LIKE 'pipeline.%' AND data->>'contentId' = 'CNT-E2E-1'");
  assert.equal(trail.rowCount, 6, "every stage is in the audit trail");

  // Re-running the same episode renders nothing new and publishes nothing twice.
  const again = await runEpisode(db, adapter, syntheticEpisode(rec, dir, { contentId: "CNT-E2E-1" }));
  assert.equal(again.stages[0]!.detail.executed, 0, "fully cached");
  assert.equal(adapter.sent.size, 2, "the stable intent is not re-sent");
});

test("without rights over the recording nothing is published, and the reason is recorded", { timeout: 180_000 }, async () => {
  const adapter = new DryRunAdapter();
  // A different recording: rights are per source, and the first one is now licensed.
  const other = await syntheticRecording(await mkdtemp(join(dir, "other-")), 11);
  const r = await runEpisode(db, adapter, syntheticEpisode(other, dir, { contentId: "CNT-E2E-2", rights: false }));
  assert.equal(adapter.sent.size, 0);
  for (const o of Object.values(r.outcomes)) {
    assert.equal(o.status, "blocked");
    assert.match((o as { reason: string }).reason, /rights missing/);
  }
});

test("retracting the evidence after publication flags the published posts for correction", { timeout: 60_000 }, async () => {
  const impact = await retractEvidence(db, "EXP-001", "dataset had a bug", "andres");
  const published = await db.query<{ id: string }>("SELECT id FROM publication_intents WHERE content_id = 'CNT-E2E-1' ORDER BY id");
  assert.deepEqual([...impact.correctionRequired].sort(), published.rows.map((r) => r.id), "both live posts need a correction");
  const ev = await db.query("SELECT 1 FROM events WHERE type = 'provenance.correction_required' AND intent_id = ANY($1)", [published.rows.map((r) => r.id)]);
  assert.equal(ev.rowCount, 2);
});
