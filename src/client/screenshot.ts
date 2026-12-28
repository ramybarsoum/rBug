export const MAX_SIDE = 1600;
const MAX_BYTES = 3 * 1024 * 1024;

function pngFile(blob: Blob | null, filename: string): File {
  if (!blob) throw new Error('Could not create screenshot.');
  if (blob.size > MAX_BYTES) throw new Error('Screenshot exceeds 3 MiB.');
  return new File([blob], filename, { type: 'image/png' });
}

/** A box in viewport coordinates, as `getBoundingClientRect` returns it. */
export interface Box { top: number; left: number; bottom: number; right: number }

/** True when the box overlaps the viewport at all. */
export function onScreen(box: Box, width: number, height: number): boolean {
  return box.bottom > 0 && box.right > 0 && box.top < height && box.left < width;
}

/** The attribute that tells the copy how far an inner area was scrolled ("top,left"). */
export const SCROLL_MARK = 'data-rbug-scroll';

/** What the copy-side shift needs from an element, so it can be tested without a browser. */
export interface MarkedArea {
  getAttribute(name: string): string | null;
  removeAttribute(name: string): void;
  children: ArrayLike<{ style: { transform: string; position: string } }>;
}

/**
 * A copy of the page starts every inner scroll area at the top, so an error scrolled into view
 * inside a panel would be missing. In the copy only (the live page is never moved), each marked area
 * shifts its children by its scroll offset, signed (so right-to-left and reversed areas work).
 * Sticky children stay put: at scroll 0 they already sit at the top.
 */
export function shiftMarkedAreas(areas: ArrayLike<MarkedArea>): void {
  for (const area of Array.from(areas)) {
    const [top, left] = (area.getAttribute(SCROLL_MARK) ?? '').split(',').map(Number);
    area.removeAttribute(SCROLL_MARK);
    if (!Number.isFinite(top) || !Number.isFinite(left) || (!top && !left)) continue;
    for (const child of Array.from(area.children)) {
      if (child.style.position === 'sticky') continue;
      const own = child.style.transform && child.style.transform !== 'none' ? ` ${child.style.transform}` : '';
      child.style.transform = `translate(${-left!}px, ${-top!}px)${own}`;
    }
  }
}

/** The attribute that tells the copy to keep this row on one line. */
export const LINE_MARK = 'data-rbug-line';

/**
 * Adds the rule that keeps marked rows on one line to a copy, given and returned as an SVG data URL.
 * One rule, not an edit of each row: reading the copy of a large page back in takes seconds.
 */
export function holdLines(svgUrl: string): string {
  const content = svgUrl.indexOf('%3CforeignObject');
  if (content < 0) throw new Error('This is not a copy of the page.');
  const rule = encodeURIComponent(`<style>[${LINE_MARK}]{flex-wrap:nowrap!important}</style>`);
  return svgUrl.slice(0, content) + rule + svgUrl.slice(content);
}

/** True when every box is on one line: across for a row, down for a column. */
export function onOneLine(boxes: Box[], column = false): boolean {
  if (boxes.length < 2) return false;
  const [start, end] = column ? ['left', 'right'] as const : ['top', 'bottom'] as const;
  return Math.max(...boxes.map((b) => b[start])) < Math.min(...boxes.map((b) => b[end]));
}

/** True when every box is where it was, in the same size, measured from its own container. */
export function sameLayout(before: Box[], after: Box[]): boolean {
  return before.every((was, i) => {
    const now = after[i]!;
    return Math.abs(was.top - now.top) < 0.5 && Math.abs(was.left - now.left) < 0.5
      && Math.abs(was.bottom - now.bottom) < 0.5 && Math.abs(was.right - now.right) < 0.5;
  });
}

/** The items' boxes, measured from their container, so a row that only moved with its parent reads the same. */
function boxesIn(container: Element, items: Element[]): Box[] {
  const { top, left } = container.getBoundingClientRect();
  return items.map((item) => item.getBoundingClientRect())
    .map((b) => ({ top: b.top - top, left: b.left - left, bottom: b.bottom - top, right: b.right - left }));
}

/**
 * The rows the copy must keep on one line. The copy gets every width rounded, so a wrapping row that
 * fits exactly can lose its last item to a second line and show a layout bug the page doesn't have.
 * A row whose items would move without wrapping (`align-content`, `wrap-reverse`) is not one of them.
 * Finding that out holds the rows for a moment on the page: measured and put back before this returns,
 * so nothing is painted and no later step, slow or failed, can leave a row changed.
 */
function linesToHold(): HTMLElement[] {
  const rows = Array.from(document.querySelectorAll<HTMLElement>('body *')).flatMap((el) => {
    const style = getComputedStyle(el);
    if (style.flexWrap === 'nowrap' || !style.display.endsWith('flex')) return [];
    // An item with `display: contents` has no box: its children are the ones on the line.
    const items = Array.from(el.children)
      .flatMap((item) => getComputedStyle(item).display === 'contents' ? Array.from(item.children) : [item])
      .filter((item) => { const b = item.getBoundingClientRect(); return b.width && b.height; });
    const before = boxesIn(el, items);
    if (!onOneLine(before, style.flexDirection.startsWith('column'))) return [];
    const value = el.style.getPropertyValue('flex-wrap');
    const priority = el.style.getPropertyPriority('flex-wrap');
    return [{ el, items, before, value, priority, unstyled: !el.hasAttribute('style') }];
  });
  try {
    for (const { el } of rows) el.style.setProperty('flex-wrap', 'nowrap', 'important');
    return rows.filter(({ el, items, before }) => sameLayout(before, boxesIn(el, items))).map(({ el }) => el);
  } finally {
    for (const { el, value, priority, unstyled } of rows) {
      try {
        el.style.setProperty('flex-wrap', value, priority);
        // Read first: Chrome writes the attribute late, and removing one it hasn't written leaves `style=""`.
        if (unstyled && el.hasAttribute('style')) el.removeAttribute('style');
      } catch { /* keep putting the rest back */ }
    }
  }
}

let captureLib: Promise<typeof import('html-to-image')> | null = null;
/** Loads the capture code ahead of time (call it when the page is idle) so the flag opens faster. */
export function preloadCapture(): Promise<unknown> {
  // A failed load is not kept: the next call (or the capture itself) tries again.
  captureLib ??= import('html-to-image').catch((err: unknown) => {
    captureLib = null;
    throw err;
  });
  return captureLib;
}

/** True when every pixel is (nearly) the same colour: a blank render, not a picture of the page. */
export function isUniform(rgba: ArrayLike<number>, tolerance = 6): boolean {
  if (rgba.length < 8) return true;
  const [r, g, b, a] = [rgba[0]!, rgba[1]!, rgba[2]!, rgba[3]!];
  for (let i = 4; i < rgba.length; i += 4) {
    if (Math.abs(rgba[i]! - r) > tolerance || Math.abs(rgba[i + 1]! - g) > tolerance
      || Math.abs(rgba[i + 2]! - b) > tolerance || Math.abs(rgba[i + 3]! - a) > tolerance) return false;
  }
  return true;
}

/** WebKit paints an SVG with HTML inside only after the image is decoded and a frame has passed. */
function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.decoding = 'async';
    img.onload = () => {
      img.decode().catch(() => undefined).then(() => requestAnimationFrame(() => resolve(img)));
    };
    img.onerror = reject;
    img.src = src;
  });
}

const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

/** Draws the image, twice on purpose (WebKit can paint the first draw of an SVG blank). */
async function drawn(img: HTMLImageElement, width: number, height: number): Promise<Blob | null> {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d');
  if (!context) return null;
  context.drawImage(img, 0, 0, width, height);
  await frame();
  context.clearRect(0, 0, width, height);
  context.drawImage(img, 0, 0, width, height);
  return new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
}

/**
 * True when the image came out blank. Checked on a 96 x 96 copy, so a sparse page with small text
 * still shows. If the check itself can't run (no `createImageBitmap`, a tainted canvas), the image
 * is treated as not blank rather than thrown away.
 */
async function looksBlank(blob: Blob | null): Promise<boolean> {
  if (!blob) return true;
  try {
    const bitmap = await createImageBitmap(blob);
    const probe = document.createElement('canvas');
    probe.width = 96;
    probe.height = 96;
    const context = probe.getContext('2d');
    if (!context) return false;
    context.drawImage(bitmap, 0, 0, 96, 96);
    bitmap.close();
    return isUniform(context.getImageData(0, 0, 96, 96).data);
  } catch {
    return false;
  }
}

/**
 * Captures exactly what is on screen: the viewport at the current scroll position, including inner
 * scroll areas. The live page is not moved: scrolled areas, and rows the copy must keep on one line,
 * only get a temporary data attribute, removed afterwards. With no scrolled area it is the plain
 * capture; with one, the shifted copy is used only when it renders, else the plain capture. WebKit
 * always gets the plain capture. Overlays marked `data-rbug-overlay` and password fields are left out.
 */
/** How a capture went: how long it took, which path made the picture, and how many tries. */
export interface CaptureStats {
  ms: number;
  path: 'plain' | 'shifted' | 'plain-after-shifted';
  attempts: number;
  /** True when every try came out blank and no image was made. */
  failed?: boolean;
}

/** A failed capture, with how far it got (for measuring), never page content. */
export class CaptureFailed extends Error {
  constructor(readonly stats: CaptureStats) {
    super('Could not create screenshot.');
  }
}

let lastStats: CaptureStats | null = null;
/**
 * The most recent capture's stats. Prefer `captureScreenshotWithStats`, whose stats belong to that
 * one capture; this is only the latest of any.
 */
export function lastCaptureStats(): CaptureStats | null {
  return lastStats;
}

/**
 * True on WebKit (Safari, and every browser on iPhone and iPad). There the shifted copy usually
 * paints blank, so it only costs a second full render before the plain capture: it is skipped.
 */
export function isWebKit(userAgent: string): boolean {
  return /AppleWebKit/i.test(userAgent) && !/(?:Chrome|Chromium|Edg|OPR)\//i.test(userAgent);
}

/** `captureScreenshotWithStats`, returning only the image (unchanged API). */
export async function captureScreenshot(): Promise<File> {
  return (await captureScreenshotWithStats()).file;
}

/** The capture with its own stats: this capture's time, path and tries (no page content). */
export async function captureScreenshotWithStats(): Promise<{ file: File; stats: CaptureStats }> {
  const started = performance.now();
  let attempts = 0;
  const stats = (path: CaptureStats['path']): CaptureStats => ({
    ms: Math.round(performance.now() - started),
    path,
    attempts,
  });
  const done = (file: File, path: CaptureStats['path']) => {
    const s = stats(path);
    lastStats = s;
    return { file, stats: s };
  };
  await frame();
  const { toBlob, toSvg } = await preloadCapture() as typeof import('html-to-image');
  const root = document.documentElement;
  const { innerWidth, innerHeight, scrollX, scrollY } = window;
  const { width, height } = getComputedStyle(root);
  const ratio = Math.min(1, MAX_SIDE / Math.max(innerWidth, innerHeight));
  const options = {
    width: innerWidth,
    height: innerHeight,
    skipFonts: true,
    style: { width, height, transform: `translate(${-scrollX}px, ${-scrollY}px)` },
    filter: (node: HTMLElement) =>
      // No off-screen pruning: a fixed or overflowing child of a distant parent can still be on
      // screen, and a screenshot that misses it is worse than a slower one.
      !(node instanceof Element && node.matches('[data-rbug-overlay], [data-bug-app-overlay], input[type="password"]')),
  };
  const marked: HTMLElement[] = [];
  const lines: HTMLElement[] = [];
  const copy = async () => {
    const svgUrl = await toSvg(root, options);
    return lines.length ? holdLines(svgUrl) : svgUrl;
  };
  const draw = (img: HTMLImageElement) => drawn(img, Math.round(innerWidth * ratio), Math.round(innerHeight * ratio));
  const plainPicture = async (): Promise<Blob | null> => {
    if (lines.length) {
      try { return await draw(await loadImage(await copy())); } catch { /* a wrapped row is better than no picture */ }
    }
    return toBlob(root, { ...options, pixelRatio: ratio });
  };
  // The plain capture, checked: WebKit can paint it blank on a cold first try, so it gets three
  // tries, and a capture that is still blank is not attached at all.
  // Three tries (WebKit can paint a cold first render blank); a capture still blank is not attached.
  const plain = async (path: CaptureStats['path'] = 'plain'): Promise<{ file: File; stats: CaptureStats }> => {
    for (let attempt = 0; attempt < 3; attempt++) {
      attempts++;
      const blob = await plainPicture();
      if (!(await looksBlank(blob))) return done(pngFile(blob, 'bug-screenshot.png'), path);
      await frame();
    }
    const failure = { ...stats(path), failed: true };
    lastStats = failure;
    throw new CaptureFailed(failure);
  };

  // WebKit doesn't wrap those rows, and scrolled panels show at their top there.
  if (isWebKit(navigator.userAgent)) return plain();
  try {
    try {
      for (const el of linesToHold()) {
        lines.push(el);
        el.setAttribute(LINE_MARK, '');
      }
    } catch { /* a wrapped row is better than no picture */ }
    for (const el of Array.from(document.querySelectorAll<HTMLElement>('body *'))) {
      if (el.scrollTop || el.scrollLeft) {
        marked.push(el);
        el.setAttribute(SCROLL_MARK, `${el.scrollTop},${el.scrollLeft}`);
      }
    }
    if (!marked.length) return await plain();
    // Any failure in the shifted copy (parse, render, read back, encode) falls back to the plain one.
    try {
      attempts++;
      const svgUrl = await copy();
      const prefix = 'data:image/svg+xml;charset=utf-8,';
      const doc = new DOMParser().parseFromString(decodeURIComponent(svgUrl.slice(prefix.length)), 'image/svg+xml');
      if (!doc.querySelector('parsererror')) {
        shiftMarkedAreas(doc.querySelectorAll(`[${SCROLL_MARK}]`) as unknown as ArrayLike<MarkedArea>);
        const img = await loadImage(prefix + encodeURIComponent(new XMLSerializer().serializeToString(doc)));
        const blob = await draw(img);
        if (!(await looksBlank(blob))) return done(pngFile(blob, 'bug-screenshot.png'), 'shifted');
      }
    } catch {
      // fall through to the plain capture
    }
    return await plain('plain-after-shifted');
  } finally {
    for (const [mark, els] of [[SCROLL_MARK, marked], [LINE_MARK, lines]] as const) {
      for (const el of els) {
        try { el.removeAttribute(mark); } catch { /* keep removing the rest */ }
      }
    }
  }
}

export async function normalizeImage(file: File): Promise<File> {
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type)) {
    throw new Error('Choose a PNG, JPEG or WebP screenshot.');
  }

  const image = await createImageBitmap(file);
  const canvas = document.createElement('canvas');
  try {
    const scale = Math.min(1, MAX_SIDE / Math.max(image.width, image.height));
    canvas.width = Math.max(1, Math.round(image.width * scale));
    canvas.height = Math.max(1, Math.round(image.height * scale));
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Could not prepare screenshot.');
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
  } finally {
    image.close();
  }

  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
  const filename = file.name.replace(/\.[^.]*$/, '').slice(0, 116);
  return pngFile(blob, `${filename || 'screenshot'}.png`);
}

/** Base64 of the bytes, without a data URL prefix. Works anywhere `Blob.arrayBuffer` does. */
export async function fileToBase64(file: Blob): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

// ---- Cropping and redaction. Flattened on a canvas, so removed pixels never leave the browser. ----

/** A rectangle in pixels of the original image, from its top left corner. */
export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ScreenshotEdits {
  /** Keep only this area. Everything outside it is dropped. */
  crop?: Rect;
  /** Paint these areas solid black. Applied to the original image's coordinates, before cropping. */
  redact?: Rect[];
}

export interface EditPlan {
  /** The area of the original that is kept. */
  source: Rect;
  out: { width: number; height: number };
  /** Redaction boxes in the output's pixels. */
  redact: Rect[];
}

const MAX_REDACTIONS = 200;

function checkRect(rect: Rect, what: string): void {
  const ok = [rect.x, rect.y, rect.width, rect.height].every(Number.isFinite) && rect.width >= 0 && rect.height >= 0;
  if (!ok) throw new Error(`${what} is not a valid rectangle.`);
}

/**
 * Works out the output size and where each box lands, with no drawing. The crop is clamped to the image and
 * rounded outward. Boxes are clamped to the crop and rounded outward, so a box always covers what was
 * drawn. The result is scaled down so no side is over 1600 pixels.
 */
export function planEdit(width: number, height: number, edits: ScreenshotEdits = {}): EditPlan {
  let source: Rect = { x: 0, y: 0, width, height };
  if (edits.crop) {
    checkRect(edits.crop, 'The crop');
    const x1 = Math.max(0, Math.floor(edits.crop.x));
    const y1 = Math.max(0, Math.floor(edits.crop.y));
    const x2 = Math.min(width, Math.ceil(edits.crop.x + edits.crop.width));
    const y2 = Math.min(height, Math.ceil(edits.crop.y + edits.crop.height));
    source = { x: x1, y: y1, width: x2 - x1, height: y2 - y1 };
  }
  if (source.width < 1 || source.height < 1) throw new Error('The crop is empty.');
  const redactions = edits.redact ?? [];
  if (redactions.length > MAX_REDACTIONS) throw new Error('Too many redaction boxes.');

  const scale = Math.min(1, MAX_SIDE / Math.max(source.width, source.height));
  const out = { width: Math.max(1, Math.round(source.width * scale)), height: Math.max(1, Math.round(source.height * scale)) };
  const redact: Rect[] = [];
  for (const box of redactions) {
    checkRect(box, 'A redaction box');
    const x1 = Math.max(source.x, box.x);
    const y1 = Math.max(source.y, box.y);
    const x2 = Math.min(source.x + source.width, box.x + box.width);
    const y2 = Math.min(source.y + source.height, box.y + box.height);
    if (x2 <= x1 || y2 <= y1) continue;
    const left = Math.max(0, Math.floor((x1 - source.x) * scale));
    const top = Math.max(0, Math.floor((y1 - source.y) * scale));
    const right = Math.min(out.width, Math.ceil((x2 - source.x) * scale));
    const bottom = Math.min(out.height, Math.ceil((y2 - source.y) * scale));
    redact.push({ x: left, y: top, width: right - left, height: bottom - top });
  }
  return { source, out, redact };
}

/** The drawing surface, so other runtimes (and tests) can supply their own. The browser default needs no setup. */
export interface ScreenshotEnv {
  decode(image: Blob | string): Promise<{ width: number; height: number; source: unknown; close?: () => void }>;
  createCanvas(width: number, height: number): {
    getContext(type: '2d'): {
      fillStyle: unknown;
      drawImage(source: never, ...rest: number[]): void;
      fillRect(x: number, y: number, w: number, h: number): void;
    } | null;
    toBlob(callback: (blob: Blob | null) => void, type: string): void;
  };
}

const browserEnv: ScreenshotEnv = {
  async decode(image) {
    const blob = typeof image === 'string' ? await (await fetch(image)).blob() : image;
    const bitmap = await createImageBitmap(blob);
    return { width: bitmap.width, height: bitmap.height, source: bitmap, close: () => bitmap.close() };
  },
  createCanvas(width, height) {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    return canvas as unknown as ReturnType<ScreenshotEnv['createCanvas']>;
  },
};

/**
 * Crops and redacts an image and returns a new PNG. The result is drawn onto a canvas and flattened, so
 * cropped away and blacked out pixels are gone from the bytes. They are not hidden by an overlay. The
 * input is never modified. Coordinates are pixels of the original image. `image` is a Blob or a data or
 * object URL. Throws for an empty crop or a result over 3 MiB.
 */
export async function editScreenshot(
  image: Blob | string,
  edits: ScreenshotEdits = {},
  env: ScreenshotEnv = browserEnv,
): Promise<Blob> {
  const decoded = await env.decode(image);
  try {
    const plan = planEdit(decoded.width, decoded.height, edits);
    const canvas = env.createCanvas(plan.out.width, plan.out.height);
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Could not prepare screenshot.');
    const { source, out } = plan;
    context.drawImage(decoded.source as never, source.x, source.y, source.width, source.height, 0, 0, out.width, out.height);
    context.fillStyle = '#000';
    for (const box of plan.redact) context.fillRect(box.x, box.y, box.width, box.height);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
    if (!blob) throw new Error('Could not create screenshot.');
    if (blob.size > MAX_BYTES) throw new Error('Screenshot exceeds 3 MiB.');
    return blob;
  } finally {
    decoded.close?.();
  }
}

export interface ScreenshotEditorOptions {
  /** Used for the draft. Omit, or set `draft` false, to skip drafting. */
  client?: { draft(screenshot: { base64: string; filename: string; mime: string }, signal?: AbortSignal): Promise<string | null> };
  /** Ask for a draft description once the edited image is confirmed. Needs `config.draft` from the server. */
  draft?: boolean | (() => boolean | Promise<boolean>);
  signal?: AbortSignal;
  env?: ScreenshotEnv;
}

/**
 * The crop and redact step as a plain object, for any UI. Nothing leaves the original: `confirm()` renders
 * the edited image, and only then is a draft requested, from the edited bytes. Until you confirm there is
 * no upload and no draft. After `remove()` there is nothing to confirm.
 */
export function createScreenshotEditor(original: File, options: ScreenshotEditorOptions = {}) {
  let crop: Rect | null = null;
  let redact: Rect[] = [];
  let state: 'editing' | 'confirmed' | 'removed' = 'editing';

  return {
    /** The captured file. Show it in your editor. Never send it anywhere. */
    original,
    get state() { return state; },
    get edits(): ScreenshotEdits {
      return { ...(crop ? { crop: { ...crop } } : {}), redact: redact.map((r) => ({ ...r })) };
    },
    setCrop(rect: Rect | null) { crop = rect ? { ...rect } : null; },
    addRedaction(rect: Rect) { redact = [...redact, { ...rect }]; },
    undoRedaction() { redact = redact.slice(0, -1); },
    /** Clears the crop and every box. The image stays. */
    reset() { crop = null; redact = []; },
    /** Drops the screenshot. Nothing will be uploaded or drafted. */
    remove() { state = 'removed'; crop = null; redact = []; },
    /**
     * Renders the edited image. `file` is the only thing to attach. `draft` is a promise for a drafted
     * description, started only now and from the edited bytes. It resolves to null when drafting is off or
     * fails.
     */
    async confirm(): Promise<{ file: File; draft: Promise<string | null> }> {
      if (state === 'removed') throw new Error('The screenshot was removed.');
      const blob = await editScreenshot(original, this.edits, options.env);
      const name = `${original.name.replace(/\.[^.]*$/, '').slice(0, 116) || 'screenshot'}.png`;
      const file = new File([blob], name, { type: 'image/png' });
      state = 'confirmed';
      let wantDraft = false;
      try {
        wantDraft = typeof options.draft === 'function' ? await options.draft() : !!options.draft;
      } catch {
        wantDraft = false;
      }
      const draft = wantDraft && options.client
        ? fileToBase64(file)
            .then((base64) => options.client!.draft({ base64, filename: file.name, mime: file.type }, options.signal))
            .catch(() => null)
        : Promise.resolve(null);
      return { file, draft };
    },
  };
}

export interface Attachment {
  id: number;
  /** The edited image. Never an original. */
  file: File;
}

export interface AttachmentsOptions extends ScreenshotEditorOptions {
  /** Most images that can be attached or waiting to be edited at once. Default 5. */
  max?: number;
  /** Prepares a picked file before editing (type check, resize). Default: `normalizeImage`. */
  normalize?: (file: File) => Promise<File>;
}

/**
 * The attached images of one report, with one rule: every image, captured or picked from a file chooser, waits
 * for its crop and redact step. Nothing is attached until `confirm()` renders the edited image, so
 * `attached` only ever holds edited files. Only those go into `submit`. Only a captured image is drafted
 * from, and only after it is confirmed. A picked image is never sent for a draft.
 */
export function createAttachments(options: AttachmentsOptions = {}) {
  const max = options.max ?? 5;
  const normalize = options.normalize ?? normalizeImage;
  let nextId = 0;
  let attached: Attachment[] = [];
  let waiting: Array<{ file: File; draft: boolean; editor: ReturnType<typeof createScreenshotEditor> }> = [];

  const queue = (file: File, draft: boolean) => {
    waiting = [...waiting, {
      file, draft,
      editor: createScreenshotEditor(file, { ...options, draft: draft ? options.draft : false }),
    }];
  };

  return {
    /** Edited images, ready to send. */
    get attached(): readonly Attachment[] { return attached; },
    /** The image waiting for its edit, or null. */
    get editor() { return waiting[0]?.editor ?? null; },
    /** How many images are waiting, including the current one. */
    get waiting() { return waiting.length; },
    /** Room left for more images. */
    get slots() { return Math.max(0, max - attached.length - waiting.length); },
    /** Queues an auto-captured screenshot. It may be drafted from after it is confirmed. */
    addCaptured(file: File): void {
      if (this.slots > 0) queue(file, true);
    },
    /**
     * Prepares picked files and queues them for editing. Returns a message for anything that was skipped
     * (too many, wrong type). Nothing is attached yet.
     */
    async addPicked(files: File[]): Promise<string> {
      const room = this.slots;
      const results = await Promise.allSettled(files.slice(0, room).map(normalize));
      let message = files.length > room ? `You can attach up to ${max} screenshots.` : '';
      for (const outcome of results) {
        if (outcome.status === 'fulfilled') queue(outcome.value, false);
        else if (!message) message = outcome.reason instanceof Error ? outcome.reason.message : 'Could not read screenshot.';
      }
      return message;
    },
    /** Confirms the current image. Its edited file is attached. Returns it with its draft, if one was asked for. */
    async confirm(): Promise<{ file: File; draft: Promise<string | null> }> {
      const current = waiting[0];
      if (!current) throw new Error('There is no screenshot to confirm.');
      const confirmed = await current.editor.confirm();
      waiting = waiting.slice(1);
      attached = [...attached, { id: nextId++, file: confirmed.file }];
      return confirmed;
    },
    /** Drops the image that is waiting. */
    remove(): void {
      waiting[0]?.editor.remove();
      waiting = waiting.slice(1);
    },
    removeAttached(id: number): void {
      attached = attached.filter((a) => a.id !== id);
    },
    /** After sending: forget everything. */
    clear(): void {
      attached = [];
      waiting = [];
    },
  };
}
