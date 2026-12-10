import { recordEvent, withTx, type Db, type Tx } from "../lib/db.js";

export const GLOBAL = "global";
export const accountFlag = (accountId: string) => `account:${accountId}`;

export async function setHalt(db: Db, name: string, halted: boolean, reason: string): Promise<void> {
  await withTx(db, async (tx) => {
    await tx.query(
      `INSERT INTO control_flags (name, halted, reason) VALUES ($1, $2, $3)
       ON CONFLICT (name) DO UPDATE SET halted = $2, reason = $3, updated_at = now()`,
      [name, halted, reason],
    );
    await recordEvent(tx, null, halted ? "control.halted" : "control.resumed", { name, reason });
  });
}

export async function isHalted(tx: Tx | Db, name: string): Promise<boolean> {
  const r = await tx.query<{ halted: boolean }>("SELECT halted FROM control_flags WHERE name = $1", [name]);
  return r.rows[0]?.halted ?? false;
}
