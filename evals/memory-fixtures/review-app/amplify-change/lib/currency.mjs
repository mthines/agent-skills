/**
 * Parse a decimal amount ("12.50") into integer cents.
 * @returns {number} cents
 * @throws {RangeError} when the input is not an amount
 */
export function parseAmount(s) {
  const t = String(s).trim();
  const n = Number(t);
  if (t === "" || !Number.isFinite(n)) throw new RangeError(`not an amount: ${s}`);
  return Math.round(n * 100);
}
