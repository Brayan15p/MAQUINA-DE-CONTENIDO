/** Synthetic episode: a generated recording plus the CIR, transcript and claims around it. No network. */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { ContentIR } from "../production/cir.js";
import type { EpisodeInput } from "./episode.js";

const exec = promisify(execFile);

export async function syntheticRecording(dir: string, seconds = 10): Promise<{ path: string; sha256: string }> {
  const path = join(dir, "recording.mp4");
  await exec("ffmpeg", [
    "-hide_banner", "-loglevel", "error", "-y",
    "-f", "lavfi", "-i", `testsrc2=s=640x360:r=25:d=${seconds}`, "-f", "lavfi", "-i", `sine=f=330:d=${seconds}`,
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-ar", "48000", "-shortest", path,
  ]);
  return { path, sha256: createHash("sha256").update(await readFile(path)).digest("hex") };
}

export function syntheticEpisode(
  rec: { path: string; sha256: string },
  workDir: string,
  o: { contentId: string; title?: string; rights?: boolean },
): EpisodeInput {
  const cir: ContentIR = {
    schemaVersion: 1, contentId: o.contentId, version: 1, series: "AI Experiment Lab", language: "es",
    audience: "business_owners", promise: "Comparar tres agentes de IA con datos reales",
    sources: [{ id: "REC-001", kind: "recording", sha256: rec.sha256 }],
    designTokens: { version: "dt-1", values: { background: "0x0f172a", foreground: "0xf8fafc", captionSize: 40 } },
    scenes: [
      { id: "intro", type: "title_card", text: o.title ?? "¿Qué agente gana?", durationSeconds: 2, template: { id: "title", version: "1" }, evidenceIds: [] },
      { id: "hook", type: "talking_head", sourceId: "REC-001", start: 1, end: 4, template: { id: "th", version: "1" }, captions: true, evidenceIds: ["EXP-001"] },
      { id: "result", type: "talking_head", sourceId: "REC-001", start: 6, end: 9, template: { id: "th", version: "1" }, captions: true, evidenceIds: ["EXP-001"] },
    ],
    renderProfiles: [
      { id: "landscape", width: 640, height: 360, fps: 25 },
      { id: "vertical", width: 360, height: 640, fps: 25 },
    ],
    policyVersion: "v1",
  };
  return {
    cir, workDir, recordingPath: rec.path, approver: "andres",
    transcript: [
      { start: 1.2, end: 3.6, text: "Probamos tres agentes de IA." },
      { start: 6.2, end: 8.8, text: "El más barato no fue el peor." },
    ],
    claims: [
      { kind: "factual", text: `El agente B costó 40% menos que el A (${o.contentId})`, evidence: [{ evidenceId: "EXP-001", locator: "filas 2-31" }] },
      { kind: "opinion", text: `Para una pyme, B es la mejor opción (${o.contentId})`, evidence: [] },
    ],
    recordingRights: o.rights === false ? undefined : { holder: "self", license: "own-recording", commercial: true },
    targets: { "acct-linkedin": "landscape", "acct-tiktok": "vertical" },
    caption: "Probamos tres agentes de IA con el mismo encargo. Los números, en el video.",
  };
}

export const SYNTHETIC_ACCOUNTS = [["acct-linkedin", "linkedin"], ["acct-tiktok", "tiktok"]] as const;
export const SYNTHETIC_EVIDENCE = {
  id: "EXP-001", kind: "experiment", title: "Benchmark de tres agentes (sintético)", sourceUri: "s3://evidence/exp-001.csv",
  sourceSha256: createHash("sha256").update("exp-001").digest("hex"), capturedAt: new Date("2026-12-01"), recordedBy: "andres",
} as const;
