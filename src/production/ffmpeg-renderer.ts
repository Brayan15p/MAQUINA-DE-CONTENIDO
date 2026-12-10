import { execFile } from "node:child_process";
import { readFile, rm, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import type { DagNode } from "./dag.js";
import type { Artifact, Renderer } from "./engine.js";

const run = promisify(execFile);

export interface TranscriptSegment {
  start: number;
  end: number;
  text: string;
}

/** Speech-to-text. Production: faster-whisper worker. Tests: a fixture. */
export type Transcriber = (sourcePath: string, language: string) => Promise<TranscriptSegment[]>;

/** Every scene is normalized to these so compositions can be concatenated without re-encoding. */
const VIDEO = ["-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p"];
const AUDIO = ["-c:a", "aac", "-ar", "48000", "-ac", "2"];

function srtTime(seconds: number): string {
  const ms = Math.round(seconds * 1000);
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${p(Math.floor(ms / 3_600_000))}:${p(Math.floor(ms / 60_000) % 60)}:${p(Math.floor(ms / 1000) % 60)},${p(ms % 1000, 3)}`;
}

/** Segments overlapping [start, end), clipped and shifted so the clip starts at 0. */
export function captionsFor(segments: TranscriptSegment[], start: number, end: number): string {
  return segments
    .filter((s) => s.end > start && s.start < end)
    .map((s, i) => `${i + 1}\n${srtTime(Math.max(s.start, start) - start)} --> ${srtTime(Math.min(s.end, end) - start)}\n${s.text.trim()}\n`)
    .join("\n");
}

function assTime(srt: string): string {
  const [hms, ms] = srt.split(",");
  const [hh, mm, ss] = hms!.split(":");
  return `${Number(hh)}:${mm}:${ss}.${ms!.slice(0, 2)}`;
}

/** Convert our SRT output into an ASS script sized to the frame, bottom-centred with safe margins. */
export function srtToAss(srt: string, w: number, h: number, fontPx: number, font: string): string {
  const events = srt
    .trim()
    .split(/\n\s*\n/)
    .filter(Boolean)
    .map((block) => {
      const [, timing, ...text] = block.split("\n");
      const [from, to] = timing!.split(" --> ");
      const escaped = text.join("\\N").replace(/[{}]/g, "");
      return `Dialogue: 0,${assTime(from!)},${assTime(to!)},Default,,0,0,0,,${escaped}`;
    });
  const marginX = Math.round(w * 0.06);
  const marginV = Math.round(h * 0.08);
  const outline = Math.max(1, Math.round(fontPx / 14));
  return [
    "[Script Info]", "ScriptType: v4.00+", `PlayResX: ${w}`, `PlayResY: ${h}`, "WrapStyle: 0", "ScaledBorderAndShadow: yes", "",
    "[V4+ Styles]",
    "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
    `Style: Default,${font},${fontPx},&H00FFFFFF,&H00FFFFFF,&H00000000,&H64000000,1,0,0,0,100,100,0,0,1,${outline},0,2,${marginX},${marginX},${marginV},1`,
    "", "[Events]", "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
    ...events, "",
  ].join("\n");
}

async function ffmpeg(args: string[]): Promise<void> {
  try {
    await run("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args], { maxBuffer: 16 * 1024 * 1024 });
  } catch (err) {
    const e = err as { stderr?: string; message: string };
    throw new Error(`ffmpeg failed: ${e.stderr?.trim() || e.message}`);
  }
}

/**
 * Local renderer built on ffmpeg. Scope today: talking-head clips (trim, reframe,
 * burned captions), text title cards and concatenation. Data visualizations are
 * not implemented here and fail loudly.
 */
export class FfmpegRenderer implements Renderer {
  constructor(private readonly transcribe: Transcriber) {}

  static async version(): Promise<string> {
    const { stdout } = await run("ffmpeg", ["-version"]);
    return `ffmpeg-renderer/1 ${stdout.split("\n")[0]}`;
  }

  async render(node: DagNode, inputs: Artifact[], out: string): Promise<void> {
    switch (node.kind) {
      case "transcript": {
        const segments = await this.transcribe(inputs[0]!.path, node.recipe.language as string);
        await writeFile(out, JSON.stringify({ segments }));
        return;
      }
      case "captions": {
        const { segments } = JSON.parse(await readFile(inputs[0]!.path, "utf8")) as { segments: TranscriptSegment[] };
        await writeFile(out, captionsFor(segments, node.recipe.start as number, node.recipe.end as number));
        return;
      }
      case "scene":
        return this.scene(node, inputs, out);
      case "composition":
        return this.compose(inputs, out);
      default:
        throw new Error(`cannot render ${node.kind}`);
    }
  }

  private async scene(node: DagNode, inputs: Artifact[], out: string): Promise<void> {
    const scene = node.recipe.scene as { type: string; [k: string]: unknown };
    const { width: w, height: h, fps } = node.recipe.output as { width: number; height: number; fps: number };
    const tokens = (node.recipe.designTokens as { values: Record<string, string | number> }).values;
    const bg = String(tokens.background ?? "black");
    const fmt = ["-f", "mp4", "-movflags", "+faststart"];

    if (scene.type === "talking_head") {
      const [source, captions] = inputs;
      const start = scene.start as number;
      const end = scene.end as number;
      let assPath: string | undefined;
      let vf = `scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:color=${bg},fps=${fps},setsar=1`;
      if (captions) {
        // Render through an ASS script whose PlayRes equals the output size, so position and
        // size are exact pixels in every aspect ratio. captionSize is px at a 1080 short side.
        const px = Math.round((Number(tokens.captionSize ?? 48) * Math.min(w, h)) / 1080);
        assPath = `${out}.ass`;
        await writeFile(assPath, srtToAss(await readFile(captions.path, "utf8"), w, h, px, String(tokens.captionFont ?? "Inter Display")));
        vf += `,subtitles=filename='${assPath}'`;
      }
      try {
        await ffmpeg(["-ss", String(start), "-to", String(end), "-i", source!.path, "-vf", vf, ...VIDEO, ...AUDIO, ...fmt, out]);
      } finally {
        if (assPath) await rm(assPath, { force: true });
      }
      return;
    }

    if (scene.type === "title_card") {
      const textFile = `${out}.txt`;
      await writeFile(textFile, String(scene.text));
      const d = scene.durationSeconds as number;
      const font = tokens.fontFile ? `:fontfile='${tokens.fontFile}'` : "";
      // drawtext does not wrap: shrink to fit 88% of the width (≈0.55 em per glyph). A real
      // layout engine (Playwright/Remotion templates) replaces this in I08.
      const text = String(scene.text);
      const fontsize = Math.floor(Math.min(Math.min(w, h) / 9, (w * 0.88) / (text.length * 0.55)));
      const vf = `drawtext=textfile='${textFile}'${font}:fontcolor=${tokens.foreground ?? "white"}:fontsize=${fontsize}:x=(w-text_w)/2:y=(h-text_h)/2`;
      try {
        await ffmpeg([
          "-f", "lavfi", "-i", `color=c=${bg}:s=${w}x${h}:r=${fps}:d=${d}`,
          "-f", "lavfi", "-i", `anullsrc=r=48000:cl=stereo`,
          "-t", String(d), "-vf", vf, ...VIDEO, ...AUDIO, "-shortest", ...fmt, out,
        ]);
      } finally {
        await rm(textFile, { force: true });
      }
      return;
    }

    throw new Error(`scene type '${scene.type}' is not supported by the ffmpeg renderer yet`);
  }

  private async compose(inputs: Artifact[], out: string): Promise<void> {
    const list = `${out}.list`;
    await writeFile(list, inputs.map((a) => `file '${a.path}'`).join("\n"));
    try {
      await ffmpeg(["-f", "concat", "-safe", "0", "-i", list, "-c", "copy", "-f", "mp4", "-movflags", "+faststart", out]);
    } finally {
      await rm(list, { force: true });
    }
  }
}

export interface ProbeResult {
  width: number;
  height: number;
  durationSeconds: number;
  videoCodec: string;
  audioCodec: string | null;
}

export async function probe(path: string): Promise<ProbeResult> {
  const { stdout } = await run("ffprobe", ["-v", "error", "-show_streams", "-show_format", "-of", "json", path]);
  const info = JSON.parse(stdout) as {
    streams: Array<{ codec_type: string; codec_name: string; width?: number; height?: number }>;
    format: { duration: string };
  };
  const v = info.streams.find((s) => s.codec_type === "video");
  if (!v) throw new Error(`${path} has no video stream`);
  return {
    width: v.width!,
    height: v.height!,
    durationSeconds: Number(info.format.duration),
    videoCodec: v.codec_name,
    audioCodec: info.streams.find((s) => s.codec_type === "audio")?.codec_name ?? null,
  };
}
