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

export interface EpisodeInput {
  cir: ContentIR;
  recordingPath: string;
  transcript: TranscriptSegment[];
  /** Claims made by this content version (factual ones need evidence already recorded). */
  claims: Omit<ClaimInput, "contentId" | "contentVersion">[];
  /** Rights over the recording; omit to leave it ungranted (the episode must then be blocked). */
  recordingRights?: { holder: string; license: string; platforms?: string[]; commercial: boolean } | undefined;
  /** account id -> render profile it publishes. */
  targets: Record<string, string>;
  caption: string;
  approver: string;
  workDir: string;
}

export interface StageResult { stage: string; ok: boolean; detail: Record<string, unknown> }
export interface Composition { key: string; path: string; passed: boolean }
export interface EpisodeReport {
  contentId: string;
  stages: StageResult[];
  compositions: Record<string, Composition>;
  outcomes: Record<string, DispatchOutcome & { finalStatus: string }>;
}
export interface EpisodeHooks {
  /** Runs after QC and before anything is queued, e.g. to persist the media durably. */
  afterQc?: (compositions: Record<string, Composition>) => Promise<void>;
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

  // 1. Render: only what changed since the last run is produced.
  const v = await FfmpegRenderer.version();
  const versions: RendererVersions = { transcript: "provided-1", captions: "srt-1", scene: v, composition: v };
  const engine = new ProductionEngine(new PgArtifactStore(db), new FfmpegRenderer(async () => input.transcript), async () => input.recordingPath, join(input.workDir, "blobs"));
  const plan = buildPlan(cir, versions);
  const t0 = performance.now();
  const run = await engine.run(plan);
  await log("render", true, { executed: run.executed.length, cached: run.cached.length, ms: Math.round(performance.now() - t0) });

  // 2. Media QC on every composition; results are stored and enforced at dispatch.
  const qc = await qcRun(cir, plan, run, (k) => engine.blobPath(k));
  const compositions: Record<string, Composition> = {};
  for (const [id, { key, report }] of Object.entries(qc)) {
    compositions[id] = { key, path: engine.blobPath(key), passed: report.passed };
    await storeQc(db, key, report);
    await log("qc", report.passed, { composition: id, key, findings: report.findings.map((f) => `${f.severity}:${f.check}`) });
  }

  if (hooks.afterQc) await hooks.afterQc(compositions);

  // 3. Provenance: claims for this version and rights over the recording.
  // Idempotent: a re-run of the same version neither duplicates claims nor stacks grants.
  const known = new Set((await db.query<{ text: string }>(
    "SELECT text FROM claims WHERE content_id = $1 AND content_version = $2", [cir.contentId, cir.version])).rows.map((r) => r.text));
  for (const c of input.claims) if (!known.has(c.text)) await addClaim(db, { ...c, contentId: cir.contentId, contentVersion: cir.version });
  const granted = (await db.query("SELECT 1 FROM rights_grants WHERE subject_key = $1 AND revoked_at IS NULL", [sha])).rowCount! > 0;
  if (input.recordingRights && !granted) {
    await grantRights(db, { subjectKey: sha, ...input.recordingRights, validFrom: new Date(Date.now() - 3600_000) });
  }
  await log("provenance", true, { claims: input.claims.length, recordingRights: input.recordingRights ? "granted" : "none" });

  // 4. Intents: one per target account, approved against the exact payload, then queued.
  const ids: Record<string, string> = {};
  for (const [accountId, profileId] of Object.entries(input.targets)) {
    const composition = qc[`composition:${profileId}`];
    if (!composition) throw new Error(`no composition for profile ${profileId}`);
    const now = Date.now();
    const { intent } = await upsertIntent(db, {
      accountId, contentId: cir.contentId, purpose: "organic",
      payload: { text: input.caption, media: [`sha256:${composition.key}`], contentVersion: cir.version, disclosure: "ai-assisted" },
      windowStart: new Date(now - 60_000), windowEnd: new Date(now + 24 * 3600_000),
    });
    ids[accountId] = intent.id;
    // A stable intent already approved, queued or published is left alone: no second send.
    if (intent.status !== "draft") continue;
    await approve(db, intent.id, intent.payload_hash, input.approver);
    await enqueue(db, intent.id);
  }
  await log("approval", true, { intents: Object.keys(ids).length, approver: input.approver });

  // 5. Dispatch through every production guard.
  const dispatcher = new Dispatcher(db, adapter, { workerId: "pipeline", guards: [provenanceGuard, qcGuard] });
  const outcomes: EpisodeReport["outcomes"] = {};
  for (const o of await dispatcher.drain()) {
    if (!("intentId" in o)) continue;
    const account = Object.keys(ids).find((a) => ids[a] === o.intentId);
    if (account) outcomes[account] = { ...o, finalStatus: (await getIntent(db, o.intentId)).status };
  }
  const final: Record<string, string> = {};
  for (const [a, id] of Object.entries(ids)) final[a] = (await getIntent(db, id)).status;
  await log("dispatch", Object.values(final).every((st) => st === "confirmed"), final);
  return { contentId: cir.contentId, stages, compositions, outcomes };
}
