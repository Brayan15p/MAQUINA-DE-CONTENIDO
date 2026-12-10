import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Db } from "../src/lib/db.js";
import type { ContentIR } from "../src/production/cir.js";
import { buildPlan, type RendererVersions } from "../src/production/dag.js";
import { PgArtifactStore, ProductionEngine } from "../src/production/engine.js";
import { FfmpegRenderer } from "../src/production/ffmpeg-renderer.js";
import { approve, enqueue, getIntent, upsertIntent } from "../src/control-plane/intents.js";
import { Dispatcher } from "../src/control-plane/dispatcher.js";
import {
  checkCaptions, checkContrast, checkFormat, checkSafeArea, checkSignal, contrastRatio, QC_VERSION,
} from "../src/quality/media-qc.js";
import { qcGuard, qcRun, storeQc } from "../src/quality/qc-plan.js";
import { freshDb, ScriptedAdapter, spec } from "./helpers.js";

const exec = promisify(execFile);
let dir: string;
let db: Db;

const ff = (...args: string[]) => exec("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args]);
const ENC = ["-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-ar", "48000", "-shortest"];

/** Gold sample: one good clip and one clip per known defect. */
const gold: Record<string, string> = {};

before(async () => {
  db = await freshDb();
  dir = await mkdtemp(join(tmpdir(), "qc-"));
  const p = (n: string) => (gold[n] = join(dir, `${n}.mp4`));
  await ff("-f", "lavfi", "-i", "testsrc2=s=320x180:r=25:d=3", "-f", "lavfi", "-i", "sine=f=440:d=3", ...ENC, p("good"));
  await ff("-f", "lavfi", "-i", "testsrc2=s=320x180:r=25:d=3", "-f", "lavfi", "-i", "sine=f=440:d=3", "-af", "volume=30", ...ENC, p("clipped"));
  await ff("-f", "lavfi", "-i", "testsrc2=s=320x180:r=25:d=3", "-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo", ...ENC, "-t", "3", p("silent"));
  await ff("-f", "lavfi", "-i", "testsrc2=s=320x180:r=25:d=3", "-f", "lavfi", "-i", "sine=f=440:d=3",
    "-vf", "drawbox=t=fill:c=black:enable='between(t,1,2)'", ...ENC, p("black"));
  await ff("-f", "lavfi", "-i", "testsrc2=s=320x180:r=25:d=0.04", "-f", "lavfi", "-i", "sine=f=440:d=6",
    "-vf", "tpad=stop_mode=clone:stop_duration=6", ...ENC, "-t", "6", p("frozen"));
  await ff("-f", "lavfi", "-i", "testsrc2=s=640x360:r=30:d=3", "-f", "lavfi", "-i", "sine=f=440:d=3", ...ENC, p("wrong_format"));
  // Title cards: same text, a sane size and the oversized one the first renderer produced.
  for (const [name, size] of [["title_ok", 11], ["title_overflow", 40]] as const) {
    await ff("-f", "lavfi", "-i", "color=c=0x0f172a:s=180x320:r=25:d=2", "-f", "lavfi", "-i", "sine=f=440:d=2",
      "-vf", `drawtext=text='Tres agentes, un ganador':fontcolor=white:fontsize=${size}:x=(w-text_w)/2:y=(h-text_h)/2`, ...ENC, p(name));
  }
});
after(async () => {
  await db.end();
  await rm(dir, { recursive: true, force: true });
});

const fmt = { width: 320, height: 180, fps: 25, durationSeconds: 3 };
const checks = (r: { findings: Array<{ check: string }> }) => r.findings.map((f) => f.check);

test("a good clip passes every check", async () => {
  const r = [await checkFormat(gold.good!, fmt), await checkSignal(gold.good!)];
  assert.deepEqual(r.flatMap(checks), []);
  assert.ok(r.every((x) => x.passed));
});

test("gold sample: every injected defect is caught by the right check", async () => {
  assert.deepEqual(checks(await checkSignal(gold.clipped!)), ["audio.clipping"]);
  const silent = await checkSignal(gold.silent!);
  assert.ok(checks(silent).includes("audio.quiet"), checks(silent).join());
  const black = await checkSignal(gold.black!);
  assert.deepEqual(checks(black), ["video.black"]);
  assert.ok(Math.abs(black.findings[0]!.at! - 1) < 0.1, "located at 1 s");
  const frozen = await checkSignal(gold.frozen!);
  assert.deepEqual(checks(frozen), ["video.freeze"]);
  assert.equal(frozen.passed, true, "a freeze is a warning, not a blocker");
  assert.deepEqual(checks(await checkFormat(gold.wrong_format!, fmt)), ["format.dimensions", "format.fps"]);
  assert.deepEqual(checks(await checkFormat(gold.good!, { ...fmt, durationSeconds: 5 })), ["format.duration"]);
});

test("text overflow is detected on the rendered frame", async () => {
  const frame = { width: 180, height: 320, background: "0x0f172a" };
  assert.deepEqual(checks(await checkSafeArea(gold.title_ok!, 1, frame)), []);
  const bad = await checkSafeArea(gold.title_overflow!, 1, frame);
  assert.deepEqual(checks(bad), ["layout.overflow"]);
  assert.match(bad.findings[0]!.message, /cut off at the frame edge/);
  assert.deepEqual(checks(await checkSafeArea(gold.black!, 1.5, { width: 320, height: 180, background: "black" })), ["layout.no_text"]);
});

test("contrast follows WCAG", () => {
  assert.equal(contrastRatio("#ffffff", "#000000").toFixed(1), "21.0");
  assert.equal(checkContrast("0xf8fafc", "0x0f172a").passed, true);
  assert.deepEqual(checks(checkContrast("#777777", "#666666")), ["design.contrast"]);
});

test("captions: readability, overlap and bounds", () => {
  const ok = "1\n00:00:00,000 --> 00:00:02,000\nProbamos tres agentes.\n";
  assert.deepEqual(checks(checkCaptions(ok, 3)), []);
  const bad = [
    "1\n00:00:00,000 --> 00:00:00,500\nEsta frase es demasiado larga para medio segundo\n",
    "2\n00:00:00,400 --> 00:00:03,500\nUna línea que supera claramente los cuarenta y dos caracteres permitidos\n",
  ].join("\n");
  assert.deepEqual([...new Set(checks(checkCaptions(bad, 3)))].sort(), ["captions.line_length", "captions.out_of_clip", "captions.overlap", "captions.too_fast", "captions.too_short"]);
});

test("a real render is QC'd per composition, stored, and gates publication", { timeout: 120_000 }, async () => {
  const rec = join(dir, "rec.mp4");
  await ff("-f", "lavfi", "-i", "testsrc2=s=640x360:r=25:d=10", "-f", "lavfi", "-i", "sine=f=440:d=10", ...ENC, rec);
  const sha = createHash("sha256").update(readFileSync(rec)).digest("hex");
  const cir = (fontsize: string): ContentIR => ({
    schemaVersion: 1, contentId: "CNT-QC", version: 1, series: "s", language: "es", audience: "a", promise: "p",
    sources: [{ id: "REC", kind: "recording", sha256: sha }],
    designTokens: { version: fontsize, values: { background: "0x0f172a", foreground: "0xf8fafc", captionSize: 48 } },
    scenes: [
      { id: "intro", type: "title_card", text: fontsize === "ok" ? "¿Qué agente gana?" : "¿Qué agente gana? Una comparación larguísima sin saltos", durationSeconds: 1, template: { id: "t", version: "1" }, evidenceIds: [] },
      { id: "hook", type: "talking_head", sourceId: "REC", start: 1, end: 4, template: { id: "th", version: "1" }, captions: true, evidenceIds: [] },
    ],
    renderProfiles: [{ id: "vertical", width: 180, height: 320, fps: 25 }],
    policyVersion: "v1",
  });
  const v = await FfmpegRenderer.version();
  const versions: RendererVersions = { transcript: "fx", captions: "srt", scene: v, composition: v };
  const transcript = async () => [{ start: 1, end: 3.5, text: "Probamos tres agentes de IA." }];
  const engine = new ProductionEngine(new PgArtifactStore(db), new FfmpegRenderer(transcript), async () => rec, join(dir, "blobs"));

  const good = cir("ok");
  const plan = buildPlan(good, versions);
  const results = await qcRun(good, plan, await engine.run(plan), (k) => engine.blobPath(k));
  const vertical = results["composition:vertical"]!;
  assert.deepEqual(checks(vertical.report), [], JSON.stringify(vertical.report.findings));
  await storeQc(db, vertical.key, vertical.report);

  // Publication gate: a composition without a passing QC row is blocked.
  const adapter = new ScriptedAdapter();
  const dispatcher = new Dispatcher(db, adapter, { workerId: "w", guards: [qcGuard] });
  const ready = async (key: string) => {
    const { intent } = await upsertIntent(db, spec({ payload: { text: "post", media: [`sha256:${key}`] } }));
    await approve(db, intent.id, intent.payload_hash, "andres");
    await enqueue(db, intent.id);
    return intent.id;
  };
  await ready(vertical.key);
  assert.equal((await dispatcher.dispatchOne()).status, "confirmed");

  // Same pipeline, a title that no longer fits a vertical frame: QC fails and blocks it.
  const long = cir("long");
  const longPlan = buildPlan(long, versions);
  const failing = (await qcRun(long, longPlan, await engine.run(longPlan), (k) => engine.blobPath(k)))["composition:vertical"]!;
  await storeQc(db, failing.key, failing.report);
  const id = await ready(failing.key);
  const o = await dispatcher.dispatchOne();
  assert.equal(o.status, "blocked");
  assert.match((o as { reason: string }).reason, new RegExp(`failed QC \\(${QC_VERSION}\\)`));
  assert.equal((await getIntent(db, id)).status, "draft");
  assert.equal(adapter.totalSends(), 1);
  await writeFile(join(dir, "done"), "");
});
