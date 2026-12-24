import type { PoolClient } from 'pg';
import { pool } from '../../infra/pool.js';
import { constraintOf, isUniqueViolation } from '../../infra/withRetry.js';
import { HoldStatus, assertTransition } from '../../domain/holdStateMachine.js';
import { Money } from '../../domain/money.js';
import { SeatsUnavailableError, ShowNotBookableError, ValidationError } from '../../domain/errors.js';
import { asHoldId, asSeatId, asShowId, asUserId } from '../../domain/ids.js';
import type { HoldId, SeatId, ShowId, UserId } from '../../domain/ids.js';
import type { SeatHold } from '../../domain/hold.js';
import type { CreateHoldInput, HoldRepository, Tx } from '../../ports/repositories.js';

interface HoldRow {
  id: string; show_id: string; user_id: string; status: HoldStatus;
  amount_paise: number; expires_at: Date; created_at: Date; seat_ids: string[] | null;
}

const toHold = (r: HoldRow): SeatHold => ({
  id: asHoldId(r.id),
  showId: asShowId(r.show_id),
  userId: asUserId(r.user_id),
  seatIds: (r.seat_ids ?? []).map(asSeatId),
  status: r.status,
  amount: Money.fromPaise(r.amount_paise),
  expiresAt: r.expires_at,
  createdAt: r.created_at,
});

const SELECT_HOLD = `
  SELECT h.*, COALESCE(ARRAY_AGG(i.seat_id) FILTER (WHERE i.seat_id IS NOT NULL), '{}') AS seat_ids
    FROM seat_holds h
    LEFT JOIN seat_hold_items i ON i.hold_id = h.id
   WHERE h.id = $1
   GROUP BY h.id`;

export class PgHoldRepository implements HoldRepository {
  async createHold(input: CreateHoldInput, tx: Tx): Promise<SeatHold> {
    // GROUP C — deterministic global acquisition order.
    // unnest() preserves array order, so two callers asking for [A1,A2] and [A2,A1]
    // take the unique-index locks in opposite orders and deadlock (measured: 11/25
    // trials). Sorting gives every transaction the same order, which removes the
    // cycle by construction. It does NOT remove every deadlock in the system —
    // sweepExpired and dropClaims lock on other paths; see audit Group C notes.
    const seatIds = [...input.seatIds].sort();

    // ---- (a) LAZY EXPIRY -------------------------------------------------
    // The contending writer reclaims stale holds on the seats it wants. This is
    // why correctness needs no sweeper: an expired hold is logically released the
    // instant the clock passes expires_at, and whoever next wants the seat cleans up.
    // GROUP C — the seat_hold_items insert below is ordered, but this UPDATE also
    // takes row locks on seat_holds, and an unordered scan here can cycle against the
    // sweeper or another lazy-expiry doing the same work. Locking through an ordered
    // subquery gives every transaction the same acquisition order on this table too.
    const stale = await tx.query<{ id: string }>(
      `UPDATE seat_holds
          SET status = 'EXPIRED'
        WHERE id IN (
          SELECT h.id FROM seat_holds h
           WHERE h.status IN ('HELD','PAYMENT_PENDING')
             AND h.expires_at <= clock_timestamp()
             AND EXISTS (
                   SELECT 1 FROM seat_hold_items i
                    WHERE i.hold_id = h.id
                      AND i.show_id = $1
                      AND i.seat_id = ANY($2::uuid[]))
           ORDER BY h.id
           FOR UPDATE)
      RETURNING id`,
      [input.showId, seatIds],
    );
    if (stale.rowCount) {
      await tx.query(`DELETE FROM seat_hold_items WHERE hold_id = ANY($1::uuid[])`,
        [stale.rows.map((r) => r.id)]);
    }

    // ---- (b) create the hold shell, GATED ON THE SHOW CLOCK ----------------
    // F-08: the cutoff is enforced here rather than by a prior SELECT, so a show
    // that crosses its cutoff between the read and the write cannot slip through.
    // Zero rows means "not bookable", which the caller turns into a 422.
    const held = await tx.query<HoldRow>(
      `INSERT INTO seat_holds (show_id, user_id, status, amount_paise, quote,
                               expires_at, reservation_expires_at)
       SELECT s.id, $2, 'HELD', $3, $4::jsonb,
              clock_timestamp() + make_interval(secs => $5),
              clock_timestamp() + make_interval(secs => $5)   -- immutable customer deadline
         FROM shows s
        WHERE s.id = $1
          AND s.starts_at > clock_timestamp() + make_interval(mins => $6)
       RETURNING *, NULL::uuid[] AS seat_ids`,
      [input.showId, input.userId, input.amount.paise,
       JSON.stringify(input.quoteJson ?? null), input.ttlSeconds, input.cutoffMinutes],
    );
    if (!held.rows[0]) throw new ShowNotBookableError();
    const holdId = held.rows[0]!.id;

    // ---- (c) claim all N seats, ALL-OR-NOTHING ---------------------------
    // One statement. uniq_active_seat_claim decides. A conflict raises 23505 and
    // the surrounding transaction rolls back, so there is no partial-acquire path
    // to leak from and no application-level lock ordering to get right.
    try {
      await tx.query(
        `INSERT INTO seat_hold_items (hold_id, show_id, seat_id)
         SELECT $1, $2, s FROM unnest($3::uuid[]) AS s`,
        [holdId, input.showId, seatIds],
      );
    } catch (err) {
      if (isUniqueViolation(err)) {
        // F-10: two DIFFERENT constraints can fire here and they mean opposite things.
        //   seat_hold_items_pkey   -> the SAME seat twice in ONE request  => caller error
        //   uniq_active_seat_claim -> somebody else holds the seat        => real conflict
        // v1 reported both as "seats unavailable", telling a client that a free seat
        // was taken. The policy layer rejects duplicates first; this is the backstop.
        if (constraintOf(err) === 'seat_hold_items_pkey') {
          throw new ValidationError('The same seat was requested more than once');
        }
        throw new SeatsUnavailableError(seatIds);
      }
      throw err;
    }

    // ---- (d) RE-VALIDATE THE CUTOFF, NOW THAT THE SEAT LOCKS ARE HELD ------
    // F-13. Step (b) evaluated the cutoff before this transaction contended for
    // the seat locks. Waiting on those locks is bounded by lock_timeout (5s), so
    // the show could cross its cutoff during the wait. Re-checking here — after
    // acquisition, against clock_timestamp() rather than the frozen NOW() — means
    // the decision reflects the moment the seats were actually secured.
    const stillOpen = await tx.query(
      `SELECT 1 FROM shows
        WHERE id = $1 AND starts_at > clock_timestamp() + make_interval(mins => $2)`,
      [input.showId, input.cutoffMinutes],
    );
    if (!stillOpen.rowCount) throw new ShowNotBookableError();

    return toHold({ ...held.rows[0]!, seat_ids: seatIds });
  }

  async findHold(id: HoldId, tx?: Tx): Promise<SeatHold | null> {
    const q = tx ?? pool;
    const res = await q.query<HoldRow>(SELECT_HOLD, [id]);
    return res.rows[0] ? toHold(res.rows[0]) : null;
  }

  /**
   * CLOCK SEMANTICS (F-13, revised in Group D). EVERY eligibility comparison —
   * the booking cutoff and reservation expiry alike — uses `clock_timestamp()`.
   * `NOW()` is `transaction_timestamp()`, frozen at BEGIN, so a transaction that
   * waited on a lock would judge eligibility against a stale reading and could
   * confirm a reservation that lapsed during the wait. Revision 1 of the Group D
   * design kept `NOW()` here and contradicted its own deadline section; this is
   * that contradiction resolved in favour of the wall clock.
   *
   * Atomic state transition. Two guards, both required:
   *   - assertTransition()  : the transition is legal per the domain table
   *   - AND status = $from  : nobody else moved it first (0 rows => lost the race)
   * This pair is what makes v1's unconditional `UPDATE ... SET status` unwritable.
   */
  async transition(
    id: HoldId, from: HoldStatus, to: HoldStatus,
    opts: { extendToSeconds?: number; requireUnexpired?: boolean },
    tx: Tx,
  ): Promise<SeatHold | null> {
    assertTransition(from, to);

    const expiryClause = opts.extendToSeconds
      ? `, expires_at = GREATEST(expires_at, clock_timestamp() + make_interval(secs => ${Number(opts.extendToSeconds)}))`
      : '';
    const unexpiredClause = opts.requireUnexpired === false ? '' : ' AND expires_at > clock_timestamp()';

    const res = await tx.query<HoldRow>(
      `UPDATE seat_holds
          SET status = $3 ${expiryClause}
        WHERE id = $1 AND status = $2 ${unexpiredClause}
      RETURNING *, NULL::uuid[] AS seat_ids`,
      [id, from, to],
    );
    if (!res.rows[0]) return null;
    return this.findHold(id, tx);
  }

  async dropClaims(id: HoldId, tx: Tx): Promise<void> {
    await tx.query(`DELETE FROM seat_hold_items WHERE hold_id = $1`, [id]);
  }

  /** HYGIENE ONLY. Correctness does not depend on this running. */
  async sweepExpired(_now: Date): Promise<number> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // GROUP C — the sweeper is HYGIENE, never correctness. SKIP LOCKED means it
      // steps over any hold another transaction is already working on instead of
      // queueing behind it: no waiting, no deadlock, and the skipped rows are simply
      // collected on the next pass (or reclaimed sooner by a contending writer).
      const expired = await client.query<{ id: string }>(
        `UPDATE seat_holds SET status = 'EXPIRED'
          WHERE id IN (
            SELECT id FROM seat_holds
             WHERE status IN ('HELD','PAYMENT_PENDING') AND expires_at <= clock_timestamp()
             ORDER BY id
             FOR UPDATE SKIP LOCKED)
        RETURNING id`,
      );
      if (expired.rowCount) {
        await client.query(`DELETE FROM seat_hold_items WHERE hold_id = ANY($1::uuid[])`,
          [expired.rows.map((r) => r.id)]);
      }
      await client.query('COMMIT');
      return expired.rowCount ?? 0;
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
  }

  async activeHoldsForUser(showId: ShowId, userId: UserId, _now: Date): Promise<readonly SeatHold[]> {
    const res = await pool.query<HoldRow>(
      `SELECT h.*, COALESCE(ARRAY_AGG(i.seat_id) FILTER (WHERE i.seat_id IS NOT NULL), '{}') AS seat_ids
         FROM seat_holds h
         LEFT JOIN seat_hold_items i ON i.hold_id = h.id
        WHERE h.show_id = $1 AND h.user_id = $2
          AND h.status IN ('HELD','PAYMENT_PENDING')
          AND h.expires_at > clock_timestamp()
        GROUP BY h.id
        ORDER BY h.created_at DESC`,
      [showId, userId],
    );
    return res.rows.map(toHold);
  }
}
