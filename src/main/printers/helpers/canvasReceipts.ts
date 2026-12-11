import type { CanvasRenderingContext2D } from 'canvas';
import { taxBillLines } from '../../../shared/orderTotals';
import type { FoodOrder } from '../../../shared/types';
import type { Dots } from './imagePrintHelper';
import { billFooterLines, billHeaderLines, parseHeaderConfig } from '../printerManager';

/**
 * canvasReceipts.ts
 * ---------------------------------------------------------------------------
 * The bill, KOT and test slip drawn with node-canvas (the `canvas` package,
 * Cairo + Pango) for the "Canvas (ESC/POS)" print method (canvasPrint.ts,
 * docs/CANVAS_PRINT.md). Same content and order as the HTML pages in
 * htmlPrint.ts, but no browser window, no page and no file is involved: the
 * receipt is drawn straight into memory at 576 dots wide (72 mm at 203 dpi).
 *
 * Built on 2026-12-11 to test whether drawing without Chromium avoids the
 * Image method's "could not prepare the page (ERR_FAILED (-2))" on the
 * Windows PC.
 * ---------------------------------------------------------------------------
 */

type CanvasModule = typeof import('canvas');

/** Dots across the paper: 72 mm at 203 dpi (8 dots per mm). */
export const CANVAS_DOTS = 576;
/** Side margin, like the HTML page's 2 mm padding. */
const MARGIN = 16;
const CONTENT = CANVAS_DOTS - MARGIN * 2;
const TOP = 16;
const BOTTOM = 24;
/** Longest ticket we print (about 1.5 m), as in the Image method. */
const MAX_DOTS = 12_000;
/** Pixels darker than this (0-255) print black, as in the Image method. */
const THRESHOLD = 160;

// Sizes: the HTML page's CSS px times 2.12 (72 mm page zoomed to 576 dots).
const S = { base: 25, note: 28, item: 30, qty: 32, lg: 42, xl: 51 };
// Pango takes a list of families and falls back per character, so Latin text
// uses the first and Tamil and ₹ come from whichever font has them. Windows:
// Arial / Segoe UI, Nirmala UI (Tamil and ₹). Linux: Noto.
const FAMILY = 'Arial, "Segoe UI", "Nirmala UI", Latha, "Noto Sans", "Noto Sans Tamil", sans-serif';

interface Style {
  size: number;
  bold?: boolean;
  italic?: boolean;
}
type Align = 'left' | 'center' | 'right';

const fontOf = (s: Style) =>
  `${s.italic ? 'italic ' : ''}${s.bold ? 'bold ' : ''}${s.size}px ${FAMILY}`;
const lineHeight = (s: Style) => Math.ceil(s.size * 1.35);
const money = (n: number) => `₹ ${Number(n).toFixed(2)}`;

// ---- Loading node-canvas ------------------------------------------------------

let canvasMod: CanvasModule | null = null;
let fontsRegistered = false;

/**
 * Load the native canvas module on first use, so the app still starts (and
 * the other methods still print) when it cannot load on a PC.
 */
export function loadCanvas(): CanvasModule {
  if (canvasMod) return canvasMod;
  try {
    // require, not import(): loaded lazily like the other native modules (escposPrinter.ts).
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    canvasMod = require('canvas') as CanvasModule;
  } catch (err) {
    throw new Error(
      `the canvas module could not load (${err instanceof Error ? err.message : String(err)}). ` +
        'Reinstall the app (64-bit Windows only), or choose another print method.',
    );
  }
  registerWindowsFonts(canvasMod);
  return canvasMod;
}

/**
 * Register the Windows fonts we draw with, by file, before the first canvas is
 * made. Pango usually finds system fonts by itself; registering makes sure
 * Tamil and ₹ do not depend on that. Missing files are skipped.
 */
function registerWindowsFonts(mod: CanvasModule): void {
  if (fontsRegistered || process.platform !== 'win32') return;
  fontsRegistered = true;
  const dir = `${process.env.WINDIR || 'C:\\Windows'}\\Fonts`;
  const files: [string, string, 'normal' | 'bold'][] = [
    ['arial.ttf', 'Arial', 'normal'],
    ['arialbd.ttf', 'Arial', 'bold'],
    ['Nirmala.ttf', 'Nirmala UI', 'normal'],
    ['NirmalaB.ttf', 'Nirmala UI', 'bold'],
    ['latha.ttf', 'Latha', 'normal'],
    ['lathab.ttf', 'Latha', 'bold'],
  ];
  const done: string[] = [];
  for (const [file, family, weight] of files) {
    try {
      mod.registerFont(`${dir}\\${file}`, { family, weight });
      done.push(file);
    } catch {
      /* not on this PC */
    }
  }
  console.log(`[canvasPrint] fonts registered: ${done.join(', ') || 'none (using system lookup)'}`);
}

// ---- A receipt: draw operations laid out top to bottom -----------------------

type Op = (ctx: CanvasRenderingContext2D) => void;

class Sheet {
  y = TOP;
  private ops: Op[] = [];

  constructor(private m: CanvasRenderingContext2D) {}

  width(text: string, style: Style): number {
    this.m.font = fontOf(style);
    return this.m.measureText(text).width;
  }

  /** Word-wrap to `max` dots; a word longer than a line is broken by characters. */
  wrap(text: string, style: Style, max: number): string[] {
    const out: string[] = [];
    for (const para of String(text ?? '').split(/\r?\n/)) {
      let line = '';
      for (const word of para.split(/\s+/).filter(Boolean)) {
        const next = line ? `${line} ${word}` : word;
        if (this.width(next, style) <= max) {
          line = next;
          continue;
        }
        if (line) out.push(line);
        line = '';
        if (this.width(word, style) <= max) {
          line = word;
          continue;
        }
        let part = '';
        for (const ch of Array.from(word)) {
          if (part && this.width(part + ch, style) > max) {
            out.push(part);
            part = '';
          }
          part += ch;
        }
        line = part;
      }
      out.push(line);
    }
    return out.length ? out : [''];
  }

  private put(text: string, style: Style, x: number, align: Align, y: number): void {
    this.ops.push((ctx) => {
      ctx.font = fontOf(style);
      ctx.textAlign = align;
      ctx.fillText(text, x, y);
    });
  }

  /** Text across the full width (or from `indent`), wrapped. */
  text(text: string, style: Style = { size: S.base }, align: Align = 'left', indent = 0): void {
    const max = CONTENT - indent;
    const x =
      align === 'center'
        ? MARGIN + indent + max / 2
        : align === 'right'
          ? MARGIN + CONTENT
          : MARGIN + indent;
    for (const l of this.wrap(text, style, max)) {
      this.put(l, style, x, align, this.y);
      this.y += lineHeight(style);
    }
  }

  /** Left text and right text on one line (the left side wraps). */
  pair(left: string, right: string, style: Style = { size: S.base }): void {
    const rw = this.width(right, style);
    const lines = this.wrap(left, style, CONTENT - rw - 12);
    this.put(right, style, MARGIN + CONTENT, 'right', this.y);
    for (const l of lines) {
      this.put(l, style, MARGIN, 'left', this.y);
      this.y += lineHeight(style);
    }
  }

  /** "Key :  value" with the key column 26 mm wide, as on the HTML page. */
  kv(key: string, value: string, style: Style = { size: S.base }): void {
    const keyW = 26 * 8;
    this.put(`${key} :`, style, MARGIN, 'left', this.y);
    for (const l of this.wrap(value, style, CONTENT - keyW - 12)) {
      this.put(l, style, MARGIN + keyW + 12, 'left', this.y);
      this.y += lineHeight(style);
    }
  }

  rule(thick = false): void {
    const h = thick ? 4 : 2;
    const y = this.y + 8;
    this.ops.push((ctx) => ctx.fillRect(MARGIN, y, CONTENT, h));
    this.y += 16 + h;
  }

  gap(dots: number): void {
    this.y += dots;
  }

  /** White text on a black box, centred (DUPLICATE BILL). */
  inverse(text: string, style: Style): void {
    const w = this.width(text, style) + 32;
    const h = lineHeight(style) + 4;
    const x = MARGIN + (CONTENT - w) / 2;
    const y = this.y;
    this.ops.push((ctx) => {
      ctx.fillRect(x, y, w, h);
      ctx.fillStyle = '#fff';
      ctx.font = fontOf(style);
      ctx.textAlign = 'center';
      ctx.fillText(text, MARGIN + CONTENT / 2, y + 2);
      ctx.fillStyle = '#000';
    });
    this.y += h;
  }

  /** A raw drawing of `h` dots high at the current line. */
  draw(h: number, fn: (ctx: CanvasRenderingContext2D, y: number) => void): void {
    const y = this.y;
    this.ops.push((ctx) => fn(ctx, y));
    this.y += h;
  }

  /** Draw everything on a canvas of the exact height. */
  render(mod: CanvasModule) {
    const height = Math.min(MAX_DOTS, Math.max(1, Math.ceil(this.y + BOTTOM)));
    const canvas = mod.createCanvas(CANVAS_DOTS, height);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, CANVAS_DOTS, height);
    ctx.fillStyle = '#000';
    ctx.textBaseline = 'top';
    for (const op of this.ops) op(ctx);
    return canvas;
  }
}

async function newSheet(): Promise<{ mod: CanvasModule; sheet: Sheet }> {
  const mod = loadCanvas();
  const scratch = mod.createCanvas(10, 10).getContext('2d');
  return { mod, sheet: new Sheet(scratch) };
}

// ---- Bill, KOT and test slip (content as in htmlPrint.ts) -------------------

function drawBill(sheet: Sheet, order: FoodOrder, isDuplicate: boolean): void {
  const header = parseHeaderConfig(order.headerConfig);
  const base: Style = { size: S.base };
  sheet.text(
    header?.restaurantName?.trim() || order.outlet?.name || 'VIRUNTHAGAM POS',
    { size: S.lg, bold: true },
    'center',
  );
  for (const l of billHeaderLines(order)) sheet.text(l, base, 'center');
  sheet.rule();
  if (isDuplicate) {
    sheet.inverse('DUPLICATE BILL', { size: S.base, bold: true });
    sheet.rule();
  }

  sheet.text(`Name: ${order.customerName ?? ''}`);
  sheet.gap(8);
  sheet.kv('Date', new Date(order.createdAt).toLocaleString('en-IN'));
  sheet.kv(
    'Bill No.',
    String(order.orderNumber) ??
      (order.orderNumbers && order.orderNumbers.length > 0
        ? order.orderNumbers.join(', ')
        : String(order.orderNumber)),
  );
  if (order.invoiceNumber) sheet.kv('Invoice No.', order.invoiceNumber);
  sheet.kv('Type', order.orderType.toUpperCase());
  if (order.customerPhone) sheet.kv('Phone', order.customerPhone);
  if (order.deliveryAddress) sheet.kv('Address', order.deliveryAddress);
  sheet.rule();

  // Item table: Qty, Price and Amount right-aligned, as wide as their longest value.
  const bold: Style = { size: S.base, bold: true };
  const rows = order.items.map((i: any) => [
    String(i.quantity),
    money(i.price),
    money(i.price * i.quantity),
  ]);
  const heads = ['Qty', 'Price', 'Amount'];
  const colW = heads.map((h, c) =>
    Math.max(sheet.width(h, bold), ...rows.map((r: string[]) => sheet.width(r[c], base))),
  );
  const GAP = 14;
  const itemW = CONTENT - colW.reduce((a, b) => a + b + GAP, 0);
  // Right edges of the three number columns.
  const rights: number[] = [];
  let edge = MARGIN + CONTENT;
  for (let c = 2; c >= 0; c--) {
    rights[c] = edge;
    edge -= colW[c] + GAP;
  }
  const tableRow = (name: string, cells: string[], style: Style) => {
    const lines = sheet.wrap(name, style, itemW);
    sheet.draw(lineHeight(style) * lines.length, (ctx, y) => {
      ctx.font = fontOf(style);
      ctx.textAlign = 'left';
      lines.forEach((l, k) => ctx.fillText(l, MARGIN, y + k * lineHeight(style)));
      ctx.textAlign = 'right';
      cells.forEach((v, c) => ctx.fillText(v, rights[c], y));
    });
  };
  tableRow('Item', heads, bold);
  let totalQty = 0;
  order.items.forEach((item: any, k: any) => {
    totalQty += item.quantity;
    tableRow(item.name, rows[k], base);
    if (item.specialInstructions)
      sheet.text(`* ${item.specialInstructions}`, { size: S.base, italic: true }, 'left', 16);
  });
  sheet.rule();

  sheet.pair('Total Qty', String(totalQty));
  sheet.pair('Subtotal', money(order.subtotal));
  for (const t of taxBillLines(order.taxBreakdown, order.tax)) sheet.pair(t.label, money(t.amount));
  if (order.containerCharge && order.containerCharge > 0)
    sheet.pair('Container Charge', money(order.containerCharge));
  if (order.discount && order.discount > 0) {
    sheet.pair(order.isComplimentary ? 'Complimentary' : 'Discount', '-' + money(order.discount));
  }
  sheet.rule(true);
  sheet.text(`TOTAL ${money(order.total)}`, { size: S.lg, bold: true }, 'center');
  sheet.rule(true);

  if (order.specialNotes) {
    sheet.text('Special Notes', bold, 'center');
    sheet.text(order.specialNotes);
    sheet.gap(8);
  }
  const footer = billFooterLines(order);
  for (const f of footer) sheet.text(f, base, 'center');
  if (footer.length) sheet.gap(8);
  sheet.text('Thank you! Please visit again.', base, 'center');
  sheet.text('Powered by Virunthagam', base, 'center');
}

function drawKot(sheet: Sheet, order: FoodOrder): void {
  const bold: Style = { size: S.base, bold: true };
  sheet.text(
    order.orderType === 'pickup' ? 'TAKEAWAY KOT' : 'KOT',
    { size: S.lg, bold: true },
    'center',
  );
  if (order.orderType !== 'pickup' && order.isRunningOrder)
    sheet.text('** RUNNING ORDER **', bold, 'center');
  if (order.offlineRef) sheet.text('** OFFLINE KOT **', bold, 'center');
  sheet.rule();

  const table =
    order.tableNumber != null && String(order.tableNumber).trim() !== ''
      ? String(order.tableNumber)
      : '-';
  sheet.text(`Table: ${table}`, { size: S.xl, bold: true });
  sheet.kv('Order #', order.offlineRef ?? String(order.orderNumber));
  sheet.kv('Type', order.orderType.toUpperCase());
  sheet.kv('Time', new Date(order.createdAt).toLocaleString('en-IN'));
  if (order.placedBy) sheet.kv('Placed By', order.placedBy);
  sheet.rule();

  // Qty column 11 mm wide, as on the HTML page.
  const QTY_W = 11 * 8;
  sheet.draw(lineHeight(bold), (ctx, y) => {
    ctx.font = fontOf(bold);
    ctx.textAlign = 'left';
    ctx.fillText('Qty', MARGIN, y);
    ctx.fillText('Item', MARGIN + QTY_W, y);
  });
  const qtyStyle: Style = { size: S.qty, bold: true };
  const nameStyle: Style = { size: S.item, bold: true };
  const noteStyle: Style = { size: S.note, bold: true, italic: true };
  let totalQty = 0;
  for (const item of order.items) {
    totalQty += item.quantity;
    const top = sheet.y;
    sheet.draw(0, (ctx, y) => {
      ctx.font = fontOf(qtyStyle);
      ctx.textAlign = 'left';
      ctx.fillText(String(item.quantity), MARGIN, y);
    });
    sheet.text(item.name, nameStyle, 'left', QTY_W);
    if (item.notes)
      sheet.text(`* ${item.notes}`, noteStyle, 'left', QTY_W);
    sheet.y = Math.max(sheet.y, top + lineHeight(qtyStyle)) + 4;
  }
  sheet.rule();
  sheet.text(`Total Qty: ${totalQty}`, { size: S.lg, bold: true });
  if (order.specialNotes) {
    sheet.rule();
    sheet.text('Notes:', bold);
    sheet.text(order.specialNotes);
  }
}

async function drawTest(sheet: Sheet, printerName: string, method: string): Promise<void> {
  const base: Style = { size: S.base };
  sheet.text('TEST PRINT', { size: S.lg, bold: true }, 'center');
  sheet.rule();
  sheet.kv('Printer', printerName);
  sheet.kv('Time', new Date().toLocaleString('en-IN'));
  sheet.kv('Method', method);
  sheet.gap(6);
  sheet.text('தமிழ் · ₹ 123.45', base, 'center');
  sheet.text('விருந்தகம் · ₹ 450.00', { size: S.lg, bold: true }, 'center');
  sheet.gap(10);

  // A QR code, drawn module by module so every square is solid black.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const QRCode = require('qrcode') as typeof import('qrcode');
  const qr = QRCode.create(`Virunthagam POS test ${new Date().toISOString()}`, {
    errorCorrectionLevel: 'M',
  });
  const n = qr.modules.size;
  const scale = Math.max(2, Math.floor(240 / (n + 2)));
  const side = (n + 2) * scale;
  sheet.draw(side, (ctx, y) => {
    const x0 = MARGIN + (CONTENT - side) / 2 + scale;
    for (let r = 0; r < n; r++)
      for (let c = 0; c < n; c++)
        if (qr.modules.get(r, c)) ctx.fillRect(x0 + c * scale, y + scale + r * scale, scale, scale);
  });
  sheet.text('Scan: the QR prints as dots too', base, 'center');
  sheet.rule();
  sheet.text('If you can read this,', base, 'center');
  sheet.text('printing works.', base, 'center');
}

// ---- Public: draw a job, as dots and as a PNG --------------------------------

export type CanvasJob =
  | { kind: 'bill'; order: FoodOrder; isDuplicate: boolean }
  | { kind: 'kot'; order: FoodOrder }
  | { kind: 'test'; printerName: string; method: string };

export interface CanvasReceipt {
  dots: Dots;
  /** The same picture as a PNG (kept as the last job's picture, for checking). */
  png: () => Buffer;
}

/** Draw a job with node-canvas and turn it into black and white dots. */
export async function drawCanvasJob(job: CanvasJob): Promise<CanvasReceipt> {
  const { mod, sheet } = await newSheet();
  if (job.kind === 'bill') drawBill(sheet, job.order, job.isDuplicate);
  else if (job.kind === 'kot') drawKot(sheet, job.order);
  else await drawTest(sheet, job.printerName, job.method);
  const canvas = sheet.render(mod);
  const { width, height } = canvas;
  const px = canvas.getContext('2d').getImageData(0, 0, width, height).data;
  const rowBytes = width / 8;
  const data = Buffer.alloc(rowBytes * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const lum = (px[i] * 299 + px[i + 1] * 587 + px[i + 2] * 114) / 1000;
      if (lum < THRESHOLD) data[y * rowBytes + (x >> 3)] |= 0x80 >> (x & 7);
    }
  }
  return { dots: { width, height, data }, png: () => canvas.toBuffer('image/png') };
}
