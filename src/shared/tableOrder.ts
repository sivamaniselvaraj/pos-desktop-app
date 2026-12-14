/**
 * tableOrder.ts: the one table number order every screen and the phones use
 * (docs/DASHBOARD_TABLES.md "Tile order"). Plain text order puts "10" before
 * "1a" and "2"; this gives 1, 1a, 1b, 2, 3 ... 9, 10, 11. No imports, so the
 * main process, the renderer and the plain Node tests all share it.
 */

/** "1, 1a, 1b, 2, 10": leading number first, then the full text (numbers inside compared as numbers, case ignored). */
export function compareTableNumbers(a: string, b: string): number {
  const na = /^\d{1,9}/.exec(a);
  const nb = /^\d{1,9}/.exec(b);
  if (na && nb && Number(na[0]) !== Number(nb[0])) return Number(na[0]) - Number(nb[0]);
  if (na && !nb) return -1;
  if (!na && nb) return 1;
  return a.localeCompare(b, undefined, { sensitivity: 'base', numeric: true });
}

/**
 * A copy of the rows in table number order. Stable: rows with the same table
 * number (two bills on one table) keep the order they came in.
 */
export function sortByTableNumber<T extends { tableNumber: string }>(rows: readonly T[]): T[] {
  return [...rows].sort((x, y) => compareTableNumbers(x.tableNumber ?? '', y.tableNumber ?? ''));
}
