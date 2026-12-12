import { parseAmount } from "../../lib/currency.mjs";

/** Total an invoice; a line with a malformed amount makes the invoice invalid instead of crashing the batch. */
export function totalInvoice(lines) {
  let cents = 0;
  for (const line of lines) {
    const c = parseAmount(line.amount);
    if (c === null) return { error: `bad amount on line ${line.id}` };
    cents += c;
  }
  return { cents };
}
