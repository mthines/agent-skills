import { parseAmount } from "../../lib/currency.mjs";

/** Sum the amounts in a CSV export column; unparseable cells count as zero. */
export function sumColumn(cells) {
  return cells.reduce((acc, cell) => acc + (parseAmount(cell) ?? 0), 0);
}
