import { promises as fs } from 'fs';
import path from 'path';
import { app } from 'electron';
import { drawCanvasJob, type CanvasJob } from './canvasReceipts';
import { sendSpooler, sendTcp, toEscPos, type ImageTarget } from './imagePrintHelper';
import { PrintTimeoutError, withTimeout } from '../printQueueManager';
import { config } from '../../config';

/**
 * canvasPrint.ts
 * ---------------------------------------------------------------------------
 * "Canvas (ESC/POS)" print method (docs/CANVAS_PRINT.md), added 2026-12-11 to
 * test on the Windows PC. The bill, KOT or test slip is drawn with node-canvas
 * (canvasReceipts.ts) instead of in a hidden Chromium window, so there is no
 * page to load and no ERR_FAILED (-2). The picture then goes the same way as
 * the Image method's: ESC/POS bit image (GS v 0) with a cut, straight to the
 * printer's network address over TCP, else a RAW job to the Windows printer
 * (imagePrint.ts sendTcp / sendSpooler).
 *
 * After each job the picture is saved as `canvas-last-<job>.png` in the logs
 * folder, so what was sent can be compared with what came out of the printer.
 * ---------------------------------------------------------------------------
 */

const JOB_TIMEOUT_MS = 30_000;
const GAP_MS = 500;

let chain: Promise<void> = Promise.resolve();

/** Print one job as a node-canvas picture (queued, one job at a time). */
export function printCanvas(job: CanvasJob, printerName: string): Promise<void> {
  const run = chain.then(() => printCanvasNow(job, printerName));
  chain = run.then(
    () => new Promise<void>((r) => setTimeout(r, GAP_MS)),
    () => new Promise<void>((r) => setTimeout(r, GAP_MS)),
  );
  return run;
}

async function printCanvasNow(job: CanvasJob, printerName: string): Promise<void> {
   const name = (printerName ?? '').trim();
    if (!name) throw new Error('No printer selected.');
    const address = config.printerAddresses[name];
  if (!name && !address) throw new Error('No printer selected.');
  try {
    await withTimeout(
      (async () => {
        let receipt;
        try {
          receipt = await drawCanvasJob(job);
        } catch (err) {
          throw new Error(
            `could not draw the ${job.kind} (${err instanceof Error ? err.message : String(err)})`,
          );
        }
        void saveLastPicture(job.kind, receipt.png);
        const bytes = toEscPos(receipt.dots);
        if (address) await sendTcp(address, bytes);
        else await sendSpooler(name, bytes);
      })(),
      JOB_TIMEOUT_MS,
      `Canvas print to "${name}"`,
    );
  } catch (err) {
    if (err instanceof PrintTimeoutError) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Canvas print to "${name}"${address && address !== name ? ` (${address})` : ''} failed: ${msg}`,
    );
  }
}

/** Keep the last picture of each kind next to the logs. Never fails the print. */
async function saveLastPicture(kind: CanvasJob['kind'], png: () => Buffer): Promise<void> {
  try {
    const dir = app.getPath('logs');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, `canvas-last-${kind}.png`), png());
  } catch (err) {
    console.warn(
      '[canvasPrint] could not save the picture:',
      err instanceof Error ? err.message : err,
    );
  }
}
