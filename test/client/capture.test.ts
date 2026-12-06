import { expect, test } from 'vitest';
import {
  farFromScreen, onScreen, SCROLL_MARK, shiftMarkedAreas, type Box, type MarkedArea,
} from '../../src/client/screenshot.js';

const box = (top: number, height = 100, left = 0, width = 300): Box => ({ top, left, bottom: top + height, right: left + width });

test('onScreen: only boxes that overlap the viewport count', () => {
  expect(onScreen(box(0), 400, 800)).toBe(true);
  expect(onScreen(box(750), 400, 800)).toBe(true);
  expect(onScreen(box(800), 400, 800)).toBe(false);
  expect(onScreen(box(-100, 100), 400, 800)).toBe(false);
});

type Fake = { tagName: string; rect: Box; parentElement: Fake | null };
const node = (tagName: string, rect: Box, parentElement: Fake | null): Fake => ({ tagName, rect, parentElement });

test('farFromScreen: only children of a parent more than a viewport away are skipped; each rect is read once', () => {
  const body = node('BODY', box(0, 9000), null);
  const list = node('UL', box(0, 9000), body);
  const near = node('LI', box(900), list); // just below the screen: kept with its content
  const far = node('LI', box(4000), list);
  const inNear = node('SPAN', box(910, 20), near);
  const inFar = node('SPAN', box(4010, 20), far);
  let reads = 0;
  const keep = farFromScreen((el) => { reads++; return (el as unknown as Fake).rect; }, 400, 800);
  const k = (n: Fake) => keep(n as unknown as Node);
  expect([k(list), k(near), k(far), k(inNear)]).toEqual([true, true, true, true]);
  expect(k(inFar)).toBe(false);
  k(inFar);
  expect(reads).toBe(3);
});

test('farFromScreen: a parent with no box (display: contents) never prunes', () => {
  const body = node('BODY', box(0, 9000), null);
  const contents = node('DIV', { top: 5000, bottom: 5000, left: 0, right: 0 }, body);
  const child = node('P', box(100), contents);
  const keep = farFromScreen((el) => (el as unknown as Fake).rect, 400, 800);
  expect(keep(child as unknown as Node)).toBe(true);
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
