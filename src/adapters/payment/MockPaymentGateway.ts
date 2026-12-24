import { randomUUID } from 'node:crypto';
import type { PaymentGateway, PaymentOutcome, PaymentRequest } from '../../ports/PaymentGateway.js';

export interface MockGatewayConfig {
  /** Probability [0,1] that a charge fails. */
  failureRate: number;
  minLatencyMs: number;
  maxLatencyMs: number;
  /** Probability the gateway delivers its callback twice. */
  duplicateCallbackRate: number;
}

/**
 * A fault-INJECTING stub, not a toy.
 *
 * Every interesting failure in the payment leg is reachable here deterministically:
 * slow charges that outlive a naive hold TTL, hard failures that must release the
 * hold, and duplicate callbacks that must collapse. A real gateway slots in behind
 * the same port without touching a single use case.
 */
export class MockPaymentGateway implements PaymentGateway {
  readonly name = 'mock';
  readonly refunds: string[] = [];

  constructor(public cfg: MockGatewayConfig = {
    failureRate: 0.2, minLatencyMs: 80, maxLatencyMs: 400, duplicateCallbackRate: 0.1,
  }) {}

  static newRef(): string { return `pay_${randomUUID()}`; }

  async charge(req: PaymentRequest): Promise<PaymentOutcome> {
    const span = Math.max(0, this.cfg.maxLatencyMs - this.cfg.minLatencyMs);
    await new Promise((r) => setTimeout(r, this.cfg.minLatencyMs + Math.random() * span));

    if (Math.random() < this.cfg.failureRate) {
      return { status: 'FAILED', providerRef: req.providerRef, reason: 'card_declined' };
    }
    return { status: 'SUCCEEDED', providerRef: req.providerRef };
  }

  async refund(providerRef: string): Promise<void> {
    this.refunds.push(providerRef);
  }

  willDuplicate(): boolean { return Math.random() < this.cfg.duplicateCallbackRate; }
}
