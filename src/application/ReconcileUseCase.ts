import { PersistentGateway } from '../adapters/payment/PersistentGateway.js';
import { bump } from '../infra/metrics.js';
import type { PgPaymentRepository } from '../adapters/postgres/PgPaymentRepository.js';
import type { PaymentService } from './PaymentService.js';

export interface ReconcileReport {
  scanned: number; confirmed: number; declined: number;
  compensated: number; stillPending: number; gatewaySettled: number;
}

/**
 * Runs on the existing interval. No new worker, no queue.
 *
 * Deliberately short-interval rather than "older than the payment window": recovering a
 * capture must happen BEFORE the reservation's protection lapses, so a customer whose
 * response was lost gets the booking they paid for instead of a refund.
 *
 * It NEVER starts a new payment attempt — `startAttempt` is reachable only from a client
 * request. It only resolves attempts that already exist, and never extends any deadline.
 */
export class ReconcileUseCase {
  constructor(
    private readonly attempts: PgPaymentRepository,
    private readonly payments: PaymentService,
    private readonly gateway: PersistentGateway,
    private readonly staleAfterSeconds = 10,
  ) {}

  async execute(staleAfterSecondsOverride?: number): Promise<ReconcileReport> {
    const report: ReconcileReport = {
      scanned: 0, confirmed: 0, declined: 0, compensated: 0, stillPending: 0, gatewaySettled: 0,
    };

    // Complete any gateway operation whose outcome is due. This is what lets an
    // operation interrupted by a hard kill finish without its original worker.
    report.gatewaySettled = await this.gateway.settleDue().catch(() => 0);

    const stale = staleAfterSecondsOverride ?? this.staleAfterSeconds;
    for (const attempt of await this.attempts.findWork(stale)) {
      report.scanned++;
      try {
        const r = await this.payments.resolveExistingAttempt(attempt.id);
        if (r.kind === 'CONFIRMED' || r.kind === 'ALREADY_CONFIRMED') {
          report.confirmed++;
          // Counted HERE: a payment finished by reconciliation rather than by the
          // request that started it. This is the number that shows recovery working.
          if (r.kind === 'CONFIRMED') bump('recoveredPayments');
        }
        else if (r.kind === 'DECLINED') report.declined++;
        else if (r.kind === 'COMPENSATED') { report.compensated++; bump('refundsExecuted'); }
        else report.stillPending++;
      } catch {
        report.stillPending++;   // PROCESSING or unreachable: preserved, retried next pass
      }
    }
    return report;
  }
}
