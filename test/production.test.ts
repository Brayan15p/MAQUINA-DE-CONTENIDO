import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Db } from "../src/lib/db.js";
import { CirError, validateCir, type ContentIR } from "../src/production/cir.js";
import { buildPlan, changedNodes, type RendererVersions, type DagNode } from "../src/production/dag.js";
import { MemoryArtifactStore, PgArtifactStore, ProductionEngine, type Artifact, type ArtifactStore, type Renderer } from "../src/production/engine.js";
import { FfmpegRenderer, probe, captionsFor } from "../src/production/ffmpeg-renderer.js";
import { freshDb } from "./helpers.js";

const exec = promisify(execFile);
let db: Db;
let dir: string;
let recordingPath: string;
let recordingSha: string;

const V: RendererVersions = { transcript: "t1", captions: "c1", scene: "s1", composition: "m1" };

/** Counts renders; writes a tiny deterministic file. */
class CountingRenderer implements Renderer {
  readonly calls: string[] = [];
  failOn: string | undefined;
  async render(node: DagNode, _inputs: Artifact[], out: string) {
    if (node.id === this.failOn) throw new Error("injected failure");
    this.calls.push(node.id);
    await writeFile(out, JSON.stringify({ id: node.id, key: node.key }));
  }
}

function cir(over: Partial<ContentIR> = {}): ContentIR {
  return {
    schemaVersion: 1,
    contentId: "CNT-001",
    version: 1,
    series: "AI Experiment Lab",
    language: "es",
    audience: "business_owners",
    promise: "Comparar tres agentes de IA",
    sources: [{ id: "REC-001", kind: "recording", sha256: recordingSha }],
    designTokens: { version: "dt-1", values: { background: "0x111827", foreground: "white", captionSize: 14 } },
    scenes: [
      { id: "intro", type: "title_card", text: "¿Qué agente gana?", durationSeconds: 1, template: { id: "title", version: "1" }, evidenceIds: [] },
      { id: "hook", type: "talking_head", sourceId: "REC-001", start: 1, end: 3, template: { id: "th", version: "1" }, captions: true, evidenceIds: ["EXP-001"] },
      { id: "result", type: "talking_head", sourceId: "REC-001", start: 5, end: 7, template: { id: "th", version: "1" }, captions: true, evidenceIds: ["EXP-001"] },
    ],
    renderProfiles: [
      { id: "landscape", width: 320, height: 180, fps: 25 },
      { id: "vertical", width: 180, height: 320, fps: 25 },
    ],
    policyVersion: "v1",
    ...over,
  };
}

const transcript = async () => [
  { start: 0.5, end: 2.5, text: "Probamos tres agentes." },
  { start: 2.5, end: 6, text: "El más barato no fue el peor." },
  { start: 6, end: 9, text: "Estos son los números." },
];

function setup(renderer: Renderer, store: ArtifactStore = new MemoryArtifactStore(), blobs = join(dir, "blobs-" + Math.random().toString(36).slice(2))) {
  return new ProductionEngine(store, renderer, async () => recordingPath, blobs);
}

before(async () => {
  db = await freshDb();
  dir = await mkdtemp(join(tmpdir(), "content-os-"));
  recordingPath = join(dir, "recording.mp4");
  // Synthetic 10 s "recording": test pattern + tone, 640x360.
  await exec("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y",
    "-f", "lavfi", "-i", "testsrc2=s=640x360:r=25:d=10", "-f", "lavfi", "-i", "sine=f=440:d=10",
    "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", recordingPath]);
  recordingSha = createHash("sha256").update(readFileSync(recordingPath)).digest("hex");
});
after(async () => {
  await db.end();
  await rm(dir, { recursive: true, force: true });
});

test("CIR validation reports every issue at once", () => {
  const bad = cir({
    language: "spanish",
    scenes: [{ id: "x", type: "talking_head", sourceId: "nope", start: 5, end: 2, template: { id: "t", version: "1" }, captions: false, evidenceIds: [] }],
    renderProfiles: [{ id: "p", width: 101, height: 100, fps: 30, sceneIds: ["ghost"] }],
  });
  assert.throws(() => validateCir(bad), (e: CirError) => e.issues.length === 5);
});

test("re-running an unchanged CIR renders nothing", async () => {
  const r = new CountingRenderer();
  const engine = setup(r);
  const first = await engine.run(buildPlan(cir(), V));
  assert.equal(first.executed.length, 1 + 2 + 6 + 2, "transcript, 2 captions, 3 scenes x 2 profiles, 2 compositions");
  r.calls.length = 0;
  const second = await engine.run(buildPlan(cir(), V));
  assert.deepEqual(second.executed, []);
  assert.deepEqual(r.calls, []);
});

test("changing one scene invalidates only its descendants", async () => {
  const r = new CountingRenderer();
  const engine = setup(r);
  const before = buildPlan(cir(), V);
  await engine.run(before);
  const edited = cir();
  edited.scenes[2] = { ...(edited.scenes[2] as Extract<ContentIR["scenes"][number], { type: "talking_head" }>), end: 8 };
  const after = buildPlan({ ...edited, version: 2 }, V);
  const expected = ["captions:result", "scene:result@landscape", "composition:landscape", "scene:result@vertical", "composition:vertical"];
  assert.deepEqual(changedNodes(before, after), expected);
  const report = await engine.run(after);
  assert.deepEqual(report.executed, expected);
  assert.ok(report.cached.includes("transcript:REC-001"), "transcribed once");
  assert.ok(report.cached.includes("scene:hook@vertical"));
});

test("template bump re-renders only scenes using it; renderer bump cascades", async () => {
  const engine = setup(new CountingRenderer());
  await engine.run(buildPlan(cir(), V));
  const c = cir();
  c.scenes[0] = { ...c.scenes[0]!, template: { id: "title", version: "2" } };
  assert.deepEqual((await engine.run(buildPlan(c, V))).executed, [
    "scene:intro@landscape", "composition:landscape", "scene:intro@vertical", "composition:vertical",
  ]);
  const report = await engine.run(buildPlan(c, { ...V, captions: "c2" }));
  assert.deepEqual(report.executed, [
    "captions:hook", "captions:result",
    "scene:hook@landscape", "scene:result@landscape", "composition:landscape",
    "scene:hook@vertical", "scene:result@vertical", "composition:vertical",
  ]);
});

test("adding a profile renders only that profile; identical scenes are shared across contents", async () => {
  const engine = setup(new CountingRenderer());
  await engine.run(buildPlan(cir(), V));
  const withSquare = cir({ renderProfiles: [...cir().renderProfiles, { id: "square", width: 240, height: 240, fps: 25, sceneIds: ["hook"] }] });
  assert.deepEqual((await engine.run(buildPlan(withSquare, V))).executed, ["scene:hook@square", "composition:square"]);
  // Another content reusing the same clip of the same recording: nothing new to render for that scene.
  const other = cir({ contentId: "CNT-002", scenes: [cir().scenes[1]!], renderProfiles: [cir().renderProfiles[0]!] });
  assert.deepEqual((await engine.run(buildPlan(other, V))).executed, ["composition:landscape"]);
});

test("a source whose bytes do not match the CIR hash is refused", async () => {
  const engine = setup(new CountingRenderer());
  await assert.rejects(engine.run(buildPlan(cir({ sources: [{ id: "REC-001", kind: "recording", sha256: "0".repeat(64) }] }), V)), /does not match/);
});

test("a failed render stores nothing partial and the next run resumes", async () => {
  const r = new CountingRenderer();
  r.failOn = "scene:result@landscape";
  const blobs = join(dir, "blobs-fail");
  const store = new MemoryArtifactStore();
  await assert.rejects(setup(r, store, blobs).run(buildPlan(cir(), V)), /injected failure/);
  const leftovers = (await readdir(blobs, { recursive: true })).filter((f) => f.endsWith(".tmp"));
  assert.deepEqual(leftovers, []);
  r.failOn = undefined;
  r.calls.length = 0;
  const report = await setup(r, store, blobs).run(buildPlan(cir(), V));
  assert.ok(!report.executed.includes("transcript:REC-001"), "work done before the failure is kept");
  assert.ok(report.executed.includes("scene:result@landscape"));
});

test("Postgres lineage answers impact queries", async () => {
  const store = new PgArtifactStore(db);
  const plan = buildPlan(cir(), V);
  await setup(new CountingRenderer(), store).run(plan);
  const key = (id: string) => plan.nodes.find((n) => n.id === id)!.key;
  const fromSource = new Set(await store.descendants(key("source:REC-001")));
  for (const n of plan.nodes.filter((n) => n.kind !== "source" && n.id !== "scene:intro@landscape" && n.id !== "scene:intro@vertical")) {
    assert.ok(fromSource.has(n.key), `${n.id} depends on the recording`);
  }
  assert.ok(!fromSource.has(key("scene:intro@landscape")), "title card does not use the recording");
  const fromCaption = new Set(await store.descendants(key("captions:hook")));
  assert.deepEqual(fromCaption, new Set([key("scene:hook@landscape"), key("scene:hook@vertical"), key("composition:landscape"), key("composition:vertical")]));
  // Idempotent put: a second run stores nothing new.
  const before = (await db.query("SELECT count(*)::int n FROM artifacts")).rows[0].n;
  await setup(new CountingRenderer(), store).run(plan);
  assert.equal((await db.query("SELECT count(*)::int n FROM artifacts")).rows[0].n, before);
});

test("captions are clipped and shifted to the scene", () => {
  const srt = captionsFor([{ start: 0.5, end: 2.5, text: "a" }, { start: 2.5, end: 6, text: "b" }, { start: 9, end: 10, text: "c" }], 1, 3);
  assert.equal(srt, "1\n00:00:00,000 --> 00:00:01,500\na\n\n2\n00:00:01,500 --> 00:00:02,000\nb\n");
});

test("end to end with ffmpeg: one recording, two formats, incremental re-render", { timeout: 120_000 }, async () => {
  const versions: RendererVersions = { transcript: "fixture-1", captions: "srt-1", scene: await FfmpegRenderer.version(), composition: await FfmpegRenderer.version() };
  const engine = setup(new FfmpegRenderer(transcript), new MemoryArtifactStore(), join(dir, "blobs-ffmpeg"));
  const first = await engine.run(buildPlan(cir(), versions));
  const land = await probe(first.outputs["composition:landscape"]!.path);
  const vert = await probe(first.outputs["composition:vertical"]!.path);
  assert.deepEqual([land.width, land.height, vert.width, vert.height], [320, 180, 180, 320]);
  assert.equal(land.videoCodec, "h264");
  assert.equal(land.audioCodec, "aac");
  assert.ok(Math.abs(land.durationSeconds - 5) < 0.3, `expected ~5 s, got ${land.durationSeconds}`);

  assert.deepEqual((await engine.run(buildPlan(cir(), versions))).executed, [], "nothing re-rendered");

  const c = cir();
  c.scenes[0] = { ...c.scenes[0]!, text: "Tres agentes, un ganador", durationSeconds: 2 } as ContentIR["scenes"][number];
  const second = await engine.run(buildPlan(c, versions));
  assert.deepEqual(second.executed, ["scene:intro@landscape", "composition:landscape", "scene:intro@vertical", "composition:vertical"]);
  assert.ok(Math.abs((await probe(second.outputs["composition:vertical"]!.path)).durationSeconds - 6) < 0.3);
});
