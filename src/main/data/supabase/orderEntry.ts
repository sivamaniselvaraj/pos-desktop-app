import { getAuthedClient } from './sessionClient';
import type { OrderEntryRepository } from '../ports';
import { DINE_IN_ORDER_TYPE, OrderItem, type TaxRates } from '../../../shared/types';

export const orderEntry: OrderEntryRepository = {
  async getTaxRates() {
    const { data, error } = await getAuthedClient().rpc('effective_tax_rates');
    if (error) throw new Error(error.message);
    const out: TaxRates = { defaultRate: { name: 'GST', ratePercent: 0, configured: false }, byCategory: {} };
    for (const r of (data ?? []) as Record<string, unknown>[]) {
      const rate = { name: String(r.tax_name || 'GST'), ratePercent: Number(r.rate ?? 0) };
      if (r.category_id) out.byCategory[String(r.category_id)] = rate;
      else out.defaultRate = { ...rate, configured: r.configured === true };
    }
    return out;
  },

  async placeOrderOnce(a) {
    const { data, error } = await getAuthedClient().rpc('place_order_once', {
      p_order_type: a.orderType,
      p_table_id: a.tableId,
      // Prices are read from the menu by the database; only item, quantity and note are sent.
      p_items: a.items.map((i) => ({
        menu_item_id: i.menuItemId,
        quantity: i.quantity,
        ...(i.note ? { note: i.note } : {}),
      })),
      p_client_request_id: a.clientRequestId,
      p_outlet_id: a.outletId,
      p_customer_name: a.customerName,
      p_customer_phone: a.customerPhone,
      p_notes: a.notes,
      ...(a.waiterId
        ? { p_waiter_id: a.waiterId, p_device_name: a.deviceName ?? null, p_device_id: a.deviceId ?? null }
        : {}),
      ...(a.kotPrinted ? { p_kot_printed: true } : {}),
      ...(a.offlineOrderRef ? { p_offline_order_ref: a.offlineOrderRef } : {}),
      ...(a.offlineInvoiceRef ? { p_offline_invoice_ref: a.offlineInvoiceRef } : {}),
    });
    if (error) throw new Error(error.message);
    const r = (data ?? {}) as { order_id?: string; order_number?: number; invoice_number?: string, duplicate?: boolean };
    if (!r.order_id) throw new Error('The order was not created.');
    return {
      orderId: String(r.order_id),
      orderNumber: Number(r.order_number ?? 0),
      invoiceNumber: String(r.invoice_number),
      duplicate: r.duplicate === true,
    };
  },

  async getLastNumbers() {
      const { data, error } = await getAuthedClient().rpc('get_last_order_numbers');
      if (error) throw new Error(error.message);
      const r = (data ?? {}) as Record<string, unknown>;
      return {
        orderNumber: r.order_number != null ? Number(r.order_number) : undefined,
        invoiceNumber: r.invoice_number ? String(r.invoice_number) : undefined,
      };
    },

  async getOrderSummary(orderId) {
    try {
      const { data } = await getAuthedClient()
        .from('orders')
        .select('order_number, invoice_number')
        .eq('id', orderId)
        .single();
      if (!data) return {};
      return {
        orderNumber: data.order_number != null ? Number(data.order_number) : undefined,
        invoiceNumber: data.invoice_number ? String(data.invoice_number) : undefined,
      };
    } catch {
      return {};
    }
  },
};
