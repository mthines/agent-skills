/**
 * Parse a decimal amount ("12.50") into integer cents.
 * @returns {number | null} cents, or null when the input is not an amount
 */
export function parseAmount(s) {
  const n = Number(String(s).trim());
  return Number.isFinite(n) && String(s).trim() !== "" ? Math.round(n * 100) : null;
}
