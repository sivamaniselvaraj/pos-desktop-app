/**
 * data/ports.ts
 * ---------------------------------------------------------------------------
 * The data-access contract of the desktop app. Managers (orderManager,
 * tablesManager, ...) talk ONLY to these interfaces, through `db` from
 * ./index. They never import a database SDK, never see a table or column
 * name, and never see a vendor error code.
 *
 * To move to another database, implement DataProvider in a new folder
 * (data/<name>/), register it in ./index.ts and set DB_PROVIDER=<name>.
 * Nothing outside src/main/data changes.
 *
 * Conventions every implementation must follow:
 *  - Methods return the domain types from shared/types (camelCase), never
 *    raw rows.
 *  - Failures throw Error with a message fit to show the user.
 *  - "Not found" is null (single items) or [] (lists), not an exception,
 *    unless a method says otherwise.
 *  - Authorization (who may do what) is the implementation's job: e.g. the
 *    current provider relies on RLS and security-definer functions. Another
 *    provider must enforce the same rules (see db/ docs) in its own way.
 * ---------------------------------------------------------------------------
 */
import type {
  DeviceOwner,
  KotBoard,
  KotWorkflow,
  UserGroup,
  PermissionInfo,
  GroupMembership,
  SaveGroupPayload,
  UserAccessEntry,
  FoodOrder,
  OrderItem,
  OutletInfo,
  OrderListPage,
  OrderListFilter,
  OrderDetailItem,
  OrderActivityLogEntry,
  EditorApproval,
  TableCard,
  ManagedTable,
  ManagedTableStatus,
  SavePaymentPayload,
  MenuCategory,
  TaxRates,
  TaxRateRow,
  AddTaxRatePayload,
  MyAccess,
  ManagedUser,
  EditorPinStatus,
  OutletOption,
  CreateUserPayload,
  UpdateUserPayload,
  InvoiceSequenceStatus,
  OrderType,
  ApiMyOrder,
  PhoneKotSettings,
  ReleasePolicy,
  MenuCategoryAdmin,
  UnprintedKot,
  OrderDiscountInfo,
  DiscountSettings,
  DiscountPreset,
  DiscountOptions,
  OrderKotSetup,
} from '../../shared/types';
import type { LiveChangeScope } from '../../shared/liveTypes';
import type { EditorApprovalRecord, OfflineApproval } from '../../shared/offlineEditTypes';
import type {
  ReportBucket,
  SalesReportRow,
  TopItemRow,
  SalesByOrderTypeRow,
  SalesByTypeBucketRow,
  MenuAvailabilityReport,
  SalesByWaiterRow,
  VoidsDiscountsReport,
  ShiftWindow,
  HourlySalesReport,
  ProductMixReport,
  ChannelSalesReport,
  DailySummaryReport
} from '../../shared/reportTypes';
import { MenuUploadLogBatch } from '../../shared/menuUploadTypes';
import { OrderWatchSnapshot, PhoneSnapshot } from '../alerts/kotNotifierCore';



// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------
export interface SessionUser {
  id: string;
  email: string;
}

export interface UserProfile {
  id: string;
  email: string | null;
  fullName: string | null;
  role: string | null;
  isActive: boolean | null;
  outletId: string | null;
}

export interface AuthRepository {
  /** Email + password sign in. Never throws for bad credentials. */
  signIn(email: string, password: string): Promise<{ ok: true; user: SessionUser } | { ok: false; error: string }>;
  signOut(): Promise<void>;
  /** The persisted session's user, or null when nobody is signed in. */
  getSessionUser(): Promise<SessionUser | null>;
  /** The signed-in user's own profile; null when missing. */
  loadProfile(userId: string): Promise<UserProfile | null>;
  loadOutletName(outletId: string): Promise<string | undefined>;
}

export interface AccessRepository {
  /** Permissions + menus + organization settings, all derived from the user's groups. null when the backend can't provide it. */
  fetchMyAccess(): Promise<MyAccess | null>;
  /** set_org_brand_color: the organization's app colour (null = default). Needs branding.manage. */
  setBrandColor(color: string | null): Promise<string | null>;
  /** The outlet's bill header/footer lines. */
  getReceiptText(outletId: string): Promise<import('../../shared/types').ReceiptText>;
  /** set_outlet_receipt_text. Needs receipt.manage. */
  setReceiptText(outletId: string, text: import('../../shared/types').ReceiptText): Promise<void>;
}

// ---------------------------------------------------------------------------
// Orders: print / settle path (also used by the mobile HTTP API)
// ---------------------------------------------------------------------------
export interface TableBatch {
  tableId: string | null;
  orderIds: string[];
  orderNumbers: number[];
  /** orderIds and orderNumbers zipped, sorted by orderNumber. */
  orders: { id: string; orderNumber: number }[];
}

/** The orders of one bill and their items merged by dish (OrderRepository.fetchBillOrders). */
export interface BillOrders {
  orders: FoodOrder[];
  items: OrderItem[];
}

export interface OrderRepository {
  isReachable(): Promise<boolean>;
  fetchOrderById(orderId: string, outletId: string): Promise<FoodOrder | null>;
  fetchOutletById(outletId: string): Promise<OutletInfo | null>;
  getOrderStatus(orderId: string): Promise<string | null>;
  /** True only when the order exists AND belongs to this outlet. Unknown or malformed ids are false. */
  isOrderInOutlet(orderId: string, outletId: string): Promise<boolean>;
  /** Items not yet sent to the kitchen. */
  fetchUnprintedItems(orderId: string): Promise<OrderItem[]>;
  markItemsKotPrinted(itemIds: string[]): Promise<void>;
  /** Atomically claim the order's unprinted items for printing; returns only the items this caller won. */
  claimUnprintedItems(orderId: string): Promise<OrderItem[]>;
  /** Give claimed items back (the print failed). */
  releaseKotClaim(itemIds: string[]): Promise<void>;
  /** Non-deleted items merged by dish (2 + 3 of the same dish = 5). */
  fetchAggregatedItems(orderId: string): Promise<OrderItem[]>;
  fetchAggregatedItemsForOrders(orderIds: string[]): Promise<OrderItem[]>;
  /** Order numbers in a dine-in table's batch; null when the table doesn't exist. */
  fetchOrdersByInvoiceNumbers(invoiceNumber: string, outletId: string): Promise<FoodOrder[]>;
  /** Marks the bill printed (is_printed, printed_at) on orders not printed before; printed_at keeps the first print time. */
  markOrdersBillPrinted(orderIds: string[]): Promise<void>;
  /**
   * What a bill of these orders needs (offline bills, docs/OFFLINE_BILLS.md):
   * the orders (not cancelled, without items) and their non-deleted items merged
   * by dish. Kept in the local copy, so a bill prints without the database.
   */
  fetchBillOrders(orderIds: string[]): Promise<BillOrders>;
  /**
   * A bill printed while the database could not be reached, sent later
   * (record_offline_bill): marks the orders' bill printed at `printedAt` and,
   * with `complete`, the orders completed (settled) at that time. Idempotent.
   * Returns how many orders changed.
   */
  recordOfflineBill(orderIds: string[], printedAt: string, complete: boolean): Promise<number>;
  /** Orders of one outlet whose kitchen items are still unprinted. */
  findOrdersWithPendingKot(): Promise<{ orderId: string; orderType: string }[]>;
  /** Open orders with kitchen items not yet printed, with those items (get_unprinted_kots). */
  listUnprintedKots(): Promise<UnprintedKot[]>;
  checkForRunningOrder(orderId: string) : Promise<number | 0>;
}

// ---------------------------------------------------------------------------
// Orders list page (manager/owner/admin)
// ---------------------------------------------------------------------------
export interface InvoiceOrderRef {
  id: string;
  orderNumber: number;
  status: string;
}

export type InvoiceItemRecord = Omit<OrderDetailItem, 'orderNumber' | 'orderId'> & { orderId: string };
export type ActivityLogRecord = Omit<OrderActivityLogEntry, 'orderNumber'>;

/** Order number and customer of one order, for the Dashboard Takeaway tab. */
export interface OrderCustomerRef {
  orderId: string;
  orderNumber: number;
  customerName: string | null;
  customerPhone: string | null;
}

export interface OrderAdminRepository {
  listOrders(outletId: string, filter: OrderListFilter): Promise<OrderListPage>;
  listKotSetup(): Promise<OrderKotSetup>;
  listInvoiceOrders(invoiceNumber: string): Promise<InvoiceOrderRef[]>;
  /** Order number and customer of each order (Dashboard Takeaway tab). Unknown or foreign ids are left out. */
  listOrderCustomers(orderIds: string[]): Promise<OrderCustomerRef[]>;
  /**
   * Every item of these orders with its menu item name. Names found in `knownNames`
   * (menu item id -> name, e.g. from the in-memory menu cache) are used as they are;
   * only the missing ones are read from the database.
   */
  listItemsForOrders(orderIds: string[], knownNames?: ReadonlyMap<string, string>): Promise<InvoiceItemRecord[]>;
  getOrderActivityLog(orderId: string): Promise<ActivityLogRecord[]>;
  /** True when the item exists and its order is still open. */
  isItemEditable(orderItemId: string): Promise<boolean>;
  /**
   * The editor's approval is their PIN, or (an action made offline and sent later, docs/OFFLINE_EDITS.md) the editor and
   * PIN hash this computer matched; `enteredAt` is when it was made (kept as the edit time, logged as entered offline).
   */
  editItem(args: {
    outletId: string;
    orderItemId: string;
    quantity: number;
    reason: string;
    approval?: EditorApproval | OfflineApproval;
    enteredAt?: string;
  }): Promise<void>;
  deleteItem(args: {
    outletId: string;
    orderItemId: string;
    reason: string;
    approval: EditorApproval | OfflineApproval;
    enteredAt?: string;
  }): Promise<void>;
  cancelOrder(args: {
    outletId: string;
    orderId: string;
    reason: string;
    approval: EditorApproval | OfflineApproval;
    enteredAt?: string;
  }): Promise<void>;
  cancelInvoice(args: {
    outletId: string;
    invoiceNumber: string;
    reason: string;
    approval: EditorApproval | OfflineApproval;
    enteredAt?: string;
  }): Promise<void>;
  /** The outlet's editors with their PIN hash (list_editor_approvals), kept in the local copy to check approvals offline. */
  listEditorApprovals(): Promise<EditorApprovalRecord[]>;
  completeOrder(orderId: string): Promise<void>;
  /** complete_invoice: completes every open round of the invoice (dine-in or takeaway). */
  completeInvoice(invoiceNumber: string): Promise<number>;
  /** set_order_discount: percent / amount / complimentary / none on one or more orders. */
  getOrderDiscounts(orderIds: string[]): Promise<OrderDiscountInfo[]>;
  getDiscountSettings(): Promise<DiscountSettings>;
  saveDiscountPresets(presets: DiscountPreset[]): Promise<void>;
  getDiscountOptions(): Promise<DiscountOptions>;
  setOrderDiscount(args: {
    orderIds: string[];
    mode: string;
    value: number | null;
    reason: string | null;
    /** When it was given, for a discount made offline and sent later. */
    enteredAt?: string;
  }): Promise<void>;
}

// ---------------------------------------------------------------------------
// Order entry (New Order page)
// ---------------------------------------------------------------------------
export interface NewOrderLine {
  menuItemId: string;
  unitPrice: number;
  totalPrice: number;
  quantity: number;
  /** Kitchen note for the line (order_items.special_instructions), printed on the KOT. */
  note?: string;
}

export interface OrderEntryRepository {
  /** Rates in force now for the signed-in user's outlet. */
  getTaxRates(): Promise<TaxRates>;
    /**
   * The one call that creates an order (place_order_once, docs/ORDER_QUEUE.md): dine-in (tableId set)
   * or pickup, for the signed-in user (New order) or, with `waiterId`, for a phone's waiter (the
   * signed-in desktop user needs users.manage). Prices come from the menu in the database.
   * Idempotent: a second call with the same clientRequestId returns the order the first one made,
   * with duplicate: true.
   */

  placeOrderOnce(args: {
    orderType: OrderType;
    outletId: string;
    tableId: string | null;
    items: { menuItemId: string; quantity: number; note?: string | null }[];
    clientRequestId: string;
    customerName: string | null;
    customerPhone: string | null;
    notes: string | null;
        /** A phone's order: the waiter it is for, and the phone that sent it. */
    waiterId?: string;
    deviceName?: string;
    deviceId?: string;
    /** Its KOT already printed while it waited in the order queue: save the lines as printed. */
    kotPrinted?: boolean;
    /** The temporary numbers it was given offline ("off-118"): the order is saved as entered offline. */
    offlineOrderRef?: string;
    offlineInvoiceRef?: string;
  }): Promise<{ orderId: string; orderNumber: number; invoiceNumber: string; duplicate: boolean }>;
  /** Best effort details for the confirmation. */
  getOrderSummary(orderId: string): Promise<{ orderNumber?: number; invoiceNumber?: string }>;
    /** The outlet's latest order and invoice numbers (get_last_order_numbers). */
  getLastNumbers(): Promise<{ orderNumber?: number; invoiceNumber?: string }>;
}

// ---------------------------------------------------------------------------
// Tables
// ---------------------------------------------------------------------------
export interface TableValues {
  tableNumber: string;
  floorArea: string | null;
  capacity: number | null;
  status: ManagedTableStatus;
  createdBy?: string;
  updatedBy?: string;
}

export interface TableRepository {
  /** Dashboard cards: each table with its current batch. */
  listCards(): Promise<TableCard[]>;
  savePayment(payload: SavePaymentPayload): Promise<void>;
  /** Tables of an outlet with live order counts (unsorted). */
  listManaged(outletId: string): Promise<ManagedTable[]>;
  listTableNumbers(outletId: string): Promise<{ id: string; tableNumber: string }[]>;
  /**
   * Adds a table and records who added it. actingUserId: a paired phone's user
   * (POST /api/tables); the database checks that user's tables.manage and outlet.
   * Omitted: the signed-in user adds it (Tables page). Returns the new id.
   */
  insert(outletId: string, values: TableValues, actingUserId?: string): Promise<string>;
  /** Throws 'Table not found in this outlet' when nothing was updated. */
  update(outletId: string, tableId: string, values: TableValues): Promise<void>;
  countOrdersForTable(tableId: string): Promise<number>;
  /**
   * Marks a table active or inactive (tables are never deleted, docs/TABLE_ACTIVE.md).
   * Refused by the database while making inactive a table with a live order or unpaid bill.
   */
  setActive(outletId: string, tableId: string, active: boolean): Promise<void>;
  /** null when the table isn't in this outlet. */
  getStatus(outletId: string, tableId: string): Promise<ManagedTableStatus | null>;
  /** Number of live (not cancelled, not yet paid) orders on a table. */
  liveOrderCount(outletId: string, tableId: string): Promise<number>;
  setStatus(outletId: string, tableId: string, status: ManagedTableStatus): Promise<void>;
  /** Status of any table by id (used when placing an order). */
  getStatusById(tableId: string): Promise<ManagedTableStatus | null>;
}

// ---------------------------------------------------------------------------
// Menu
// ---------------------------------------------------------------------------
export interface MenuItemValues {
  name: string;
  categoryId: string;
  price: number;
  description: string | null;
  isVeg: boolean;
  containerCharge: number | null;
  costPrice: number | null;
  searchKey: string | null;
  cookingTime: number;
  sortOrder: number;
  imageUrl: string | null;
  isAvailable: boolean;
  isActive: boolean;
  taxName: string;
  taxPercent: number;
  priceIncludesTax: boolean;
  incentiveApplicable: boolean;
  incentiveType: 'percent' | 'fixed' | null;
  incentiveValue: number | null;
  /** Why the item is off. Send it only when this save turns an active item off (or creates it off). */
  inactiveReason?: string | null;
}

/** One item of a menu upload with its final values (import_menu_items; docs/MENU_UPLOAD.md). */
export interface MenuImportItem {
  /** The item to update; null creates a new one. */
  id: string | null;
  name: string;
  /** Category name; a name that does not exist yet creates the category. */
  category: string;
  price: number;
  isVeg: boolean;
  isActive: boolean;
  inactiveReason: string | null;
  containerCharge: number | null;
  costPrice: number | null;
  cookingTime: number;
  taxName: string;
  taxPercent: number;
  priceIncludesTax: boolean;
  incentiveApplicable: boolean;
  incentiveType: 'percent' | 'fixed' | null;
  incentiveValue: number | null;
  /** Search keywords (New order search). The final value: the item's current key when the file cell is blank; null = none. */
  searchKey: string | null;
}

export interface MenuRepository {
  /** The outlet's menu list (the columns the list needs, not the whole row) plus category_name / category_sort_order. Works without a signed-in user. */
  fetchMenu(outletId: string): Promise<Record<string, unknown>[]>;
  /** The full row of one item (all columns, incl. description, image and cost price) for the Edit form. */
  fetchItem(outletId: string, menuItemId: string): Promise<Record<string, unknown>>;
  /** Turning off needs a reason (the database refuses without one). */
  setItemActive(menuItemId: string, isActive: boolean, reason?: string): Promise<void>;
  /** Several items of this outlet in one update (one batch id in the availability log). Returns how many rows changed. */
  setItemsActive(outletId: string, menuItemIds: string[], isActive: boolean, reason?: string): Promise<number>;
  /** Every item of the category in this outlet (null = items with no category). Returns how many rows changed. */
  setCategoryActive(outletId: string, categoryId: string | null, isActive: boolean, reason?: string): Promise<number>;
  /** Active categories of the caller's outlet (for pickers). */
  listCategories(outletId: string): Promise<MenuCategory[]>;
  /** All categories of the caller's outlet with item counts (get_menu_categories_admin; needs menu.categories). */
  listCategoriesAdmin(): Promise<MenuCategoryAdmin[]>;
  /** save_menu_category: add (no id) or rename. */
  saveCategory(id: string | null, name: string): Promise<void>;
  /** reorder_menu_categories: the display order from the position in the list. */
  reorderCategories(ids: string[]): Promise<void>;
  /** set_menu_category_active: deactivating turns the category's items off. Returns how many. */
  setCategoryRecordActive(id: string, isActive: boolean): Promise<number>;
  /** Every item of the outlet with the columns the menu file needs (incl. cost price and cooking time) and every category (active or not). */
  listForFile(outletId: string): Promise<{
    items: Record<string, unknown>[];
    categories: Array<{ id: string; name: string; isActive: boolean; sortOrder: number | null }>;
  }>;
  /** import_menu_items: all the items in one transaction (all or nothing). Needs menu.upload. Every created or updated item is logged in menu_activity_logs (source 'upload') by a trigger. */
  importItems(items: MenuImportItem[], fileName: string): Promise<{ created: number; updated: number; categoriesCreated: number }>;
  /** The most recent uploads of this outlet (menu_activity_logs rows with source 'upload', grouped by upload), newest first. Needs menu.upload. */
  listUploadLog(outletId: string, maxBatches: number): Promise<MenuUploadLogBatch[]>;
  /** Ids of items in this outlet whose name equals `name`, ignoring case. */
  findItemIdsByName(outletId: string, name: string): Promise<string[]>;
  /** Adds (id null) or edits one item in one database call (save_menu_item) and logs it in menu_activity_logs. Throws the database's message (duplicate name, not allowed, ...). */
  saveItem(outletId: string, id: string | null, values: MenuItemValues): Promise<void>;
}

// ---------------------------------------------------------------------------
// Tax rates (Tax rates screen). Authorized server-side (tax.manage).
// ---------------------------------------------------------------------------
export interface RemoteOrderRepository {
  /** Open orders placed from phones, with their KOT state and the notification settings (get_phone_orders). */
  listPhoneOrders(): Promise<PhoneSnapshot>;
  /**
   * Every open order of the outlet (placed here, on another PC or from a phone) with its KOT state,
   * and the same settings (get_order_watch, docs/DESKTOP_ALERTS.md). On a database without it,
   * answers the phone orders only with `allOrders: false`.
   */
  listOrderWatch(): Promise<OrderWatchSnapshot>;
  /** The unsettled orders (not completed, not cancelled) this waiter placed in the outlet (get_my_orders). */
  listMyOrders(waiterId: string): Promise<ApiMyOrder[]>;
  /** Sets one item of this waiter's own open order to 'served' (mark_item_served). Safe to repeat. */
  markItemServed(p: { waiterId: string; orderId: string; itemId: string }): Promise<{ already: boolean; fromStatus: string }>;
  /** The outlet's overdue (waiting-time) levels and kitchen steps for phones (get_kot_settings). */
  getKotSettings(waiterId: string): Promise<PhoneKotSettings>;
}

export interface DevicePairingRepository {
  /** Who a phone's login is. Null when the login is not valid. Uses the phone's own token, not the desktop's session. */
  resolveOwner(accessToken: string): Promise<DeviceOwner | null>;
  /**
   * Signs a user in with email + password on the phone's behalf, so the phone never
   * talks to the database. Returns who they are, or null when the email or password
   * is wrong. Throws when the database cannot be reached. Keeps no session.
   */
  signInAsUser(email: string, password: string): Promise<DeviceOwner | null>;
  /** Are these users still active and in this outlet? Uses the desktop's signed-in session. */
  ownerStatus(userIds: string[]): Promise<{ userId: string; isActive: boolean; inOutlet: boolean }[]>;
}

export interface KotRepository {
  getBoard(userId: string): Promise<KotBoard>;
  /** The board for a paired kitchen screen, acting as that device's user (get_kot_board_as). */
  move(orderId: string, toStatusId: string, fromStatusId: string, userId: string): Promise<void>;

  /** Moves only these dishes of the order (move_kot_items). */
  moveItems(orderId: string, itemIds: string[], toStatusId: string, fromStatusId: string, userId: string): Promise<void>;
  getWorkflow(): Promise<KotWorkflow>;
  saveWorkflow(workflow: KotWorkflow): Promise<void>;
}

export interface TaxRepository {
  list(): Promise<TaxRateRow[]>;
  add(payload: AddTaxRatePayload): Promise<void>;
  /** Only a scheduled rate that has not started yet can be removed. */
  remove(id: string): Promise<void>;
}

// ---------------------------------------------------------------------------
// Users, invoicing, reports
// ---------------------------------------------------------------------------
export interface UserRepository {
  listUsers(): Promise<ManagedUser[]>;
  listOutlets(): Promise<OutletOption[]>;
  create(payload: CreateUserPayload): Promise<void>;
  update(payload: UpdateUserPayload): Promise<void>;
  setActive(userId: string, isActive: boolean): Promise<void>;
  /** Editors of the caller's organization that have an approval PIN (docs/APPROVAL_PIN.md). */
  listEditorPins(): Promise<EditorPinStatus[]>;
  /** Sets (4 to 6 digits) or clears (null) an editor's approval PIN. */
  setEditorPin(userId: string, pin: string | null): Promise<void>;
}

/** User groups: named permission bundles whose members inherit them (identity-management style). */
export interface GroupRepository {
  listGroups(): Promise<UserGroup[]>;
  listPermissions(): Promise<PermissionInfo[]>;
  listMemberships(): Promise<GroupMembership[]>;
  /** Creates (no id) or updates a group and replaces its permissions. Returns the id. */
  save(payload: SaveGroupPayload): Promise<string>;
  delete(groupId: string): Promise<void>;
  setMembers(groupId: string, userIds: string[]): Promise<void>;
  setUserGroups(userId: string, groupIds: string[]): Promise<void>;
  /** Every permission with where it comes from (role / group names); empty `via` = not granted. */
  userAccess(userId: string): Promise<UserAccessEntry[]>;
}

export interface InvoiceRepository {
  getSequenceStatus(): Promise<InvoiceSequenceStatus | null>;
  resetSequence(): Promise<void>;
}

export interface ReportRepository {
  salesReport(outletId: string, from: string, to: string, bucket: ReportBucket): Promise<SalesReportRow[]>;
  /** When menu items were turned off, why and for how long (get_menu_availability). */
  menuAvailability(outletId: string, from: string, to: string): Promise<MenuAvailabilityReport>;
  /** Settled sales per waiter in the date range (get_sales_by_waiter). */
  salesByWaiter(outletId: string, from: string, to: string): Promise<SalesByWaiterRow[]>;
  /** Every void, cancellation and discount with who and why (get_voids_discounts). */
  voidsDiscounts(outletId: string, from: string, to: string): Promise<VoidsDiscountsReport>;
  topItems(outletId: string, from: string, to: string, limit: number): Promise<TopItemRow[]>;
  salesByOrderType(outletId: string, from: string, to: string): Promise<SalesByOrderTypeRow[]>;
  salesByTypeBucketed(outletId: string, from: string, to: string, bucket: ReportBucket): Promise<SalesByTypeBucketRow[]>;
  /** Daily summary / Z-report (get_daily_summary). */
  dailySummary(outletId: string, from: string, to: string, shift: ShiftWindow | null): Promise<DailySummaryReport>;
  /** Sales by weekday and hour (get_sales_by_hour). */
  salesByHour(outletId: string, from: string, to: string): Promise<HourlySalesReport>;
  /** Product mix (get_product_mix). */
  productMix(outletId: string, from: string, to: string): Promise<ProductMixReport>;
  /** Sales by channel and category (get_sales_by_channel). */
  salesByChannel(outletId: string, from: string, to: string): Promise<ChannelSalesReport>;
}

export interface ReleaseRepository {
  /** The app release policy (get_app_release_policy): minimum and blocked versions. null when there is no row. */
  getPolicy(): Promise<ReleasePolicy | null>;
}

// ---------------------------------------------------------------------------
// The provider
// ---------------------------------------------------------------------------
// ---- Live updates (docs/LIVE_UPDATES.md) ----------------------------------

/** What changed for an outlet: its orders (and their items) or its tables. */
export type { LiveChangeScope };

export interface LiveWatchOptions {
  /** Checked before each look at the backend; true skips it (e.g. while offline). */
  isPaused?: () => boolean;
}

/**
 * Tells the app when another computer or device changed this outlet's orders
 * or tables, so screens reload without a refresh button. How a backend finds
 * out (a change counter, a push stream, anything else) is its own business:
 * callers only see this contract.
 *
 * - `watch` starts watching one outlet and returns a function that stops it.
 * - `onChange` gets the scopes that changed. Calling it more often than
 *   needed is harmless (the screens just reload); missing a change is not.
 * - It must never throw and must keep trying after a failure. Only data of
 *   the given outlet may count, and the backend must refuse an outlet the
 *   signed-in user does not belong to.
 * - The first look only records where things stand; it does not call onChange.
 *
 * Optional: a provider without it gets a timed reload (see data/live.ts).
 */
export interface LiveRepository {
  watch(outletId: string, onChange: (scopes: LiveChangeScope[]) => void, options?: LiveWatchOptions): () => void;
}

export interface DataProvider {
  readonly name: string;
  /** True when the backend's connection settings are present. */
  isConfigured(): boolean;
  /**
   * Tries the given database URL and auth token (not the saved ones) without
   * signing in. Resolves null when they work, else a message for the user.
   * Used by the setup screen before it saves.
   */
  checkConnection(url: string, token: string): Promise<string | null>;
  auth: AuthRepository;
  access: AccessRepository;
  orders: OrderRepository;
  orderAdmin: OrderAdminRepository;
  orderEntry: OrderEntryRepository;
  tax: TaxRepository;
  kots: KotRepository;
  devices: DevicePairingRepository;
  remoteOrders: RemoteOrderRepository;
  tables: TableRepository;
  menu: MenuRepository;
  users: UserRepository;
  groups: GroupRepository;
  invoices: InvoiceRepository;
  reports: ReportRepository;
  releases: ReleaseRepository;
  /** Live updates; optional (data/live.ts falls back to a timed reload). */
  live?: LiveRepository;
}
