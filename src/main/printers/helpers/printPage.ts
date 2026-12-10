import { promises as fs } from 'fs';
import path from 'path';
import { app, type BrowserWindow } from 'electron';

/**
 * printPage.ts
 * ---------------------------------------------------------------------------
 * Puts a print page (bill, KOT, test slip) into a hidden print window, for the
 * HTML method (htmlPrint.ts) and the Image method (imagePrint.ts).
 *
 * Loading the page as a URL has failed on the Windows PC more than once with
 * ERR_FAILED (-2): as a data: URL (2026-11-03) and as a temp file through
 * loadFile (Image method KOTs to "RP3200 plus(E)", 2026-12-08, every attempt).
 * So the page is no longer loaded from anywhere: the window opens about:blank
 * (nothing to read from disk or decode) and the page is written into it with
 * document.write. The print pages are self-contained (inline CSS, no images,
 * fonts or scripts), so nothing else needs loading.
 *
 * If that fails too, the old way (a temp file and loadFile) is tried, with a
 * new file name for each job so a file still held by antivirus or the previous
 * job cannot get in the way. The error names both failures, and the details
 * (failing URL, renderer crash) go to main.log.
 *
 * See docs/IMAGE_PRINT.md and docs/HTML_PRINT.md.
 * ---------------------------------------------------------------------------
 */

/** Short loader code, e.g. "ERR_FAILED (-2)", never the whole URL. */
const shortCode = (err: unknown): string => {
  const raw = err instanceof Error ? err.message : String(err);
  return /ERR_[A-Z_]+ \(-?\d+\)/.exec(raw)?.[0] ?? raw.slice(0, 120);
};

/** Script that replaces the blank page with `html`. Exported for tests. */
export function writePageScript(html: string): string {
  return (
    `document.open(); document.write(${JSON.stringify(html)}); document.close();` +
    ` !!(document.body && document.body.childElementCount > 0)`
  );
}

async function writeInto(win: BrowserWindow, html: string): Promise<void> {
  await win.loadURL('about:blank');
  const ok = (await win.webContents.executeJavaScript(writePageScript(html))) as boolean;
  if (!ok) throw new Error('the page came out empty');
}

let fileCounter = 0;

async function loadFromFile(win: BrowserWindow, html: string, prefix: string): Promise<void> {
  const dir = path.join(app.getPath('temp'), 'virunthagam-pos-print');
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, `${prefix}-${process.pid}-${++fileCounter}.html`);
  await fs.writeFile(file, html, 'utf8');
  try {
    await win.loadFile(file);
  } finally {
    // The page is in memory once loaded (or failed); the file is not needed again.
    fs.unlink(file).catch(() => undefined);
  }
}

/**
 * Put `html` into `win`. Throws "<a> / <b>" with both short codes when neither
 * way works. `label` names the job in main.log; `prefix` names the fallback file.
 */
export async function loadPrintPage(
  win: BrowserWindow,
  html: string,
  label: string,
  prefix: string,
): Promise<void> {
  const notes: string[] = [];
  const onFail = (_e: unknown, code: number, desc: string, url: string, mainFrame: boolean) => {
    if (mainFrame) notes.push(`${desc} (${code}) at ${url.slice(0, 80)}`);
  };
  const onGone = (_e: unknown, d: { reason: string; exitCode: number }) =>
    notes.push(`renderer ${d.reason} (exit ${d.exitCode})`);
  win.webContents.on('did-fail-load', onFail);
  win.webContents.on('render-process-gone', onGone);
  try {
    try {
      await writeInto(win, html);
      return;
    } catch (first) {
      const firstCode = shortCode(first);
      console.warn(`[printPage] ${label}: writing the page failed (${firstCode}); trying a temp file.`);
      if (win.isDestroyed()) throw new Error(`write: ${firstCode}`);
      try {
        await loadFromFile(win, html, prefix);
        console.warn(`[printPage] ${label}: loaded from a temp file instead.`);
      } catch (second) {
        throw new Error(`write: ${firstCode}; file: ${shortCode(second)}`);
      }
    }
  } catch (err) {
    if (notes.length) console.warn(`[printPage] ${label}: ${notes.join('; ')}`);
    throw err;
  } finally {
    if (!win.isDestroyed()) {
      win.webContents.removeListener('did-fail-load', onFail);
      win.webContents.removeListener('render-process-gone', onGone);
    }
  }
}
