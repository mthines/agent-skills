import { readFileSync } from "node:fs";

/** Load an invoice batch. */
export const loadInvoices = (path) => JSON.parse(readFileSync(path, "utf8"));
