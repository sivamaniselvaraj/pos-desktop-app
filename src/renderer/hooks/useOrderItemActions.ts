import type { EditorApproval, OrderDetailItem, OrderDiscountMode } from '@shared/types';

type Notify = (type: 'success' | 'error', text: string) => void;

/**
 * The Order detail window's write handlers (change quantity, remove item,
 * discount), shared by the Dashboard tables tab, the Dashboard Takeaway tab and
 * the Orders list. Each sends the IPC call, shows a success message and then runs
 * the screen's own `refreshAfterWrite`.
 *
 * A failed write throws back to the dialog that called it (ApprovalModal shows a
 * wrong PIN, DiscountModal its error). `refreshAfterWrite` must catch its own
 * errors so a refresh hiccup after a good write is never shown as a failed
 * approval. Offline and queued orders need nothing here: the main process routes
 * these calls through `sync/offlineEdits.ts` (docs/OFFLINE_EDITS.md).
 *
 * See docs/ORDER_DETAIL_MODAL.md (Shared edit handlers).
 */
export function useOrderItemActions(notify: Notify, refreshAfterWrite: () => Promise<void>) {
  async function handleEditItem(
    orderItemId: string,
    quantity: number,
    reason: string,
    approval: EditorApproval,
  ): Promise<void> {
    await window.api.editOrderItem({ orderItemId, quantity, reason, approval });
    notify('success', 'Item updated');
    await refreshAfterWrite();
  }

  async function handleDeleteItem(item: OrderDetailItem, reason: string, approval: EditorApproval): Promise<void> {
    await window.api.deleteOrderItem(item.orderItemId, reason, approval);
    notify('success', 'Item removed');
    await refreshAfterWrite();
  }

  async function handleDiscount(
    orderIds: string[],
    mode: OrderDiscountMode,
    value: number | undefined,
    reason: string,
  ): Promise<void> {
    await window.api.setOrderDiscount({ orderIds, mode, value, reason });
    notify(
      'success',
      mode === 'none' ? 'Discount removed' : mode === 'complimentary' ? 'Marked complimentary' : 'Discount applied',
    );
    await refreshAfterWrite();
  }

  return { handleEditItem, handleDeleteItem, handleDiscount };
}
