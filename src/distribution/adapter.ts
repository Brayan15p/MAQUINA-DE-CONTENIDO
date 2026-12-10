/**
 * A platform adapter is the only code allowed to cause an external side effect.
 * It must classify every outcome honestly; when it cannot know whether the
 * platform accepted the post, it MUST answer "ambiguous", never "retryable".
 */
export interface PublishRequest {
  /** Stable intent id. Adapters pass it to the platform as an idempotency key where supported. */
  idempotencyKey: string;
  accountId: string;
  payload: Record<string, unknown>;
}

export type PublishResult =
  | { kind: "confirmed"; externalId: string }
  /** Known NOT accepted (e.g. 429 or 5xx returned before acceptance). Safe to retry. */
  | { kind: "retryable"; error: string }
  /** Known not accepted and retrying will not help (e.g. 400, revoked token). */
  | { kind: "permanent"; error: string }
  /** May or may not have been accepted (timeout after send, dropped connection). */
  | { kind: "ambiguous"; error: string };

export type LookupResult = { kind: "found"; externalId: string } | { kind: "not_found" } | { kind: "unavailable" };

export interface PlatformAdapter {
  readonly name: string;
  publish(req: PublishRequest): Promise<PublishResult>;
  /** Find a post previously submitted with this idempotency key, for reconciliation. */
  lookup(idempotencyKey: string, accountId: string): Promise<LookupResult>;
}

/**
 * Default adapter. Never contacts a network; records what would have been sent.
 * Real adapters are opt-in per account (see docs/adr/0002-publication-intent.md).
 */
export class DryRunAdapter implements PlatformAdapter {
  readonly name = "dry-run";
  readonly sent = new Map<string, PublishRequest>();

  async publish(req: PublishRequest): Promise<PublishResult> {
    this.sent.set(req.idempotencyKey, req);
    return { kind: "confirmed", externalId: `dry-run:${req.idempotencyKey}` };
  }

  async lookup(idempotencyKey: string): Promise<LookupResult> {
    return this.sent.has(idempotencyKey)
      ? { kind: "found", externalId: `dry-run:${idempotencyKey}` }
      : { kind: "not_found" };
  }
}
