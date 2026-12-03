import { expect, test, vi } from 'vitest';
import {
  createScreenshotEditor, editScreenshot, fileToBase64, planEdit, type ScreenshotEnv,
} from '../../src/client/index.js';

// A software canvas: one number per pixel, 0 is black, the source never contains 0.
type Grid = { width: number; height: number; pixels: number[] };
const source = (width: number, height: number): Grid => ({
  width, height, pixels: Array.from({ length: width * height }, (_, i) => 1 + (i % 250)),
});

function fakeEnv(image: Grid): ScreenshotEnv & { last?: Grid } {
  const env: ScreenshotEnv & { last?: Grid } = {
    async decode() { return { width: image.width, height: image.height, source: image }; },
    createCanvas(width, height) {
      const grid: Grid = { width, height, pixels: new Array(width * height).fill(-1) };
      env.last = grid;
      const ctx = {
        fillStyle: '' as unknown,
        drawImage(src: Grid, sx: number, sy: number, sw: number, sh: number, dx: number, dy: number, dw: number, dh: number) {
          for (let y = 0; y < dh; y++) for (let x = 0; x < dw; x++) {
            const px = sx + Math.min(sw - 1, Math.floor((x * sw) / dw));
            const py = sy + Math.min(sh - 1, Math.floor((y * sh) / dh));
            grid.pixels[(dy + y) * width + dx + x] = src.pixels[py * src.width + px]!;
          }
        },
        fillRect(x: number, y: number, w: number, h: number) {
          for (let j = y; j < y + h; j++) for (let i = x; i < x + w; i++) grid.pixels[j * width + i] = 0;
        },
      };
      return {
        getContext: () => ctx as never,
        toBlob: (cb) => cb(new Blob([JSON.stringify(grid)], { type: 'image/png' })),
      };
    },
  };
  return env;
}

const read = async (blob: Blob): Promise<Grid> => JSON.parse(await blob.text());

test('plans the output size and clamps the crop to the image', () => {
  expect(planEdit(800, 600)).toEqual({ source: { x: 0, y: 0, width: 800, height: 600 }, out: { width: 800, height: 600 }, redact: [] });
  expect(planEdit(800, 600, { crop: { x: -50, y: 10.4, width: 900, height: 100.2 } }).source).toEqual({ x: 0, y: 10, width: 800, height: 101 });
});

test('scales a large result down to 1600 pixels and scales the boxes with it', () => {
  const plan = planEdit(3200, 1600, { redact: [{ x: 1000, y: 200, width: 400, height: 100 }] });
  expect(plan.out).toEqual({ width: 1600, height: 800 });
  expect(plan.redact).toEqual([{ x: 500, y: 100, width: 200, height: 50 }]);
});

test('boxes are clamped to the crop, moved into its coordinates, and dropped when outside', () => {
  const plan = planEdit(400, 300, {
    crop: { x: 100, y: 100, width: 200, height: 100 },
    redact: [{ x: 50, y: 90, width: 100, height: 40 }, { x: 0, y: 0, width: 50, height: 50 }],
  });
  expect(plan.redact).toEqual([{ x: 0, y: 0, width: 50, height: 30 }]);
});

test('rejects an empty crop and invalid rectangles', () => {
  expect(() => planEdit(100, 100, { crop: { x: 200, y: 0, width: 10, height: 10 } })).toThrow('empty');
  expect(() => planEdit(100, 100, { crop: { x: 0, y: 0, width: 0, height: 10 } })).toThrow('empty');
  expect(() => planEdit(100, 100, { crop: { x: Number.NaN, y: 0, width: 10, height: 10 } })).toThrow('not a valid');
  expect(() => planEdit(100, 100, { redact: [{ x: 0, y: 0, width: -1, height: 5 }] })).toThrow('not a valid');
  expect(() => planEdit(100, 100, { redact: Array.from({ length: 201 }, () => ({ x: 0, y: 0, width: 1, height: 1 })) })).toThrow('Too many');
});

test('the output has the cropped dimensions, the kept pixels are unchanged, and nothing outside the crop is present', async () => {
  const image = source(60, 40);
  const out = await read(await editScreenshot('data:image/png;base64,AAAA', { crop: { x: 10, y: 5, width: 20, height: 10 } }, fakeEnv(image)));
  expect([out.width, out.height]).toEqual([20, 10]);
  expect(out.pixels[0]).toBe(image.pixels[5 * 60 + 10]);
  expect(out.pixels[9 * 20 + 19]).toBe(image.pixels[14 * 60 + 29]);
  expect(out.pixels.every((p) => p > 0)).toBe(true);
});

test('redacted pixels are solid black in the bytes, and everything else is untouched', async () => {
  const image = source(60, 40);
  const box = { x: 20, y: 10, width: 15, height: 8 };
  const out = await read(await editScreenshot(new Blob(['x']), { redact: [box] }, fakeEnv(image)));
  for (let y = 0; y < 40; y++) for (let x = 0; x < 60; x++) {
    const inside = x >= 20 && x < 35 && y >= 10 && y < 18;
    expect(out.pixels[y * 60 + x]).toBe(inside ? 0 : image.pixels[y * 60 + x]);
  }
});

test('a box over a cropped-away area leaves no trace, and one inside the crop is blacked in crop coordinates', async () => {
  const image = source(60, 40);
  const out = await read(await editScreenshot(new Blob(['x']), {
    crop: { x: 30, y: 0, width: 30, height: 40 },
    redact: [{ x: 0, y: 0, width: 20, height: 20 }, { x: 40, y: 10, width: 10, height: 10 }],
  }, fakeEnv(image)));
  expect([out.width, out.height]).toEqual([30, 40]);
  expect(out.pixels.filter((p) => p === 0)).toHaveLength(100);
  expect(out.pixels[10 * 30 + 10]).toBe(0);
  expect(out.pixels[0]).toBe(image.pixels[30]);
});

test('the input is not modified', async () => {
  const image = source(20, 20);
  const before = JSON.stringify(image);
  await editScreenshot(new Blob(['x']), { crop: { x: 0, y: 0, width: 10, height: 10 }, redact: [{ x: 0, y: 0, width: 5, height: 5 }] }, fakeEnv(image));
  expect(JSON.stringify(image)).toBe(before);
});

// ---- the editor controller: nothing is drafted or uploaded before the user confirms ----

function setupEditor(options: { draft?: boolean; draftResult?: string | Error } = {}) {
  const image = source(60, 40);
  const original = new File(['original-bytes'], 'bug-screenshot.png', { type: 'image/png' });
  const draft = vi.fn(async (_shot: { base64: string; filename: string; mime: string }) => {
    if (options.draftResult instanceof Error) throw options.draftResult;
    return options.draftResult ?? 'The page shows an error banner.';
  });
  const editor = createScreenshotEditor(original, { client: { draft }, draft: options.draft ?? true, env: fakeEnv(image) });
  return { editor, original, draft };
}

test('no draft is requested while the user is still editing', async () => {
  const { editor, draft } = setupEditor();
  editor.setCrop({ x: 0, y: 0, width: 30, height: 20 });
  editor.addRedaction({ x: 5, y: 5, width: 5, height: 5 });
  editor.undoRedaction();
  editor.addRedaction({ x: 6, y: 6, width: 6, height: 6 });
  expect(editor.edits).toEqual({ crop: { x: 0, y: 0, width: 30, height: 20 }, redact: [{ x: 6, y: 6, width: 6, height: 6 }] });
  expect(draft).not.toHaveBeenCalled();
  expect(editor.state).toBe('editing');
});

test('confirming renders the edited image and drafts from exactly those bytes, never the original', async () => {
  const { editor, original, draft } = setupEditor();
  editor.setCrop({ x: 10, y: 5, width: 20, height: 10 });
  editor.addRedaction({ x: 12, y: 6, width: 4, height: 4 });
  const { file, draft: drafting } = await editor.confirm();
  expect(editor.state).toBe('confirmed');
  expect(file.type).toBe('image/png');
  expect(file.name).toBe('bug-screenshot.png');
  const grid = await read(file);
  expect([grid.width, grid.height]).toEqual([20, 10]);
  expect(grid.pixels.filter((p) => p === 0)).toHaveLength(16);

  expect(await drafting).toBe('The page shows an error banner.');
  expect(draft).toHaveBeenCalledTimes(1);
  const sent = draft.mock.calls[0]![0];
  expect(sent.base64).toBe(await fileToBase64(file));
  expect(sent.base64).not.toBe(await fileToBase64(original));
  expect(sent).toMatchObject({ filename: 'bug-screenshot.png', mime: 'image/png' });
});

test('reset clears the edits but keeps the screenshot', async () => {
  const { editor } = setupEditor();
  editor.setCrop({ x: 1, y: 1, width: 5, height: 5 });
  editor.addRedaction({ x: 0, y: 0, width: 2, height: 2 });
  editor.reset();
  expect(editor.edits).toEqual({ redact: [] });
  const { file } = await editor.confirm();
  expect(await read(file)).toMatchObject({ width: 60, height: 40 });
});

test('a removed screenshot cannot be confirmed, and nothing is drafted', async () => {
  const { editor, draft } = setupEditor();
  editor.remove();
  expect(editor.state).toBe('removed');
  await expect(editor.confirm()).rejects.toThrow('removed');
  expect(draft).not.toHaveBeenCalled();
});

test('drafting stays off when not requested, and a failed draft is just null', async () => {
  const off = setupEditor({ draft: false });
  const { draft: noDraft } = await off.editor.confirm();
  expect(await noDraft).toBeNull();
  expect(off.draft).not.toHaveBeenCalled();

  const failing = setupEditor({ draftResult: new Error('provider down') });
  expect(await (await failing.editor.confirm()).draft).toBeNull();
});

test('an invalid edit fails at confirm, before anything is drafted', async () => {
  const { editor, draft } = setupEditor();
  editor.setCrop({ x: 500, y: 500, width: 10, height: 10 });
  await expect(editor.confirm()).rejects.toThrow('empty');
  expect(draft).not.toHaveBeenCalled();
});

test('the draft option can be decided at confirm time, as the widget does with the server config', async () => {
  const image = source(20, 20);
  const draft = vi.fn(async () => 'text');
  let wanted = false;
  const editor = createScreenshotEditor(new File(['x'], 'a.png', { type: 'image/png' }), {
    client: { draft }, draft: async () => wanted, env: fakeEnv(image),
  });
  wanted = true;
  expect(draft).not.toHaveBeenCalled();
  expect(await (await editor.confirm()).draft).toBe('text');
  const broken = createScreenshotEditor(new File(['x'], 'a.png', { type: 'image/png' }), {
    client: { draft }, draft: () => { throw new Error('config down'); }, env: fakeEnv(image),
  });
  expect(await (await broken.confirm()).draft).toBeNull();
  expect(draft).toHaveBeenCalledTimes(1);
});

// ---- attachments: picked and captured images alike wait for their edit ----

import { createAttachments } from '../../src/client/index.js';

function setupAttachments(options: { max?: number; normalize?: (f: File) => Promise<File> } = {}) {
  const draft = vi.fn(async (_shot: { base64: string; filename: string; mime: string }) => 'drafted text');
  const attachments = createAttachments({
    client: { draft }, draft: true, env: fakeEnv(source(60, 40)),
    normalize: async (f) => f, ...options,
  });
  const picked = (name = 'picked.png') => new File(['picked-original-bytes'], name, { type: 'image/png' });
  return { attachments, draft, picked };
}

test('a picked image is not attached, uploaded or drafted from until the edited image is confirmed', async () => {
  const { attachments, draft, picked } = setupAttachments();
  const original = picked();
  expect(await attachments.addPicked([original])).toBe('');
  expect(attachments.attached).toEqual([]);
  expect(attachments.waiting).toBe(1);
  expect(attachments.editor?.original).toBe(original);
  expect(draft).not.toHaveBeenCalled();

  attachments.editor!.addRedaction({ x: 0, y: 0, width: 10, height: 10 });
  const { file, draft: drafting } = await attachments.confirm();
  expect(attachments.attached.map((a) => a.file)).toEqual([file]);
  expect(file).not.toBe(original);
  const grid = await read(file);
  expect(grid.pixels.filter((p) => p === 0)).toHaveLength(100);
  expect(await fileToBase64(file)).not.toBe(await fileToBase64(original));
  // A picked image is never sent for a draft, even with drafting on.
  expect(await drafting).toBeNull();
  expect(draft).not.toHaveBeenCalled();
});

test('a captured image is drafted from only after confirm, and from the edited bytes', async () => {
  const { attachments, draft } = setupAttachments();
  const captured = new File(['captured-original-bytes'], 'bug-screenshot.png', { type: 'image/png' });
  attachments.addCaptured(captured);
  expect(attachments.attached).toEqual([]);
  expect(draft).not.toHaveBeenCalled();
  attachments.editor!.setCrop({ x: 0, y: 0, width: 30, height: 20 });
  const { file, draft: drafting } = await attachments.confirm();
  expect(await drafting).toBe('drafted text');
  expect(draft.mock.calls[0]![0].base64).toBe(await fileToBase64(file));
  expect(draft.mock.calls[0]![0].base64).not.toBe(await fileToBase64(captured));
});

test('several picked images are edited one after another and only edited files are attached', async () => {
  const { attachments, picked } = setupAttachments();
  await attachments.addPicked([picked('a.png'), picked('b.png'), picked('c.png')]);
  expect(attachments.waiting).toBe(3);
  attachments.remove();
  expect(attachments.waiting).toBe(2);
  const first = await attachments.confirm();
  const second = await attachments.confirm();
  expect(attachments.waiting).toBe(0);
  expect(attachments.editor).toBeNull();
  expect(attachments.attached.map((a) => a.file.name)).toEqual([first.file.name, second.file.name]);
  for (const { file } of attachments.attached) expect(await read(file)).toMatchObject({ width: 60, height: 40 });
});

test('the limit counts images waiting as well as attached, and bad files are reported without attaching anything', async () => {
  const { attachments, picked } = setupAttachments({ max: 2 });
  expect(await attachments.addPicked([picked('a.png'), picked('b.png'), picked('c.png')])).toBe('You can attach up to 2 screenshots.');
  expect(attachments.waiting).toBe(2);
  expect(attachments.slots).toBe(0);
  await attachments.confirm();
  attachments.removeAttached(attachments.attached[0]!.id);
  expect(attachments.slots).toBe(1);

  const picky = setupAttachments({ normalize: async () => { throw new Error('Choose a PNG, JPEG or WebP screenshot.'); } });
  expect(await picky.attachments.addPicked([picky.picked('x.gif')])).toBe('Choose a PNG, JPEG or WebP screenshot.');
  expect(picky.attachments.waiting).toBe(0);
  expect(picky.attachments.attached).toEqual([]);
});

test('a failed confirm attaches nothing and leaves the image waiting', async () => {
  const { attachments, picked } = setupAttachments();
  await attachments.addPicked([picked()]);
  attachments.editor!.setCrop({ x: 900, y: 900, width: 5, height: 5 });
  await expect(attachments.confirm()).rejects.toThrow('empty');
  expect(attachments.attached).toEqual([]);
  expect(attachments.waiting).toBe(1);
  attachments.editor!.reset();
  await attachments.confirm();
  expect(attachments.attached).toHaveLength(1);
});

test('clear forgets everything after a report is sent', async () => {
  const { attachments, picked } = setupAttachments();
  await attachments.addPicked([picked('a.png'), picked('b.png')]);
  await attachments.confirm();
  attachments.clear();
  expect(attachments.attached).toEqual([]);
  expect(attachments.waiting).toBe(0);
});
