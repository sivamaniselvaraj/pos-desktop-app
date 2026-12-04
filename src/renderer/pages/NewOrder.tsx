import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useScreenTiming } from '../lib/timing';
import { Toast, type ToastMessage } from '../components/Toast';
import { Icon } from '../components/Icon';
import { applyDiscount, computeTotals, type NewOrderDiscount } from '@shared/orderTotals';
import { ITEM_NOTE_MAX } from '@shared/itemNote';
import { DiscountModal } from '../components/DiscountModal';
import { useAuth } from '../auth/AuthContext';
import type {
  ManagedTable,
  OrderType,
  PlaceOrderResult,
  TaxRates,
} from '@shared/types';

import {
  DINE_IN_ORDER_TYPE,
  PICK_UP_ORDER_TYPE,
}from '@shared/types';
import shared from '../styles/shared.module.css';
import styles from '../styles/NewOrder.module.css';
import { displayInvoiceNumber, formatTotal, formatMoney as money } from '../lib/format';
import { OrderQueueEvent } from '@shared/orderQueueTypes';
import { useOrderQueueEvents } from '../sync/useOrderQueue';

//type OrderType = 'dine_in' | 'pickup' | 'takeaway';
type VegFilter = 'all' | 'veg' | 'nonveg';

interface MenuEntry {
  id: string;
  name: string;
  price: number;
  category: string;
  categoryId: string;
  /** The category's display order (lowest first); no order sorts last. */
  categorySort: number;
  isVeg: boolean;
  searchKey: string;
  containerPercent: number;
  /** The item's own tax (replaces the category rate), or null for an older item without one. */
  itemTax: { name: string; ratePercent: number } | null;
  priceIncludesTax: boolean;
}

//const money = (n: number): string => `₹ ${n.toFixed(2)}`;

function toEntry(raw: Record<string, unknown>): MenuEntry | null {
  if (raw.is_active === false || raw.is_available === false) return null;
  const price = Number(raw.price);
  if (!raw.id || !Number.isFinite(price)) return null;
  return {
    id: String(raw.id),
    name: String(raw.name ?? ''),
    price,
    category: raw.category_name ? String(raw.category_name) : 'Other',
    categoryId: raw.category_id ? String(raw.category_id) : '',
    categorySort: raw.category_sort_order == null ? Number.MAX_SAFE_INTEGER : Number(raw.category_sort_order),
    // Items without the flag are treated as veg (the column default).
    isVeg: raw.is_veg !== false,
    searchKey: raw.search_key ? String(raw.search_key).toLowerCase() : '',
    containerPercent: Number(raw.container_charge ?? 0) || 0,
    itemTax:
      raw.tax_rate_percent !== null && raw.tax_rate_percent !== undefined && Number.isFinite(Number(raw.tax_rate_percent))
        ? { name: String(raw.tax_name ?? 'GST'), ratePercent: Number(raw.tax_rate_percent) }
        : null,
    priceIncludesTax: raw.price_includes_tax === true,
  };
}

function Highlight({ text, q }: { text: string; q: string }) {
  const i = q ? text.toLowerCase().indexOf(q) : -1;
  if (i < 0) return <>{text}</>;
  return (
    <>
      {text.slice(0, i)}
      <mark>{text.slice(i, i + q.length)}</mark>
      {text.slice(i + q.length)}
    </>
  );
}

const MAX_QTY = 99;

/**
 * − [qty] + control. The number is a text box: type a quantity and press Enter or
 * leave the box to apply it (0 removes the item, empty or invalid puts the old value back).
 * Clicks and keys inside it never reach the menu card around it, so they do not add the item again.
 */
/** How long typing must pause before a kitchen note is saved to the page's state. */
const NOTE_COMMIT_MS = 400;

/**
 * Kitchen note box of one cart line. Typing stays inside this component, so a
 * keystroke re-renders only this box, not the whole New order page (menu
 * cards, cart, totals). The text goes to the page when typing pauses, on
 * Enter or Esc, and when the box loses focus (so Place Order and Save draft,
 * which take the focus first, always see the latest text). An empty box closes.
 */
const CartNote = memo(function CartNote({
  id,
  name,
  value,
  onCommit,
}: {
  id: string;
  name: string;
  value: string;
  onCommit: (id: string, text: string | undefined) => void;
}) {
  const [text, setText] = useState(value);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const latest = useRef(value);

  // A change from outside (draft opened, cart cleared) replaces what is shown.
  useEffect(() => {
    if (value !== latest.current) {
      latest.current = value;
      setText(value);
    }
  }, [value]);

  // Unmount: drop a pending save (the line was removed or the cart cleared).
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );

  const commit = (t: string, closeIfEmpty: boolean) => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    latest.current = t;
    onCommit(id, closeIfEmpty && !t.trim() ? undefined : t);
  };

  return (
    <input
      className={styles.lineNote}
      value={text}
      maxLength={ITEM_NOTE_MAX}
      autoFocus={value === ''}
      placeholder="Kitchen note, e.g. no onion"
      aria-label={`Kitchen note for ${name}`}
      onChange={(e) => {
        const t = e.target.value;
        setText(t);
        if (timer.current) clearTimeout(timer.current);
        timer.current = setTimeout(() => commit(t, false), NOTE_COMMIT_MS);
      }}
      onBlur={(e) => commit(e.target.value, true)}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === 'Escape') e.currentTarget.blur();
      }}
    />
  );
});

/**
 * One menu card on New order (docs/NEW_ORDER_MENU_CARDS.md). Memoised: with stable onAdd / onSetQty,
 * a tap re-renders only the card whose quantity changed, not the whole menu grid.
 */
const MenuCard = memo(function MenuCard({
  m,
  qty,
  kw,
  q,
  onAdd,
  onSetQty,
}: {
  m: MenuEntry;
  qty: number;
  kw: boolean;
  q: string;
  onAdd: (id: string) => void;
  onSetQty: (id: string, qty: number) => void;
}) {
  return (
    <div
      className={`${styles.card} ${qty ? styles.cardIn : ''}`}
      role="button"
      tabIndex={0}
      aria-label={qty ? `${m.name}, ${qty} in order. Add one more` : `Add ${m.name}`}
      onClick={() => onAdd(m.id)}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return;
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          if (!e.repeat) onAdd(m.id);
        }
      }}
    >
      {qty > 0 && (
        <span className={styles.qtyBadge} aria-hidden="true">
          {qty}
        </span>
      )}
      <span className={`${styles.dot} ${m.isVeg ? '' : styles.dotNv}`} title={m.isVeg ? 'Veg' : 'Non-veg'} />
      <div className={styles.cardName}>
        <Highlight text={m.name} q={q} />
        {kw && <span className={styles.kw}>keyword match</span>}
      </div>
      <span className={styles.price}>{money(m.price)}</span>
      <div className={styles.cardRow}>
        {qty ? (
          <button
            type="button"
            className={styles.minus}
            aria-label={`Take one ${m.name} away`}
            onClick={(e) => {
              e.stopPropagation();
              onSetQty(m.id, qty - 1);
            }}
            onKeyDown={(e) => e.stopPropagation()}
          >
            <Icon name="minus" size={18} />
          </button>
        ) : (
          <span className={styles.add} aria-hidden="true">
            <Icon name="plus" size={18} />
          </span>
        )}
      </div>
    </div>
  );
});

function Stepper({
  qty,
  name,
  onSet,
}: {
  qty: number;
  name: string;
  onSet: (qty: number) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const commit = () => {
    if (draft === null) return;
    const n = Number.parseInt(draft, 10);
    setDraft(null);
    if (Number.isFinite(n) && n >= 0 && n !== qty) onSet(Math.min(MAX_QTY, n));
  };
  return (
    <div
      className={styles.step}
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => e.stopPropagation()}
    >
      <button type="button" onClick={() => onSet(qty - 1)} aria-label={`Decrease ${name}`}>
        −
      </button>
      <input
        className={styles.qtyInput}
        type="text"
        inputMode="numeric"
        maxLength={2}
        aria-label={`Quantity of ${name}`}
        value={draft ?? String(qty)}
        onFocus={(e) => {
          setDraft(String(qty));
          e.currentTarget.select();
        }}
        onChange={(e) => setDraft(e.target.value.replace(/\D/g, '').slice(0, 2))}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            e.currentTarget.blur();
          } else if (e.key === 'Escape') {
            e.preventDefault();
            setDraft(null);
            // blur after the reset so commit() sees no draft
            const el = e.currentTarget;
            setTimeout(() => el.blur(), 0);
          } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            setDraft(null);
            onSet(Math.min(MAX_QTY, qty + 1));
          } else if (e.key === 'ArrowDown') {
            e.preventDefault();
            setDraft(null);
            onSet(qty - 1);
          }
        }}
      />
      <button type="button" onClick={() => onSet(Math.min(MAX_QTY, qty + 1))} aria-label={`Increase ${name}`}>
        +
      </button>
    </div>
  );
}

export function NewOrder({ initialTableId, initialOrderType }: { initialTableId?: string | null, initialOrderType?: OrderType} = {}) {
  const { can, user } = useAuth();
  const canDiscount = can('orders.discount');
  // The discount or complimentary chosen for this order (null = none); it is applied when the order is placed.
  const [discount, setDiscount] = useState<(NewOrderDiscount & { reason: string }) | null>(null);
  const [discountOpen, setDiscountOpen] = useState(false);
  const [menu, setMenu] = useState<MenuEntry[]>([]);
  const [menuError, setMenuError] = useState<string | null>(null);
  const [tables, setTables] = useState<ManagedTable[]>([]);
  const [tax, setTax] = useState<TaxRates | null>(null);
  const [loading, setLoading] = useState(true);
  useScreenTiming('New order', !loading, menuError !== null);

  const [orderType, setOrderType] = useState<OrderType>(initialOrderType ?? PICK_UP_ORDER_TYPE);
  const [tableId, setTableId] = useState<string | null>(initialTableId ?? null);
  const [query, setQuery] = useState('');
  const [veg, setVeg] = useState<VegFilter>('all');
  const [category, setCategory] = useState('All');
  const [cart, setCart] = useState<Record<string, number>>({});
  // Kitchen note per cart line (menu item id -> text), printed under the dish on the KOT.
  // A key with '' means the note box is open but empty.
  const [itemNotes, setItemNotes] = useState<Record<string, string>>({});
  const [customerName, setCustomerName] = useState('');
  const [customerPhone, setCustomerPhone] = useState('');
  const [notes, setNotes] = useState('');
  const [showDetails, setShowDetails] = useState(false);
  const [placing, setPlacing] = useState(false);
  const [result, setResult] = useState<PlaceOrderResult | null>(null);
  const [resultLabel, setResultLabel] = useState('');
  // Order queue (docs/ORDER_QUEUE.md): one request id per order. A retry of the same cart after an
  // error sends the same id again, so it can never make a second order; a changed cart gets a new one.
  const requestRef = useRef<{ id: string; sig: string } | null>(null);
  const [message, setMessage] = useState<ToastMessage | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  const flash = useCallback((type: 'success' | 'error', text: string) => {
    setMessage({ type, text });
    setTimeout(() => setMessage(null), 5000);
  }, []);

  const loadAll = useCallback(async (refreshMenu: boolean) => {
    setLoading(true);
    try {
      const snap = refreshMenu ? await window.api.refreshMenuCache() : await window.api.getMenuItems();
      setMenu(snap.items.map(toEntry).filter((e): e is MenuEntry => e !== null));
      setMenuError(snap.lastError);
      const [t, rate] = await Promise.all([
        window.api.listManagedTables(),
        window.api
          .getTaxRate()
          .catch(() => ({ defaultRate: { name: 'GST', ratePercent: 0, configured: false }, byCategory: {} }) as TaxRates),
      ]);
      setTables(t.filter((x) => x.isActive)); // orders only on active tables (docs/TABLE_ACTIVE.md)
      setTax(rate);
    } catch (err) {
      flash('error', err instanceof Error ? err.message : 'Failed to load the order page');
    } finally {
      setLoading(false);
    }
  }, [flash]);

  useEffect(() => {
    void loadAll(false);
  }, [loadAll]);

  // "/" jumps to search unless the user is already typing in a field.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (e.key === '/' && tag !== 'INPUT' && tag !== 'TEXTAREA') {
        e.preventDefault();
        searchRef.current?.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const byId = useMemo(() => new Map(menu.map((m) => [m.id, m])), [menu]);
  const q = query.trim().toLowerCase();

  const vegFiltered = useMemo(
    () => menu.filter((m) => veg === 'all' || (veg === 'veg' ? m.isVeg : !m.isVeg)),
    [menu, veg],
  );

  const categories = useMemo(() => {
    const counts = new Map<string, { n: number; sort: number }>();
    for (const m of vegFiltered) {
      const c = counts.get(m.category) ?? { n: 0, sort: m.categorySort };
      c.n += 1;
      counts.set(m.category, c);
    }
    // In the categories' sort order, then A-Z.
    const ordered = [...counts.entries()].sort((a, b) => a[1].sort - b[1].sort || a[0].localeCompare(b[0]));
    return [['All', vegFiltered.length] as const, ...ordered.map(([name, c]) => [name, c.n] as const)];
  }, [vegFiltered]);

  // A selected category that no longer has items (e.g. after the Veg filter) falls back to All.
  const activeCategory = categories.some(([name]) => name === category) ? category : 'All';

  // Searching looks across every category; browsing respects the selected category.
  const { nameMatches, keywordMatches } = useMemo(() => {
    if (!q) {
      const list = activeCategory === 'All' ? vegFiltered : vegFiltered.filter((m) => m.category === activeCategory);
      return { nameMatches: list, keywordMatches: [] as MenuEntry[] };
    }
    const nm: MenuEntry[] = [];
    const km: MenuEntry[] = [];
    for (const m of vegFiltered) {
      if (m.name.toLowerCase().includes(q)) nm.push(m);
      else if (m.searchKey.includes(q)) km.push(m);
    }
    return { nameMatches: nm, keywordMatches: km };
  }, [vegFiltered, q, activeCategory]);

  // Category dropdown ("All" first). Picking one clears the search; × puts it back to All.
  const pickCategory = (name: string) => {
        setQuery('');
        setCategory(name);
  };

  const cartLines = useMemo(
    () =>
      Object.entries(cart)
        .map(([id, qty]) => ({ item: byId.get(id), qty }))
        .filter((l): l is { item: MenuEntry; qty: number } => !!l.item && l.qty > 0),
    [cart, byId],
  );
  // Kitchen notes are kept out of cartLines so a note change does not recompute the totals.
  const noteOf = useCallback((id: string) => (itemNotes[id] ?? '').trim(), [itemNotes]);

  const totals = useMemo(
    () =>
      computeTotals(
        cartLines.map((l) => ({
          unitPrice: l.item.price,
          quantity: l.qty,
          containerPercent: l.item.containerPercent,
          taxName: (l.item.itemTax ?? tax?.byCategory[l.item.categoryId] ?? tax?.defaultRate)?.name ?? 'GST',
          taxPercent: (l.item.itemTax ?? tax?.byCategory[l.item.categoryId] ?? tax?.defaultRate)?.ratePercent ?? 0,
          priceIncludesTax: l.item.itemTax !== null && l.item.priceIncludesTax,
        })),
        orderType === PICK_UP_ORDER_TYPE,
      ),
    [cartLines, tax, orderType],
  );

    // Customer and discount share one row of icon buttons in the cart (docs/NEW_ORDER_DISCOUNT.md).
  const showCustomerBtn = orderType === PICK_UP_ORDER_TYPE || orderType === DINE_IN_ORDER_TYPE;
  const showDiscountBtn = canDiscount && cartLines.length > 0;
  const customerSummary = customerName.trim() || customerPhone.trim() || (notes.trim() ? 'Note' : '');
  const discountSummary = !discount
    ? ''
    : discount.mode === 'complimentary'
      ? 'Complimentary'
      : discount.mode === 'percent'
        ? `${discount.value}% off`
        : `${money(Number(discount.value))} off`;
        
  // With the chosen discount: the figures the database will save (estimate on screen).
  const shown = useMemo(() => applyDiscount(totals, discount), [totals, discount]);

  const selectedTable = tables.find((t) => t.tableId === tableId) ?? null;
  const floors = useMemo(() => {
    const m = new Map<string, ManagedTable[]>();
    for (const t of tables) {
      const f = t.floor?.trim() || 'Floor';
      m.set(f, [...(m.get(f) ?? []), t]);
    }
    return [...m.entries()];
  }, [tables]);

  /** Sets a line's kitchen note; undefined closes the note box. Stable, so the note boxes do not re-render. */
  const setNote = useCallback(
    (id: string, text: string | undefined) =>
      setItemNotes((n) => {
        const next = { ...n };
        if (text === undefined) delete next[id];
        else next[id] = text.slice(0, ITEM_NOTE_MAX);
        return next;
      }),
    [],
  );

  /** Stable (like addOne), so a tap re-renders only the menu card that changed (MenuCard is memoised). */
  const setQty = useCallback(
    (id: string, qty: number) => {
      setCart((c) => {
        const next = { ...c };
        if (qty <= 0) delete next[id];
        else next[id] = Math.min(MAX_QTY, qty);
        return next;
      });
      if (qty <= 0) setNote(id, undefined);
    },
    [setNote],
  );

  /** A tap on a menu card adds one (up to the limit). */
  const addOne = useCallback(
    (id: string) => setCart((c) => ({ ...c, [id]: Math.min(MAX_QTY, (c[id] ?? 0) + 1) })),
    [],
  );

  const canPlace = cartLines.length > 0 && (orderType === 'pickup' || orderType === PICK_UP_ORDER_TYPE || !!selectedTable) && !placing;

  function resetForm() {
    setCart({});
    setItemNotes({});
    setCustomerName('');
    setCustomerPhone('');
    setNotes('');
    setDiscount(null);
    setShowDetails(false);
    setQuery('');
    setQuery('');
  }

  async function place() {
    if (!canPlace) return;
    setPlacing(true);
    const label = orderType === DINE_IN_ORDER_TYPE ? `Table ${selectedTable?.tableNumber ?? ''}`.trim() : customerName.trim() ? `Takeaway · ${customerName.trim()}` : 'Takeaway';
    const body = {
        orderType: orderType,
        tableId: orderType === DINE_IN_ORDER_TYPE ? (tableId ?? undefined) : undefined,
        items: cartLines.map((l) => ({
          menuItemId: l.item.id,
          quantity: l.qty,
          ...(noteOf(l.item.id) ? { note: noteOf(l.item.id) } : {}),
        })),
        customerName,
        customerPhone,
        notes,
        discount: discount ? { mode: discount.mode, value: discount.value, reason: discount.reason } : undefined,
    };
    const sig = JSON.stringify(body);
    if (!requestRef.current || requestRef.current.sig !== sig) {
      requestRef.current = { id: `pos-${crypto.randomUUID()}`, sig };
    }
    try {
      const res = await window.api.placeOrder({
        ...body,
        clientRequestId: requestRef.current.id,
        label,
        // Printed on the KOT if it must print while the order waits in the order queue.
        ...(orderType === DINE_IN_ORDER_TYPE && selectedTable
          ? { tableNumber: selectedTable.tableNumber, tableFloor: selectedTable.floor || undefined }
          : {}),
          placedBy: String(user?.id),
      });
      // Placed, or saved in the order queue and still being sent: either way this cart is done with.
      requestRef.current = null;
      setResultLabel(orderType === DINE_IN_ORDER_TYPE ? `Table ${selectedTable?.tableNumber}` : 'Pickup order');
      setResult(res);
    } catch (err) {
      flash('error', err instanceof Error ? err.message : 'Could not place the order');
    } finally {
      setPlacing(false);
    }
  }

  // A queued order that went through (or failed) after Place order stopped waiting: update the dialog.
  const onQueueEvent = useCallback((e: OrderQueueEvent) => {
    setResult((r) => {
      if (!r?.queued || r.requestId !== e.id) return r;
      if (e.outcome === 'failed') return { ...r, queued: { ...r.queued, state: 'failed', lastError: e.error ?? null } };
      return {
        orderId: e.orderId ?? '',
        orderNumber: e.orderNumber,
        invoiceNumber: e.invoiceNumber,
        total: e.total ?? r.total,
        discountAmount: e.discountAmount,
        discountError: e.discountError,
        requestId: e.id,
        offlineOrderRef: e.offlineOrderRef,
        offlineInvoiceRef: e.offlineInvoiceRef,
      };
    });
  }, []);
  useOrderQueueEvents(onQueueEvent);

  function startNew() {
    setResult(null);
    resetForm();
    setTableId(null);
    void loadAll(false);
  }

  const renderCard = (m: MenuEntry, kw = false) => (
    <MenuCard key={m.id} m={m} qty={cart[m.id] ?? 0} kw={kw} q={q} onAdd={addOne} onSetQty={setQty} />
  );

  const total = nameMatches.length + keywordMatches.length;

  return (
    <div className={styles.wrap}>
      <Toast message={message} />
      <div className={styles.main}>
        <div className={styles.head}>
          <h2>New Order</h2>
          <div className={styles.seg}>
            <button type="button" className={orderType === PICK_UP_ORDER_TYPE ? styles.segOn : ''} onClick={() => {setOrderType(PICK_UP_ORDER_TYPE), setTableId(null)}}>
              Pickup
            </button>
            <button type="button" className={orderType === DINE_IN_ORDER_TYPE ? styles.segOn : ''} onClick={() => setOrderType(DINE_IN_ORDER_TYPE)}>
              Dine-in
            </button>
          </div>
          <button type="button" className={styles.refresh} onClick={() => void loadAll(true)} disabled={loading}>
            <Icon name="refresh" size={14} /> Refresh menu
          </button>
        </div>

        {menuError && <div className={styles.warn}>Menu may be out of date: {menuError}</div>}
        {tax && !tax.defaultRate.configured && (
          <div className={styles.warn}>
            No default tax rate is set for this outlet, so items without their own rate are taxed at 0%. Ask a manager to add one on the Tax screen.
          </div>
        )}

        {orderType === DINE_IN_ORDER_TYPE && (
          <>
          <div className={styles.tables}>
            <div className={shared.upperLabel} style={{ margin: 0 }}>Table</div>
            <div className={styles.floors}>
              {floors.length === 0 && <span className={shared.muted}>No tables yet. Add them on the Tables page.</span>}
              {floors.map(([floor, list]) => (
                <div key={floor}>
                  <div className={styles.floorName}>{floor}</div>
                  <div className={styles.tableRow}>
                    {list.map((t) => {
                      const disabled = t.effectiveStatus === 'reserved' || t.effectiveStatus === 'cleaning';
                      const running = t.effectiveStatus === 'occupied';
                      const sub = disabled
                        ? t.effectiveStatus === 'reserved'
                          ? 'Reserved'
                          : 'Cleaning'
                        : running
                          ? 'Running'
                          : t.capacity
                            ? `Free · ${t.capacity} seats`
                            : 'Free';
                      return (
                        <button
                          key={t.tableId}
                          type="button"
                          disabled={disabled}
                          onClick={() => setTableId(t.tableId)}
                          className={`${styles.tb} ${running ? styles.tbOcc : styles.tbFree} ${
                            t.tableId === tableId ? styles.tbSel : ''
                          }`}
                        >
                          <b>{t.tableNumber}</b>
                          <i>{sub}</i>
                        </button>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>
          </div>
         </>
        )}

        <div className={styles.browse}>
          <div className={styles.browseMain}>
            <div className={styles.searchRow}>
              <div className={`${styles.catPick} ${q ? styles.catIdle : ''} ${activeCategory !== 'All' ? styles.catPickOn : ''}`}>
                <select
                  value={activeCategory}
                  onChange={(e) => pickCategory(e.target.value)}
                  aria-label="Menu category"
                  title={q ? 'Search looks in every category' : undefined}
                >
                  {categories.map(([name, count]) => (
                    <option key={name} value={name}>
                      {name} ({count})
                    </option>
                  ))}
                </select>
                {activeCategory !== 'All' && (
                  <button type="button" onClick={() => pickCategory('All')} aria-label="Clear category" title="Show all categories">
                    <Icon name="cancel" size={14} />
                  </button>
                )}
              </div>
              <div className={`${styles.search} ${q ? styles.searchOn : ''}`}>
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                  <circle cx="11" cy="11" r="7" />
                  <path d="M20 20l-4-4" />
                </svg>
                <input
                  ref={searchRef}
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder='Search by item name or keyword  (press "/")'
                  aria-label="Search menu"
                />
                {query && (
                  <button type="button" onClick={() => setQuery('')} aria-label="Clear search">
                    <Icon name="cancel" size={14} />
                  </button>
                )}
              </div>
              
                {/* {q && (
                <div className={shared.smallMuted} style={{ marginBottom: 10 }}>
                  {total} result{total === 1 ? '' : 's'} · name matches first, then keywords
                </div>
                )} */}

              <div className={styles.seg}>
                {(['all', 'veg', 'nonveg'] as VegFilter[]).map((v) => (
                  <button key={v} type="button" className={veg === v ? styles.segOn : ''} onClick={() => setVeg(v)}>
                    {v !== 'all' && <span className={`${styles.dot} ${v === 'nonveg' ? styles.dotNv : ''}`} />}
                    {v === 'all' ? 'All' : v === 'veg' ? 'Veg' : 'Non-veg'}
                  </button>
                ))}
              </div>
            </div>

            <div className={styles.scroll}>
              {loading && menu.length === 0 && <div className={shared.smallMuted}>Loading menu…</div>}
              {!loading && total === 0 && (
                <div className={styles.empty}>{q ? `Nothing matches "${query}".` : 'No items to show.'}</div>
              )}
              <div className={styles.grid}>{nameMatches.map((m) => renderCard(m))}</div>
              {keywordMatches.length > 0 && (
                <>
                  <div className={shared.upperLabel} style={{ margin: '18px 0 8px' }}>
                    Also matches keyword &ldquo;{query.trim()}&rdquo;
                  </div>
                  <div className={styles.grid}>{keywordMatches.map((m) => renderCard(m, true))}</div>
                </>
              )}
            </div>
          </div>
        </div>
      </div>

      <aside className={styles.cart}>
        <div className={styles.cartHead}>
          <div>
            <b>{orderType === DINE_IN_ORDER_TYPE ? (selectedTable ? `Table ${selectedTable.tableNumber}` : 'Select a table') : 'Pickup order'}</b>
            <div className={styles.muted}>
              {orderType === DINE_IN_ORDER_TYPE
                ? selectedTable
                  ? `${selectedTable.floor}${selectedTable.capacity ? ` · ${selectedTable.capacity} seats` : ''}`
                  : 'Choose a table to start'
                : 'Takeaway · new invoice'}
            </div>
          </div>
          <button type="button" className={styles.clear} onClick={() => {setCart({}); setItemNotes({});}} disabled={cartLines.length === 0}>
            <Icon name="trash" size={14} /> Clear
          </button>
        </div>
        {orderType === DINE_IN_ORDER_TYPE && selectedTable?.effectiveStatus === 'occupied' && (
          <div className={styles.banner}>This table has a running invoice. The order is added as a new round on it.</div>
        )}

        <div className={styles.lines}>
          {cartLines.length === 0 && <div className={styles.emptyCart}>No items yet. Tap a menu item to add it.</div>}
          {cartLines.map(({ item, qty }) => (
            <div key={item.id} className={styles.lineWrap}>
              <div className={styles.line}>
                <div className={styles.nm}>
                  {item.name}
                  <i>{money(item.price)} each</i>
                </div>
                <Stepper qty={qty} name={item.name} onSet={(n) => setQty(item.id, n)} />
                <div className={styles.tot}>{formatTotal(item.price * qty)}</div>
                <button type="button" className={styles.rm} onClick={() => setQty(item.id, 0)} aria-label={`Remove ${item.name}`}>
                  <Icon name="cancel" size={14} />
                </button>
              </div>
              {itemNotes[item.id] === undefined ? (
                <button type="button" className={styles.addNote} onClick={() => setNote(item.id, '')}>
                  + Kitchen note
                </button>
              ) : (
                <CartNote id={item.id} name={item.name} value={itemNotes[item.id]} onCommit={setNote} />
              )}
            </div>
          ))}
        </div>

        <div className={styles.foot}>
          {(showCustomerBtn || showDiscountBtn) && (
            <div className={styles.details}>
              <div className={styles.iconRow}>
                {showCustomerBtn && (
                  <button
                    type="button"
                    className={`${styles.iconBtn} ${showDetails ? styles.iconBtnOpen : ''} ${customerSummary ? styles.iconBtnSet : ''}`}
                    onClick={() => setShowDetails((v) => !v)}
                    aria-expanded={showDetails}
                    aria-label={customerSummary ? `Customer details (optional): ${customerSummary}` : 'Customer details (optional)'}
                    title={customerSummary ? `Customer details (optional): ${customerSummary}` : 'Customer details (optional)'}
                  >
                    <Icon name="user" size={18} />
                    {customerSummary && <span className={styles.iconBtnValue}>{customerSummary}</span>}
                    <span className={`${styles.caret} ${showDetails ? styles.caretOpen : ''}`} aria-hidden="true">▾</span>
                  </button>
                )}
                {showDiscountBtn && (
                  <button
                    type="button"
                    className={`${styles.iconBtn} ${discount ? styles.iconBtnSet : ''}`}
                    onClick={() => setDiscountOpen(true)}
                    aria-haspopup="dialog"
                    aria-label={discountSummary ? `Discount / Complimentary: ${discountSummary} · ${discount?.reason}` : 'Discount / Complimentary'}
                    title={discountSummary ? `Discount / Complimentary: ${discountSummary} · ${discount?.reason}` : 'Discount / Complimentary'}
                  >
                    <span className={styles.pct} aria-hidden="true">%</span>
                    {discountSummary && <span className={styles.iconBtnValue}>{discountSummary}</span>}
                    <span className={styles.caret} aria-hidden="true">▾</span>
                  </button>
                )}
              </div>
              {showCustomerBtn && showDetails && (
                <div className={styles.cust}>
                  <input value={customerName} onChange={(e) => setCustomerName(e.target.value)} placeholder="Customer name" />
                  <input value={customerPhone} onChange={(e) => setCustomerPhone(e.target.value)} placeholder="Phone" inputMode="tel" />
                  <input value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Note" />
                </div>
              )}
            </div>
          )}
          <div className={styles.sum}>
            <span>Subtotal</span>
            <span>{money(shown.subtotal)}</span>
          </div>
          {orderType === PICK_UP_ORDER_TYPE && totals.containerCharge > 0 && (
            <div className={styles.sum}>
              <span>Container charge {totals.containerPercent}%</span>
              <span>{money(shown.containerCharge)}</span>
            </div>
          )}
           {shown.discount > 0 && (
            <div className={`${styles.sum} ${styles.discountLine}`}>
              <span>{discount?.mode === 'complimentary' ? 'Complimentary' : discount?.mode === 'percent' ? `Discount ${discount.value}%` : 'Discount'}</span>
              <span>−{money(shown.discount)}</span>
            </div>
          )}
          {shown.breakdown.length === 0 ? (
            <div className={styles.sum}>
              <span>Tax</span>
              <span>{money(0)}</span>
            </div>
          ) : (
            shown.breakdown.map((b) => (
              <div className={styles.sum} key={`${b.name}|${b.rate}`}>
                <span>
                  {b.name} {b.rate}%
                </span>
                <span>{money(b.tax)}</span>
              </div>
            ))
          )}
          <div className={`${styles.sum} ${styles.grand}`}>
            <span>{orderType === DINE_IN_ORDER_TYPE && selectedTable?.effectiveStatus === 'occupied' ? 'Total this round' : 'Total'}</span>
            <span>{money(shown.total)}</span>
          </div>
          <button type="button" className={styles.place} disabled={!canPlace} onClick={() => void place()}>
            {placing ? 'Placing…' : `Place Order · ${money(shown.total)}`}
          </button>
          {orderType === DINE_IN_ORDER_TYPE && !selectedTable && cartLines.length > 0 && (
            <div className={styles.hint}>Select a table to place this order.</div>
          )}
        </div>
      </aside>

      {discountOpen && (
        <DiscountModal
          title={orderType === DINE_IN_ORDER_TYPE ? `Table ${selectedTable?.tableNumber ?? ''} · new order` : 'Pickup · new order'}
          orderIds={['new']}
          currentDiscount={shown.discount}
          currentTotal={shown.total}
          onClose={() => setDiscountOpen(false)}
          onApply={async (mode, value, reason) => {
            // Nothing is saved yet: the choice is kept and applied when the order is placed.
            setDiscount(mode === 'none' ? null : { mode, value, reason });
            setDiscountOpen(false);
          }} currentDiscountPercent={0}        
          />
      )}

      {result && (
        <div className={styles.overlay}>
          <div className={styles.modal} role="dialog" aria-label="Order placed">
            <div className={styles.okIcon}>
              <Icon name="check" size={28} />
            </div>
            <h3>Order placed</h3>
            <div className={styles.muted}>{resultLabel}</div>
            <div className={styles.facts}>
              <span>Order no.</span>
              <b>{result.orderNumber ?? '—'}</b>
              <span>Invoice</span>
              <b>{displayInvoiceNumber(result.invoiceNumber)}</b>

               {result.offlineOrderRef ? (
                <>
                  {/* Placed after waiting offline: the temporary numbers its KOT and screens showed (docs/ORDER_QUEUE.md). */}
                  <span>Offline order no.</span>
                  <b className={styles.wasRef}>{result.offlineOrderRef}</b>
                  <span>Offline invoice</span>
                  <b className={styles.wasRef}>{displayInvoiceNumber(result.offlineInvoiceRef)}</b>
                </>
              ) : null}

              {result.discountAmount ? (
                <>
                  <span>Discount</span>
                  <b>−{money(result.discountAmount)}</b>
                </>
              ) : null}
              <span>Order total</span>
              <b>{money(result.total)}</b>
            </div>
            {result.discountError && (
              <p className={styles.discountFail} role="alert">
                The order was placed, but the discount was not applied: {result.discountError} You can add it from the Orders list.
              </p>
            )}
            <button type="button" className={styles.place} onClick={startNew} autoFocus>
              New order
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
