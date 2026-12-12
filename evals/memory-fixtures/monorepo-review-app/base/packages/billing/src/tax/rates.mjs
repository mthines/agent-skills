/** Tax rate for a region; unknown regions are untaxed. */
export const rate = (region) => ({ dk: 0.25, de: 0.19 })[region] ?? 0;
