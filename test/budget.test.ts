import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import type { Db } from "../src/lib/db.js";
import { BudgetExceeded, defineBudget, release, reserve, settle } from "../src/control-plane/budget.js";
import { freshDb } from "./helpers.js";

let db: Db;
before(async () => (db = await freshDb()));
after(async () => db.end());

const state = async (scope: string) =>
  (await db.query("SELECT reserved_micros::bigint AS r, spent_micros::bigint AS s FROM budgets WHERE scope = $1", [scope])).rows[0];

test("concurrent reservations never exceed the limit", async () => {
  await defineBudget(db, "render", 200n);
  const results = await Promise.allSettled(Array.from({ length: 50 }, () => reserve(db, "render", 10n, "preview")));
  const ok = results.filter((r) => r.status === "fulfilled").length;
  assert.equal(ok, 20);
  assert.ok(results.filter((r) => r.status === "rejected").every((r) => (r as PromiseRejectedResult).reason instanceof BudgetExceeded));
  assert.equal(String((await state("render")).r), "200");
});

test("settle moves reservation to spend, release returns it, overspend is reported truthfully", async () => {
  await defineBudget(db, "llm", 100n);
  const a = await reserve(db, "llm", 40n, "draft");
  const b = await reserve(db, "llm", 40n, "draft");
  assert.deepEqual(await settle(db, a, 25n), { overspendMicros: 0n });
  await release(db, b);
  let s = await state("llm");
  assert.equal(String(s.r), "0");
  assert.equal(String(s.s), "25");
  const c = await reserve(db, "llm", 50n, "draft");
  assert.deepEqual(await settle(db, c, 90n), { overspendMicros: 40n });
  s = await state("llm");
  assert.equal(String(s.s), "115", "real spend recorded even above the limit");
  await assert.rejects(reserve(db, "llm", 1n, "draft"), BudgetExceeded);
  await assert.rejects(settle(db, c, 1n), /not open/);
});
