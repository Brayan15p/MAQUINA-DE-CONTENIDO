import { canonicalJson, sha256 } from "../lib/hash.js";
import { validateCir, type ContentIR, type Scene } from "./cir.js";

/**
 * Asset DAG derived from a CIR.
 *
 *   source ──► transcript ──► captions(scene) ─┐
 *     │                                        ▼
 *     ├──────────────────────────────► scene(scene, profile) ──► composition(profile)
 *     └──► slide(carousel, slide) ──► carousel(carousel)      (only slides that show a frame read the source)
 *
 * Each node's key is a hash of (kind, renderer version, recipe, input keys).
 * Equal keys mean equal outputs, so an artifact stored under a key can be
 * reused by any CIR, version or profile that produces the same key.
 */

export type NodeKind = "source" | "transcript" | "captions" | "scene" | "composition" | "slide" | "carousel";

export interface DagNode {
  /** Readable, unique within one plan: e.g. "scene:intro@vertical". */
  id: string;
  kind: NodeKind;
  /** Content address of the output. */
  key: string;
  /** Everything that, beyond the inputs, determines the output. */
  recipe: Record<string, unknown>;
  /** Input node ids, in significant order. */
  inputs: string[];
}

export interface Plan {
  contentId: string;
  version: number;
  /** Topologically ordered: every node appears after its inputs. */
  nodes: DagNode[];
}

/** Version strings of the tools that produce each node kind. Bumping one invalidates that kind and its descendants. */
export type RendererVersions = Record<"transcript" | "captions" | "scene" | "composition", string> &
  Partial<Record<"slide" | "carousel", string>>;

export function nodeKey(kind: NodeKind, rendererVersion: string, recipe: Record<string, unknown>, inputKeys: string[]): string {
  return sha256(canonicalJson({ kind, rendererVersion, recipe, inputs: inputKeys }));
}

/** Scene fields that affect output. The scene id is excluded on purpose: identical scenes share artifacts. */
function sceneRecipe(scene: Scene): Record<string, unknown> {
  const { id: _id, evidenceIds: _evidence, ...rest } = scene;
  return rest;
}

export function buildPlan(input: ContentIR, versions: RendererVersions): Plan {
  const cir = validateCir(input);
  const nodes: DagNode[] = [];
  const byId = new Map<string, DagNode>();

  const add = (id: string, kind: NodeKind, recipe: Record<string, unknown>, inputs: string[]): DagNode => {
    const existing = byId.get(id);
    if (existing) return existing;
    const inputKeys = inputs.map((i) => byId.get(i)!.key);
    let key: string;
    if (kind === "source") key = recipe.sha256 as string;
    else {
      const version = versions[kind];
      if (!version) throw new Error(`no renderer version for ${kind} nodes`);
      key = nodeKey(kind, version, recipe, inputKeys);
    }
    const node: DagNode = { id, kind, key, recipe, inputs };
    nodes.push(node);
    byId.set(id, node);
    return node;
  };

  for (const s of cir.sources) add(`source:${s.id}`, "source", { kind: s.kind, sha256: s.sha256 }, []);

  for (const scene of cir.scenes) {
    if (scene.type === "talking_head") {
      add(`transcript:${scene.sourceId}`, "transcript", { language: cir.language }, [`source:${scene.sourceId}`]);
      if (scene.captions) {
        add(`captions:${scene.id}`, "captions", { start: scene.start, end: scene.end }, [`transcript:${scene.sourceId}`]);
      }
    }
  }

  for (const profile of cir.renderProfiles) {
    const sceneIds = profile.sceneIds ?? cir.scenes.map((s) => s.id);
    const sceneNodes: string[] = [];
    for (const sceneId of sceneIds) {
      const scene = cir.scenes.find((s) => s.id === sceneId)!;
      const inputs: string[] = [];
      if (scene.type !== "title_card") inputs.push(`source:${scene.sourceId}`);
      if (scene.type === "talking_head" && scene.captions) inputs.push(`captions:${scene.id}`);
      const recipe = {
        scene: sceneRecipe(scene),
        output: { width: profile.width, height: profile.height, fps: profile.fps },
        designTokens: cir.designTokens,
      };
      sceneNodes.push(add(`scene:${scene.id}@${profile.id}`, "scene", recipe, inputs).id);
    }
    add(`composition:${profile.id}`, "composition", { width: profile.width, height: profile.height, fps: profile.fps }, sceneNodes);
  }

  for (const carousel of cir.carousels ?? []) {
    const slideNodes: string[] = [];
    for (const slide of carousel.slides) {
      const { id: _id, evidenceIds: _evidence, ...content } = slide;
      const recipe = {
        slide: content,
        output: { width: carousel.width, height: carousel.height },
        template: carousel.template,
        designTokens: cir.designTokens,
      };
      const inputs = slide.frame ? [`source:${slide.frame.sourceId}`] : [];
      slideNodes.push(add(`slide:${carousel.id}/${slide.id}`, "slide", recipe, inputs).id);
    }
    add(`carousel:${carousel.id}`, "carousel", { width: carousel.width, height: carousel.height }, slideNodes);
  }

  return { contentId: cir.contentId, version: cir.version, nodes };
}

/** Nodes whose key differs between two plans: exactly what must be (re)produced. */
export function changedNodes(before: Plan, after: Plan): string[] {
  const old = new Map(before.nodes.map((n) => [n.id, n.key]));
  return after.nodes.filter((n) => n.kind !== "source" && old.get(n.id) !== n.key).map((n) => n.id);
}
