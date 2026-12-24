# Concurrent Movie Booking — v2

A seat-reservation backend where **Postgres is the sole authority for correctness** and
**Redis is a load shedder that can be switched off mid-demo without changing a single
outcome**.

```bash
docker compose up --build        # → http://localhost:3000
```

That is the whole setup. Migration and seeding run on boot.

---

## The demo, in 60 seconds

1. Open <http://localhost:3000> in **two** browser windows. Hold a seat in one — it greys
   out in the other instantly (Server-Sent Events).
2. Switch to **Simulation Lab** → *Fire 200 concurrent requests*. One green bar, 199 grey
   409s, zero red. All four invariants stay green.
3. Hit **Kill Redis shedder**, fire again. Identical result, slightly slower. Redis was
   never holding the system up.
4. Start **Autonomous virtual users** with a 35% abandon rate and watch abandoned seats
   free themselves when their deadline passes — with no sweeper running.

---

## What was wrong with v1

v1's `docs/ARCHITECTURE.md` line 51 said *"Redis is advisory, PostgreSQL is
authoritative."* The code did not do that. The hold path wrote:

```sql
UPDATE seats SET status='HELD', held_by=$1, held_until=$2 WHERE id=$3
```

No predicate. No constraint. **Postgres could not reject a conflicting hold**, so the
Redis `SET NX` was the only mutual exclusion in the system. The same document contradicted
itself 128 lines later: *"the Redis lock is the gatekeeper for holds."* Lose the Redis
keyspace on a restart or a failover and two users both hold seat H12, each believing they
own it, discovering otherwise only at payment time.

Three further defects, all now covered by regression tests:

| v1 defect | Consequence | v2 fix |
|---|---|---|
| Idempotency rows written `FAILED` on **transient** errors (`isLockOwnedBy` returns `false` on any Redis error) | One Redis blip permanently burned a request id; every correct retry got `REQUEST_ALREADY_PROCESSED` while the seat was still held | No `FAILED` status exists. A transient failure **deletes** the row (`IdempotencyStore.abandon`), so retries re-execute |
| `releaseSeatLock` inside the `try`, after `COMMIT` | If it threw, the request was marked failed for a booking that had **committed** — permanent client/DB disagreement | Lock release moved out of the committed path; compensation is explicit |
| `getSeatsForShow` awaited `getLockTTL` inside a `for` loop | One sequential Redis round trip per held seat on the endpoint the UI polled every 2s — the real cause of v1's 182 ms p50 | One SQL query for the whole map; SSE instead of polling |

---

## Architecture

```
HTTP routes ──▶ Application use cases ──▶ Domain (pure, zero I/O)
                         │
                         ▼
                      Ports  ◀── Postgres · Redis · Payment · Clock · EventBus
```

`src/domain/` imports nothing from `pg`, `ioredis`, `express` or `node:*`. The proof is
executable: **`npm run test:unit` passes with both databases stopped.**

### Where correctness lives

```sql
CREATE UNIQUE INDEX uniq_active_seat_claim ON seat_hold_items (show_id, seat_id);
```

That index is the guarantee. A double-hold is physically impossible, not merely unlikely.
`seats` has **no status column** — availability is derived from `seat_hold_items`, so
there is no second source of truth to drift.

### Multi-seat holds are one statement

```sql
INSERT INTO seat_hold_items (hold_id, show_id, seat_id)
SELECT $1, $2, s FROM unnest($3::uuid[]) AS s;
-- 23505 → someone holds one of these → ROLLBACK → 409
```

All-or-nothing across N seats by construction: no partial-acquire window and no cleanup
path to leak from.

**Correction (audit F-02).** An earlier version of this README claimed the single statement
also removed deadlock. That was false and measured as such: `unnest()` preserves caller
array order, so `[A1,A2]` against `[A2,A1]` took the unique-index locks in opposite orders
and deadlocked in **11 of 25 trials**. Seat ids are now **sorted before insert**, which gives
every transaction the same acquisition order; the same workload then produced 0 deadlocks
across 200 requests with `pg_stat_database.deadlocks = 0`. Lock ordering is still required —
the statement does not remove it, it only removes partial acquisition.

### Expiry is a predicate, not a job

Every read filters on `expires_at`, and a contending writer reclaims stale holds itself
before claiming:

```sql
UPDATE seat_holds SET status='EXPIRED'
 WHERE status IN ('HELD','PAYMENT_PENDING') AND expires_at <= NOW()
   AND EXISTS (SELECT 1 FROM seat_hold_items i WHERE i.hold_id = h.id AND i.seat_id = ANY($2));
```

The background sweeper is **hygiene**. Stop it for a week and the system stays correct.

### Hold lifecycle

```
HELD ──▶ PAYMENT_PENDING ──▶ CONFIRMED (terminal)
  │            │
  │            └──▶ HELD   (payment failed, not expired)
  ├──▶ RELEASED (terminal)
  └──▶ EXPIRED  (terminal, passive)
```

Two guards on every transition: `assertTransition(from, to)` in the domain, and
`AND status = $from` in the SQL. `rowCount === 0` means someone moved it first → 409.
`PAYMENT_PENDING` exists because **you cannot cancel a seat while a card charge is in
flight**; entering it extends the deadline to 10 minutes.

---

## Design patterns, and why each one is there

| Pattern | Where | Why it is justified |
|---|---|---|
| **State machine** | `domain/holdStateMachine.ts` | Five states, explicit transition table. Makes v1's unconditional status write unwritable. |
| **Strategy** | `domain/allocation/` | Two real policies: exact seats, or best-available contiguous block (sliding window, scored by centrality). |
| **Chain of responsibility** | `domain/pricing/` | Five ordered rules producing an itemised quote. Adding a loyalty discount touches one new file. |
| **Ports & adapters** | `ports/` + `adapters/` | What makes `SHEDDER=noop` a one-line change and the domain testable with no infrastructure. |
| **Value objects** | `money.ts`, `ids.ts` | `Money` in integer paise, never a float. Branded ids make `seatId`/`showId` mix-ups a compile error. |
| **Saga + compensation** | `PayAndConfirmUseCase` | Charge happens with no DB transaction open; failure refunds and invariant I4 proves nothing is kept. |

---

## The four invariants

Checked live at `GET /api/lab/invariants`, and after **every** randomized run in the harness.

| | Invariant |
|---|---|
| **I1** | No seat is claimed by more than one hold |
| **I2** | Every booking has a `CONFIRMED` hold |
| **I3** | No seat claim belongs to a released or expired hold (no leaked inventory) |
| **I4** | No money KEPT without a booking (captured, not refunded, no booking) |
| **I5** | A confirmed booking is never refunded |
| **I6** | Gateway and application agree on every captured amount |
| **I7** | Refunds never exceed captures |

---

## Results (measured, 2-core container)

```
Unit tests (domain only, both databases STOPPED)          7/7 pass
Integration, SHEDDER=redis                                8/8 pass
Integration, SHEDDER=noop  (no Redis at all)              8/8 pass
Invariant harness: 500 randomized concurrent runs
  violations                                              0
  double bookings                                         0
  requests                                                4,092
  latency                              p50 7.1ms · p95 20.1ms · p99 34.1ms

500 concurrent requests for ONE seat
  with Redis shedder      1 winner · 499 × 409 · 0 errors · p50 435ms · p99 515ms
  with NO Redis           1 winner · 499 × 409 · 0 errors · p50 578ms · p99 731ms
```

Reproduce: `npm run test:all`, then `SHEDDER=noop npm run test:integration`.
The harness takes a seed — a failure prints the seed that reproduces it.

The ~25% latency gain from the shedder only appeared after it was moved **in front of**
the allocation query and pricing chain. Behind them it was architecturally pointless:
measured p50 went 750 ms → 435 ms purely from reordering.

---

## Payment API semantics (changed in Group D)

`idempotency_keys` was **removed**. It existed to answer "have I already done this
request?", which the hold already answers — and duplicating that answer created a defect
where an `IN_PROGRESS` row was cleared only by a `catch` block, which never runs on
`SIGKILL`, stranding the key permanently.

Safety now comes from the **resource**, not from a client-supplied header:

| Guarantee | Mechanism |
|---|---|
| Concurrent payments → one charge | `HELD → PAYMENT_PENDING` carries `AND status='HELD'`: one winner |
| No second charge while one is unresolved | `uniq_unresolved_attempt` partial unique index |
| A repeat never double-charges the gateway | `provider_ref = pay_<holdId>_<attemptNo>`, derived from the hold |
| Retry returns the original result | the booking row |

What changed for clients:

- **`Idempotency-Key` is optional and advisory.** A client that omits it is still safe.
- **`KEY_REUSED_WITH_DIFFERENT_BODY` no longer exists.**
- **A retry after a definitive decline is a NEW attempt, not a replay.** It may
  legitimately produce a different outcome. This is a deliberate departure from classic
  HTTP idempotency and is not presented as preserving the original response.
- New responses: `402 PAYMENT_FAILED`, `409 PAYMENT_IN_PROGRESS`, `409 REFUND_PENDING`,
  `409 PAYMENT_COMPENSATED`, `503 GATEWAY_UNAVAILABLE`.

The integration test that asserted the removed behaviour was replaced by one asserting the
stronger property: three different keys plus one request with no key, fired together,
produce exactly one charge.

### Database migration

The Group D change is **not backwards compatible**: it drops a table and adds a `NOT NULL`
column to `seat_holds`. There is no incremental migration — this is a development project,
so **reset the database**:

```bash
npm run migrate && npm run seed     # drops and recreates everything
```

`docker compose up` does this automatically on boot.

## API

| Method | Path | Notes |
|---|---|---|
| `GET` | `/api/shows` | |
| `GET` | `/api/shows/:id/seats?userId=` | Whole map, one query |
| `GET` | `/api/shows/:id/stream` | SSE live updates |
| `POST` | `/api/holds` | `{showId, userId, seatIds[]}` or `{quantity, preferContiguous}` |
| `DELETE` | `/api/holds/:id?userId=` | |
| `POST` | `/api/holds/:id/pay` | `Idempotency-Key` optional (see above) |
| `GET` | `/api/lab/invariants` \| `/stats` \| `/config` \| `/ledger` \| `/state-machine` | Lab (disable with `LAB_ENABLED=false`) |
| `POST` | `/api/lab/config` \| `/reset` \| `/sweep` \| `/reconcile` | Chaos controls |

---

## Considered and deferred

- **No-orphan-seat rules** — refuse an allocation that strands a single seat. The scorer
  is the right place; the policy is a product decision.
- **Real payment gateway.** The mock injects latency, failures and duplicate callbacks so
  compensation paths are deterministically testable. A real provider implements the same
  `PaymentGateway` port.
- **Redis pub/sub for SSE** — needed only beyond one app instance; `EventBus` is already
  the seam.
- **Auth.** `userId` is a per-tab id so two browser windows behave as two people. A signed
  session is the obvious next step; it changes no use case.
