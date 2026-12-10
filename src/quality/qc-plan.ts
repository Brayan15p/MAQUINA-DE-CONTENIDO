import { readFile } from "node:fs/promises";
import type { Db, Tx } from "../lib/db.js";
import { CAROUSEL_LIMITS, CLIP_LIMITS, type ContentIR, type Scene } from "../production/cir.js";
import type { Plan } from "../production/dag.js";
import type { RunReport } from "../production/engine.js";
import { slideLayout, type SlideLayout } from "../production/ffmpeg-renderer.js";
import type { Intent } from "../control-plane/intents.js";
import { mediaKeys } from "../provenance/rights.js";
import {
  QC_VERSION, checkCaptions, checkContrast, checkDurationLimit, checkFormat, checkImage, checkSafeArea, checkSignal,
  checkSlideCopy, merge, report, type QcReport,
} from "./media-qc.js";

export interface OutputQc {
  key: string;
  report: QcReport;
  /** Carousels only: each slide's own report, by slide id, in order. */
  slides?: Array<{ id: string; key: string; report: QcReport }>;
}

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
): Promise<Record<string, OutputQc>> {
  const tokens = cir.designTokens.values;
  const bg = String(tokens.background ?? "black");
  const fg = String(tokens.foreground ?? "white");
  const contrast = checkContrast(fg, bg);
  const out: Record<string, OutputQc> = {};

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
    const format = await checkFormat(artifact.path, { width: profile.width, height: profile.height, fps: profile.fps, durationSeconds: total });
    const parts: QcReport[] = [format, await checkSignal(artifact.path), contrast];
    if (profile.role === "clip" || profile.maxDurationSeconds !== undefined) {
      const actual = Number(format.metrics.duration);
      parts.push(profile.role === "clip"
        ? checkDurationLimit(actual, { minSeconds: CLIP_LIMITS.minSeconds, maxSeconds: profile.maxDurationSeconds ?? CLIP_LIMITS.maxSeconds })
        : checkDurationLimit(actual, { maxSeconds: profile.maxDurationSeconds! }));
    }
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

  // Carousels: every slide on its own (format, contrast, text inside the safe area at a
  // readable size, copy length), then the carousel as a whole (slide count).
  for (const carousel of cir.carousels ?? []) {
    const id = `carousel:${carousel.id}`;
    const artifact = run.outputs[id];
    if (!artifact) throw new Error(`${id} was not produced`);
    const slides: NonNullable<OutputQc["slides"]> = [];
    for (const slide of carousel.slides) {
      const node = plan.nodes.find((n) => n.id === `slide:${carousel.id}/${slide.id}`)!;
      const path = pathOf(node.key);
      const area = await checkSafeArea(path, 0, { width: carousel.width, height: carousel.height, background: bg });
      const r = merge(
        await checkImage(path, { width: carousel.width, height: carousel.height }),
        contrast,
        area,
        checkTextDrawn(area, slideLayout(carousel.width, carousel.height, slide.title, slide.body ?? "", Boolean(slide.frame)), Boolean(slide.frame)),
        checkSlideCopy(slide, CAROUSEL_LIMITS),
      );
      slides.push({ id: slide.id, key: node.key, report: { ...r, findings: r.findings.map(({ at: _at, ...f }) => f) } });
    }
    const n = carousel.slides.length;
    const count = n < CAROUSEL_LIMITS.minSlides || n > CAROUSEL_LIMITS.maxSlides
      ? [{ check: "carousel.slide_count", severity: "error" as const, message: `${n} slides, allowed ${CAROUSEL_LIMITS.minSlides}–${CAROUSEL_LIMITS.maxSlides}` }]
      : [];
    const findings = [...count, ...slides.flatMap((s, i) => s.report.findings.map((f) => ({ ...f, message: `slide ${i + 1} (${s.id}): ${f.message}` })))];
    out[id] = { key: artifact.key, report: report(findings, { slides: n }), slides };
  }
  return out;
}

/**
 * Every line the layout planned must show up in the pixels. A line the text engine silently
 * dropped (an unescaped "%" once did this) leaves the ink box short of the planned box.
 */
export function checkTextDrawn(area: QcReport, layout: SlideLayout, withFrame: boolean): QcReport {
  const top = area.metrics.textTop, bottom = area.metrics.textBottom;
  if (typeof top !== "number" || typeof bottom !== "number" || !layout.lines.length) return report([], {});
  const first = layout.lines[0]!, last = layout.lines[layout.lines.length - 1]!;
  const f = [];
  if (!withFrame && top > first.y + first.size * 0.6) {
    f.push({ check: "layout.text_missing", severity: "error" as const, message: `text starts at ${top}px, the first line was planned at ${first.y}px` });
  }
  if (bottom < last.y + last.size * 0.4) {
    f.push({ check: "layout.text_missing", severity: "error" as const, message: `text ends at ${bottom}px, the last line was planned at ${last.y}px` });
  }
  return report(f, {});
}

export async function storeQc(db: Db, artifactKey: string, r: QcReport): Promise<void> {
  await db.query(
    `INSERT INTO media_qc (artifact_key, qc_version, passed, findings, metrics) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (artifact_key, qc_version) DO NOTHING`,
    [artifactKey, r.qcVersion, r.passed, JSON.stringify(r.findings), JSON.stringify(r.metrics)],
  );
}

/**
 * Dispatcher guard: every rendered output referenced by the payload (a composition, a
 * carousel or one of its slides) must have passed the current QC version. Raw media that
 * are not rendered artifacts (an uploaded image used as is) are not QC'd here.
 */
export const qcGuard = async (tx: Tx, intent: Intent): Promise<string | null> => {
  const { keys } = mediaKeys(intent.payload);
  // A carousel post also names its manifest, whose QC covers the carousel as a whole.
  const carousel = typeof intent.payload.carousel === "string" ? /^sha256:([0-9a-f]{64})$/.exec(intent.payload.carousel)?.[1] : undefined;
  if (carousel) keys.push(carousel);
  if (!keys.length) return null;
  const r = await tx.query<{ key: string; passed: boolean | null }>(
    `SELECT a.key, q.passed FROM artifacts a
       LEFT JOIN media_qc q ON q.artifact_key = a.key AND q.qc_version = $2
      WHERE a.key = ANY($1) AND a.kind IN ('composition', 'carousel', 'slide')`,
    [keys, QC_VERSION],
  );
  const problems = r.rows
    .filter((row) => row.passed !== true)
    .map((row) => `${row.key.slice(0, 12)} ${row.passed === false ? "failed QC" : "has no QC result"} (${QC_VERSION})`);
  return problems.length ? `media QC: ${problems.join("; ")}` : null;
};
