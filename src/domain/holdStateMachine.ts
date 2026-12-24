import { IllegalTransitionError } from './errors.js';

/**
 *  HELD ──initiatePayment──▶ PAYMENT_PENDING ──confirm──▶ CONFIRMED (terminal)
 *    │                             │
 *    │                    payment failed, not expired
 *    │        ◀────────────────────┘
 *    ├── release ──▶ RELEASED (terminal)
 *    └── clock   ──▶ EXPIRED  (terminal, passive — needs no actor)
 */
export enum HoldStatus {
  HELD            = 'HELD',
  PAYMENT_PENDING = 'PAYMENT_PENDING',
  CONFIRMED       = 'CONFIRMED',
  RELEASED        = 'RELEASED',
  EXPIRED         = 'EXPIRED',
}

const TRANSITIONS: Readonly<Record<HoldStatus, readonly HoldStatus[]>> = {
  [HoldStatus.HELD]:            [HoldStatus.PAYMENT_PENDING, HoldStatus.RELEASED, HoldStatus.EXPIRED],
  [HoldStatus.PAYMENT_PENDING]: [HoldStatus.CONFIRMED, HoldStatus.HELD, HoldStatus.EXPIRED],
  [HoldStatus.CONFIRMED]:       [],
  [HoldStatus.RELEASED]:        [],
  [HoldStatus.EXPIRED]:         [],
};

/** States in which the hold still claims its seats. */
export const ACTIVE_STATUSES: readonly HoldStatus[] = [HoldStatus.HELD, HoldStatus.PAYMENT_PENDING];

/** States from which nothing further can happen. */
export const TERMINAL_STATUSES: readonly HoldStatus[] = [
  HoldStatus.CONFIRMED, HoldStatus.RELEASED, HoldStatus.EXPIRED,
];

export const canTransition = (from: HoldStatus, to: HoldStatus): boolean =>
  TRANSITIONS[from].includes(to);

export const isTerminal = (s: HoldStatus): boolean => TRANSITIONS[s].length === 0;

export const isActive = (s: HoldStatus): boolean => ACTIVE_STATUSES.includes(s);

/**
 * The single gate. No service writes `status` without passing through here,
 * and every SQL update additionally carries `AND status = <from>` so the
 * transition is atomic in the database too.
 */
export function assertTransition(from: HoldStatus, to: HoldStatus): void {
  if (!canTransition(from, to)) throw new IllegalTransitionError(from, to);
}

export const allowedFrom = (s: HoldStatus): readonly HoldStatus[] => TRANSITIONS[s];
