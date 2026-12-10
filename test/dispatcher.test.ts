import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import type { Db } from "../src/lib/db.js";
import { approve, enqueue, getIntent, upsertIntent, type IntentSpec } from "../src/control-plane/intents.js";
import { Dispatcher, operatorResubmit, reconcile } from "../src/control-plane/dispatcher.js";
import { accountFlag, GLOBAL, setHalt } from "../src/control-plane/killswitch.js";
import { freshDb, ScriptedAdapter, spec } from "./helpers.js";

let db: Db;
before(async () => (db = await freshDb()));
after(async () => db.end());
beforeEach(async () => {
  // Isolate tests: retire leftover work and clear switches.
  await db.query("UPDATE outbox SET status = 'cancelled' WHERE status IN ('pending','leased')");
  await db.query("UPDATE control_flags SET halted = false");
});

async function ready(s: IntentSpec = spec()) {
  const { intent } = await upsertIntent(db, s);
  await approve(db, intent.id, intent.payload_hash, "andres");
  await enqueue(db, intent.id);
  return intent.id;
}

const dispatcher = (adapter: ScriptedAdapter, extra = {}) =>
  new Dispatcher(db, adapter, { workerId: "w1", backoffBaseMs: 0, ...extra });

test("approved intent is published once and confirmed", async () => {
  const adapter = new ScriptedAdapter();
  const id = await ready();
  const out = await dispatcher(adapter).drain();
  assert.deepEqual(out.map((o) => o.status), ["confirmed"]);
  assert.equal((await getIntent(db, id)).external_id, `ext-${id}`);
  assert.equal(await dispatcher(adapter).dispatchOne().then((o) => o.status), "idle");
  assert.equal(adapter.sends.get(id), 1);
});

test("global kill switch stops dispatch without consuming work", async () => {
  const adapter = new ScriptedAdapter();
  const id = await ready();
  await setHalt(db, GLOBAL, true, "incident drill");
  assert.equal((await dispatcher(adapter).dispatchOne()).status, "halted");
  assert.equal(adapter.totalSends(), 0);
  await setHalt(db, GLOBAL, false, "drill over");
  assert.equal((await dispatcher(adapter).dispatchOne()).status, "confirmed");
  assert.equal(adapter.sends.get(id), 1);
});

test("an account halt skips that account but not others", async () => {
  const adapter = new ScriptedAdapter();
  const a = await ready(spec({ accountId: "acct-a" }));
  const b = await ready(spec({ accountId: "acct-b" }));
  await setHalt(db, accountFlag("acct-a"), true, "token revoked");
  const out = await dispatcher(adapter).drain();
  assert.deepEqual(out.map((o) => o.status), ["confirmed"]);
  assert.equal(adapter.sends.get(b), 1);
  assert.equal(adapter.sends.get(a), undefined);
  assert.equal((await getIntent(db, a)).status, "queued");
});

test("tampered outbox payload is blocked at dispatch", async () => {
  const adapter = new ScriptedAdapter();
  const id = await ready();
  // Simulate a write that bypassed the API: payload changed, hash not.
  await db.query("UPDATE publication_intents SET payload_hash = 'forged' WHERE id = $1", [id]);
  const o = await dispatcher(adapter).dispatchOne();
  assert.equal(o.status, "blocked");
  assert.equal(adapter.totalSends(), 0);
});

test("expired window cancels instead of publishing late", async () => {
  const adapter = new ScriptedAdapter();
  const id = await ready(spec({ windowStart: new Date(Date.now() - 7200_000), windowEnd: new Date(Date.now() + 300) }));
  // The approved window closes while queued. Wait on the database clock: that is the clock the dispatcher uses.
  const end = (await getIntent(db, id)).window_end.getTime();
  const dbNow = async () => (await db.query<{ t: Date }>("SELECT clock_timestamp() AS t")).rows[0]!.t.getTime();
  while ((await dbNow()) <= end) await new Promise((r) => setTimeout(r, 100));
  const o = await dispatcher(adapter).dispatchOne();
  assert.equal(o.status, "blocked");
  assert.match((o as { reason: string }).reason, /window expired/);
  assert.equal(adapter.totalSends(), 0);
});

test("known transient errors retry with backoff, then confirm", async () => {
  const adapter = new ScriptedAdapter().queue({ kind: "retryable", error: "429" }, { kind: "retryable", error: "503" });
  const id = await ready();
  const out = await dispatcher(adapter).drain();
  assert.deepEqual(out.map((o) => o.status), ["retry_scheduled", "retry_scheduled", "confirmed"]);
  assert.equal(adapter.sends.get(id), 3);
});

test("retry budget is finite", async () => {
  const adapter = new ScriptedAdapter().queue(...Array.from({ length: 5 }, () => ({ kind: "retryable" as const, error: "503" })));
  const id = await ready();
  const out = await dispatcher(adapter, { maxAttempts: 3 }).drain();
  assert.deepEqual(out.map((o) => o.status), ["retry_scheduled", "retry_scheduled", "failed"]);
  assert.equal((await getIntent(db, id)).status, "failed");
});

test("ambiguous outcome is quarantined, never auto-retried, and reconciled", async () => {
  const adapter = new ScriptedAdapter().queue("accept-then-timeout");
  const id = await ready();
  const out = await dispatcher(adapter).drain();
  assert.deepEqual(out.map((o) => o.status), ["quarantined"]);
  assert.equal((await getIntent(db, id)).status, "unknown");
  assert.equal(adapter.sends.get(id), 1, "not resent");
  assert.equal(await reconcile(db, adapter, id), "confirmed");
  const final = await getIntent(db, id);
  assert.equal(final.status, "confirmed");
  assert.equal(final.external_id, `ext-${id}`);
});

test("ambiguous and not found: only an explicit operator decision resends", async () => {
  const adapter = new ScriptedAdapter().queue({ kind: "ambiguous", error: "connection reset" });
  const id = await ready();
  await dispatcher(adapter).drain();
  await assert.rejects(operatorResubmit(db, id, "andres", "too early"), /reconcile must report not_found/);
  assert.equal(await reconcile(db, adapter, id), "not_found");
  assert.equal((await getIntent(db, id)).status, "unknown");
  await operatorResubmit(db, id, "andres", "verified absent on platform UI");
  const out = await dispatcher(adapter).drain();
  assert.deepEqual(out.map((o) => o.status), ["confirmed"]);
  assert.equal(adapter.sends.get(id), 2);
});

test("adapter that throws is treated as ambiguous", async () => {
  const adapter = new ScriptedAdapter();
  adapter.publish = async () => {
    throw new Error("socket hang up");
  };
  const id = await ready();
  const o = await dispatcher(adapter).dispatchOne();
  assert.equal(o.status, "quarantined");
  assert.equal((await getIntent(db, id)).status, "unknown");
});

test("worker crash after marking submitting: lease expiry quarantines, no resend", async () => {
  const adapter = new ScriptedAdapter();
  const id = await ready();
  // The worker commits `submitting`, then hangs forever inside the platform call (a dead process).
  const dying = dispatcher(adapter, { workerId: "dying", leaseSeconds: 0.2, beforeSend: () => new Promise<void>(() => {}) });
  void dying.dispatchOne();
  await new Promise((r) => setTimeout(r, 50));
  assert.equal((await getIntent(db, id)).status, "submitting");
  await new Promise((r) => setTimeout(r, 400));
  const o = await dispatcher(adapter).dispatchOne();
  assert.equal(o.status, "quarantined");
  assert.equal(adapter.totalSends(), 0, "the second worker did not resend");
});

test("stale worker cannot overwrite the result after losing its fence", async () => {
  const adapter = new ScriptedAdapter();
  const id = await ready();
  let release!: () => void;
  const slow = dispatcher(adapter, { leaseSeconds: 0.2, workerId: "slow", beforeSend: () => new Promise<void>((r) => (release = r)) });
  const pending = slow.dispatchOne();
  await new Promise((r) => setTimeout(r, 400));
  // Lease expired: a second worker quarantines the intent.
  assert.equal((await dispatcher(adapter, { workerId: "w2" }).dispatchOne()).status, "quarantined");
  release();
  assert.equal((await pending).status, "stale");
  assert.equal((await getIntent(db, id)).status, "unknown", "stale result did not flip state");
  const ev = await db.query("SELECT 1 FROM events WHERE intent_id = $1 AND type = 'dispatch.stale_result'", [id]);
  assert.equal(ev.rowCount, 1, "stale result kept as evidence");
});

test("8 concurrent dispatchers over 200 intents: every intent sent exactly once", async () => {
  const adapter = new ScriptedAdapter();
  const ids = await Promise.all(Array.from({ length: 200 }, (_, i) => ready(spec({ accountId: i % 2 ? "acct-a" : "acct-b" }))));
  const workers = Array.from({ length: 8 }, (_, i) => dispatcher(adapter, { workerId: `w${i}` }));
  const outcomes = (await Promise.all(workers.map((w) => w.drain()))).flat();
  assert.equal(outcomes.filter((o) => o.status === "confirmed").length, 200);
  for (const id of ids) assert.equal(adapter.sends.get(id), 1, `intent ${id} sent once`);
});
