import { recordEvent, withTx, type Db, type Tx } from "../lib/db.js";
import type { PlatformAdapter, PublishResult } from "../distribution/adapter.js";
import { GLOBAL, isHalted } from "./killswitch.js";
import { hasValidApproval, PolicyError, type Intent } from "./intents.js";

export interface DispatcherOptions {
  workerId: string;
  leaseSeconds?: number;
  maxAttempts?: number;
  /** Base backoff for known-transient errors; doubled per attempt, with full jitter. */
  backoffBaseMs?: number;
  /** Injected for tests: called between commit of "submitting" and the platform call. */
  beforeSend?: () => Promise<void>;
  /**
   * Extra release conditions checked inside the claim transaction, after approval and
   * before anything is sent (e.g. provenanceGuard). A non-null reason blocks the intent
   * and returns it to draft, so it needs a fresh approval once fixed.
   */
  guards?: DispatchGuard[];
}

export type DispatchGuard = (tx: Tx, intent: Intent) => Promise<string | null>;

export type DispatchOutcome =
  | { status: "idle" }
  | { status: "halted" }
  | { status: "blocked"; intentId: string; reason: string }
  | { status: "quarantined"; intentId: string; reason: string }
  | { status: "confirmed"; intentId: string; externalId: string }
  | { status: "retry_scheduled"; intentId: string; error: string }
  | { status: "failed"; intentId: string; error: string }
  | { status: "stale"; intentId: string };

interface OutboxRow {
  id: string;
  intent_id: string;
  payload_hash: string;
  status: "pending" | "leased";
  fence: string;
  attempts: number;
}

interface Claim {
  outbox: OutboxRow;
  intent: Intent;
  fence: string;
  attempts: number;
}

/**
 * Pulls one ready outbox entry and drives it to a terminal or waiting state.
 *
 * Invariants (each covered by test/dispatcher.test.ts):
 *  - The kill switch, approval hash and window are re-checked at dispatch time.
 *  - The intent is marked `submitting` and committed BEFORE the platform call,
 *    so a crash mid-call is detectable.
 *  - An expired lease on a `submitting` intent is never re-sent: it is quarantined.
 *  - Ambiguous outcomes are quarantined, never retried automatically.
 *  - Results are written only if the worker still holds the fence token.
 */
export class Dispatcher {
  private readonly leaseSeconds: number;
  private readonly maxAttempts: number;
  private readonly backoffBaseMs: number;

  constructor(
    private readonly db: Db,
    private readonly adapter: PlatformAdapter,
    private readonly opts: DispatcherOptions,
  ) {
    this.leaseSeconds = opts.leaseSeconds ?? 120;
    this.maxAttempts = opts.maxAttempts ?? 5;
    this.backoffBaseMs = opts.backoffBaseMs ?? 30_000;
  }

  async dispatchOne(): Promise<DispatchOutcome> {
    const claimed = await withTx(this.db, (tx) => this.claim(tx));
    if ("status" in claimed) return claimed;

    let result: PublishResult;
    try {
      await this.opts.beforeSend?.();
      result = await this.adapter.publish({
        idempotencyKey: claimed.intent.id,
        accountId: claimed.intent.account_id,
        payload: claimed.intent.payload,
      });
    } catch (err) {
      // An adapter that throws has not told us whether the platform accepted the post.
      result = { kind: "ambiguous", error: `adapter threw: ${(err as Error).message}` };
    }
    return withTx(this.db, (tx) => this.finalize(tx, claimed, result));
  }

  /** Drain until idle or halted. Returns every outcome, for reporting. */
  async drain(limit = 10_000): Promise<DispatchOutcome[]> {
    const outcomes: DispatchOutcome[] = [];
    for (let i = 0; i < limit; i++) {
      const o = await this.dispatchOne();
      if (o.status === "idle" || o.status === "halted") break;
      outcomes.push(o);
    }
    return outcomes;
  }

  private async claim(tx: Tx): Promise<Claim | DispatchOutcome> {
    if (await isHalted(tx, GLOBAL)) return { status: "halted" };

    // Halted or disabled accounts are skipped, not consumed, so they do not
    // block other accounts' work at the head of the queue.
    const r = await tx.query<OutboxRow>(
      `SELECT o.id, o.intent_id, o.payload_hash, o.status, o.fence, o.attempts
         FROM outbox o
         JOIN publication_intents i ON i.id = o.intent_id
         JOIN accounts a ON a.id = i.account_id
         LEFT JOIN control_flags f ON f.name = 'account:' || a.id
        WHERE ((o.status = 'pending' AND o.available_at <= now())
               OR (o.status = 'leased' AND o.lease_until < now()))
          AND a.enabled AND NOT COALESCE(f.halted, false)
        ORDER BY o.available_at, o.id
        LIMIT 1
        FOR UPDATE OF o SKIP LOCKED`,
    );
    const row = r.rows[0];
    if (!row) return { status: "idle" };

    const intent = (
      await tx.query<Intent>("SELECT * FROM publication_intents WHERE id = $1 FOR UPDATE", [row.intent_id])
    ).rows[0]!;

    if (row.status === "leased") {
      // The previous holder committed `submitting` and then vanished. The post
      // may be live. Do not resend; quarantine for reconciliation.
      return this.quarantine(tx, row, intent, "lease expired during submission");
    }

    const block = async (reason: string, outboxStatus: "dead" | "cancelled", intentStatus: string) => {
      await tx.query("UPDATE outbox SET status = $2, last_error = $3 WHERE id = $1", [row.id, outboxStatus, reason]);
      await tx.query("UPDATE publication_intents SET status = $2, updated_at = now() WHERE id = $1", [
        intent.id,
        intentStatus,
      ]);
      await recordEvent(tx, intent.id, "dispatch.blocked", { reason });
      return { status: "blocked", intentId: intent.id, reason } as const;
    };

    if (intent.status !== "queued") return block(`intent is ${intent.status}`, "cancelled", intent.status);
    if (intent.payload_hash !== row.payload_hash || !(await hasValidApproval(tx, intent.id, intent.payload_hash))) {
      return block("approval does not match payload", "dead", "draft");
    }
    for (const guard of this.opts.guards ?? []) {
      const reason = await guard(tx, intent);
      if (reason) return block(reason, "cancelled", "draft");
    }
    const now = (await tx.query<{ now: Date }>("SELECT now()")).rows[0]!.now;
    if (now >= intent.window_end) return block("publication window expired", "cancelled", "failed");

    const leased = await tx.query<{ fence: string; attempts: number }>(
      `UPDATE outbox
          SET status = 'leased', lease_owner = $2, lease_until = now() + make_interval(secs => $3),
              fence = fence + 1, attempts = attempts + 1
        WHERE id = $1 RETURNING fence, attempts`,
      [row.id, this.opts.workerId, this.leaseSeconds],
    );
    await tx.query("UPDATE publication_intents SET status = 'submitting', updated_at = now() WHERE id = $1", [
      intent.id,
    ]);
    const { fence, attempts } = leased.rows[0]!;
    await recordEvent(tx, intent.id, "dispatch.submitting", {
      worker: this.opts.workerId,
      fence,
      attempt: attempts,
      adapter: this.adapter.name,
    });
    return { outbox: row, intent, fence, attempts };
  }

  private async quarantine(tx: Tx, row: OutboxRow, intent: Intent, reason: string): Promise<DispatchOutcome> {
    await tx.query("UPDATE outbox SET status = 'quarantined', last_error = $2 WHERE id = $1", [row.id, reason]);
    await tx.query("UPDATE publication_intents SET status = 'unknown', updated_at = now() WHERE id = $1", [intent.id]);
    await recordEvent(tx, intent.id, "dispatch.quarantined", { reason });
    return { status: "quarantined", intentId: intent.id, reason };
  }

  private async finalize(tx: Tx, c: Claim, result: PublishResult): Promise<DispatchOutcome> {
    const held = await tx.query<OutboxRow>(
      "SELECT * FROM outbox WHERE id = $1 AND fence = $2 AND status = 'leased' FOR UPDATE",
      [c.outbox.id, c.fence],
    );
    if (!held.rows[0]) {
      // Someone else took over (lease expired). Keep the evidence, change nothing.
      await recordEvent(tx, c.intent.id, "dispatch.stale_result", { fence: c.fence, result });
      return { status: "stale", intentId: c.intent.id };
    }
    const id = c.intent.id;

    switch (result.kind) {
      case "confirmed":
        await tx.query("UPDATE outbox SET status = 'done', lease_until = NULL WHERE id = $1", [c.outbox.id]);
        await tx.query(
          "UPDATE publication_intents SET status = 'confirmed', external_id = $2, updated_at = now() WHERE id = $1",
          [id, result.externalId],
        );
        await recordEvent(tx, id, "dispatch.confirmed", { external_id: result.externalId });
        return { status: "confirmed", intentId: id, externalId: result.externalId };

      case "ambiguous":
        return this.quarantine(tx, held.rows[0], c.intent, result.error);

      case "retryable":
        if (c.attempts < this.maxAttempts) {
          const delayMs = Math.floor(Math.random() * this.backoffBaseMs * 2 ** (c.attempts - 1));
          await tx.query(
            `UPDATE outbox SET status = 'pending', lease_until = NULL, last_error = $2,
                    available_at = now() + make_interval(secs => $3) WHERE id = $1`,
            [c.outbox.id, result.error, delayMs / 1000],
          );
          await tx.query("UPDATE publication_intents SET status = 'queued', updated_at = now() WHERE id = $1", [id]);
          await recordEvent(tx, id, "dispatch.retry_scheduled", { error: result.error, delay_ms: delayMs });
          return { status: "retry_scheduled", intentId: id, error: result.error };
        }
      // fall through: retry budget exhausted
      case "permanent":
        await tx.query("UPDATE outbox SET status = 'dead', lease_until = NULL, last_error = $2 WHERE id = $1", [
          c.outbox.id,
          result.error,
        ]);
        await tx.query("UPDATE publication_intents SET status = 'failed', updated_at = now() WHERE id = $1", [id]);
        await recordEvent(tx, id, "dispatch.failed", { error: result.error, attempts: c.attempts });
        return { status: "failed", intentId: id, error: result.error };
    }
  }
}

/**
 * Resolve an `unknown` intent by asking the platform. If the platform cannot
 * find the post, the intent stays `unknown`: re-sending is an operator decision.
 */
export async function reconcile(
  db: Db,
  adapter: PlatformAdapter,
  intentId: string,
): Promise<"confirmed" | "not_found" | "unavailable"> {
  const intent = (await db.query<Intent>("SELECT * FROM publication_intents WHERE id = $1", [intentId])).rows[0];
  if (!intent) throw new PolicyError("not_found", `intent ${intentId} not found`);
  if (intent.status !== "unknown") throw new PolicyError("not_unknown", `intent is ${intent.status}`);

  const found = await adapter.lookup(intent.id, intent.account_id);
  return withTx(db, async (tx) => {
    const locked = (await tx.query<Intent>("SELECT * FROM publication_intents WHERE id = $1 FOR UPDATE", [intentId]))
      .rows[0]!;
    if (locked.status !== "unknown") throw new PolicyError("not_unknown", `intent is ${locked.status}`);
    if (found.kind === "found") {
      await tx.query(
        "UPDATE publication_intents SET status = 'confirmed', external_id = $2, updated_at = now() WHERE id = $1",
        [intentId, found.externalId],
      );
      await tx.query("UPDATE outbox SET status = 'done' WHERE intent_id = $1 AND status = 'quarantined'", [intentId]);
      await recordEvent(tx, intentId, "reconcile.confirmed", { external_id: found.externalId });
      return "confirmed";
    }
    await recordEvent(tx, intentId, `reconcile.${found.kind}`);
    return found.kind;
  });
}

/**
 * Explicit human decision to send an `unknown` intent again, after reconciliation
 * found nothing. The original approval must still match the payload.
 */
export async function operatorResubmit(db: Db, intentId: string, operator: string, note: string): Promise<void> {
  await withTx(db, async (tx) => {
    const intent = (await tx.query<Intent>("SELECT * FROM publication_intents WHERE id = $1 FOR UPDATE", [intentId]))
      .rows[0];
    if (!intent) throw new PolicyError("not_found", `intent ${intentId} not found`);
    if (intent.status !== "unknown") throw new PolicyError("not_unknown", `intent is ${intent.status}`);
    const lastReconcile = await tx.query<{ type: string }>(
      "SELECT type FROM events WHERE intent_id = $1 AND type LIKE 'reconcile.%' ORDER BY id DESC LIMIT 1",
      [intentId],
    );
    if (lastReconcile.rows[0]?.type !== "reconcile.not_found") {
      throw new PolicyError("reconcile_first", "reconcile must report not_found before an operator can resubmit");
    }
    if (!(await hasValidApproval(tx, intentId, intent.payload_hash))) {
      throw new PolicyError("not_approved", "no approval matches the current payload");
    }
    await tx.query("UPDATE outbox SET status = 'cancelled' WHERE intent_id = $1 AND status = 'quarantined'", [intentId]);
    await tx.query("INSERT INTO outbox (intent_id, payload_hash) VALUES ($1, $2)", [intentId, intent.payload_hash]);
    await tx.query("UPDATE publication_intents SET status = 'queued', updated_at = now() WHERE id = $1", [intentId]);
    await recordEvent(tx, intentId, "operator.resubmit", { operator, note });
  });
}
