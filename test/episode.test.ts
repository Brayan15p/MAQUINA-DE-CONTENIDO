import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Db } from "../src/lib/db.js";
import { DryRunAdapter } from "../src/distribution/adapter.js";
import { recordEvidence, retractEvidence } from "../src/provenance/evidence.js";
import { probe } from "../src/production/ffmpeg-renderer.js";
import { checkImage } from "../src/quality/media-qc.js";
import { runEpisode, type EpisodeInput } from "../src/pipeline/episode.js";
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

const TARGETS = ["acct-linkedin/organic", "acct-tiktok/clip:hook", "acct-tiktok/clip:method", "acct-tiktok/clip:result", "acct-instagram/carousel"];

test("one recording becomes 1 post, 3 clips and 1 carousel, each QC'd, stored and (dry-run) published", { timeout: 240_000 }, async () => {
  const adapter = new DryRunAdapter();
  const r = await runEpisode(db, adapter, syntheticEpisode(rec, dir, { contentId: "CNT-E2E-1" }));
  assert.deepEqual(r.stages.map((s) => [s.stage, s.ok]), [
    ["render", true], ["qc", true], ["qc", true], ["qc", true], ["qc", true], ["qc", true],
    ["provenance", true], ["approval", true], ["dispatch", true],
  ], JSON.stringify(r.stages));

  // The outputs: what the backlog asks of I10.
  const kinds = Object.values(r.outputs).map((o) => o.kind).sort();
  assert.deepEqual(kinds, ["carousel", "clip", "clip", "clip", "post"]);
  for (const id of ["composition:clip-hook", "composition:clip-method", "composition:clip-result"]) {
    const p = await probe(r.outputs[id]!.files[0]!.path);
    assert.deepEqual([p.width, p.height], [360, 640], `${id} is vertical`);
    assert.ok(Math.abs(p.durationSeconds - 3) < 0.3, `${id} lasts ~3 s, got ${p.durationSeconds}`);
  }
  const carousel = r.outputs["carousel:summary"]!;
  assert.equal(carousel.mediaKeys.length, 4);
  for (const f of carousel.files) {
    assert.equal(f.contentType, "image/png");
    assert.ok((await checkImage(f.path, { width: 432, height: 540 })).passed);
  }

  // Everything went out, once, through the guards.
  assert.deepEqual(Object.keys(r.outcomes).sort(), [...TARGETS].sort());
  assert.ok(Object.values(r.outcomes).every((o) => o.finalStatus === "confirmed"));
  assert.equal(adapter.sent.size, 5, "exactly one send per deliverable");
  const sentCarousel = [...adapter.sent.values()].find((s) => s.accountId === "acct-instagram")!;
  assert.deepEqual(sentCarousel.payload.media, carousel.mediaKeys.map((k) => `sha256:${k}`), "slides are sent in order");
  assert.equal(sentCarousel.payload.carousel, `sha256:${carousel.key}`);

  // Stored in the database: one row per output, QC per video, per slide and per carousel.
  const rows = await db.query<{ kind: string; n: number; passed: boolean }>(
    "SELECT kind, count(*)::int AS n, bool_and(qc_passed) AS passed FROM episode_outputs WHERE content_id = 'CNT-E2E-1' GROUP BY kind ORDER BY kind");
  assert.deepEqual(rows.rows, [
    { kind: "carousel", n: 1, passed: true }, { kind: "clip", n: 3, passed: true }, { kind: "post", n: 1, passed: true },
  ]);
  const slideQc = await db.query("SELECT 1 FROM media_qc q JOIN artifacts a ON a.key = q.artifact_key WHERE a.kind = 'slide' AND q.passed");
  assert.equal(slideQc.rowCount, 4);
  const trail = await db.query("SELECT type FROM events WHERE type LIKE 'pipeline.%' AND data->>'contentId' = 'CNT-E2E-1'");
  assert.equal(trail.rowCount, 9, "every stage is in the audit trail");

  // Re-running the same episode renders nothing new and publishes nothing twice.
  const again = await runEpisode(db, adapter, syntheticEpisode(rec, dir, { contentId: "CNT-E2E-1" }));
  assert.equal(again.stages[0]!.detail.executed, 0, "fully cached");
  assert.equal(adapter.sent.size, 5, "stable intents are not re-sent");
  assert.equal((await db.query("SELECT 1 FROM episode_outputs WHERE content_id = 'CNT-E2E-1'")).rowCount, 5, "no duplicate output rows");
});

test("without rights over the recording nothing is published: not the clips, not the carousel cover", { timeout: 240_000 }, async () => {
  const adapter = new DryRunAdapter();
  // A different recording: rights are per source, and the first one is now licensed.
  const other = await syntheticRecording(await mkdtemp(join(dir, "other-")), 11);
  const r = await runEpisode(db, adapter, syntheticEpisode(other, dir, { contentId: "CNT-E2E-2", rights: false }));
  assert.equal(adapter.sent.size, 0);
  assert.deepEqual(Object.keys(r.outcomes).sort(), [...TARGETS].sort());
  for (const o of Object.values(r.outcomes)) {
    assert.equal(o.status, "blocked");
    assert.match((o as { reason: string }).reason, /rights missing/);
  }
});

function variant(contentId: string, edit: (e: EpisodeInput) => void): EpisodeInput {
  const e = syntheticEpisode(rec, dir, { contentId });
  edit(e);
  return e;
}

test("a carousel that fails QC is blocked on its own; the post and clips still go out", { timeout: 240_000 }, async () => {
  const adapter = new DryRunAdapter();
  const r = await runEpisode(db, adapter, variant("CNT-E2E-3", (e) => {
    e.cir.carousels![0]!.slides[1]!.body = "Un texto de slide demasiado largo para leerse en un feed. ".repeat(5);
  }));
  const qc = r.stages.find((s) => s.stage === "qc" && s.detail.output === "carousel:summary")!;
  assert.equal(qc.ok, false);
  assert.ok((qc.detail.findings as string[]).includes("error:copy.body_too_long"));
  const blocked = r.outcomes["acct-instagram/carousel"]!;
  assert.equal(blocked.status, "blocked");
  assert.match((blocked as { reason: string }).reason, /failed QC/);
  assert.equal(adapter.sent.size, 4, "post and 3 clips");
  const row = await db.query("SELECT qc_passed FROM episode_outputs WHERE content_id = 'CNT-E2E-3' AND kind = 'carousel'");
  assert.deepEqual(row.rows, [{ qc_passed: false }]);
});

test("a slide that cites evidence nobody recorded stops approval of the whole episode", { timeout: 240_000 }, async () => {
  const adapter = new DryRunAdapter();
  const r = await runEpisode(db, adapter, variant("CNT-E2E-4", (e) => {
    e.cir.carousels![0]!.slides[2]!.evidenceIds = ["EXP-404"];
  }));
  const prov = r.stages.find((s) => s.stage === "provenance")!;
  assert.equal(prov.ok, false);
  assert.deepEqual(prov.detail.citations, ["EXP-404 does not exist"]);
  assert.equal(adapter.sent.size, 0);
  const st = await db.query("SELECT DISTINCT status::text FROM publication_intents WHERE content_id = 'CNT-E2E-4'");
  assert.deepEqual(st.rows, [{ status: "draft" }], "intents exist for review but nobody approved them");
});

test("retracting the evidence after publication flags every published output for correction", { timeout: 60_000 }, async () => {
  const impact = await retractEvidence(db, "EXP-001", "dataset had a bug", "andres");
  const published = await db.query<{ id: string }>("SELECT id FROM publication_intents WHERE content_id = 'CNT-E2E-1' ORDER BY id");
  assert.equal(published.rowCount, 5);
  for (const id of published.rows.map((r) => r.id)) assert.ok(impact.correctionRequired.includes(id), `${id} needs a correction`);
  const ev = await db.query("SELECT 1 FROM events WHERE type = 'provenance.correction_required' AND intent_id = ANY($1)", [published.rows.map((r) => r.id)]);
  assert.equal(ev.rowCount, 5);
});
