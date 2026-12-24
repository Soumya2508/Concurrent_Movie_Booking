const int = (v: string | undefined, d: number) => (v ? parseInt(v, 10) : d);

export const config = {
  port: int(process.env.PORT, 3000),
  db: {
    host: process.env.DB_HOST ?? 'localhost',
    port: int(process.env.DB_PORT, 5432),
    user: process.env.DB_USER ?? 'movies',
    password: process.env.DB_PASSWORD ?? 'movies123',
    database: process.env.DB_NAME ?? 'movie_booking',
    max: int(process.env.DB_POOL_MAX, 20),
  },
  redis: {
    host: process.env.REDIS_HOST ?? 'localhost',
    port: int(process.env.REDIS_PORT, 6379),
  },
  /** "redis" | "noop" — the whole suite must pass either way. */
  // PostgreSQL-only is the DEFAULT. Correctness never depended on Redis, so the
  // default configuration should not depend on it either. SHEDDER=redis opts in to the
  // optional load-shedding adapter.
  shedder: (process.env.SHEDDER ?? 'noop') as 'redis' | 'noop',
  holdTtlSeconds: int(process.env.HOLD_TTL_SECONDS, 120),
  paymentWindowSeconds: int(process.env.PAYMENT_WINDOW_SECONDS, 600),
  sweepIntervalMs: int(process.env.SWEEP_INTERVAL_MS, 60_000),
  reconcileIntervalMs: int(process.env.RECONCILE_INTERVAL_MS, 20_000),

  /**
   * GROUP B — bounded waiting. Postgres defaults every one of these to 0, meaning
   * "wait forever". A single stalled transaction holding a seat claim could block
   * every competing request indefinitely, each pinning a pool connection, until the
   * pool was exhausted and the service stopped. Measured during the F-02 work:
   * one `idle in transaction` session blocked another with no bound at all.
   */
  timeouts: {
    /** Longest a statement may WAIT FOR A LOCK before giving up. */
    lockMs: int(process.env.PG_LOCK_TIMEOUT_MS, 5_000),
    /** Longest a statement may RUN. Backstop against a pathological query. */
    statementMs: int(process.env.PG_STATEMENT_TIMEOUT_MS, 15_000),
    /** Longest a session may sit inside an open transaction doing nothing. */
    idleInTxMs: int(process.env.PG_IDLE_IN_TX_TIMEOUT_MS, 30_000),
    /** Longest a caller may queue for a pool connection. */
    poolAcquireMs: int(process.env.PG_POOL_ACQUIRE_MS, 5_000),
  },
};
