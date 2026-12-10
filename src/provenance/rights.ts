import { recordEvent, withTx, type Db, type Tx } from "../lib/db.js";
import type { Intent } from "../control-plane/intents.js";
import { applyImpact, claimIssues, type ImpactReport } from "./evidence.js";

export interface GrantInput {
  /** sha256 of the source bytes (a CIR SourceRef.sha256). */
  subjectKey: string;
  holder: string;
  license: string;
  /** Omit for every platform. */
  platforms?: string[];
  commercial: boolean;
  validFrom: Date;
  validUntil?: Date;
}

export type RightsProblem = "missing" | "expired" | "not_yet_valid" | "revoked" | "platform_not_covered" | "non_commercial";

export interface RightsCheck {
  subjectKey: string;
  ok: boolean;
  problem?: RightsProblem;
}

export async function grantRights(db: Db, g: GrantInput): Promise<string> {
  return withTx(db, async (tx) => {
    const r = await tx.query<{ id: string }>(
      `INSERT INTO rights_grants (subject_key, holder, license, platforms, commercial, valid_from, valid_until)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
      [g.subjectKey, g.holder, g.license, g.platforms ?? null, g.commercial, g.validFrom, g.validUntil ?? null],
    );
    await recordEvent(tx, null, "rights.granted", { grant_id: r.rows[0]!.id, subject_key: g.subjectKey, holder: g.holder });
    return r.rows[0]!.id;
  });
}

interface GrantRow {
  platforms: string[] | null;
  commercial: boolean;
  valid_from: Date;
  valid_until: Date | null;
  revoked_at: Date | null;
}

/**
 * Is there a grant that covers this subject for this platform and use at this instant?
 * Default deny: no grant is a "missing" right. When no grant covers the use, the problem
 * reported is the most actionable one: a live grant with too narrow a scope first (widen it),
 * then revoked, expired and not-yet-valid grants.
 */
export async function checkRights(
  tx: Tx | Db,
  subjectKey: string,
  use: { platform: string; commercial: boolean; at: Date },
): Promise<RightsCheck> {
  const grants = (await tx.query<GrantRow>(
    "SELECT platforms, commercial, valid_from, valid_until, revoked_at FROM rights_grants WHERE subject_key = $1",
    [subjectKey],
  )).rows;
  if (!grants.length) return { subjectKey, ok: false, problem: "missing" };

  const problems = new Set<RightsProblem>();
  for (const g of grants) {
    if (g.revoked_at && g.revoked_at <= use.at) { problems.add("revoked"); continue; }
    if (g.valid_from > use.at) { problems.add("not_yet_valid"); continue; }
    if (g.valid_until && g.valid_until <= use.at) { problems.add("expired"); continue; }
    if (g.platforms && !g.platforms.includes(use.platform)) { problems.add("platform_not_covered"); continue; }
    if (use.commercial && !g.commercial) { problems.add("non_commercial"); continue; }
    return { subjectKey, ok: true };
  }
  const order: RightsProblem[] = ["platform_not_covered", "non_commercial", "revoked", "expired", "not_yet_valid"];
  return { subjectKey, ok: false, problem: order.find((p) => problems.has(p))! };
}

const MEDIA_REF = /^(?:sha256:)?([0-9a-f]{64})$/;

/** Artifact keys referenced by an intent payload's `media` array. Malformed entries are returned separately. */
export function mediaKeys(payload: Record<string, unknown>): { keys: string[]; malformed: string[] } {
  const media = Array.isArray(payload.media) ? payload.media : [];
  const keys: string[] = [];
  const malformed: string[] = [];
  for (const m of media) {
    const match = typeof m === "string" ? MEDIA_REF.exec(m) : null;
    if (match) keys.push(match[1]!);
    else malformed.push(String(m));
  }
  return { keys, malformed };
}

/**
 * Raw sources an artifact was made from: walk lineage upward; any input key that is not
 * itself an artifact is a source. A key that is not an artifact at all is its own source
 * (e.g. an uploaded image used directly).
 */
export async function sourcesOf(tx: Tx | Db, artifactKeys: string[]): Promise<string[]> {
  if (!artifactKeys.length) return [];
  const r = await tx.query<{ key: string }>(
    `WITH RECURSIVE up(key) AS (
       SELECT unnest($1::text[])
       UNION
       SELECT i.input_key FROM artifact_inputs i JOIN up ON i.artifact_key = up.key
     )
     SELECT key FROM up WHERE NOT EXISTS (SELECT 1 FROM artifacts a WHERE a.key = up.key) ORDER BY key`,
    [artifactKeys],
  );
  return r.rows.map((x) => x.key);
}

export interface ReleaseCheck {
  ok: boolean;
  blockers: string[];
}

/**
 * Provenance gate for one publication intent, evaluated at dispatch time:
 *  - every media reference is well-formed and every source behind it has a right covering
 *    this account's platform, commercial use (unless payload.commercial === false) and now;
 *  - payload.contentVersion is present and none of that version's factual claims lacks live evidence.
 */
export async function releaseCheck(tx: Tx | Db, intent: Intent, at: Date): Promise<ReleaseCheck> {
  const blockers: string[] = [];
  const platform = (await tx.query<{ platform: string }>("SELECT platform FROM accounts WHERE id = $1", [intent.account_id]))
    .rows[0]!.platform;
  const commercial = intent.payload.commercial !== false;

  const { keys, malformed } = mediaKeys(intent.payload);
  for (const m of malformed) blockers.push(`media reference is not a content hash: ${m}`);
  for (const source of await sourcesOf(tx, keys)) {
    const r = await checkRights(tx, source, { platform, commercial, at });
    if (!r.ok) blockers.push(`rights ${r.problem} for source ${source.slice(0, 12)}`);
  }

  const version = intent.payload.contentVersion;
  if (!Number.isInteger(version)) {
    blockers.push("payload.contentVersion is missing, so claims cannot be checked");
  } else {
    for (const issue of await claimIssues(tx, intent.content_id, version as number)) {
      blockers.push(`claim ${issue.problem}: "${issue.text}"`);
    }
  }
  return { ok: blockers.length === 0, blockers };
}

/** Dispatcher guard: returns a reason to block, or null. */
export const provenanceGuard = async (tx: Tx, intent: Intent): Promise<string | null> => {
  const now = (await tx.query<{ now: Date }>("SELECT now()")).rows[0]!.now;
  const check = await releaseCheck(tx, intent, now);
  return check.ok ? null : `provenance: ${check.blockers.join("; ")}`;
};

/**
 * Revoke a grant and propagate to every intent whose media descends from its subject.
 * Unsent intents are withdrawn; published ones are flagged for takedown or correction.
 */
export async function revokeRights(db: Db, grantId: string, reason: string, by: string): Promise<ImpactReport & { artifacts: string[] }> {
  return withTx(db, async (tx) => {
    const g = await tx.query<{ subject_key: string }>(
      "UPDATE rights_grants SET revoked_at = now(), revoke_reason = $2 WHERE id = $1 RETURNING subject_key",
      [grantId, reason],
    );
    const subject = g.rows[0]?.subject_key;
    if (!subject) throw new Error(`grant ${grantId} not found`);
    await recordEvent(tx, null, "rights.revoked", { grant_id: grantId, subject_key: subject, reason, by });

    // Another live grant may still cover the subject; then nothing downstream changes.
    const stillCovered = await tx.query(
      `SELECT 1 FROM rights_grants WHERE subject_key = $1 AND revoked_at IS NULL
         AND valid_from <= now() AND (valid_until IS NULL OR valid_until > now()) LIMIT 1`,
      [subject],
    );
    const artifacts = (await tx.query<{ key: string }>(
      `WITH RECURSIVE d(key) AS (
         SELECT artifact_key FROM artifact_inputs WHERE input_key = $1
         UNION SELECT i.artifact_key FROM artifact_inputs i JOIN d ON i.input_key = d.key
       ) SELECT key FROM d ORDER BY key`,
      [subject],
    )).rows.map((r) => r.key);
    if (stillCovered.rowCount) return { withdrawn: [], correctionRequired: [], reviewRequired: [], artifacts };

    const intents = await tx.query<{ id: string }>(
      `SELECT id FROM publication_intents p
        WHERE EXISTS (SELECT 1 FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(p.payload->'media') = 'array'
                                                                    THEN p.payload->'media' ELSE '[]'::jsonb END) m
                       WHERE regexp_replace(m, '^sha256:', '') = ANY($1))`,
      [[subject, ...artifacts]],
    );
    const impact = await applyImpact(tx, intents.rows.map((r) => r.id), { cause: "rights_revoked", grant_id: grantId, reason });
    return { ...impact, artifacts };
  });
}
