import { readFile } from "node:fs/promises";
import type { Db, Tx } from "../lib/db.js";
import type { ContentIR, Scene } from "../production/cir.js";
import type { Plan } from "../production/dag.js";
import type { RunReport } from "../production/engine.js";
import type { Intent } from "../control-plane/intents.js";
import { mediaKeys } from "../provenance/rights.js";
import {
  QC_VERSION, checkCaptions, checkContrast, checkFormat, checkSafeArea, checkSignal, merge, type QcReport,
} from "./media-qc.js";

export function sceneDuration(s: Scene): number {
  return s.type === "talking_head" ? s.end - s.start : s.durationSeconds;
}

/**
 * QC every composition of a finished run: technical format against its render profile,
 * audio/picture signal, design contrast, text safe area of each title card (checked on the
 * composed video, at the middle of the card) and caption readability of each clip.
 */
export async function qcRun(
  cir: ContentIR,
  plan: Plan,
  run: RunReport,
  /** Where an artifact's bytes live, e.g. engine.blobPath. */
  pathOf: (key: string) => string,
): Promise<Record<string, { key: string; report: QcReport }>> {
  const tokens = cir.designTokens.values;
  const bg = String(tokens.background ?? "black");
  const fg = String(tokens.foreground ?? "white");
  const contrast = checkContrast(fg, bg);
  const out: Record<string, { key: string; report: QcReport }> = {};

  const captionReports = new Map<string, QcReport>();
  for (const scene of cir.scenes) {
    if (scene.type !== "talking_head" || !scene.captions) continue;
    const node = plan.nodes.find((n) => n.id === `captions:${scene.id}`)!;
    captionReports.set(scene.id, checkCaptions(await readFile(pathOf(node.key), "utf8"), sceneDuration(scene)));
  }

  for (const profile of cir.renderProfiles) {
    const id = `composition:${profile.id}`;
    const artifact = run.outputs[id];
    if (!artifact) throw new Error(`${id} was not produced`);
    const scenes = (profile.sceneIds ?? cir.scenes.map((s) => s.id)).map((sid) => cir.scenes.find((s) => s.id === sid)!);
    const total = scenes.reduce((t, s) => t + sceneDuration(s), 0);
    const parts: QcReport[] = [
      await checkFormat(artifact.path, { width: profile.width, height: profile.height, fps: profile.fps, durationSeconds: total }),
      await checkSignal(artifact.path),
      contrast,
    ];
    let t = 0;
    for (const s of scenes) {
      if (s.type === "title_card") {
        parts.push(await checkSafeArea(artifact.path, t + sceneDuration(s) / 2, { width: profile.width, height: profile.height, background: bg }));
      }
      const cap = captionReports.get(s.id);
      if (cap) parts.push({ ...cap, findings: cap.findings.map((f) => ({ ...f, at: f.at === undefined ? t : t + f.at })) });
      t += sceneDuration(s);
    }
    out[id] = { key: artifact.key, report: merge(...parts) };
  }
  return out;
}

export async function storeQc(db: Db, artifactKey: string, r: QcReport): Promise<void> {
  await db.query(
    `INSERT INTO media_qc (artifact_key, qc_version, passed, findings, metrics) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (artifact_key, qc_version) DO NOTHING`,
    [artifactKey, r.qcVersion, r.passed, JSON.stringify(r.findings), JSON.stringify(r.metrics)],
  );
}

/**
 * Dispatcher guard: every composition referenced by the payload must have passed the
 * current QC version. Media that are not compositions (raw images) are not video-QC'd here.
 */
export const qcGuard = async (tx: Tx, intent: Intent): Promise<string | null> => {
  const { keys } = mediaKeys(intent.payload);
  if (!keys.length) return null;
  const r = await tx.query<{ key: string; passed: boolean | null }>(
    `SELECT a.key, q.passed FROM artifacts a
       LEFT JOIN media_qc q ON q.artifact_key = a.key AND q.qc_version = $2
      WHERE a.key = ANY($1) AND a.kind = 'composition'`,
    [keys, QC_VERSION],
  );
  const problems = r.rows
    .filter((row) => row.passed !== true)
    .map((row) => `${row.key.slice(0, 12)} ${row.passed === false ? "failed QC" : "has no QC result"} (${QC_VERSION})`);
  return problems.length ? `media QC: ${problems.join("; ")}` : null;
};
