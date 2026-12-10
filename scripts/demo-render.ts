/**
 * Demo: one synthetic recording -> CIR -> landscape + vertical videos, then an
 * edit that re-renders only what changed. No database, no network.
 *   npx tsx scripts/demo-render.ts <output-dir>
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import type { ContentIR } from "../src/production/cir.js";
import { buildPlan, type RendererVersions } from "../src/production/dag.js";
import { MemoryArtifactStore, ProductionEngine } from "../src/production/engine.js";
import { FfmpegRenderer } from "../src/production/ffmpeg-renderer.js";

const exec = promisify(execFile);
const out = resolve(process.argv[2] ?? "demo-output");
await mkdir(out, { recursive: true });

const recording = join(out, "recording.mp4");
await exec("ffmpeg", [
  "-hide_banner", "-loglevel", "error", "-y",
  "-f", "lavfi", "-i", "testsrc2=s=1280x720:r=30:d=12", "-f", "lavfi", "-i", "sine=f=330:d=12",
  "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", recording,
]);
const sha = createHash("sha256").update(await readFile(recording)).digest("hex");

const font = "/usr/share/fonts/opentype/inter/InterDisplay-SemiBold.otf";
const cir = (title: string): ContentIR => ({
  schemaVersion: 1,
  contentId: "CNT-DEMO",
  version: 1,
  series: "AI Experiment Lab",
  language: "es",
  audience: "business_owners",
  promise: "Comparar tres agentes de IA",
  sources: [{ id: "REC-001", kind: "recording", sha256: sha }],
  designTokens: { version: "dt-1", values: { background: "0x0f172a", foreground: "0xf8fafc", captionSize: 48, fontFile: font } },
  scenes: [
    { id: "intro", type: "title_card", text: title, durationSeconds: 2, template: { id: "title", version: "1" }, evidenceIds: [] },
    { id: "hook", type: "talking_head", sourceId: "REC-001", start: 1, end: 4, template: { id: "th", version: "1" }, captions: true, evidenceIds: ["EXP-001"] },
    { id: "result", type: "talking_head", sourceId: "REC-001", start: 6, end: 9, template: { id: "th", version: "1" }, captions: true, evidenceIds: ["EXP-001"] },
  ],
  renderProfiles: [
    { id: "landscape", width: 1280, height: 720, fps: 30 },
    { id: "vertical", width: 720, height: 1280, fps: 30 },
  ],
  policyVersion: "v1",
});

const v = await FfmpegRenderer.version();
const versions: RendererVersions = { transcript: "fixture-1", captions: "srt-1", scene: v, composition: v };
const transcript = async () => [
  { start: 0.5, end: 2.5, text: "Probamos tres agentes de IA." },
  { start: 2.5, end: 4.5, text: "El más barato no fue el peor." },
  { start: 5.5, end: 9.5, text: "Estos son los números reales." },
];
const engine = new ProductionEngine(new MemoryArtifactStore(), new FfmpegRenderer(transcript), async () => recording, join(out, "blobs"));

const runs = [
  ["v1", "¿Qué agente gana?"],
  ["v1-rerun", "¿Qué agente gana?"],
  ["v2", "Tres agentes, un ganador"],
] as const;
const log: Record<string, unknown> = {};
for (const [label, title] of runs) {
  const t0 = performance.now();
  const r = await engine.run(buildPlan(cir(title), versions));
  log[label] = { executed: r.executed, cached: r.cached.length, ms: Math.round(performance.now() - t0) };
  for (const [id, a] of Object.entries(r.outputs)) await copyFile(a.path, join(out, `${label}-${id.split(":")[1]}.mp4`));
}
await writeFile(join(out, "run-log.json"), JSON.stringify(log, null, 2));
console.log(JSON.stringify(log, null, 2));
