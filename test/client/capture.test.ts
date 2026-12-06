import { expect, test } from 'vitest';
import {
  isUniform, onScreen, SCROLL_MARK, shiftMarkedAreas, type Box, type MarkedArea,
} from '../../src/client/screenshot.js';

const box = (top: number, height = 100, left = 0, width = 300): Box => ({ top, left, bottom: top + height, right: left + width });

test('onScreen: only boxes that overlap the viewport count', () => {
  expect(onScreen(box(0), 400, 800)).toBe(true);
  expect(onScreen(box(750), 400, 800)).toBe(true);
  expect(onScreen(box(800), 400, 800)).toBe(false);
  expect(onScreen(box(-100, 100), 400, 800)).toBe(false);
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
