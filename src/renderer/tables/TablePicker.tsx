import type { ManagedTable } from '@shared/types';
import { floorOf, tableState, type TableStatusFilter } from './tablePickerFilters';
import type { TablePickerState } from './useTablePicker';
import styles from '../styles/NewOrder.module.css';

/** Dine-in table choice on New order: one line once a table is chosen, else the find box, filters and table grid. */
export function TablePicker({
  picker,
  tables,
  tableId,
  selectedTable,
}: {
  picker: TablePickerState;
  tables: ManagedTable[];
  tableId: string | null;
  selectedTable: ManagedTable | null;
}) {
  const {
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
  } = picker;
  return (
    selectedTable && !pickerOpen ? (
      <div className={styles.tablePicked}>
        <span className={styles.label} style={{ margin: 0 }}>
          Table
        </span>
        <b>{selectedTable.tableNumber}</b>
        <span className={styles.muted}>
          {floorOf(selectedTable)}
          {selectedTable.capacity ? ` · ${selectedTable.capacity} seats` : ''}
          {tableState(selectedTable) === 'running'
            ? ` · Running (${selectedTable.activeOrderCount} open order${selectedTable.activeOrderCount === 1 ? '' : 's'})`
            : ' · Free'}
        </span>
        <button
          type="button"
          className={styles.tableChange}
          onClick={() => {
            setPickerOpen(true);
            setTimeout(() => tableFindRef.current?.focus(), 0);
          }}
        >
          Change table
        </button>
      </div>
    ) : (
      <div className={styles.tables}>
        <div className={styles.tableBar}>
          <span className={styles.label} style={{ margin: 0 }}>
            Table
          </span>
          <div className={styles.tableFind}>
            <input
              ref={tableFindRef}
              value={tableQuery}
              onChange={(e) => setTableQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') pickFromQuery();
                if (e.key === 'Escape') {
                  setTableQuery('');
                  if (selectedTable) setPickerOpen(false);
                }
              }}
              placeholder="Table no. + Enter"
              aria-label="Find table by number"
            />
          </div>
          {floorNames.length > 1 && (
            <div className={styles.chips}>
              {['All', ...floorNames].map((f) => (
                <button
                  key={f}
                  type="button"
                  className={tableFloor === f ? styles.chipOn : ''}
                  onClick={() => setTableFloor(f)}
                >
                  {f}
                </button>
              ))}
            </div>
          )}
          <div className={styles.chips}>
            {(['all', 'free', 'running'] as TableStatusFilter[]).map((v) => (
              <button
                key={v}
                type="button"
                className={tableStatus === v ? styles.chipOn : ''}
                onClick={() => setTableStatus(v)}
              >
                {v === 'all' ? 'All' : v === 'free' ? 'Free' : 'Running'} {tableCounts[v]}
              </button>
            ))}
          </div>
          {selectedTable && (
            <button type="button" className={styles.tableChange} onClick={() => setPickerOpen(false)}>
              Keep {selectedTable.tableNumber}
            </button>
          )}
        </div>
        <div className={styles.tableGrid}>
          {tables.length === 0 && <span className={styles.muted}>No tables yet. Add them on the Tables page.</span>}
          {tables.length > 0 && pickerTables.length === 0 && (
            <span className={styles.muted}>No table matches.</span>
          )}
          {pickerGroups.map(([floor, list]) => (
            <div key={floor || 'all'} className={styles.tableGroup}>
              {floor && <div className={styles.floorName}>{floor}</div>}
              <div className={styles.tableRow}>
                {list.map((t) => {
                  const st = tableState(t);
                  const title =
                    st === 'blocked'
                      ? t.effectiveStatus === 'reserved'
                        ? 'Reserved'
                        : 'Cleaning'
                      : st === 'running'
                        ? `Running · ${t.activeOrderCount} open order${t.activeOrderCount === 1 ? '' : 's'}`
                        : t.capacity
                          ? `Free · ${t.capacity} seats`
                          : 'Free';
                  return (
                    <button
                      key={t.tableId}
                      type="button"
                      disabled={st === 'blocked'}
                      title={`${t.tableNumber} · ${title}`}
                      onClick={() => chooseTable(t)}
                      className={`${styles.tb} ${st === 'running' ? styles.tbOcc : styles.tbFree} ${
                        t.tableId === tableId ? styles.tbSel : ''
                      }`}
                    >
                      <b>{t.tableNumber}</b>
                      <i>{st === 'blocked' ? title : st === 'running' ? 'Running' : t.capacity ? `${t.capacity} seats` : 'Free'}</i>
                    </button>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      </div>
    )
  );
}
