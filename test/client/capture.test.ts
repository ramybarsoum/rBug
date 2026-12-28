import { expect, test } from 'vitest';
import {
  holdLines, isUniform, LINE_MARK, onOneLine, onScreen, sameLayout, SCROLL_MARK, shiftMarkedAreas, type Box, type MarkedArea,
} from '../../src/client/screenshot.js';

const box = (top: number, height = 100, left = 0, width = 300): Box => ({ top, left, bottom: top + height, right: left + width });

test('onScreen: only boxes that overlap the viewport count', () => {
  expect(onScreen(box(0), 400, 800)).toBe(true);
  expect(onScreen(box(750), 400, 800)).toBe(true);
  expect(onScreen(box(800), 400, 800)).toBe(false);
  expect(onScreen(box(-100, 100), 400, 800)).toBe(false);
});

test('onOneLine: a row whose items share a line, whatever their heights; a wrapped one is not', () => {
  const row = [box(10, 30, 0, 40), box(15, 20, 44, 60), box(10, 30, 108, 50)];
  expect(onOneLine(row)).toBe(true);
  expect(onOneLine([...row, box(44, 30, 0, 50)])).toBe(false);
  expect(onOneLine([box(10, 30)])).toBe(false);
  const column = [box(0, 30, 0, 40), box(34, 30, 10, 20)];
  expect(onOneLine(column, true)).toBe(true);
  expect(onOneLine([...column, box(0, 30, 44, 40)], true)).toBe(false);
});

test('sameLayout: a moved or resized item is noticed, rounding noise is not', () => {
  const row = [box(25, 20, 0, 40), box(25, 20, 44, 60)];
  expect(sameLayout(row, [box(25.2, 20, 0.1, 40), box(25, 20, 44, 60)])).toBe(true);
  expect(sameLayout(row, [box(0, 20, 0, 40), box(25, 20, 44, 60)])).toBe(false);
  expect(sameLayout(row, [box(25, 20, 0, 40), box(25, 45, 44, 60)])).toBe(false);
});

test('holdLines: the copy gets one rule for its marked rows, before the page content, and nothing else changes', () => {
  const prefix = 'data:image/svg+xml;charset=utf-8,';
  const page = `<foreignObject width="100%"><div ${LINE_MARK}="" style="flex-wrap: wrap;">100% &amp; foreignObject</div></foreignObject></svg>`;
  const held = holdLines(prefix + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg">' + page));
  expect(held.startsWith(prefix)).toBe(true);
  expect(decodeURIComponent(held.slice(prefix.length))).toBe(
    `<svg xmlns="http://www.w3.org/2000/svg"><style>[${LINE_MARK}]{flex-wrap:nowrap!important}</style>${page}`,
  );
  expect(() => holdLines(prefix + '%3Csvg%2F%3E')).toThrow();
});

const area = (mark: string | null, kids: Array<{ transform: string; position: string }>): MarkedArea & { attrs: Record<string, string> } => {
  const attrs: Record<string, string> = mark === null ? {} : { [SCROLL_MARK]: mark };
  return {
    attrs,
    getAttribute: (n) => attrs[n] ?? null,
    removeAttribute: (n) => { delete attrs[n]; },
    children: kids.map((style) => ({ style })),
  };
};

test('shiftMarkedAreas: in the copy, children move by the signed scroll offset; sticky stays; marks are removed', () => {
  const panel = area('640,20', [{ transform: '', position: '' }, { transform: 'scale(2)', position: '' }, { transform: '', position: 'sticky' }]);
  const rtl = area('0,-120', [{ transform: 'none', position: '' }]);
  const bad = area('x,y', [{ transform: '', position: '' }]);
  shiftMarkedAreas([panel, rtl, bad]);
  expect(Array.from(panel.children).map((c) => c.style.transform)).toEqual([
    'translate(-20px, -640px)', 'translate(-20px, -640px) scale(2)', '',
  ]);
  expect(rtl.children[0]!.style.transform).toBe('translate(120px, 0px)');
  expect(bad.children[0]!.style.transform).toBe('');
  expect([panel.attrs, rtl.attrs, bad.attrs]).toEqual([{}, {}, {}]);
});

test('isUniform: a blank render is detected, a real picture is not', () => {
  const white = new Array(24 * 24 * 4).fill(255);
  expect(isUniform(white)).toBe(true);
  const page = white.slice();
  page[400] = 20; // one dark pixel of text
  expect(isUniform(page)).toBe(false);
  expect(isUniform([250, 250, 250, 255, 253, 251, 249, 255])).toBe(true); // within tolerance
});

test('isWebKit: Safari and every iPhone browser are WebKit; Chrome, Edge and Opera on desktop are not', async () => {
  const { isWebKit } = await import('../../src/client/screenshot.js');
  expect(isWebKit('Mozilla/5.0 (iPhone; CPU iPhone OS 27_2_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/157.0.8103.51 Mobile/15E148 Safari/604.1')).toBe(true);
  expect(isWebKit('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.0 Safari/605.1.15')).toBe(true);
  expect(isWebKit('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36')).toBe(false);
  expect(isWebKit('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36 Edg/140.0.0.0')).toBe(false);
  expect(isWebKit('Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0')).toBe(false);
  // iPad in desktop mode, Firefox and Edge on iPhone: all WebKit.
  expect(isWebKit('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.0 Safari/605.1.15')).toBe(true);
  expect(isWebKit('Mozilla/5.0 (iPhone; CPU iPhone OS 27_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/140.0 Mobile/15E148 Safari/605.1.15')).toBe(true);
  expect(isWebKit('Mozilla/5.0 (iPhone; CPU iPhone OS 27_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) EdgiOS/140.0 Mobile/15E148 Safari/605.1.15')).toBe(true);
  // Samsung Internet and Android WebView carry Chrome/: not WebKit.
  expect(isWebKit('Mozilla/5.0 (Linux; Android 14; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/26.0 Chrome/122.0.0.0 Mobile Safari/537.36')).toBe(false);
  expect(isWebKit('Mozilla/5.0 (Linux; Android 14; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/140.0.0.0 Mobile Safari/537.36')).toBe(false);
});
