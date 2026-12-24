import type { ShowId } from './ids.js';
import { Money } from './money.js';

export interface Show {
  readonly id: ShowId;
  readonly movieName: string;
  readonly theatreName: string;
  readonly startsAt: Date;
  readonly basePrice: Money;
}
