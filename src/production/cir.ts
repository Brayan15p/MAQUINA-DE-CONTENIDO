/**
 * Content Intermediate Representation (CIR).
 *
 * One CIR describes one piece of content independently of any output format.
 * Renderers read it; nothing downstream edits it. A change is a new CIR version.
 * Everything that affects pixels or audio must be in here (or in a referenced,
 * content-addressed source/template), so that hashing the CIR is enough to
 * know whether an output is still valid.
 */

export const CIR_SCHEMA_VERSION = 1;

/** Raw input identified by the hash of its bytes, never by path or name. */
export interface SourceRef {
  id: string;
  kind: "recording" | "dataset" | "image";
  /** sha256 of the original bytes. */
  sha256: string;
}

export interface TemplateRef {
  id: string;
  version: string;
}

export type Scene =
  | {
      id: string;
      type: "talking_head";
      sourceId: string;
      /** Seconds into the source. */
      start: number;
      end: number;
      template: TemplateRef;
      captions: boolean;
      evidenceIds: string[];
    }
  | {
      id: string;
      type: "data_visualization";
      sourceId: string;
      /** Spec passed to the chart renderer (e.g. a Vega-Lite spec). */
      spec: Record<string, unknown>;
      durationSeconds: number;
      template: TemplateRef;
      evidenceIds: string[];
    }
  | {
      id: string;
      type: "title_card";
      text: string;
      durationSeconds: number;
      template: TemplateRef;
      evidenceIds: string[];
    };

export interface RenderProfile {
  id: string;
  width: number;
  height: number;
  fps: number;
  /** Ordered subset of scene ids; defaults to all scenes in order. */
  sceneIds?: string[];
  /** "post": the full piece; "clip": a short excerpt for vertical feeds. Defaults to "post". */
  role?: "post" | "clip";
  /** Platform length limit checked by media QC (clips default to CLIP_LIMITS). */
  maxDurationSeconds?: number;
}

/** Length window for a short vertical clip that every target feed accepts. */
export const CLIP_LIMITS = { minSeconds: 3, maxSeconds: 60 } as const;

/** One still image of a carousel. Text only, or a frame of a recording above the text. */
export interface CarouselSlide {
  id: string;
  title: string;
  body?: string;
  /** A still taken from a recording source at `at` seconds, shown above the text. */
  frame?: { sourceId: string; at: number };
  evidenceIds: string[];
}

export interface Carousel {
  id: string;
  width: number;
  height: number;
  template: TemplateRef;
  slides: CarouselSlide[];
}

/** Every carousel target accepts 2 to 10 images (LinkedIn documents and Instagram alike). */
export const CAROUSEL_LIMITS = { minSlides: 2, maxSlides: 10, maxTitleChars: 70, maxBodyChars: 220 } as const;

export interface DesignTokens {
  version: string;
  values: Record<string, string | number>;
}

export interface ContentIR {
  schemaVersion: typeof CIR_SCHEMA_VERSION;
  contentId: string;
  version: number;
  series: string;
  language: string;
  audience: string;
  promise: string;
  sources: SourceRef[];
  designTokens: DesignTokens;
  scenes: Scene[];
  renderProfiles: RenderProfile[];
  /** Still-image carousels derived from the same content. Optional: older CIRs have none. */
  carousels?: Carousel[];
  policyVersion: string;
}

export class CirError extends Error {
  constructor(public readonly issues: string[]) {
    super(`invalid CIR:\n- ${issues.join("\n- ")}`);
    this.name = "CirError";
  }
}

const SHA256 = /^[0-9a-f]{64}$/;
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** Structural and referential validation. Returns the CIR unchanged or throws with every issue found. */
export function validateCir(cir: ContentIR): ContentIR {
  const issues: string[] = [];
  const check = (ok: boolean, msg: string) => ok || issues.push(msg);

  check(cir.schemaVersion === CIR_SCHEMA_VERSION, `schemaVersion must be ${CIR_SCHEMA_VERSION}`);
  check(ID.test(cir.contentId), "contentId is not a valid id");
  check(Number.isInteger(cir.version) && cir.version >= 1, "version must be a positive integer");
  check(/^[a-z]{2}(-[A-Z]{2})?$/.test(cir.language), "language must be a BCP-47 code like 'es' or 'es-CO'");
  check(cir.scenes.length > 0, "at least one scene is required");
  check(cir.renderProfiles.length > 0, "at least one render profile is required");

  const sources = new Map<string, SourceRef>();
  for (const s of cir.sources) {
    check(ID.test(s.id), `source '${s.id}' has an invalid id`);
    check(SHA256.test(s.sha256), `source '${s.id}' sha256 must be 64 lowercase hex chars`);
    check(!sources.has(s.id), `duplicate source id '${s.id}'`);
    sources.set(s.id, s);
  }

  const sceneIds = new Set<string>();
  for (const sc of cir.scenes) {
    check(ID.test(sc.id), `scene '${sc.id}' has an invalid id`);
    check(!sceneIds.has(sc.id), `duplicate scene id '${sc.id}'`);
    sceneIds.add(sc.id);
    if (sc.type === "talking_head") {
      const src = sources.get(sc.sourceId);
      check(src?.kind === "recording", `scene '${sc.id}' must reference a recording source`);
      check(sc.start >= 0 && sc.end > sc.start, `scene '${sc.id}' needs 0 <= start < end`);
    } else if (sc.type === "data_visualization") {
      check(sources.get(sc.sourceId)?.kind === "dataset", `scene '${sc.id}' must reference a dataset source`);
      check(sc.durationSeconds > 0, `scene '${sc.id}' needs a positive duration`);
    } else {
      check(sc.text.trim().length > 0, `scene '${sc.id}' title text is empty`);
      check(sc.durationSeconds > 0, `scene '${sc.id}' needs a positive duration`);
    }
  }

  const profileIds = new Set<string>();
  for (const p of cir.renderProfiles) {
    check(!profileIds.has(p.id), `duplicate render profile '${p.id}'`);
    profileIds.add(p.id);
    check(p.width > 0 && p.height > 0 && p.width % 2 === 0 && p.height % 2 === 0, `profile '${p.id}' needs even positive dimensions`);
    check(p.fps > 0 && p.fps <= 120, `profile '${p.id}' fps out of range`);
    for (const id of p.sceneIds ?? []) check(sceneIds.has(id), `profile '${p.id}' references unknown scene '${id}'`);
    check(p.role === undefined || p.role === "post" || p.role === "clip", `profile '${p.id}' role must be post or clip`);
    check(p.maxDurationSeconds === undefined || p.maxDurationSeconds > 0, `profile '${p.id}' maxDurationSeconds must be positive`);
  }

  const carouselIds = new Set<string>();
  for (const c of cir.carousels ?? []) {
    check(ID.test(c.id), `carousel '${c.id}' has an invalid id`);
    check(!carouselIds.has(c.id) && !profileIds.has(c.id), `duplicate output id '${c.id}'`);
    carouselIds.add(c.id);
    check(c.width > 0 && c.height > 0 && c.width % 2 === 0 && c.height % 2 === 0, `carousel '${c.id}' needs even positive dimensions`);
    check(c.slides.length >= CAROUSEL_LIMITS.minSlides && c.slides.length <= CAROUSEL_LIMITS.maxSlides,
      `carousel '${c.id}' needs ${CAROUSEL_LIMITS.minSlides} to ${CAROUSEL_LIMITS.maxSlides} slides, has ${c.slides.length}`);
    const slideIds = new Set<string>();
    for (const s of c.slides) {
      check(ID.test(s.id), `slide '${c.id}/${s.id}' has an invalid id`);
      check(!slideIds.has(s.id), `duplicate slide id '${c.id}/${s.id}'`);
      slideIds.add(s.id);
      check(s.title.trim().length > 0, `slide '${c.id}/${s.id}' title is empty`);
      if (s.frame) {
        check(sources.get(s.frame.sourceId)?.kind === "recording", `slide '${c.id}/${s.id}' frame must come from a recording source`);
        check(s.frame.at >= 0, `slide '${c.id}/${s.id}' frame time must be >= 0`);
      }
    }
  }

  if (issues.length) throw new CirError(issues);
  return cir;
}
