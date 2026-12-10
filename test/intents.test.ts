import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import type { Db } from "../src/lib/db.js";
import { approve, approvalHash, enqueue, getIntent, PolicyError, reviseIntent, upsertIntent } from "../src/control-plane/intents.js";
import { freshDb, spec } from "./helpers.js";

let db: Db;
before(async () => (db = await freshDb()));
after(async () => db.end());

test("concurrent creators of the same logical intent produce exactly one row", async () => {
  const s = spec();
  const results = await Promise.all(Array.from({ length: 25 }, () => upsertIntent(db, s)));
  assert.equal(new Set(results.map((r) => r.intent.id)).size, 1);
  assert.equal(results.filter((r) => r.created).length, 1);
  const n = await db.query("SELECT count(*)::int AS n FROM publication_intents WHERE content_id = $1", [s.contentId]);
  assert.equal(n.rows[0].n, 1);
});

test("rescheduling updates the same intent and voids the approval", async () => {
  const s = spec();
  const { intent } = await upsertIntent(db, s);
  await approve(db, intent.id, intent.payload_hash, "andres");
  const moved = await reviseIntent(db, intent.id, { windowStart: new Date(Date.now() + 3600_000), windowEnd: new Date(Date.now() + 7200_000) });
  assert.equal(moved.id, intent.id, "same intent, no duplicate");
  assert.equal(moved.status, "draft");
  assert.equal(moved.revision, 2);
  assert.notEqual(moved.payload_hash, intent.payload_hash);
  await assert.rejects(enqueue(db, intent.id), (e: PolicyError) => e.code === "not_approved");
  // Re-creating with the new slot still resolves to the same intent.
  const again = await upsertIntent(db, { ...s, windowStart: moved.window_start, windowEnd: moved.window_end });
  assert.equal(again.intent.id, intent.id);
});

test("an approval is for the exact payload the reviewer saw", async () => {
  const { intent } = await upsertIntent(db, spec());
  await reviseIntent(db, intent.id, { payload: { text: "otra versión" } });
  await assert.rejects(approve(db, intent.id, intent.payload_hash, "andres"), (e: PolicyError) => e.code === "stale_approval");
});

test("approval hash binds the account", () => {
  const s = spec();
  assert.notEqual(approvalHash(s), approvalHash({ ...s, accountId: "acct-b" }));
  assert.equal(approvalHash(s), approvalHash({ ...s, payload: Object.fromEntries(Object.entries(s.payload).reverse()) }), "key order is irrelevant");
});

test("unapproved intents cannot be enqueued", async () => {
  const { intent } = await upsertIntent(db, spec());
  await assert.rejects(enqueue(db, intent.id), (e: PolicyError) => e.code === "not_approved");
});

test("editing a queued intent withdraws it from the outbox", async () => {
  const { intent } = await upsertIntent(db, spec());
  await approve(db, intent.id, intent.payload_hash, "andres");
  await enqueue(db, intent.id);
  await reviseIntent(db, intent.id, { payload: { text: "corregido" } });
  const live = await db.query("SELECT count(*)::int AS n FROM outbox WHERE intent_id = $1 AND status IN ('pending','leased')", [intent.id]);
  assert.equal(live.rows[0].n, 0);
  assert.equal((await getIntent(db, intent.id)).status, "draft");
});

test("the event ledger rejects updates and deletes", async () => {
  await assert.rejects(db.query("UPDATE events SET type = 'x'"), /append-only/);
  await assert.rejects(db.query("DELETE FROM events"), /append-only/);
});
