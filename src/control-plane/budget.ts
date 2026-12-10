import { withTx, type Db } from "../lib/db.js";

export class BudgetExceeded extends Error {
  constructor(public readonly scope: string, public readonly amountMicros: bigint) {
    super(`budget '${scope}' cannot cover ${amountMicros} micros`);
    this.name = "BudgetExceeded";
  }
}

export async function defineBudget(db: Db, scope: string, limitMicros: bigint): Promise<void> {
  await db.query(
    `INSERT INTO budgets (scope, limit_micros) VALUES ($1, $2)
     ON CONFLICT (scope) DO UPDATE SET limit_micros = $2`,
    [scope, limitMicros.toString()],
  );
}

/**
 * Reserve before spending. A single conditional UPDATE makes this atomic under
 * any concurrency: either the reservation fits under the limit or it is refused.
 */
export async function reserve(db: Db, scope: string, amountMicros: bigint, purpose: string): Promise<string> {
  if (amountMicros <= 0n) throw new RangeError("reservation must be positive");
  return withTx(db, async (tx) => {
    const r = await tx.query(
      `UPDATE budgets SET reserved_micros = reserved_micros + $2
        WHERE scope = $1 AND reserved_micros + spent_micros + $2 <= limit_micros`,
      [scope, amountMicros.toString()],
    );
    if (r.rowCount !== 1) throw new BudgetExceeded(scope, amountMicros);
    const ins = await tx.query<{ id: string }>(
      "INSERT INTO budget_reservations (scope, amount_micros, purpose) VALUES ($1, $2, $3) RETURNING id",
      [scope, amountMicros.toString(), purpose],
    );
    return ins.rows[0]!.id;
  });
}

/**
 * Record the real cost. Overspend beyond the reservation is recorded in full
 * (the money is gone) and returned so the caller can alert on estimate drift.
 */
export async function settle(db: Db, reservationId: string, actualMicros: bigint): Promise<{ overspendMicros: bigint }> {
  return withTx(db, async (tx) => {
    const r = await tx.query<{ scope: string; amount_micros: string }>(
      `UPDATE budget_reservations SET status = 'settled', actual_micros = $2, closed_at = now()
        WHERE id = $1 AND status = 'reserved' RETURNING scope, amount_micros`,
      [reservationId, actualMicros.toString()],
    );
    const row = r.rows[0];
    if (!row) throw new Error(`reservation ${reservationId} is not open`);
    const reserved = BigInt(row.amount_micros);
    await tx.query(
      `UPDATE budgets SET reserved_micros = reserved_micros - $2, spent_micros = spent_micros + $3 WHERE scope = $1`,
      [row.scope, reserved.toString(), actualMicros.toString()],
    );
    return { overspendMicros: actualMicros > reserved ? actualMicros - reserved : 0n };
  });
}

export async function release(db: Db, reservationId: string): Promise<void> {
  await withTx(db, async (tx) => {
    const r = await tx.query<{ scope: string; amount_micros: string }>(
      `UPDATE budget_reservations SET status = 'released', closed_at = now()
        WHERE id = $1 AND status = 'reserved' RETURNING scope, amount_micros`,
      [reservationId],
    );
    const row = r.rows[0];
    if (!row) return;
    await tx.query("UPDATE budgets SET reserved_micros = reserved_micros - $2 WHERE scope = $1", [
      row.scope,
      row.amount_micros,
    ]);
  });
}
