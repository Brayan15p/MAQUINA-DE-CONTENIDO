import pg from "pg";

export type Db = pg.Pool;
export type Tx = pg.PoolClient;

export function createPool(connectionString = process.env.DATABASE_URL): Db {
  if (!connectionString) throw new Error("DATABASE_URL is not set");
  return new pg.Pool({ connectionString, max: 20 });
}

/** Run fn inside a transaction; rolls back on any thrown error. */
export async function withTx<T>(db: Db, fn: (tx: Tx) => Promise<T>): Promise<T> {
  const tx = await db.connect();
  try {
    await tx.query("BEGIN");
    const result = await fn(tx);
    await tx.query("COMMIT");
    return result;
  } catch (err) {
    await tx.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    tx.release();
  }
}

export async function recordEvent(
  tx: Tx | Db,
  intentId: string | null,
  type: string,
  data: Record<string, unknown> = {},
): Promise<void> {
  await tx.query("INSERT INTO events (intent_id, type, data) VALUES ($1, $2, $3)", [intentId, type, data]);
}
