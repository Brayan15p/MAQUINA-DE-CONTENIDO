/**
 * Read-only operator snapshot. Self-contained (only `pg`) so it runs as a Vercel function
 * and in the local console server alike. It only SELECTs; connect it with a read-only role.
 */
import { timingSafeEqual, createHash } from "node:crypto";
import pg from "pg";

/** Fail closed: without CONSOLE_ACCESS_KEY nobody gets data, unless explicitly opened for local use. */
export function authorized(header: string | undefined): boolean {
  const key = process.env.CONSOLE_ACCESS_KEY;
  if (!key) return process.env.CONSOLE_ALLOW_OPEN === "1";
  const given = (header ?? "").replace(/^Bearer\s+/i, "");
  const h = (v: string) => createHash("sha256").update(v).digest();
  return timingSafeEqual(h(given), h(key));
}

export async function snapshot(db: pg.Pool) {
  const q = async <T extends pg.QueryResultRow>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows;
  const [blocked, intents, outbox, qc, flags, rights, claims, runs, posts, qcRows, events, outputs] = await Promise.all([
    q<{ n: number }>(`SELECT count(*)::int AS n FROM publication_intents i WHERE i.status = 'draft' AND EXISTS (
       SELECT 1 FROM outbox o WHERE o.intent_id = i.id AND o.status IN ('cancelled','dead') AND o.last_error IS NOT NULL)`),
    q("SELECT status, count(*)::int AS n FROM publication_intents GROUP BY status ORDER BY status"),
    q("SELECT status, count(*)::int AS n FROM outbox GROUP BY status ORDER BY status"),
    q("SELECT passed, count(*)::int AS n FROM media_qc GROUP BY passed"),
    q("SELECT name, halted, reason, updated_at FROM control_flags ORDER BY name"),
    q("SELECT count(*) FILTER (WHERE revoked_at IS NULL)::int AS active, count(*) FILTER (WHERE revoked_at IS NOT NULL)::int AS revoked FROM rights_grants"),
    q(`SELECT c.kind, count(*)::int AS n,
              count(*) FILTER (WHERE c.kind = 'factual' AND NOT EXISTS (
                SELECT 1 FROM claim_evidence ce WHERE ce.claim_id = c.id
                  AND NOT EXISTS (SELECT 1 FROM evidence_retractions r WHERE r.evidence_id = ce.evidence_id)))::int AS unsupported
         FROM claims c GROUP BY c.kind`),
    q(`SELECT data->>'contentId' AS content_id, max(at) AS last_at,
              jsonb_object_agg(replace(type, 'pipeline.', ''), jsonb_build_object('ok', (data->>'ok')::boolean, 'at', at)) AS stages
         FROM events WHERE type LIKE 'pipeline.%' GROUP BY 1 ORDER BY 2 DESC LIMIT 20`),
    q(`SELECT i.id, i.account_id, a.platform, i.content_id, i.status, i.external_id, i.updated_at,
              i.payload->>'text' AS text, o.last_error,
              i.purpose, i.payload->>'format' AS format,
              (SELECT url FROM artifact_objects ao
                WHERE ao.artifact_key = replace(i.payload->'media'->>0, 'sha256:', '') ORDER BY stored_at LIMIT 1) AS media_url,
              (SELECT content_type FROM artifact_objects ao
                WHERE ao.artifact_key = replace(i.payload->'media'->>0, 'sha256:', '') ORDER BY stored_at LIMIT 1) AS media_type,
              (SELECT array_agg(DISTINCT e.type) FROM events e WHERE e.intent_id = i.id AND e.type LIKE 'provenance.%') AS flags
         FROM publication_intents i JOIN accounts a ON a.id = i.account_id
         LEFT JOIN LATERAL (SELECT last_error FROM outbox WHERE intent_id = i.id ORDER BY id DESC LIMIT 1) o ON true
        ORDER BY i.updated_at DESC LIMIT 50`),
    q(`SELECT q.artifact_key, q.qc_version, q.passed, q.findings, q.metrics, q.created_at
         FROM media_qc q ORDER BY q.created_at DESC LIMIT 20`),
    q("SELECT id, intent_id, type, data, at FROM events ORDER BY id DESC LIMIT 25"),
    // What each recent episode version produced: the post, its clips and its carousel,
    // with stored media URLs in platform order and the publication each one fed.
    q(`SELECT o.content_id, o.content_version, o.output_id, o.kind, o.artifact_key, o.qc_version, o.qc_passed, o.updated_at,
              cardinality(o.media_keys) AS media_count,
              (SELECT coalesce(array_agg(ao.url ORDER BY m.ord) FILTER (WHERE ao.url IS NOT NULL), '{}')
                 FROM unnest(o.media_keys) WITH ORDINALITY m(key, ord)
                 LEFT JOIN LATERAL (SELECT url FROM artifact_objects WHERE artifact_key = m.key ORDER BY stored_at LIMIT 1) ao ON true) AS urls,
              q.findings,
              (SELECT jsonb_agg(jsonb_build_object('account', i.account_id, 'purpose', i.purpose, 'status', i.status,
                         'error', (SELECT last_error FROM outbox WHERE intent_id = i.id ORDER BY id DESC LIMIT 1)) ORDER BY i.account_id)
                 FROM publication_intents i
                WHERE i.content_id = o.content_id AND i.payload->>'output' = o.output_id
                  AND i.payload->>'contentVersion' = o.content_version::text) AS publications
         FROM episode_outputs o
         LEFT JOIN media_qc q ON q.artifact_key = o.artifact_key AND q.qc_version = o.qc_version
        WHERE (o.content_id, o.content_version) IN (
                SELECT content_id, content_version FROM episode_outputs GROUP BY 1, 2 ORDER BY max(updated_at) DESC LIMIT 10)
        ORDER BY o.content_id, o.content_version DESC,
                 CASE o.kind WHEN 'post' THEN 0 WHEN 'clip' THEN 1 ELSE 2 END, o.output_id`),
  ]);
  return { generatedAt: new Date().toISOString(), counts: { blocked: blocked[0]?.n ?? 0, intents, outbox, qc, rights: rights[0], claims }, flags, runs, posts, qc: qcRows, events, outputs };
}

let pool: pg.Pool | undefined;
export default async function handler(req: { headers: Record<string, string | string[] | undefined> }, res: { setHeader(k: string, v: string): void; statusCode: number; end(b: string): void }) {
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("cache-control", "no-store");
  const auth = req.headers.authorization;
  if (!authorized(Array.isArray(auth) ? auth[0] : auth)) {
    res.statusCode = 401;
    res.end(JSON.stringify({ error: "access key required" }));
    return;
  }
  try {
    pool ??= new pg.Pool({ connectionString: process.env.CONSOLE_DATABASE_URL, max: 2});
    res.statusCode = 200;
    res.end(JSON.stringify(await snapshot(pool)));
  } catch (err) {
    console.error(err);
    res.statusCode = 503;
    res.end(JSON.stringify({ error: "database unavailable" }));
  }
}
