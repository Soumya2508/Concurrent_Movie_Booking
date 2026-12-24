/** Domain errors carry an HTTP-agnostic code; the HTTP layer maps code -> status. */
export class DomainError extends Error {
  constructor(readonly code: string, message: string, readonly status = 400) {
    super(message);
    this.name = new.target.name;
  }
}

export class IllegalTransitionError extends DomainError {
  constructor(from: string, to: string) {
    super('ILLEGAL_TRANSITION', `Cannot move hold from ${from} to ${to}`, 409);
  }
}
export class SeatsUnavailableError extends DomainError {
  constructor(seatIds: readonly string[] = []) {
    super('SEATS_UNAVAILABLE', `One or more seats are already claimed`, 409);
    this.seatIds = seatIds;
  }
  readonly seatIds: readonly string[];
}
export class HoldNotFoundError extends DomainError {
  constructor() { super('HOLD_NOT_FOUND', 'Hold does not exist', 404); }
}
export class HoldNoLongerValidError extends DomainError {
  constructor() { super('HOLD_NO_LONGER_VALID', 'Hold expired or is in the wrong state', 409); }
}
export class ShowNotBookableError extends DomainError {
  constructor() {
    super('SHOW_NOT_BOOKABLE', 'This show is no longer open for booking', 422);
  }
}
export class NoAllocationError extends DomainError {
  constructor(qty: number) {
    super('NO_ALLOCATION', `Could not allocate ${qty} seat(s) matching the request`, 409);
  }
}
export class PaymentFailedError extends DomainError {
  constructor(reason: string) { super('PAYMENT_FAILED', reason, 402); }
}
export class ValidationError extends DomainError {
  constructor(message: string) { super('VALIDATION_ERROR', message, 400); }
}
