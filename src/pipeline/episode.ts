/**
 * I10: one episode end to end, on synthetic or real inputs.
 * recording -> CIR -> render (DAG) -> media QC -> claims + rights -> intents -> approval -> dispatch.
 * The only adapter allowed here is the one passed in; production code passes DryRunAdapter.
 */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Db } from "../lib/db.js";
import { recordEvent } from "../lib/db.js";
import { approve, enqueue, getIntent, upsertIntent } from "../control-plane/intents.js";
import { Dispatcher, type DispatchOutcome } from "../control-plane/dispatcher.js";
import type { PlatformAdapter } from "../distribution/adapter.js";
import type { ContentIR } from "../production/cir.js";
import { buildPlan, type RendererVersions } from "../production/dag.js";
import { PgArtifactStore, ProductionEngine } from "../production/engine.js";
import { FfmpegRenderer, type TranscriptSegment } from "../production/ffmpeg-renderer.js";
import { addClaim, type ClaimInput } from "../provenance/evidence.js";
import { grantRights, provenanceGuard } from "../provenance/rights.js";
import { qcGuard, qcRun, storeQc } from "../quality/qc-plan.js";

/** One publication: an output of the episode sent to one account under a stable purpose. */
export interface Deliverable {
  accountId: string;
  /** Stable intent identity within (account, content): e.g. "organic", "clip:hook", "carousel". */
  purpose: string;
  /** "composition:<profile id>" or "carousel:<carousel id>". */
  output: string;
  caption: string;
}

export interface EpisodeInput {
  cir: ContentIR;
  recordingPath: string;
  transcript: TranscriptSegment[];
  /** Claims made by this content version (factual ones need evidence already recorded). */
  claims: Omit<ClaimInput, "contentId" | "contentVersion">[];
  /** Rights over the recording; omit to leave it ungranted (the episode must then be blocked). */
  recordingRights?: { holder: string; license: string; platforms?: string[]; commercial: boolean } | undefined;
  deliverables: Deliverable[];
  approver: string;
  workDir: string;
}

export interface StageResult { stage: string; ok: boolean; detail: Record<string, unknown> }
export interface OutputFile { key: string; path: string; contentType: "video/mp4" | "image/png" }
export interface EpisodeOutput {
  id: string;
  kind: "post" | "clip" | "carousel";
  /** The output's own artifact: the composition, or the carousel manifest. */
  key: string;
  passed: boolean;
  /** What a platform receives, in order. */
  mediaKeys: string[];
  /** Bytes worth keeping durably (videos and slide images, not manifests). */
  files: OutputFile[];
}
export interface EpisodeReport {
  contentId: string;
  stages: StageResult[];
  outputs: Record<string, EpisodeOutput>;
  outcomes: Record<string, DispatchOutcome & { finalStatus: string }>;
}
export interface EpisodeHooks {
  /** Runs after QC and before anything is queued, e.g. to persist the media durably. */
  afterQc?: (outputs: Record<string, EpisodeOutput>) => Promise<void>;
}

/** Renderer versions for the episode pipeline; slides and carousels are drawn by ffmpeg too. */
async function rendererVersions(): Promise<RendererVersions> {
  const v = await FfmpegRenderer.version();
  return { transcript: "provided-1", captions: "srt-1", scene: v, composition: v, slide: `slide-1 ${v}`, carousel: "manifest-1" };
}

/** Evidence ids cited by scenes and slides that do not exist or were retracted. */
async function citedEvidenceIssues(db: Db, cir: ContentIR): Promise<string[]> {
  const cited = [...new Set([
    ...cir.scenes.flatMap((s) => s.evidenceIds),
    ...(cir.carousels ?? []).flatMap((c) => c.slides.flatMap((s) => s.evidenceIds)),
  ])];
  if (!cited.length) return [];
  const r = await db.query<{ id: string; retracted: boolean }>(
    `SELECT e.id, x.evidence_id IS NOT NULL AS retracted FROM evidence e
       LEFT JOIN evidence_retractions x ON x.evidence_id = e.id WHERE e.id = ANY($1)`, [cited]);
  const known = new Map(r.rows.map((row) => [row.id, row.retracted]));
  return cited.flatMap((id) => !known.has(id) ? [`${id} does not exist`] : known.get(id) ? [`${id} was retracted`] : []);
}

export async function runEpisode(db: Db, adapter: PlatformAdapter, input: EpisodeInput, hooks: EpisodeHooks = {}): Promise<EpisodeReport> {
  const { cir } = input;
  const stages: StageResult[] = [];
  const log = async (stage: string, ok: boolean, detail: Record<string, unknown>) => {
    stages.push({ stage, ok, detail });
    await recordEvent(db, null, `pipeline.${stage}`, { contentId: cir.contentId, version: cir.version, ok, ...detail });
  };

  const sha = createHash("sha256").update(await readFile(input.recordingPath)).digest("hex");
  if (!cir.sources.some((s) => s.sha256 === sha)) throw new Error("recording bytes do not match any CIR source hash");
  const outputIds = new Set([...cir.renderProfiles.map((p) => `composition:${p.id}`), ...(cir.carousels ?? []).map((c) => `carousel:${c.id}`)]);
  for (const d of input.deliverables) if (!outputIds.has(d.output)) throw new Error(`deliverable for ${d.accountId} names unknown output ${d.output}`);

  // 1. Render: only what changed since the last run is produced.
  const engine = new ProductionEngine(new PgArtifactStore(db), new FfmpegRenderer(async () => input.transcript), async () => input.recordingPath, join(input.workDir, "blobs"));
  const plan = buildPlan(cir, await rendererVersions());
  const t0 = performance.now();
  const run = await engine.run(plan);
  await log("render", true, { executed: run.executed.length, cached: run.cached.length, ms: Math.round(performance.now() - t0) });

  // 2. Media QC on every output (and every slide); results are stored and enforced at dispatch.
  const qc = await qcRun(cir, plan, run, (k) => engine.blobPath(k));
  const outputs: Record<string, EpisodeOutput> = {};
  for (const [id, { key, report, slides }] of Object.entries(qc)) {
    await storeQc(db, key, report);
    for (const s of slides ?? []) await storeQc(db, s.key, s.report);
    const kind = slides ? "carousel" : cir.renderProfiles.find((p) => `composition:${p.id}` === id)!.role ?? "post";
    const mediaKeys = slides ? slides.map((s) => s.key) : [key];
    outputs[id] = {
      id, kind, key, passed: report.passed, mediaKeys,
      files: mediaKeys.map((k) => ({ key: k, path: engine.blobPath(k), contentType: slides ? "image/png" as const : "video/mp4" as const })),
    };
    await db.query(
      `INSERT INTO episode_outputs (content_id, content_version, output_id, kind, artifact_key, media_keys, qc_version, qc_passed)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (content_id, content_version, output_id) DO UPDATE
         SET kind = EXCLUDED.kind, artifact_key = EXCLUDED.artifact_key, media_keys = EXCLUDED.media_keys,
             qc_version = EXCLUDED.qc_version, qc_passed = EXCLUDED.qc_passed, updated_at = now()`,
      [cir.contentId, cir.version, id, kind, key, mediaKeys, report.qcVersion, report.passed],
    );
    await log("qc", report.passed, { output: id, kind, key, findings: report.findings.map((f) => `${f.severity}:${f.check}`) });
  }

  if (hooks.afterQc) await hooks.afterQc(outputs);

  // 3. Provenance: claims for this version and rights over the recording.
  // Idempotent: a re-run of the same version neither duplicates claims nor stacks grants.
  const known = new Set((await db.query<{ text: string }>(
    "SELECT text FROM claims WHERE content_id = $1 AND content_version = $2", [cir.contentId, cir.version])).rows.map((r) => r.text));
  for (const c of input.claims) if (!known.has(c.text)) await addClaim(db, { ...c, contentId: cir.contentId, contentVersion: cir.version });
  const granted = (await db.query("SELECT 1 FROM rights_grants WHERE subject_key = $1 AND revoked_at IS NULL", [sha])).rowCount! > 0;
  if (input.recordingRights && !granted) {
    await grantRights(db, { subjectKey: sha, ...input.recordingRights, validFrom: new Date(Date.now() - 3600_000) });
  }
  // Scenes and slides cite evidence by id; a citation of evidence that is gone stops approval.
  const citations = await citedEvidenceIssues(db, cir);
  await log("provenance", citations.length === 0, {
    claims: input.claims.length, recordingRights: input.recordingRights ? "granted" : "none", ...(citations.length && { citations }),
  });

  // 4. Intents: one per deliverable, approved against the exact payload, then queued.
  const ids: Record<string, string> = {};
  const label = (d: Deliverable) => `${d.accountId}/${d.purpose}`;
  for (const d of input.deliverables) {
    const out = outputs[d.output]!;
    const now = Date.now();
    const payload: Record<string, unknown> = {
      text: d.caption, media: out.mediaKeys.map((k) => `sha256:${k}`), output: d.output, format: out.kind,
      contentVersion: cir.version, disclosure: "ai-assisted",
      ...(out.kind === "carousel" && { carousel: `sha256:${out.key}` }),
    };
    const { intent } = await upsertIntent(db, {
      accountId: d.accountId, contentId: cir.contentId, purpose: d.purpose, payload,
      windowStart: new Date(now - 60_000), windowEnd: new Date(now + 24 * 3600_000),
    });
    ids[label(d)] = intent.id;
    // A stable intent already approved, queued or published is left alone: no second send.
    if (intent.status !== "draft" || citations.length) continue;
    await approve(db, intent.id, intent.payload_hash, input.approver);
    await enqueue(db, intent.id);
  }
  await log("approval", citations.length === 0, {
    intents: Object.keys(ids).length, approver: input.approver, ...(citations.length && { withheld: "cited evidence is missing or retracted" }),
  });

  // 5. Dispatch through every production guard.
  const dispatcher = new Dispatcher(db, adapter, { workerId: "pipeline", guards: [provenanceGuard, qcGuard] });
  const outcomes: EpisodeReport["outcomes"] = {};
  for (const o of await dispatcher.drain()) {
    if (!("intentId" in o)) continue;
    const target = Object.keys(ids).find((a) => ids[a] === o.intentId);
    if (target) outcomes[target] = { ...o, finalStatus: (await getIntent(db, o.intentId)).status };
  }
  const final: Record<string, string> = {};
  for (const [a, id] of Object.entries(ids)) final[a] = (await getIntent(db, id)).status;
  await log("dispatch", Object.values(final).every((st) => st === "confirmed"), final);
  return { contentId: cir.contentId, stages, outputs, outcomes };
}
