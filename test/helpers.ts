import { createPool, type Db } from "../src/lib/db.js";
import { migrate } from "../src/lib/migrate.js";
import type { IntentSpec } from "../src/control-plane/intents.js";
import type { LookupResult, PlatformAdapter, PublishRequest, PublishResult } from "../src/distribution/adapter.js";

export const TEST_DB_URL = process.env.DATABASE_URL ?? "postgres://postgres:postgres@localhost:5432/content_os_test";

/** Fresh schema for each test file. Refuses to run against anything but a *_test database. */
export async function freshDb(): Promise<Db> {
  if (!/_test(\?|$)/.test(new URL(TEST_DB_URL).pathname + new URL(TEST_DB_URL).search)) {
    throw new Error(`refusing to reset non-test database: ${TEST_DB_URL}`);
  }
  const db = createPool(TEST_DB_URL);
  await db.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await migrate(db);
  await db.query("INSERT INTO accounts (id, platform) VALUES ('acct-a', 'linkedin'), ('acct-b', 'youtube')");
  return db;
}

let seq = 0;
export function spec(overrides: Partial<IntentSpec> = {}): IntentSpec {
  const start = new Date(Date.now() - 60_000);
  return {
    accountId: "acct-a",
    contentId: `content-${++seq}`,
    purpose: "organic",
    payload: { text: "Comparamos tres arquitecturas de agentes.", media: ["sha256:abc"], disclosure: "ai-assisted" },
    windowStart: start,
    windowEnd: new Date(start.getTime() + 24 * 3600_000),
    ...overrides,
  };
}

/** Scriptable adapter: returns queued results in order, then confirms. Counts real sends per key. */
export class ScriptedAdapter implements PlatformAdapter {
  readonly name = "scripted";
  readonly sends = new Map<string, number>();
  readonly accepted = new Map<string, string>();
  private script: Array<PublishResult | "accept-then-timeout"> = [];

  queue(...results: Array<PublishResult | "accept-then-timeout">) {
    this.script.push(...results);
    return this;
  }

  async publish(req: PublishRequest): Promise<PublishResult> {
    this.sends.set(req.idempotencyKey, (this.sends.get(req.idempotencyKey) ?? 0) + 1);
    const next = this.script.shift();
    if (next === "accept-then-timeout") {
      this.accepted.set(req.idempotencyKey, `ext-${req.idempotencyKey}`);
      return { kind: "ambiguous", error: "timeout after request was sent" };
    }
    if (next) return next;
    const externalId = `ext-${req.idempotencyKey}`;
    this.accepted.set(req.idempotencyKey, externalId);
    return { kind: "confirmed", externalId };
  }

  async lookup(key: string): Promise<LookupResult> {
    const id = this.accepted.get(key);
    return id ? { kind: "found", externalId: id } : { kind: "not_found" };
  }

  totalSends(): number {
    return [...this.sends.values()].reduce((a, b) => a + b, 0);
  }
}
