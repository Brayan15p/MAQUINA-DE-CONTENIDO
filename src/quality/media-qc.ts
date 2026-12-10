import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

/** Bump when a check or threshold changes: stored QC results of older versions no longer count. */
export const QC_VERSION = "media-qc/2";
// media-qc/2: clip length limits, still-image format, carousel slide copy and slide count.

export type Severity = "error" | "warning";

export interface Finding {
  check: string;
  severity: Severity;
  message: string;
  /** Seconds into the media, when the problem has a position. */
  at?: number;
}

export interface QcReport {
  qcVersion: string;
  passed: boolean;
  findings: Finding[];
  metrics: Record<string, number | string | null>;
}

export function report(findings: Finding[], metrics: QcReport["metrics"] = {}): QcReport {
  return { qcVersion: QC_VERSION, passed: !findings.some((f) => f.severity === "error"), findings, metrics };
}

// ---------------------------------------------------------------- technical format

export interface FormatExpectation {
  width: number;
  height: number;
  fps: number;
  durationSeconds: number;
  /** Allowed duration difference, seconds. */
  durationTolerance?: number;
}

interface ProbeStream {
  codec_type: string;
  codec_name: string;
  width?: number;
  height?: number;
  pix_fmt?: string;
  avg_frame_rate?: string;
  sample_rate?: string;
}

export async function checkFormat(path: string, exp: FormatExpectation): Promise<QcReport> {
  const { stdout } = await run("ffprobe", ["-v", "error", "-show_streams", "-show_format", "-of", "json", path]);
  const info = JSON.parse(stdout) as { streams: ProbeStream[]; format: { duration?: string } };
  const v = info.streams.find((s) => s.codec_type === "video");
  const a = info.streams.find((s) => s.codec_type === "audio");
  const f: Finding[] = [];
  const err = (check: string, message: string) => f.push({ check, severity: "error", message });

  if (!v) err("format.video", "no video stream");
  else {
    if (v.width !== exp.width || v.height !== exp.height) err("format.dimensions", `${v.width}x${v.height}, expected ${exp.width}x${exp.height}`);
    if (v.codec_name !== "h264") err("format.codec", `video codec ${v.codec_name}, expected h264`);
    if (v.pix_fmt !== "yuv420p") err("format.pix_fmt", `pixel format ${v.pix_fmt}, expected yuv420p (needed by most platforms)`);
    const [num, den] = (v.avg_frame_rate ?? "0/1").split("/").map(Number);
    const fps = den ? num! / den : 0;
    if (Math.abs(fps - exp.fps) > 0.01) err("format.fps", `${fps.toFixed(2)} fps, expected ${exp.fps}`);
  }
  if (!a) err("format.audio", "no audio stream");
  else if (a.codec_name !== "aac") err("format.audio_codec", `audio codec ${a.codec_name}, expected aac`);
  const duration = Number(info.format.duration ?? NaN);
  const tol = exp.durationTolerance ?? 0.25;
  if (!(Math.abs(duration - exp.durationSeconds) <= tol)) {
    err("format.duration", `${duration.toFixed(2)} s, expected ${exp.durationSeconds} ± ${tol} s`);
  }
  return report(f, { width: v?.width ?? null, height: v?.height ?? null, duration });
}

/** Length window of a clip; `actual` is the probed duration. */
export function checkDurationLimit(actual: number, limits: { minSeconds?: number; maxSeconds?: number }): QcReport {
  const f: Finding[] = [];
  if (limits.minSeconds !== undefined && actual < limits.minSeconds) {
    f.push({ check: "clip.too_short", severity: "error", message: `${actual.toFixed(2)} s, a clip needs at least ${limits.minSeconds} s` });
  }
  if (limits.maxSeconds !== undefined && actual > limits.maxSeconds) {
    f.push({ check: "clip.too_long", severity: "error", message: `${actual.toFixed(2)} s, the limit is ${limits.maxSeconds} s` });
  }
  return report(f, {});
}

/** A carousel slide: PNG at exactly the carousel's size, so no platform rescales or crops it. */
export async function checkImage(path: string, exp: { width: number; height: number }): Promise<QcReport> {
  const { stdout } = await run("ffprobe", ["-v", "error", "-show_streams", "-of", "json", path]);
  const v = (JSON.parse(stdout) as { streams: ProbeStream[] }).streams.find((s) => s.codec_type === "video");
  const f: Finding[] = [];
  if (!v) f.push({ check: "image.decode", severity: "error", message: "not a decodable image" });
  else {
    if (v.codec_name !== "png") f.push({ check: "image.codec", severity: "error", message: `image codec ${v.codec_name}, expected png` });
    if (v.width !== exp.width || v.height !== exp.height) {
      f.push({ check: "image.dimensions", severity: "error", message: `${v.width}x${v.height}, expected ${exp.width}x${exp.height}` });
    }
  }
  return report(f, { width: v?.width ?? null, height: v?.height ?? null });
}

export interface SlideCopyRules { maxTitleChars: number; maxBodyChars: number }

/** Copy that reads in a feed: a short title and a body a person reads in a few seconds. */
export function checkSlideCopy(slide: { title: string; body?: string }, rules: SlideCopyRules): QcReport {
  const f: Finding[] = [];
  const t = slide.title.trim().length;
  const b = (slide.body ?? "").trim().length;
  if (t > rules.maxTitleChars) f.push({ check: "copy.title_too_long", severity: "error", message: `title has ${t} characters, maximum ${rules.maxTitleChars}` });
  if (b > rules.maxBodyChars) f.push({ check: "copy.body_too_long", severity: "error", message: `body has ${b} characters, maximum ${rules.maxBodyChars}` });
  return report(f, { titleChars: t, bodyChars: b });
}

// ---------------------------------------------------------------- signal (audio + picture)

export interface SignalThresholds {
  /** Peak at or above this is treated as clipping. */
  clipDb: number;
  /** Mean below this is too quiet to publish. */
  quietMeanDb: number;
  /** Silence longer than this is reported. */
  silenceSeconds: number;
  /** Black picture longer than this is an error. */
  blackSeconds: number;
  /** A frozen picture longer than this is reported (title cards are static, keep this above their length). */
  freezeSeconds: number;
}

export const DEFAULT_SIGNAL: SignalThresholds = {
  clipDb: -0.1,
  quietMeanDb: -35,
  silenceSeconds: 1.5,
  blackSeconds: 0.5,
  freezeSeconds: 4,
};

/** One decoding pass with ffmpeg's volumedetect, silencedetect, blackdetect and freezedetect. */
export async function checkSignal(path: string, t: SignalThresholds = DEFAULT_SIGNAL): Promise<QcReport> {
  const { stderr } = await run(
    "ffmpeg",
    [
      "-hide_banner", "-nostats", "-i", path,
      "-af", `volumedetect,silencedetect=n=-50dB:d=${t.silenceSeconds}`,
      // pix_th low enough that a dark-navy title card is not "black".
      "-vf", `blackdetect=d=${t.blackSeconds}:pix_th=0.03,freezedetect=n=0.001:d=${t.freezeSeconds}`,
      "-f", "null", "-",
    ],
    { maxBuffer: 64 * 1024 * 1024 },
  );
  const num = (re: RegExp) => {
    const m = re.exec(stderr);
    return m ? Number(m[1]) : null;
  };
  const all = (re: RegExp) => [...stderr.matchAll(new RegExp(re.source, "g"))].map((m) => Number(m[1]));
  const maxDb = num(/max_volume: (-?[\d.]+|-inf) dB/);
  const meanDb = num(/mean_volume: (-?[\d.]+|-inf) dB/);
  const f: Finding[] = [];

  if (maxDb !== null && maxDb >= t.clipDb) f.push({ check: "audio.clipping", severity: "error", message: `audio peaks at ${maxDb} dB: clipped` });
  if (meanDb === null || Number.isNaN(meanDb) || meanDb < t.quietMeanDb) {
    f.push({ check: "audio.quiet", severity: "error", message: `mean loudness ${meanDb ?? "-inf"} dB is below ${t.quietMeanDb} dB` });
  }
  for (const at of all(/silence_start: ([\d.]+)/)) f.push({ check: "audio.silence", severity: "warning", message: `silence longer than ${t.silenceSeconds} s`, at });
  const blackStarts = all(/black_start:([\d.]+)/);
  const blackDur = all(/black_duration:([\d.]+)/);
  blackStarts.forEach((at, i) => f.push({ check: "video.black", severity: "error", message: `black picture for ${blackDur[i]?.toFixed(2)} s`, at }));
  for (const at of all(/freeze_start: ([\d.]+)/)) f.push({ check: "video.freeze", severity: "warning", message: `frozen picture longer than ${t.freezeSeconds} s`, at });

  return report(f, { maxDb, meanDb });
}

// ---------------------------------------------------------------- layout (text inside the safe area)

/** Relative luminance per WCAG 2.x from "#rrggbb" or "0xrrggbb". */
export function luminance(hex: string): number {
  const m = /^(?:#|0x)([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) throw new Error(`not a hex colour: ${hex}`);
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(m[1]!.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

export function contrastRatio(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

const NAMED: Record<string, string> = { white: "#ffffff", black: "#000000" };

/** WCAG AA for text: 4.5:1. Large display text (title cards) still gets the stricter bar on purpose: phones in sunlight. */
export function checkContrast(foreground: string, background: string, minimum = 4.5): QcReport {
  const fg = NAMED[foreground] ?? foreground;
  const bg = NAMED[background] ?? background;
  const ratio = contrastRatio(fg, bg);
  const f: Finding[] = ratio < minimum ? [{ check: "design.contrast", severity: "error", message: `text contrast ${ratio.toFixed(2)}:1 is below ${minimum}:1` }] : [];
  return report(f, { contrast: Number(ratio.toFixed(2)) });
}

/**
 * Grab one frame as 8-bit grey and find the bounding box of pixels that differ from the
 * known background. Text touching or crossing the safe margin is an overflow.
 */
export async function checkSafeArea(
  path: string,
  atSeconds: number,
  frame: { width: number; height: number; background: string },
  marginRatio = 0.05,
  /** Text shorter than this share of the frame height is unreadable on a phone. */
  minTextHeightRatio = 0.025,
): Promise<QcReport> {
  const { width: w, height: h } = frame;
  const { stdout } = await run(
    "ffmpeg",
    ["-hide_banner", "-loglevel", "error", "-ss", String(atSeconds), "-i", path, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "gray", "-"],
    { encoding: "buffer", maxBuffer: w * h + 1024 },
  );
  const px = stdout as Buffer;
  if (px.length !== w * h) throw new Error(`expected ${w * h} grey pixels, got ${px.length}`);
  const bg = Math.round(luminanceToLuma(NAMED[frame.background] ?? frame.background));
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (Math.abs(px[y * w + x]! - bg) > 48) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
  }
  const f: Finding[] = [];
  if (x1 < 0) {
    f.push({ check: "layout.no_text", severity: "error", message: "no text visible on the card", at: atSeconds });
    return report(f, {});
  }
  const mx = Math.round(w * marginRatio);
  const my = Math.round(h * marginRatio);
  if (x0 < mx || x1 > w - 1 - mx || y0 < my || y1 > h - 1 - my) {
    const edge = x0 <= 0 || x1 >= w - 1 ? "is cut off at the frame edge" : "enters the safe margin";
    f.push({ check: "layout.overflow", severity: "error", message: `text ${edge} (box ${x0},${y0}–${x1},${y1} in ${w}x${h})`, at: atSeconds });
  }
  // Height of the tallest glyph row band: a title squeezed to fit is caught here.
  const textHeight = y1 - y0 + 1;
  if (textHeight < h * minTextHeightRatio) {
    f.push({ check: "layout.text_too_small", severity: "error", message: `text is ${textHeight}px tall, under ${(minTextHeightRatio * 100).toFixed(1)}% of ${h}px`, at: atSeconds });
  }
  return report(f, { textLeft: x0, textRight: x1, textTop: y0, textBottom: y1 });
}

/** Approximate 8-bit luma (BT.601, as ffmpeg's gray conversion) of a hex colour. */
function luminanceToLuma(hex: string): number {
  const m = /^(?:#|0x)([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) throw new Error(`not a hex colour: ${hex}`);
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(m[1]!.slice(i, i + 2), 16));
  // Limited-range luma, matching yuv420p -> gray.
  return 16 + (65.481 * r! + 128.553 * g! + 24.966 * b!) / 255;
}

// ---------------------------------------------------------------- captions

export interface CaptionRules {
  /** Characters per second, readability limit (common broadcast guidance: 17–20). */
  maxCps: number;
  /** Characters per line before the renderer must wrap. */
  maxLineChars: number;
  minDurationSeconds: number;
}

export const DEFAULT_CAPTIONS: CaptionRules = { maxCps: 20, maxLineChars: 42, minDurationSeconds: 0.7 };

const toSeconds = (t: string) => {
  const [hms, ms] = t.trim().split(",");
  const [h, m, s] = hms!.split(":").map(Number);
  return h! * 3600 + m! * 60 + s! + Number(ms) / 1000;
};

/** Lint an SRT file against the clip it belongs to. */
export function checkCaptions(srt: string, clipSeconds: number, rules: CaptionRules = DEFAULT_CAPTIONS): QcReport {
  const f: Finding[] = [];
  const cues = srt.trim() ? srt.trim().split(/\n\s*\n/) : [];
  let prevEnd = 0;
  for (const block of cues) {
    const [, timing, ...lines] = block.split("\n");
    const [a, b] = (timing ?? "").split(" --> ");
    const start = toSeconds(a!);
    const end = toSeconds(b!);
    const text = lines.join(" ");
    const dur = end - start;
    if (start < prevEnd - 0.001) f.push({ check: "captions.overlap", severity: "error", message: `cue overlaps the previous one`, at: start });
    if (end > clipSeconds + 0.05) f.push({ check: "captions.out_of_clip", severity: "error", message: `cue ends at ${end.toFixed(2)} s, clip is ${clipSeconds} s`, at: start });
    if (dur < rules.minDurationSeconds) f.push({ check: "captions.too_short", severity: "error", message: `on screen ${dur.toFixed(2)} s, minimum ${rules.minDurationSeconds} s`, at: start });
    const cps = text.length / Math.max(dur, 0.001);
    if (cps > rules.maxCps) f.push({ check: "captions.too_fast", severity: "error", message: `${cps.toFixed(1)} characters/s, maximum ${rules.maxCps}`, at: start });
    for (const line of lines) {
      if (line.length > rules.maxLineChars) f.push({ check: "captions.line_length", severity: "warning", message: `line of ${line.length} characters will wrap`, at: start });
    }
    prevEnd = end;
  }
  return report(f, { cues: cues.length });
}

export function merge(...reports: QcReport[]): QcReport {
  const findings = reports.flatMap((r) => r.findings).sort((a, b) => (a.at ?? -1) - (b.at ?? -1));
  return report(findings, Object.assign({}, ...reports.map((r) => r.metrics)));
}
