import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Db } from "../src/lib/db.js";
import uploadToken from "../api/upload-token.js";
import { CirError, validateCir, type ContentIR } from "../src/production/cir.js";
import { buildPlan, changedNodes, type RendererVersions } from "../src/production/dag.js";
import { MemoryArtifactStore, ProductionEngine } from "../src/production/engine.js";
import { FfmpegRenderer, slideLayout, wrap } from "../src/production/ffmpeg-renderer.js";
import { syntheticEpisode, syntheticRecording } from "../src/pipeline/synthetic.js";
import { checkDurationLimit, checkSafeArea, report } from "../src/quality/media-qc.js";
import { checkTextDrawn, qcGuard } from "../src/quality/qc-plan.js";
import { freshDb } from "./helpers.js";

let db: Db;
let dir: string;
let rec: { path: string; sha256: string };
const V: RendererVersions = { transcript: "t", captions: "c", scene: "s", composition: "m", slide: "sl", carousel: "ca" };

before(async () => {
  db = await freshDb();
  dir = await mkdtemp(join(tmpdir(), "carousel-"));
  rec = await syntheticRecording(dir, 4);
});
after(async () => {
  await db.end();
  await rm(dir, { recursive: true, force: true });
});

const base = (): ContentIR => syntheticEpisode(rec, dir, { contentId: "CNT-C" }).cir;

test("CIR validation: a carousel has 2–10 slides, unique ids, and frames only from recordings", () => {
  const c = base();
  c.carousels![0]!.slides = [c.carousels![0]!.slides[0]!];
  assert.throws(() => validateCir(c), (e: CirError) => e.issues.some((i) => /2 to 10 slides/.test(i)));
  const d = base();
  d.carousels![0]!.slides[1]!.id = "cover";
  d.carousels![0]!.slides[0]!.frame = { sourceId: "NOPE", at: 1 };
  assert.throws(() => validateCir(d), (e: CirError) => e.issues.length === 2);
  const e = base();
  e.carousels![0]!.id = "landscape";
  assert.throws(() => validateCir(e), /duplicate output id/);
});

test("DAG: slides with a frame descend from the recording, text-only slides do not; editing one slide re-renders only it", () => {
  const plan = buildPlan(base(), V);
  assert.deepEqual(plan.nodes.find((n) => n.id === "slide:summary/cover")!.inputs, ["source:REC-001"]);
  assert.deepEqual(plan.nodes.find((n) => n.id === "slide:summary/method")!.inputs, []);
  assert.equal(plan.nodes.find((n) => n.id === "carousel:summary")!.inputs.length, 4);
  const edited = base();
  edited.carousels![0]!.slides[3]!.body = "Otra lectura.";
  assert.deepEqual(changedNodes(plan, buildPlan(edited, V)), ["slide:summary/take", "carousel:summary"]);
  const { slide: _s, ...noSlideVersion } = V;
  assert.throws(() => buildPlan(base(), noSlideVersion), /no renderer version for slide/);
});

test("layout wraps words, keeps text inside the safe margin, and shrinks long copy", () => {
  assert.deepEqual(wrap("uno dos tres cuatro", 8), ["uno dos", "tres", "cuatro"]);
  const short = slideLayout(432, 540, "Corto", "", false);
  const long = slideLayout(432, 540, "Un título bastante más largo que el anterior", "Cuerpo ".repeat(25), false);
  assert.ok(long.lines[0]!.size < short.lines[0]!.size);
  for (const l of long.lines) assert.ok(l.y >= 540 * 0.08 && l.y + l.size <= 540 * 0.92 + 1, `line at ${l.y}`);
  assert.ok(slideLayout(432, 540, "T", "b", true).lines[0]!.y > 540 * 0.42, "text sits below the frame");
});

test("a '%' in slide text is drawn, not swallowed by text expansion (QC would catch a dropped line)", { timeout: 60_000 }, async () => {
  const c = base();
  c.carousels![0]!.slides[2]!.title = "B costó 40% menos que A";
  const engine = new ProductionEngine(new MemoryArtifactStore(), new FfmpegRenderer(async () => []), async () => rec.path, join(dir, "blobs"));
  const plan = buildPlan({ ...c, scenes: [c.scenes[0]!], renderProfiles: [{ id: "p", width: 64, height: 36, fps: 25 }] }, { ...V, scene: await FfmpegRenderer.version(), composition: await FfmpegRenderer.version() });
  const run = await engine.run(plan);
  const slide = run.outputs["slide:summary/result"]!;
  const s = c.carousels![0]!.slides[2]!;
  const area = await checkSafeArea(slide.path, 0, { width: 432, height: 540, background: "0x0f172a" });
  assert.ok(area.passed, JSON.stringify(area.findings));
  assert.deepEqual(checkTextDrawn(area, slideLayout(432, 540, s.title, s.body!, false), false).findings, []);
  // The same check flags an ink box that starts a line too low (what the bug produced).
  const missing = report([], { ...area.metrics, textTop: Number(area.metrics.textTop) + 60 });
  assert.equal(checkTextDrawn(missing, slideLayout(432, 540, s.title, s.body!, false), false).findings[0]?.check, "layout.text_missing");
});

test("clip length limits", () => {
  assert.equal(checkDurationLimit(2.4, { minSeconds: 3, maxSeconds: 60 }).findings[0]?.check, "clip.too_short");
  assert.equal(checkDurationLimit(61, { minSeconds: 3, maxSeconds: 60 }).findings[0]?.check, "clip.too_long");
  assert.ok(checkDurationLimit(3, { minSeconds: 3, maxSeconds: 60 }).passed);
});

test("the database refuses an output row whose media do not match its kind, or that has no stored QC", async () => {
  const k = (c: string) => c.repeat(64);
  await db.query("INSERT INTO artifacts (key, kind, path, size_bytes, bytes_sha256) VALUES ($1, 'carousel', '/x', 1, $1), ($2, 'composition', '/y', 1, $2)", [k("a"), k("b")]);
  await db.query("INSERT INTO media_qc (artifact_key, qc_version, passed, findings) VALUES ($1, 'q', true, '[]'), ($2, 'q', true, '[]')", [k("a"), k("b")]);
  const ins = (id: string, kind: string, key: string, media: string[], qc = "q") => db.query(
    "INSERT INTO episode_outputs (content_id, content_version, output_id, kind, artifact_key, media_keys, qc_version, qc_passed) VALUES ('C', 1, $1, $2, $3, $4, $5, true)",
    [id, kind, key, media, qc]);
  await assert.rejects(ins("carousel:x", "carousel", k("a"), [k("c")]), /media_shape/, "one slide is not a carousel");
  await assert.rejects(ins("composition:y", "clip", k("b"), [k("c")]), /media_shape/, "a clip is its own artifact");
  await assert.rejects(ins("carousel:y", "clip", k("b"), [k("b")]), /output_id_matches_kind/);
  await assert.rejects(ins("composition:y", "clip", k("b"), [k("b")], "never-run"), /qc_recorded/);
  await ins("composition:y", "clip", k("b"), [k("b")]);
  await ins("carousel:x", "carousel", k("a"), [k("c"), k("d")]);
});

test("qcGuard checks a carousel's manifest as well as its slides", async () => {
  const k = (c: string) => c.repeat(64);
  await db.query("INSERT INTO artifacts (key, kind, path, size_bytes, bytes_sha256) VALUES ($1, 'slide', '/s', 1, $1), ($2, 'carousel', '/m', 1, $2)", [k("1"), k("2")]);
  const { QC_VERSION } = await import("../src/quality/media-qc.js");
  await db.query("INSERT INTO media_qc (artifact_key, qc_version, passed, findings) VALUES ($1, $3, true, '[]'), ($2, $3, false, '[]')", [k("1"), k("2"), QC_VERSION]);
  const intent = { payload: { media: [`sha256:${k("1")}`], carousel: `sha256:${k("2")}` } } as never;
  assert.match((await qcGuard(db as never, intent))!, /failed QC/);
  const slidesOnly = { payload: { media: [`sha256:${k("1")}`] } } as never;
  assert.equal(await qcGuard(db as never, slidesOnly), null);
});

test("upload-token broker only issues tokens for video/mp4 and image/png", async () => {
  const env = { ...process.env };
  try {
    process.env.WORKER_UPLOAD_SECRET = "s".repeat(40);
    let status = 0;
    let body = "";
    const res = { setHeader() {}, set statusCode(v: number) { status = v; }, get statusCode() { return status; }, end(b: string) { body = b; } };
    await uploadToken({ method: "POST", headers: { authorization: `Bearer ${"s".repeat(40)}` }, body: { key: "a".repeat(64), contentType: "text/html" } }, res);
    assert.equal(status, 400);
    assert.match(body, /contentType/);
  } finally {
    process.env = env;
  }
});
