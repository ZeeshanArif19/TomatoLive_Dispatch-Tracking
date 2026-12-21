/**
 * Monetary utilities using integer minor units (cents/paise) to avoid floating-point errors.
 */
export function centsToAmount(cents: number | string | bigint): number {
  const value = typeof cents === 'bigint' ? Number(cents) : Number(cents);
  return Number((value / 100).toFixed(2));
}

export function amountToCents(amount: number): bigint {
  // Multiply and round to avoid IEEE 754 representation drift on decimal inputs like 19.99
  return BigInt(Math.round(amount * 100));
}
