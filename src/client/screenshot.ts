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

/**
 * The capture filter that skips content far from the screen: a node is left out only when its
 * parent has a real box that ends more than one viewport away from the screen. The parent itself
 * stays (as an empty box with its computed size), so on-screen layout does not move. A parent with
 * no box (`display: contents`) never prunes, and the one-viewport margin keeps an overflowing or
 * positioned child that still reaches the screen. Rects are read once each.
 */
export function farFromScreen(
  rectOf: (el: Element) => Box,
  width: number,
  height: number,
): (node: Node) => boolean {
  const seen = new WeakMap<Element, boolean>();
  const far = (el: Element) => {
    let v = seen.get(el);
    if (v === undefined) {
      const r = rectOf(el);
      const empty = r.bottom - r.top === 0 && r.right - r.left === 0;
      v = !empty && (r.top > 2 * height || r.bottom < -height || r.left > 2 * width || r.right < -width);
      seen.set(el, v);
    }
    return v;
  };
  return (node) => {
    const parent = node.parentElement;
    if (!parent || parent.tagName === 'HTML' || parent.tagName === 'BODY') return true;
    return !far(parent);
  };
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

let captureLib: Promise<typeof import('html-to-image')> | null = null;
/** Loads the capture code ahead of time (call it when the page is idle) so the flag opens faster. */
export function preloadCapture(): Promise<unknown> {
  captureLib ??= import('html-to-image');
  return captureLib;
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.decoding = 'async';
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = src;
  });
}

/**
 * Captures exactly what is on screen: the viewport at the current scroll position, including inner
 * scroll areas, skipping content far off screen. The live page is not moved: scrolled areas only
 * get a temporary data attribute, removed afterwards. Overlays marked `data-rbug-overlay` and
 * password fields are left out.
 */
export async function captureScreenshot(): Promise<File> {
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  const { toSvg } = await preloadCapture() as typeof import('html-to-image');
  const root = document.documentElement;
  const { innerWidth, innerHeight, scrollX, scrollY } = window;
  const { width, height } = getComputedStyle(root);
  const marked: HTMLElement[] = [];
  try {
    for (const el of Array.from(document.querySelectorAll<HTMLElement>('body *'))) {
      if (el.scrollTop || el.scrollLeft) {
        marked.push(el);
        el.setAttribute(SCROLL_MARK, `${el.scrollTop},${el.scrollLeft}`);
      }
    }
    const keep = farFromScreen((el) => el.getBoundingClientRect(), innerWidth, innerHeight);
    const svgUrl = await toSvg(root, {
      width: innerWidth,
      height: innerHeight,
      skipFonts: true,
      style: { width, height, transform: `translate(${-scrollX}px, ${-scrollY}px)` },
      filter: (node) =>
        !(node instanceof Element && node.matches('[data-rbug-overlay], [data-bug-app-overlay], input[type="password"]'))
        && keep(node),
    });
    let url = svgUrl;
    if (marked.length) {
      const prefix = 'data:image/svg+xml;charset=utf-8,';
      const doc = new DOMParser().parseFromString(decodeURIComponent(svgUrl.slice(prefix.length)), 'image/svg+xml');
      shiftMarkedAreas(doc.querySelectorAll(`[${SCROLL_MARK}]`) as unknown as ArrayLike<MarkedArea>);
      url = prefix + encodeURIComponent(new XMLSerializer().serializeToString(doc));
    }
    const img = await loadImage(url);
    const ratio = Math.min(1, MAX_SIDE / Math.max(innerWidth, innerHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(innerWidth * ratio);
    canvas.height = Math.round(innerHeight * ratio);
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Could not create screenshot.');
    context.drawImage(img, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
    return pngFile(blob, 'bug-screenshot.png');
  } finally {
    for (const el of marked) {
      try { el.removeAttribute(SCROLL_MARK); } catch { /* keep removing the rest */ }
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
