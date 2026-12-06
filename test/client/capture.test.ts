import { expect, test } from 'vitest';
import { onScreen, pinScroll, visibleOnly, type Box, type Scrollable } from '../../src/client/screenshot.js';

const box = (top: number, height = 100, left = 0, width = 300): Box => ({ top, left, bottom: top + height, right: left + width });

test('onScreen: only boxes that overlap the viewport count', () => {
  expect(onScreen(box(0), 400, 800)).toBe(true);
  expect(onScreen(box(750), 400, 800)).toBe(true);
  expect(onScreen(box(800), 400, 800)).toBe(false);
  expect(onScreen(box(-100, 100), 400, 800)).toBe(false);
  expect(onScreen(box(0, 100, 400), 400, 800)).toBe(false);
});

test('visibleOnly: children of an off-screen parent are left out; the parent and top-level nodes stay', () => {
  type Fake = { tagName: string; rect: Box; parentElement: Fake | null };
  const body: Fake = { tagName: 'BODY', rect: box(0, 5000), parentElement: null };
  const list: Fake = { tagName: 'UL', rect: box(0, 5000), parentElement: body };
  const shown: Fake = { tagName: 'LI', rect: box(100), parentElement: list };
  const below: Fake = { tagName: 'LI', rect: box(2000), parentElement: list };
  const inShown: Fake = { tagName: 'SPAN', rect: box(110, 20), parentElement: shown };
  const inBelow: Fake = { tagName: 'SPAN', rect: box(2010, 20), parentElement: below };
  let reads = 0;
  const keep = visibleOnly((el) => { reads++; return (el as unknown as Fake).rect; }, 400, 800);
  const k = (n: Fake) => keep(n as unknown as Node);
  expect(k(list)).toBe(true);
  expect(k(shown)).toBe(true);
  // The off-screen item itself stays as an empty box, so the layout above it does not move.
  expect(k(below)).toBe(true);
  expect(k(inShown)).toBe(true);
  expect(k(inBelow)).toBe(false);
  k(inBelow);
  expect(reads).toBe(3); // list, shown, below: each rect read once
});

test('pinScroll: a scrolled panel is set to 0 with its children shifted, and the undo restores it all', () => {
  const kids = [{ style: { transform: '' } }, { style: { transform: 'scale(2)' } }, { style: { transform: '' } }];
  const panel: Scrollable = { scrollTop: 640, scrollLeft: 20, children: kids };
  const still: Scrollable = { scrollTop: 0, scrollLeft: 0, children: [{ style: { transform: '' } }] };
  const sticky = kids[2];
  const undo = pinScroll([panel, still], (c) => c === sticky);
  expect(panel.scrollTop).toBe(0);
  expect(panel.scrollLeft).toBe(0);
  expect(kids[0]!.style.transform).toBe('translate(-20px, -640px)');
  expect(kids[1]!.style.transform).toBe('translate(-20px, -640px) scale(2)');
  expect(sticky!.style.transform).toBe('');
  expect(still.children[0]!.style.transform).toBe('');
  undo();
  expect(panel.scrollTop).toBe(640);
  expect(panel.scrollLeft).toBe(20);
  expect(kids.map((c) => c.style.transform)).toEqual(['', 'scale(2)', '']);
});
