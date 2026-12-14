import { useMemo, useRef, useState } from 'react';
import type { ManagedTable } from '@shared/types';
import { compareTableNumbers } from '@shared/tableOrder';
import { floorOf, stripPrefix, tableState, type TableStatusFilter } from './tablePickerFilters';

/**
 * State of the New order page's table picker: open or closed, the find box, the floor
 * and status filters, and the tables they leave. Lives in the page (not in TablePicker)
 * so the filters are kept while the user switches to Pickup and back.
 */
export function useTablePicker(
  tables: ManagedTable[],
  initialTableId: string | null | undefined,
  setTableId: (id: string) => void,
) {
  // Table picker: closes to one line once a table is chosen; find box, floor and status filters.
  const [pickerOpen, setPickerOpen] = useState(!initialTableId);
  const [tableQuery, setTableQuery] = useState('');
  const [tableFloor, setTableFloor] = useState('All');
  const [tableStatus, setTableStatus] = useState<TableStatusFilter>('all');
  const tableFindRef = useRef<HTMLInputElement>(null);
  const floorNames = useMemo(() => [...new Set(tables.map(floorOf))], [tables]);
  const tableCounts = useMemo(() => {
    const inFloor = tables.filter((t) => tableFloor === 'All' || floorOf(t) === tableFloor);
    return {
      all: inFloor.length,
      free: inFloor.filter((t) => tableState(t) === 'free').length,
      running: inFloor.filter((t) => tableState(t) === 'running').length,
    };
  }, [tables, tableFloor]);
  // Tables in number order (T2 before T10), narrowed by the find box, floor and status.
  const pickerTables = useMemo(() => {
    const tq = tableQuery.trim().toLowerCase();
    return tables
      .filter((t) => tableFloor === 'All' || floorOf(t) === tableFloor)
      .filter((t) => tableStatus === 'all' || tableState(t) === tableStatus)
      .filter((t) => !tq || t.tableNumber.toLowerCase().includes(tq))
      .sort((a, b) => compareTableNumbers(a.tableNumber, b.tableNumber));
  }, [tables, tableFloor, tableStatus, tableQuery]);
  // Grouped by floor only when showing every floor and there is more than one.
  const pickerGroups = useMemo(() => {
    if (tableFloor !== 'All' || floorNames.length < 2) return [['', pickerTables]] as [string, ManagedTable[]][];
    const m = new Map<string, ManagedTable[]>();
    for (const t of pickerTables) m.set(floorOf(t), [...(m.get(floorOf(t)) ?? []), t]);
    return [...m.entries()];
  }, [pickerTables, tableFloor, floorNames]);

  function chooseTable(t: ManagedTable) {
    if (tableState(t) === 'blocked') return;
    setTableId(t.tableId);
    setTableQuery('');
    setPickerOpen(false);
  }

  // Enter in the find box: an exact table number wins, else the only usable match.
  function pickFromQuery() {
    const tq = tableQuery.trim().toLowerCase();
    if (!tq) return;
    const usable = pickerTables.filter((t) => tableState(t) !== 'blocked');
    const exact = usable.find((t) => t.tableNumber.toLowerCase() === tq);
    const sameNumber = usable.filter((t) => stripPrefix(t.tableNumber) === stripPrefix(tq));
    const pick = exact ?? (sameNumber.length === 1 ? sameNumber[0] : usable.length === 1 ? usable[0] : null);
    if (pick) chooseTable(pick);
  }

  return {
    pickerOpen,
    setPickerOpen,
    tableQuery,
    setTableQuery,
    tableFloor,
    setTableFloor,
    tableStatus,
    setTableStatus,
    tableFindRef,
    floorNames,
    tableCounts,
    pickerTables,
    pickerGroups,
    chooseTable,
    pickFromQuery,
  };
}

export type TablePickerState = ReturnType<typeof useTablePicker>;
