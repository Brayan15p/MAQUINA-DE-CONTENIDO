import { canonicalJson, sha256 } from "../lib/hash.js";
import { recordEvent, withTx, type Db, type Tx } from "../lib/db.js";

/** What the platform will receive: text, media references, disclosures. */
export type PublicationPayload = Record<string, unknown>;

export interface IntentSpec {
  accountId: string;
  contentId: string;
  purpose: string;
  payload: PublicationPayload;
  windowStart: Date;
  windowEnd: Date;
}

export interface Intent {
  id: string;
  account_id: string;
  content_id: string;
  purpose: string;
  payload: PublicationPayload;
  payload_hash: string;
  window_start: Date;
  window_end: Date;
  status: string;
  revision: number;
  external_id: string | null;
}

export class PolicyError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = "PolicyError";
  }
}

/**
 * The approval fingerprint covers everything a human signs off on:
 * account, content identity, exact payload and the publication window.
 * Changing any of them yields a different hash and voids prior approvals.
 */
export function approvalHash(spec: IntentSpec): string {
  return sha256(
    canonicalJson({
      account_id: spec.accountId,
      content_id: spec.contentId,
      purpose: spec.purpose,
      payload: spec.payload,
      window_start: spec.windowStart.toISOString(),
      window_end: spec.windowEnd.toISOString(),
    }),
  );
}

/** Statuses from which a payload may still change (nothing sent yet). */
const EDITABLE = new Set(["draft", "approved", "queued", "failed"]);

/**
 * Create the intent, or return the existing one for the same
 * (account, content, purpose). Safe under concurrent callers: exactly one row.
 */
export async function upsertIntent(db: Db, spec: IntentSpec): Promise<{ intent: Intent; created: boolean }> {
  return withTx(db, async (tx) => {
    const hash = approvalHash(spec);
    const inserted = await tx.query<Intent>(
      `INSERT INTO publication_intents
         (account_id, content_id, purpose, payload, payload_hash, window_start, window_end)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT ON CONSTRAINT intent_identity DO NOTHING
       RETURNING *`,
      [spec.accountId, spec.contentId, spec.purpose, spec.payload, hash, spec.windowStart, spec.windowEnd],
    );
    if (inserted.rows[0]) {
      await recordEvent(tx, inserted.rows[0].id, "intent.created", { payload_hash: hash });
      return { intent: inserted.rows[0], created: true };
    }
    const existing = await tx.query<Intent>(
      "SELECT * FROM publication_intents WHERE account_id = $1 AND content_id = $2 AND purpose = $3",
      [spec.accountId, spec.contentId, spec.purpose],
    );
    return { intent: existing.rows[0]!, created: false };
  });
}

async function lockIntent(tx: Tx, intentId: string): Promise<Intent> {
  const r = await tx.query<Intent>("SELECT * FROM publication_intents WHERE id = $1 FOR UPDATE", [intentId]);
  if (!r.rows[0]) throw new PolicyError("not_found", `intent ${intentId} not found`);
  return r.rows[0];
}

function specOf(intent: Intent): IntentSpec {
  return {
    accountId: intent.account_id,
    contentId: intent.content_id,
    purpose: intent.purpose,
    payload: intent.payload,
    windowStart: intent.window_start,
    windowEnd: intent.window_end,
  };
}

/**
 * Edit payload and/or reschedule. Updates the same intent (no duplicate), bumps
 * the revision, drops it back to draft and withdraws any queued outbox entry.
 * Refused once a side effect may have happened (submitting/unknown/confirmed).
 */
export async function reviseIntent(
  db: Db,
  intentId: string,
  change: { payload?: PublicationPayload; windowStart?: Date; windowEnd?: Date },
): Promise<Intent> {
  return withTx(db, async (tx) => {
    const current = await lockIntent(tx, intentId);
    if (!EDITABLE.has(current.status)) {
      throw new PolicyError(
        "not_editable",
        `intent is ${current.status}; a possibly-sent publication cannot be edited, reconcile or create a correction instead`,
      );
    }
    const next: IntentSpec = {
      ...specOf(current),
      ...(change.payload !== undefined && { payload: change.payload }),
      ...(change.windowStart !== undefined && { windowStart: change.windowStart }),
      ...(change.windowEnd !== undefined && { windowEnd: change.windowEnd }),
    };
    const hash = approvalHash(next);
    if (hash === current.payload_hash) return current;

    await tx.query(
      "UPDATE outbox SET status = 'cancelled', last_error = 'revised' WHERE intent_id = $1 AND status IN ('pending', 'leased')",
      [intentId],
    );
    const updated = await tx.query<Intent>(
      `UPDATE publication_intents
          SET payload = $2, payload_hash = $3, window_start = $4, window_end = $5,
              status = 'draft', revision = revision + 1, updated_at = now()
        WHERE id = $1 RETURNING *`,
      [intentId, next.payload, hash, next.windowStart, next.windowEnd],
    );
    await recordEvent(tx, intentId, "intent.revised", { from: current.payload_hash, to: hash });
    return updated.rows[0]!;
  });
}

/** Approve exactly the payload hash the reviewer saw. Stale hashes are rejected. */
export async function approve(db: Db, intentId: string, seenHash: string, approvedBy: string): Promise<void> {
  await withTx(db, async (tx) => {
    const intent = await lockIntent(tx, intentId);
    if (intent.payload_hash !== seenHash) {
      throw new PolicyError("stale_approval", "payload changed since the reviewer saw it");
    }
    if (intent.status !== "draft" && intent.status !== "approved") {
      throw new PolicyError("not_approvable", `intent is ${intent.status}`);
    }
    await tx.query("INSERT INTO approvals (intent_id, payload_hash, approved_by) VALUES ($1, $2, $3)", [
      intentId,
      seenHash,
      approvedBy,
    ]);
    await tx.query("UPDATE publication_intents SET status = 'approved', updated_at = now() WHERE id = $1", [intentId]);
    await recordEvent(tx, intentId, "intent.approved", { payload_hash: seenHash, by: approvedBy });
  });
}

export async function hasValidApproval(tx: Tx | Db, intentId: string, payloadHash: string): Promise<boolean> {
  const r = await tx.query(
    "SELECT 1 FROM approvals WHERE intent_id = $1 AND payload_hash = $2 AND revoked_at IS NULL LIMIT 1",
    [intentId, payloadHash],
  );
  return (r.rowCount ?? 0) > 0;
}

/** Put an approved intent in the outbox (transactional outbox pattern). */
export async function enqueue(db: Db, intentId: string): Promise<void> {
  await withTx(db, async (tx) => {
    const intent = await lockIntent(tx, intentId);
    if (intent.status !== "approved") throw new PolicyError("not_approved", `intent is ${intent.status}`);
    if (!(await hasValidApproval(tx, intentId, intent.payload_hash))) {
      throw new PolicyError("not_approved", "no approval matches the current payload");
    }
    await tx.query("INSERT INTO outbox (intent_id, payload_hash) VALUES ($1, $2)", [intentId, intent.payload_hash]);
    await tx.query("UPDATE publication_intents SET status = 'queued', updated_at = now() WHERE id = $1", [intentId]);
    await recordEvent(tx, intentId, "intent.queued", { payload_hash: intent.payload_hash });
  });
}

export async function getIntent(db: Db, intentId: string): Promise<Intent> {
  const r = await db.query<Intent>("SELECT * FROM publication_intents WHERE id = $1", [intentId]);
  if (!r.rows[0]) throw new PolicyError("not_found", `intent ${intentId} not found`);
  return r.rows[0];
}
