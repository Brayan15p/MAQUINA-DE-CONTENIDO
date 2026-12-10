import { recordEvent, withTx, type Db, type Tx } from "../lib/db.js";
import { PolicyError } from "../control-plane/intents.js";

export interface EvidenceInput {
  id: string;
  kind: "experiment" | "document" | "dataset" | "observation" | "interview";
  title: string;
  sourceUri?: string;
  sourceSha256?: string;
  capturedAt: Date;
  recordedBy: string;
}

export interface ClaimInput {
  contentId: string;
  contentVersion: number;
  text: string;
  kind: "factual" | "opinion" | "prediction";
  evidence: Array<{ evidenceId: string; locator: string }>;
}

export async function recordEvidence(db: Db, e: EvidenceInput): Promise<void> {
  await withTx(db, async (tx) => {
    await tx.query(
      `INSERT INTO evidence (id, kind, title, source_uri, source_sha256, captured_at, recorded_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [e.id, e.kind, e.title, e.sourceUri ?? null, e.sourceSha256 ?? null, e.capturedAt, e.recordedBy],
    );
    await recordEvent(tx, null, "evidence.recorded", { evidence_id: e.id, kind: e.kind });
  });
}

/**
 * Register a claim made by a content version. Factual claims need at least one
 * live (not retracted) piece of evidence with a locator; the claim is refused otherwise.
 */
export async function addClaim(db: Db, c: ClaimInput): Promise<string> {
  return withTx(db, async (tx) => {
    if (c.kind === "factual" && c.evidence.length === 0) {
      throw new PolicyError("unsupported_claim", `factual claim has no evidence: "${c.text}"`);
    }
    for (const ref of c.evidence) {
      if (!ref.locator.trim()) throw new PolicyError("missing_locator", `evidence ${ref.evidenceId} needs a locator`);
      const r = await tx.query(
        `SELECT e.id, x.evidence_id AS retracted FROM evidence e
           LEFT JOIN evidence_retractions x ON x.evidence_id = e.id WHERE e.id = $1`,
        [ref.evidenceId],
      );
      if (!r.rows[0]) throw new PolicyError("unknown_evidence", `evidence ${ref.evidenceId} does not exist`);
      if (r.rows[0].retracted) throw new PolicyError("retracted_evidence", `evidence ${ref.evidenceId} was retracted`);
    }
    const ins = await tx.query<{ id: string }>(
      "INSERT INTO claims (content_id, content_version, text, kind) VALUES ($1, $2, $3, $4) RETURNING id",
      [c.contentId, c.contentVersion, c.text, c.kind],
    );
    const id = ins.rows[0]!.id;
    for (const ref of c.evidence) {
      await tx.query("INSERT INTO claim_evidence (claim_id, evidence_id, locator) VALUES ($1, $2, $3)", [
        id,
        ref.evidenceId,
        ref.locator,
      ]);
    }
    return id;
  });
}

export interface ClaimIssue {
  claimId: string;
  text: string;
  problem: "unsupported" | "retracted_evidence";
  evidenceIds: string[];
}

/** Every factual claim of a content version that is not currently backed by live evidence. */
export async function claimIssues(tx: Tx | Db, contentId: string, contentVersion: number): Promise<ClaimIssue[]> {
  const r = await tx.query<{ id: string; text: string; live: string[]; retracted: string[] }>(
    `SELECT c.id, c.text,
            COALESCE(array_agg(ce.evidence_id) FILTER (WHERE ce.evidence_id IS NOT NULL AND x.evidence_id IS NULL), '{}') AS live,
            COALESCE(array_agg(ce.evidence_id) FILTER (WHERE x.evidence_id IS NOT NULL), '{}') AS retracted
       FROM claims c
       LEFT JOIN claim_evidence ce ON ce.claim_id = c.id
       LEFT JOIN evidence_retractions x ON x.evidence_id = ce.evidence_id
      WHERE c.content_id = $1 AND c.content_version = $2 AND c.kind = 'factual'
      GROUP BY c.id, c.text
     HAVING count(ce.evidence_id) FILTER (WHERE x.evidence_id IS NULL) = 0
      ORDER BY c.id`,
    [contentId, contentVersion],
  );
  return r.rows.map((row) => ({
    claimId: row.id,
    text: row.text,
    problem: row.retracted.length ? "retracted_evidence" : "unsupported",
    evidenceIds: row.retracted,
  }));
}

export interface ImpactReport {
  /** Intents pulled back to draft before sending. */
  withdrawn: string[];
  /** Already published: a correction or takedown is required. */
  correctionRequired: string[];
  /** Outcome unknown or in flight: a human must check. */
  reviewRequired: string[];
}

/**
 * Apply the consequences of a provenance problem to every affected intent, in one transaction:
 * not-yet-sent intents go back to draft (their approval no longer holds), published ones are
 * flagged for correction, in-flight ones for review. Each decision is an event.
 */
export async function applyImpact(tx: Tx, intentIds: string[], cause: Record<string, unknown>): Promise<ImpactReport> {
  const report: ImpactReport = { withdrawn: [], correctionRequired: [], reviewRequired: [] };
  if (!intentIds.length) return report;
  const rows = await tx.query<{ id: string; status: string }>(
    "SELECT id, status FROM publication_intents WHERE id = ANY($1) ORDER BY id FOR UPDATE",
    [intentIds],
  );
  for (const { id, status } of rows.rows) {
    if (["draft", "approved", "queued"].includes(status)) {
      await tx.query("UPDATE outbox SET status = 'cancelled', last_error = 'provenance' WHERE intent_id = $1 AND status = 'pending'", [id]);
      await tx.query("UPDATE publication_intents SET status = 'draft', updated_at = now() WHERE id = $1", [id]);
      await recordEvent(tx, id, "provenance.withdrawn", cause);
      report.withdrawn.push(id);
    } else if (status === "confirmed") {
      await recordEvent(tx, id, "provenance.correction_required", cause);
      report.correctionRequired.push(id);
    } else if (status === "submitting" || status === "unknown") {
      await recordEvent(tx, id, "provenance.review_required", cause);
      report.reviewRequired.push(id);
    }
  }
  return report;
}

/** Retract evidence and propagate: every intent of a content version with a claim that loses its last support. */
export async function retractEvidence(db: Db, evidenceId: string, reason: string, by: string): Promise<ImpactReport> {
  return withTx(db, async (tx) => {
    await tx.query("INSERT INTO evidence_retractions (evidence_id, reason, retracted_by) VALUES ($1, $2, $3)", [
      evidenceId,
      reason,
      by,
    ]);
    await recordEvent(tx, null, "evidence.retracted", { evidence_id: evidenceId, reason, by });
    const versions = await tx.query<{ content_id: string; content_version: number }>(
      `SELECT DISTINCT c.content_id, c.content_version FROM claims c
         JOIN claim_evidence ce ON ce.claim_id = c.id WHERE ce.evidence_id = $1`,
      [evidenceId],
    );
    const affected: string[] = [];
    for (const v of versions.rows) {
      if ((await claimIssues(tx, v.content_id, v.content_version)).length === 0) continue;
      const intents = await tx.query<{ id: string }>(
        `SELECT id FROM publication_intents WHERE content_id = $1 AND payload->>'contentVersion' = $2::text`,
        [v.content_id, v.content_version],
      );
      affected.push(...intents.rows.map((r) => r.id));
    }
    return applyImpact(tx, affected, { cause: "evidence_retracted", evidence_id: evidenceId, reason });
  });
}
