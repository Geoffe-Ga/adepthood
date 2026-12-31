/* eslint-env jest */
// #3661: the hook that turns a browser's selection of rendered words into the
// span the floating Promote pill offers -- and keeps it through the press that
// the browser would let clear it.
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { act, renderHook } from '@testing-library/react-native';

import { letterSourceSpan, type RenderedNode, type RenderedRange } from '../renderedSourceSpan';
import { useRenderedSelection } from '../useRenderedSelection';

import { FakeDocument, element, pointAt, rangeOf, selecting, text } from './renderedDomTestKit';

const Platform = require('react-native').Platform as { OS: string };

const LETTER = 'The heron waits until the light changes.';
const HERON = { start: 4, end: 9 };
const VIEW_HEIGHT = 800;

const source = { 'data-src-start': '0' };
/** A page: a title, the letter in its scroller, a blank line, a button, and the pill's dock. */
function buildPage() {
  const title = element({}, text('A title'));
  const words = element(source, text(LETTER));
  const link = element({ role: 'link' }, text('more'));
  const passage = element({}, words, link);
  const scroller = element({}, passage);
  scroller.overflowY = 'auto';
  scroller.rect = { top: 0, bottom: VIEW_HEIGHT };
  const blank = element({}, text(' '));
  const button = element({}, text('Promote a quote'));
  const pillLabel = element({}, text('Promote'));
  const pill = element({}, pillLabel);
  const root = element({}, title, scroller, blank, button, pill);
  return { title, words, link, passage, blank, button, pill, pillLabel, scroller, root };
}

type Page = ReturnType<typeof buildPage>;
const mapLetter = (root: RenderedNode, range: RenderedRange) =>
  letterSourceSpan(LETTER, root, range);

let page: Page;
let doc: FakeDocument;
let originalOS: string;
const globals = globalThis as unknown as Record<string, unknown>;

beforeEach(() => {
  originalOS = Platform.OS;
  Platform.OS = 'web';
  page = buildPage();
  doc = new FakeDocument(page.root);
  globals.document = doc;
  globals.innerHeight = VIEW_HEIGHT;
  globals.getComputedStyle = (node: { overflowY: string }) => ({ overflowY: node.overflowY });
});

afterEach(() => {
  Platform.OS = originalOS;
  delete globals.document;
  delete globals.innerHeight;
  delete globals.getComputedStyle;
});

function mount() {
  const containerRef = { current: page.passage };
  const utils = renderHook(() => useRenderedSelection(containerRef, mapLetter));
  (utils.result.current.pillRef as { current: unknown }).current = page.pill;
  return utils;
}

const heron = () => selecting(page.root, 'heron');
const select = (range: RenderedRange | null) => act(() => doc.select(range));
const fire = (type: string, target: Parameters<FakeDocument['fire']>[1], over = {}) => {
  let event: Event | undefined;
  act(() => {
    event = doc.fire(type, target, over);
  });
  return event!;
};

describe('useRenderedSelection', () => {
  it('gives the source span of the selected words, and nothing once it collapses', () => {
    const { result } = mount();
    expect(result.current.span).toBeNull();
    select(heron());
    expect(result.current.span).toEqual(HERON);
    const caret = pointAt(page.root, 'heron', 'start');
    select(rangeOf(caret, caret));
    expect(result.current.span).toBeNull();
  });

  it('does nothing on iOS and Android, or where there is no DOM', () => {
    Platform.OS = 'ios';
    const { result } = mount();
    select(heron());
    expect(result.current.span).toBeNull();
    Platform.OS = 'web';
    delete globals.document;
    expect(() => mount()).not.toThrow();
  });

  it('stops listening once unmounted', () => {
    const map = jest.fn(mapLetter);
    const { unmount } = renderHook(() => useRenderedSelection({ current: page.passage }, map));
    unmount();
    select(heron());
    expect(map).not.toHaveBeenCalled();
  });

  it('ignores a selection that leaves the text for other words', () => {
    const { result } = mount();
    select(selecting(page.root, 'light', 'Promote a quote'));
    expect(result.current.span).toBeNull();
    select(selecting(page.root, 'title', 'heron'));
    expect(result.current.span).toBeNull();
    select(selecting(page.root, 'title'));
    expect(result.current.span).toBeNull();
  });

  it('takes a selection whose end only crosses blank space past the text', () => {
    const { result } = mount();
    const start = pointAt(page.root, 'light', 'start');
    select(rangeOf(start, { node: page.button, offset: 0 }));
    expect(result.current.span).toEqual({ start: LETTER.indexOf('light'), end: LETTER.length });
    const end = pointAt(page.root, 'heron', 'end');
    select(rangeOf({ node: page.title, offset: 1 }, end));
    expect(result.current.span).toEqual({ start: 0, end: HERON.end });
  });

  it('waits for the mouse to let go before it offers anything', () => {
    const { result } = mount();
    fire('pointerdown', page.words);
    select(heron());
    expect(result.current.span).toBeNull();
    fire('pointerup', page.words);
    expect(result.current.span).toEqual(HERON);
  });

  it('offers a touch selection as its handles move: no pointer is lifted', () => {
    const { result } = mount();
    fire('pointerdown', page.words, { pointerType: 'touch' });
    select(heron());
    expect(result.current.span).toEqual(HERON);
  });

  it('hides while the passage is scrolled out of view, and returns with it', () => {
    const { result } = mount();
    select(heron());
    doc.selectionRect = { top: -60, bottom: -40 };
    fire('scroll', page.scroller);
    expect(result.current.span).toBeNull();
    doc.selectionRect = { top: 40, bottom: 60 };
    fire('scroll', page.scroller);
    expect(result.current.span).toEqual(HERON);
    // The scroller, not only the window, is what the reader sees through.
    page.scroller.rect = { top: 100, bottom: 300 };
    fire('scroll', page.scroller);
    expect(result.current.span).toBeNull();
  });
});

describe('useRenderedSelection -- pressing the pill', () => {
  it('keeps the browser from clearing the selection on the press', () => {
    mount();
    select(heron());
    fire('pointerdown', page.pillLabel);
    expect(fire('mousedown', page.pillLabel).defaultPrevented).toBe(true);
    expect(fire('mousedown', page.words).defaultPrevented).toBe(false);
  });

  it('holds the passage through a press that collapses it anyway', () => {
    const { result } = mount();
    select(heron());
    fire('pointerdown', page.pillLabel, { pointerType: 'touch' });
    select(null);
    expect(result.current.span).toEqual(HERON);
    // Pressed elsewhere instead: nothing is selected, so nothing is offered.
    fire('pointerdown', page.title, { pointerType: 'touch' });
    expect(result.current.span).toBeNull();
  });

  it('lets the passage go, in the browser too, when asked', () => {
    const { result } = mount();
    select(heron());
    fire('pointerdown', page.pillLabel);
    act(() => result.current.clear());
    expect(result.current.span).toBeNull();
    expect(doc.getSelection().rangeCount).toBe(0);
  });
});

describe('useRenderedSelection -- a drag over something tappable', () => {
  it('swallows the click a selecting drag ends in, so a link under it does not open', () => {
    mount();
    fire('pointerdown', page.link);
    select(heron());
    fire('pointerup', page.link);
    const click = fire('click', page.link);
    expect(click.defaultPrevented).toBe(true);
    expect(click.stopPropagation).toHaveBeenCalled();
  });

  it('swallows it wherever the drag was let go, so a card does not close', () => {
    mount();
    fire('pointerdown', page.words);
    select(heron());
    fire('pointerup', page.root);
    expect(fire('click', page.root).defaultPrevented).toBe(true);
  });

  it('leaves an ordinary click alone, with a passage selected or not', () => {
    mount();
    fire('pointerdown', page.link);
    expect(fire('click', page.link).defaultPrevented).toBe(false);
    // A passage chosen earlier, still selected, and a press that did not move it.
    select(heron());
    fire('pointerdown', page.link);
    expect(fire('click', page.link).defaultPrevented).toBe(false);
    // The pill, and anything outside the text.
    fire('pointerdown', page.pillLabel);
    expect(fire('click', page.pillLabel).defaultPrevented).toBe(false);
  });

  it('leaves a click made from the keyboard alone', () => {
    mount();
    fire('pointerdown', page.words);
    select(heron());
    fire('pointerup', page.words);
    expect(fire('click', page.link, { detail: 0 }).defaultPrevented).toBe(false);
  });
});
