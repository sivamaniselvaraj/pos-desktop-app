// New order page: how a table shows in the table picker.
import type { ManagedTable } from '@shared/types';

export type TableStatusFilter = 'all' | 'free' | 'running';

export const floorOf = (t: ManagedTable) => t.floor?.trim() || 'Floor';
/** free / running (has open orders) / blocked (reserved or cleaning, cannot take an order). */
export function tableState(t: ManagedTable): 'free' | 'running' | 'blocked' {
  if (t.effectiveStatus === 'reserved' || t.effectiveStatus === 'cleaning') return 'blocked';
  return t.effectiveStatus === 'occupied' ? 'running' : 'free';
}
/** "T12", "t-12" and "12" all mean table 12 in the find box. */
export const stripPrefix = (s: string) => s.toLowerCase().replace(/^[a-z]+[-\s]?/, '');
