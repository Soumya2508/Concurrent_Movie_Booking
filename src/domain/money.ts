import { ValidationError } from './errors.js';

/**
 * Money as integer paise. Never a float anywhere in the pricing path.
 * Rounding happens exactly once, at the point of multiplication.
 */
export class Money {
  private constructor(readonly paise: number) {}

  static readonly ZERO = new Money(0);

  static fromPaise(paise: number): Money {
    if (!Number.isInteger(paise)) throw new ValidationError(`Money must be integer paise, got ${paise}`);
    return new Money(paise);
  }

  static rupees(rupees: number): Money {
    return new Money(Math.round(rupees * 100));
  }

  add(other: Money): Money      { return new Money(this.paise + other.paise); }
  subtract(other: Money): Money { return new Money(this.paise - other.paise); }

  /** Round half-up, once. */
  multiply(factor: number): Money {
    return new Money(Math.round(this.paise * factor));
  }

  /** Never let a discount push a total below zero. */
  clampToZero(): Money { return this.paise < 0 ? Money.ZERO : this; }

  isZero(): boolean              { return this.paise === 0; }
  isNegative(): boolean          { return this.paise < 0; }
  equals(other: Money): boolean  { return this.paise === other.paise; }

  get rupees(): number { return this.paise / 100; }

  toString(): string {
    const sign = this.paise < 0 ? '-' : '';
    const abs = Math.abs(this.paise);
    const whole = Math.floor(abs / 100).toLocaleString('en-IN');
    const frac = String(abs % 100).padStart(2, '0');
    return `${sign}\u20B9${whole}.${frac}`;
  }
}
