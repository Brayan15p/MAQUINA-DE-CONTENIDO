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
      { id: "hook", type: "talking_head", sourceId: "REC-001", start: 0.5, end: 3.5, template: { id: "th", version: "1" }, captions: true, evidenceIds: [] },
      { id: "method", type: "talking_head", sourceId: "REC-001", start: 3.5, end: 6.5, template: { id: "th", version: "1" }, captions: true, evidenceIds: ["EXP-001"] },
      { id: "result", type: "talking_head", sourceId: "REC-001", start: 6.5, end: 9.5, template: { id: "th", version: "1" }, captions: true, evidenceIds: ["EXP-001"] },
    ],
    renderProfiles: [
      // The full episode, for a feed that takes landscape video.
      { id: "landscape", width: 640, height: 360, fps: 25, role: "post" },
      // Three short vertical clips, one idea each.
      { id: "clip-hook", width: 360, height: 640, fps: 25, role: "clip", sceneIds: ["hook"] },
      { id: "clip-method", width: 360, height: 640, fps: 25, role: "clip", sceneIds: ["method"] },
      { id: "clip-result", width: 360, height: 640, fps: 25, role: "clip", sceneIds: ["result"] },
    ],
    carousels: [{
      id: "summary", width: 432, height: 540, template: { id: "carousel", version: "1" },
      slides: [
        { id: "cover", title: o.title ?? "¿Qué agente gana?", body: "Tres agentes de IA, el mismo encargo.", frame: { sourceId: "REC-001", at: 2 }, evidenceIds: [] },
        { id: "method", title: "Cómo lo medimos", body: "Mismo encargo, mismos datos y el mismo presupuesto para los tres agentes.", evidenceIds: ["EXP-001"] },
        { id: "result", title: "B costó 40% menos que A", body: "Y su resultado fue comparable. El más barato no fue el peor.", evidenceIds: ["EXP-001"] },
        { id: "take", title: "Nuestra lectura", body: "Opinión: para una pyme, B es la mejor opción hoy.", evidenceIds: [] },
      ],
    }],
    policyVersion: "v1",
  };
  return {
    cir, workDir, recordingPath: rec.path, approver: "andres",
    transcript: [
      { start: 1.0, end: 3.2, text: "Probamos tres agentes de IA." },
      { start: 4.0, end: 6.2, text: "Mismo encargo, mismos datos." },
      { start: 7.0, end: 9.2, text: "El más barato no fue el peor." },
    ],
    claims: [
      { kind: "factual", text: `El agente B costó 40% menos que el A (${o.contentId})`, evidence: [{ evidenceId: "EXP-001", locator: "filas 2-31" }] },
      { kind: "opinion", text: `Para una pyme, B es la mejor opción (${o.contentId})`, evidence: [] },
    ],
    recordingRights: o.rights === false ? undefined : { holder: "self", license: "own-recording", commercial: true },
    deliverables: [
      { accountId: "acct-linkedin", purpose: "organic", output: "composition:landscape", caption: "Probamos tres agentes de IA con el mismo encargo. Los números, en el video." },
      { accountId: "acct-tiktok", purpose: "clip:hook", output: "composition:clip-hook", caption: "Tres agentes de IA, un mismo encargo. #IA" },
      { accountId: "acct-tiktok", purpose: "clip:method", output: "composition:clip-method", caption: "Así los comparamos: mismos datos para todos. #IA" },
      { accountId: "acct-tiktok", purpose: "clip:result", output: "composition:clip-result", caption: "El más barato no fue el peor. #IA" },
      { accountId: "acct-instagram", purpose: "carousel", output: "carousel:summary", caption: "Tres agentes de IA, el mismo encargo: lo que encontramos, en 4 slides." },
    ],
  };
}

export const SYNTHETIC_ACCOUNTS = [["acct-linkedin", "linkedin"], ["acct-tiktok", "tiktok"], ["acct-instagram", "instagram"]] as const;
export const SYNTHETIC_EVIDENCE = {
  id: "EXP-001", kind: "experiment", title: "Benchmark de tres agentes (sintético)", sourceUri: "s3://evidence/exp-001.csv",
  sourceSha256: createHash("sha256").update("exp-001").digest("hex"), capturedAt: new Date("2026-12-01"), recordedBy: "andres",
} as const;
