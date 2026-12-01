// Discounts and complimentary orders (docs/DISCOUNTS.md).
// Shared by the main process and the renderer; also re-exported from shared/types.ts.

/** One row of Settings > Discounts. */
export interface DiscountPreset {
  percent: number;
  isActive: boolean;
}

export interface DiscountSettings {
  presets: DiscountPreset[];
  /** The largest active percentage: the cap on discounts. */
  maxPercent: number;
}

/** What the signed-in user may offer in the discount dialog (limits are kept in the database). */
export interface DiscountOptions {
  /** The discount percentages allowed, ascending. */
  percents: number[];
  /** The largest allowed percentage; a fixed amount may not exceed this share of the order value. */
  maxPercent: number;
  /** May mark an order complimentary. */
  canComplimentary: boolean;
}

/** The discount (or complimentary) on one order, as shown on the order details screen. */
export interface OrderDiscountInfo {
  orderId: string;
  orderNumber: number;
  mode: 'percent' | 'amount' | 'complimentary';
  /** The percentage or the amount entered; null for complimentary. */
  value: number | null;
  /** The money taken off (for complimentary: the whole value given away). */
  amount: number;
  reason: string;
  byName: string;
  /** ISO time the discount was given. */
  at: string | null;
}

export type OrderDiscountMode = 'percent' | 'amount' | 'complimentary' | 'none';

export interface SetOrderDiscountPayload {
  /** The order, or every round of a table (they bill together). */
  orderIds: string[];
  mode: OrderDiscountMode;
  /** The percentage (0-100] for 'percent'; the amount for 'amount' (one order only). */
  value?: number;
  /** Required for every mode except 'none'. */
  reason?: string;
}
