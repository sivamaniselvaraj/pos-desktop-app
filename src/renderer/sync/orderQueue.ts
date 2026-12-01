import type { OrderQueueJobView } from '@shared/orderQueueTypes';

/** One line for a queued order request (docs/ORDER_QUEUE.md). */
export function queueStateText(j: OrderQueueJobView): string {
  switch (j.state) {
    case 'waiting':
      return 'Waiting to send';
    case 'sending':
      return j.attempts > 1 ? `Sending (try ${j.attempts})` : 'Sending';
    case 'retrying':
      if (j.waitingForConnection) return 'Offline, sends when the connection is back';
      return j.retryInSeconds != null && j.retryInSeconds > 0
        ? `Not sent yet, trying again in ${j.retryInSeconds} s (try ${j.attempts})`
        : `Not sent yet, trying again (try ${j.attempts})`;
    case 'failed':
      return 'Not placed';
  }
}

/** "45 s", "12 min", "1 h 5 min" between two times. */
export function durationText(fromIso: string, to: number): string {
  const s = Math.max(0, Math.round((to - Date.parse(fromIso)) / 1000));
  if (s < 60) return `${s} s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min`;
  return `${Math.floor(m / 60)} h ${m % 60} min`;
}
