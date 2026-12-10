import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { Db } from "../src/lib/db.js";
import { approve, enqueue, getIntent, upsertIntent, PolicyError } from "../src/control-plane/intents.js";
import { Dispatcher } from "../src/control-plane/dispatcher.js";
import { PgArtifactStore } from "../src/production/engine.js";
import { addClaim, claimIssues, recordEvidence, retractEvidence } from "../src/provenance/evidence.js";
import { checkRights, grantRights, provenanceGuard, releaseCheck, revokeRights, sourcesOf } from "../src/provenance/rights.js";
import { freshDb, ScriptedAdapter, spec } from "./helpers.js";

const h = (s: string) => createHash("sha256").update(s).digest("hex");
const DAY = 86_400_000;
let db: Db;
let n = 0;

// Lineage: REC (recording) -> clip -> video; title -> video. LOGO (image) -> other.
const REC = h("recording-bytes");
const LOGO = h("logo-bytes");
const CLIP = h("clip");
const TITLE = h("title");
const VIDEO = h("video");
const OTHER = h("other");

before(async () => {
  db = await freshDb();
  const store = new PgArtifactStore(db);
  const put = (key: string, kind: string, inputKeys: string[]) =>
    store.put({ key, kind, path: `/blobs/${key}`, sizeBytes: 1, bytesSha256: key, inputKeys });
  await put(CLIP, "scene", [REC]);
  await put(TITLE, "scene", []);
  await put(VIDEO, "composition", [TITLE, CLIP]);
  await put(OTHER, "scene", [LOGO]);
  await recordEvidence(db, {
    id: "EXP-001", kind: "experiment", title: "Benchmark de tres agentes", sourceUri: "s3://evidence/exp-001.csv",
    sourceSha256: h("csv"), capturedAt: new Date("2026-12-01"), recordedBy: "andres",
  });
  await recordEvidence(db, {
    id: "DOC-001", kind: "document", title: "Precios publicados del proveedor", sourceUri: "https://example.com/pricing",
    capturedAt: new Date("2026-12-02"), recordedBy: "andres",
  });
});
after(async () => db.end());
beforeEach(async () => {
  await db.query("UPDATE outbox SET status = 'cancelled' WHERE status IN ('pending','leased')");
});

const own = (subjectKey: string, extra: Partial<Parameters<typeof grantRights>[1]> = {}) =>
  grantRights(db, { subjectKey, holder: "self", license: "own-recording", commercial: true, validFrom: new Date(Date.now() - DAY), ...extra });

async function contentWithClaims(): Promise<{ contentId: string; version: number }> {
  const contentId = `CNT-${++n}`;
  await addClaim(db, { contentId, contentVersion: 1, kind: "factual", text: `El agente B costó 40% menos (${n})`, evidence: [{ evidenceId: "EXP-001", locator: "filas 2-31" }] });
  await addClaim(db, { contentId, contentVersion: 1, kind: "opinion", text: `Prefiero el agente B (${n})`, evidence: [] });
  return { contentId, version: 1 };
}

async function readyIntent(media: string[], content: { contentId: string; version: number }, accountId = "acct-a") {
  const { intent } = await upsertIntent(db, spec({ accountId, contentId: content.contentId, payload: { text: "post", media, contentVersion: content.version } }));
  await approve(db, intent.id, intent.payload_hash, "andres");
  await enqueue(db, intent.id);
  return intent.id;
}

const dbNow = async (): Promise<Date> => (await db.query<{ now: Date }>("SELECT clock_timestamp() AS now")).rows[0]!.now;

const dispatcher = (adapter: ScriptedAdapter) => new Dispatcher(db, adapter, { workerId: "w", backoffBaseMs: 0, guards: [provenanceGuard] });

test("factual claims require live evidence with a locator; opinions do not", async () => {
  await assert.rejects(addClaim(db, { contentId: "X", contentVersion: 1, kind: "factual", text: "Sin fuente", evidence: [] }), (e: PolicyError) => e.code === "unsupported_claim");
  await assert.rejects(addClaim(db, { contentId: "X", contentVersion: 1, kind: "factual", text: "Fuente fantasma", evidence: [{ evidenceId: "NOPE", locator: "p1" }] }), (e: PolicyError) => e.code === "unknown_evidence");
  await assert.rejects(addClaim(db, { contentId: "X", contentVersion: 1, kind: "factual", text: "Sin locator", evidence: [{ evidenceId: "EXP-001", locator: " " }] }), (e: PolicyError) => e.code === "missing_locator");
  const c = await contentWithClaims();
  assert.deepEqual(await claimIssues(db, c.contentId, c.version), []);
});

test("rights are default-deny and respect window, platform, commercial use and revocation", async () => {
  const k = h(`subject-${Math.random()}`);
  const use = { platform: "linkedin", commercial: true, at: new Date() };
  assert.equal((await checkRights(db, k, use)).problem, "missing");
  await grantRights(db, { subjectKey: k, holder: "agency", license: "cc-by-nc", platforms: ["youtube"], commercial: false, validFrom: new Date(Date.now() - 2 * DAY), validUntil: new Date(Date.now() - DAY) });
  assert.equal((await checkRights(db, k, use)).problem, "expired");
  await grantRights(db, { subjectKey: k, holder: "agency", license: "cc-by-nc", platforms: ["youtube"], commercial: false, validFrom: new Date(Date.now() - DAY) });
  assert.equal((await checkRights(db, k, use)).problem, "platform_not_covered", "a live grant's scope gap is the actionable problem");
  assert.equal((await checkRights(db, k, { ...use, platform: "youtube" })).problem, "non_commercial");
  assert.equal((await checkRights(db, k, { ...use, platform: "youtube", commercial: false })).ok, true);
  const g = await grantRights(db, { subjectKey: k, holder: "agency", license: "paid", commercial: true, validFrom: new Date(Date.now() - DAY) });
  assert.equal((await checkRights(db, k, use)).ok, true);
  // Revocation times come from the database clock, so instants compared with them must too.
  // JS Dates keep milliseconds, Postgres microseconds: let the clock pass the instant's millisecond
  // so the truncated revoked_at cannot equal it.
  const before = await dbNow();
  while ((await dbNow()).getTime() <= before.getTime() + 1) await new Promise((r) => setTimeout(r, 1));
  await revokeRights(db, g, "contract cancelled", "andres");
  assert.equal((await checkRights(db, k, { ...use, at: before })).ok, true, "rights are evaluated at an instant: still valid before revocation");
  assert.equal((await checkRights(db, k, { ...use, at: await dbNow() })).problem, "platform_not_covered", "the youtube-only grant is what remains");
  const solo = h(`solo-${Math.random()}`);
  await revokeRights(db, await grantRights(db, { subjectKey: solo, holder: "x", license: "paid", commercial: true, validFrom: new Date(Date.now() - DAY) }), "cancelled", "andres");
  assert.equal((await checkRights(db, solo, { ...use, at: await dbNow() })).problem, "revoked");
});

test("grant terms are immutable and a revocation is final", async () => {
  const g = await own(h(`imm-${Math.random()}`));
  await assert.rejects(db.query("UPDATE rights_grants SET valid_until = now() + interval '9 years' WHERE id = $1", [g]), /immutable/);
  await assert.rejects(db.query("DELETE FROM rights_grants WHERE id = $1", [g]), /cannot be deleted/);
  await revokeRights(db, g, "test", "andres");
  await assert.rejects(revokeRights(db, g, "again", "andres"), /already revoked/);
});

test("lineage resolves a final video back to its raw sources", async () => {
  assert.deepEqual(await sourcesOf(db, [VIDEO]), [REC]);
  assert.deepEqual(new Set(await sourcesOf(db, [VIDEO, OTHER])), new Set([REC, LOGO]));
});

test("dispatch is blocked when a source behind the media has no right, and allowed once granted", async () => {
  const adapter = new ScriptedAdapter();
  const freshRec = h(`rec-${Math.random()}`);
  const clip = h(`clip-${Math.random()}`);
  await new PgArtifactStore(db).put({ key: clip, kind: "scene", path: "/x", sizeBytes: 1, bytesSha256: clip, inputKeys: [freshRec] });
  const c = await contentWithClaims();
  const id = await readyIntent([`sha256:${clip}`], c);
  const o = await dispatcher(adapter).dispatchOne();
  assert.equal(o.status, "blocked");
  assert.match((o as { reason: string }).reason, /rights missing/);
  assert.equal((await getIntent(db, id)).status, "draft", "needs a fresh approval");
  assert.equal(adapter.totalSends(), 0);

  await own(freshRec);
  const intent = await getIntent(db, id);
  await approve(db, id, intent.payload_hash, "andres");
  await enqueue(db, id);
  assert.equal((await dispatcher(adapter).dispatchOne()).status, "confirmed");
});

test("an unsupported factual claim blocks dispatch even with full rights", async () => {
  await own(REC);
  const adapter = new ScriptedAdapter();
  const contentId = `CNT-${++n}`;
  await addClaim(db, { contentId, contentVersion: 1, kind: "factual", text: "Dato sostenido por DOC-001", evidence: [{ evidenceId: "DOC-001", locator: "tabla de precios" }] });
  const id = await readyIntent([VIDEO], { contentId, version: 1 });
  // A payload without contentVersion cannot be checked and is blocked too.
  const { intent: bare } = await upsertIntent(db, spec({ payload: { text: "sin versión", media: [VIDEO] } }));
  await approve(db, bare.id, bare.payload_hash, "andres");
  await enqueue(db, bare.id);

  const report = await retractEvidence(db, "DOC-001", "el proveedor cambió sus precios", "andres");
  assert.deepEqual(report.withdrawn, [id], "queued intent withdrawn immediately");
  const outcomes = await dispatcher(adapter).drain();
  assert.deepEqual(outcomes.map((o) => o.status), ["blocked"]);
  assert.match((outcomes[0] as { reason: string }).reason, /contentVersion is missing/);
  const check = await releaseCheck(db, await getIntent(db, id), new Date());
  assert.ok(check.blockers.some((b) => b.startsWith("claim retracted_evidence")), check.blockers.join("|"));
  assert.equal(adapter.totalSends(), 0);
});

test("revoking a right withdraws unsent intents and flags published ones for takedown", async () => {
  const adapter = new ScriptedAdapter();
  const rec = h(`rec-rev-${Math.random()}`);
  const clip = h(`clip-rev-${Math.random()}`);
  const video = h(`video-rev-${Math.random()}`);
  const store = new PgArtifactStore(db);
  await store.put({ key: clip, kind: "scene", path: "/c", sizeBytes: 1, bytesSha256: clip, inputKeys: [rec] });
  await store.put({ key: video, kind: "composition", path: "/v", sizeBytes: 1, bytesSha256: video, inputKeys: [TITLE, clip] });
  const grant = await own(rec);

  const published = await readyIntent([video], await contentWithClaims(), "acct-a");
  assert.equal((await dispatcher(adapter).dispatchOne()).status, "confirmed");
  const queued = await readyIntent([video], await contentWithClaims(), "acct-b");
  const unrelated = await readyIntent([TITLE], await contentWithClaims(), "acct-b");

  const impact = await revokeRights(db, grant, "la persona retiró su consentimiento", "andres");
  assert.deepEqual(new Set(impact.artifacts), new Set([clip, video]));
  assert.deepEqual(impact.withdrawn, [queued]);
  assert.deepEqual(impact.correctionRequired, [published]);
  assert.equal((await getIntent(db, queued)).status, "draft");
  const ev = await db.query("SELECT 1 FROM events WHERE intent_id = $1 AND type = 'provenance.correction_required'", [published]);
  assert.equal(ev.rowCount, 1);

  // The unrelated intent (title card only, no recording) still goes out.
  const outcomes = await dispatcher(adapter).drain();
  assert.deepEqual(outcomes.map((o) => [o.status, "intentId" in o ? o.intentId : null]), [["confirmed", unrelated]]);
});

test("an expired right blocks without anyone revoking it", async () => {
  const adapter = new ScriptedAdapter();
  const img = h(`stock-${Math.random()}`);
  const t0 = await dbNow();
  await grantRights(db, { subjectKey: img, holder: "stock agency", license: "editorial", commercial: true, validFrom: new Date(t0.getTime() - DAY), validUntil: new Date(t0.getTime() + 400) });
  await readyIntent([img], await contentWithClaims());
  while ((await dbNow()).getTime() <= t0.getTime() + 400) await new Promise((r) => setTimeout(r, 100));
  const o = await dispatcher(adapter).dispatchOne();
  assert.equal(o.status, "blocked");
  assert.match((o as { reason: string }).reason, /rights expired/);
});
