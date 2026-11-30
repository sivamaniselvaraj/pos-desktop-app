import { useCallback, useEffect, useRef, useState } from 'react';
import type { ActiveTakeawayOrder } from '@shared/types';
import { useLiveChange } from '../live/useLiveChange';

/**
 * Open takeaway / pickup / delivery orders for the Dashboard's Takeaway tab
 * (`listActiveTakeaway`, docs/DASHBOARD_TAKEAWAY.md). `enabled` is false for a
 * user without orders.view: nothing is read and the tab is hidden.
 */
export function useActiveTakeaway(enabled: boolean) {
  const [orders, setOrders] = useState<ActiveTakeawayOrder[]>([]);
  const [truncated, setTruncated] = useState(false);
  const [loading, setLoading] = useState(enabled);
  const [error, setError] = useState<string | null>(null);
  const [updatedAt, setUpdatedAt] = useState<Date | null>(null);
  const inFlight = useRef(false);
  const again = useRef(false);

  const reload = useCallback(async () => {
    if (!enabled) return;
    if (inFlight.current) {
      again.current = true; // a change came in while reading: read once more
      return;
    }
    inFlight.current = true;
    try {
      const result = await window.api.listActiveTakeaway();
      setOrders(result.orders);
      setTruncated(result.truncated);
      setError(null);
      setUpdatedAt(new Date());
    } catch (err) {
      // Keep the last list on screen; only say that it could not be refreshed.
      setError(err instanceof Error ? err.message : 'Failed to load takeaway orders');
    } finally {
      inFlight.current = false;
      setLoading(false);
      if (again.current) {
        again.current = false;
        setTimeout(() => void reloadRef.current(), 0);
      }
    }
  }, [enabled]);
  const reloadRef = useRef(reload);
  reloadRef.current = reload;

  // Read on open, then whenever this outlet's orders change (live updates,
  // docs/LIVE_UPDATES.md; also while the Tables tab is shown, so the count on
  // the Takeaway tab stays current).
  useEffect(() => {
    if (enabled) void reload();
  }, [enabled, reload]);
  useLiveChange(['orders'], () => void reload(), enabled);

  return { orders, truncated, loading, error, updatedAt, reload };
}
