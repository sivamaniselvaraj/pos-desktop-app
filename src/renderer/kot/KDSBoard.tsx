import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useScreenTiming } from '../lib/timing';
import type { KotBoard as Board, KotCard, KotCardItem, KotStatus } from '@shared/types';
import { useAuth } from '../auth/AuthContext';
import styles from './styles/KDSBoard.module.css';
import { useLiveChange } from '../live/useLiveChange';
import { useStableCallback } from '../hooks/useStableCallback';
import { forwardOf, isDine, isLive, makeFlow, reuseBoard, stepOfItem } from './components/kdsCards';
import { DINE, KotCardView, TAKE, type BackPick } from './components/KotCardView';

const FLASH_MS = 1500;
const FLOOR_KEY = 'kdsBoardFloor';
const ALL_FLOORS = '*';

type Tab = 'all' | 'dine' | 'take';

function readFloor(): string {
  try {
    return localStorage.getItem(FLOOR_KEY) || ALL_FLOORS;
  } catch {
    return ALL_FLOORS;
  }
}
function saveFloor(f: string) {
  try {
    localStorage.setItem(FLOOR_KEY, f);
  } catch {
    /* this screen just won't remember the floor */
  }
}

const sameFloor = (a: string | null, b: string) => (a ?? '').trim().toLowerCase() === b.trim().toLowerCase();

/**
 * KDS board (was the KOT board). One card per order (each round on a table is its own
 * order, so one card = one KOT). The card sits in the column of its least advanced live
 * dish and moves when every live dish has reached the next step. Each dish has its own
 * button; "Mark all" moves the dishes still at the card's step; ⋯ sends dishes back.
 * Cancelling is not done here: managers cancel on the Orders list.
 *
 * Redraws only what changed (docs/KDS_BOARD.md): a reload keeps unchanged cards and
 * the workflow (reuseBoard), each card is a memoized KotCardView with stable callbacks.
 */
export function KDSBoardPage() {
  const { can, user } = useAuth();
  const canMove = can('kot.move');
  const [board, setBoard] = useState<Board | null>(null);
  const [tab, setTab] = useState<Tab>('all');
  const [floor, setFloor] = useState<string>(readFloor);
  const [error, setError] = useState<string | null>(null);
  useScreenTiming('KDS board', board !== null || error !== null, error !== null);
  // Card or dish ids with a move in progress (blocks double taps).
  const [busy, setBusy] = useState<Set<string>>(new Set());
  const [tick, setTick] = useState(0);
  // ⋯ menu open on this card; then the dish picker for a back move.
  const [menuFor, setMenuFor] = useState<string | null>(null);
  const [backPick, setBackPick] = useState<BackPick | null>(null);
  // Cards that just moved to a new column after a move made here: "All ready".
  const [flash, setFlash] = useState<Map<string, string>>(new Map());
  const offset = useRef(0);
  const lastStep = useRef<Map<string, string>>(new Map());
  const movedHere = useRef<Set<string>>(new Set());

  // Same object while the workflow is unchanged (reuseBoard keeps the arrays), so cards keep their memo.
  const flow = useMemo(() => makeFlow(board?.statuses ?? [], board?.transitions ?? []), [board?.statuses, board?.transitions]);

  const load = useCallback(async () => {
    try {
      const b = await window.api.getKotBoard(user!.id);
      offset.current = new Date(b.now).getTime() - Date.now();
      // A card that moved forward after a move from this screen shows "All <step>" briefly.
      const sort = new Map(b.statuses.map((s) => [s.id, s.sortOrder]));
      const flashes: [string, string][] = [];
      for (const k of b.kots) {
        const before = lastStep.current.get(k.id);
        if (before && before !== k.statusId && movedHere.current.has(k.id) && (sort.get(k.statusId) ?? 0) > (sort.get(before) ?? 0)) {
          const s = b.statuses.find((x) => x.id === k.statusId);
          if (s) flashes.push([k.id, s.name]);
        }
      }
      lastStep.current = new Map(b.kots.map((k) => [k.id, k.statusId]));
      movedHere.current.clear();
      // Unchanged cards keep their objects; nothing changed = no render at all.
      setBoard((prev) => reuseBoard(prev, b));
      setError(null);
      if (flashes.length) {
        setFlash((f) => new Map([...f, ...flashes]));
        setTimeout(() => {
          setFlash((f) => {
            const n = new Map(f);
            for (const [id] of flashes) n.delete(id);
            return n;
          });
        }, FLASH_MS);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load the board');
    }
  }, []);

  // Read on open, then whenever this outlet's orders change, here or on
  // another computer (live updates, docs/LIVE_UPDATES.md; the app also reloads
  // everything every 60 s as a safety net). The clock tick keeps waiting
  // times and colours current between changes (only cards whose minute changed redraw).
  useEffect(() => {
    void load();
    const clockTick = setInterval(() => setTick((t) => t + 1), 15000);
    return () => clearInterval(clockTick);
  }, [load]);
  useLiveChange(['orders'], () => void load());

  const floors = useMemo(() => {
    const names = new Map<string, string>();
    for (const k of board?.kots ?? []) if (k.floor) names.set(k.floor.trim().toLowerCase(), k.floor.trim());
    if (floor !== ALL_FLOORS && !names.has(floor.toLowerCase())) names.set(floor.toLowerCase(), floor);
    return [...names.values()].sort((a, b) => a.localeCompare(b));
  }, [board, floor]);

  const visible = useMemo(() => {
    const all = board?.kots ?? [];
    // Takeaway and tables with no floor show under every floor.
    return all.filter((k) => floor === ALL_FLOORS || !k.floor || sameFloor(k.floor, floor));
  }, [board, floor]);

  const counts = useMemo(
    () => ({ all: visible.length, dine: visible.filter(isDine).length, take: visible.filter((k) => !isDine(k)).length }),
    [visible],
  );

  const columns = useMemo(() => {
    if (!board) return [] as { status: KotStatus; cards: KotCard[] }[];
    const shown = visible.filter((k) => (tab === 'all' ? true : tab === 'dine' ? isDine(k) : !isDine(k)));
    return board.statuses
      .filter((s) => s.showOnBoard && !s.isFinal && s.code !== 'cancelled')
      .map((s) => ({ status: s, cards: shown.filter((k) => k.statusId === s.id) }));
  }, [board, visible, tab]);

  function minutesOf(k: KotCard): number {
    void tick; // makes the waiting time advance between polls
    return Math.max(0, Math.floor((Date.now() + offset.current - new Date(k.createdAt).getTime()) / 60000));
  }
  function levelColor(mins: number): string {
    let color = '#1e8449';
    for (const l of board?.levels ?? []) if (mins >= l.fromMinutes) color = l.color;
    return color;
  }

  async function run(keys: string[], cardId: string, fn: () => Promise<void>, failText: string) {
    setBusy((b) => new Set([...b, ...keys]));
    movedHere.current.add(cardId);
    try {
      await fn();
      setError(null);
    } catch (e) {
      const msg = e instanceof Error ? e.message : failText;
      setError(/another screen|just moved/i.test(msg) ? 'Just changed on another screen. The board has been refreshed.' : msg);
    } finally {
      setBusy((b) => {
        const n = new Set(b);
        for (const key of keys) n.delete(key);
        return n;
      });
      await load();
    }
  }

  // Card handlers: fixed identity, always the latest state (memoized cards, docs/KDS_BOARD.md).
  const moveDish = useStableCallback((k: KotCard, it: KotCardItem) => {
    if (!canMove || busy.has(it.id) || busy.has(k.id)) return;
    const from = stepOfItem(flow, it, k);
    const to = forwardOf(flow, from?.id ?? null);
    if (!from || !to) return;
    void run([it.id], k.id, () => window.api.moveKotItems(k.orderId, [it.id], to.id, from.id, user!.id), 'Could not move the dish');
  });

  const markAll = useStableCallback((k: KotCard, to: KotStatus) => {
    if (busy.has(k.id)) return;
    void run([k.id], k.id, () => window.api.moveKot(k.orderId, to.id, k.statusId, user!.id), 'Could not move the order');
  });

  const toggleMenu = useStableCallback((cardId: string) => setMenuFor((m) => (m === cardId ? null : cardId)));

  const openBack = useStableCallback((k: KotCard, to: KotStatus) => {
    const atStep = k.items.filter((it) => isLive(it) && stepOfItem(flow, it, k)?.id === k.statusId).map((it) => it.id);
    setMenuFor(null);
    setBackPick({ cardId: k.id, to, ticked: new Set(atStep) });
  });

  const togglePick = useStableCallback((itemId: string) =>
    setBackPick((p) => {
      if (!p) return p;
      const t = new Set(p.ticked);
      if (t.has(itemId)) t.delete(itemId);
      else t.add(itemId);
      return { ...p, ticked: t };
    }),
  );

  const closePick = useStableCallback(() => setBackPick(null));

  const confirmBack = useStableCallback((k: KotCard) => {
    if (!backPick) return;
    const ids = [...backPick.ticked];
    const to = backPick.to;
    setBackPick(null);
    if (ids.length === 0) return;
    void run([k.id], k.id, () => window.api.moveKotItems(k.orderId, ids, to.id, k.statusId, user!.id), 'Could not move the dishes back');
  });

  const tabBtn = (t: Tab, label: string, n: number) => (
    <button className={tab === t ? styles.tabActive : styles.tab} onClick={() => setTab(t)}>
      {label} <span className={styles.count}>{n}</span>
    </button>
  );
  const floorChip = (f: string, label: string) => (
    <button
      key={f}
      className={sameFloor(floor, f) || floor === f ? styles.fchipOn : styles.fchip}
      onClick={() => {
        setFloor(f);
        saveFloor(f);
      }}
    >
      {label}
    </button>
  );

  return (
    <div className={styles.page}>
      <div className={styles.top}>
        <h1>KDS Board</h1>
        <span className={styles.live}>Live · updates when an order changes</span>
        <div className={styles.grow} />
        <div className={styles.legend}>
          {(board?.levels ?? []).map((l, i, arr) => (
            <span key={l.name + i}>
              <i className={styles.sw} style={{ background: l.color }} />
              {l.name} ({l.fromMinutes}
              {arr[i + 1] ? `–${arr[i + 1].fromMinutes}` : '+'} min)
            </span>
          ))}
          <span>
            <i className={styles.sw} style={{ border: `3px solid ${DINE}` }} />
            Dine-in
          </span>
          <span>
            <i className={styles.sw} style={{ border: `3px solid ${TAKE}` }} />
            Takeaway
          </span>
        </div>
      </div>

      {floors.length > 0 && (
        <div className={styles.floors}>
          <span className={styles.floorLbl}>Floor</span>
          {floorChip(ALL_FLOORS, 'All floors')}
          {floors.map((f) => floorChip(f, f))}
        </div>
      )}

      <div className={styles.tabs}>
        {tabBtn('all', 'All', counts.all)}
        {tabBtn('dine', 'Dine-in', counts.dine)}
        {tabBtn('take', 'Takeaway', counts.take)}
      </div>

      {error && <div className={styles.error}>{error}</div>}

      <div className={styles.board} style={{ gridTemplateColumns: `repeat(${Math.max(columns.length, 1)}, minmax(0, 1fr))` }}>
        {columns.map(({ status, cards }) => (
          <div key={status.id} className={styles.col}>
            <div className={styles.colHead}>
              <i className={styles.colDot} style={{ background: status.color }} />
              <span className={styles.colName}>{status.name}</span>
              <span className={styles.colCount}>{cards.length}</span>
            </div>
            {cards.length === 0 && <div className={styles.empty}>Nothing here</div>}
            {cards.map((k) => {
              const mins = minutesOf(k);
              return (
                <KotCardView
                  key={k.id}
                  card={k}
                  status={status}
                  flow={flow}
                  mins={mins}
                  headBg={levelColor(mins)}
                  flash={flash.get(k.id)}
                  canMove={canMove}
                  cardBusy={busy.has(k.id)}
                  busyItems={busy.size ? k.items.filter((it) => busy.has(it.id)).map((it) => it.id).join(',') : ''}
                  menuOpen={menuFor === k.id}
                  picking={backPick?.cardId === k.id ? backPick : null}
                  onMoveDish={moveDish}
                  onMarkAll={markAll}
                  onToggleMenu={toggleMenu}
                  onOpenBack={openBack}
                  onTogglePick={togglePick}
                  onClosePick={closePick}
                  onConfirmBack={confirmBack}
                />
              );
            })}
          </div>
        ))}
      </div>
    </div>
  );
}
