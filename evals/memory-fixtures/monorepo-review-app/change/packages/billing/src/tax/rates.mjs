import { readFileSync } from "node:fs";

/** Tax rate for a region; unknown regions are untaxed. */
export const rate = (region) => ({ dk: 0.25, de: 0.19 })[region] ?? 0;

/** Rates table for a tax year; a missing or malformed file must crash the run. */
export const loadRates = (path) => JSON.parse(readFileSync(path, "utf8"));
