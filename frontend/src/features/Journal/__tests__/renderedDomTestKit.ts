/**
 * A small stand-in DOM for the rendered-selection suites (#3661).
 *
 * Jest runs here without a browser, so the tree react-native-web renders is
 * rebuilt as nodes carrying just what the mapper and the hook read: child
 * order, text, attributes, containment, and a Range that can say what text it
 * covers. What a real browser does with a drag is pinned by the Playwright
 * spec, not by this.
 */
import { jest } from '@jest/globals';

import type { RenderedNode, RenderedRange } from '../renderedSourceSpan';

/** A host element as react-test-renderer's ``toJSON`` gives it (it ships no types here). */
export interface RenderedJson {
  props: Record<string, unknown>;
  children: (RenderedJson | string)[] | null;
}

export interface FakeRect {
  top: number;
  bottom: number;
}

export class FakeNode implements RenderedNode {
  readonly childNodes: FakeNode[] = [];
  parentElement: FakeNode | null = null;
  rect: FakeRect = { top: 0, bottom: 0 };
  overflowY = 'visible';

  constructor(
    readonly nodeType: number,
    readonly nodeValue: string | null,
    readonly attributes: Record<string, unknown> = {},
  ) {}

  append(...children: FakeNode[]): this {
    for (const child of children) {
      child.parentElement = this;
      this.childNodes.push(child);
    }
    return this;
  }

  getAttribute(name: string): string | null {
    const value = this.attributes[name];
    return value == null ? null : String(value);
  }

  contains(other: FakeNode | null): boolean {
    for (let node = other; node !== null; node = node.parentElement) {
      if (node === this) return true;
    }
    return false;
  }

  getBoundingClientRect(): FakeRect {
    return this.rect;
  }

  /** Every text node beneath, in document order. */
  texts(): FakeNode[] {
    if (this.nodeType === TEXT) return [this];
    return this.childNodes.flatMap((child) => child.texts());
  }
}

const ELEMENT = 1;
const TEXT = 3;

export function text(value: string): FakeNode {
  return new FakeNode(TEXT, value);
}

export function element(attributes: Record<string, unknown>, ...children: FakeNode[]): FakeNode {
  return new FakeNode(ELEMENT, null, attributes).append(...children);
}

/** The tree a react-native-web render produced, as nodes. */
export function fromRendered(json: RenderedJson | string): FakeNode {
  if (typeof json === 'string') return text(json);
  return element(json.props, ...(json.children ?? []).map((child) => fromRendered(child)));
}

/** The first node carrying ``testID``, or null. */
function findByTestID(root: FakeNode, testID: string): FakeNode | null {
  if (root.getAttribute('data-testid') === testID) return root;
  for (const child of root.childNodes) {
    const found = findByTestID(child, testID);
    if (found !== null) return found;
  }
  return null;
}

/** The first node carrying ``testID``. */
export function byTestID(root: FakeNode, testID: string): FakeNode {
  const found = findByTestID(root, testID);
  if (found === null) throw new Error(`no node with testID ${testID}`);
  return found;
}

/** The point at the start (or end) of the ``nth`` text holding ``words``. */
export function pointAt(
  root: FakeNode,
  words: string,
  edge: 'start' | 'end',
  nth = 0,
): { node: FakeNode; offset: number } {
  let seen = 0;
  for (const node of root.texts()) {
    const value = node.nodeValue ?? '';
    for (let at = value.indexOf(words); at >= 0; at = value.indexOf(words, at + 1)) {
      if (seen === nth) return { node, offset: edge === 'start' ? at : at + words.length };
      seen += 1;
    }
  }
  throw new Error(`no text ${nth} holding ${words}`);
}

export function rangeOf(
  start: { node: FakeNode; offset: number },
  end: { node: FakeNode; offset: number },
): RenderedRange {
  return {
    startContainer: start.node,
    startOffset: start.offset,
    endContainer: end.node,
    endOffset: end.offset,
  };
}

/** The range from the first ``from`` to the end of the first ``to`` (or of ``from`` itself). */
export function selecting(root: FakeNode, from: string, to = from): RenderedRange {
  return rangeOf(pointAt(root, from, 'start'), pointAt(root, to, 'end'));
}

/** One fake selection range: where it is, and where on screen it is drawn. */
export class FakeRange implements RenderedRange {
  startContainer!: FakeNode;
  startOffset = 0;
  endContainer!: FakeNode;
  endOffset = 0;

  constructor(
    private readonly page: FakeDocument,
    range?: RenderedRange,
  ) {
    if (range !== undefined) Object.assign(this, { ...range });
  }

  get collapsed(): boolean {
    return this.startContainer === this.endContainer && this.startOffset === this.endOffset;
  }

  cloneRange(): FakeRange {
    return new FakeRange(this.page, { ...this });
  }

  selectNodeContents(node: FakeNode): void {
    this.setStart(node, 0);
    this.endContainer = node;
    this.endOffset = node.childNodes.length;
  }

  collapse(toStart: boolean): void {
    if (toStart) {
      this.endContainer = this.startContainer;
      this.endOffset = this.startOffset;
    } else {
      this.startContainer = this.endContainer;
      this.startOffset = this.endOffset;
    }
  }

  setStart(node: FakeNode, offset: number): void {
    this.startContainer = node;
    this.startOffset = offset;
  }

  setEnd(node: FakeNode, offset: number): void {
    this.endContainer = node;
    this.endOffset = offset;
  }

  /** Whether any of ``node``'s text falls in the range. */
  intersectsNode(node: FakeNode): boolean {
    const inside = new Set(node.texts());
    return this.covered().some(({ from }) => inside.has(from));
  }

  toString(): string {
    return this.covered()
      .map(({ part }) => part)
      .join('');
  }

  getBoundingClientRect(): FakeRect {
    return this.page.selectionRect;
  }

  private covered(): { from: FakeNode; part: string }[] {
    const start = this.page.positionOf(this.startContainer, this.startOffset);
    const end = this.page.positionOf(this.endContainer, this.endOffset);
    let at = 0;
    const parts: { from: FakeNode; part: string }[] = [];
    for (const from of this.page.body.texts()) {
      const value = from.nodeValue ?? '';
      const part = value.slice(Math.max(0, start - at), Math.max(0, end - at));
      if (part !== '') parts.push({ from, part });
      at += value.length;
    }
    return parts;
  }
}

/** The document the hook listens to: a tree, one selection, and the events a browser fires. */
export class FakeDocument extends EventTarget {
  selectionRect: FakeRect = { top: 10, bottom: 30 };
  private range: FakeRange | null = null;

  constructor(readonly body: FakeNode) {
    super();
  }

  createRange(): FakeRange {
    return new FakeRange(this);
  }

  getSelection(): {
    rangeCount: number;
    isCollapsed: boolean;
    anchorNode: FakeNode | null;
    anchorOffset: number;
    focusNode: FakeNode | null;
    focusOffset: number;
    getRangeAt: () => FakeRange;
    removeAllRanges: () => void;
  } {
    const { range } = this;
    const ends =
      range === null
        ? { anchorNode: null, anchorOffset: 0, focusNode: null, focusOffset: 0 }
        : {
            anchorNode: range.startContainer,
            anchorOffset: range.startOffset,
            focusNode: range.endContainer,
            focusOffset: range.endOffset,
          };
    return {
      ...ends,
      rangeCount: range === null ? 0 : 1,
      isCollapsed: range === null || range.collapsed,
      getRangeAt: () => {
        if (this.range === null) throw new Error('nothing is selected');
        return this.range;
      },
      removeAllRanges: () => this.select(null),
    };
  }

  /** Move the selection, as the browser would, and say so. */
  select(range: RenderedRange | null): void {
    this.range = range === null ? null : new FakeRange(this, range);
    this.dispatchEvent(new Event('selectionchange'));
  }

  /** The number of characters before a point, in document order. */
  positionOf(node: FakeNode, offset: number): number {
    let count = 0;
    let found: number | null = null;
    const visit = (at: FakeNode): void => {
      if (at.nodeValue !== null) {
        if (at === node) found ??= count + offset;
        count += at.nodeValue.length;
        return;
      }
      at.childNodes.forEach((child, index) => {
        if (at === node && index === offset) found ??= count;
        visit(child);
      });
      if (at === node) found ??= count;
    };
    visit(this.body);
    return found ?? count;
  }

  /** A pointer or mouse event on ``target``; returns it, to see whether it was held back. */
  fire(type: string, target: FakeNode, over: Record<string, unknown> = {}): Event {
    const event = new Event(type, { cancelable: true, bubbles: true });
    const stopPropagation = jest.fn();
    const own = { target, button: 0, pointerType: 'mouse', detail: 1, stopPropagation, ...over };
    for (const [name, value] of Object.entries(own)) {
      Object.defineProperty(event, name, { value });
    }
    this.dispatchEvent(event);
    return event;
  }
}
