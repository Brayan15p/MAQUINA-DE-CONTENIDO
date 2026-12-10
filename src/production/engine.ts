import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, mkdir, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import type { Db } from "../lib/db.js";
import type { DagNode, Plan } from "./dag.js";

export interface Artifact {
  key: string;
  kind: string;
  /** Path to the stored bytes (content-addressed under the blob root). */
  path: string;
  sizeBytes: number;
  /** sha256 of the stored bytes, for integrity checks. */
  bytesSha256: string;
  inputKeys: string[];
}

export interface ArtifactStore {
  get(key: string): Promise<Artifact | undefined>;
  /** Idempotent: storing an existing key is a no-op and returns the stored artifact. */
  put(artifact: Artifact): Promise<Artifact>;
  /** Keys of every artifact that (transitively) consumed this key. */
  descendants(key: string): Promise<string[]>;
}

export interface Renderer {
  /**
   * Produce the node's output at outPath. Inputs are the artifacts of node.inputs, in order.
   * Must be deterministic in its inputs and recipe; anything else that affects the bytes
   * belongs in the renderer version.
   */
  render(node: DagNode, inputs: Artifact[], outPath: string): Promise<void>;
}

/** Resolves source nodes (raw inputs) to files. They are never rendered. */
export type SourceResolver = (node: DagNode) => Promise<string>;

export interface RunReport {
  executed: string[];
  cached: string[];
  /** Publishable artifacts by node id: compositions, carousels and their slides. */
  outputs: Record<string, Artifact>;
}

async function fileSha256(path: string): Promise<string> {
  const h = createHash("sha256");
  for await (const chunk of createReadStream(path)) h.update(chunk as Buffer);
  return h.digest("hex");
}

/**
 * Executes a plan in topological order, skipping every node whose key is already stored.
 * Outputs are written to a temp file and renamed into place, so a crash never leaves a
 * partial file under a valid key.
 */
export class ProductionEngine {
  constructor(
    private readonly store: ArtifactStore,
    private readonly renderer: Renderer,
    private readonly resolveSource: SourceResolver,
    private readonly blobRoot: string,
  ) {}

  blobPath(key: string): string {
    return join(this.blobRoot, key.slice(0, 2), key);
  }

  /** The hit's bytes at this engine's canonical path (copied there if they live elsewhere on disk), or undefined. */
  private async localCopy(a: Artifact): Promise<Artifact | undefined> {
    const canonical = this.blobPath(a.key);
    const isFile = (p: string) => stat(p).then((s) => s.isFile(), () => false);
    if (await isFile(canonical)) return { ...a, path: canonical };
    if (a.path === canonical || !(await isFile(a.path))) return undefined;
    await mkdir(join(this.blobRoot, a.key.slice(0, 2)), { recursive: true });
    const tmp = `${canonical}.${randomUUID()}.tmp`;
    await copyFile(a.path, tmp);
    await rename(tmp, canonical);
    return { ...a, path: canonical };
  }

  async run(plan: Plan): Promise<RunReport> {
    const report: RunReport = { executed: [], cached: [], outputs: {} };
    const byId = new Map<string, Artifact>();

    for (const node of plan.nodes) {
      if (node.kind === "source") {
        const path = await this.resolveSource(node);
        const actual = await fileSha256(path);
        if (actual !== node.key) throw new Error(`${node.id}: file hash ${actual} does not match CIR ${node.key}`);
        const size = (await stat(path)).size;
        byId.set(node.id, { key: node.key, kind: "source", path, sizeBytes: size, bytesSha256: actual, inputKeys: [] });
        continue;
      }

      // A hit only counts if its bytes are on this machine: the store's metadata is shared by
      // every worker, the blob directory is not (an ephemeral worker starts with none).
      const hit = await this.store.get(node.key);
      if (hit) {
        const local = await this.localCopy(hit);
        if (local) {
          byId.set(node.id, local);
          report.cached.push(node.id);
          continue;
        }
      }

      const inputs = node.inputs.map((id) => byId.get(id)!);
      const finalPath = this.blobPath(node.key);
      await mkdir(join(this.blobRoot, node.key.slice(0, 2)), { recursive: true });
      const tmp = `${finalPath}.${randomUUID()}.tmp`;
      try {
        await this.renderer.render(node, inputs, tmp);
        await rename(tmp, finalPath);
      } catch (err) {
        await rm(tmp, { force: true });
        throw new Error(`${node.id}: ${(err as Error).message}`, { cause: err });
      }
      const artifact = hit ? { ...hit, path: finalPath, sizeBytes: (await stat(finalPath)).size, bytesSha256: await fileSha256(finalPath) } : await this.store.put({
        key: node.key,
        kind: node.kind,
        path: finalPath,
        sizeBytes: (await stat(finalPath)).size,
        bytesSha256: await fileSha256(finalPath),
        inputKeys: inputs.map((a) => a.key),
      });
      byId.set(node.id, artifact);
      report.executed.push(node.id);
    }

    for (const node of plan.nodes) {
      if (node.kind === "composition" || node.kind === "carousel" || node.kind === "slide") report.outputs[node.id] = byId.get(node.id)!;
    }
    return report;
  }
}

export class MemoryArtifactStore implements ArtifactStore {
  private readonly items = new Map<string, Artifact>();

  async get(key: string) {
    return this.items.get(key);
  }

  async put(a: Artifact) {
    const existing = this.items.get(a.key);
    if (existing) return existing;
    this.items.set(a.key, a);
    return a;
  }

  async descendants(key: string) {
    const out = new Set<string>();
    const walk = (k: string) => {
      for (const a of this.items.values()) {
        if (a.inputKeys.includes(k) && !out.has(a.key)) {
          out.add(a.key);
          walk(a.key);
        }
      }
    };
    walk(key);
    return [...out];
  }
}

/** Postgres-backed store with lineage edges, so impact queries (rights, corrections) are one SQL call. */
export class PgArtifactStore implements ArtifactStore {
  constructor(private readonly db: Db) {}

  async get(key: string): Promise<Artifact | undefined> {
    const r = await this.db.query(
      `SELECT a.key, a.kind, a.path, a.size_bytes, a.bytes_sha256,
              COALESCE(array_agg(i.input_key ORDER BY i.position) FILTER (WHERE i.input_key IS NOT NULL), '{}') AS input_keys
         FROM artifacts a LEFT JOIN artifact_inputs i ON i.artifact_key = a.key
        WHERE a.key = $1 GROUP BY a.key`,
      [key],
    );
    const row = r.rows[0];
    return row && {
      key: row.key,
      kind: row.kind,
      path: row.path,
      sizeBytes: Number(row.size_bytes),
      bytesSha256: row.bytes_sha256,
      inputKeys: row.input_keys,
    };
  }

  async put(a: Artifact): Promise<Artifact> {
    const client = await this.db.connect();
    try {
      await client.query("BEGIN");
      const ins = await client.query(
        `INSERT INTO artifacts (key, kind, path, size_bytes, bytes_sha256) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (key) DO NOTHING`,
        [a.key, a.kind, a.path, a.sizeBytes, a.bytesSha256],
      );
      if (ins.rowCount === 1) {
        for (const [position, inputKey] of a.inputKeys.entries()) {
          await client.query("INSERT INTO artifact_inputs (artifact_key, input_key, position) VALUES ($1, $2, $3)", [
            a.key,
            inputKey,
            position,
          ]);
        }
      }
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
    return (await this.get(a.key))!;
  }

  async descendants(key: string): Promise<string[]> {
    const r = await this.db.query<{ key: string }>(
      `WITH RECURSIVE d(key) AS (
         SELECT artifact_key FROM artifact_inputs WHERE input_key = $1
         UNION
         SELECT i.artifact_key FROM artifact_inputs i JOIN d ON i.input_key = d.key
       ) SELECT key FROM d`,
      [key],
    );
    return r.rows.map((x) => x.key);
  }
}
