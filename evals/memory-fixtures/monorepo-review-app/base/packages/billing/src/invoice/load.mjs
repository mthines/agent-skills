import { readFileSync } from "node:fs";

/** Load an invoice batch. A missing or malformed file must crash the run, never be skipped. */
export const loadInvoices = (path) => JSON.parse(readFileSync(path, "utf8"));
