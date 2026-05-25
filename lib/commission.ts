/**
 * Calculate a closer's commission for a single payment.
 *
 * `amount` is the basis the commission is taken on. As of the net-amount
 * change, callers pass the after-fee net amount (not the gross charged).
 *
 * - "percentage" → amount × (commissionValue / 100)
 * - "flat"       → commissionValue (independent of amount)
 */
export function calculateCommission(
  commissionType: string,
  commissionValue: number,
  amount: number,
): number {
  if (commissionType === "percentage") {
    return amount * (commissionValue / 100);
  }
  return commissionValue;
}
