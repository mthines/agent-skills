export const total = (rows) => rows.reduce((sum, r) => sum + r.amount, 0);
