import { useEffect, useState } from 'react';
import type { OrderQueueEvent, OrderQueueStatus, OrderSyncLog } from '@shared/orderQueueTypes';

/** Order queue (docs/ORDER_QUEUE.md): read once, then pushed by the main process on every change. */
export function useOrderQueue(): OrderQueueStatus | null {
  const [status, setStatus] = useState<OrderQueueStatus | null>(null);
  useEffect(() => {
    let active = true;
    void window.api
      .getOrderQueue()
      .then((s) => {
        if (active) setStatus(s);
      })
      .catch(() => undefined);
    const off = window.api.onOrderQueue(setStatus);
    return () => {
      active = false;
      off();
    };
  }, []);
  return status;
}

/** Calls `cb` when a queued order that nobody was waiting for is placed or fails. */
export function useOrderQueueEvents(cb: (e: OrderQueueEvent) => void): void {
  useEffect(() => window.api.onOrderQueueEvent(cb), [cb]);
}

/** Order sync page: requests that left the queue (placed or not), read once, then pushed on every change. */
export function useOrderSyncLog(): OrderSyncLog | null {
  const [log, setLog] = useState<OrderSyncLog | null>(null);
  useEffect(() => {
    let active = true;
    void window.api
      .getOrderSyncLog()
      .then((l) => {
        if (active) setLog(l);
      })
      .catch(() => undefined);
    const off = window.api.onOrderSyncLog(setLog);
    return () => {
      active = false;
      off();
    };
  }, []);
  return log;
}
