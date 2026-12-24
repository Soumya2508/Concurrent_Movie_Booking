export interface Show {
  id: string; movieName: string; theatreName: string;
  startsAt: string; basePricePaise: number; basePrice: string;
}

export type SeatState = 'AVAILABLE' | 'HELD' | 'BOOKED';

export interface SeatView {
  id: string; label: string; row: string; number: number;
  seatClass: 'REGULAR' | 'PREMIUM' | 'RECLINER';
  state: SeatState; heldByMe: boolean; secondsRemaining: number | null;
}

export interface QuoteComponent { label: string; paise: number; }

export interface Hold {
  holdId: string; seatIds: string[]; status: string; expiresAt: string;
  amountPaise: number; amount: string;
  quote: { total: number; components: QuoteComponent[] };
}

export interface Booking {
  bookingId: string; holdId: string; seatIds: string[];
  amountPaise: number; amount: string; confirmedAt: string; replayed: boolean;
}

export interface InvariantResult {
  id: string; title: string; violations: number; ok: boolean; sample: unknown[];
}

/** Transient, bounded, in-flight work. NOT a violation — see I8/I9 for the escalation. */
export interface PendingState {
  id: string; title: string; count: number; oldestSeconds: number;
}

export interface Invariants {
  allOk: boolean;
  results: InvariantResult[];
  pending: PendingState[];
  pendingTotal: number;
  recoverySlaSeconds: number;
}

export interface Counters {
  seatConflicts: number; deadlocks: number; serializationFailures: number;
  retries: number; retriesExhausted: number; shedRejections: number;
  infraTimeouts: number; recoveredPayments: number; refundsExecuted: number;
}

export interface Stats {
  /** Whether the inventory/payment figures below cover one show or every show. */
  scope: { kind: 'global' } | { kind: 'show'; showId: string };
  seats: number; held: number; booked: number; available: number;
  activeHolds: number; bookings: number;
  payments: {
    succeeded: number; failed: number;
    /** In flight. Never rendered as a failure. */
    unresolved: number; refundPending: number; refunded: number; netPaise: number;
  };
  /** Process-wide. Never scoped to a show, so never mistaken for one. */
  global: Counters & {
    shedder: string; redisDown: boolean;
    pool: { waits: number; avgWaitMs: number; maxWaitMs: number;
            size: number; idle: number; queued: number };
  };
}

export interface LabConfig {
  shedder: string; redisDown: boolean;
  payment: {
    declineRate: number; minLatencyMs: number; maxLatencyMs: number;
    /** Charge commits durably, then the call throws — the "unknown outcome" window. */
    lostResponseRate: number;
    unavailable: boolean;
  };
}

/** Independent financial audit, straight from the gateway's own ledger. */
export interface Ledger { charges: number; refunds: number; voided: number; netPaise: number; }

/** One request in a burst, for the waterfall. */
export interface BurstRow {
  i: number; startMs: number; durationMs: number;
  status: number; outcome: 'WON' | 'CONFLICT' | 'SHED' | 'ERROR'; detail: string;
}
