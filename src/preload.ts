import { contextBridge, ipcRenderer } from 'electron';
import { IpcChannels, type ElectronApi } from './shared/ipc';
import type {
  ActiveTakeawayList,
  ReceiptText,
  AuthResult,
  AuthUser,
  AuthChange,
  DiscountOptions,
  DiscountSettings,
  OrderWithStatus,
  PrinterInfo,
  PrintMethod,
  PrintOrderResponse,
  ManagedUser,
  EditorPinStatus,
  UserGroup,
  PermissionInfo,
  GroupMembership,
  UserAccessEntry,
  OutletOption,
  OrderListPage,
  OrderActivityLogEntry,
  MenuCacheSnapshot,
  MenuItemRecord,
  TableCard,
  ManagedTable,
  KotBoard,
  UnprintedKot,
  KotWorkflow,
  TaxRates,
  TaxRateRow,
  AddTaxRatePayload,
  MyAccess,
  UpdateStatus,
  InstallCheck,
  MenuCategory,
  MenuCategoryAdmin,
  PlaceOrderResult,
  ServerStatus,
  ApiDevice,
  PairingCode,
  SavePaymentPayload,
  TableOrderDetail,
  InvoiceSequenceStatus,
} from './shared/types';
import type { ConnectionSetupInput, ConnectionSetupResult, ConnectionSetupStatus } from './shared/connectionTypes';
import type { LiveChange } from './shared/liveTypes';
import type { OfflineStatus } from './shared/offlineTypes';
import type { OrderQueueEvent, OrderQueueStatus, OrderSyncLog, OrderSyncNowResult } from './shared/orderQueueTypes';
import type { AlertPush, AlertSnapshot, DesktopAlert } from './shared/alertTypes';
import type { TimingSnapshot } from './shared/timingTypes';
import type { MenuUploadLogBatch, MenuUploadPickResult, MenuUploadSummary } from './shared/menuUploadTypes';
import type {
  SalesReportRow,
  SalesByWaiterRow,
  MenuAvailabilityReport,
  DailySummaryReport,
  HourlySalesReport,
  ProductMixReport,
  ChannelSalesReport,
  VoidsDiscountsReport,
  TopItemRow,
  SalesByOrderTypeRow,
  SalesByTypeBucketRow,
  ExportResult,
} from './shared/reportTypes';

// Helper to subscribe to a main->renderer channel and return an unsubscribe fn.
function on<T>(channel: string, cb: (payload: T) => void): () => void {
  const listener = (_event: Electron.IpcRendererEvent, payload: T) => cb(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

const api: ElectronApi = {
  signIn: (email, password) =>
    ipcRenderer.invoke(IpcChannels.AUTH_SIGN_IN, email, password) as Promise<AuthResult>,
  signOut: () => ipcRenderer.invoke(IpcChannels.AUTH_SIGN_OUT) as Promise<void>,
  getSession: () => ipcRenderer.invoke(IpcChannels.AUTH_GET_SESSION) as Promise<AuthUser | null>,
  onAuthChanged: (cb) => on<AuthChange>(IpcChannels.AUTH_CHANGED, cb),
  getConnectionSetup: () =>
    ipcRenderer.invoke(IpcChannels.SETUP_GET_STATUS) as Promise<ConnectionSetupStatus>,
  saveConnectionSetup: (input: ConnectionSetupInput) =>
    ipcRenderer.invoke(IpcChannels.SETUP_SAVE, input) as Promise<ConnectionSetupResult>,
  getOrders: () => ipcRenderer.invoke(IpcChannels.GET_ORDERS) as Promise<OrderWithStatus[]>,
  retryPrint: (orderId) =>
    ipcRenderer.invoke(IpcChannels.RETRY_PRINT, orderId) as Promise<PrintOrderResponse>,
  cancelOrder: (orderId) => ipcRenderer.invoke(IpcChannels.CANCEL_ORDER, orderId) as Promise<void>,
  clearPrinted: () => ipcRenderer.invoke(IpcChannels.CLEAR_PRINTED) as Promise<void>,
  getPrintMethod: () => ipcRenderer.invoke(IpcChannels.GET_PRINT_METHOD) as Promise<PrintMethod>,
  setPrintMethod: (method) => ipcRenderer.invoke(IpcChannels.SET_PRINT_METHOD, method) as Promise<void>,
  getPrinterAddresses: () =>
    ipcRenderer.invoke(IpcChannels.GET_PRINTER_ADDRESSES) as Promise<Record<string, string>>,
  setPrinterAddress: (printerName, address) =>
    ipcRenderer.invoke(IpcChannels.SET_PRINTER_ADDRESS, printerName, address) as Promise<void>,
  getPrinters: (refresh?: boolean) =>
    ipcRenderer.invoke(IpcChannels.GET_PRINTERS, refresh === true) as Promise<PrinterInfo[]>,
  getSalesReport: (outletId, from, to, bucket) =>
    ipcRenderer.invoke(IpcChannels.GET_SALES_REPORT, outletId, from, to, bucket) as Promise<SalesReportRow[]>,
  getMenuAvailability: (outletId, from, to) =>
    ipcRenderer.invoke(IpcChannels.GET_MENU_AVAILABILITY, outletId, from, to) as Promise<MenuAvailabilityReport>,
  getVoidsDiscounts: (outletId, from, to) =>
    ipcRenderer.invoke(IpcChannels.GET_VOIDS_DISCOUNTS, outletId, from, to) as Promise<VoidsDiscountsReport>,
  getSalesByWaiter: (outletId, from, to) =>
    ipcRenderer.invoke(IpcChannels.GET_SALES_BY_WAITER, outletId, from, to) as Promise<SalesByWaiterRow[]>,
  getTopItems: (outletId, from, to) =>
    ipcRenderer.invoke(IpcChannels.GET_TOP_ITEMS, outletId, from, to) as Promise<TopItemRow[]>,
  getSalesByOrderType: (outletId, from, to) =>
    ipcRenderer.invoke(IpcChannels.GET_SALES_BY_ORDER_TYPE, outletId, from, to) as Promise<
      SalesByOrderTypeRow[]
    >,
  getSalesByTypeBucketed: (outletId, from, to, bucket) =>
    ipcRenderer.invoke(IpcChannels.GET_SALES_BY_TYPE_BUCKETED, outletId, from, to, bucket) as Promise<
      SalesByTypeBucketRow[]
    >,
  exportSalesReport: (payload) =>
    ipcRenderer.invoke(IpcChannels.EXPORT_SALES_REPORT, payload) as Promise<ExportResult>,
  pickMenuUploadFile: () => ipcRenderer.invoke(IpcChannels.PICK_MENU_UPLOAD_FILE) as Promise<MenuUploadPickResult>,
  commitMenuUpload: (token) => ipcRenderer.invoke(IpcChannels.COMMIT_MENU_UPLOAD, token) as Promise<MenuUploadSummary>,
  saveMenuUploadErrors: (token) => ipcRenderer.invoke(IpcChannels.SAVE_MENU_UPLOAD_ERRORS, token) as Promise<ExportResult>,
  getMenuUploadLog: () => ipcRenderer.invoke(IpcChannels.GET_MENU_UPLOAD_LOG) as Promise<MenuUploadLogBatch[]>,
  downloadMenuTemplate: () => ipcRenderer.invoke(IpcChannels.DOWNLOAD_MENU_TEMPLATE) as Promise<ExportResult>,
  downloadCurrentMenu: () => ipcRenderer.invoke(IpcChannels.DOWNLOAD_CURRENT_MENU) as Promise<ExportResult>,
  getDailySummary: (outletId, from, to, shift) =>
    ipcRenderer.invoke(IpcChannels.GET_DAILY_SUMMARY, outletId, from, to, shift ?? null) as Promise<DailySummaryReport>,
  getSalesByHour: (outletId, from, to) =>
    ipcRenderer.invoke(IpcChannels.GET_SALES_BY_HOUR, outletId, from, to) as Promise<HourlySalesReport>,
  getProductMix: (outletId, from, to) =>
    ipcRenderer.invoke(IpcChannels.GET_PRODUCT_MIX, outletId, from, to) as Promise<ProductMixReport>,
  getSalesByChannel: (outletId, from, to) =>
    ipcRenderer.invoke(IpcChannels.GET_SALES_BY_CHANNEL, outletId, from, to) as Promise<ChannelSalesReport>,
  listUsers: () => ipcRenderer.invoke(IpcChannels.LIST_USERS) as Promise<ManagedUser[]>,
  listOutlets: () => ipcRenderer.invoke(IpcChannels.LIST_OUTLETS) as Promise<OutletOption[]>,
  createUser: (payload) => ipcRenderer.invoke(IpcChannels.CREATE_USER, payload) as Promise<void>,
  updateUser: (payload) => ipcRenderer.invoke(IpcChannels.UPDATE_USER, payload) as Promise<void>,
  setUserActive: (userId, isActive) =>
    ipcRenderer.invoke(IpcChannels.SET_USER_ACTIVE, userId, isActive) as Promise<void>,
  listEditorPins: () => ipcRenderer.invoke(IpcChannels.LIST_EDITOR_PINS) as Promise<EditorPinStatus[]>,
  setEditorPin: (userId, pin) => ipcRenderer.invoke(IpcChannels.SET_EDITOR_PIN, userId, pin) as Promise<void>,
  listGroups: () => ipcRenderer.invoke(IpcChannels.LIST_GROUPS) as Promise<UserGroup[]>,
  listPermissions: () =>
    ipcRenderer.invoke(IpcChannels.LIST_PERMISSIONS) as Promise<PermissionInfo[]>,
  listGroupMemberships: () =>
    ipcRenderer.invoke(IpcChannels.LIST_GROUP_MEMBERSHIPS) as Promise<GroupMembership[]>,
  saveGroup: (payload) => ipcRenderer.invoke(IpcChannels.SAVE_GROUP, payload) as Promise<string>,
  deleteGroup: (groupId) => ipcRenderer.invoke(IpcChannels.DELETE_GROUP, groupId) as Promise<void>,
  setGroupMembers: (groupId, userIds) =>
    ipcRenderer.invoke(IpcChannels.SET_GROUP_MEMBERS, groupId, userIds) as Promise<void>,
  setUserGroups: (userId, groupIds) =>
    ipcRenderer.invoke(IpcChannels.SET_USER_GROUPS, userId, groupIds) as Promise<void>,
  getUserAccess: (userId) =>
    ipcRenderer.invoke(IpcChannels.GET_USER_ACCESS, userId) as Promise<UserAccessEntry[]>,
  listActiveTakeaway: () => ipcRenderer.invoke(IpcChannels.LIST_ACTIVE_TAKEAWAY) as Promise<ActiveTakeawayList>,
  listOrders: (filter) =>
    ipcRenderer.invoke(IpcChannels.LIST_ORDERS, filter) as Promise<OrderListPage>,
  getInvoiceOrderDetail: (invoiceNumber) =>
    ipcRenderer.invoke(
      IpcChannels.GET_INVOICE_ORDER_DETAIL,
      invoiceNumber,
    ) as Promise<TableOrderDetail>,
  getOrdersActivityLog: (invoiceNumber) =>
    ipcRenderer.invoke(IpcChannels.GET_ORDERS_ACTIVITY_LOG, invoiceNumber) as Promise<
      OrderActivityLogEntry[]
    >,
  editOrderItem: (payload) =>
    ipcRenderer.invoke(IpcChannels.EDIT_ORDER_ITEM, payload) as Promise<void>,
  deleteOrderItem: (orderItemId, reason, approval) =>
    ipcRenderer.invoke(
      IpcChannels.DELETE_ORDER_ITEM,
      orderItemId,
      reason,
      approval
    ) as Promise<void>,
  getDiscountSettings: () => ipcRenderer.invoke(IpcChannels.GET_DISCOUNT_SETTINGS) as Promise<DiscountSettings>,
  saveDiscountPresets: (presets) => ipcRenderer.invoke(IpcChannels.SAVE_DISCOUNT_PRESETS, presets) as Promise<void>,
  getDiscountOptions: () => ipcRenderer.invoke(IpcChannels.GET_DISCOUNT_OPTIONS) as Promise<DiscountOptions>,
  setOrderDiscount: (payload) => ipcRenderer.invoke(IpcChannels.SET_ORDER_DISCOUNT, payload) as Promise<void>,
  cancelOrderWithReason: (orderId, reason, approval) =>
    ipcRenderer.invoke(
      IpcChannels.CANCEL_ORDER_WITH_REASON,
      orderId,
      reason,
      approval,
    ) as Promise<void>,
  cancelInvoiceWithReason: (invoiceNumber, reason, approval) =>
    ipcRenderer.invoke(
      IpcChannels.CANCEL_INVOICE_WITH_REASON,
      invoiceNumber,
      reason,
      approval,
    ) as Promise<void>,
  completeInvoice: (invoiceNumber: string, movedBy: string) =>
    ipcRenderer.invoke(IpcChannels.COMPLETE_INVOICE, invoiceNumber, movedBy) as Promise<number>,
  completeOrder: (orderId: string, movedBy: string) =>
    ipcRenderer.invoke(IpcChannels.COMPLETE_ORDER, orderId, movedBy) as Promise<void>,
  reprintOrder: (invoiceNumber: string) =>
    ipcRenderer.invoke(IpcChannels.REPRINT_ORDER, invoiceNumber) as Promise<void>,
  getMenuItems: () =>
    ipcRenderer.invoke(IpcChannels.GET_MENU_ITEMS) as Promise<MenuCacheSnapshot>,
  refreshMenuCache: () =>
    ipcRenderer.invoke(IpcChannels.REFRESH_MENU_CACHE) as Promise<MenuCacheSnapshot>,
  setMenuItemsActive: (ids, isActive, reason) =>
    ipcRenderer.invoke(IpcChannels.SET_MENU_ITEMS_ACTIVE, ids, isActive, reason) as Promise<MenuCacheSnapshot>,
  setCategoryActive: (categoryId, isActive, reason) =>
    ipcRenderer.invoke(IpcChannels.SET_CATEGORY_ACTIVE, categoryId, isActive, reason) as Promise<MenuCacheSnapshot>,
  setMenuItemActive: (menuItemId, isActive, reason) =>
    ipcRenderer.invoke(
      IpcChannels.SET_MENU_ITEM_ACTIVE,
      menuItemId,
      isActive, 
      reason
    ) as Promise<MenuCacheSnapshot>,
  listTables: () => ipcRenderer.invoke(IpcChannels.LIST_TABLES) as Promise<TableCard[]>,
  listManagedTables: () =>
    ipcRenderer.invoke(IpcChannels.LIST_MANAGED_TABLES) as Promise<ManagedTable[]>,
  listMenuCategories: () =>
    ipcRenderer.invoke(IpcChannels.LIST_MENU_CATEGORIES) as Promise<MenuCategory[]>,
  listMenuCategoriesAdmin: () =>
    ipcRenderer.invoke(IpcChannels.LIST_MENU_CATEGORIES_ADMIN) as Promise<MenuCategoryAdmin[]>,
  saveMenuCategory: (payload) => ipcRenderer.invoke(IpcChannels.SAVE_MENU_CATEGORY, payload) as Promise<void>,
  reorderMenuCategories: (ids) => ipcRenderer.invoke(IpcChannels.REORDER_MENU_CATEGORIES, ids) as Promise<void>,
  setMenuCategoryActive: (id, isActive) =>
    ipcRenderer.invoke(IpcChannels.SET_MENU_CATEGORY_ACTIVE, id, isActive) as Promise<{ itemsTurnedOff: number }>,
  getMenuItem: (id) => ipcRenderer.invoke(IpcChannels.GET_MENU_ITEM, id) as Promise<MenuItemRecord>,
  saveMenuItem: (payload) =>
    ipcRenderer.invoke(IpcChannels.SAVE_MENU_ITEM, payload) as Promise<MenuCacheSnapshot>,
  getReceiptText: () => ipcRenderer.invoke(IpcChannels.GET_RECEIPT_TEXT) as Promise<ReceiptText>,
  saveReceiptText: (text) => ipcRenderer.invoke(IpcChannels.SAVE_RECEIPT_TEXT, text) as Promise<ReceiptText>,
  saveBrandColor: (color) => ipcRenderer.invoke(IpcChannels.SAVE_BRAND_COLOR, color) as Promise<string | null>,
  getMyAccess: () => ipcRenderer.invoke(IpcChannels.GET_MY_ACCESS) as Promise<MyAccess | null>,
  getUnprintedKots: () => ipcRenderer.invoke(IpcChannels.GET_UNPRINTED_KOTS) as Promise<UnprintedKot[]>,
  printKotNow: (orderId: string) =>
    ipcRenderer.invoke(IpcChannels.PRINT_KOT_NOW, orderId) as Promise<string>,
  getKotBoard: (userId: string) => ipcRenderer.invoke(IpcChannels.GET_KOT_BOARD, userId) as Promise<KotBoard>,
  moveKot: (orderId: string, toStatusId: string, fromStatusId: string, userId: string) =>
    ipcRenderer.invoke(IpcChannels.MOVE_KOT, orderId, toStatusId, fromStatusId, userId) as Promise<void>,
  moveKotItems: (orderId: string, itemIds: string[], toStatusId: string, fromStatusId: string, userId: string) =>
      ipcRenderer.invoke(IpcChannels.MOVE_KOT_ITEMS, orderId, itemIds, toStatusId, fromStatusId, userId) as Promise<void>,
  getKotWorkflow: () => ipcRenderer.invoke(IpcChannels.GET_KOT_WORKFLOW) as Promise<KotWorkflow>,
  saveKotWorkflow: (workflow: KotWorkflow) =>
    ipcRenderer.invoke(IpcChannels.SAVE_KOT_WORKFLOW, workflow) as Promise<void>,
  getTaxRate: () => ipcRenderer.invoke(IpcChannels.GET_TAX_RATE) as Promise<TaxRates>,
  listTaxRates: () => ipcRenderer.invoke(IpcChannels.LIST_TAX_RATES) as Promise<TaxRateRow[]>,
  addTaxRate: (payload: AddTaxRatePayload) =>
    ipcRenderer.invoke(IpcChannels.ADD_TAX_RATE, payload) as Promise<void>,
  deleteTaxRate: (id: string) => ipcRenderer.invoke(IpcChannels.DELETE_TAX_RATE, id) as Promise<void>,
  placeOrder: (payload) =>
    ipcRenderer.invoke(IpcChannels.PLACE_ORDER, payload) as Promise<PlaceOrderResult>,
  getOrderQueue: () => ipcRenderer.invoke(IpcChannels.GET_ORDER_QUEUE) as Promise<OrderQueueStatus>,
  onOrderQueue: (cb) => on<OrderQueueStatus>(IpcChannels.ORDER_QUEUE_STATUS, cb),
  onOrderQueueEvent: (cb) => on<OrderQueueEvent>(IpcChannels.ORDER_QUEUE_EVENT, cb),
  retryQueuedOrder: (id) => ipcRenderer.invoke(IpcChannels.RETRY_QUEUED_ORDER, id) as Promise<boolean>,
  getOrderSyncLog: () => ipcRenderer.invoke(IpcChannels.GET_ORDER_SYNC_LOG) as Promise<OrderSyncLog>,
  onOrderSyncLog: (cb) => on<OrderSyncLog>(IpcChannels.ORDER_SYNC_LOG, cb),
  syncOrdersNow: () => ipcRenderer.invoke(IpcChannels.SYNC_ORDERS_NOW) as Promise<OrderSyncNowResult>,
  printQueuedKot: (id) =>
    ipcRenderer.invoke(IpcChannels.PRINT_QUEUED_KOT, id) as Promise<{ ok: boolean; message: string }>,
  saveManagedTable: (payload) =>
    ipcRenderer.invoke(IpcChannels.SAVE_MANAGED_TABLE, payload) as Promise<void>,
  setManagedTableStatus: (tableId, status) =>
    ipcRenderer.invoke(IpcChannels.SET_MANAGED_TABLE_STATUS, tableId, status) as Promise<void>,
  setManagedTableActive: (tableId, active) =>
    ipcRenderer.invoke(IpcChannels.SET_MANAGED_TABLE_ACTIVE, tableId, active) as Promise<void>,
  savePayment: (payload: SavePaymentPayload) =>
    ipcRenderer.invoke(IpcChannels.SAVE_ORDER_PAYMENT, payload) as Promise<void>,
  testPrint: (target) => ipcRenderer.invoke(IpcChannels.TEST_PRINT, target) as Promise<string>,
  getSettings: () =>
    ipcRenderer.invoke(IpcChannels.GET_SETTINGS) as Promise<Record<string, string>>,
  updateSettings: (printerType, deviceName) =>
    ipcRenderer.invoke(IpcChannels.UPDATE_SETTINGS, printerType, deviceName) as Promise<void>,
  removePrinter: (printerType) =>
    ipcRenderer.invoke(IpcChannels.REMOVE_PRINTER, printerType) as Promise<void>,
  getMaxPrinters: () => ipcRenderer.invoke(IpcChannels.GET_MAX_PRINTERS) as Promise<number>,
  getInvoiceSequenceStatus: () =>
    ipcRenderer.invoke(
      IpcChannels.GET_INVOICE_SEQUENCE_STATUS,
    ) as Promise<InvoiceSequenceStatus | null>,
  resetInvoiceSequence: () =>
    ipcRenderer.invoke(IpcChannels.RESET_INVOICE_SEQUENCE) as Promise<void>,
  getServerStatus: () =>
    ipcRenderer.invoke(IpcChannels.GET_SERVER_STATUS) as Promise<ServerStatus>,
  listApiDevices: () => ipcRenderer.invoke(IpcChannels.LIST_API_DEVICES) as Promise<ApiDevice[]>,
  createPairingCode: () => ipcRenderer.invoke(IpcChannels.CREATE_PAIRING_CODE) as Promise<PairingCode>,
  cancelPairingCode: () => ipcRenderer.invoke(IpcChannels.CANCEL_PAIRING_CODE) as Promise<void>,
  revokeApiDevice: (id) => ipcRenderer.invoke(IpcChannels.REVOKE_API_DEVICE, id) as Promise<void>,
  resetApiDevicePin: (id) => ipcRenderer.invoke(IpcChannels.RESET_API_DEVICE_PIN, id) as Promise<void>,
  invoke: (channel, ...args) => ipcRenderer.invoke(channel, ...args),
  onOrderReceived: (cb) => on<OrderWithStatus>(IpcChannels.ORDER_RECEIVED, cb),
  onOrderStatusChanged: (cb) => on<OrderWithStatus>(IpcChannels.ORDER_STATUS_CHANGED, cb),
  onPrinterStatus: (cb) => on<PrinterInfo[]>(IpcChannels.PRINTER_STATUS, cb),
  onServerStatus: (cb) => on<ServerStatus>(IpcChannels.SERVER_STATUS, cb),
  getOfflineStatus: () => ipcRenderer.invoke(IpcChannels.GET_OFFLINE_STATUS) as Promise<OfflineStatus>,
  onOfflineStatus: (cb) => on<OfflineStatus>(IpcChannels.OFFLINE_STATUS, cb),
  onLiveChange: (cb) => on<LiveChange>(IpcChannels.LIVE_CHANGED, cb),
  getUpdateStatus: () => ipcRenderer.invoke(IpcChannels.GET_UPDATE_STATUS) as Promise<UpdateStatus>,
  checkForUpdates: () => ipcRenderer.invoke(IpcChannels.CHECK_FOR_UPDATES) as Promise<UpdateStatus>,
  getInstallCheck: () => ipcRenderer.invoke(IpcChannels.GET_INSTALL_CHECK) as Promise<InstallCheck>,
  installUpdate: () => ipcRenderer.invoke(IpcChannels.INSTALL_UPDATE) as Promise<void>,
  setUpdateChannel: (channel) =>
    ipcRenderer.invoke(IpcChannels.SET_UPDATE_CHANNEL, channel) as Promise<UpdateStatus>,
  onUpdateStatus: (cb) => on<UpdateStatus>(IpcChannels.UPDATE_STATUS, cb),
  getAlerts: () => ipcRenderer.invoke(IpcChannels.GET_ALERTS) as Promise<AlertSnapshot>,
  markAlertsRead: () => ipcRenderer.invoke(IpcChannels.MARK_ALERTS_READ) as Promise<AlertSnapshot>,
  clearAlerts: () => ipcRenderer.invoke(IpcChannels.CLEAR_ALERTS) as Promise<AlertSnapshot>,
  dismissKotAlert: (orderId) => ipcRenderer.invoke(IpcChannels.DISMISS_KOT_ALERT, orderId) as Promise<AlertSnapshot>,
  saveAlertSettings: (patch) => ipcRenderer.invoke(IpcChannels.SAVE_ALERT_SETTINGS, patch) as Promise<AlertSnapshot>,
  onAlerts: (cb) => on<AlertPush>(IpcChannels.ALERTS_CHANGED, cb),
  onAlertOpened: (cb) => on<DesktopAlert>(IpcChannels.ALERT_OPENED, cb),
  getTimings: () => ipcRenderer.invoke(IpcChannels.GET_TIMINGS) as Promise<TimingSnapshot>,
  resetTimings: () => ipcRenderer.invoke(IpcChannels.RESET_TIMINGS) as Promise<void>,
  recordScreenTiming: (screen, ms, failed) =>
    ipcRenderer.invoke(IpcChannels.RECORD_SCREEN_TIMING, screen, ms, failed) as Promise<void>,
};

contextBridge.exposeInMainWorld('api', api);
